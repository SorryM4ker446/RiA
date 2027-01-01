import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test, type TestContext } from "node:test";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { asSchema, jsonSchema, type ModelMessage, type ToolSet, type UIMessage } from "ai";
import { NextRequest } from "next/server";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";
import { seedTestModelPreferences, CHAT_MODEL_REF } from "../helpers/model-library";
import { languageModel, resetProviderState } from "../helpers/model-provider";
import { wireText } from "../helpers/wire-text";

const cleanup = createTestDatabase();
process.env.RIA_TEST_PROVIDER = "1";
const { db } = await import("@/db");
const chatRoute = await import("@/app/api/chat/route");
const toolRoute = await import("@/app/api/tools/run/route");
const { compactAfterTurn, compactForRequest, compactOnRequest, compactionsSettled } = await import("@/lib/chat/compaction");
const { exclusiveDataOperation } = await import("@/lib/server/data-operations");
const { internalAgentModel, getModelPreferences, modelInLibrary, removeModel, saveModelPreferences } = await import("@/lib/models/preferences");
const { preferencesSchema } = await import("@/lib/models/preferences-schema");
const { commitTurnFold, keepRestoredContext } = await import("@/lib/chat/summary");
const { buildChatContext } = await import("@/lib/chat/context");
const { EMPTY_SUMMARY_STATE, foldIntoState, readSummaryState } = await import("@/lib/chat/compaction-state");
const { changedFiles, fileReferences, restoredContext, RESTORED_SHARE } = await import("@/lib/chat/compaction-restore");
const { readProjectFile } = await import("@/lib/project-files/service");
const { lookupConversationHistory } = await import("@/lib/chat/history-lookup");
const { recordedFacts, toolCallsIn } = await import("@/lib/chat/compaction-state");
const { createCompactionAllowance, summarizeWithInternalAgent } = await import("@/lib/chat/task-summary");
const { conversationCalibration } = await import("@/lib/chat/context-calibration");
const { recordContextCalibration } = await import("@/lib/models/context-calibration");
const { estimateTextTokens, MIN_CALIBRATION } = await import("@/lib/models/context-budget");
const { historicalToolText, shownExcerptCharacters, summaryRecordCharacters } = await import("@/lib/chat/tool-history");
const { taskStateInstructions } = await import("@/lib/chat/task-summary");
const { decodePersistedAssistantToolMessage, encodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
const { buildSystemPrompt, conversationWindow } = await import("@/lib/chat/model-context");
const { createStepContext } = await import("@/lib/chat/step-context");
const { contextBudget, estimateContextTokens } = await import("@/lib/models/context-budget");
const { getToolDescriptor } = await import("@/tools/builtins");
const { mapStoredMessagesToUI } = await import("@/features/chat/page-utils");
const { updateConversation } = await import("@/lib/conversations/mutations");

const readProjectHash = (root: string, name: string) => createHash("sha256").update(readFileSync(join(root, name))).digest("hex").slice(0, 16);
const OTHER_MODEL = { providerId: "openrouter" as const, modelId: "google/gemini-3-flash-preview" };

beforeEach(async (t: TestContext) => {
  t.mock.method(console, "error", () => {}); t.mock.method(console, "info", () => {});
  resetProviderState(); globalThis.__riaRateLimitStore?.clear();
  process.env.APP_RUNTIME = "test"; process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
  await compactionsSettled();
  await db.chat.deleteMany({}); await db.modelContextCalibration.deleteMany({});
  await seedTestModelPreferences(db);
});
after(async () => { await compactionsSettled(); await db.$disconnect(); cleanup(); });

async function capacity(contextLength: number, maxOutputTokens = 2048) {
  const settings = await seedTestModelPreferences(db);
  settings.library = settings.library.map(model => model.modelId === CHAT_MODEL_REF.modelId ? { ...model, contextLength } : model);
  settings.contextLimits = { [`openrouter:${CHAT_MODEL_REF.modelId}`]: { contextLength, maxOutputTokens } };
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings } });
}
const { stopTurn } = await import("@/lib/chat/live-turns");
const post = (body: unknown, signal?: AbortSignal) => chatRoute.POST(new NextRequest("http://localhost/api/chat", { method: "POST", signal, headers: { cookie: localAccessCookie(), "content-type": "application/json" }, body: JSON.stringify(body) }));
const runTool = (body: unknown) => toolRoute.POST(new NextRequest("http://localhost/api/tools/run", { method: "POST", headers: { cookie: localAccessCookie(), "content-type": "application/json" }, body: JSON.stringify(body) }));
const summaryAnswer = (text: string) => ({ content: [{ type: "text" as const, text }], finishReason: { unified: "stop" as const, raw: "stop" }, usage: { inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 20, text: 20, reasoning: 0 } }, warnings: [] });
function answers(t: TestContext, text = "Answered.") {
  const prompts: string[] = [];
  t.mock.method(languageModel, "doStream", async options => {
    prompts.push(JSON.stringify(options.prompt));
    return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.enqueue({ type: "text-start", id: "a" }); controller.enqueue({ type: "text-delta", id: "a", delta: text }); controller.enqueue({ type: "text-end", id: "a" });
      controller.enqueue({ type: "finish", finishReason: { unified: "stop", raw: undefined }, usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } } });
      controller.close();
    } }) };
  });
  return prompts;
}
/** A summary call that waits until released, and what it was asked. */
function gatedSummary(t: TestContext, text = "Earlier: the user is planning a trip to Lisbon.") {
  const inputs: string[] = [];
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const reached = new Promise<void>(resolve => { started = resolve; });
  t.mock.method(languageModel, "doGenerate", async options => {
    inputs.push(JSON.stringify(options.prompt));
    started();
    await gate;
    return summaryAnswer(text);
  });
  return { inputs, release, reached };
}
const words = (seed: string, count = 900) => `${seed} ${"lorem ipsum dolor sit amet ".repeat(count)}`;
/** A stored conversation long enough for the window to drop its older turns. */
async function longChat(turns = 8) {
  const chat = await db.chat.create({ data: { title: "Long" } });
  const history: UIMessage[] = [];
  for (let turn = 0; turn < turns; turn++) for (const role of ["user", "assistant"] as const) {
    const id = `${role}-${turn}`, text = words(`${role} turn ${turn} marker-${turn}`);
    await db.message.create({ data: { chatId: chat.id, role, clientMessageId: id, content: text, createdAt: new Date(2026, 10, 1, 0, turn, role === "user" ? 0 : 1) } });
    history.push({ id, role, parts: [{ type: "text", text }] });
  }
  return { chat, history };
}
const loaded = async (chatId: string) => mapStoredMessagesToUI(await db.message.findMany({ where: { chatId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] })).uiMessages;
const latest = (text = "What next?"): UIMessage => ({ id: "latest", role: "user", parts: [{ type: "text", text }] });
const firstChunk = async (reader: ReadableStreamDefaultReader<Uint8Array>) => new TextDecoder().decode((await reader.read()).value);
const readAll = async (reader: ReadableStreamDefaultReader<Uint8Array>) => { let text = ""; for (;;) { const item = await reader.read(); if (item.done) return text; text += new TextDecoder().decode(item.value); } };

test("a conversation with no summary starts its response first, says it is organizing, and answers from the summary", async t => {
  await capacity(32_000);
  const { chat, history } = await longChat();
  const summary = gatedSummary(t), prompts = answers(t);
  const response = await post({ chatId: chat.id, messages: [...history, latest()] });
  assert.equal(response.status, 200, "the response starts without the summary");
  const reader = response.body!.getReader();
  assert.match(await firstChunk(reader), /"data-context-status".*"organizing":true/);
  await summary.reached;
  assert.equal(prompts.length, 0, "the answer waits for the summary here");
  summary.release();
  const rest = await readAll(reader);
  assert.match(rest, /"organizing":false/);
  assert.match(rest, /Answered/);
  assert.match(prompts[0], /planning a trip to Lisbon/);
  assert.doesNotMatch(prompts[0], /Incomplete excerpts/, "the summary covers everything the window dropped");
  const row = await db.message.findFirstOrThrow({ where: { chatId: chat.id, role: "assistant" }, orderBy: { createdAt: "desc" } });
  const budget = decodePersistedAssistantToolMessage(row.content)?.contextBudget;
  assert.ok(budget?.history?.requestedSummary && budget.history.omittedMessages > 0);
  assert.equal(budget.modelLabel, `${CHAT_MODEL_REF.providerId}/${CHAT_MODEL_REF.modelId}`);
  const saved = await db.chat.findUniqueOrThrow({ where: { id: chat.id } });
  assert.match(saved.summary!, /Lisbon/);
  assert.equal(readSummaryState(saved.summaryState).textOnly, true);
  assert.equal((await db.agentRun.findFirstOrThrow({ where: { chatId: chat.id }, orderBy: { startedAt: "desc" } })).status, "succeeded");
});

test("when the summary cannot be written, the answer still comes, from labelled excerpts", async t => {
  await capacity(32_000);
  const { chat, history } = await longChat();
  t.mock.method(languageModel, "doGenerate", async () => { throw new Error("summary provider down"); });
  const prompts = answers(t);
  const wire = await wireText(await post({ chatId: chat.id, messages: [...history, latest()] }));
  assert.match(wire, /Answered/);
  assert.doesNotMatch(wire, /"type":"error"/);
  assert.match(prompts[0], /Incomplete excerpts/);
  assert.equal((await db.chat.findUniqueOrThrow({ where: { id: chat.id } })).summary, null);
});

test("stopping while context is being organized closes the run and the summary still lands for the next request", async t => {
  await capacity(32_000);
  const { chat, history } = await longChat();
  const summary = gatedSummary(t), prompts = answers(t);
  const response = await post({ chatId: chat.id, messages: [...history, latest()] });
  const reader = response.body!.getReader();
  await firstChunk(reader);
  await summary.reached;
  // The service holds the turn; stopping it there is what ends it.
  assert.equal(stopTurn(chat.id), true);
  await reader.cancel().catch(() => null);
  await t.waitFor(async () => assert.equal((await db.agentRun.findFirstOrThrow({ where: { chatId: chat.id } })).status, "cancelled"));
  assert.equal(prompts.length, 0, "a stopped turn asks the model nothing");
  const usageRoute = await import("@/app/api/conversations/[id]/turn-usage/route");
  const id = response.headers.get("x-chat-run-id");
  const readUsage = async () => (await (await usageRoute.GET(
    new NextRequest(`http://localhost/api/conversations/${chat.id}/turn-usage?ids=${id}`, { headers: { cookie: localAccessCookie() } }),
    { params: Promise.resolve({ id: chat.id }) })).json()).data;
  try {
    assert.equal((await readUsage()).active, true, "the summary still owns this stage between attempts");
  } finally { summary.release(); }
  await compactionsSettled();
  assert.ok(!(await readUsage())?.active);
  assert.match((await db.chat.findUniqueOrThrow({ where: { id: chat.id } })).summary!, /Lisbon/);
});

test("stopping a waiting turn ends its organizing signal while summary maintenance continues silently", async t => {
  await capacity(32_000);
  const { chat, history } = await longChat();
  const summary = gatedSummary(t), prompts = answers(t);
  const response = await post({ chatId: chat.id, messages: [...history, latest()] });
  try {
    await summary.reached;
    assert.equal(stopTurn(chat.id), true);
    const wire = await response.text();
    assert.deepEqual(wire.match(/"organizing":(true|false)/g), ['"organizing":true', '"organizing":false']);
    assert.equal(prompts.length, 0);
  } finally { summary.release(); }
  await compactionsSettled();
});

test("stopping a provider recovery closes its organizing signal before a late model result", async t => {
  const summary = gatedSummary(t);
  let calls = 0;
  t.mock.method(languageModel, "doStream", async () => {
    calls++;
    throw Object.assign(new Error("maximum context length exceeded"), { statusCode: 400 });
  });
  const response = await post({ messages: ["First", "One", "Second", "Two", "Third"].map((text, index) => ({
    id: `retry-${index}`, role: index % 2 ? "assistant" : "user", parts: [{ type: "text", text }],
  })) });
  try {
    await summary.reached;
    assert.equal(stopTurn(response.headers.get("x-chat-id")!), true);
    const wire = await response.text();
    assert.deepEqual(wire.match(/"organizing":(true|false)/g), ['"organizing":true', '"organizing":false']);
    assert.equal(calls, 1);
  } finally { summary.release(); }
});

const unseenConstraint = "Keep the settlement batch at exactly 37 lines.";

async function summaryWithGap(contextLength = 32_000) {
  await capacity(contextLength);
  const { chat, history } = await longChat(12);
  const covered = await db.message.findFirstOrThrow({ where: { chatId: chat.id, clientMessageId: "assistant-1" } });
  await db.chat.update({ where: { id: chat.id }, data: { summary: "[Task state v1]\nOld summary of the first turns.", summaryUpToMessageId: covered.id, summaryRevision: 0, historyRevision: 0 } });
  const text = `${words("Earlier setup", 700)}\n${unseenConstraint}\n${words("Further setup", 700)}`;
  const message = await db.message.findFirstOrThrow({ where: { chatId: chat.id, clientMessageId: "user-2" } });
  await db.message.update({ where: { id: message.id }, data: { content: text } });
  history.find(item => item.id === "user-2")!.parts = [{ type: "text", text }];
  return { chat, history, covered, message };
}

test("the answer waits for an uncovered constraint and the summary only advances after reading it", async t => {
  const { chat, history, covered, message } = await summaryWithGap();
  const summary = gatedSummary(t, `Earlier task state. ${unseenConstraint}`), prompts = answers(t);
  const response = await post({ chatId: chat.id, messages: [...history, latest()] });
  const reader = response.body!.getReader();
  try {
    assert.match(await firstChunk(reader), /"organizing":true/);
    await summary.reached;
    assert.equal(prompts.length, 0);
    assert.equal((await db.chat.findUniqueOrThrow({ where: { id: chat.id } })).summaryUpToMessageId, covered.id);
    assert.ok(summary.inputs[0].includes(unseenConstraint));
    assert.match(summary.inputs[0], /Old summary of the first turns/);
  } finally {
    summary.release();
  }
  assert.match(await readAll(reader), /Answered/);
  assert.ok(prompts[0].includes(unseenConstraint));
  assert.doesNotMatch(prompts[0], /Incomplete excerpts/);
  const saved = await db.chat.findUniqueOrThrow({ where: { id: chat.id } });
  const end = await db.message.findUniqueOrThrow({ where: { id: saved.summaryUpToMessageId! } });
  assert.ok(end.createdAt >= message.createdAt);
});

test("a failed summary keeps its coverage and the background job reads the missing evidence from storage", async t => {
  const { chat, history, covered } = await summaryWithGap();
  const inputs: string[] = [];
  t.mock.method(languageModel, "doGenerate", async options => {
    inputs.push(JSON.stringify(options.prompt));
    throw new Error("summary provider unavailable");
  });
  const prompts = answers(t);
  const wire = await wireText(await post({ chatId: chat.id, messages: [...history, latest()] }));
  assert.match(wire, /Answered/);
  assert.match(prompts[0], /Incomplete excerpts[\s\S]*messageId user-2[\s\S]*verify it with readConversationHistory/);
  assert.ok(!prompts[0].includes(unseenConstraint), "the bounded excerpt really misses the constraint");
  await compactionsSettled();
  assert.equal((await db.chat.findUniqueOrThrow({ where: { id: chat.id } })).summaryUpToMessageId, covered.id);
  assert.ok(inputs.length > 1, "the background job also attempted to catch up");
  assert.ok(inputs.every(prompt => prompt.includes(unseenConstraint)), "both summary requests used the missing stored message");
  const recovered = await lookupConversationHistory(chat.id, { messageId: "user-2", offset: words("Earlier setup", 700).length });
  assert.ok("text" in recovered && recovered.text.includes(unseenConstraint));
});

test("an exhausted summary passes completed work to the current request without advancing coverage", async t => {
  const { chat, history, covered } = await summaryWithGap();
  const settings = await getModelPreferences();
  await saveModelPreferences({ ...settings, callLimits: { ...settings.callLimits, compactionCallsPerTurn: 1 } });
  const inputs: string[] = [];
  t.mock.method(languageModel, "doGenerate", async options => {
    inputs.push(JSON.stringify(options.prompt));
    if (inputs.length === 1) return summaryAnswer(unseenConstraint);
    throw new Error("background summary unavailable");
  });
  const prompts = answers(t);
  assert.match(await wireText(await post({ chatId: chat.id, messages: [...history, latest()] })), /Answered/);
  assert.ok(inputs[0].includes(unseenConstraint), "the successful batch read the exact constraint");
  assert.match(prompts[0], /Incomplete summary from completed batches/);
  assert.ok(prompts[0].includes(unseenConstraint), "the first chat request receives the constraint from the completed batch");
  assert.match(prompts[0], /Incomplete excerpts[\s\S]*verify it with readConversationHistory/);
  await compactionsSettled();
  const chatAfter = await db.chat.findUniqueOrThrow({ where: { id: chat.id } });
  assert.equal(chatAfter.summaryUpToMessageId, covered.id);
  assert.equal(chatAfter.summary, "[Task state v1]\nOld summary of the first turns.");
  const user = await db.message.findFirstOrThrow({ where: { chatId: chat.id, clientMessageId: "latest" } });
  assert.doesNotMatch(user.requestContext ?? "", /Incomplete summary from completed batches/);
});

test("tight context budgets defer specialized tools with intact schemas, validation and authorization", async () => {
  const { prepareToolDefinitions } = await import("@/lib/chat/tool-definitions");
  const { createChatToolSet } = await import("@/tools/execution");
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-tools-")));
  const grant = await createGrant({ path: root });
  try {
    const chat = await db.chat.create({ data: { title: "Tool budget", workspaceGrantId: grant.id } });
    const { activeToolIds, FIND_TOOLS_ID } = await import("@/tools/deferred");
    const full = await createChatToolSet({ chatId: chat.id, budget: contextBudget({ contextLength: 200_000 }) });
    const tools = await createChatToolSet({ chatId: chat.id, budget: contextBudget({ contextLength: 32_000 }) });
    const active = activeToolIds(tools, [])!;
    assert.equal(activeToolIds(full, []), null);
    for (const id of ["readProjectFile", "editProjectFile", "searchProjectFiles", "runTerminalCommand", FIND_TOOLS_ID]) assert.ok(active.includes(id));
    assert.ok(!active.includes("editProjectFiles"));
    const initial = (await prepareToolDefinitions(tools)).filter(tool => active.includes(tool.name));
    assert.ok(estimateTextTokens(JSON.stringify(initial)) < estimateTextTokens(JSON.stringify(await prepareToolDefinitions(full))));
    for (const [id, tool] of Object.entries(full)) {
      assert.equal(tools[id].description, tool.description);
      assert.deepEqual(await asSchema(tools[id].inputSchema).jsonSchema, await asSchema(tool.inputSchema).jsonSchema);
    }
    const originalSchema = asSchema(full.readProjectFile.inputSchema);
    const read = asSchema(tools.readProjectFile.inputSchema);
    const data = { grantId: grant.id, path: "example.ts" };
    assert.deepEqual(await read.validate!(data), await originalSchema.validate!(data));
    assert.equal((await read.validate!({ ...data, startLine: 0 })).success, false);
    assert.equal((await asSchema(tools.editProjectFile.inputSchema).validate!({ ...data, grantId: "other", content: "a" })).success, false);
  } finally {
    await revokeGrant(grant.id);
    rmSync(root, { recursive: true, force: true });
  }
});

