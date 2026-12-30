import assert from "node:assert/strict";
import { after, beforeEach, test, type TestContext } from "node:test";
import { NextRequest } from "next/server";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";
import { seedTestModelPreferences } from "../helpers/model-library";
import { languageModel } from "../helpers/model-provider";
import { wireText } from "../helpers/wire-text";

const cleanup = createTestDatabase();
process.env.RIA_TEST_PROVIDER = "1";
process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
const { db } = await import("@/db");
const { parseChatRequest } = await import("@/lib/chat/request");
const { prepareModelContext } = await import("@/lib/chat/model-context");
const { createChat, saveChatMessage } = await import("@/lib/chat/store");
const { encodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
const { mapStoredMessagesToUI } = await import("@/features/chat/page-utils");
const { POST } = await import("@/app/api/chat/route");

beforeEach(async (t: TestContext) => {
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "error", () => {});
  t.mock.method(console, "warn", () => {});
  await db.chat.deleteMany({});
  await seedTestModelPreferences(db);
});
after(async () => {
  const { compactionsSettled } = await import("@/lib/chat/compaction");
  await compactionsSettled();
  await db.$disconnect();
  cleanup();
});

const ask = { id: "ask", role: "user", parts: [{ type: "text", text: "Find evidence" }] };
const next = { id: "next", role: "user", parts: [{ type: "text", text: "Continue" }] };
const reply = (...parts: unknown[]) => ({ id: "answer", role: "assistant", parts });
const valid = { type: "tool-webSearch", toolCallId: "done", state: "output-available", input: { query: "history" }, output: { found: "proof-421" } };
const obsolete = { ...valid, type: "tool-retired", toolCallId: "provider:id/0", output: { result: "retired-421" } };
const decision = { type: valid.type, toolCallId: "live", state: "approval-responded", input: valid.input, approval: { id: "approval-live", approved: true } };

test("interrupted history keeps replayable pairs and presents obsolete and incomplete calls only as historical data", async () => {
  const answer = reply(valid, obsolete,
    { ...valid, toolCallId: "expired", input: { oldQuery: "expired-input" } },
    { ...valid, toolCallId: "dynamic", type: "dynamic-tool", toolName: "formerExtension" },
    { type: "tool-webSearch", toolCallId: "unfinished", state: "input-streaming", input: { query: "" } },
    { type: "tool-webSearch", toolCallId: "error", state: "output-error", input: {}, errorText: "start" + "x".repeat(16001) + "end" },
    { type: "source-url", sourceId: "source:01/2", url: "https://example.org" },
    { type: "text", text: "Visible answer" });
  const request = await parseChatRequest({ messages: [ask, reply(), { ...answer, id: "mixed", metadata: { steps: [{}] } }, next] });
  const { modelMessages } = await prepareModelContext(request);
  const content = JSON.stringify(modelMessages);
  for (const fact of ["proof-421", "retired-421", "expired-input", "formerExtension", "unfinished", "Visible answer", "start", "end"]) assert.ok(content.includes(fact), fact);
  assert.deepEqual(modelMessages.flatMap(message => message.role === "assistant" && Array.isArray(message.content)
    ? message.content.flatMap(part => part.type === "tool-call" ? [part.toolCallId] : []) : []), ["done", "error"]);
  assert.equal(content.includes("tool-approval-response"), false);
  assert.equal(request.isApprovalResume, false);
  assert.equal((await parseChatRequest({ messages: [ask, reply({ type: "text", text: "x".repeat(100001) }), next] })).messages.length, 3);
});

test("recovering old skill parts and history lookups keeps receipts without replaying guidance", async () => {
  const skill = { packageId: "draft", path: "SKILL.md", offset: 0, contents: "OLD_GUIDANCE" };
  const answer = reply(
    { ...valid, type: "dynamic-tool", toolName: "readPluginSkill", toolCallId: "dynamic", output: skill },
    { ...valid, type: "tool-readPluginSkill", toolCallId: "legacy", input: undefined, output: skill },
    { ...valid, type: "tool-readConversationHistory", toolCallId: "page", input: { toolCallId: "original" },
      output: { found: true, toolName: "readPluginSkill", toolCallId: "original", text: "PAGE_GUIDANCE" } },
    { ...valid, type: "tool-readConversationHistory", toolCallId: "search", input: { query: "draft" },
      output: { matches: [{ toolName: "readPluginSkill", snippet: "SEARCH_GUIDANCE" }, { role: "user", snippet: "USER_TEXT" }] } },
  );
  const request = await parseChatRequest({ messages: [ask, answer, next] });
  const prompt = JSON.stringify((await prepareModelContext(request)).modelMessages);
  assert.doesNotMatch(prompt, /OLD_GUIDANCE|PAGE_GUIDANCE|SEARCH_GUIDANCE/);
  for (const fact of ["dynamic", "legacy", "original", "USER_TEXT"]) assert.ok(prompt.includes(fact), fact);
});