for (const prompt of ["Verify release-contract.txt.", "请不要再读取release-contract.txt。", "Cita «release-contract.txt» sin abrir el archivo."]) test("an incomplete summary supplies historical references only: " + prompt, async t => {
  const { chat, covered } = await summaryWithGap(36_000);
  const settings = await getModelPreferences();
  await saveModelPreferences({ ...settings, callLimits: { ...settings.callLimits, compactionCallsPerTurn: 1 } });
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-restore-")));
  const grant = await createGrant({ path: root });
  try {
    const file = "release-contract.txt";
    const untouched = "release-contract.txt.backup";
    writeFileSync(join(root, file), "Current approval code: RELEASE-CURRENT-792\n");
    writeFileSync(join(root, untouched), "UNREQUESTED-FILE-BODY\n");
    await db.chat.update({ where: { id: chat.id }, data: { workspaceGrantId: grant.id } });
    const tools = [file, untouched].map((path, index) => ({ toolName: "readProjectFile", toolCallId: `read-contract-${index}`,
      state: "output-available", input: { grantId: grant.id, path }, output: { path, hash: "old", lines: [{ line: 1, text: "Previously read contract." }] } }));
    await db.message.updateMany({ where: { chatId: chat.id, clientMessageId: "assistant-2" }, data: {
      content: encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "Earlier file reads.", tools }),
    } });
    let calls = 0;
    t.mock.method(languageModel, "doGenerate", async () => {
      if (++calls === 1) return summaryAnswer("The user is preparing a release.");
      throw new Error("background summary unavailable");
    });
    const prompts = answers(t);
    assert.match(await wireText(await post({ chatId: chat.id, messages: [...await loaded(chat.id), latest(prompt)] })), /Answered/);
    assert.match(prompts[0], /Incomplete summary from completed batches[\s\S]*preparing a release/);
    assert.match(prompts[0], /Historical workspace references only[\s\S]*release-contract\.txt[\s\S]*previousHash.*old/);
    assert.doesNotMatch(prompts[0], /RELEASE-CURRENT-792|UNREQUESTED-FILE-BODY/);
    await compactionsSettled();
    assert.equal((await db.chat.findUniqueOrThrow({ where: { id: chat.id } })).summaryUpToMessageId, covered.id);
  } finally {
    await revokeGrant(grant.id);
    rmSync(root, { recursive: true, force: true });
  }
});

test("concurrent handoffs share one allowance even when the previous model can fit the full record", async t => {
  await capacity(14_000);
  const settings = await getModelPreferences();
  settings.contextLimits[`${OTHER_MODEL.providerId}:${OTHER_MODEL.modelId}`] = { contextLength: 100_000, maxOutputTokens: 4096 };
  settings.library = settings.library.map(model => model.modelId === OTHER_MODEL.modelId || model.modelId === CHAT_MODEL_REF.modelId
    ? { ...model, contextLength: model.modelId === OTHER_MODEL.modelId ? 100_000 : 14_000,
      reasoning: null, pricing: { prompt: "0.000001", completion: "0.000003" } } : model);
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings } });
  const allowance = createCompactionAllowance(2);
  const calls: string[] = [];
  t.mock.method(languageModel, "doGenerate", async options => {
    calls.push(JSON.stringify(options.prompt));
    return summaryAnswer("Retained work.");
  });
  const records = [words("Begin", 4000), "End of the long record."];
  const results = await Promise.allSettled(Array.from({ length: 3 }, () => summarizeWithInternalAgent({
    main: CHAT_MODEL_REF, previousModel: OTHER_MODEL, allowance, records,
  })));
  assert.equal(calls.length, 2);
  assert.equal(calls.filter(text => text.includes("End of the long record.")).length, 1);
  assert.deepEqual(allowance, { remaining: 0, exhausted: true });
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  for (const result of results) {
    if (result.status === "fulfilled") assert.deepEqual(result.value.modelRef, OTHER_MODEL);
    else assert.match(result.reason.message, /allowance exhausted/);
  }
});

test("a smaller window can use the last actual model to cover the omitted history in one call", async t => {
  for (const scenario of ["eligible", "high effort", "mandatory thinking", "high effort on a non-reasoning model", "one call left", "previous unavailable", "previous costs more", "auxiliary chosen", "legacy reply", "room for batches"] as const) {
    await t.test(scenario, async t => {
      await capacity(14_000);
      const settings = await getModelPreferences();
      settings.contextLimits[`${OTHER_MODEL.providerId}:${OTHER_MODEL.modelId}`] = { contextLength: 100_000, maxOutputTokens: 4096 };
      const previousReasoning = scenario === "mandatory thinking" ? { mandatory: true } : scenario === "high effort on a non-reasoning model" ? null : undefined;
      settings.library = settings.library.map(model => model.modelId === OTHER_MODEL.modelId || model.modelId === CHAT_MODEL_REF.modelId
        ? { ...model, contextLength: model.modelId === OTHER_MODEL.modelId ? 100_000 : 14_000,
          ...(model.modelId === OTHER_MODEL.modelId ? { reasoning: previousReasoning } : {}),
          pricing: { prompt: model.modelId === OTHER_MODEL.modelId && scenario === "previous costs more" ? "0.000002" : "0.000001", completion: "0.000003" } } : model);
      if (scenario === "auxiliary chosen") settings.auxiliary = CHAT_MODEL_REF;
      if (scenario === "high effort" || scenario === "high effort on a non-reasoning model") settings.thinking.effort = "high";
      await db.workspacePreference.update({ where: { id: "local" }, data: { settings } });
      const { chat, history } = await longChat(5);
      const prior = await db.message.findFirstOrThrow({ where: { chatId: chat.id, role: "assistant" }, orderBy: { createdAt: "desc" } });
      await db.message.update({ where: { id: prior.id }, data: { content: encodePersistedAssistantToolMessage({
        type: "assistant-tool-message", tools: [], text: prior.content, modelLabel: `${CHAT_MODEL_REF.providerId}/${CHAT_MODEL_REF.modelId}`,
        ...(scenario === "legacy reply" ? {} : { answeredBy: OTHER_MODEL }),
      }) } });
      const usesPrevious = scenario === "eligible" || scenario === "high effort on a non-reasoning model";
      const inputs: string[] = [];
      t.mock.method(languageModel, "doGenerate", async options => {
        inputs.push(JSON.stringify(options.prompt));
        if (scenario === "previous unavailable" && inputs.length === 1
          || scenario === "one call left" && inputs.at(-1)?.includes("assistant turn 3 marker-3")) throw new Error("Provider unavailable");
        if (usesPrevious) assert.ok((options.maxOutputTokens ?? Infinity) <= 2048);
        return summaryAnswer("Kept the evidence.");
      });
      const allowance = createCompactionAllowance(scenario === "room for batches" ? 20 : scenario === "one call left" ? 1 : 2);
      const result = await compactForRequest({ chatId: chat.id, messages: history, keepRecent: 2, modelRef: CHAT_MODEL_REF, allowance, allowPreviousModel: true });
      const saved = await db.chat.findUniqueOrThrow({ where: { id: chat.id } });
      if (usesPrevious) {
        assert.equal(inputs.length, 1);
        assert.match(inputs[0], /user turn 0 marker-0[\s\S]*assistant turn 3 marker-3/);
        const boundary = await db.message.findFirstOrThrow({ where: { chatId: chat.id, clientMessageId: "assistant-3" } });
        assert.equal(saved.summaryUpToMessageId, boundary.id);
        assert.equal(saved.summaryModelId, `${OTHER_MODEL.providerId}:${OTHER_MODEL.modelId}`);
        assert.equal(allowance.remaining, 1);
      } else if (scenario === "room for batches") {
        assert.ok(inputs.length > 1);
        assert.equal(saved.summaryModelId, `${CHAT_MODEL_REF.providerId}:${CHAT_MODEL_REF.modelId}`);
        assert.ok(saved.summaryUpToMessageId);
      } else if (scenario === "one call left") {
        assert.equal(inputs.length, 1);
        assert.doesNotMatch(inputs[0], /assistant turn 3 marker-3/);
        assert.deepEqual(allowance, { remaining: 0, exhausted: true });
        assert.ok(result && "draft" in result && result.draft === "Kept the evidence.");
        assert.equal(saved.summaryUpToMessageId, null);
      } else {
        assert.equal(inputs.length, 2);
        if (scenario === "previous unavailable") assert.match(inputs[0], /assistant turn 3 marker-3/);
        else assert.doesNotMatch(inputs[0], /assistant turn 3 marker-3/);
        assert.doesNotMatch(inputs[1], /assistant turn 3 marker-3/);
        assert.ok(result && "draft" in result);
        assert.equal(saved.summaryUpToMessageId, null);
        assert.equal(allowance.exhausted, true);
      }
    });
  }
});

test("consecutive lossy summaries keep traceable user requests and applied revisions across a model downshift", async t => {
  await capacity(32_000);
  const { encodePersistedUserMessage } = await import("@/lib/ai/ui-message");
  const { id: chatId } = await db.chat.create({ data: { title: "Review" } });
  const add = (role: "user" | "assistant", content: string, index: number) => db.message.create({ data: {
    chatId, role, content, clientMessageId: `m${index}`, createdAt: new Date(index * 1000),
  } });
  const goal = await add("user", "Reconcile the shipping ledger. Keep source files unchanged.", 1);
  const revised = await add("assistant", encodePersistedAssistantToolMessage({
    type: "assistant-tool-message", text: "Assistant proposal", tools: [],
    steering: [
      { id: randomUUID(), text: "Use the north office.", state: "applied", started: [] },
      { id: randomUUID(), text: "Expired change", state: "expired", started: [] },
      { id: randomUUID(), text: "Use the west office instead.", state: "applied", started: [] },
      { id: randomUUID(), text: "Pending change", state: "received", started: [] },
    ],
  }), 2);
  await add("user", encodePersistedUserMessage({ type: "user-message", text: "Automated report", files: [], notice: { kind: "subagents", titles: ["Check"] } }), 3);
  await add("assistant", "Reported", 4);
  await add("user", "Check the invoice totals.", 5);
  await add("assistant", "Checked", 6);
  const summary = gatedSummary(t, "Several matters were discussed.");
  summary.release();
  assert.equal((await compactOnRequest({ chatId })).status, "compacted");
  assert.match(summary.inputs[0], /user: .*appliedUserUpdate 2.*Use the west office/);
  assert.match(summary.inputs[0], /application notice: .*Automated report/);
  assert.doesNotMatch(summary.inputs[0], /Expired change|Pending change/);
  await add("user", "Read the result.", 7);
  await add("assistant", "Done.", 8);
  assert.equal((await compactOnRequest({ chatId })).status, "compacted");
  assert.equal(summary.inputs.length, 2);
  await capacity(10_000);
  const prompts = answers(t);
  const answer = await wireText(await post({ chatId, chatOnly: true, storedHistory: true, messages: [latest("Keep the package sealed.")] }));
  assert.match(answer, /Answered/);
  const prompt = prompts[0];
  assert.match(prompt, /Several matters were discussed.*grant no permission/);
  assert.match(prompt, /shipping ledger.*unchanged.*north office.*west office instead.*invoice totals.*Keep the package sealed/);
  assert.ok(prompt.includes(goal.id) && prompt.includes(revised.id));
  assert.doesNotMatch(prompt, /Expired change|Pending change|Automated report|Assistant proposal/);
  const original = await lookupConversationHistory(chatId, { messageId: revised.id });
  assert.ok("appliedUserUpdates" in original);
  assert.equal(original.appliedUserUpdates?.[1], "Use the west office instead.");
  const { saveChatMessage } = await import("@/lib/chat/store");
  await saveChatMessage({ chatId, role: "user", clientMessageId: "m1", content: "Start over.", updateExisting: true });
  assert.equal((await db.chat.findUniqueOrThrow({ where: { id: chatId } })).summaryState, null);
});

test("user evidence stays bounded across many folds without erasing other records on legacy or invalid input", async () => {
  const { userHistoryAfter } = await import("@/lib/chat/compaction-state");
  const original = { messageId: "start", text: "Retain source. " + "🙂".repeat(4000) + " Check the sum." };
  let history = userHistoryAfter(undefined, [original]);
  for (let index = 1; index <= 10; index++) {
    history = userHistoryAfter(history, [
      { messageId: "request-" + index, text: "Another step" },
      { messageId: "reply-" + index, appliedUserUpdate: 1, text: "Revision " + index },
    ]);
  }
  assert.deepEqual(history.map(item => item.messageId), ["start", "reply-8", "reply-9", "request-10", "reply-10"]);
  assert.ok(history[0].text.length <= 512);
  assert.match(history[0].text, /^Retain source\. (?:🙂)+\n… \[truncated\] …\n(?:🙂)+ Check the sum\.$/u);
  const state = readSummaryState(JSON.stringify({ userHistory: history }));
  assert.deepEqual(foldIntoState(state, { calls: ["call"] }).userHistory, history);
  assert.deepEqual(foldIntoState(readSummaryState('{"userHistory":[]}'), {}).userHistory, [], "an empty backfill must not be scanned again");
  for (const userHistory of [undefined, [original], [...history, ...history]]) {
    const decoded = readSummaryState(JSON.stringify({ userHistory, log: ["unchanged"] }));
    assert.equal(decoded.userHistory, undefined);
    assert.deepEqual(decoded.log, ["unchanged"]);
  }
});

for (const path of ["stored", "in-turn"] as const) {
  test(`${path} folds extend a legacy summary with user sources without replaying covered work`, async t => {
    const { attemptOlderTurnSummary } = await import("@/lib/chat/summary");
    const { encodePersistedUserMessage } = await import("@/lib/ai/ui-message");
    const { id: chatId } = await db.chat.create({ data: { title: "Upgrade" } });
    const row = (id: string, role: "user" | "assistant", content: string) =>
      ({ chatId, id, clientMessageId: `client-${id}`, createdAt: new Date(1000), role, content });
    const reply = (id: string, text: string) => row(id, "assistant", encodePersistedAssistantToolMessage({
      type: "assistant-tool-message", text: "Earlier assistant proposal",
      steering: [{ id: randomUUID(), text: "Unconfirmed", state: "expired", started: [] },
        { id: randomUUID(), text, state: "applied", started: [] }],
      tools: [{ toolCallId: "old-edit", toolName: "editProjectFile", state: "output-available",
        input: { path: "old.txt" }, output: { path: "old.txt", added: 1 } }],
    }));
    await db.message.createMany({ data: [
      row("a", "user", encodePersistedUserMessage({ type: "user-message", text: "Automated notice", files: [], notice: { kind: "subagents", titles: ["Result"] } })),
      row("b", "user", "Preserve the signed original."), reply("c", "Use the 2024 exhibit."),
      ...Array.from({ length: 65 }, (_, i) => row("d" + String(i).padStart(2, "0"), "user", "Check " + i)),
      reply("e", "Use the 2025 exhibit instead."), row("f", "user", "Prepare the table."), row("g", "assistant", "Prepared."),
      row("h", "user", "Uncovered request"),
    ] });
    const previous = "[Task state v1]\nEarlier work";
    await db.chat.update({ where: { id: chatId }, data: { summary: previous, summaryRevision: 0, summaryUpToMessageId: "e",
      summaryState: JSON.stringify({ log: ["Original record"] }) } });
    const ids = ["client-f", "client-g"];
    const summary = gatedSummary(t, "Folded a new exchange.");
    summary.release();
    if (path === "stored") {
      assert.ok(await attemptOlderTurnSummary({ chatId, messages: ids.map(id => ({ id })), keepRecent: 0, force: true, modelRef: CHAT_MODEL_REF }));
      assert.equal(summary.inputs.length, 1);
      assert.match(summary.inputs[0], /Earlier work.*Prepare the table/);
      assert.doesNotMatch(summary.inputs[0], /signed original|exhibit|old-edit|Uncovered request/);
    } else {
      assert.ok(await commitTurnFold({ chatId, historyRevision: 0, expected: previous, summary: "Folded a new exchange.",
        change: {}, coveredMessageIds: ids, modelId: "test" }));
      assert.equal(summary.inputs.length, 0);
    }
    const saved = await db.chat.findUniqueOrThrow({ where: { id: chatId } });
    assert.equal(saved.summaryUpToMessageId, "g");
    const state = readSummaryState(saved.summaryState);
    assert.deepEqual(state.log, ["Original record"]);
    assert.deepEqual(state.userHistory, [
      { messageId: "b", text: "Preserve the signed original." },
      { messageId: "c", appliedUserUpdate: 1, text: "Use the 2024 exhibit." },
      { messageId: "e", appliedUserUpdate: 1, text: "Use the 2025 exhibit instead." },
      { messageId: "f", text: "Prepare the table." },
    ]);
    assert.ok(await commitTurnFold({ chatId, historyRevision: 0, expected: saved.summary, summary: "Extended.", change: {},
      coveredMessageIds: ["client-h"], modelId: "test", onSaved: history => {
        assert.deepEqual(history?.map(item => item.messageId), ["b", "c", "e", "h"]);
      } }));
  });
}

test("an in-turn fold advances only across continuous evidence from the current history", async () => {
  const { chat, history, covered, message } = await summaryWithGap();
  const read = () => db.chat.findUniqueOrThrow({ where: { id: chat.id } });
  const original = await read();
  const folded = { chatId: chat.id, historyRevision: original.historyRevision, expected: original.summary, summary: unseenConstraint, change: {}, modelId: "openrouter:m" };
  const throughNextTurn = history.slice(4, 8).map(item => item.id);
  const onSaved = () => assert.fail("a refused fold cannot publish stale user evidence");
  assert.equal(await commitTurnFold({ ...folded, onSaved, coveredMessageIds: throughNextTurn.filter(id => id !== "user-2") }), false);
  assert.equal((await read()).summaryUpToMessageId, covered.id);

  const { saveChatMessage } = await import("@/lib/chat/store");
  await saveChatMessage({ chatId: chat.id, role: "user", clientMessageId: message.clientMessageId!, content: "Revised requirements", updateExisting: true });
  assert.equal(await commitTurnFold({ ...folded, onSaved, coveredMessageIds: throughNextTurn }), false);
  assert.equal((await read()).summaryUpToMessageId, covered.id);

  const revised = await read();
  let historyText = "";
  assert.equal(await commitTurnFold({ ...folded, historyRevision: revised.historyRevision, expected: revised.summary, summary: "Revised requirements", coveredMessageIds: throughNextTurn.slice(0, 2),
    onSaved: entries => { historyText = JSON.stringify(entries); } }), true);
  assert.match(historyText, /user turn 0/);
  assert.match(historyText, /Revised requirements/);
  assert.doesNotMatch(historyText, new RegExp(unseenConstraint));
  assert.equal(await commitTurnFold({ ...folded, historyRevision: revised.historyRevision, expected: "Revised requirements",
    summary: "Follow-up", coveredMessageIds: throughNextTurn }), true);
  const newBoundary = await db.message.findFirstOrThrow({ where: { chatId: chat.id, clientMessageId: throughNextTurn.at(-1) } });
  assert.equal((await read()).summaryUpToMessageId, newBoundary.id);
});

test("a summary survives the turns after it: saving an answer leaves it, and only rewriting what it covers clears it", async () => {
  const { saveChatMessage } = await import("@/lib/chat/store");
  const { chat } = await longChat(3);
  const covered = await db.message.findFirstOrThrow({ where: { chatId: chat.id, clientMessageId: "assistant-1" } });
  await db.chat.update({ where: { id: chat.id }, data: { summary: "Kept", summaryUpToMessageId: covered.id, summaryRevision: 0, summaryModelId: "m" } });
  const read = () => db.chat.findUniqueOrThrow({ where: { id: chat.id } });
  // A new answer, saved the way every turn saves one.
  await saveChatMessage({ chatId: chat.id, role: "assistant", content: "New answer", clientMessageId: "new-answer", updateExisting: true });
  assert.equal((await read()).summary, "Kept");
  assert.equal((await read()).historyRevision, 0, "appending changes no history");
  // An answer continuing after an approval rewrites a message the summary ends before.
  await saveChatMessage({ chatId: chat.id, role: "assistant", content: "Continued answer", clientMessageId: "new-answer", updateExisting: true });
  const continued = await read();
  assert.equal(continued.summary, "Kept");
  assert.equal(continued.historyRevision, 1, "a summary still being written from the old text is refused");
  assert.equal(continued.summaryRevision, 1, "the stored one stays valid");
  // Rewriting what it covers makes it wrong.
  await saveChatMessage({ chatId: chat.id, role: "assistant", content: "Edited", clientMessageId: "assistant-0", updateExisting: true });
  const edited = await read();
  assert.equal(edited.summary, null);
  assert.equal(edited.summaryUpToMessageId, null);
  assert.equal(edited.historyRevision, 2);
});

test("a finished turn folds only once the window is nearly used, and only one job runs per conversation", async t => {
  await capacity(32_000);
  const summary = gatedSummary(t);
  const short = await db.chat.create({ data: { title: "Short" } });
  await db.message.create({ data: { chatId: short.id, role: "user", clientMessageId: "u", content: "Hello" } });
  assert.equal(await compactAfterTurn({ chatId: short.id, modelRef: CHAT_MODEL_REF }), null);
  assert.equal(summary.inputs.length, 0, "a short conversation costs no model call");
  const { chat } = await longChat();
  const first = compactAfterTurn({ chatId: chat.id, modelRef: CHAT_MODEL_REF });
  const second = compactAfterTurn({ chatId: chat.id, modelRef: CHAT_MODEL_REF });
  assert.equal(first, second, "the same job");
  await summary.reached;
  summary.release();
  assert.ok(await first);
  const calls = summary.inputs.length;
  const saved = await db.chat.findUniqueOrThrow({ where: { id: chat.id } });
  assert.ok(saved.summaryUpToMessageId);
  // Done now: nothing new to fold, so no further call.
  await compactAfterTurn({ chatId: chat.id, modelRef: CHAT_MODEL_REF });
  assert.equal(summary.inputs.length, calls);
});

test("concurrent manual folds claim the conversation before reading what remains to summarize", async t => {
  await capacity(200_000);
  const { chat } = await longChat(4);
  const summary = gatedSummary(t);
  const requests = [compactOnRequest({ chatId: chat.id }), compactOnRequest({ chatId: chat.id })];
  await summary.reached;
  summary.release();
  const results = await Promise.all(requests);
  assert.deepEqual(results.map(item => item.status).sort(), ["compacted", "nothing"]);
  assert.equal(summary.inputs.length, 1);
});

test("a request can still fold when the concurrent background check finds room", async t => {
  await capacity(200_000);
  const { chat, history } = await longChat(4);
  const summary = gatedSummary(t);
  const check = compactAfterTurn({ chatId: chat.id, modelRef: CHAT_MODEL_REF });
  const request = compactForRequest({ chatId: chat.id, messages: history, keepRecent: 2, modelRef: CHAT_MODEL_REF, allowance: createCompactionAllowance(1) });
  assert.equal(await check, null);
  summary.release();
  const result = await request;
  assert.ok(result && "summary" in result);
  assert.equal(summary.inputs.length, 1);
  assert.match(summary.inputs[0], /assistant turn 2 marker-2/);
});

test("a waiting request shares the existing fold and only summarizes a longer uncovered interval", async t => {
  await capacity(200_000);
  const { chat, history } = await longChat(4);
  const summary = gatedSummary(t);
  const request = (keepRecent: number) => compactForRequest({ chatId: chat.id, messages: history, keepRecent, modelRef: CHAT_MODEL_REF, allowance: createCompactionAllowance(1) });
  const first = request(4);
  await summary.reached;
  const shared = request(4), longer = request(2);
  summary.release();
  const [one, two, three] = await Promise.all([first, shared, longer]);
  assert.equal(one, two);
  assert.ok(one && "summary" in one && three && "summary" in three && one.upToMessageId !== three.upToMessageId);
  assert.equal(summary.inputs.length, 2);
  assert.match(summary.inputs[1], /Lisbon[\s\S]*assistant turn 2 marker-2/);
  assert.doesNotMatch(summary.inputs[1], /assistant turn 1 marker-1/);
});

test("a cancelled waiter leaves a running summary intact without starting a second fold", async t => {
  await capacity(200_000);
  const { chat, history } = await longChat(4);
  const summary = gatedSummary(t);
  const first = compactForRequest({ chatId: chat.id, messages: history, keepRecent: 4, modelRef: CHAT_MODEL_REF, allowance: createCompactionAllowance(1) });
  await summary.reached;
  const abort = new AbortController(), allowance = createCompactionAllowance(1);
  const next = compactForRequest({ chatId: chat.id, messages: history, keepRecent: 2, modelRef: CHAT_MODEL_REF, allowance, signal: abort.signal });
  abort.abort();
  summary.release();
  assert.ok(await first);
  assert.equal(await next, null);
  assert.equal(allowance.remaining, 1);
  assert.equal(summary.inputs.length, 1);
});

test("a job cannot overwrite a history that moved on, a deleted conversation, or run through a restore", async t => {
  await capacity(32_000);
  const edited = await longChat();
  const summary = gatedSummary(t);
  const job = compactAfterTurn({ chatId: edited.chat.id, modelRef: CHAT_MODEL_REF });
  await summary.reached;
  await assert.rejects(exclusiveDataOperation(async () => null), { code: "CONFLICT" }, "a restore waits for the job to write");
  await db.chat.update({ where: { id: edited.chat.id }, data: { historyRevision: { increment: 1 } } });
  summary.release();
  assert.equal(await job, null);
  assert.equal((await db.chat.findUniqueOrThrow({ where: { id: edited.chat.id } })).summary, null);
  assert.equal(await exclusiveDataOperation(async () => "free"), "free");

  t.mock.restoreAll();
  t.mock.method(console, "error", () => {}); t.mock.method(console, "info", () => {});
  const removed = await longChat();
  const again = gatedSummary(t);
  const second = compactAfterTurn({ chatId: removed.chat.id, modelRef: CHAT_MODEL_REF });
  await again.reached;
  await db.chat.delete({ where: { id: removed.chat.id } });
  again.release();
  assert.equal(await second, null);
});

test("the internal sub-agent model does the summaries when chosen, and the conversation's model otherwise", async t => {
  await capacity(32_000);
  assert.deepEqual(await internalAgentModel(CHAT_MODEL_REF), CHAT_MODEL_REF, "none chosen");
  const current = await getModelPreferences();
  assert.equal(preferencesSchema.safeParse({ ...current, auxiliary: { providerId: "openrouter", modelId: "not/in-library" } }).success, false);
  await saveModelPreferences({ ...current, auxiliary: OTHER_MODEL });
  assert.deepEqual(await internalAgentModel(CHAT_MODEL_REF), OTHER_MODEL);
  const { chat } = await longChat();
  t.mock.method(languageModel, "doGenerate", async () => summaryAnswer("Earlier: Lisbon."));
  await compactAfterTurn({ chatId: chat.id, modelRef: CHAT_MODEL_REF });
  assert.equal((await db.chat.findUniqueOrThrow({ where: { id: chat.id } })).summaryModelId, `${OTHER_MODEL.providerId}:${OTHER_MODEL.modelId}`);
  await removeModel(OTHER_MODEL);
  assert.equal((await getModelPreferences()).auxiliary, null, "removing it from the library clears the choice");
  assert.deepEqual(await internalAgentModel(CHAT_MODEL_REF), CHAT_MODEL_REF);
  const { auxiliary: _dropped, ...older } = await getModelPreferences();
  assert.equal(preferencesSchema.parse(older).auxiliary, null, "settings saved before this existed still read");
});

for (const source of ["records", "conversation"] as const) test(`the summary of the ${source} credits the fallback that wrote it`, async t => {
  const { providerState } = await import("../helpers/model-provider");
  const { clearChatDegradations, observeLanguageModel } = await import("@/lib/models/observe-language");
  clearChatDegradations();
  t.after(clearChatDegradations);
  const settings = await getModelPreferences();
  settings.chat.fallback = OTHER_MODEL;
  await saveModelPreferences(settings);
  await db.modelRequest.deleteMany({ where: { source: "summary" } });
  providerState.chatFactory = (ref, options) => observeLanguageModel(languageModel, ref, () => languageModel, options);
  const prompts: string[] = [];
  t.mock.method(languageModel, "doGenerate", async options => {
    prompts.push(JSON.stringify(options.prompt));
    if (prompts.length === 1) throw Object.assign(new Error("Model unavailable"), { statusCode: 404 });
    return summaryAnswer("The fallback wrote this handoff.");
  });
  let credited: string | null;
  if (source === "records") {
    const { chat } = await longChat(2);
    assert.equal((await compactOnRequest({ chatId: chat.id })).status, "compacted");
    const saved = await db.chat.findUniqueOrThrow({ where: { id: chat.id } });
    assert.match(saved.summary!, /fallback wrote/);
    credited = saved.summaryModelId;
    assert.match(prompts[0], /New evidence to fold in/);
  } else {
    const allowance = createCompactionAllowance(1);
    const result = await summarizeWithInternalAgent({ main: CHAT_MODEL_REF, allowance, records: ["record"],
      conversation: { system: "Review", messages: [{ role: "user", content: "Check the current shipment." }] } });
    assert.deepEqual(allowance, { remaining: 0, exhausted: false });
    assert.match(prompts[0], /Check the current shipment/);
    assert.match(result.state, /fallback wrote/);
    credited = `${result.modelRef.providerId}:${result.modelRef.modelId}`;
  }
  assert.equal(prompts.length, 2);
  const attempts = await db.modelRequest.findMany({ where: { source: "summary" }, orderBy: { fallback: "asc" },
    select: { status: true, modelProvider: true, modelId: true, fallback: true } });
  assert.deepEqual(attempts, [
    { status: "error", modelProvider: CHAT_MODEL_REF.providerId, modelId: CHAT_MODEL_REF.modelId, fallback: false },
    { status: "success", modelProvider: OTHER_MODEL.providerId, modelId: OTHER_MODEL.modelId, fallback: true },
  ]);
  assert.equal(credited, `${attempts[1].modelProvider}:${attempts[1].modelId}`);
});

test("a scheduled summary keeps the batch budget and credits the last writer after switching back", async t => {
  const { providerState } = await import("../helpers/model-provider");
  const { clearChatDegradations, observeLanguageModel } = await import("@/lib/models/observe-language");
  clearChatDegradations();
  t.after(clearChatDegradations);
  await capacity(8192);
  const settings = await getModelPreferences();
  settings.chat.fallback = OTHER_MODEL;
  settings.contextLimits[`openrouter:${OTHER_MODEL.modelId}`] = { contextLength: 32_000, maxOutputTokens: 1024 };
  settings.callLimits.backgroundMaxEstimatedUsd = 1;
  for (const ref of [CHAT_MODEL_REF, OTHER_MODEL]) {
    settings.rates[`openrouter:${ref.modelId}`] = { inputPerMillion: 1, outputPerMillion: 2, perRequest: null };
  }
  await saveModelPreferences(settings);
  await db.modelRequest.deleteMany({ where: { source: "summary" } });
  const spent = async () => (await db.modelCallDay.aggregate({ _sum: { estimatedUsd: true } }))._sum.estimatedUsd ?? 0;
  const before = await spent();
  providerState.chatFactory = (ref, options) => observeLanguageModel(languageModel, ref, () => languageModel, options);
  const limits: (number | undefined)[] = [];
  t.mock.method(languageModel, "doGenerate", async options => {
    limits.push(options.maxOutputTokens);
    if (limits.length === 1 || limits.length === 3) throw Object.assign(new Error("Unavailable"), { statusCode: 404 });
    return summaryAnswer(limits.length === 2 ? "First batch." : "Both batches.");
  });
  const allowance = createCompactionAllowance(2);
  let checks = 0;
  const result = await summarizeWithInternalAgent({ main: CHAT_MODEL_REF, allowance, scheduled: true,
    beforeSubmit: async () => { checks++; }, records: ["1".repeat(7000)] });
  assert.deepEqual(limits, [2048, 1024, 1024, 2048]);
  assert.equal(checks, 4);
  assert.deepEqual(allowance, { remaining: 0, exhausted: false });
  assert.deepEqual(result.modelRef, CHAT_MODEL_REF);
  assert.match(result.state, /Both batches/);
  const attempts = await db.modelRequest.findMany({ where: { source: "summary" } });
  assert.equal(attempts.length, 4);
  assert.ok(attempts.every(attempt => (attempt.estimatedUsd ?? 0) > 0));
  assert.ok(Math.abs(await spent() - before - attempts.reduce((sum, attempt) => sum + attempt.estimatedUsd!, 0)) < 1e-9);
});

test("a person can fold a conversation from the slash menu, naming what to keep, and the next request starts from it", async t => {
  await capacity(200_000);
  const { chat, history } = await longChat(4);
  const inputs: { system: string; prompt: string }[] = [];
  t.mock.method(languageModel, "doGenerate", async options => {
    inputs.push({ system: JSON.stringify(options.prompt[0]), prompt: JSON.stringify(options.prompt) });
    return summaryAnswer("Earlier: agreed on Lisbon in May.");
  });
  const run = async (input: Record<string, unknown>, chatId: string = chat.id) => { const response = await runTool({ tool: "compactContext", input, chatId }); return { status: response.status, body: await response.json() }; };
  const done = await run({ focus: "keep the travel dates" });
  assert.equal(done.status, 200);
  assert.equal(done.body.data.status, "compacted");
  assert.equal(inputs.length, 1);
  assert.match(inputs[0].system, /keep the travel dates/);
  assert.match(inputs[0].prompt, /marker-2/, "turns before the latest exchange are folded");
  assert.doesNotMatch(inputs[0].prompt, /marker-3/, "the latest exchange is kept as it is");
  // Nothing new since: asking again costs no call.
  assert.equal((await run({})).body.data.status, "nothing");
  assert.equal(inputs.length, 1);
  // The window now starts after the summary, though the browser still sends every turn.
  const prompts = answers(t);
  await wireText(await post({ chatId: chat.id, messages: [...history, latest()] }));
  assert.match(prompts[0], /agreed on Lisbon in May/);
  assert.doesNotMatch(prompts[0], /marker-1/);
  assert.match(prompts[0], /marker-3/);

  const single = await db.chat.create({ data: { title: "New" } });
  await db.message.create({ data: { chatId: single.id, role: "user", clientMessageId: "only", content: "Hello" } });
  assert.equal((await run({}, single.id)).body.data.status, "nothing", "nothing to fold in a first exchange");
  assert.equal((await run({}, "missing-chat")).status, 404);
  const failing = await longChat(3);
  t.mock.restoreAll();
  t.mock.method(console, "error", () => {}); t.mock.method(console, "info", () => {});
  t.mock.method(languageModel, "doGenerate", async () => { throw new Error("provider down"); });
  assert.equal((await run({}, failing.chat.id)).status, 502, "a person who asked hears that it failed");
  assert.equal(getToolDescriptor("compactContext")?.surface.template, "always");
});

test("a later turn gets the real tool records in full, and a call that never finished stays only as a note", async t => {
  const chat = await db.chat.create({ data: { title: "Records" } });
  const output = { body: `FULL-OUTPUT ${"file contents line\n".repeat(600)}END-OF-OUTPUT` };
  await db.message.create({ data: { chatId: chat.id, role: "user", clientMessageId: "u1", content: "Read it", createdAt: new Date(1000) } });
  await db.message.create({ data: { chatId: chat.id, role: "assistant", clientMessageId: "a1", createdAt: new Date(2000), content: encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "It says this.", reasoning: "PRIVATE-REASONING", tools: [
    { toolName: "searchKnowledge", toolCallId: "done", state: "output-available", input: { query: "q" }, output, approval: { id: "settled", approved: true } },
    { toolName: "createTask", toolCallId: "never-finished", state: "input-available", input: { title: "x", prompt: "Do it.", cron: "0 9 * * *", timeZone: "UTC" } },
  ] }) } });
  const prompts = answers(t);
  await wireText(await post({ chatId: chat.id, messages: [...await loaded(chat.id), { id: "u2", role: "user", parts: [{ type: "text", text: "And then?" }] }] }));
  const prompt = JSON.parse(prompts[0]) as { role: string; content: unknown }[];
  const roles = prompt.map(message => message.role);
  assert.deepEqual(roles.slice(1), ["user", "assistant", "tool", "assistant", "user"], "calls, then results, then the answer");
  assert.match(prompts[0], /END-OF-OUTPUT/, "nothing is cut while there is room");
  assert.doesNotMatch(prompts[0], /PRIVATE-REASONING/);
  assert.doesNotMatch(prompts[0], /"toolCallId":"never-finished"/);
  assert.match(prompts[0], /It says this/);
  assert.match(prompts[0], /never-finished/, "it is still mentioned as a note");
  assert.doesNotMatch(JSON.stringify(prompt.at(-1)), /Incomplete excerpts/);
});