test("obsolete file reads with malformed rows remain readable as historical data", async () => {
  const read = { ...valid, type: "tool-readProjectFile", input: { oldPath: "notes.txt" } };
  for (const row of [null, "legacy row", { line: 2, text: { toString: null } }]) {
    const output = { lines: [{ line: 1, text: "saved excerpt" }, row], instructions: "obsolete guidance" };
    const request = await parseChatRequest({ messages: [ask, reply({ ...read, output }), next] });
    const part = request.messages[1].parts[0];
    assert.equal(part.type, "text");
    assert.match(part.text, /saved excerpt/);
    assert.match(part.text, /"lines":\[/);
    assert.doesNotMatch(part.text, /obsolete guidance|undefined: undefined/);
    const { modelMessages } = await prepareModelContext(request);
    assert.match(JSON.stringify(modelMessages), /saved excerpt/);
    assert.doesNotMatch(JSON.stringify(modelMessages), /"type":"tool-call"/);
  }
});

test("malformed historical identifiers and terminal observations do not prevent recovery", async () => {
  const malformed = { toString: null, valueOf: null };
  const terminal = { ...obsolete, type: "tool-runTerminalCommand", output: {
    fileChanges: { complete: malformed, files: [{ kind: malformed, path: "notes.txt" }, { kind: "modified", path: malformed }] },
    stdout: "Saved terminal output",
  } };
  const request = await parseChatRequest({ messages: [ask, reply(
    { ...obsolete, toolCallId: malformed },
    { ...obsolete, type: "dynamic-tool", toolName: malformed },
    terminal,
  ), next] });
  const parts = request.messages[1].parts;
  assert.ok(parts.every(part => part.type === "text"));
  const evidence = parts.map(part => part.type === "text" ? part.text : "").join("\n");
  assert.match(evidence, /retired-421/);
  assert.match(evidence, /unknown change: notes\.txt/);
  assert.match(evidence, /invalid file observation/);
  assert.match(evidence, /Saved terminal output/);
});

test("only a current decision can continue a tool even with an earlier approval in the same turn", async () => {
  const old = { ...decision, toolCallId: "old", approval: { id: "old-decision", approved: true } };
  const { id } = await createChat({ title: "Approval" });
  const denied = { ...decision, type: "tool-retired", state: "output-denied", toolCallId: "gone", approval: { id: "denied", approved: false } };
  const interrupted = { type: "tool-retired", toolCallId: "old-unfinished", state: "input-available", input: { task: "abandoned call" } };
  const run = (part: unknown) => parseChatRequest({ id, messages: [ask, { ...reply(old), id: "old-answer" }, reply(obsolete, denied, interrupted, part)] });
  for (const approved of [true, false]) {
    const request = await run({ ...decision, approval: { ...decision.approval, approved } });
    assert.equal(request.isApprovalResume, true);
    const { modelMessages } = await prepareModelContext(request);
    assert.ok(JSON.stringify(modelMessages).includes("abandoned call"));
    const responses = modelMessages.flatMap(message => message.role === "tool" ? message.content.filter(part => part.type === "tool-approval-response") : []);
    assert.deepEqual(responses.map(part => [part.approvalId, part.approved]), [["approval-live", approved]]);
  }
  for (const change of [{ type: "tool-retired" }, { input: {} }, { toolCallId: "provider:01" }, { approval: { id: "bad:id", approved: true } }]) {
    await assert.rejects(run({ ...decision, ...change }), { code: "VALIDATION_ERROR" });
  }
});

test("answering a restored approval carries unfinished calls as historical evidence", async t => {
  const stream = t.mock.method(languageModel, "doStream");
  const { id: chatId } = await createChat({ title: "Approval after interruption" });
  await saveChatMessage({ chatId, role: "user", clientMessageId: ask.id, content: "Find evidence", submittedAt: new Date(0) });
  const question = { questions: [{ question: "Which format?", options: [{ label: "Short", description: "A summary" }, { label: "Long", description: "A detailed answer" }] }] };
  const content = encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "", tools: [
    { toolName: "searchKnowledge", toolCallId: "unfinished", state: "input-available", input: { query: "pending evidence" } },
    { toolName: "askUser", toolCallId: "question", state: "approval-requested", input: question, approval: { id: "question-approval" } },
    { toolName: "searchKnowledge", toolCallId: "provider:id", state: "input-streaming", input: { query: "partial evidence" } },
  ] });
  await saveChatMessage({ chatId, role: "assistant", clientMessageId: "answer", content });
  const rows = await db.message.findMany({ where: { chatId }, orderBy: { createdAt: "asc" } });
  const messages = mapStoredMessagesToUI(rows).uiMessages;
  const last = messages.at(-1)!;
  last.parts = last.parts.map(part => part.type === "tool-askUser" && part.state === "approval-requested"
    ? { ...part, state: "approval-responded", approval: { ...part.approval, approved: true, reason: JSON.stringify({ answers: [{ selected: ["Short"] }] }) } }
    : part);
  const response = await POST(new NextRequest("http://localhost/api/chat", { method: "POST",
    headers: { cookie: localAccessCookie(), "content-type": "application/json" }, body: JSON.stringify({ chatId, messages }) }));
  assert.equal(response.status, 200);
  assert.match(await wireText(response), /Generated answer/);
  assert.equal(stream.mock.calls.length, 1);
  const prompt = JSON.stringify(stream.mock.calls[0].arguments[0].prompt);
  assert.match(prompt, /pending evidence/);
  assert.match(prompt, /partial evidence/);
  assert.doesNotMatch(prompt, /"type":"tool-call","toolCallId":"(?:unfinished|provider:id)"/);
  const saved = await db.message.findFirstOrThrow({ where: { chatId, clientMessageId: "answer" } });
  assert.match(saved.content, /"toolCallId":"unfinished","state":"input-available"/);
  assert.match(saved.content, /"toolCallId":"provider:id","state":"input-streaming"/);
  assert.match(saved.content, /"toolCallId":"question","state":"output-available"/);
});