test("an old tool turn keeps its calls and text without replaying unattributed reasoning", () => {
  const turn: UIMessage = { id: "a", role: "assistant", parts: [
    { type: "reasoning", text: "thought", state: "done" }, { type: "text", text: "Done" },
    { type: "tool-webSearch", toolCallId: "c", state: "output-available", input: {}, output: { hits: 1 } },
  ] as UIMessage["parts"] };
  const ask: UIMessage = { id: "u", role: "user", parts: [{ type: "text", text: "go" }] };
  const earlier: UIMessage = { id: "u0", role: "user", parts: [{ type: "text", text: "before" }] };
  const types = (options: Parameters<typeof buildChatContext>[1], message = turn) => buildChatContext([earlier, message, ask], options).messages[1].parts.map(part => part.type);
  assert.deepEqual(types({ toolRecords: { reasoningModel: { providerId: "deepseek", modelId: "deepseek-flash" } } }), ["tool-webSearch", "step-start", "text"]);
  assert.deepEqual(types({ toolRecords: {} }), ["tool-webSearch", "step-start", "text"]);
  assert.deepEqual(types({}), ["text"], "without tools, a record of them would be refused");
  const noReasoning = { ...turn, parts: turn.parts.filter(part => part.type !== "reasoning") };
  assert.deepEqual(types({ toolRecords: {} }, noReasoning), ["tool-webSearch", "step-start", "text"], "the record stays without reasoning");
  const noText = { ...turn, parts: turn.parts.filter(part => part.type === "tool-webSearch") };
  const ending = buildChatContext([earlier, noText, ask], { toolRecords: {} }).messages[1].parts.at(-1)!;
  assert.equal(ending.type, "text", "a turn always ends in text, so it cannot read as a tool loop still running");
});

test("there is one summary: it leads the prompt, and tool work folded during a turn is not sent or summarized again", async t => {
  const chat = await db.chat.create({ data: { title: "One summary" } });
  await db.message.create({ data: { chatId: chat.id, role: "user", clientMessageId: "u1", content: "Run them", createdAt: new Date(1000) } });
  await db.message.create({ data: { chatId: chat.id, role: "assistant", clientMessageId: "a1", createdAt: new Date(2000), content: encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "Both ran.", tools: [
    { toolName: "searchKnowledge", toolCallId: "folded-call", state: "output-available", input: { query: "old" }, output: { body: "FOLDED-RESULT" } },
    { toolName: "searchKnowledge", toolCallId: "kept-call", state: "output-available", input: { query: "new" }, output: { body: "KEPT-RESULT" } },
  ] }) } });
  assert.equal(await commitTurnFold({ chatId: chat.id, historyRevision: chat.historyRevision, expected: null, summary: "[Task state v1]\nFolded the first search.", change: { calls: ["folded-call"], toolCalls: [{ toolName: "readProjectFile", input: { grantId: "g", path: "a.ts" } }, { toolName: "readPluginSkill", input: { packageId: "pkg" } }] }, modelId: "openrouter:m" }), true);
  const saved = await db.chat.findUniqueOrThrow({ where: { id: chat.id } });
  assert.equal(saved.summaryUpToMessageId, null, "it ends at no message yet");
  assert.deepEqual(JSON.parse(saved.summaryState!), { calls: ["folded-call"], files: [{ grantId: "g", path: "a.ts" }], log: [] });
  assert.equal(await commitTurnFold({ chatId: chat.id, historyRevision: chat.historyRevision, expected: null, summary: "stale", change: {}, modelId: "m" }), false, "a fold from before another write is refused");
  assert.equal((await db.chat.findUniqueOrThrow({ where: { id: chat.id } })).summary, "[Task state v1]\nFolded the first search.");

  const prompts = answers(t);
  await wireText(await post({ chatId: chat.id, messages: [...await loaded(chat.id), { id: "u2", role: "user", parts: [{ type: "text", text: "Next?" }] }] }));
  const prompt = JSON.parse(prompts[0]) as { role: string; content: { type: string; text?: string }[] }[];
  assert.equal(prompt[1].role, "user");
  assert.match(JSON.stringify(prompt[1]), /Summary of earlier conversation[\s\S]*Folded the first search/);
  assert.doesNotMatch(prompts[0], /FOLDED-RESULT/);
  assert.match(prompts[0], /KEPT-RESULT/);

  // Folding the stored turn later skips what the summary already holds.
  const inputs: string[] = [];
  t.mock.method(languageModel, "doGenerate", async options => { inputs.push(JSON.stringify(options.prompt)); return summaryAnswer("Everything so far."); });
  const response = await runTool({ tool: "compactContext", input: {}, chatId: chat.id });
  assert.equal((await response.json()).data.status, "compacted");
  assert.doesNotMatch(inputs[0], /FOLDED-RESULT/);
  assert.match(inputs[0], /KEPT-RESULT/);
  assert.match(inputs[0], /Folded the first search/, "built on the summary");
  const after = await db.chat.findUniqueOrThrow({ where: { id: chat.id } });
  assert.ok(after.summaryUpToMessageId, "now it ends at a message");
  assert.deepEqual(readSummaryState(after.summaryState).calls, [], "the whole message is covered, so its call ID is free to be reused");
  assert.equal(readSummaryState(after.summaryState).textOnly, undefined, "retiring a tool id cannot make a mixed handoff safe for a child");
  assert.deepEqual(readSummaryState(after.summaryState).files, [{ grantId: "g", path: "a.ts" }]);
});

test("extending a summary never replays an older file version over a later observation", async t => {
  const chat = await db.chat.create({ data: { title: "Restored version" } });
  const read = { toolName: "readProjectFile", toolCallId: "read", state: "output-available" as const,
    input: { grantId: "g", path: "a.ts" }, output: { path: "a.ts", hash: "old" } };
  await db.message.create({ data: { chatId: chat.id, role: "assistant", content: encodePersistedAssistantToolMessage({
    type: "assistant-tool-message", text: "Read the file", tools: [read],
  }), createdAt: new Date(1000) } });
  await db.message.create({ data: { chatId: chat.id, role: "user", content: "Continue", createdAt: new Date(2000) } });
  const summary = "[Task state v1]\nRead the file";
  assert.ok(await commitTurnFold({ chatId: chat.id, historyRevision: chat.historyRevision, expected: null, summary,
    change: { calls: ["read"], toolCalls: [read, { ...read, toolCallId: "later", output: { path: "a.ts", hash: "new" } }] }, modelId: "openrouter:m" }));
  assert.ok(await keepRestoredContext({ chatId: chat.id, expected: summary, restored: { text: "Reference", workspaceId: null, version: 3 } }));
  t.mock.method(languageModel, "doGenerate", async () => summaryAnswer("Earlier work"));
  assert.equal((await compactOnRequest({ chatId: chat.id })).status, "compacted");
  const state = readSummaryState((await db.chat.findUniqueOrThrow({ where: { id: chat.id } })).summaryState);
  assert.equal(state.files[0].hash, "new");
  assert.deepEqual(state.calls, []);
});

test("after a fold only file references come back, within bounds, and only from this conversation's folder", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-restore-")));
  try {
    writeFileSync(join(root, "small.ts"), "export const answer = 42;\n");
    writeFileSync(join(root, "large.ts"), "const x = 1234567890;\n".repeat(2000));
    writeFileSync(join(root, "shown.ts"), "already in the conversation\n");
    const grant = await createGrant({ path: root });
    const state = foldIntoState(EMPTY_SUMMARY_STATE, { toolCalls: ["small.ts", "large.ts", "shown.ts", "deleted.ts"].map(path => ({ toolName: "readProjectFile", input: { grantId: grant.id, path } })).concat([{ toolName: "readProjectFile", input: { grantId: "another-folder", path: "other.ts" } }]) });
    const inputTokens = 181_000;
    const inUse = new Set(["shown.ts"]);
    const text = await restoredContext({ state, inUse, workspaceId: grant.id, allowFiles: true, inputTokens });
    assert.match(text, /small\.ts/);
    assert.match(text, /large\.ts/);
    assert.doesNotMatch(text, /1234567890|export const answer/);
    assert.doesNotMatch(text, /shown\.ts|already in the conversation/, "what is still in the conversation is not repeated");
    assert.doesNotMatch(text, /deleted\.ts|other\.ts/);
    assert.equal(await restoredContext({ state, inUse, workspaceId: grant.id, allowFiles: false, inputTokens }), "", "a template without file access gets none");
    assert.equal(await restoredContext({ state, inUse, workspaceId: null, allowFiles: true, inputTokens }), "");
    const many = foldIntoState(EMPTY_SUMMARY_STATE, { toolCalls: Array.from({ length: 8 }, (_, index) => { writeFileSync(join(root, `f${index}.ts`), `file ${index}\n`); return { toolName: "editProjectFile", input: { grantId: grant.id, path: `f${index}.ts` } }; }) });
    const recent = await restoredContext({ state: many, inUse: new Set(), workspaceId: grant.id, allowFiles: true, inputTokens });
    assert.equal(recent.match(/f\d\.ts/g)?.length, 5, "the five most recent");
    assert.match(recent, /f7\.ts/); assert.doesNotMatch(recent, /f2\.ts/);
    // Size changes on disk do not affect the number of references.
    for (let index = 0; index < 5; index++) writeFileSync(join(root, `f${index + 3}.ts`), `const value = ${"1234567890".repeat(100)};\n`);
    const tight = await restoredContext({ state: many, inUse: new Set(), workspaceId: grant.id, allowFiles: true, inputTokens: 15_000 });
    assert.ok(estimateTextTokens(tight) <= 15_000 * RESTORED_SHARE, `used ${estimateTextTokens(tight)}`);
    assert.match(tight, /Historical workspace references/);
    assert.doesNotMatch(tight, /1234567890/);
    assert.equal(tight.match(/f\d\.ts/g)?.length, 5, "every file is still named");
    await revokeGrant(grant.id);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a matching legacy snapshot cannot restore a skill body or load a replacement package", async t => {
  const packageId = "pkg.earlier";
  await db.pluginPackage.create({ data: { id: "replacement", packageId, enabled: true, digest: "b".repeat(64),
    manifest: { format: "ria-plugin", schemaVersion: 1, id: packageId, name: "Current", version: "2.0.0", description: "Fixture",
      author: "Test", skills: [{ id: "main", name: "Reference", description: "Consult the archive", instructions: "REPLACEMENT-INSTRUCTIONS" }], connections: [] } } });
  t.after(async () => { await db.pluginPackage.deleteMany({ where: { packageId } }); });
  await capacity(128_000);
  const inputTokens = contextBudget({ contextLength: 128_000 }, { maxOutputTokens: 2048 }).inputTokens;
  const state = { ...EMPTY_SUMMARY_STATE, skills: [packageId], calls: ["read-before"], plan: [{ content: "Inspect the draft", status: "pending" }],
    files: [{ grantId: "previous-workspace", path: "draft.txt", hash: "before" }],
    restored: { version: 2, workspaceId: null, inputTokens, text: "PREVIOUS-INSTRUCTIONS" } };
  const loaded = readSummaryState(JSON.stringify(state));
  assert.equal(loaded.restored, undefined);
  assert.deepEqual(loaded.calls, state.calls);
  assert.deepEqual(loaded.plan, state.plan);
  assert.deepEqual(loaded.files, state.files);
  assert.ok(!("skills" in loaded));
  for (const budget of [500, 32_000, 181_000]) {
    assert.equal(await restoredContext({ state: loaded, inUse: new Set(), workspaceId: null, inputTokens: budget, allowFiles: false }), "");
  }
  const { id: chatId } = await db.chat.create({ data: { title: "Old skill snapshot", summary: "Earlier work", summaryRevision: 0,
    summaryState: JSON.stringify(state) } });
  const prompts = answers(t);
  assert.match(await wireText(await post({ chatId, messages: [latest()] })), /Answered/);
  assert.match(prompts[0], /Inspect the draft/);
  assert.match(prompts[0], /pkg\.earlier/, "the current skill remains discoverable");
  assert.doesNotMatch(prompts[0], /PREVIOUS-INSTRUCTIONS|REPLACEMENT-INSTRUCTIONS/);
  const saved = await db.chat.findUniqueOrThrow({ where: { id: chatId } });
  assert.deepEqual(readSummaryState(saved.summaryState).restored, { version: 3, workspaceId: null, inputTokens, text: "" });
});

test("an old explicit skill is historical context only and the user's own quotation stays intact", async t => {
  const { id: chatId } = await db.chat.create({ data: { title: "Quoted skill instructions" } });
  const directive = (body: string) => '[Chosen by the user for this message]\nThe user chose the skill "Archive" (package archive) for this message. Follow its instructions within the rules above:\n' + body + "\n[The user's message follows]";
  const original = directive("USER-QUOTED-EXAMPLE");
  const requestContext = JSON.stringify(["Context kept for the next call", directive("OLD-INLINE-TEXT\n[The user's message follows]\nEXTRA-LINE")]);
  const saved = await db.message.create({ data: { chatId, role: "user", clientMessageId: "first", content: original, requestContext, createdAt: new Date(1000) } });
  await db.message.create({ data: { chatId, role: "assistant", content: "The example is clear.", createdAt: new Date(2000) } });
  const prompts = answers(t);
  assert.match(await wireText(await post({ chatId, storedHistory: true, messages: [latest()] })), /Answered/);
  assert.match(prompts[0], /USER-QUOTED-EXAMPLE/);
  assert.match(prompts[0], /Context kept for the next call/);
  assert.doesNotMatch(prompts[0], /OLD-INLINE-TEXT|EXTRA-LINE/);
  assert.equal((await db.message.findUniqueOrThrow({ where: { id: saved.id } })).requestContext, requestContext);
});

for (const legacy of [true, false]) test(legacy
  ? "approval resumes retain the tool directive without the legacy skill instructions that followed it"
  : "approval resumes retain the current skill lookup keys even before the first read", async t => {
  const { saveChatMessage } = await import("@/lib/chat/store");
  const { id: chatId } = await db.chat.create({ data: { title: "Continue the original tool" } });
  const user = latest("Plan the work");
  const question = await saveChatMessage({ chatId, role: "user", clientMessageId: user.id, content: "Plan the work" });
  const tool = "The user chose the tool createTask for this message. Call it first unless that is impossible, and say so if you could not.";
  const skill = 'The user chose the skill "Plan" (package plan) for this message. Follow its instructions within the rules above:\n';
  const { resolveInvocation } = await import("@/lib/chat/invocation");
  const { pluginFixture } = await import("../helpers/plugin-fixture");
  const { parsePlugin } = await import("@/lib/plugins/schema");
  const manifest = parsePlugin(pluginFixture()).manifest;
  const directive = legacy
    ? ["[Chosen by the user for this message]", tool, skill + "PRIVATE-ONE", skill + "PRIVATE-TWO", "[The user's message follows]"].join("\n")
    : (await resolveInvocation({ tool: { id: "createTask", label: "Task" },
      skills: [{ packageId: manifest.id, skillId: manifest.skills[0].id, label: "Research" }] },
    { modelSupportsTools: true, skills: [manifest] })).directive;
  const requestContext = JSON.stringify(["Ordinary context", directive]);
  await db.message.update({ where: { id: question.id }, data: { requestContext } });
  const call = { toolCallId: "plan", input: { title: "Next task", prompt: "Plan the work", cron: "0 9 * * *", timeZone: "UTC" }, approval: { id: "confirm" } };
  await saveChatMessage({ chatId, role: "assistant", clientMessageId: "reply", content: encodePersistedAssistantToolMessage({
    type: "assistant-tool-message", text: "", tools: [{ ...call, toolName: "createTask", state: "approval-requested" }],
  }) });
  const decision = { id: "reply", role: "assistant", parts: [{ ...call, type: "tool-createTask",
    state: "approval-responded", approval: { id: call.approval.id, approved: false } }] };
  const prompts = answers(t);
  assert.match(await wireText(await post({ chatId, storedHistory: true, messages: [user, decision] })), /Answered/);
  assert.ok(prompts[0].includes(tool));
  assert.match(prompts[0], /Ordinary context/);
  assert.doesNotMatch(prompts[0], /PRIVATE-ONE|PRIVATE-TWO|PLUGIN_SKILL_EVIDENCE/);
  if (!legacy) assert.match(prompts[0], /readPluginSkill.*test\.research-pack/s);
});

test("switching windows rebuilds the restore snapshot with the receiving input budget", async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-window-")));
  const grant = await createGrant({ path: root });
  t.after(async () => { await revokeGrant(grant.id); rmSync(root, { recursive: true, force: true }); });
  writeFileSync(join(root, "source.txt"), "ORIGINAL" + "1".repeat(3000));
  const state = { ...EMPTY_SUMMARY_STATE, files: [{ grantId: grant.id, path: "source.txt" }] };
  const large = contextBudget({ contextLength: 128_000 }), small = contextBudget({ contextLength: 12_000 });
  const budgets: number[] = [];
  const manager = createStepContext({
    budget: large, system: "system", handoff: { state: "Earlier", calls: [], restored: { version: 3, workspaceId: grant.id, text: "legacy" } },
    restoreWorkspace: async () => grant.id, summarize: async () => "Earlier",
    restoreAfterFold: async (inUse, workspaceId, inputTokens) => {
      budgets.push(inputTokens);
      return restoredContext({ state, inUse, workspaceId, inputTokens, allowFiles: true });
    },
  });
  const messages: ModelMessage[] = [{ role: "user", content: "Continue" }];
  const prepare = async () => JSON.stringify((await manager.prepare(messages)).messages);
  assert.match(await prepare(), /source\.txt/);
  assert.doesNotMatch(await prepare(), /ORIGINAL|legacy/);
  manager.retarget(small);
  const limited = await prepare();
  assert.match(limited, /source\.txt/);
  assert.doesNotMatch(limited, /ORIGINAL/);
  assert.equal(await prepare(), limited);
  const history: ModelMessage[] = [{ role: "user", content: "Older" }, { role: "assistant", content: "2".repeat(9000) }, ...messages];
  await manager.prepare(history);
  assert.equal(manager.report.compactions, 1);
  manager.retarget(large);
  const expanded = await manager.prepare(history);
  assert.match(JSON.stringify(expanded.messages), /source\.txt/);
  assert.doesNotMatch(JSON.stringify(expanded.messages), /ORIGINAL/);
  assert.deepEqual(budgets, [large.inputTokens, small.inputTokens, small.inputTokens, large.inputTokens]);
});

test("only the reference snapshot actually sent to the answering model is saved", async () => {
  const saved: string[] = [];
  const manager = createStepContext({
    budget: contextBudget({ contextLength: 10_000 }), system: "system", handoff: { state: "Prior work", calls: [] },
    summarize: async () => "state", restoreAfterFold: async () => "RESTORED" + "1".repeat(900),
    onRestored: snapshot => saved.push(snapshot.text),
  });
  const messages: ModelMessage[] = [{ role: "user", content: "1".repeat(6100) }];
  const small = await manager.prepare(messages);
  assert.doesNotMatch(JSON.stringify(small.messages), /RESTORED/);
  manager.observeUsage(6200);
  assert.deepEqual(saved, []);
  manager.retarget(contextBudget({ contextLength: 32_000 }));
  assert.match(JSON.stringify((await manager.prepare(messages)).messages), /RESTORED/);
  assert.deepEqual(saved, []);
  manager.observeUsage(undefined);
  assert.equal(saved.length, 1);
  await manager.prepare(messages);
  manager.observeUsage(7000);
  assert.equal(saved.length, 1);
});

test("a step that still does not fit gives up what was put back, then shortens the newest result, before it is refused", async () => {
  const result = (id: string, size: number): ModelMessage[] => [
    { role: "assistant", content: [{ type: "tool-call", toolName: "readProjectFile", toolCallId: id, input: { path: `${id}.txt` } }] },
    { role: "tool", content: [{ type: "tool-result", toolName: "readProjectFile", toolCallId: id, output: { type: "json", value: { text: `HEAD-${id} ${"1234567890".repeat(size)} TAIL-${id}` } } }] },
  ];
  const manager = createStepContext({ budget: contextBudget({ contextLength: 10_000 }), system: "system", summarize: async () => "state", restoreAfterFold: async () => `RESTORED ${"1234567890".repeat(120)}` });
  const { messages } = await manager.prepare([{ role: "user", content: "go" }, ...result("old", 400), ...result("new", 900)]);
  const text = JSON.stringify(messages);
  assert.doesNotMatch(text, /RESTORED/, "what can be read again goes first");
  assert.match(text, /HEAD-new/); assert.match(text, /TAIL-new/);
  assert.ok(text.length < 20_000, "the newest result is an excerpt now");
  assert.ok(manager.report.estimatedInputTokens <= manager.report.budget.inputTokens);
});

test("restart evidence is visible in the answer request, stays out of summaries and follows workspace authorization", async () => {
  let grant: string | null = "original-folder";
  const evidence = "RESTART-FILE-RESULT";
  const messages: ModelMessage[] = [
    { role: "user", content: "Earlier work" },
    { role: "assistant", content: "An earlier answer" },
    { role: "user", content: "Work interrupted by restart" },
    { role: "user", content: "Continue" },
  ];
  const manager = createStepContext({ budget: contextBudget({ contextLength: 40_000 }), system: "system",
    restartEvidence: { text: evidence, workspaceId: "original-folder", currentWorkspace: async () => grant },
    summarize: async (records, _previous, sent) => {
      assert.doesNotMatch(JSON.stringify({ records, sent }), /RESTART-FILE-RESULT/);
      return "Earlier exchange summary";
    },
  });
  const prepared = await manager.prepare(messages, { force: true });
  assert.equal(manager.report.compactions, 1);
  assert.equal(manager.report.degraded, false);
  assert.match(JSON.stringify(prepared.messages.at(-1)), /RESTART-FILE-RESULT.*Continue/);
  assert.doesNotMatch(JSON.stringify(messages), /RESTART-FILE-RESULT/);
  await manager.authorizeRestoredContext();

  grant = "different-folder";
  await assert.rejects(manager.authorizeRestoredContext(), { code: "FORBIDDEN" });
  assert.doesNotMatch(JSON.stringify((await manager.prepare(messages)).messages), /RESTART-FILE-RESULT/);
});

test("an optional summary draft does not push a fitting prompt into another fold", async () => {
  const budget = contextBudget({ contextLength: 4096, maxOutputTokens: 512 });
  const system = "system";
  const message: ModelMessage = { role: "user", content: "" };
  while (estimateContextTokens({ system, messages: [message] }) < budget.triggerTokens - 50) message.content += " evidence";
  const manager = createStepContext({ budget, system, partialHistory: { draft: "PARTIAL-DRAFT ".repeat(150) },
    summarize: async () => { throw new Error("the draft must not trigger a new summary"); } });
  const { messages } = await manager.prepare([message]);
  assert.deepEqual(messages, [message]);
  assert.equal(manager.report.compactions, 0);
  assert.ok(manager.report.estimatedInputTokens < budget.triggerTokens);
});

test("budget pressure drops an oversized draft before historical file references", async () => {
  const budget = contextBudget({ contextLength: 4096, maxOutputTokens: 512 });
  const system = "system";
  const message: ModelMessage = { role: "user", content: "Verify release.txt. " + " earlier evidence".repeat(400) };
  while (estimateContextTokens({ system, messages: [message] }) < budget.triggerTokens - 50) message.content += " evidence";
  const manager = createStepContext({ budget, system, restoreWorkspace: async () => "active-workspace",
    partialHistory: { draft: "OLD-DRAFT 0123456789 ".repeat(300), files: { text: "Historical workspace references only\nrelease.txt HASH-792", workspaceId: "active-workspace" } },
    summarize: async () => { throw new Error("the draft must not trigger a new summary"); } });
  const { messages } = await manager.prepare([message]);
  assert.match(JSON.stringify(messages[0]), /Historical workspace references only.*release\.txt HASH-792/);
  assert.doesNotMatch(JSON.stringify(messages[0]), /OLD-DRAFT/);
  assert.equal(messages.at(-1), message);
  assert.equal(manager.report.compactions, 0);
  assert.ok(manager.report.estimatedInputTokens <= budget.inputTokens);
});

test("a workspace switch after preparing a draft prevents submission of restored file references", async () => {
  let workspaceId: string | null = "first-workspace";
  const manager = createStepContext({ budget: contextBudget({ contextLength: 16_000 }), system: "system", summarize: async () => "unused",
    partialHistory: { draft: "SUMMARY-DRAFT", files: { text: "WORKSPACE-FILE-REFERENCES", workspaceId } },
    restoreWorkspace: async () => workspaceId });
  const input: ModelMessage[] = [{ role: "user", content: "Continue" }];
  assert.match(JSON.stringify((await manager.prepare(input)).messages), /WORKSPACE-FILE-REFERENCES/);
  await manager.authorizeRestoredContext();

  workspaceId = "next-workspace";
  await assert.rejects(() => manager.authorizeRestoredContext(), { code: "FORBIDDEN" });
  const updated = JSON.stringify((await manager.prepare(input)).messages);
  assert.match(updated, /SUMMARY-DRAFT/);
  assert.doesNotMatch(updated, /WORKSPACE-FILE-REFERENCES/);
  await manager.authorizeRestoredContext();
});

test("what was put back sits under the summary, unchanged from request to request, so a prompt cache keeps matching it", async () => {
  const seen: Set<string>[] = [];
  const history = (turn: string): ModelMessage[] => [
    { role: "assistant", content: [{ type: "tool-call", toolName: "readProjectFile", toolCallId: "still", input: { path: "shown.ts" } }] },
    { role: "tool", content: [{ type: "tool-result", toolName: "readProjectFile", toolCallId: "still", output: { type: "json", value: { ok: true } } }] },
    { role: "user", content: turn },
  ];
  const request = async (turn: string) => {
    const manager = createStepContext({ budget: contextBudget({ contextLength: 200_000 }), system: "system", summarize: async () => "unused", handoff: { state: "the summary", calls: [] },
      restoreAfterFold: async inUse => { seen.push(inUse); return "File old.ts as it was when this summary was written:\nRESTORED-CONTENT"; } });
    const first = await manager.prepare(history(turn));
    await manager.prepare(history(turn));
    return first.messages;
  };
  const one = await request("first question"), two = await request("second question");
  assert.equal(one[0].content, two[0].content, "the opening message is the same on both requests");
  assert.match(one[0].content as string, /the summary[\s\S]*RESTORED-CONTENT/);
  assert.doesNotMatch(JSON.stringify(one.slice(1)), /RESTORED-CONTENT/, "it does not travel with the latest message");
  assert.deepEqual([...seen[0]], ["shown.ts"], "a file still in the conversation is not repeated");
  assert.equal(seen.length, 2, "read once per request, not on every step");
  const none = createStepContext({ budget: contextBudget({ contextLength: 200_000 }), system: "system", summarize: async () => "unused", restoreAfterFold: async () => "RESTORED-CONTENT" });
  assert.doesNotMatch(JSON.stringify((await none.prepare(history("hello"))).messages), /RESTORED-CONTENT/, "with no summary nothing was folded away");
});

test("a fold reads the tool results themselves, not the excerpts the model was shown", async () => {
  const body = (name: string, rows: number) => Array.from({ length: rows }, (_, index) => `${name} row ${index}`).join("\n");
  const records: string[][] = [];
  const read = (id: string, rows: number): ModelMessage[] => [
    { role: "assistant", content: [{ type: "tool-call", toolName: "readProjectFile", toolCallId: id, input: { path: `${id}.txt` } }] },
    { role: "tool", content: [{ type: "tool-result", toolName: "readProjectFile", toolCallId: id, output: { type: "json", value: { text: body(id, rows) } } }] },
  ];
  const manager = createStepContext({ budget: contextBudget({ contextLength: 16_000 }), system: "system", summarize: async evidence => { records.push(evidence); return "state"; } });
  const { messages: shown } = await manager.prepare([{ role: "user", content: "go" }, ...read("alpha", 1_600), ...read("beta", 1_600), ...read("gamma", 10)]);
  assert.ok((manager.report.excerptedToolResults ?? 0) >= 1, "the model was shown excerpts");
  assert.equal(manager.report.compactions, 0, "which were enough for now");
  await manager.recoverFromOverflow();
  assert.ok(manager.report.compactions >= 1);
  const rows = (text: string) => text.match(/alpha row \d+/g)?.length ?? 0;
  assert.ok(rows(records.flat().join("\n")) > rows(JSON.stringify(shown)), "more of a result reaches the summary than the excerpt showed");
});

test("the provider's count is kept with the turn, and a conversation is scaled by its own latest request", async () => {
  const manager = createStepContext({ budget: contextBudget({ contextLength: 200_000 }), system: "system", summarize: async () => "state" });
  await manager.prepare([{ role: "user", content: "hello ".repeat(200) }]);
  manager.observeUsage(150);
  assert.equal(manager.report.measuredInputTokens, 150);
  assert.ok((manager.report.observedRatio ?? 0) > 0);
  await manager.prepare([{ role: "user", content: "hello ".repeat(200) }]);
  assert.equal(manager.report.measuredInputTokens, undefined, "a step not yet sent has no reported count");
  assert.ok(manager.report.observedRatio, "the ratio of the last step counted stands until another is");

  await recordContextCalibration(CHAT_MODEL_REF, 0.9);
  const budget = { contextWindow: 100, capacitySource: "configured", counting: "character-class-estimate" };
  const said = (observedRatio: number, modelLabel = `${CHAT_MODEL_REF.providerId}/${CHAT_MODEL_REF.modelId}`, actual?: string) => [{ id: "a", role: "assistant", parts: [], metadata: { modelLabel, contextBudget: { checks: 1, compactions: 0, degraded: false, estimatedInputTokens: 1, observedRatio, budget, modelLabel: actual } } }] as UIMessage[];
  assert.equal(await conversationCalibration(CHAT_MODEL_REF, said(0.6)), 0.6, "its own request first");
  assert.equal(await conversationCalibration(CHAT_MODEL_REF, said(0.41)), 0.41, "Chinese as DeepSeek counts it");
  assert.equal(await conversationCalibration(CHAT_MODEL_REF, said(0.2)), MIN_CALIBRATION, "never below the bound");
  assert.equal(await conversationCalibration(CHAT_MODEL_REF, said(0.6, "openrouter/another-model")), 0.9, "another model's count says nothing about this one");
  const fallback = said(0.6, undefined, `${OTHER_MODEL.providerId}/${OTHER_MODEL.modelId}`);
  assert.equal(await conversationCalibration(CHAT_MODEL_REF, fallback), 0.9);
  assert.equal(await conversationCalibration(OTHER_MODEL, fallback), 0.6);
  assert.equal(await conversationCalibration(CHAT_MODEL_REF, [...said(0.6), { id: "b", role: "assistant", parts: [] }]), 0.9);
  assert.equal(await conversationCalibration(CHAT_MODEL_REF, []), 0.9, "a new conversation goes by what the model has seen");
});

test("the turn before a request stays in the window with its tool calls, however large their results", async () => {
  const stored = (id: string, size: number): UIMessage[] => [
    { id: `user-${id}`, role: "user", parts: [{ type: "text", text: `question ${id}` }] },
    { id: `answer-${id}`, role: "assistant", parts: [
      { type: "tool-readProjectFile", toolCallId: `read-${id}`, state: "output-available", input: { path: `${id}.txt` }, output: { text: "row 1234567 ".repeat(size) } },
      { type: "tool-runTerminalCommand", toolCallId: `run-${id}`, state: "output-available", input: { command: "COMMAND-RAN" }, output: { exitCode: 0 } },
      { type: "text", text: `reply ${id}` },
    ] as UIMessage["parts"] },
  ];
  const conversation = [...stored("old", 200), ...stored("large", 5_000), { id: "latest", role: "user", parts: [{ type: "text", text: "which command did you run?" }] } as UIMessage];
  const window = { maxTokens: 8_000, refillRatio: 0.3, maxMessages: conversation.length };
  const kept = buildChatContext(conversation, { ...window, toolRecords: { keepPreviousToolTurn: true } });
  assert.deepEqual(kept.messages.map(message => message.id), ["user-large", "answer-large", "latest"], "the older turn goes, the one before the request stays");
  assert.match(JSON.stringify(kept.messages), /COMMAND-RAN/);
  const dropped = buildChatContext(conversation, { ...window, toolRecords: {} });
  assert.deepEqual(dropped.messages.map(message => message.id), ["latest"], "a job folding older turns still folds it");

  const longText: UIMessage[] = [{ id: "user-text", role: "user", parts: [{ type: "text", text: "word ".repeat(9_000) }] }, ...stored("x", 10).slice(1), conversation.at(-1)!];
  assert.deepEqual(buildChatContext(longText, { ...window, toolRecords: { keepPreviousToolTurn: true } }).messages.map(message => message.id), ["latest"], "text that cannot be shortened may still drop out");

  const foldedAway = buildChatContext(conversation, { ...window, maxTokens: 12_000, refillRatio: undefined, toolRecords: { covered: ["read-large"] } });
  assert.equal(foldedAway.omittedMessages, 0, "calls the summary stands for take no room");
});

test("a conversation reloaded mid-turn shortens what the model has seen before paying for a fold", async () => {
  // A reload holds every call of the turn in one assistant message.
  const ids = ["one", "two", "three"];
  const packed: ModelMessage[] = [
    { role: "user", content: "read them, then run it" },
    { role: "assistant", content: [...ids.map(id => ({ type: "tool-call" as const, toolName: "readProjectFile", toolCallId: id, input: { path: `${id}.txt` } })), { type: "tool-call" as const, toolName: "runTerminalCommand", toolCallId: "pending", input: { command: "go" } }, { type: "tool-approval-request" as const, approvalId: "a", toolCallId: "pending" }] },
    { role: "tool", content: [...ids.map(id => ({ type: "tool-result" as const, toolName: "readProjectFile", toolCallId: id, output: { type: "json" as const, value: { text: `${id} ${"row 1234567 ".repeat(600)}` } } })), { type: "tool-approval-response" as const, approvalId: "a", approved: true }] },
  ];
  let summaries = 0;
  const manager = createStepContext({ budget: contextBudget({ contextLength: 20_000 }), system: "system", summarize: async () => { summaries++; return "state"; } });
  const { messages } = await manager.prepare(packed);
  assert.equal(summaries, 0, "excerpts were enough, so no model call");
  assert.ok((manager.report.excerptedToolResults ?? 0) >= 1);
  const resumed = JSON.stringify(messages);
  assert.ok((resumed.match(/row 1234567/g)?.length ?? 0) >= 600, "the result it read last, and was working from, is whole");
  assert.match(resumed, /three row 1234567/);
  const fresh: ModelMessage = { role: "tool", content: [{ type: "tool-result", toolName: "runTerminalCommand", toolCallId: "pending", output: { type: "json", value: { stdout: `NEW-OUTPUT ${"row 1234567 ".repeat(100)}` } } }] };
  const next = await manager.prepare([...packed, fresh]);
  assert.match(JSON.stringify(next.messages), /NEW-OUTPUT[\s\S]{1000}/, "what just arrived is whole");
  assert.ok(JSON.stringify(messages).includes("pending"));
});

test("a fold that would free little is not paid for while the step still fits", async () => {
  // Calls with small results: nothing to excerpt, and folding them frees little. The
  // bulk is the latest request, which no fold may touch.
  const call = (id: string): ModelMessage[] => [
    { role: "assistant", content: [{ type: "tool-call", toolName: "readProjectFile", toolCallId: id, input: { path: "a" } }] },
    { role: "tool", content: [{ type: "tool-result", toolName: "readProjectFile", toolCallId: id, output: { type: "json", value: { ok: true } } }] },
  ];
  let summaries = 0;
  const budget = contextBudget({ contextLength: 20_000 });
  const manager = createStepContext({ budget, system: "system", summarize: async () => { summaries++; return "state"; } });
  const request = "word ".repeat(Math.floor(budget.triggerTokens * 4 / 5));
  await manager.prepare([{ role: "user", content: request }, ...call("a"), ...call("b"), ...call("c")]);
  assert.ok(manager.report.estimatedInputTokens >= budget.triggerTokens && manager.report.estimatedInputTokens <= budget.inputTokens, "at the trigger, still within the input budget");
  assert.equal(summaries, 0);
  assert.equal(manager.report.compactions, 0);
});