test("schema and SDK diagnostics omit dynamic names, submitted values and message ids", async t => {
  const warnings = t.mock.method(console, "warn", () => {});
  const secret = "private-fixture";
  const invalid = { ...next, id: secret, parts: [{ type: "text", text: secret.repeat(8000), providerMetadata: { [secret]: { [secret]: secret } } }] };
  await assert.rejects(parseChatRequest({ messages: [ask, reply({ ...obsolete, type: "tool-" + secret }), invalid] }), { code: "VALIDATION_ERROR" });
  await assert.rejects(parseChatRequest({ messages: [ask, { ...reply(obsolete), id: "bad:id" }, next] }), { code: "VALIDATION_ERROR" });
  const sdk = await parseChatRequest({ messages: [ask, reply({ ...valid, approval: { id: secret, approved: false } }), next] });
  assert.equal(sdk.messages[1].parts[0].type, "text");
  assert.match(JSON.stringify(sdk.messages[1].parts[0]), /Historical tool record/);
  const stale = { ...decision, state: "approval-requested", approval: { id: "pending", reason: "old" } };
  const history = await parseChatRequest({ messages: [ask, reply(stale), next] });
  assert.equal(history.messages[1].parts[0].type, "text");
  const logged = JSON.stringify(warnings.mock.calls.map(call => call.arguments));
  assert.match(logged, /"stage":"schema"/);
  assert.match(logged, /"stage":"sdk"/);
  assert.doesNotMatch(logged, /private-fixture|provider:id|oldQuery|proof-421|bad:id/);
});

test("a stored interrupted reply can be continued after reload or when only the new user message is sent", async t => {
  const stream = t.mock.method(languageModel, "doStream");
  const { id: chatId } = await createChat({ title: "Resume" });
  await saveChatMessage({ chatId, role: "user", clientMessageId: ask.id, content: "Find evidence" });
  const content = encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "Existing text", runId: "old-run",
    steps: [{ calls: ["done", obsolete.toolCallId] }, { text: "Existing text", calls: [] }],
    tools: [valid, obsolete].map(part => ({ ...part, toolName: part.type.slice(5) })) });
  await saveChatMessage({ chatId, role: "assistant", clientMessageId: "answer", content });
  const rows = await db.message.findMany({ where: { chatId }, orderBy: { createdAt: "asc" } });
  const restored = mapStoredMessagesToUI(rows).uiMessages;
  for (const history of [restored, []]) {
    const input = await parseChatRequest({ chatId, messages: [...history, next] });
    const model = JSON.stringify((await prepareModelContext(input)).modelMessages);
    for (const fact of ["proof-421", "retired-421", "Existing text"]) assert.ok(model.includes(fact), fact);
    assert.doesNotMatch(model, /"toolName":"retired"/);
  }
  const response = await POST(new NextRequest("http://localhost/api/chat", { method: "POST",
    headers: { cookie: localAccessCookie(), "content-type": "application/json" }, body: JSON.stringify({ chatId, messages: [...restored, next] }) }));
  assert.equal(response.status, 200);
  await response.text();
  assert.equal(stream.mock.calls.length, 1);
  assert.equal(await db.message.count({ where: { chatId, clientMessageId: next.id } }), 1);
  assert.equal(await db.message.count({ where: { chatId, role: "assistant" } }), 2);
  assert.equal((await db.message.findFirstOrThrow({ where: { chatId, clientMessageId: "answer" } })).content, content);
});