test("a later request repeats what the earlier ones sent, step by step, so a provider's cache keeps matching", async t => {
  const prompts: unknown[][] = [];
  t.mock.method(languageModel, "doStream", async options => {
    prompts.push(structuredClone(options.prompt));
    const step = prompts.length;
    return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.enqueue({ type: "text-start", id: "a" }); controller.enqueue({ type: "text-delta", id: "a", delta: step === 1 ? "Let me look." : `Answer ${step}.` }); controller.enqueue({ type: "text-end", id: "a" });
      if (step === 1) controller.enqueue({ type: "tool-call", toolCallId: "lookup-1", toolName: "readConversationHistory", input: JSON.stringify({ query: "anything" }) });
      controller.enqueue({ type: "finish", finishReason: { unified: step === 1 ? "tool-calls" : "stop", raw: undefined }, usage: { inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 10, text: 10, reasoning: 0 } } });
      controller.close();
    } }) };
  });
  const chat = await db.chat.create({ data: { title: "Cache" } });
  const send = async (id: string, text: string) => {
    const rows = await db.message.findMany({ where: { chatId: chat.id }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
    const response = await post({ chatId: chat.id, model: CHAT_MODEL_REF, messages: [...mapStoredMessagesToUI(rows).uiMessages, { id, role: "user", parts: [{ type: "text", text }] }] });
    assert.equal(response.status, 200); await response.text(); await compactionsSettled();
  };
  await send("first", "First question");
  assert.equal(prompts.length, 2, "a tool step, then the answer");
  await send("second", "Second question");
  assert.equal(prompts.length, 3);
  const [, finalOfFirst, next] = prompts;
  assert.deepEqual(next.slice(0, finalOfFirst.length), finalOfFirst, "everything the first turn last sent is repeated exactly, its context block included");
  assert.match(JSON.stringify(next.slice(1, 2)), /Context for this request/);
  assert.match(JSON.stringify(next[finalOfFirst.length]), /Answer 2/, "then its answer");
});

test("an excerpt grows with the window, and on a small one frees most of a long file", () => {
  assert.equal(shownExcerptCharacters(13_000), 1_600);
  assert.equal(shownExcerptCharacters(113_000), 7_062);
  assert.equal(shownExcerptCharacters(1_000_000), 24_000);
  const lines = Array.from({ length: 150 }, (_, index) => ({ line: index + 1, text: `note ${index}: the rules for this part are kept beside the code they apply to and reviewed each quarter.` }));
  const part = { type: "tool-readProjectFile", toolCallId: "c", state: "output-available", input: {}, output: { path: "a.js", hash: "h", totalLines: 150, nextLine: null, lines } } as UIMessage["parts"][number];
  assert.ok(historicalToolText(part, shownExcerptCharacters(13_000)).length <= 1_600);
  assert.match(historicalToolText(part, shownExcerptCharacters(13_000)), /left out; read them with startLine/);
});

test("results of calls made together are sent in call order, however they finished", async () => {
  const manager = createStepContext({ budget: contextBudget({ contextLength: 200_000 }), system: "system", summarize: async () => "unused" });
  const result = (id: string) => ({ type: "tool-result" as const, toolName: "readProjectFile", toolCallId: id, output: { type: "json" as const, value: { id } } });
  const source: ModelMessage[] = [{ role: "user", content: "go" },
    { role: "assistant", content: ["slow", "fast"].map(id => ({ type: "tool-call" as const, toolName: "readProjectFile", toolCallId: id, input: {} })) },
    { role: "tool", content: [result("fast"), result("slow")] }];
  const { messages } = await manager.prepare(source);
  assert.deepEqual((messages[2].content as { toolCallId: string }[]).map(part => part.toolCallId), ["slow", "fast"]);
  assert.deepEqual((source[2].content as { toolCallId: string }[]).map(part => part.toolCallId), ["fast", "slow"], "the source messages are untouched");
});

test("what a request was sent with is kept only while it is small enough to send again", async () => {
  const { keepRequestContext } = await import("@/lib/chat/model-context");
  const chat = await db.chat.create({ data: { title: "Kept" } });
  await db.message.create({ data: { chatId: chat.id, role: "user", clientMessageId: "asked", content: "Question" } });
  await keepRequestContext(chat.id, "asked", ["small block"]);
  assert.equal((await db.message.findFirstOrThrow({ where: { chatId: chat.id } })).requestContext, JSON.stringify(["small block"]));
  await keepRequestContext(chat.id, "asked", ["x".repeat(70_000)]);
  assert.equal((await db.message.findFirstOrThrow({ where: { chatId: chat.id } })).requestContext, null);
});

test("a summary reads the conversation just sent, runs nothing, and falls back to the records", async t => {
  const conversation = { system: "the system prompt", messages: [{ role: "user", content: "Fix the ledger." }, { role: "assistant", content: "Done." }] as ModelMessage[], whole: ["FULL-RESULT-OF-AN-EXCERPT"],
    tools: { danger: { description: "Never run", inputSchema: jsonSchema({ type: "object", properties: {} }), execute: async () => { throw new Error("A summary must not run a tool"); } } } as ToolSet };
  const prompts: string[] = [];
  let replies = [summaryAnswer("Handoff from the conversation.")];
  t.mock.method(languageModel, "doGenerate", async options => { prompts.push(JSON.stringify({ prompt: options.prompt, tools: options.tools, toolChoice: options.toolChoice })); return replies.shift() ?? summaryAnswer("Handoff from the records."); });
  const direct = await summarizeWithInternalAgent({ main: CHAT_MODEL_REF, records: ["record"], conversation });
  assert.match(direct.state, /Handoff from the conversation/);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /Fix the ledger[\s\S]*Write the handoff now[\s\S]*FULL-RESULT-OF-AN-EXCERPT/, "the conversation first, then what to do, then what it only showed as excerpts");
  assert.match(prompts[0], /"toolChoice":\{"type":"none"\}/);

  // A model that calls a tool instead has written no summary, and nothing ran.
  replies = [{ ...summaryAnswer(""), content: [{ type: "tool-call" as const, toolCallId: "c", toolName: "danger", input: "{}" }], finishReason: { unified: "tool-calls" as const, raw: "tool_calls" } }] as unknown as typeof replies;
  prompts.length = 0;
  const fallback = await summarizeWithInternalAgent({ main: CHAT_MODEL_REF, records: ["record"], conversation });
  assert.match(fallback.state, /Handoff from the records/);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /New evidence to fold in/);

});

test("a fold offers the conversation only when nothing in it is still waiting for a result", async () => {
  const offered: unknown[] = [];
  const summarize = async (_records: string[], _previous: string, sent?: unknown) => { offered.push(sent); return "state"; };
  const pending: ModelMessage = { role: "assistant", content: [{ type: "tool-call", toolName: "runTerminalCommand", toolCallId: "waiting", input: { command: "go" } }, { type: "tool-approval-request", approvalId: "a", toolCallId: "waiting" }] };
  const bulky = (id: string): ModelMessage[] => [
    { role: "assistant", content: [{ type: "tool-call", toolName: "readProjectFile", toolCallId: id, input: { path: "a", script: `progress ${"0".repeat(22)}\n`.repeat(110) } }] },
    { role: "tool", content: [{ type: "tool-result", toolName: "readProjectFile", toolCallId: id, output: { type: "json", value: { ok: true } } }] },
  ];
  const go: ModelMessage = { role: "user", content: "go" };
  await createStepContext({ budget: contextBudget({ contextLength: 10_000 }), system: "system", summarize }).prepare([go, ...bulky("a"), ...bulky("b"), ...bulky("c")]);
  assert.ok(offered.at(-1), "a complete conversation is offered");
  offered.length = 0;
  await createStepContext({ budget: contextBudget({ contextLength: 10_000 }), system: "system", summarize }).prepare([go, ...bulky("a"), ...bulky("b"), ...bulky("c"), pending]);
  assert.ok(offered.length, "it still folds");
  assert.equal(offered.at(-1), undefined);
});

test("restored references preserve earlier hashes and report later changes without loading new content", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-restore-")));
  try {
    writeFileSync(join(root, "old.ts"), "first version\n");
    writeFileSync(join(root, "newer.ts"), "newer\n");
    utimesSync(join(root, "old.ts"), new Date(2020, 0, 1), new Date(2020, 0, 1));
    const grant = await createGrant({ path: root });
    const state = foldIntoState(EMPTY_SUMMARY_STATE, { toolCalls: ["newer.ts", "old.ts"].map(path => ({ toolName: "readProjectFile", input: { grantId: grant.id, path }, output: { hash: "old" } })) });
    assert.deepEqual(state.files.map(file => file.hash), ["old", "old"]);
    const first = await restoredContext({ state, inUse: new Set(), workspaceId: grant.id, allowFiles: true, inputTokens: 181_000 });
    assert.ok(first.indexOf("newer.ts") < first.indexOf("old.ts"), "the most recently modified first, though it was read earlier");
    assert.equal(first.match(/previousHash":"old/g)?.length, 2);
    const read = (path: string) => readProjectFile({ grantId: grant.id, path, startLine: 1, lineCount: 1 });
    const seen = new Map(await Promise.all(state.files.map(async file => [file.path, await read(file.path)] as const)));
    let reads = 0;
    let workspaceId: string | null = grant.id;
    const manager = createStepContext({ budget: contextBudget({ contextLength: 200_000 }), system: "system", summarize: async () => "unused",
      handoff: { state: "the summary", calls: [], restored: { version: 3, text: first, workspaceId, inputTokens: contextBudget({ contextLength: 200_000 }).inputTokens } },
      restoreWorkspace: async () => workspaceId, restoreAfterFold: async (_inUse, workspaceId) => { reads++; return workspaceId === grant.id ? "read again" : ""; } });
    writeFileSync(join(root, "old.ts"), "second version\n");
    const { messages } = await manager.prepare([{ role: "user", content: "go" }]);
    assert.equal(reads, 0);
    assert.match(messages[0].content as string, /old\.ts/);
    assert.doesNotMatch(messages[0].content as string, /first version|second version/);
    const note = await changedFiles({ seen, grantId: grant.id });
    assert.match(note, /old\.ts \(changed\)/);
    assert.doesNotMatch(note, /newer\.ts/, "an unchanged file says nothing");
    rmSync(join(root, "newer.ts"));
    assert.match(await changedFiles({ seen, grantId: grant.id }), /newer\.ts \(no longer exists\)/);
    assert.equal(await changedFiles({ seen: new Map([["old.ts", await read("old.ts")]]), grantId: grant.id }), "", "the model's own latest view is not news");
    await revokeGrant(grant.id);
    workspaceId = null;
    await assert.rejects(() => manager.authorizeRestoredContext(), { code: "FORBIDDEN" });
    const afterRevocation = await manager.prepare([{ role: "user", content: "continue" }]);
    assert.doesNotMatch(afterRevocation.messages[0].content as string, /first version|old\.ts/);
    await manager.authorizeRestoredContext();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the next chat request names the five most recently modified files from its active workspace", async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-restore-")));
  const other = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-restore-")));
  const grant = await createGrant({ path: root }), nextGrant = await createGrant({ path: other });
  try {
    const path = "contract.txt";
    writeFileSync(join(root, path), "FIRST-WORKSPACE-CONTRACT\n");
    writeFileSync(join(other, path), "SECOND-WORKSPACE-CONTRACT\n");
    const chat = await db.chat.create({ data: { title: "Scoped restore", workspaceGrantId: grant.id, ephemeral: true } });
    const boundary = await db.message.create({ data: { chatId: chat.id, role: "assistant", content: "Earlier work completed.", createdAt: new Date(1000) } });
    const summary = "[Task state v1]\nEarlier work completed.";
    const earlier = "earlier.txt";
    writeFileSync(join(root, earlier), "EARLIER-FILE-BODY\n");
    utimesSync(join(root, earlier), new Date(2020, 0, 1), new Date(2020, 0, 1));
    const newer = Array.from({ length: 4 }, (_, index) => {
      const path = `note-${index}.txt`;
      writeFileSync(join(root, path), `RECENT-NOTE-${index}\n`);
      return { grantId: grant.id, path };
    });
    const files = [...[grant, nextGrant].map(item => ({ grantId: item.id, path, hash: item.id === grant.id ? "previous-a" : "previous-b" })), { grantId: grant.id, path: earlier }, ...newer];
    assert.equal(readSummaryState(JSON.stringify({ restored: "UNSCOPED-LEGACY-CONTENT" })).restored, undefined);
    await db.chat.update({ where: { id: chat.id }, data: { summary, summaryRevision: 0, summaryUpToMessageId: boundary.id,
      summaryState: JSON.stringify({ ...EMPTY_SUMMARY_STATE, files, restored: { workspaceId: grant.id, text: "STALE-RESTORE-ORDER" } }) } });
    const prompts = answers(t);
    const ask = async (id: string) => {
      const response = await post({ chatId: chat.id, messages: [{ ...latest(`Check ${earlier} and ${path}.`), id }] });
      assert.match(await wireText(response), /Answered/);
      await compactionsSettled();
      return prompts.at(-1)!;
    };
    const saved = async () => readSummaryState((await db.chat.findUniqueOrThrow({ where: { id: chat.id } })).summaryState);
    const first = await ask("on-first-workspace");
    assert.match(first, /previous-a/);
    assert.equal(first.match(/note-\d\.txt/g)?.length, 4);
    assert.doesNotMatch(first, /STALE-RESTORE-ORDER|previous-b|FIRST-WORKSPACE-CONTRACT|SECOND-WORKSPACE-CONTRACT|EARLIER-FILE-BODY|RECENT-NOTE-/);
    const firstSnapshot = (await saved()).restored!;
    assert.equal(firstSnapshot.workspaceId, grant.id);

    await updateConversation(chat.id, { workspaceGrantId: nextGrant.id });
    assert.equal(await keepRestoredContext({ chatId: chat.id, expected: summary, restored: firstSnapshot }), false);
    const second = await ask("on-second-workspace");
    assert.match(second, /previous-b/);
    assert.doesNotMatch(second, /previous-a|FIRST-WORKSPACE-CONTRACT|SECOND-WORKSPACE-CONTRACT/);
    assert.equal((await saved()).restored?.workspaceId, nextGrant.id);

    await revokeGrant(nextGrant.id);
    const revoked = await ask("after-revocation");
    assert.doesNotMatch(revoked, /previous-[ab]|FIRST-WORKSPACE-CONTRACT|SECOND-WORKSPACE-CONTRACT/);
    assert.match(revoked, /Earlier work completed/);
    assert.deepEqual((await saved()).restored, { version: 3, workspaceId: null, text: "", inputTokens: firstSnapshot.inputTokens });
  } finally {
    await revokeGrant(grant.id);
    await revokeGrant(nextGrant.id);
    rmSync(root, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  }
});

test("a legacy restore that repeats AGENTS.md is rebuilt without losing other files", async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-restore-")));
  const grant = await createGrant({ path: root });
  try {
    writeFileSync(join(root, "AGENTS.md"), "CURRENT-AGENTS-BODY\n");
    writeFileSync(join(root, "contract.txt"), "OTHER-RESTORED-BODY\n");
    const files = ["AGENTS.md", "contract.txt"].map(path => ({ path, grantId: grant.id }));
    const source = { ...files[0], hash: readProjectHash(root, "AGENTS.md") };
    const draft = await fileReferences({ files, workspaceId: grant.id, tokens: 1000, projectInstructions: source });
    assert.match(draft, /contract\.txt/);
    assert.doesNotMatch(draft, /AGENTS\.md|CURRENT-AGENTS-BODY|OTHER-RESTORED-BODY/);
    assert.equal(await fileReferences({ files, workspaceId: grant.id, tokens: 1 }), "");
    assert.equal(await fileReferences({ files, workspaceId: "other", tokens: 1000 }), "");

    const chat = await db.chat.create({ data: { title: "Restore with AGENTS.md", workspaceGrantId: grant.id, ephemeral: true } });
    const boundary = await db.message.create({ data: { chatId: chat.id, role: "assistant", content: "Earlier work completed.", createdAt: new Date(1000) } });
    const summary = "[Task state v1]\nEarlier work completed.";
    await db.chat.update({ where: { id: chat.id }, data: { summary, summaryRevision: 0, summaryUpToMessageId: boundary.id,
      summaryState: JSON.stringify({ ...EMPTY_SUMMARY_STATE, files, restored: { version: 1, workspaceId: grant.id, text: "LEGACY-AGENTS-REPETITION" } }) } });
    const prompts = answers(t);
    const response = await post({ chatId: chat.id, messages: [{ ...latest("Continue the project."), id: "restore-project-once" }] });
    assert.match(await wireText(response), /Answered/);
    assert.equal(prompts.at(-1)!.split("CURRENT-AGENTS-BODY").length - 1, 1);
    assert.match(prompts.at(-1)!, /contract\.txt/);
    assert.doesNotMatch(prompts.at(-1)!, /OTHER-RESTORED-BODY/);
    assert.doesNotMatch(prompts.at(-1)!, /LEGACY-AGENTS-REPETITION/);
    const cached = readSummaryState((await db.chat.findUniqueOrThrow({ where: { id: chat.id } })).summaryState).restored;
    assert.equal(cached?.projectInstructionsPath, "AGENTS.md");
    assert.doesNotMatch(cached?.text ?? "", /CURRENT-AGENTS-BODY/);

    rmSync(join(root, "AGENTS.md"));
    const next = await post({ chatId: chat.id, messages: [{ ...latest("Continue after the file was removed."), id: "restore-after-project-removal" }] });
    assert.match(await wireText(next), /Answered/);
    assert.doesNotMatch(prompts.at(-1)!, /CURRENT-AGENTS-BODY|LEGACY-AGENTS-REPETITION/);
    assert.match(prompts.at(-1)!, /contract\.txt/);
    assert.doesNotMatch(prompts.at(-1)!, /OTHER-RESTORED-BODY/);
    assert.equal(readSummaryState((await db.chat.findUniqueOrThrow({ where: { id: chat.id } })).summaryState).restored?.projectInstructionsPath, undefined);
  } finally {
    await revokeGrant(grant.id);
    rmSync(root, { recursive: true, force: true });
  }
});

test("an exact record of what was done travels under the summary, written by no model", async () => {
  const messages: ModelMessage[] = [
    { role: "assistant", content: [{ type: "tool-call", toolName: "runTerminalCommand", toolCallId: "run", input: { command: "npm test" } }, { type: "tool-call", toolName: "editProjectFile", toolCallId: "edit", input: { grantId: "g", path: "a.ts" } }] },
    { role: "tool", content: [{ type: "tool-result", toolName: "runTerminalCommand", toolCallId: "run", output: { type: "json", value: { exitCode: 2 } } }, { type: "tool-result", toolName: "editProjectFile", toolCallId: "edit", output: { type: "json", value: { path: "a.ts", created: false, added: 3, removed: 1, hash: "h1" } } }] },
  ];
  const state = foldIntoState({ ...EMPTY_SUMMARY_STATE, restored: { version: 3, text: "from the summary before", workspaceId: null } }, { toolCalls: toolCallsIn(messages) });
  assert.equal(state.restored, undefined, "what was put back belonged to the summary before");
  assert.equal(state.files[0].hash, "h1");
  assert.match(recordedFacts(state), /ran: npm test -> exit 2; toolCallId=/);
  assert.match(recordedFacts(state), /edited: a\.ts \(\+3 -1\)/);
  assert.equal(recordedFacts(EMPTY_SUMMARY_STATE), "");
  const manager = createStepContext({ budget: contextBudget({ contextLength: 200_000 }), system: "system", summarize: async () => "unused", handoff: { state: "the summary", calls: [] }, recorded: () => recordedFacts(state) });
  assert.match((await manager.prepare([{ role: "user", content: "go" }])).messages[0].content as string, /the summary\n\nRecorded by the application[\s\S]*npm test/);
  const requested = foldIntoState(EMPTY_SUMMARY_STATE, { toolCalls: [
    { toolName: "runTerminalCommand", toolCallId: "waiting", input: { command: "npm run release-check" } },
    { toolName: "runTerminalCommand", toolCallId: "declined", input: { command: "npm run release" }, output: "Approval denied" },
  ] });
  assert.match(recordedFacts(requested), /requested: npm run release-check -> no result recorded; toolCallId=waiting/);
  assert.match(recordedFacts(requested), /requested: npm run release -> no result recorded; toolCallId=declined/);
});

test("successive folds preserve command identities, final status and log references", () => {
  const [first, second, third, foreground] = Array.from({ length: 4 }, () => randomUUID());
  const startedAt = "2026-01-01T00:00:00.000Z", restart = Date.parse(startedAt) + 1;
  const launch = (id: string) => ({ toolName: "runTerminalCommand", toolCallId: `launch-${id}`,
    input: { command: "node same-job.cjs", runInBackground: true }, output: { id, startedAt, status: "running", exitCode: null } });
  const firstFold = foldIntoState(readSummaryState(JSON.stringify({ log: ["ran: old command -> exit 0"] })), { toolCalls: [launch(first), launch(second), launch(third)] });
  const secondFold = foldIntoState(readSummaryState(JSON.stringify(firstFold)), { toolCalls: [
    { toolName: "checkTerminalCommand", input: { id: first }, output: { id: first, status: "running", log: { id: first, expiresAt: "2999-01-01T00:00:00Z" } } },
    { toolName: "stopTerminalCommand", input: { id: first }, output: { id: first, status: "stopped", exitCode: null } },
    { toolName: "checkTerminalCommand", input: { id: second }, output: { id: second, status: "timed-out", exitCode: 1, log: { id: second, expiresAt: startedAt } } },
    { toolName: "checkTerminalCommand", input: { id: third }, output: "Command unavailable" },
    { toolName: "runTerminalCommand", input: { command: "node preparation.cjs" }, output: { id: foreground, status: "failed", exitCode: 4 } },
    launch(first),
  ] });
  const lines = recordedFacts(readSummaryState(JSON.stringify(secondFold)), undefined, restart).split("\n");
  const lineFor = (id: string) => lines.filter(line => line.startsWith(`- Terminal command ${id}:`));
  assert.equal(lineFor(first).length, 1);
  assert.match(lineFor(first)[0], new RegExp(`stopped.*node same-job\\.cjs.*toolCallId=launch-${first}.*saved log ${first} \\(readTerminalLog`));
  assert.match(lineFor(second)[0], new RegExp(`timed-out; exit code 1;.*saved log ${second} expired`));
  assert.match(lineFor(third)[0], /outcome unknown after service restart \(last observed running\)/);
  assert.match(lineFor(foreground)[0], /failed; exit code 4/);
  assert.ok(lines.includes("- ran: old command -> exit 0"));
});

test("two automatic compactions carry background command evidence into a later request", async t => {
  await capacity(32_000);
  const { chat } = await longChat();
  const startedAt = "2026-01-01T00:00:00.000Z";
  const [completed, stopped, interrupted, short] = Array.from({ length: 4 }, () => randomUUID());
  const command = "node check.cjs";
  const log = (id: string) => ({ id, stdoutBytes: 32_000, stderrBytes: 0, complete: true, expiresAt: "2999-01-01T00:00:00Z" });
  await db.message.updateMany({ where: { chatId: chat.id, clientMessageId: "assistant-0" }, data: { content: encodePersistedAssistantToolMessage({
    type: "assistant-tool-message", text: words("Started the commands"), tools: [completed, stopped, interrupted, short].map(id => ({
      toolCallId: `launch-${id}`, toolName: "runTerminalCommand", state: "output-available", input: { command, runInBackground: true },
      output: { id, status: "running", startedAt, exitCode: null, background: true },
    })),
  }) } });
  t.mock.method(languageModel, "doGenerate", async () => summaryAnswer("The user asked to verify independent jobs."));
  assert.ok(await compactAfterTurn({ chatId: chat.id, modelRef: CHAT_MODEL_REF }));
  const saved = () => db.chat.findUniqueOrThrow({ where: { id: chat.id } });
  const first = await saved();
  assert.match(recordedFacts(readSummaryState(first.summaryState)), new RegExp(`${completed}: last observed running`));

  const run = await db.agentRun.create({ data: { chatId: chat.id, goal: "Verify jobs", status: "succeeded", startedAt } });
  await db.backgroundTerminalCommand.create({ data: {
    id: completed, runId: run.id, grantId: "test-folder", grantRevision: startedAt, command, startedAt,
    result: { status: "completed", exitCode: 0, finishedAt: startedAt, stdout: "saved tail", stderr: "", outputOmitted: true, log: log(completed) },
  } });
  for (let turn = 8; turn < 16; turn++) {
    await db.message.create({ data: { chatId: chat.id, role: "user", content: words(`user turn ${turn}`), createdAt: new Date(2026, 10, 1, 0, turn) } });
    const content = turn === 8 ? encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: words("Stopped one command"), tools: [{
      toolName: "stopTerminalCommand", toolCallId: `stop-${stopped}`, state: "output-available", input: { id: stopped },
      output: { id: stopped, status: "stopped", exitCode: null, log: log(stopped) },
    }, ...["short-output", "empty-check"].map((toolCallId, index) => ({
      toolName: "checkTerminalCommand", toolCallId, state: "output-available" as const, input: { id: short },
      output: { id: short, status: "completed", exitCode: 0, newStdout: index === 0 ? "SHORT-RESULT-731" : "", newStderr: "" },
    }))] }) : words(`assistant turn ${turn}`);
    await db.message.create({ data: { chatId: chat.id, role: "assistant", content, createdAt: new Date(2026, 10, 1, 0, turn, 1) } });
  }
  assert.ok(await compactAfterTurn({ chatId: chat.id, modelRef: CHAT_MODEL_REF }));
  const second = await saved();
  assert.notEqual(second.summaryUpToMessageId, first.summaryUpToMessageId);
  const facts = recordedFacts(readSummaryState(second.summaryState));
  assert.match(facts, new RegExp(`${stopped}: stopped`));
  const outputId = facts.match(new RegExp(`${short}: completed;[^\\n]*; toolCallId=([^;\\n]+)`))?.[1];
  assert.equal(outputId, "short-output", "a later empty check does not replace the useful output reference");
  const recovered = await lookupConversationHistory(chat.id, { toolCallId: outputId });
  assert.equal(recovered.found, true);
  assert.match(JSON.stringify(recovered), /SHORT-RESULT-731/);

  await capacity(200_000);
  const prompts = answers(t);
  const response = await post({ chatId: chat.id, messages: [latest("Audit the previous commands without repeating them.")] });
  assert.equal(response.status, 200);
  await response.text();
  assert.equal(prompts.length, 1);
  const messages = JSON.parse(prompts[0]) as { content: string | { text?: string }[] }[];
  const prompt = messages.flatMap(({ content }) => typeof content === "string" ? [content] : content.map(part => part.text ?? "")).join("\n");
  assert.match(prompt, new RegExp(`${completed}: completed; exit code 0;[^\\n]*saved log ${completed}`));
  assert.match(prompt, new RegExp(`${stopped}: stopped;[^\\n]*saved log ${stopped}`));
  assert.match(prompt, new RegExp(`${interrupted}: outcome unknown after service restart`));
  assert.match(prompt, new RegExp(`${short}: completed;[^\\n]*; toolCallId=short-output; initialToolCallId=launch-${short}`));
  assert.doesNotMatch(prompt, /saved tail/, "the summary carries the log reference without injecting new raw output");
});

test("old approval records preserve the decision separately from execution", async () => {
  const chat = await db.chat.create({ data: { title: "Approval evidence" } });
  for (const approved of [undefined, false, true]) {
    const tool = {
      toolName: "runTerminalCommand", toolCallId: `approval-${approved}`,
      state: approved === undefined ? "approval-requested" : "approval-responded",
      input: { command: "node check.cjs" }, approval: { id: "approval-id", ...(approved !== undefined ? { approved } : {}) },
    };
    await db.message.create({ data: { chatId: chat.id, role: "assistant", content: encodePersistedAssistantToolMessage({
      type: "assistant-tool-message", text: "", tools: [tool],
    }) } });
    const reply = await lookupConversationHistory(chat.id, { toolCallId: tool.toolCallId });
    assert.ok("text" in reply);
    assert.deepEqual(JSON.parse(reply.text), { state: tool.state, ...(approved !== undefined ? { approved } : {}), input: tool.input });
    const excerpt = historicalToolText({ ...tool, type: "tool-runTerminalCommand" } as UIMessage["parts"][number]);
    if (approved === undefined) assert.doesNotMatch(excerpt, /"approved":/);
    else assert.ok(excerpt.includes(`"approved":${approved}`));
  }
});

test("the model can look up what a summary left out, only in its own conversation", async () => {
  const chat = await db.chat.create({ data: { title: "Lookup" } });
  const other = await db.chat.create({ data: { title: "Other" } });
  const long = `start ${"x".repeat(30_000)} PELICAN-7319`;
  await db.message.create({ data: { chatId: chat.id, role: "user", content: "Where is the access code?", createdAt: new Date(1000) } });
  await db.message.create({ data: { chatId: chat.id, role: "assistant", createdAt: new Date(2000), content: encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "Found it.", tools: [{ toolCallId: "read-1", toolName: "readProjectFile", state: "output-available", input: { path: "a.txt" }, output: { text: long } }] }) } });
  await db.message.create({ data: { chatId: other.id, role: "user", content: "SECRET-OF-ANOTHER-CHAT" } });

  const found = await lookupConversationHistory(chat.id, { query: "pelican-7319" });
  assert.equal(found.found, true);
  assert.equal((found as { matches: { toolCallId?: string; snippet: string }[] }).matches[0].toolCallId, "read-1");
  assert.match((found as { matches: { snippet: string }[] }).matches[0].snippet, /PELICAN-7319/);
  assert.ok((found as { matches: { snippet: string }[] }).matches[0].snippet.length < 1_000, "a match is a snippet, not the record");

  const first = await lookupConversationHistory(chat.id, { toolCallId: "read-1" }) as { text: string; nextOffset: number };
  assert.equal(first.text.length, 20_000);
  const rest = await lookupConversationHistory(chat.id, { toolCallId: "read-1", offset: first.nextOffset }) as { text: string; nextOffset: number | null };
  assert.match(rest.text, /PELICAN-7319/);
  assert.equal(rest.nextOffset, null);
  assert.equal((await lookupConversationHistory(chat.id, { query: "SECRET-OF-ANOTHER-CHAT" })).found, false);
  assert.equal((await lookupConversationHistory(chat.id, { toolCallId: "elsewhere" })).found, false);
  await assert.rejects(lookupConversationHistory(null, { query: "x" }));

  const tool = getToolDescriptor("readConversationHistory")!;
  assert.equal(tool.surface.user, null, "it is the model's, not a person's");
  assert.equal(tool.surface.underlying, "model");
  assert.notEqual(tool.surface.template, "selectable", "and no template chooses it");
  const refused = await runTool({ tool: "readConversationHistory", input: { query: "PELICAN" }, chatId: chat.id });
  assert.equal(refused.status, 400, "a person cannot run it");
  const offered = await post({ chatId: chat.id, model: CHAT_MODEL_REF, invocation: { toolId: "readConversationHistory" }, messages: [{ id: "chose-lookup", role: "user", metadata: { invocation: { toolId: "readConversationHistory" } }, parts: [{ type: "text", text: "look it up" }] }] });
  assert.notEqual(offered.status, 200, "or choose it for the model");
  await offered.text();
  assert.equal(tool.inputSchema.safeParse({ query: "a", toolCallId: "b" }).success, false, "one way of looking at a time");
});

test("a finished turn decides from what the provider counted, not from the estimate", async t => {
  await capacity(32_000);
  const budget = contextBudget(await modelInLibrary("chat", CHAT_MODEL_REF), (await getModelPreferences()).contextLimits[`openrouter:${CHAT_MODEL_REF.modelId}`]);
  const chat = await db.chat.create({ data: { title: "Measured" } });
  const report = (measured: number) => ({ checks: 1, compactions: 0, degraded: false, estimatedInputTokens: budget.triggerTokens, measuredInputTokens: measured, observedRatio: 0.5, usageCalibration: 0.5, budget: { contextWindow: budget.contextWindow, capacitySource: budget.capacitySource, counting: budget.counting, inputTokens: budget.inputTokens, triggerTokens: budget.triggerTokens } });
  const turns = async (measured: number, offset: number) => {
    for (let index = 0; index < 2; index++) {
      await db.message.create({ data: { chatId: chat.id, role: "user", clientMessageId: `u-${offset}-${index}`, content: `question ${index} ${"word ".repeat(6000)}`, createdAt: new Date(2026, 10, 1, offset, index, 0) } });
      await db.message.create({ data: { chatId: chat.id, role: "assistant", clientMessageId: `a-${offset}-${index}`, content: encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "ok", tools: [], modelLabel: `${CHAT_MODEL_REF.providerId}/${CHAT_MODEL_REF.modelId}`, contextBudget: report(measured) }), createdAt: new Date(2026, 10, 1, offset, index, 1) } });
    }
  };
  let calls = 0;
  t.mock.method(languageModel, "doGenerate", async () => { calls++; return summaryAnswer("Earlier."); });
  await turns(Math.floor(budget.triggerTokens * 0.4), 0);
  await compactAfterTurn({ chatId: chat.id, modelRef: CHAT_MODEL_REF });
  assert.equal(calls, 0, "the estimate reached the trigger, but the provider counted far less, so there is room");
  await turns(budget.triggerTokens - 50, 1);
  await compactAfterTurn({ chatId: chat.id, modelRef: CHAT_MODEL_REF });
  assert.ok(calls > 0, "the provider's count plus another such turn reaches it");
});

test("a fold during a turn puts the files back at once, leaving out what is still in view", async () => {
  const seen: Set<string>[] = [];
  const block = (id: string, path: string): ModelMessage[] => [
    { role: "assistant", content: [{ type: "tool-call", toolName: "readProjectFile", toolCallId: id, input: { path, script: `progress ${"0".repeat(22)}\n`.repeat(110) } }] },
    { role: "tool", content: [{ type: "tool-result", toolName: "readProjectFile", toolCallId: id, output: { type: "json", value: { ok: true } } }] },
  ];
  const manager = createStepContext({ budget: contextBudget({ contextLength: 10_000 }), system: "system", summarize: async () => "state",
    restoreAfterFold: async inUse => { seen.push(inUse); return "File old.ts as it was when this summary was written:\nRESTORED-CONTENT"; } });
  const { messages } = await manager.prepare([{ role: "user", content: "go" }, ...block("one", "old.ts"), ...block("two", "new.ts")]);
  assert.equal(manager.report.compactions, 1);
  assert.match(messages[0].content as string, /state[\s\S]*RESTORED-CONTENT/);
  assert.deepEqual([...seen[0]], ["new.ts"], "the file still in view is not brought back");
  const failing = createStepContext({ budget: contextBudget({ contextLength: 10_000 }), system: "system", summarize: async () => "state", restoreAfterFold: async () => { throw new Error("cannot read"); } });
  const carried = await failing.prepare([{ role: "user", content: "go" }, ...block("one", "old.ts"), ...block("two", "new.ts")]);
  assert.match(carried.messages[0].content as string, /state/, "a failure to put things back does not stop the turn");
});

test("a finished turn folds early when another turn its size would not fit, so the next request does not wait", async t => {
  await capacity(32_000);
  const window = (await conversationWindow(await modelInLibrary("chat", CHAT_MODEL_REF), CHAT_MODEL_REF)).maxTokens;
  const sized = (tokens: number) => "word ".repeat(Math.ceil(tokens * 4 / 5));
  const chatWith = async (turns: number[]) => {
    const chat = await db.chat.create({ data: { title: "Sized" } });
    for (const [index, tokens] of turns.entries()) for (const role of ["user", "assistant"] as const) await db.message.create({ data: { chatId: chat.id, role, clientMessageId: `${role}-${index}`, content: role === "user" ? sized(tokens) : "ok", createdAt: new Date(2026, 10, 1, 0, index, role === "user" ? 0 : 1) } });
    return chat;
  };
  let calls = 0;
  t.mock.method(languageModel, "doGenerate", async () => { calls++; return summaryAnswer("Earlier."); });
  const room = await chatWith([0.2, 0.2, 0.2].map(share => window * share));
  await compactAfterTurn({ chatId: room.id, modelRef: CHAT_MODEL_REF });
  assert.equal(calls, 0, "60% with small turns: the next one fits, so nothing to do yet");
  const tight = await chatWith([0.2, 0.2, 0.35].map(share => window * share));
  await compactAfterTurn({ chatId: tight.id, modelRef: CHAT_MODEL_REF });
  assert.ok(calls > 0, "75% with a 35% turn: another like it would not fit");
  assert.ok((await db.chat.findUniqueOrThrow({ where: { id: tight.id } })).summary);
  const before = calls;
  const early = await chatWith([0.45]);
  await compactAfterTurn({ chatId: early.id, modelRef: CHAT_MODEL_REF });
  assert.equal(calls, before, "one very large turn alone does not start folding below half the window");
});

test("a finished turn folds when the measured input says the next request would reach the trigger, though the window says it fits", async t => {
  await capacity(32_000);
  const { contextBudget: budgetOf } = await import("@/lib/models/context-budget");
  const budget = budgetOf(await modelInLibrary("chat", CHAT_MODEL_REF), (await getModelPreferences()).contextLimits[`openrouter:${CHAT_MODEL_REF.modelId}`]);
  const window = budget.triggerTokens;
  const sized = (tokens: number) => "word ".repeat(Math.ceil(tokens * 4 / 5));
  const answer = (estimatedInputTokens: number) => encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "ok", tools: [], modelLabel: `${CHAT_MODEL_REF.providerId}/${CHAT_MODEL_REF.modelId}`, contextBudget: { checks: 1, compactions: 0, degraded: false, estimatedInputTokens, budget } });
  const chatWith = async (measured: number) => {
    const chat = await db.chat.create({ data: { title: "Measured" } });
    for (let index = 0; index < 3; index++) {
      await db.message.create({ data: { chatId: chat.id, role: "user", clientMessageId: `user-${index}`, content: sized(window * 0.2), createdAt: new Date(2026, 10, 1, 0, index, 0) } });
      await db.message.create({ data: { chatId: chat.id, role: "assistant", clientMessageId: `assistant-${index}`, content: answer(measured), createdAt: new Date(2026, 10, 1, 0, index, 1) } });
    }
    return chat;
  };
  let calls = 0;
  t.mock.method(languageModel, "doGenerate", async () => { calls++; return summaryAnswer("Earlier."); });
  await compactAfterTurn({ chatId: (await chatWith(Math.floor(window * 0.6))).id, modelRef: CHAT_MODEL_REF });
  assert.equal(calls, 0, "60% used and a 20% turn: the next request fits");
  await compactAfterTurn({ chatId: (await chatWith(Math.floor(window * 0.85))).id, modelRef: CHAT_MODEL_REF });
  assert.ok(calls > 0, "85% used with instructions and tools counted, though the turns alone are only 60% of the window");
});

test("background lookahead uses only the latest answer for the planned model and budget", async t => {
  const { saveChatMessage } = await import("@/lib/chat/store");
  await capacity(100_000);
  const budget = contextBudget(await modelInLibrary("chat", CHAT_MODEL_REF), (await getModelPreferences()).contextLimits[`openrouter:${CHAT_MODEL_REF.modelId}`]);
  const selected = `${CHAT_MODEL_REF.providerId}/${CHAT_MODEL_REF.modelId}`, fallback = `${OTHER_MODEL.providerId}/${OTHER_MODEL.modelId}`;
  const report = { checks: 1, compactions: 0, degraded: false, estimatedInputTokens: 1, measuredInputTokens: budget.triggerTokens, budget };
  const summary = gatedSummary(t);
  summary.release();
  for (const scenario of ["legacy other model", "fallback", "changed budget", "no latest report", "later submission", "matching"] as const) {
    const { chat } = await longChat(4);
    const row = await db.message.findFirstOrThrow({ where: { chatId: chat.id, clientMessageId: scenario === "no latest report" ? "assistant-2" : "assistant-3" } });
    const content = encodePersistedAssistantToolMessage({
      type: "assistant-tool-message", text: row.content, tools: [], modelLabel: scenario === "legacy other model" ? fallback : selected,
      contextBudget: { ...report, ...(scenario === "fallback" ? { modelLabel: fallback } : {}),
        ...(scenario === "changed budget" ? { budget: { ...budget, inputTokens: budget.inputTokens - 100 } } : {}) },
    });
    await saveChatMessage({ chatId: chat.id, role: "assistant", clientMessageId: row.clientMessageId!, content, updateExisting: true });
    if (scenario === "later submission") await db.message.create({ data: { chatId: chat.id, role: "user", content: "New request", createdAt: new Date(row.createdAt.getTime() + 1) } });
    await compactAfterTurn({ chatId: chat.id, modelRef: CHAT_MODEL_REF, answerId: "assistant-3" });
    assert.equal(summary.inputs.length, scenario === "matching" ? 1 : 0, scenario);
  }
});

test("a request that must fold before it can start says so, and its response starts first", async t => {
  await capacity(32_000);
  const { contextBudget: budgetOf } = await import("@/lib/models/context-budget");
  const window = budgetOf(await modelInLibrary("chat", CHAT_MODEL_REF), (await getModelPreferences()).contextLimits[`openrouter:${CHAT_MODEL_REF.modelId}`]).triggerTokens;
  // Under the window on its own, over the trigger once instructions and tools are added.
  const chat = await db.chat.create({ data: { title: "Tight" } });
  const history: UIMessage[] = [];
  for (let index = 0; index < 2; index++) for (const role of ["user", "assistant"] as const) {
    const id = `${role}-${index}`, text = role === "user" ? "word ".repeat(Math.ceil(window * 0.47 * 4 / 5)) : "ok";
    await db.message.create({ data: { chatId: chat.id, role, clientMessageId: id, content: text, createdAt: new Date(2026, 10, 1, 0, index, role === "user" ? 0 : 1) } });
    history.push({ id, role, parts: [{ type: "text", text }] });
  }
  const summary = gatedSummary(t), prompts = answers(t);
  const pending = post({ chatId: chat.id, messages: [...history, latest()] });
  await summary.reached;
  const response = await pending;
  assert.equal(response.status, 200, "the response started while the fold was running");
  const reader = response.body!.getReader();
  assert.match(await firstChunk(reader), /"data-context-status".*"organizing":true/);
  assert.equal(prompts.length, 0);
  summary.release();
  const rest = await readAll(reader);
  assert.match(rest, /"organizing":false/);
  assert.match(rest, /Answered/);
  assert.match(prompts[0], /planning a trip to Lisbon/);
});

test("the auxiliary setting is written only once chosen, so an older build can still read the rest", async () => {
  await seedTestModelPreferences(db);
  const stored = async () => (await db.workspacePreference.findUniqueOrThrow({ where: { id: "local" } })).settings as Record<string, unknown>;
  await saveModelPreferences(await getModelPreferences());
  assert.equal("auxiliary" in await stored(), false);
  assert.equal((await getModelPreferences()).auxiliary, null, "it still reads as unset");
  await saveModelPreferences({ ...await getModelPreferences(), auxiliary: OTHER_MODEL });
  assert.deepEqual((await stored()).auxiliary, OTHER_MODEL);
  await saveModelPreferences({ ...await getModelPreferences(), auxiliary: null });
  assert.equal("auxiliary" in await stored(), false, "clearing it takes it out again");
});

test("a fold that keeps failing stops costing calls until the conversation has grown, and a person can still try", async t => {
  await capacity(32_000);
  const { chat } = await longChat();
  let calls = 0;
  t.mock.method(languageModel, "doGenerate", async () => { calls++; throw new Error("summary provider down"); });
  for (let attempt = 0; attempt < 3; attempt++) await compactAfterTurn({ chatId: chat.id, modelRef: CHAT_MODEL_REF });
  const failing = calls;
  assert.ok(failing >= 3);
  await compactAfterTurn({ chatId: chat.id, modelRef: CHAT_MODEL_REF });
  assert.equal(calls, failing, "paused");
  assert.equal((await runTool({ tool: "compactContext", input: {}, chatId: chat.id })).status, 502);
  assert.ok(calls > failing, "a person's request still tries");
  const tried = calls;
  for (let index = 0; index < 10; index++) await db.message.create({ data: { chatId: chat.id, role: "user", clientMessageId: `more-${index}`, content: "more" } });
  await compactAfterTurn({ chatId: chat.id, modelRef: CHAT_MODEL_REF });
  assert.ok(calls > tried, "tries again once the conversation has grown");
});

test("if the auxiliary model fails, the model the work is for takes over", async t => {
  await capacity(32_000);
  await saveModelPreferences({ ...await getModelPreferences(), auxiliary: OTHER_MODEL });
  const { chat } = await longChat();
  let calls = 0;
  t.mock.method(languageModel, "doGenerate", async () => { if (++calls === 1) throw new Error("auxiliary down"); return summaryAnswer("Earlier: Lisbon."); });
  assert.ok(await compactAfterTurn({ chatId: chat.id, modelRef: CHAT_MODEL_REF }));
  assert.equal((await db.chat.findUniqueOrThrow({ where: { id: chat.id } })).summaryModelId, `${CHAT_MODEL_REF.providerId}:${CHAT_MODEL_REF.modelId}`);
});

test("the summary can be read back for the transcript, and a conversation with none has nothing to show", async () => {
  const { GET } = await import("@/app/api/conversations/[id]/summary/route");
  const read = async (id: string) => { const response = await GET(new NextRequest(`http://localhost/api/conversations/${id}/summary`, { headers: { cookie: localAccessCookie() } }), { params: Promise.resolve({ id }) }); assert.equal(response.status, 200); return (await response.json()).data; };
  assert.equal(await read("no-such-conversation"), null);
  const { chat } = await longChat(2);
  assert.equal(await read(chat.id), null);
  const covered = await db.message.findFirstOrThrow({ where: { chatId: chat.id, clientMessageId: "assistant-0" } });
  await db.chat.update({ where: { id: chat.id }, data: { summary: "[Task state v1]\nWhat happened.", summaryUpToMessageId: covered.id, summaryRevision: 0 } });
  assert.deepEqual(await read(chat.id), { summary: "What happened.", coveredIds: [covered.id, "assistant-0"] });
});

test("a summary sees more of each tool result when its model has room, and the usual record otherwise", () => {
  assert.equal(summaryRecordCharacters(15_000), 6000, "a small model's summary still sees the data itself");
  assert.equal(summaryRecordCharacters(181_000), 22_625);
  assert.equal(summaryRecordCharacters(1_000_000), 24_000);
  const lines = Array.from({ length: 300 }, (_, index) => ({ line: index + 1, text: index === 150 ? "the access code is PELICAN-7319" : `filler ${index} ${"text ".repeat(4)}` }));
  const part = { type: "tool-readProjectFile", toolCallId: "c", state: "output-available", input: { path: "notes.txt" }, output: { path: "notes.txt", hash: "abc", totalLines: 300, nextLine: null, lines } } as UIMessage["parts"][number];
  assert.doesNotMatch(historicalToolText(part), /PELICAN-7319/, "the usual record keeps only the ends");
  const left = /\[lines (\d+)-(\d+) left out; read them with startLine \1, lineCount (\d+)\]/.exec(historicalToolText(part));
  assert.ok(left, "and says which lines it left out and how to get them");
  assert.equal(Number(left[2]) - Number(left[1]) + 1, Number(left[3]));
  assert.match(historicalToolText(part), /path=notes\.txt hash=abc totalLines=300/);
  assert.match(historicalToolText(part, summaryRecordCharacters(181_000)), /PELICAN-7319/);
  assert.ok(historicalToolText(part, summaryRecordCharacters(181_000)).length <= 22_625);
});

test("the rules for writing a summary are not passed off as rules for the conversation", () => {
  const instructions = taskStateInstructions(1000);
  assert.doesNotMatch(instructions, /Do not execute anything/);
  assert.match(instructions, /leave them out of the handoff/);
});

test("the model is told to use its judgment on tools unless the user said not to", () => {
  const prompt = buildSystemPrompt(true);
  assert.match(prompt, /the user does not have to ask/i);
  assert.match(prompt, /says in this conversation not to use a tool/);
  assert.doesNotMatch(buildSystemPrompt(false), /the user does not have to ask/i);
});

test("an instruction during compaction reaches the fallback once and is recorded in the run goal", async t => {
  await capacity(32_000);
  const { chat, history } = await longChat();
  const { steerTurn } = await import("@/lib/chat/live-turns");
  const { providerState } = await import("../helpers/model-provider");
  const { MockLanguageModelV3 } = await import("ai/test");
  const { observeLanguageModel } = await import("@/lib/models/observe-language");
  const { modelCallSource } = await import("@/lib/models/call-context");
  const { skipRetryWaits } = await import("../helpers/retry-waits");
  skipRetryWaits(t);
  const settings = await getModelPreferences();
  settings.chat.fallback = OTHER_MODEL;
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings } });
  const unavailable = new MockLanguageModelV3({ doStream: async () => { throw Object.assign(new Error("unavailable"), { statusCode: 503 }); } });
  providerState.chatFactory = (ref, options) => modelCallSource() === "summary"
    ? languageModel : observeLanguageModel(unavailable, ref, () => languageModel, options);
  t.after(() => { providerState.chatFactory = undefined; });
  const summary = gatedSummary(t), prompts = answers(t);
  const response = await post({ chatId: chat.id, messages: [...history, latest()] });
  const reader = response.body!.getReader();
  try {
    assert.match(await firstChunk(reader), /"organizing":true/);
    await summary.reached;
    const target = /"target":"([^"]+)"/.exec(await firstChunk(reader))?.[1];
    assert.ok(target);
    steerTurn(chat.id, { id: crypto.randomUUID(), target, text: "保留所有原件" });
    assert.equal(prompts.length, 0);
  } finally { summary.release(); }
  const text = await readAll(reader);
  assert.match(text, /"state":"applied"/);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].split("保留所有原件").length - 1, 1);
  assert.match(prompts[0], /Lisbon/);
  const run = await db.agentRun.findFirstOrThrow({ where: { chatId: chat.id } });
  assert.match(run.goal, /保留所有原件/);
  assert.ok(unavailable.doStreamCalls.length, "the primary model was tried");
});

for (const reason of ["provider failure", "stop during admission", "goal write failure"] as const) {
  test(`task updates respect model admission and recovery storage on ${reason}`, async t => {
    const { currentTurn } = await import("@/lib/agent/turn-context");
    const { providerState } = await import("../helpers/model-provider");
    const { observeLanguageModel } = await import("@/lib/models/observe-language");
    providerState.chatFactory = (ref, options) => observeLanguageModel(languageModel, ref, () => languageModel, options);
    const chat = await db.chat.create({ data: { title: "Update timing" } });
    const update = "Keep the original files.";
    const original = languageModel.doStream.bind(languageModel);
    const prompts: string[] = [];
    let cancelled = false;
    if (reason === "goal write failure") {
      await db.$executeRawUnsafe(`CREATE TRIGGER refuse_goal BEFORE UPDATE OF goal ON agent_runs BEGIN SELECT RAISE(ABORT, 'refused'); END`);
      t.after(async () => { await db.$executeRawUnsafe("DROP TRIGGER IF EXISTS refuse_goal"); });
    }
    t.mock.method(languageModel, "doStream", async options => {
      prompts.push(JSON.stringify(options.prompt));
      if (prompts.length === 1) {
        const steering = currentTurn()!.steering!;
        steering.submit({ id: randomUUID(), target: steering.snapshot().target, text: update });
        return original(options);
      }
      if (reason === "provider failure") throw Object.assign(new Error("Provider refused the updated request"), { statusCode: 400 });
      if (reason === "stop during admission") stopTurn(chat.id);
      return { stream: new ReadableStream<LanguageModelV3StreamPart>({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ type: "tool-call", toolName: "updatePlan", toolCallId: "stale", input: JSON.stringify({ items: [{ content: "stale", status: "pending" }] }) });
          controller.enqueue({ type: "finish", finishReason: { unified: "tool-calls", raw: undefined }, usage: summaryAnswer("").usage });
          controller.close();
        },
        cancel() { cancelled = true; },
      }) };
    });
    const wire = await wireText(await post({ chatId: chat.id, messages: [latest()] }));
    assert.equal(prompts.length, 2);
    assert.ok(prompts[1].includes(update));
    const run = await db.agentRun.findFirstOrThrow({ where: { chatId: chat.id }, include: { steps: true } });
    assert.equal(run.goal, "What next?");
    assert.equal(run.steps.length, 0);
    assert.equal(run.status, reason === "stop during admission" ? "cancelled" : "failed");
    assert.equal(await db.modelRequest.count({ where: { usageId: run.id, status: "pending" } }), 0);
    const reply = await db.message.findFirstOrThrow({ where: { chatId: chat.id, role: "assistant" } });
    const state = reason === "goal write failure" ? "applied" : "expired";
    assert.ok(wire.includes(`"state":"${state}"`));
    assert.equal(decodePersistedAssistantToolMessage(reply.content)?.steering?.[0].state, state);
    if (reason !== "provider failure") assert.equal(cancelled, true);
  });
}

test("an in-turn handoff sees accepted revisions once and excludes updates still awaiting admission", async t => {
  const { currentTurn } = await import("@/lib/agent/turn-context");
  const { chat, history } = await longChat(1);
  const accepted = "Keep source Q72 intact.";
  const pending = "Examine archive K92 next.";
  const folded: string[] = [], prompts: string[] = [];
  const original = languageModel.doStream.bind(languageModel);
  t.mock.method(languageModel, "doGenerate", async options => {
    folded.push(JSON.stringify(options.prompt));
    return summaryAnswer("Review started.");
  });
  t.mock.method(languageModel, "doStream", async options => {
    prompts.push(JSON.stringify(options.prompt));
    const steering = currentTurn()!.steering!;
    const submit = (text: string) => steering.submit({ target: steering.snapshot().target, id: randomUUID(), text });
    if (prompts.length === 1) submit(accepted);
    if (prompts.length === 2) return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.enqueue({ type: "tool-call", toolName: "readConversationHistory", toolCallId: "lookup", input: JSON.stringify({ query: "review" }) });
      controller.enqueue({ type: "finish", finishReason: { unified: "tool-calls", raw: undefined }, usage: summaryAnswer("").usage });
      controller.close();
    } }) };
    if (prompts.length === 3) {
      submit(pending);
      throw Object.assign(new Error("This model's maximum context length is 8192 tokens. Please reduce the length of the messages."), { statusCode: 400 });
    }
    return original(options);
  });
  await wireText(await post({ chatId: chat.id, messages: [...history, latest("Review the shipment.")] }));
  assert.match(prompts[2], /assistant turn 0 marker-0/);
  assert.doesNotMatch(prompts[3], /assistant turn 0 marker-0/);
  assert.equal(folded.length, 1);
  assert.match(folded[0], /Review the shipment/);
  assert.equal(folded[0].split(accepted).length, 2);
  assert.ok(!folded[0].includes(pending));
  assert.ok(prompts.at(-1)?.includes(pending));
  assert.equal(prompts.at(-1)?.split(accepted).length, 2);
});
