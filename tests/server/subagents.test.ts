import assert from "node:assert/strict";
import { after, beforeEach, test, type TestContext } from "node:test";
import type { LanguageModelV3GenerateResult, LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import type { UIMessage } from "ai";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import sharp from "sharp";
import { NextRequest } from "next/server";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";
import { CHAT_MODEL_REF, seedTestModelPreferences } from "../helpers/model-library";
import { languageModel, providerState, resetProviderState } from "../helpers/model-provider";
import { wireText } from "../helpers/wire-text";

const cleanup = createTestDatabase();
process.env.RIA_TEST_PROVIDER = "1";
const { db } = await import("@/db");
const { observeLanguageModel } = await import("@/lib/models/observe-language");
function accountCalls() {
  providerState.chatFactory = (ref, options) => observeLanguageModel(languageModel, ref, () => languageModel, options);
}
const chatRoute = await import("@/app/api/chat/route");
const { createChat } = await import("@/lib/chat/store");
const { compactOnRequest, compactionsSettled } = await import("@/lib/chat/compaction");
const { runTaskAgent } = await import("@/lib/agents/task");
const { runInternalAgent } = await import("@/lib/agents/internal");
const { getModelPreferences, saveModelPreferences } = await import("@/lib/models/preferences");
const { decodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");

const subagents = await import("@/lib/agents/subagents");
const continuation = await import("@/lib/agents/subagent-continuation");
const liveTurns = await import("@/lib/chat/live-turns");
const { decodePersistedUserMessage } = await import("@/lib/ai/ui-message");
const declineRoute = await import("@/app/api/conversations/[id]/messages/[messageId]/decline/route");

beforeEach(async (t: TestContext) => {
  for (const method of ["error", "info", "warn"] as const) t.mock.method(console, method, () => {});
  resetProviderState(); globalThis.__riaRateLimitStore?.clear();
  process.env.APP_RUNTIME = "test"; process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
  await db.chat.deleteMany({}); await db.memory.deleteMany({});
  await seedTestModelPreferences(db);
});
after(async () => { await compactionsSettled(); await db.$disconnect(); cleanup(); });

const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } };
type Step = { tool?: { name: string; input: unknown }; tools?: Array<{ name: string; input: unknown }>; text?: string; before?: (signal?: AbortSignal) => Promise<void> };
const isSubagent = (options: { prompt: unknown }) => JSON.stringify(options.prompt).includes("You are a sub-agent of RiA");

/** The parent turn streams; each sub-agent generates. Both follow their own script and record what they were offered. */
function script(t: TestContext, parent: Step[], subagent: (call: number, options: { prompt: unknown }) => Promise<Step> | Step, summarize?: (prompt: string) => string) {
  const seen = { summary: [] as string[], parent: [] as Array<{ tools: string[]; prompt: string }>, subagent: [] as Array<{ tools: string[]; prompt: string }> };
  t.mock.method(languageModel, "doStream", async (options: { tools?: Array<{ name: string }>; prompt: unknown; abortSignal?: AbortSignal }) => {
    const step = parent[seen.parent.length] ?? { text: "Done." };
    seen.parent.push({ tools: (options.tools ?? []).map(tool => tool.name), prompt: JSON.stringify(options.prompt) });
    await step.before?.(options.abortSignal);
    const calls = step.tools ?? (step.tool ? [step.tool] : []);
    return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      if (!calls.length || step.text !== undefined) {
        controller.enqueue({ type: "text-start", id: "a" });
        controller.enqueue({ type: "text-delta", id: "a", delta: step.text ?? "Done." });
        controller.enqueue({ type: "text-end", id: "a" });
      }
      calls.forEach((call, index) => controller.enqueue({ type: "tool-call", toolCallId: `parent-${seen.parent.length}-${index}`, toolName: call.name, input: JSON.stringify(call.input) }));
      controller.enqueue({ type: "finish", finishReason: { unified: calls.length ? "tool-calls" : "stop", raw: calls.length ? "tool_calls" : "stop" }, usage });
      controller.close();
    } }) };
  });
  const original = languageModel.doGenerate.bind(languageModel);
  t.mock.method(languageModel, "doGenerate", async (options: { prompt: unknown; tools?: Array<{ name: string }> }): Promise<LanguageModelV3GenerateResult> => {
    if (!isSubagent(options)) {
      const prompt = JSON.stringify(options.prompt);
      if (prompt.includes("Write a handoff")) {
        seen.summary.push(prompt);
        if (summarize) return { content: [{ type: "text", text: summarize(prompt) }], finishReason: { unified: "stop", raw: undefined }, usage, warnings: [] };
      }
      return original(options as never);
    }
    const call = seen.subagent.length;
    seen.subagent.push({ tools: (options.tools ?? []).map(tool => tool.name), prompt: JSON.stringify(options.prompt,
      (_key, value: unknown) => value instanceof Uint8Array ? Buffer.from(value).toString("base64") : value) });
    const step = await subagent(call, options);
    const calls = step.tools ?? (step.tool ? [step.tool] : []);
    return {
      content: calls.length ? calls.map((tool, index) => ({ type: "tool-call" as const, toolCallId: `sub-${call}-${index}`, toolName: tool.name, input: JSON.stringify(tool.input) })) : [{ type: "text" as const, text: step.text ?? "Report." }],
      // Input counted roughly as a provider would, so the sub-agent's context planning sees how full the window is.
      finishReason: { unified: calls.length ? "tool-calls" : "stop", raw: calls.length ? "tool_calls" : "stop" }, warnings: [],
      usage: { ...usage, inputTokens: { ...usage.inputTokens, total: Math.ceil(JSON.stringify(options.prompt).length / 3), noCache: Math.ceil(JSON.stringify(options.prompt).length / 3) } },
      providerMetadata: { openrouter: { usage: { cost: 0.002 } } },
    };
  });
  return seen;
}
async function ask(chatId: string, text: string) {
  const message: UIMessage = { id: `user-${Date.now()}`, role: "user", parts: [{ type: "text", text }] };
  const response = await chatRoute.POST(new NextRequest("http://localhost/api/chat", { method: "POST", headers: { cookie: localAccessCookie(), "content-type": "application/json" }, body: JSON.stringify({ chatId, messages: [message] }) }));
  assert.equal(response.status, 200, await response.clone().text());
  await wireText(response);
}
async function subagentOutputs(chatId: string) {
  const rows = await db.message.findMany({ where: { chatId, role: "assistant" } });
  return rows.flatMap(row => decodePersistedAssistantToolMessage(row.content)?.tools ?? []).filter(tool => tool.toolName === "runSubagent").map(tool => tool.output as { title: string; status: string; report: string; notRun: Array<{ tool: string }>; toolCalls: number });
}

async function reviewWorkspace(t: TestContext) {
  const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
  const root = await realpath(await mkdtemp(join(tmpdir(), "ria-review-")));
  const grant = await createGrant({ path: root });
  t.after(async () => {
    await revokeGrant(grant.id);
    if (dirname(root) !== await realpath(tmpdir()) || !basename(root).startsWith("ria-review-")) throw new Error("Unexpected test directory");
    await rm(root, { recursive: true, force: true });
  });
  const { id: chatId } = await db.chat.create({ data: { title: "Review", workspaceGrantId: grant.id, approvalRule: "full" } });
  return { chatId, root, grantId: grant.id };
}

test("same-step forks share only the fitted user history and eligible paired reads, before any sibling report", async t => {
  const { root, grantId, chatId } = await reviewWorkspace(t);
  for (const folder of ["north", "south"]) {
    await mkdir(join(root, folder));
    await writeFile(join(root, folder, "record.txt"), "evidence-" + folder + "\napi_key=private-sentinel");
  }
  const children = ["north", "south"].map(directory => ({ name: "runSubagent", input: {
    title: directory, task: "Inspect folder " + directory, directory, context: "fork",
  } }));
  const seen = script(t, [
    { tools: ["north", "south"].map(folder => ({ name: "readProjectFile", input: { grantId, path: folder + "/record.txt" } })) },
    { tools: [...children, { name: "runSubagent", input: { title: "Separate", task: "Independent", context: "fresh" } }] },
  ], call => ({ text: "sibling-report-" + call }));
  await ask(chatId, "Run basic checks only. Do not edit files.");
  assert.equal(seen.subagent.length, 3);
  assert.equal(seen.summary.length, 0);
  for (const folder of ["north", "south"]) {
    const prompt = seen.subagent.find(call => call.prompt.includes("Inspect folder " + folder))!.prompt;
    assert.match(prompt, /Run basic checks only. Do not edit files/);
    assert.ok(prompt.includes("evidence-" + folder));
    assert.ok(!prompt.includes("evidence-" + (folder === "north" ? "south" : "north")));
    assert.doesNotMatch(prompt, /sibling-report-|private-sentinel|parent-2-|tool-call|tool-result/);
  }
  assert.doesNotMatch(seen.subagent.find(call => call.prompt.includes("Independent"))!.prompt, /Run basic checks|evidence-|sibling-report-/);
  assert.equal((await subagents.listSubagents(chatId)).filter(row => row.contextInfo?.actual === "fork").length, 2);
});

test("a scoped file handoff preserves the location and continuation of a partial line", async t => {
  const { readProjectFile } = await import("@/lib/project-files/service");
  const { captureParentContext, eligibleContext } = await import("@/lib/agents/parent-context");
  const { prepareDelegation } = await import("@/lib/agents/task-runtime");
  const { root, grantId, chatId } = await reviewWorkspace(t);
  await mkdir(join(root, "docs"));
  await writeFile(join(root, "docs", "notes.txt"), "prefix" + "x".repeat(3000));
  const input = { grantId, path: "docs/notes.txt", startLine: 1, lineCount: 1, startColumn: 7 };
  const read = await readProjectFile(input);
  assert.ok(read.lines[0].truncated && read.lines[0].nextColumn);
  const call = { toolName: "readProjectFile", toolCallId: "partial" };
  const snapshot = captureParentContext({ chatId, runId: null, original: [], updates: [], textOnlySummary: false,
    fitted: { summary: "", requests: [], messages: [
      { role: "assistant", content: [{ ...call, type: "tool-call", input }] },
      { role: "tool", content: [{ ...call, type: "tool-result", output: { type: "json",
        value: { grantId, path: read.path, hash: read.hash, lines: read.lines.map(line => ({ ...line, extra: "private" })) } } }] },
    ] } });
  const delegation = await prepareDelegation({ chatId, directory: "docs" });
  const allowed = await eligibleContext(snapshot, delegation, { readProjectFile: {} });
  assert.deepEqual(allowed.records.map(line => JSON.parse(line)), [
    { tool: "readProjectFile", input: { path: "notes.txt" }, result: { hash: read.hash, lines: read.lines } },
  ]);
  assert.deepEqual((await eligibleContext(snapshot, delegation, {})).records, []);
});

test("the handoff model sees scoped evidence and applied steering before a child loads its own nested instructions", async t => {
  const { currentTurn } = await import("@/lib/agent/turn-context");
  const { root, grantId, chatId } = await reviewWorkspace(t);
  await mkdir(join(root, "docs", "nested"), { recursive: true });
  await writeFile(join(root, "private.txt"), "excluded-file");
  await writeFile(join(root, "docs", "public.txt"), "eligible-file");
  await writeFile(join(root, "docs", "nested", "AGENTS.md"), "nested-rules-318");
  await writeFile(join(root, "docs", "nested", "guide.txt"), "nested-evidence");
  const change = "Correction-561: no changes allowed.";
  const seen = script(t, [
    { before: async () => {
      const steering = currentTurn()!.steering!;
      assert.ok(steering.submit({ id: randomUUID(), target: steering.snapshot().target, text: change }));
    }, tool: { name: "searchKnowledge", input: { query: "superseded" } } },
    { tools: ["private.txt", "docs/public.txt"].map(path => ({ name: "readProjectFile", input: { grantId, path } })) },
    { tool: { name: "runSubagent", input: { title: "Review", task: "Inspect nested/guide.txt", directory: "docs", context: "summary" } } },
  ], call => call ? { text: "Reviewed." } : { tool: { name: "readProjectFile", input: { grantId, path: "nested/guide.txt" } } },
  () => "Handoff-740");
  await ask(chatId, "Parent-request-376\nAuthorization: Bearer private-sentinel");
  assert.equal(seen.summary.length, 1);
  assert.match(seen.summary[0], /Parent-request-376[\s\S]*eligible-file[\s\S]*Correction-561/);
  assert.doesNotMatch(seen.summary[0], /private-sentinel|excluded-file|nested-rules-318/);
  assert.equal(seen.subagent.length, 2);
  for (const { prompt } of seen.subagent) {
    assert.match(prompt, /Handoff-740[\s\S]*Correction-561/);
    assert.doesNotMatch(prompt, /private-sentinel|excluded-file/);
  }
  assert.match(seen.subagent[1].prompt, /nested-rules-318/);
  assert.equal((await db.chat.findUniqueOrThrow({ where: { id: chatId } })).summary, null);
});

test("a child reuses a fitted text handoff with user excerpts and receives later corrections without another summary call", async t => {
  const { id: chatId } = await createChat({ title: "Prior decisions" });
  const { createCompactionAllowance } = await import("@/lib/chat/task-summary");
  const { captureParentContext } = await import("@/lib/agents/parent-context");
  const { createStepContext } = await import("@/lib/chat/step-context");
  const { contextBudget } = await import("@/lib/models/context-budget");
  const user = "Only report findings.";
  const context = createStepContext({ system: "", budget: contextBudget(), handoff: { state: "prior-decision-581", calls: [] },
    userHistory: () => [{ messageId: "q", text: 'Preserve the appendix. {"password":"sensitive-value"}' }],
    summarize: async () => assert.fail("unexpected fold") });
  await context.prepare([{ role: "user", content: user }]);
  const parentContext = captureParentContext({ chatId, runId: null, original: [{ id: "m", role: "user", parts: [{ type: "text", text: user }] }],
    fitted: context.delegationInput()!, updates: ["Use revision seven."], textOnlySummary: true });
  const seen = script(t, [], () => ({ text: "Complete." }));
  const result = await runTaskAgent({ chatId, task: "Check", userText: [], parentToolCallId: "delegate", modelRef: CHAT_MODEL_REF,
    tools: [], context: "summary", parentContext, compactionAllowance: createCompactionAllowance(0) });
  assert.equal(result.status, "done", result.error);
  assert.match(seen.subagent[0].prompt, /prior-decision-581[\s\S]*Preserve the appendix[\s\S]*Only report findings[\s\S]*Use revision seven/);
  assert.doesNotMatch(seen.subagent[0].prompt, /sensitive-value/);
  assert.equal(seen.summary.length, 0);
});

test("a missing source or exhausted summary allowance cannot silently remove required context", async t => {
  const { id: chatId } = await createChat({ title: "Must stay read-only" });
  const { createCompactionAllowance } = await import("@/lib/chat/task-summary");
  const { runSubagentInput } = await import("@/tools/definitions/run-subagent");
  for (const context of ["fresh", "summary", "fork"]) {
    assert.equal(runSubagentInput.safeParse({ title: "New", task: "Review", previousId: "prior", context }).success, false);
  }
  const seen = script(t, [], () => ({ text: "Should not execute." }));
  const params = { chatId, parentToolCallId: "delegate", title: "Audit", background: false, task: "Check", userText: [],
    context: "summary" as const, tools: [], modelRef: CHAT_MODEL_REF, compactionAllowance: createCompactionAllowance(0) };
  const parentContext = { chatId, runId: null, summary: "", excerpts: "", omittedSummary: false, records: [], updates: ["No edits"] };
  for (const [reason, snapshot] of [
    ["unavailable", { ...parentContext, chatId: "other" }], ["unavailable", { ...parentContext, runId: "other" }],
    ["constraints", { ...parentContext, omittedSummary: true }], ["allowance", parentContext],
  ] as const) {
    const result = await (await subagents.startSubagent({ ...params, parentContext: snapshot })).outcome;
    assert.equal(result.status, "failed");
    assert.deepEqual(result.contextInfo, { requested: "summary", reason });
  }
  assert.equal(seen.subagent.length + seen.summary.length, 0);
  const safe = await (await subagents.startSubagent({ ...params, parentContext, task: "Check. No edits" })).outcome;
  assert.equal(safe.status, "done", safe.error);
  assert.equal(safe.contextInfo?.actual, "fresh");
  assert.equal(seen.subagent.length, 1);
});

test("fork refits for a smaller fallback and preserves the live correction when the summary omits it", async t => {
  const { clearChatDegradations } = await import("@/lib/models/observe-language");
  const { createCompactionAllowance } = await import("@/lib/chat/task-summary");
  t.after(clearChatDegradations);
  await db.modelContextCalibration.deleteMany({});
  const { id: chatId } = await createChat({ title: "Window change" });
  const fallback = { providerId: "openrouter" as const, modelId: "google/gemini-3-flash-preview" };
  const prefs = await getModelPreferences();
  prefs.chat.fallback = fallback;
  prefs.contextLimits["openrouter:" + fallback.modelId] = { contextLength: 16_000, maxOutputTokens: 2048 };
  await saveModelPreferences(prefs);
  accountCalls();
  const seen = script(t, [], call => {
    if (!call) throw Object.assign(new Error("Unavailable"), { statusCode: 404 });
    return { text: "Checked." };
  }, () => "Condensed review 673");
  const allowance = createCompactionAllowance(6);
  const parentContext = { chatId, runId: null, summary: "", excerpts: "", omittedSummary: false, updates: ["latest-adjustment-996"],
    records: [{ kind: "assistant" as const, text: "past-evidence-777 " + "1".repeat(15_000) }, { kind: "user" as const, text: "Audit only." }] };
  const started = await subagents.startSubagent({ title: "Check", background: false, chatId, task: "Review",
    modelRef: CHAT_MODEL_REF, parentToolCallId: "fork", userText: [], tools: [], context: "fork", parentContext, compactionAllowance: allowance });
  const result = await started.outcome;
  assert.equal(result.status, "done", result.error);
  assert.equal(seen.subagent.length, 2);
  assert.match(seen.subagent[0].prompt, /past-evidence-777/);
  assert.doesNotMatch(seen.subagent[1].prompt, /past-evidence-777/);
  assert.match(seen.subagent[1].prompt, /Condensed review 673[\s\S]*Audit only[\s\S]*latest-adjustment-996/);
  assert.ok(seen.summary.length && seen.summary[0].includes("past-evidence-777"));
  assert.equal(allowance.remaining, 6 - seen.summary.length);
  assert.deepEqual((await subagents.readSubagent(chatId, started.id))?.contextInfo, { requested: "fork", actual: "summary", reason: "window" });
});

test("a handoff keeps the full replayed user turn even when the summary omits earlier steering", async t => {
  const { captureParentContext } = await import("@/lib/agents/parent-context");
  const { id: chatId } = await createChat({ title: "Resumed work" });
  const parts = ["Analyze without changing files.", "\n[User update during this task]\nOnly compare published entries.",
    "\n[User update during this task]\nWrite in Italian."].map(text => ({ type: "text" as const, text }));
  const parentContext = captureParentContext({ chatId, runId: null, textOnlySummary: false, updates: ["Keep the table short."],
    original: [{ id: "goal", role: "user", parts }],
    fitted: { summary: "", requests: [], messages: [{ role: "user", content: [
      { type: "text", text: "Injected file data" }, ...parts,
    ] }] } });
  const seen = script(t, [], () => ({ text: "Reviewed." }), () => "Prior progress.");
  const result = await runTaskAgent({ chatId, task: "Review", modelRef: CHAT_MODEL_REF, parentToolCallId: "audit",
    context: "summary", parentContext, userText: [], tools: [] });
  assert.equal(result.status, "done", result.error);
  assert.equal(seen.summary.length, 1);
  for (const prompt of [seen.summary[0], seen.subagent[0].prompt]) {
    assert.match(prompt, /without changing files[\s\S]*published entries[\s\S]*Italian[\s\S]*table short/);
    assert.doesNotMatch(prompt, /Injected file data/);
  }
});

test("a fitted mixed summary passes only visible user excerpts, never reasoning, attachments, credentials or incomplete calls", async t => {
  const { captureParentContext } = await import("@/lib/agents/parent-context");
  const { id: chatId } = await createChat({ title: "Reference provenance" });
  const own = "Run basic checks only. Do not edit files.";
  const updates = ["Read only 121"];
  const parentContext = captureParentContext({ chatId, runId: null, textOnlySummary: false, updates,
    original: [
      { id: "f", role: "user", parts: [{ type: "text", text: own }, { type: "file", mediaType: "text/plain", url: "/private-file" }] },
      { id: "a", role: "assistant", parts: [{ type: "text", text: "private-echo" }] },
    ],
    fitted: { summary: "private-summary", requests: [{ text: "known-constraint-611" }], messages: [
      { role: "user", content: [{ type: "text", text: "private-rendered-file" }, { type: "text", text: own }] },
      { role: "assistant", content: [{ type: "text", text: "private-echo" }, { type: "reasoning", text: "private-reasoning" },
        { type: "tool-call", toolCallId: "unfinished", toolName: "readProjectFile", input: { path: "private-path" } },
        { type: "tool-approval-request", approvalId: "private-approval", toolCallId: "unfinished" }] },
    ] } });
  updates.push("private-future");
  const seen = script(t, [], () => ({ text: "Reviewed." }), () => "Task-324");
  for (const context of ["summary", "fork"] as const) {
    const result = await runTaskAgent({ chatId, task: "Review", modelRef: CHAT_MODEL_REF, parentToolCallId: context,
      context, parentContext, userText: [], tools: [] });
    assert.equal(result.status, "done", result.error);
  }
  assert.equal(seen.summary.length, 1);
  for (const prompt of [seen.summary[0], seen.subagent[0].prompt, seen.subagent[1].prompt]) {
    assert.match(prompt, /known-constraint-611[\s\S]*Run basic checks only. Do not edit files.[\s\S]*Read only 121/);
    assert.doesNotMatch(prompt, /private-|unfinished/);
  }
  assert.match(seen.subagent[0].prompt, /Task-324/);
});

test("document handoffs filter bindings by collection and revoke access before another child request", async t => {
  const config = { name: "Plan", tools: ["readDocument", "runSubagent"], instructions: "Read", collections: ["allowed"], templateId: "desk", templateRevision: 1 };
  const { id: chatId } = await db.chat.create({ data: { title: "Documents", assistantConfig: config } });
  const entries = await Promise.all(["allowed", "excluded"].map(collection => db.knowledgeDocument.create({
    data: { filename: randomUUID() + ".txt", collection, format: "txt", byteSize: 20, contentHash: collection + "-hash",
      pages: [{ pageNumber: 1, text: "review" }], characterCount: 6, indexVersion: 1 },
  })));
  t.after(async () => { await db.knowledgeDocument.deleteMany({ where: { id: { in: entries.map(row => row.id) } } }); });
  const parentContext = { chatId, runId: null, summary: "", excerpts: "", omittedSummary: false, updates: ["Check evidence"],
    records: entries.map(row => ({ kind: "readDocument" as const, documentId: row.id, offset: 0, text: row.collection + "-evidence", contentHash: row.contentHash })) };
  const seen = script(t, [], async () => {
    await db.knowledgeDocument.update({ where: { id: entries[0].id }, data: { collection: "other" } });
    return { tool: { name: "readDocument", input: { documentId: entries[0].id } } };
  });
  const result = await runTaskAgent({ chatId, task: "Review", modelRef: CHAT_MODEL_REF, parentToolCallId: "docs", tools: ["readDocument"],
    context: "fork", parentContext, userText: [], documentCollections: ["allowed"] });
  assert.equal(seen.subagent.length, 1);
  assert.match(seen.subagent[0].prompt, /allowed-evidence/);
  assert.doesNotMatch(seen.subagent[0].prompt, /excluded-evidence/);
  assert.equal(result.status, "failed");
});

for (const [name, mutation] of [
  ["readDocument", "move"],
  ["searchKnowledge", "edit"],
  ["convertDocument", "delete"],
  ["readDocument", "unrelated edit"],
] as const) test(`a child checks its ${name} source before submission and delivery (${mutation})`, async t => {
  const { indexDocument } = await import("@/lib/documents/store");
  const { parentCapabilities } = await import("@/lib/agent/delegation");
  const config = { name: "Review", tools: [name, "runSubagent"], instructions: "Review", collections: ["alpha"], templateId: "desk", templateRevision: 1 };
  const { id: chatId } = await db.chat.create({ data: { title: "Review", assistantConfig: config } });
  const put = async (filename: string, text: string, collection = "alpha") => (await indexDocument({
    filename, collection, format: "txt", byteSize: text.length, pages: [{ pageNumber: null, text }],
  })).document;
  const text = "Callisto review evidence";
  const source = await put("notes.txt", text);
  const other = await put("other.txt", "Unrelated document");
  t.after(async () => { await db.knowledgeDocument.deleteMany({ where: { id: { in: [source.id, other.id] } } }); });
  const input = name === "searchKnowledge" ? { query: "Callisto" }
    : name === "convertDocument" ? { documentId: source.id, format: "md" } : { documentId: source.id };
  const duringReport = mutation === "delete";
  const unrelated = mutation === "unrelated edit";
  const seen = script(t, [], async call => {
    if (!call) return { tool: { name, input } };
    if (duringReport) await db.knowledgeDocument.delete({ where: { id: source.id } });
    return { text: "Checked." };
  });
  // Change the source after planning the next step, as if its model slot were busy.
  let changed = false;
  providerState.chatFactory = (ref, options) => observeLanguageModel(languageModel, ref, () => languageModel, {
    ...options, beforeSubmit: async () => {
      if (seen.subagent.length && !changed && !duringReport) {
        if (unrelated) await put(other.filename, "Revised text");
        else if (mutation === "move") await put(source.filename, text, "beta");
        else await put(source.filename, "New evidence");
        changed = true;
      }
      await options?.beforeSubmit?.();
    },
  });
  const result = await runTaskAgent({ chatId, task: "Review", modelRef: CHAT_MODEL_REF, parentToolCallId: "review",
    access: name === "convertDocument" ? "inherit" : "read-only", tools: [name], userText: [],
    parentCapabilities: parentCapabilities(null, config.tools.map(id => ({ id }))), toolIds: config.tools, documentCollections: config.collections });
  assert.equal(changed, !duringReport);
  assert.equal(result.toolCalls, 1);
  assert.equal(seen.subagent.length, unrelated || duringReport ? 2 : 1);
  if (seen.subagent.length === 2) assert.ok(seen.subagent[1].prompt.includes(source.contentHash));
  assert.equal(result.status, unrelated ? "done" : "failed");
  assert.equal(result.report, unrelated ? "Checked." : "");
});

for (const outcome of ["deleted document", "revoked tool", "provider failure", "ordinary approval"] as const)
test(`a held action keeps its arguments only while the child retains access (${outcome})`, async t => {
  const { indexDocument } = await import("@/lib/documents/store");
  const { parentCapabilities } = await import("@/lib/agent/delegation");
  const { reportPage } = await import("@/lib/agents/report-context");
  const config = { name: "Review", tools: ["readDocument", "saveKnowledgeEntry", "runSubagent"],
    instructions: "Review", collections: ["alpha"], templateId: "desk", templateRevision: 1 };
  const { id: chatId } = await db.chat.create({ data: { title: "Review", approvalRule: "ask", assistantConfig: config } });
  const text = "private document excerpt 39142";
  const { document } = await indexDocument({ filename: "source.txt", collection: "alpha", format: "txt",
    byteSize: text.length, pages: [{ pageNumber: null, text }] });
  t.after(async () => { await db.knowledgeDocument.deleteMany({ where: { id: document.id } }); });
  const seen = script(t, [], async call => {
    if (!call) return { tool: { name: "readDocument", input: { documentId: document.id } } };
    if (call === 1) return { tool: { name: "saveKnowledgeEntry", input: { key: "Observation", value: text } } };
    if (outcome === "deleted document") await db.knowledgeDocument.delete({ where: { id: document.id } });
    if (outcome === "revoked tool") {
      await db.chat.update({ where: { id: chatId }, data: { assistantConfig: { ...config, tools: ["runSubagent"] } } });
      throw new Error(`Model interrupted while handling ${text}`);
    }
    if (outcome === "provider failure") throw new Error("Model interrupted");
    return { text: `Proposed saving ${text}` };
  });
  const started = await subagents.startSubagent({ chatId, title: "Inspect", task: "Take notes", background: true,
    modelRef: CHAT_MODEL_REF, parentToolCallId: "review", userText: [], access: "inherit",
    parentCapabilities: parentCapabilities(null, config.tools.map(id => ({ id }))), toolIds: config.tools, documentCollections: config.collections });
  const result = await started.outcome;
  assert.equal(seen.subagent.length, 3);
  assert.ok(seen.subagent[1].prompt.includes(text));
  assert.equal(await db.memory.count(), 0);
  assert.equal(result.notRun.length, 1);
  assert.match(result.notRun[0].tool, /知识条目|knowledge entry/i);
  assert.match(result.notRun[0].reason, /not run/i);
  const saved = await subagents.readSubagent(chatId, started.id);
  assert.ok(saved);
  const pending = await subagents.pendingSubagentReports(chatId);
  assert.deepEqual(pending.ids, [started.id]);
  const allowed = outcome === "ordinary approval" || outcome === "provider failure";
  assert.equal(result.status, outcome === "ordinary approval" ? "done" : "failed");
  for (const record of [result, saved]) {
    assert.equal("input" in record.notRun[0], allowed);
    assert.equal(JSON.stringify(record.notRun).includes(text), allowed);
  }
  for (const record of [result, saved, reportPage(saved), pending.text]) {
    assert.equal(JSON.stringify(record).includes(text), allowed);
  }
});

test("spending the remaining budget during delegation prevents handing off a background child", async t => {
  const { startRun } = await import("@/lib/agent/runs");
  const { liveSubagents } = await import("@/lib/agents/live-subagents");
  const { executeRegisteredTool, getToolDescriptor } = await import("@/tools/catalog");
  const { id: chatId } = await db.chat.create({ data: { title: "Review" } });
  const { id: runId } = await startRun({ chatId, goal: "Review", budget: { maxCostUsd: 1 } });
  const read = db.chat.findUnique;
  t.after(() => { db.chat.findUnique = read; });
  db.chat.findUnique = (async args => {
    db.chat.findUnique = read;
    const row = await read.call(db.chat, args);
    await db.agentRun.update({ where: { id: runId }, data: { spentCostUsd: 1 } });
    return row;
  }) as typeof read;
  const result = await executeRegisteredTool(getToolDescriptor("runSubagent")!,
    { title: "Review", task: "Review the design", background: true },
    { chatId, runId, toolCallId: "delegate", trigger: "auto", modelRef: CHAT_MODEL_REF });
  assert.equal((result.output as { skipped?: string }).skipped, "budget");
  assert.equal(await db.subagentRun.count({ where: { runId } }), 0);
  assert.equal([...liveSubagents.values()].some(child => child.runId === runId), false);
  assert.equal((await db.agentStep.findFirstOrThrow({ where: { runId } })).state, "skipped");
});

test("a delegation that observed revoked access stays invalid for in-flight and later checks after restoration", async t => {
  const { prepareDelegation } = await import("@/lib/agents/task-runtime");
  const { parentCapabilities } = await import("@/lib/agent/delegation");
  const config = { name: "Review", tools: ["readDocument", "runSubagent"], instructions: "Review",
    collections: [], templateId: "desk", templateRevision: 1 };
  const { id: chatId } = await db.chat.create({ data: { title: "Review", assistantConfig: config } });
  const request = { chatId, parentCapabilities: parentCapabilities(null, config.tools.map(id => ({ id }))) };
  const child = await prepareDelegation(request);
  await child.verifyWorkspace();
  // Pause one lookup while a sibling notices revocation. Restore the
  // template before the original lookup can return its older permission.
  const read = db.chat.findUnique;
  t.after(() => { db.chat.findUnique = read; });
  db.chat.findUnique = (async args => {
    db.chat.findUnique = read;
    const row = await read.call(db.chat, args);
    await db.chat.update({ where: { id: chatId }, data: { assistantConfig: { ...config, tools: ["runSubagent"] } } });
    await assert.rejects(child.verifyWorkspace(), { code: "FORBIDDEN" });
    await db.chat.update({ where: { id: chatId }, data: { assistantConfig: config } });
    return row;
  }) as typeof read;
  await assert.rejects(child.verifyWorkspace(), { code: "FORBIDDEN" });
  await assert.rejects(child.verifyWorkspace(), { code: "FORBIDDEN" });
  await (await prepareDelegation(request)).verifyWorkspace();
});

test("a new handoff projection only includes documents still offered and visible at the captured version", async t => {
  const { eligibleContext } = await import("@/lib/agents/parent-context");
  const { prepareDelegation } = await import("@/lib/agents/task-runtime");
  const { indexDocument } = await import("@/lib/documents/store");
  const { document } = await indexDocument({
    filename: "projection.txt", format: "txt", byteSize: 6, pages: [{ pageNumber: null, text: "Review" }],
  });
  t.after(async () => { await db.knowledgeDocument.delete({ where: { id: document.id } }); });
  const delegation = await prepareDelegation({ tools: ["readDocument"] });
  const snapshot = { chatId: "parent", runId: null, summary: "", excerpts: "", omittedSummary: false, updates: [],
    records: [{ kind: "readDocument" as const, documentId: document.id, contentHash: document.contentHash, offset: 0, text: "Review" }] };
  const tools = { readDocument: {} };
  const project = async (offered: object) => (await eligibleContext(snapshot, delegation, offered)).records;
  assert.equal((await project(tools)).length, 1);
  assert.deepEqual(await project({}), []);
  assert.equal((await project(tools)).length, 1);
  await db.knowledgeDocument.update({ where: { id: document.id }, data: { contentHash: "new-version" } });
  assert.deepEqual(await project(tools), []);
  await assert.rejects(delegation.verifyWorkspace(), { code: "CONFLICT" });
});

test("a parallel read of the current document version cannot clear conflicting evidence", async t => {
  const { prepareDelegation } = await import("@/lib/agents/task-runtime");
  const { indexDocument } = await import("@/lib/documents/store");
  const { document } = await indexDocument({
    filename: "report.txt", format: "txt", byteSize: 6, pages: [{ pageNumber: null, text: "Report" }],
  });
  t.after(async () => { await db.knowledgeDocument.delete({ where: { id: document.id } }); });
  const task = await prepareDelegation({ tools: ["readDocument"] });
  task.recordDocument(document.id, document.contentHash);
  task.recordDocument(document.id, document.contentHash);
  await task.verifyWorkspace();
  task.recordDocument(document.id, "older-version");
  task.recordDocument(document.id, document.contentHash);
  await assert.rejects(task.verifyWorkspace(), { code: "CONFLICT" });
});

test("a fork cannot use a replaced template's tool authority to deliver a report", async t => {
  const { chatId, grantId } = await reviewWorkspace(t);
  const { parentCapabilities } = await import("@/lib/agent/delegation");
  const config = { name: "Plan", tools: ["readProjectFile", "runSubagent"], instructions: "Read", collections: [], templateId: "desk", templateRevision: 1 };
  await db.chat.update({ where: { id: chatId }, data: { assistantConfig: config } });
  const parentContext = { chatId, runId: null, summary: "", excerpts: "", omittedSummary: false, records: [], updates: ["Proceed with caution"] };
  const seen = script(t, [], async () => {
    await db.chat.update({ where: { id: chatId }, data: { assistantConfig: { ...config, tools: ["runSubagent"] } } });
    return { text: "Obsolete report" };
  });
  const result = await runTaskAgent({ chatId, task: "Review", modelRef: CHAT_MODEL_REF, parentToolCallId: "scope",
    parentCapabilities: parentCapabilities(grantId, config.tools.map(id => ({ id }))), toolIds: config.tools,
    context: "fork", parentContext, userText: [] });
  assert.equal(seen.subagent.length, 1);
  assert.equal(result.status, "failed");
  assert.equal(result.report, "");
});

test("a delayed background fork keeps its launch context across a later parent step and delivers just one report", async t => {
  const { id: chatId } = await createChat({ title: "Background context" });
  const waiting = gate(), release = gate(), finished = gate();
  t.after(subagents.onSubagentFinished(id => { if (id === chatId) finished.open(); }));
  const seen = script(t, [
    { tool: { name: "runSubagent", input: { title: "Check", task: "Find facts", context: "fork", background: true } } },
    { before: async () => {
      await waiting.wait();
      await db.subagentRun.create({ data: { id: "sa_other", chatId, title: "Other", task: "Independent", toolCallId: "other",
        background: true, status: "done", report: "Later-sibling-581", finishedAt: new Date() } });
    }, tool: { name: "searchKnowledge", input: { query: "parent-step-only" } } },
    { before: async () => { release.open(); await finished.wait(); }, tool: { name: "checkSubagents", input: {} } },
    { text: "Reviewed." },
  ], async call => {
    if (call) return { text: "Finished-review-482" };
    waiting.open();
    await release.wait();
    return { tool: { name: "searchKnowledge", input: { query: "child-step-only" } } };
  });
  await ask(chatId, "Check launch facts 317.");
  assert.equal(seen.subagent.length, 2);
  assert.match(seen.parent[2].prompt, /Later-sibling-581/);
  assert.match(seen.parent[3].prompt, /Finished-review-482/);
  for (const { prompt } of seen.subagent) {
    assert.match(prompt, /Check launch facts 317/);
    assert.doesNotMatch(prompt, /Later-sibling-581|parent-step-only/);
  }
  assert.equal(await subagents.hasReportToContinue(chatId), false);
});

test("a rejected fallback handoff remains blocked even if another provider has a larger window", async () => {
  const { createCompactionAllowance, summarizeWithInternalAgent } = await import("@/lib/chat/task-summary");
  const { contextBudget } = await import("@/lib/models/context-budget");
  const { prepareDelegation } = await import("@/lib/agents/task-runtime");
  const { taskHandoff } = await import("@/lib/agents/task-handoff");
  const { id: chatId } = await createChat({ title: "Limited context" });
  const parentContext = { chatId, runId: null, summary: "", excerpts: "", omittedSummary: false, updates: ["No changes"],
    records: [{ kind: "assistant" as const, text: "3".repeat(12_000) }] };
  const request = { chatId, task: "Check file", modelRef: CHAT_MODEL_REF, parentToolCallId: "child", context: "fork" as const,
    userText: [], parentContext, compactionAllowance: createCompactionAllowance(0) };
  const delegation = await prepareDelegation(request);
  const fit = await taskHandoff(request, delegation, {}, {
    check: delegation.verifyWorkspace,
    summarize: async (records, previous, focus) => (await summarizeWithInternalAgent({
      main: CHAT_MODEL_REF, records, previous, focus, beforeSubmit: delegation.verifyWorkspace, allowance: request.compactionAllowance,
    })).state,
  });
  for (const contextLength of [10_000, 64_000]) {
    await assert.rejects(fit!({ budget: contextBudget({ contextLength }), calibration: 1,
      messages: [{ role: "user", content: "Check file" }], notes: [], system: "" }), { code: "VALIDATION_ERROR" });
  }
});

test("a fresh child can fold its own past tool calls after a provider refusal without repeating them", async t => {
  const { createCompactionAllowance } = await import("@/lib/chat/task-summary");
  const { id: chatId } = await createChat({ title: "Child window" });
  const allowance = createCompactionAllowance(1);
  const seen = script(t, [], call => {
    if (call < 2) return { tool: { name: "searchKnowledge", input: { query: call ? "latest-source" : "old-source" } } };
    if (call === 2) throw Object.assign(new Error("Prompt is too long"), { statusCode: 400 });
    return { text: "Checked both." };
  }, () => "First search completed.");
  const result = await runTaskAgent({ chatId, parentToolCallId: "search", task: "Check both sources.",
    modelRef: CHAT_MODEL_REF, userText: [], tools: ["searchKnowledge"], compactionAllowance: allowance });
  assert.equal(result.status, "done", result.error);
  assert.equal(result.toolCalls, 2);
  assert.equal(seen.subagent.length, 4);
  assert.equal(seen.summary.length, 1);
  assert.equal(allowance.remaining, 0);
  assert.match(seen.subagent[2].prompt, /old-source/);
  assert.doesNotMatch(seen.subagent[3].prompt, /old-source/);
  assert.match(seen.subagent[3].prompt, /First search completed/);
  assert.match(seen.subagent[3].prompt, /latest-source/);
  assert.deepEqual(seen.subagent[3].tools, seen.subagent[2].tools);
});

test("a scheduled child rechecks spending limits when folding its own history outside a parent turn", async t => {
  accountCalls();
  const { id: chatId } = await createChat({ title: "Scheduled history" });
  const seen = script(t, [], async call => {
    if (call < 2) return { tool: { name: "searchKnowledge", input: { query: call ? "later" : "first" } } };
    if (call === 2) {
      const prefs = await getModelPreferences();
      await saveModelPreferences({ ...prefs, callLimits: { ...prefs.callLimits, backgroundMaxEstimatedUsd: 0.01 } });
      throw Object.assign(new Error("Prompt is too long"), { statusCode: 400 });
    }
    return { text: "Checked." };
  }, () => "First search completed.");
  const result = await runTaskAgent({ chatId, parentToolCallId: "scheduled", task: "Check both sources.", scheduled: true,
    modelRef: CHAT_MODEL_REF, userText: [], tools: ["searchKnowledge"] });
  assert.equal(seen.subagent.length, 3);
  assert.equal(seen.summary.length, 0);
  assert.equal(result.status, "failed");
});

test("a provider refusal with only the latest tool pair shortens the handoff without losing the pair", async t => {
  const { id: chatId } = await createChat({ title: "Receiving window" });
  const parentContext = { chatId, runId: null, summary: "", excerpts: "", omittedSummary: false, updates: ["Do not edit."],
    records: [{ kind: "assistant" as const, text: "Early findings ".repeat(300) }] };
  const seen = script(t, [], call => {
    if (!call) return { tool: { name: "searchKnowledge", input: { query: "current-source" } } };
    if (call === 1) throw Object.assign(new Error("Prompt is too long"), { statusCode: 400 });
    return { text: "Checked." };
  }, () => "Short findings.");
  const result = await runTaskAgent({ chatId, parentToolCallId: "review", task: "Check",
    modelRef: CHAT_MODEL_REF, userText: [], tools: ["searchKnowledge"], context: "fork", parentContext });
  assert.equal(result.status, "done", result.error);
  assert.equal(result.toolCalls, 1);
  assert.equal(seen.subagent.length, 3);
  assert.equal(seen.summary.length, 1);
  assert.match(seen.subagent[2].prompt, /Short findings[\s\S]*Do not edit[\s\S]*current-source/);
  assert.doesNotMatch(seen.subagent[2].prompt, /Early findings/);
});

for (const enoughRoom of [false, true]) test(`a shorter handoff ${enoughRoom ? "can" : "cannot"} offset a larger child summary after refusal`, async t => {
  const { id: chatId } = await createChat({ title: "Combined input" });
  const parentContext = { chatId, runId: null, summary: "", excerpts: "", omittedSummary: false, updates: ["Do not edit."],
    records: [{ kind: "assistant" as const, text: "Prior findings " + "1".repeat(enoughRoom ? 1500 : 100) }] };
  const seen = script(t, [], call => {
    if (call < 2) return { tool: { name: "searchKnowledge", input: { query: call ? "latest-source" : "old-source" } } };
    if (call === 2) throw Object.assign(new Error("Prompt is too long"), { statusCode: 400 });
    return { text: "Checked both." };
  }, prompt => prompt.includes("old-source") ? "First search " + "2".repeat(700) : "Short handoff.");
  const result = await runTaskAgent({ chatId, parentToolCallId: "review", task: "Check both sources.",
    modelRef: CHAT_MODEL_REF, userText: [], tools: ["searchKnowledge"], context: "fork", parentContext });
  assert.equal(result.toolCalls, 2);
  assert.equal(seen.summary.length, 2);
  assert.match(seen.summary[0], /old-source/);
  assert.match(seen.summary[1], /Prior findings/);
  if (!enoughRoom) {
    assert.equal(result.status, "failed");
    assert.equal(result.error, "Prompt is too long");
    assert.equal(seen.subagent.length, 3);
    return;
  }
  assert.equal(result.status, "done", result.error);
  assert.equal(seen.subagent.length, 4);
  assert.match(seen.subagent[3].prompt, /First search[\s\S]*Short handoff[\s\S]*Do not edit[\s\S]*latest-source/);
  assert.doesNotMatch(seen.subagent[3].prompt, /old-source|Prior findings/);
  assert.deepEqual(seen.subagent[3].tools, seen.subagent[2].tools);
});

test("an irreducible brief does not cause an identical provider submission", async t => {
  const seen = script(t, [], () => { throw Object.assign(new Error("Prompt is too long"), { statusCode: 400 }); });
  const result = await runTaskAgent({ parentToolCallId: "brief", task: "Check", modelRef: CHAT_MODEL_REF, userText: [], tools: [] });
  assert.equal(result.status, "failed");
  assert.equal(seen.subagent.length, 1);
  assert.equal(seen.summary.length, 0);
});

test("a window refusal without an HTTP status never resubmits the same brief as a transport retry", async t => {
  accountCalls();
  const attempts = await db.modelRequest.count({ where: { source: "agent" } });
  const seen = script(t, [], call => {
    if (!call) throw Object.assign(new Error("Request refused"), {
      data: { error: { code: "context_length_exceeded" } }, responseHeaders: { "retry-after": "0" },
    });
    return { text: "Duplicate brief." };
  });
  const result = await runTaskAgent({ parentToolCallId: "brief", task: "Check", modelRef: CHAT_MODEL_REF, userText: [], tools: [] });
  assert.equal(seen.subagent.length, 1);
  assert.equal(result.status, "failed");
  assert.equal(await db.modelRequest.count({ where: { source: "agent" } }), attempts + 1);
  assert.equal(await db.modelRequest.count({ where: { source: "agent", status: "pending" } }), 0);
});

test("a provider overflow shortens a fork once before any child tool is dispatched", async t => {
  const { createCompactionAllowance } = await import("@/lib/chat/task-summary");
  const { id: chatId } = await createChat({ title: "Provider window" });
  const parentContext = { chatId, runId: null, summary: "", excerpts: "", omittedSummary: false, updates: ["Keep the original."],
    records: [{ kind: "assistant" as const, text: "Prior observation ".repeat(300) }] };
  const allowance = createCompactionAllowance(1);
  const seen = script(t, [], call => {
    if (!call) throw Object.assign(new Error("Prompt is too long"), { statusCode: 400 });
    return { text: "Complete." };
  }, () => "Short version.");
  const result = await (await subagents.startSubagent({ chatId, parentToolCallId: "overflow", title: "Review", task: "Check",
    modelRef: CHAT_MODEL_REF, background: false, userText: [], tools: [], context: "fork", parentContext, compactionAllowance: allowance })).outcome;
  assert.equal(result.status, "done", result.error);
  assert.deepEqual(result.contextInfo, { requested: "fork", actual: "summary", reason: "window" });
  assert.equal(seen.subagent.length, 2);
  assert.match(seen.subagent[0].prompt, /Prior observation/);
  assert.match(seen.subagent[1].prompt, /Short version[\s\S]*Keep the original/);
  assert.equal(seen.summary.length, 1);
  assert.equal(allowance.remaining, 0);
  assert.equal(result.toolCalls, 0);
});

for (const switching of [false, true]) test(`a fork leaves room for the latest child tool pair ${switching ? "after a model switch" : "on the next step"}`, async t => {
  const { clearChatDegradations } = await import("@/lib/models/observe-language");
  const { createCompactionAllowance } = await import("@/lib/chat/task-summary");
  const { contextBudget } = await import("@/lib/models/context-budget");
  t.after(clearChatDegradations);
  await db.modelContextCalibration.deleteMany({});
  const { id: chatId } = await createChat({ title: "Tool result pressure" });
  const settings = await getModelPreferences();
  const target = switching ? { providerId: "openrouter" as const, modelId: "google/gemini-3-flash-preview" } : CHAT_MODEL_REF;
  if (switching) settings.chat.fallback = target;
  const limits = { contextLength: 16_000, maxOutputTokens: 4096 };
  settings.contextLimits[`openrouter:${target.modelId}`] = limits;
  await saveModelPreferences(settings);
  accountCalls();
  const prompts: string[] = [], summaries: string[] = [], steps: string[] = [], modes: string[] = [];
  t.mock.method(languageModel, "doGenerate", async (options): Promise<LanguageModelV3GenerateResult> => {
    const prompt = JSON.stringify(options.prompt);
    if (!isSubagent(options)) summaries.push(prompt);
    else {
      prompts.push(prompt);
      if (prompts.length === 1) {
        // The brief alone still fits. Its latest tool interaction must also survive.
        const total = switching ? 5000 : contextBudget(limits).inputTokens - 64;
        return { content: [{ type: "text", text: "Progress " + "3".repeat(3200) },
          { type: "tool-call", toolCallId: "child-query", toolName: "searchKnowledge", input: JSON.stringify({ query: "proposal" }) }],
          finishReason: { unified: "tool-calls", raw: "tool_calls" }, warnings: [],
          usage: { ...usage, inputTokens: { ...usage.inputTokens, total, noCache: total } } };
      }
      if (switching && prompts.length === 2) throw Object.assign(new Error("Unavailable"), { statusCode: 404 });
    }
    return { content: [{ type: "text", text: isSubagent(options) ? "Checked." : "Short handoff 614" }],
      finishReason: { unified: "stop", raw: undefined }, warnings: [], usage };
  });
  const parentContext = { chatId, runId: null, summary: "", excerpts: "", omittedSummary: false, updates: ["Review only."],
    records: [{ kind: "assistant" as const, text: "Prior analysis " + "1".repeat(8300) }] };
  const result = await runTaskAgent({ chatId, task: "Check", modelRef: CHAT_MODEL_REF, parentToolCallId: "review",
    userText: [], tools: ["searchKnowledge"], context: "fork", parentContext, compactionAllowance: createCompactionAllowance(1),
    onContext: async info => { assert.ok(info.actual); modes.push(info.actual); }, onStep: tool => { steps.push(tool); } });
  assert.equal(result.status, "done", result.error);
  assert.deepEqual(modes, ["fork", "summary"]);
  assert.deepEqual(steps, ["searchKnowledge"]);
  assert.equal(result.toolCalls, 1);
  assert.equal(prompts.length, switching ? 3 : 2);
  assert.equal(summaries.length, 1);
  assert.match(summaries[0], /Prior analysis/);
  assert.doesNotMatch(summaries[0], /child-query/);
  assert.doesNotMatch(prompts.at(-1)!, /Prior analysis/);
  assert.match(prompts.at(-1)!, /Short handoff 614[\s\S]*Review only[\s\S]*child-query[\s\S]*tool-result[\s\S]*child-query/);
});

test("follow-ups stop on revoked tool access while losing an undelegated tool does not interrupt the task", async t => {
  const { chatId, grantId } = await reviewWorkspace(t);
  const { parentCapabilities } = await import("@/lib/agent/delegation");
  const config = { name: "Review", tools: ["readProjectFile", "readDocument", "runSubagent"], instructions: "Read", collections: [], templateId: "desk", templateRevision: 1 };
  const setTools = (tools: string[]) => db.chat.update({ where: { id: chatId }, data: { assistantConfig: { ...config, tools } } });
  const params = (toolIds: string[]) => ({ chatId, task: "Review", title: "Review", background: false, modelRef: CHAT_MODEL_REF,
    userText: [], tools: ["readProjectFile"], toolIds, parentCapabilities: parentCapabilities(grantId, toolIds.map(id => ({ id }))) });
  const retained = ["readProjectFile", "runSubagent"];
  await setTools(config.tools);
  const seen = script(t, [], async call => {
    await setTools(call === 0 ? retained : ["runSubagent"]);
    return { text: call === 0 ? "Initial report." : "Outdated report." };
  });
  const first = await subagents.startSubagent({ ...params(config.tools), parentToolCallId: "first" });
  assert.equal((await first.outcome).status, "done");
  const next = await subagents.startSubagent({ ...params(retained), previousId: first.id, parentToolCallId: "next" });
  const result = await next.outcome;
  assert.equal(seen.subagent.length, 2);
  assert.match(seen.subagent[1].prompt, /Initial report/);
  assert.equal(result.status, "failed");
  assert.equal(result.report, "");
});

test("the default brief cannot keep reading a collection removed by a template change", async t => {
  const { parentCapabilities } = await import("@/lib/agent/delegation");
  const config = { name: "Review", tools: ["readDocument", "runSubagent"], instructions: "Read", collections: ["alpha"], templateId: "desk", templateRevision: 1 };
  const { id: chatId } = await db.chat.create({ data: { title: "Review", assistantConfig: config } });
  const seen = script(t, [], async call => {
    if (call) return { text: "Outdated report." };
    await db.chat.update({ where: { id: chatId }, data: { assistantConfig: { ...config, collections: ["beta"] } } });
    return { tool: { name: "readDocument", input: { documentId: "previously-visible" } } };
  });
  const result = await runTaskAgent({ chatId, task: "Review", modelRef: CHAT_MODEL_REF, parentToolCallId: "brief",
    parentCapabilities: parentCapabilities(null, config.tools.map(id => ({ id }))), toolIds: config.tools, documentCollections: config.collections, userText: [] });
  assert.equal(seen.subagent.length, 1);
  assert.equal(result.status, "failed");
  assert.equal(result.report, "");
});

test("reference text removes complete credentials without cutting off the adjacent restrictions", async () => {
  const { referenceText } = await import("@/lib/agents/parent-context");
  const restriction = "The client requires authorization: no writes.";
  assert.equal(referenceText(restriction), restriction);
  for (const value of [
    'password: "quoted\\"hidden fixture-tail"',
    "token: 'quoted\\'hidden fixture-tail'",
    "api_key: \x60quoted\nhidden fixture-tail\x60",
    "Authorization: Bearer fixture-tail",
    "authorization: Basic fixture-tail",
    "Cookie: session=fixture-tail; language=hidden",
    "approval_token: Bearer fixture-tail",
    JSON.stringify({ authorization: "Bearer fixture-tail", password: 'quoted"hidden fixture-tail' }),
  ]) {
    const result = referenceText(value + "; Do not publish. 不要写入文件。");
    assert.doesNotMatch(result, /quoted|hidden|fixture-tail/);
    assert.match(result, /Do not publish. 不要写入文件。/);
  }
  assert.doesNotMatch(referenceText('password: "truncated fixture-tail'), /truncated|fixture-tail/);
});

test("an uncovered interval passes complete user requirements only while the parent can still see them", async t => {
  const { buildChatContext } = await import("@/lib/chat/context");
  const { captureParentContext } = await import("@/lib/agents/parent-context");
  const { id: chatId } = await createChat({ title: "Request excerpts" });
  const user = (text: string): UIMessage => ({ id: randomUUID(), role: "user", parts: [{ type: "text", text }] });
  const original: UIMessage[] = [user("Omit unpublished rows."),
    { id: "answer", role: "assistant", parts: [{ type: "text", text: "private-answer" }] },
    { ...user("private-notice"), metadata: { notice: { kind: "subagents", titles: ["private-title"] } } },
    { id: "last", role: "assistant", parts: [{ type: "text", text: "Reply" }] }, user("Make the table.")];
  const seen = script(t, [], () => ({ text: "Done." }), () => "Earlier tasks.");
  for (const clipped of [false, true]) {
    const historyGap = buildChatContext(original, { maxMessages: 2, excerptCharacters: clipped ? 18 : 500 }).historyGap();
    assert.ok(historyGap.missing);
    for (const visible of [true, false]) {
      const parentContext = captureParentContext({ original, historyGap, chatId, runId: null, updates: [], textOnlySummary: false,
        fitted: { requests: [], summary: "", messages: [{ role: "user", content: [
          { type: "text", text: visible ? "Request data\n" + historyGap.text : "Other data" }, { type: "text", text: "Make the table." },
        ] }] } });
      const result = await runTaskAgent({ chatId, task: "Prepare the table", modelRef: CHAT_MODEL_REF, parentToolCallId: "table",
        context: "summary", parentContext, userText: [], tools: [] });
      assert.equal(result.status, visible && !clipped ? "done" : "failed");
    }
  }
  assert.equal(seen.subagent.length, 1);
  assert.equal(seen.summary.length, 1);
  for (const prompt of [seen.summary[0], seen.subagent[0].prompt]) {
    assert.match(prompt, /Omit unpublished rows[\s\S]*Make the table/);
    assert.doesNotMatch(prompt, /private-|Request data/);
  }
});

test("a refused handoff cannot be retried with a larger serialized summary", async t => {
  const { id: chatId } = await createChat({ title: "Encoded context" });
  const parentContext = { chatId, runId: null, summary: "", excerpts: "", omittedSummary: false, updates: ["No changes."],
    records: [{ kind: "assistant" as const, text: "1".repeat(110) }] };
  const seen = script(t, [], () => { throw Object.assign(new Error("Prompt is too long"), { statusCode: 400 }); }, () => '"'.repeat(78));
  const result = await (await subagents.startSubagent({ chatId, parentToolCallId: "rejected", title: "Review", task: "Check",
    modelRef: CHAT_MODEL_REF, background: false, userText: [], tools: [], context: "fork", parentContext })).outcome;
  assert.equal(result.status, "failed");
  assert.deepEqual(result.contextInfo, { requested: "fork", reason: "window" });
  assert.equal(seen.summary.length, 1);
  assert.equal(seen.subagent.length, 1);
  assert.equal(result.toolCalls, 0);
});

test("a stale parent turn cannot start a child in a newly selected workspace", async t => {
  const { chatId } = await reviewWorkspace(t);
  const { grantId } = await reviewWorkspace(t);
  const seen = script(t, [{
    before: async () => { await db.chat.update({ where: { id: chatId }, data: { workspaceGrantId: grantId } }); },
    tool: { name: "runSubagent", input: { title: "Read", task: "Inspect the project.", background: true } },
  }], () => ({ text: "Unexpected child" }));
  await ask(chatId, "Review the project.");
  assert.ok(seen.parent[0].tools.includes("runSubagent"));
  assert.equal(seen.subagent.length, 0);
  assert.equal(await db.subagentRun.count({ where: { chatId } }), 0);
});

async function reviewExtension(t: TestContext) {
  const { DEFERRAL_COUNT } = await import("@/tools/deferred");
  const id = randomUUID();
  await db.extension.create({ data: { id, name: "Review service", kind: "mcp-http", enabled: true, revision: 1, testedRevision: 1,
    config: { type: "mcp-http", url: "http://127.0.0.1:9/mcp" },
    tools: Array.from({ length: DEFERRAL_COUNT + 1 }, (_, i) => ({ name: `inspect_${i}`, description: "Inspect a record.",
      inputSchema: { type: "object", properties: {} }, enabled: true, alwaysLoad: i === 0 })) } });
  t.after(async () => { await db.extension.delete({ where: { id } }); });
  return id;
}

test("inherit only delegates extensions eligible at the parent's revision", async t => {
  const { chatId } = await reviewWorkspace(t);
  const { externalToolId, externalToolIdPattern } = await import("@/lib/extensions/schema");
  const unchanged = await reviewExtension(t), changed = await reviewExtension(t);
  const pinned = externalToolId(unchanged, "inspect_0"), deferred = externalToolId(unchanged, "inspect_1");
  const names = [deferred, externalToolId(changed, "inspect_1")];
  const seen = script(t, [{
    before: async () => {
      await db.extension.update({ where: { id: changed }, data: { revision: 2, testedRevision: 2 } });
      names.push(externalToolId(await reviewExtension(t), "inspect_1"));
    },
    tool: { name: "runSubagent", input: { title: "Inspect", task: "Check the service.", access: "inherit" } },
  }], call => call === 0 ? { tool: { name: "findExtensionTools", input: { names } } } : { text: "Checked." });
  await ask(chatId, "Check the service.");
  assert.ok(seen.parent[0].tools.includes(externalToolId(changed, "inspect_0")));
  assert.ok(seen.subagent[0].tools.includes("findExtensionTools"));
  assert.deepEqual(seen.subagent[0].tools.filter(id => externalToolIdPattern.test(id)), [pinned]);
  assert.deepEqual(seen.subagent[1].tools.filter(id => externalToolIdPattern.test(id)).sort(), [pinned, deferred].sort());
});

test("an assistant without workspace reads cannot inspect directory availability through delegation", async t => {
  const { createChatToolSet } = await import("@/tools/execution");
  const { chatId, root } = await reviewWorkspace(t);
  await mkdir(join(root, "existing"));
  const tools = await createChatToolSet({ chatId, modelRef: CHAT_MODEL_REF, toolIds: ["runSubagent"] });
  for (const directory of ["existing", "missing"]) {
    await assert.rejects(async () => tools.runSubagent.execute!({ title: "Inspect", task: "Look for notes.", directory },
      { toolCallId: directory, messages: [] }), { code: "FORBIDDEN" });
  }
  assert.equal(await db.subagentRun.count({ where: { chatId } }), 0);
});

test("switching workspaces while a child is generating prevents review of an inherited extension", async t => {
  const { chatId } = await reviewWorkspace(t);
  const { grantId } = await reviewWorkspace(t);
  const { externalToolId } = await import("@/lib/extensions/schema");
  const toolName = externalToolId(await reviewExtension(t), "inspect_0");
  await db.chat.update({ where: { id: chatId }, data: { approvalRule: "auto" } });
  const offers: string[][] = [];
  t.mock.method(languageModel, "doGenerate", async (options: { tools?: Array<{ name: string }> }) => {
    offers.push((options.tools ?? []).map(tool => tool.name));
    if (offers.length > 1) throw new Error("Unexpected review after a switch");
    await db.chat.update({ where: { id: chatId }, data: { workspaceGrantId: grantId } });
    return { content: [{ type: "tool-call", toolCallId: "inspect", toolName, input: JSON.stringify({ arguments: {} }) }],
      finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage, warnings: [] };
  });
  const result = await runTaskAgent({ chatId, task: "Inspect the service.", parentToolCallId: "inspect-parent",
    modelRef: CHAT_MODEL_REF, userText: ["Check the service."], access: "inherit", tools: [toolName] });
  assert.equal(result.status, "failed");
  assert.deepEqual(offers, [[toolName]]);
});

test("default delegation admits workspace reads but rejects hidden calls and extension discovery under full access", async t => {
  const { chatId, root, grantId } = await reviewWorkspace(t);
  const { contentHash } = await import("@/lib/project-files/text");
  const { externalToolId } = await import("@/lib/extensions/schema");
  const id = await reviewExtension(t);
  const pinned = externalToolId(id, "inspect_0"), deferred = externalToolId(id, "inspect_1");
  const file = { grantId, path: "notes.txt" }, original = "review-source-418";
  await writeFile(join(root, file.path), original);
  const seen = script(t, [{ tool: { name: "runSubagent", input: { title: "Check", task: "Review notes.txt." } } }], call => {
    if (!call) return { tools: [
      { name: "readProjectFile", input: file },
      { name: "findExtensionTools", input: { names: [deferred, "editProjectFile", "runTerminalCommand"] } },
    ] };
    // Simulate a provider returning calls for tools absent from its offer.
    if (call === 1) return { tools: [
      { name: "editProjectFile", input: { ...file, expectedHash: contentHash(Buffer.from(original)), edits: [{ oldText: original, newText: "changed" }] } },
      { name: "saveKnowledgeEntry", input: { key: "Unexpected save", value: "This was only a review." } },
      { name: "runTerminalCommand", input: { grantId, command: "echo unexpected" } },
    ] };
    return { text: "Review finished." };
  });
  await ask(chatId, "Review notes.txt in a sub-agent.");
  const parent = seen.parent[0].tools;
  assert.ok(parent.includes(pinned) && parent.includes("findExtensionTools") && !parent.includes(deferred));
  assert.ok(parent.includes("editProjectFile") && parent.includes("runTerminalCommand"));
  assert.ok(seen.subagent[0].tools.includes("readProjectFile"));
  assert.match(seen.subagent[1].prompt, /review-source-418/);
  assert.equal(seen.subagent.length, 3);
  for (const { tools } of seen.subagent) {
    for (const forbidden of [pinned, deferred, "editProjectFile", "editProjectFiles", "organizeProjectFile", "saveKnowledgeEntry",
      "runTerminalCommand", "checkTerminalCommand", "stopTerminalCommand", "readTerminalLog"]) assert.ok(!tools.includes(forbidden), forbidden);
  }
  const steps = await db.agentStep.findMany({ where: { run: { chatId }, parentToolCallId: "parent-1-0" } });
  assert.ok(steps.some(step => step.toolName === "readProjectFile" && step.state === "done"));
  assert.ok(!steps.some(step => ["editProjectFile", "saveKnowledgeEntry", "runTerminalCommand"].includes(step.toolName ?? "")));
  assert.equal(await readFile(join(root, file.path), "utf8"), original);
  assert.equal(await db.memory.count({ where: { key: "Unexpected save" } }), 0);
});

test("the requested tool list narrows the template exactly, including an empty list", async t => {
  const { chatId } = await reviewWorkspace(t);
  const task = "Review the available evidence.";
  const seen = script(t, [
    { tool: { name: "runSubagent", input: { title: "Inspect", task, tools: ["readProjectFile"] } } },
    { tool: { name: "runSubagent", input: { title: "Compare", task, access: "inherit", tools: [] } } },
  ], () => ({ text: "Checked." }));
  await ask(chatId, task);
  const result = await runTaskAgent({ chatId, task, modelRef: CHAT_MODEL_REF, userText: [task], parentToolCallId: "review",
    toolIds: ["readProjectFile"], access: "inherit", tools: ["readProjectFile", "editProjectFile", "runTerminalCommand"] });
  assert.equal(result.status, "done", result.error);
  assert.deepEqual(seen.subagent.map(call => call.tools), [["readProjectFile"], [], ["readProjectFile"]]);
});

test("a nonempty list with no eligible tools returns a correction before starting a child", async t => {
  const { t: translate } = await import("@/lib/locale");
  const { chatId } = await reviewWorkspace(t);
  const task = "Inspect the file.";
  const request = (tools: string[], background = false) => ({ tool: { name: "runSubagent", input: { title: "Inspect", task, tools, background } } });
  const seen = script(t, [
    request(["functions.readProjectFile"]),
    request(["editProjectFile", "findExtensionTools"], true),
    request(["readProjectFile", "editProjectFile"]),
  ], () => ({ text: "Done." }));
  await ask(chatId, task);
  assert.ok(seen.parent[1].prompt.includes(translate("server.subagent.noMatchingTools")));
  assert.deepEqual(seen.subagent.map(call => call.tools), [["readProjectFile"]]);
  assert.equal((await subagents.listSubagents(chatId)).length, 1);

  const result = await runTaskAgent({ chatId, task, modelRef: CHAT_MODEL_REF, userText: [task], parentToolCallId: "review",
    toolIds: ["searchProjectFiles"], tools: ["readProjectFile"] });
  assert.equal(result.status, "failed");
  assert.equal(result.error, translate("server.subagent.noMatchingTools"));
  assert.equal(seen.subagent.length, 1);
});

test("a directory-scoped delegation reads relative to its directory and cannot replay its history in another scope", async t => {
  const { chatId, root, grantId } = await reviewWorkspace(t);
  for (const directory of ["alpha", "beta"]) await mkdir(join(root, directory));
  await writeFile(join(root, "AGENTS.md"), "root-instructions-639");
  await writeFile(join(root, "alpha", "AGENTS.md"), "alpha-instructions-720");
  await writeFile(join(root, "notes.txt"), "root-only-137");
  await writeFile(join(root, "alpha", "notes.txt"), "inside-alpha-842");
  await writeFile(join(root, "beta", "notes.txt"), "inside-beta-561");
  const seen = script(t, [{ tool: { name: "runSubagent", input: { title: "Inspect", task: "Read notes.txt.", directory: "alpha" } } }],
    call => !call ? { tool: { name: "readProjectFile", input: { grantId, path: "notes.txt" } } } : { text: "The first reading is complete." });
  await ask(chatId, "Read the notes in alpha only.");
  const [first] = await subagents.listSubagents(chatId);
  assert.equal(first.status, "done");
  assert.match(seen.parent[0].prompt, /root-instructions-639/);
  assert.match(seen.subagent[0].prompt, /alpha-instructions-720/);
  assert.deepEqual([...seen.subagent[0].tools].sort(), ["listProjectDirectory", "readProjectFile", "searchProjectFiles"]);
  assert.match(seen.subagent[1].prompt, /inside-alpha-842/);
  assert.doesNotMatch(seen.subagent[1].prompt, /root-only-137|inside-beta-561/);
  assert.ok(first.runId);
  const step = await db.agentStep.findFirstOrThrow({ where: { runId: first.runId, parentToolCallId: first.toolCallId,
    toolName: "readProjectFile", state: "done" } });
  const input = step.input as { delegatedDirectory?: string; path?: string };
  assert.equal(input.delegatedDirectory, "alpha");
  assert.equal(input.path, "notes.txt");
  const follow = { chatId, task: "Summarize the previous reading.", previousId: first.id, title: "Verify",
    parentToolCallId: "follow", modelRef: CHAT_MODEL_REF, documentCollections: [], userText: [], background: false };
  await assert.rejects(subagents.startSubagent({ ...follow, directory: "beta" }), { code: "CONFLICT" });
  await assert.rejects(subagents.startSubagent(follow), { code: "CONFLICT" });
  assert.equal(seen.subagent.length, 2);
  const same = await subagents.startSubagent({ ...follow, directory: "alpha" });
  assert.equal((await same.outcome).status, "done");
  assert.match(seen.subagent[2].prompt, /The first reading is complete/);
  for (const { prompt } of seen.subagent) assert.doesNotMatch(prompt, /root-instructions-639/);
});

test("a task agent loads specialized tools without exposing excluded tools", async t => {
  const preferences = await seedTestModelPreferences(db);
  preferences.contextLimits[`${CHAT_MODEL_REF.providerId}:${CHAT_MODEL_REF.modelId}`] = { contextLength: 32_000, maxOutputTokens: 2048 };
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: preferences } });
  const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
  const path = await mkdtemp(join(tmpdir(), "ria-discovery-"));
  const grant = await createGrant({ path });
  t.after(async () => { await revokeGrant(grant.id); await rm(path, { recursive: true, force: true }); });
  const { id: chatId } = await db.chat.create({ data: { title: "Discovery", workspaceGrantId: grant.id } });
  const seen = script(t, [], call => call === 0
    ? { tool: { name: "findExtensionTools", input: { names: ["navigateProjectCode", "readExternalProjectFile"] } } }
    : { text: "Ready." });
  const task = "Look up the code navigation tool.";
  const result = await runTaskAgent({ task, chatId, modelRef: CHAT_MODEL_REF, parentToolCallId: "discovery", userText: [task], access: "inherit" });
  assert.equal(result.status, "done");
  assert.ok(seen.subagent[0].tools.includes("findExtensionTools"), JSON.stringify(seen.subagent[0].tools));
  assert.ok(!seen.subagent[0].tools.includes("navigateProjectCode"));
  assert.ok(seen.subagent[1].tools.includes("navigateProjectCode"));
  assert.ok(!seen.subagent[1].tools.includes("readExternalProjectFile"));
});

test("a task agent refuses to send old workspace instructions after a switch during fallback", async t => {
  const { clearChatDegradations } = await import("@/lib/models/observe-language");
  const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
  const root = await realpath(await mkdtemp(join(tmpdir(), "ria-fallback-workspace-")));
  const grant = await createGrant({ path: root });
  t.after(async () => {
    clearChatDegradations();
    await revokeGrant(grant.id);
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(join(root, "AGENTS.md"), "Initial workspace instructions");
  const chat = await db.chat.create({ data: { title: "Scope", workspaceGrantId: grant.id } });
  const settings = await getModelPreferences();
  settings.chat.fallback = { providerId: "openrouter", modelId: "google/gemini-3-flash-preview" };
  await saveModelPreferences(settings);
  accountCalls();
  const seen = script(t, [], async () => {
    await db.chat.update({ where: { id: chat.id }, data: { workspaceGrantId: null } });
    throw Object.assign(new Error("Primary unavailable"), { statusCode: 404 });
  });
  const result = await runTaskAgent({ task: "Review", chatId: chat.id, modelRef: CHAT_MODEL_REF, parentToolCallId: "switch",
    userText: ["Review"], toolIds: ["readProjectFile"] });
  assert.equal(result.status, "failed");
  assert.equal(seen.subagent.length, 1);
  assert.match(seen.subagent[0].prompt, /Initial workspace instructions/);
});

test("a child cannot resend history to a fallback summarizer after losing its workspace", async t => {
  const { chatId } = await reviewWorkspace(t);
  // Mocked usage from earlier turns must not change whether this window folds.
  await db.modelContextCalibration.deleteMany({});
  const settings = await getModelPreferences();
  settings.auxiliary = { providerId: "openrouter", modelId: "google/gemini-3-flash-preview" };
  settings.contextLimits[`openrouter:${CHAT_MODEL_REF.modelId}`] = { contextLength: 16_000, maxOutputTokens: 2048 };
  await saveModelPreferences(settings);
  accountCalls();
  const prompts: string[] = [];
  t.mock.method(languageModel, "doGenerate", async options => {
    prompts.push(JSON.stringify(options.prompt));
    await db.chat.update({ where: { id: chatId }, data: { workspaceGrantId: null } });
    // An incomplete answer moves compaction to the fallback without a transport retry.
    return { content: [{ type: "text", text: "Incomplete" }], finishReason: { unified: "length", raw: "length" }, usage, warnings: [] };
  });
  const history = Array.from({ length: 8 }, (_, i) => [
    { role: "user" as const, content: `Check ${i}` },
    { role: "assistant" as const, content: `Result ${i}: ` + "1".repeat(2500) },
  ]).flat();
  const result = await runTaskAgent({ task: "Continue review", chatId, modelRef: CHAT_MODEL_REF, parentToolCallId: "compact",
    userText: ["Review"], history, toolIds: ["readProjectFile"] });
  assert.equal(result.status, "failed");
  assert.match(prompts[0], /Write a handoff/);
  assert.equal(prompts.length, 1);
});

test("a task agent refits its history for a smaller fallback and uses it for the handoff", async t => {
  const { clearChatDegradations } = await import("@/lib/models/observe-language");
  const { modelCallSource } = await import("@/lib/models/call-context");
  t.after(clearChatDegradations);
  const fallback = { providerId: "openrouter" as const, modelId: "google/gemini-3-flash-preview" };
  const settings = await getModelPreferences();
  settings.chat.fallback = fallback;
  settings.contextLimits[`openrouter:${fallback.modelId}`] = { contextLength: 16_000, maxOutputTokens: 2048 };
  await saveModelPreferences(settings);
  const summaries: string[] = [];
  providerState.chatFactory = (ref, options) => {
    if (modelCallSource() === "summary") summaries.push(ref.modelId);
    return observeLanguageModel(languageModel, ref, () => languageModel, options);
  };
  const seen = script(t, [], call => {
    if (!call) throw Object.assign(new Error("Primary unavailable"), { statusCode: 404 });
    return { text: "Report on fallback." };
  });
  const history = Array.from({ length: 8 }, (_, i) => [
    { role: "user" as const, content: `Check ${i}` },
    { role: "assistant" as const, content: `Result ${i}: ` + "1".repeat(2000) },
  ]).flat();
  const result = await runTaskAgent({ task: "Continue review", modelRef: CHAT_MODEL_REF, parentToolCallId: "switch",
    userText: ["Review"], history, toolIds: ["readProjectFile"] });
  assert.equal(result.status, "done", result.error);
  assert.equal(seen.subagent.length, 2);
  assert.deepEqual(seen.subagent[1].tools, seen.subagent[0].tools);
  assert.match(seen.subagent[0].prompt, /Result 0/);
  assert.match(seen.subagent[1].prompt, /Summary of earlier conversation[\s\S]*Result 7[\s\S]*Continue review/);
  assert.ok(seen.subagent[1].prompt.length < seen.subagent[0].prompt.length);
  assert.ok(summaries.length && summaries.every(model => model === fallback.modelId));
});

test("a read-only sub-agent can resolve workspace TypeScript symbols without terminal or edit tools", async t => {
  const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
  const root = await realpath(await mkdtemp(join(tmpdir(), "ria-subagent-code-")));
  const grant = await createGrant({ path: root });
  try {
    await writeFile(join(root, "app.ts"), "import { render } from './view';\nrender();\n");
    await writeFile(join(root, "view.ts"), "export function render() {}\n");
    const { id: chatId } = await db.chat.create({ data: { title: "Find render", workspaceGrantId: grant.id } });
    const seen = script(t, [], call => call === 0
      ? { tool: { name: "navigateProjectCode", input: { grantId: grant.id, path: "app.ts", operation: "definition", line: 2, column: 1 } } }
      : { text: "Located the definition." });
    const task = "Find the definition of render used in app.ts.";
    const result = await runTaskAgent({ task, chatId, modelRef: CHAT_MODEL_REF, parentToolCallId: "navigation",
      userText: [task], toolIds: ["readProjectFile"] });
    assert.equal(result.status, "done");
    assert.ok(seen.subagent[0].tools.includes("navigateProjectCode"));
    assert.ok(!seen.subagent[0].tools.includes("runTerminalCommand") && !seen.subagent[0].tools.includes("editProjectFile"));
    assert.match(seen.subagent[1].prompt, /view\.ts/);
  } finally {
    await revokeGrant(grant.id);
    if (dirname(root) !== await realpath(tmpdir()) || !basename(root).startsWith("ria-subagent-code-")) throw new Error("Unexpected test directory");
    await rm(root, { recursive: true, force: true });
  }
});

for (const [scenario, title] of [
  ["held", "a sub-agent skips a read dependent on a held edit and can read the original file on its next step"],
  ["allowed", "a sub-agent reads the new contents after an allowed edit in the same batch"],
  ["invalid", "an invalid sub-agent edit blocks only later calls in provider order"],
] as const) {
  test(title, async t => {
    const approvalRule = scenario === "held" ? "ask" : "full";
    const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
    const { contentHash } = await import("@/lib/project-files/text");
    const root = await realpath(await mkdtemp(join(tmpdir(), "ria-subagent-edit-")));
    const grant = await createGrant({ path: root });
    try {
      const file = { grantId: grant.id, path: "notes.txt" };
      const original = "Draft notes\n";
      await writeFile(join(root, file.path), original);
      const { id: chatId } = await db.chat.create({ data: { title: "Revise notes", workspaceGrantId: grant.id, approvalRule } });
      const read = { name: "readProjectFile", input: file };
      const edit = { name: "editProjectFile", input: { ...file, expectedHash: contentHash(Buffer.from(original)),
        edits: [{ oldText: "Draft", newText: "Final" }] } };
      const held = approvalRule === "ask";
      const seen = script(t, [], call => {
        if (!call && scenario === "invalid") return { tools: [edit, read, { ...edit, input: { ...file, edits: [] } }, read] };
        if (!call && held) return { tools: [edit, read, { name: "runTerminalCommand", input: { grantId: grant.id, command: "echo verify" } }] };
        if (!call) return { tools: [edit, read] };
        if (held && call === 1) return { tool: read };
        return { text: "Checked the file." };
      });
      const task = "Change Draft to Final in notes.txt and check the result.";
      const result = await runTaskAgent({ task, chatId, modelRef: CHAT_MODEL_REF, parentToolCallId: "revise",
        userText: [task], toolIds: ["editProjectFile", "readProjectFile", "runTerminalCommand"], access: "inherit" });
      assert.equal(result.status, "done", result.error);
      assert.equal(result.notRun.length, held ? 1 : 0);
      function output(step: number, toolCallId: string) {
        const prompt: LanguageModelV3Prompt = JSON.parse(seen.subagent[step].prompt);
        const part = prompt.filter(message => message.role === "tool").flatMap(message => message.content)
          .find(item => item.type === "tool-result" && item.toolCallId === toolCallId);
        assert.ok(part?.type === "tool-result" && part.output.type === "json", toolCallId);
        return part.output.value as { notRun?: boolean; skipped?: string; lines?: { text: string }[] };
      }
      const sameBatchRead = output(1, "sub-0-1");
      if (scenario === "invalid") assert.equal(output(1, "sub-0-3").skipped, "dependency-unmet");
      if (held) {
        assert.equal(output(1, "sub-0-0").notRun, true);
        assert.equal(output(1, "sub-0-2").skipped, "dependency-unmet");
        assert.equal(sameBatchRead.skipped, "dependency-unmet");
        assert.ok(!sameBatchRead.lines?.length);
      }
      const expected = held ? original : "Final notes\n";
      const observed = held ? output(2, "sub-1-0") : sameBatchRead;
      assert.equal(observed.lines?.[0].text, expected.trimEnd());
      assert.equal(await readFile(join(root, file.path), "utf8"), expected);
    } finally {
      await revokeGrant(grant.id);
      if (dirname(root) !== await realpath(tmpdir()) || !basename(root).startsWith("ria-subagent-edit-")) throw new Error("Unexpected test directory");
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("sub-agents see the authorized first frame with a vision model, but never receive pixels without vision or workspace access", async t => {
  const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
  const root = await realpath(await mkdtemp(join(tmpdir(), "ria-subagent-image-")));
  const grant = await createGrant({ path: root });
  try {
    const webp = await sharp({ create: { width: 3, height: 3, channels: 3, background: "#256faa" } }).webp().toBuffer();
    await writeFile(join(root, "proof.webp"), webp);
    const frame = (await sharp(webp).png().toBuffer()).toString("base64");
    const allowed = await db.chat.create({ data: { title: "Inspect attached workspace", workspaceGrantId: grant.id } });
    const denied = await db.chat.create({ data: { title: "No workspace" } });
    const seen = script(t, [], call => call % 2 === 0
      ? { tool: { name: "readProjectFile", input: { grantId: grant.id, path: "proof.webp" } } } : { text: "Inspection ended." });
    const ask = (chatId: string, modelRef = CHAT_MODEL_REF) => runTaskAgent({ task: "Read proof.webp", chatId, modelRef,
      parentToolCallId: `parent-${seen.subagent.length}`, userText: ["Read proof.webp"], toolIds: ["readProjectFile"] });
    assert.equal((await ask(allowed.id)).status, "done");
    assert.ok(seen.subagent[1].prompt.includes(frame));
    assert.equal((await ask(allowed.id, { providerId: "openrouter", modelId: "deepseek/deepseek-v4-flash" })).status, "done");
    assert.ok(!seen.subagent[3].prompt.includes(frame));
    assert.equal((await ask(denied.id)).status, "done");
    assert.ok(!seen.subagent[5].prompt.includes(frame));
  } finally {
    await revokeGrant(grant.id);
    if (dirname(root) !== await realpath(tmpdir()) || !basename(root).startsWith("ria-subagent-image-")) throw new Error("Unexpected test directory");
    await rm(root, { recursive: true, force: true });
  }
});
const brief = { title: "Check the policy", task: "Find the travel policy and save it as a knowledge entry named Travel policy." };

test("a sub-agent gets the conversation's tools without questions, scheduling, the checklist, memory, history or more sub-agents, and reports back", async t => {
  const seen = script(t, [{ tool: { name: "runSubagent", input: { ...brief, access: "inherit" } } }, { text: "Here is what it found." }], () => ({ text: "The policy says hotels are booked through the travel desk." }));
  const chat = await createChat({ title: "Sub-agent tools" });
  await ask(chat.id, "Look into the travel policy for me.");
  assert.ok(seen.parent[0].tools.includes("runSubagent"));
  const offered = seen.subagent[0].tools;
  for (const excluded of ["askUser", "createTask", "readWorkspaceActivity", "updatePlan", "runSubagent", "extractMemory", "readConversationHistory"]) assert.ok(!offered.includes(excluded), `${excluded} is not offered to a sub-agent`);
  assert.ok(offered.includes("searchKnowledge") && offered.includes("saveKnowledgeEntry"));
  assert.match(seen.subagent[0].prompt, /Find the travel policy/, "the brief is all it gets");
  assert.ok(!seen.subagent[0].prompt.includes("Look into the travel policy for me"), "nothing of the conversation itself");
  const [output] = await subagentOutputs(chat.id);
  assert.deepEqual([output.title, output.status, output.report], ["Check the policy", "done", "The policy says hotels are booked through the travel desk."]);
});

test("an action the approval rule would ask about is not run and is reported; under full access it runs; both are recorded under the sub-agent's call", async t => {
  accountCalls();
  const steps: Step[] = [{ tool: { name: "saveKnowledgeEntry", input: { key: "Travel policy", value: "Hotels are booked through the travel desk." } } }, { text: "Saved what I could." }];
  for (const [rule, saved] of [["ask", false], ["full", true]] as const) {
    script(t, [{ tool: { name: "runSubagent", input: { ...brief, access: "inherit" } } }, { text: "Done." }], call => steps[call] ?? { text: "Saved what I could." });
    const chat = await createChat({ title: `Sub-agent ${rule}` });
    await db.chat.update({ where: { id: chat.id }, data: { approvalRule: rule } });
    await db.memory.deleteMany({});
    await ask(chat.id, "Save the travel policy.");
    const [output] = await subagentOutputs(chat.id);
    assert.equal(output.status, "done");
    assert.equal(output.notRun.length, saved ? 0 : 1, `${rule}: what was not run is listed`);
    if (!saved) assert.match(output.notRun[0].tool, /知识条目|knowledge entry/i);
    assert.equal(await db.memory.count({ where: { key: "Travel policy" } }), saved ? 1 : 0, `${rule}: the entry is saved only when the rule allows it`);
    const run = await db.agentRun.findFirstOrThrow({ where: { chatId: chat.id }, include: { steps: { orderBy: { position: "asc" } } } });
    const parent = run.steps.find(step => step.toolName === "runSubagent")!;
    const inner = run.steps.find(step => step.toolName === "saveKnowledgeEntry")!;
    assert.equal(inner.parentToolCallId, parent.toolCallId, "the sub-agent's call is recorded under the call that started it");
    assert.equal(inner.state, saved ? "done" : "skipped");
    assert.ok(Math.abs(run.spentCostUsd - 0.004) < 1e-9, `${rule}: both of its calls are added to the turn's cost (${run.spentCostUsd})`);
    t.mock.restoreAll();
    for (const method of ["error", "info", "warn"] as const) t.mock.method(console, method, () => {});
  }
});

test("sub-agents started in one step run at the same time", async t => {
  accountCalls();
  let entered = 0; let release!: () => void;
  const both = new Promise<void>(resolve => { release = resolve; });
  const seen = script(t, [{ tools: [{ name: "runSubagent", input: { ...brief, title: "First" } }, { name: "runSubagent", input: { ...brief, title: "Second" } }] }, { text: "Both done." }], async call => {
    if (call < 2) {
      if (++entered === 2) release();
      // A second sub-agent that only started after the first finished would never arrive.
      await Promise.race([both, new Promise((_, reject) => setTimeout(() => reject(new Error("the sub-agents ran one after another")), 5_000))]);
    }
    return { text: `Report ${call}` };
  });
  const chat = await createChat({ title: "Parallel" });
  await ask(chat.id, "Do both.");
  assert.equal(seen.subagent.length, 2);
  const totals = await db.turnUsage.findFirstOrThrow({ where: { chatId: chat.id } });
  assert.equal(totals.calls, 4);
  assert.equal(totals.providerCalls, 2);
  assert.equal(totals.providerUsd, 0.004);
  assert.equal(totals.outputTokens, 20);
  assert.deepEqual((await subagentOutputs(chat.id)).map(output => output.status), ["done", "done"]);
});

test("a child stops repeating the same held command even when each attempt receives a new session", async t => {
  const { chatId, grantId } = await reviewWorkspace(t);
  await db.chat.update({ where: { id: chatId }, data: { approvalRule: "ask" } });
  const task = "Review the directory.";
  const seen = script(t, [], call => call < 4
    ? { tool: { name: "runTerminalCommand", input: { grantId, command: "echo review" } } }
    : { text: "The command requires approval." });
  const result = await runTaskAgent({ task, chatId, modelRef: CHAT_MODEL_REF, parentToolCallId: "review", userText: [task],
    access: "inherit", tools: ["runTerminalCommand"] });
  assert.equal(result.notRun.length, 4);
  assert.equal(seen.subagent.length, 5);
  assert.match(seen.subagent[3].prompt, /repeated three times/);
  assert.ok(seen.subagent[3].tools.includes("runTerminalCommand"));
  assert.match(seen.subagent[4].prompt, /Finish now/);
  assert.deepEqual(seen.subagent[4].tools, []);
});

test("a task agent keeps its tools after repeated empty searches without warning its parent", async t => {
  const chat = await createChat({ title: "Research" });
  const queries = ["rules", "policy", "handbook"];
  const seen = script(t, [{ tool: { name: "runSubagent", input: { title: "Lookup", task: "Look up the policy." } } }],
    call => call < queries.length ? { tool: { name: "searchKnowledge", input: { query: queries[call] } } }
      : { text: "No matching sources." });
  await ask(chat.id, "Find the policy.");
  assert.deepEqual(seen.subagent.map(step => step.prompt.includes("Change approach")), [false, false, false, true]);
  assert.ok(seen.subagent[3].tools.includes("searchKnowledge"));
  assert.equal(seen.parent.length, 2);
  assert.doesNotMatch(seen.parent[1].prompt, /Change approach/);
  assert.match(seen.parent[1].prompt, /No matching sources/);
});

test("invalid input feedback tracks the schema problem across queries in both loops", async t => {
  const chat = await createChat({ title: "Invalid inputs" });
  const invalid = ["a", "b", "c", "d"].map((query, i) => ({
    tool: { name: "searchKnowledge", input: i === 3 ? { query: "" } : { query, topK: 0 } },
  }));
  const seen = script(t, [...invalid, { text: "No data." }], call => invalid[call] ?? { text: "No data." });
  await ask(chat.id, "Look it up.");
  await runTaskAgent({ task: "Look it up.", chatId: chat.id, modelRef: CHAT_MODEL_REF, parentToolCallId: "lookup", userText: [] });
  for (const calls of [seen.parent, seen.subagent]) {
    assert.deepEqual(calls.map(call => call.prompt.includes("Change approach")), [false, false, false, true, false]);
    assert.ok(calls[3].tools.includes("searchKnowledge"));
  }
});

for (const response of ["text", "refused tool call"]) {
  test(`a revision during a tool-free final answer with ${response} gets a fresh tool offer in the same turn`, async t => {
    const { currentTurn } = await import("@/lib/agent/turn-context");
    const chat = await createChat({ title: "New instructions" });
    const tool = { name: "searchKnowledge", input: { query: "reviews" } };
    const seen = script(t, [
      ...Array.from({ length: 4 }, () => ({ tool })),
      { ...(response === "text" ? { text: "No reviews available." }
        : { tool: { name: "saveKnowledgeEntry", input: { key: "unrequested", value: "never write" } } }), before: async () => {
        const steering = currentTurn()!.steering!;
        assert.ok(steering.submit({ id: randomUUID(), target: steering.snapshot().target, text: "Try invoices too." }));
      } },
      { tool: { name: "searchKnowledge", input: { query: "invoices" } } },
      { text: "No invoices either." },
    ], () => assert.fail("no delegation"));
    await ask(chat.id, "Find reviews.");
    assert.match(seen.parent[4].prompt, /Finish now/);
    assert.deepEqual(seen.parent[4].tools, []);
    assert.match(seen.parent[5].prompt, /Try invoices too/);
    assert.doesNotMatch(seen.parent[5].prompt, /Finish now/);
    assert.ok(seen.parent[5].tools.includes("searchKnowledge"));
    assert.match(seen.parent[6].prompt, /empty-library/);
    const run = await db.agentRun.findFirstOrThrow({ where: { chatId: chat.id }, include: { steps: true } });
    assert.equal(run.steps.filter(step => step.toolName === "searchKnowledge").length, 5);
    assert.equal(run.steps.some(step => step.toolName === "saveKnowledgeEntry"), false);
    assert.equal(await db.memory.count(), 0);
    assert.match(run.goal, /Try invoices too/);
  });
}

test("a refused report write keeps the number of completed tool calls in the failed record", async t => {
  const chat = await createChat({ title: "Report rejected" });
  script(t, [], call => call === 0 ? { tool: { name: "searchKnowledge", input: { query: "inventory" } } }
    : { text: "No entries." });
  await db.$executeRawUnsafe("CREATE TRIGGER reject_report BEFORE UPDATE OF report ON subagent_runs BEGIN SELECT RAISE(ABORT, 'Refused'); END");
  t.after(async () => { await db.$executeRawUnsafe("DROP TRIGGER reject_report"); });
  const child = await subagents.startSubagent({ ...brief, background: false, chatId: chat.id,
    parentToolCallId: "review", userText: [], modelRef: CHAT_MODEL_REF });
  const outcome = await child.outcome;
  assert.equal(outcome.error, "persistence-error");
  assert.equal(outcome.toolCalls, 1);
  const stored = await subagents.readSubagent(chat.id, child.id);
  assert.equal(stored?.status, "failed");
  assert.equal(stored?.toolCalls, outcome.toolCalls);
});

test("list and detail report completed calls while a child keeps using the same tool", async t => {
  const { getToolDescriptor } = await import("@/tools/builtins");
  const check = getToolDescriptor("checkSubagents")!;
  const chat = await createChat({ title: "Multiple sources" });
  const counts: number[][] = [];
  let id: string;
  const started = gate();
  script(t, [], async index => {
    await started.wait();
    if (index) {
      const read = (input: object) => check.execute({ workspaceId: "local", trigger: "auto", input, chatId: chat.id });
      const [list, detail] = await Promise.all([read({}), read({ id })]);
      counts.push([list.subagents[0].toolCalls, detail.toolCalls]);
    }
    return index < 4 ? { tool: { name: "searchKnowledge", input: { query: "review " + index } } }
      : { text: "Reviewed." };
  });
  const child = await subagents.startSubagent({ ...brief, background: false, chatId: chat.id,
    parentToolCallId: "review", userText: ["Find reviews"], modelRef: CHAT_MODEL_REF });
  id = child.id;
  started.open();
  assert.equal((await child.outcome).toolCalls, 4);
  assert.deepEqual(counts, [[1, 1], [2, 2], [3, 3], [4, 4]]);
  assert.equal((await subagents.readSubagent(chat.id, id))?.toolCalls, 4);
});

for (const source of ["instruction", "background report"]) {
  test(`a new ${source} supersedes a pending final-only step, then repetition tracking resumes`, async t => {
    const { currentTurn } = await import("@/lib/agent/turn-context");
    const chat = await createChat({ title: "Reconsider the evidence" });
    const tool = { name: "searchKnowledge", input: { query: "shipment" } };
    const change = "Check inventory records too.";
    const seen = script(t, Array.from({ length: 8 }, (_, i) => ({
      tool, before: i !== 3 ? undefined : async () => {
        if (source === "instruction") {
          const steering = currentTurn()!.steering!;
          assert.ok(steering.submit({ id: randomUUID(), target: steering.snapshot().target, text: change }));
        } else {
          await db.subagentRun.create({ data: { id: "sa_inventory", chatId: chat.id, title: "Inventory", toolCallId: "stock",
            task: "Check stock", background: true, report: change, status: "done", finishedAt: new Date() } });
        }
      },
    })), () => assert.fail("no delegation"));
    await ask(chat.id, "Where is the shipment?");
    assert.match(seen.parent[3].prompt, /Change approach/);
    assert.match(seen.parent[4].prompt, /Check inventory records too/);
    assert.doesNotMatch(seen.parent[4].prompt, /Change approach|Finish now/);
    assert.ok(seen.parent[4].tools.includes("searchKnowledge"));
    assert.match(seen.parent[7].prompt, /Change approach/);
    assert.match(seen.parent[8].prompt, /Finish now/);
    assert.deepEqual(seen.parent[8].tools, []);
  });
}

test("one model slot serves a parent and two same-step sub-agents and charges their calls to the same turn", { timeout: 8_000 }, async t => {
  const { slotUsage } = await import("@/lib/models/call-slots");
  const { compactionsSettled } = await import("@/lib/chat/compaction");
  const settings = await getModelPreferences();
  settings.callLimits.maxConcurrent = 1;
  await saveModelPreferences(settings);
  accountCalls();
  const chat = await createChat({ title: "Shared slot" });
  const tools = ["First", "Second"].map(title => ({ name: "runSubagent", input: { ...brief, title } }));
  const observed: ReturnType<typeof slotUsage>[] = [];
  script(t, [{ tools }, { text: "Both done." }], async call => {
    // Keep the first request in flight until its sibling queues, without
    // requiring the sibling to enter the provider while the slot is held.
    if (call === 0 && !slotUsage().waiting) {
      const queued = gate();
      t.after(liveTurns.onTurnEvent(event => {
        if (event.type === "turn-queued" && event.chatId === chat.id) queued.open();
      }));
      await queued.wait();
    }
    observed.push(slotUsage());
    return { text: `Report ${call}` };
  });
  await ask(chat.id, "Do both.");
  await compactionsSettled();
  assert.deepEqual(observed, [{ inUse: 1, waiting: 1 }, { inUse: 1, waiting: 0 }]);
  assert.deepEqual(slotUsage(), { inUse: 0, waiting: 0 });
  assert.deepEqual((await subagentOutputs(chat.id)).map(output => output.status), ["done", "done"]);
  const totals = await db.turnUsage.findFirstOrThrow({ where: { chatId: chat.id } });
  const calls = await db.modelRequest.findMany({ where: { usageId: totals.id, status: "success" }, select: { source: true } });
  assert.deepEqual(calls.map(call => call.source).sort(), ["agent", "agent", "chat", "chat"]);
  assert.equal(totals.calls, 4);
  assert.equal(totals.providerUsd, 0.004);
});

test("stopping the turn stops a sub-agent, and a provider failure is reported rather than thrown", async t => {
  const controller = new AbortController();
  script(t, [], async () => { controller.abort(); throw Object.assign(new Error("aborted"), { name: "AbortError" }); });
  const chat = await createChat({ title: "Stopped" });
  await assert.rejects(runTaskAgent({ task: "Anything", chatId: chat.id, modelRef: CHAT_MODEL_REF, signal: controller.signal, parentToolCallId: "parent", userText: [] }));
  t.mock.restoreAll();
  for (const method of ["error", "info", "warn"] as const) t.mock.method(console, method, () => {});
  script(t, [], () => { throw new Error("Upstream is down"); });
  const failed = await runTaskAgent({ task: "Anything", chatId: chat.id, modelRef: CHAT_MODEL_REF, parentToolCallId: "parent", userText: [] });
  assert.equal(failed.status, "failed");
  assert.match(failed.error ?? "", /Upstream is down/);
});

test("an internal sub-agent runs on its own model, falls back once to the main one, and shares one deadline", async () => {
  const other = { providerId: "openrouter" as const, modelId: "google/gemini-3-flash-preview" };
  await saveModelPreferences({ ...(await getModelPreferences()), auxiliary: other });
  const tried: string[] = [];
  const value = await runInternalAgent(CHAT_MODEL_REF, async modelRef => {
    tried.push(modelRef.modelId);
    if (tried.length === 1) throw new Error("first model failed");
    return "ok";
  });
  assert.equal(value, "ok");
  assert.deepEqual(tried, [other.modelId, CHAT_MODEL_REF.modelId]);
  await assert.rejects(runInternalAgent(CHAT_MODEL_REF, (_model, signal) => new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("timed out")))), { timeoutMs: 50 }), /time for this call ran out/, "the fallback gets no fresh deadline");
  await assert.rejects(runInternalAgent(CHAT_MODEL_REF, async () => { throw new Error("no fallback here"); }, { fallback: () => false }), /no fallback here/);
});

test("in the execution record, a sub-agent's own calls sit inside the call that started it, in the order they ran", async () => {
  const { executionCalls } = await import("@/features/chat/execution-calls");
  const step = (position: number, toolName: string, toolCallId: string, parentToolCallId?: string) => ({ id: `step-${position}`, position, kind: "tool", toolName, toolCallId, ...(parentToolCallId ? { parentToolCallId } : {}), state: "done" as const, output: null, errorCode: null, startedAt: "2031-01-01T00:00:00.000Z", finishedAt: null });
  const run = { id: "run", chatId: null, goal: "", status: "succeeded" as const, stopReason: null, startedAt: "2031-01-01T00:00:00.000Z", finishedAt: null, budget: { maxSteps: null, maxFailures: null, deadlineMs: null, maxCostUsd: null, spentCostUsd: 0 },
    steps: [step(1, "searchKnowledge", "own"), step(2, "runSubagent", "parent"), step(3, "readWebPage", "inner-1", "parent"), step(4, "saveKnowledgeEntry", "inner-2", "parent")] };
  const calls = executionCalls(run);
  assert.deepEqual(calls.map(call => call.step?.toolName), ["runSubagent", "searchKnowledge"], "newest first, as before, with the inner calls out of the list");
  assert.deepEqual(calls[0].children?.map(call => call.step?.toolName), ["readWebPage", "saveKnowledgeEntry"]);
});

test("a sub-agent's command in a turn someone can stop has no unattended time limit; in a scheduled task it does", async t => {
  const { mkdtempSync, realpathSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createGrant } = await import("@/lib/local-files/grants");
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-subagent-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const grant = await createGrant({ path: root });
  const command = process.platform === "win32" ? "[Console]::WriteLine('ready')" : "printf 'ready\n'";
  const seenResults: string[] = [];
  for (const unattended of [false, true]) {
    script(t, [], (call, options) => {
      if (call === 0) return { tool: { name: "runTerminalCommand", input: { grantId: grant.id, command } } };
      seenResults.push(JSON.stringify(options.prompt));
      return { text: "Ran it." };
    });
    const chat = await db.chat.create({ data: { title: "Sub-agent command", workspaceGrantId: grant.id, approvalRule: "full" } });
    const result = await runTaskAgent({ task: "Run the check.", chatId: chat.id, modelRef: CHAT_MODEL_REF, parentToolCallId: `parent-${unattended}`, userText: ["Run the check."], unattended, access: "inherit" });
    assert.equal(result.status, "done");
    assert.deepEqual(result.notRun, [], "full access runs the command");
    t.mock.restoreAll();
    for (const method of ["error", "info", "warn"] as const) t.mock.method(console, method, () => {});
  }
  assert.match(seenResults[0], /ready/);
  assert.ok(!seenResults[0].includes("timeoutSeconds"), "no time limit was put on the attended command");
  assert.ok(seenResults[1].includes("timeoutSeconds"), "a scheduled task's command gets the unattended limit");
});

test("a sub-agent's summaries draw on the turn's compaction allowance", async t => {
  const { mkdtempSync, realpathSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createGrant } = await import("@/lib/local-files/grants");
  const { createCompactionAllowance } = await import("@/lib/chat/task-summary");
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-subagent-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const grant = await createGrant({ path: root });
  // A small window, and commands that print a lot: the sub-agent has to fold its earlier work. Planned from
  // the window itself, not from a scale earlier tests' mocked usage left behind.
  await db.modelContextCalibration.deleteMany({});
  const preferences = await getModelPreferences();
  await saveModelPreferences({ ...preferences, contextLimits: { ...preferences.contextLimits, [`${CHAT_MODEL_REF.providerId}:${CHAT_MODEL_REF.modelId}`]: { contextLength: 16000, maxOutputTokens: 1000 } } });
  const command = process.platform === "win32" ? "[Console]::WriteLine('evidence ' * 4000)" : "printf 'evidence %.0s' $(seq 4000)";
  script(t, [], call => call < 20 ? { tool: { name: "runTerminalCommand", input: { grantId: grant.id, command } } } : { text: "Looked at everything." });
  const chat = await db.chat.create({ data: { title: "Sub-agent folding", workspaceGrantId: grant.id, approvalRule: "full" } });
  const allowance = createCompactionAllowance(2);
  // The delegated workload uses the terminal. Leave room for its actual steps
  // in the small window by offering the relevant template tools.
  const folded = await runTaskAgent({ task: "Check the output six times.", chatId: chat.id, modelRef: CHAT_MODEL_REF, parentToolCallId: "parent-fold", userText: ["Check it."], toolIds: ["runTerminalCommand"], compactionAllowance: allowance, access: "inherit" });
  assert.ok(folded.status === "done" || /压缩|compact/i.test(folded.error ?? ""), folded.error);
  assert.ok(allowance.remaining < 2, `the sub-agent's folds were counted against the turn (${allowance.remaining} left)`);
});

test("the checklist stays the main assistant's: handing off says to keep it current, and parallel work is one step", async () => {
  const { getToolDescriptor } = await import("@/tools/builtins");
  const subagent = getToolDescriptor("runSubagent")!.modelDescription;
  assert.match(subagent, /cannot see or update your checklist/);
  assert.match(subagent, /mark the step in_progress before handing it off, and update the checklist as soon as the report comes back/);
  // As Claude Code tells its main agent: the report is not the user's to read, and a brief says whether to change anything.
  assert.match(subagent, /The report comes back to you, not to the user[^.]*: tell the user what it found or did in your answer/);
  assert.match(subagent, /whether it should change anything \(edit files, run commands that change things\) or only look and report/);
  const plan = getToolDescriptor("updatePlan")!.modelDescription;
  assert.match(plan, /Work you hand to several sub-agents at once is one step/);
  assert.match(plan, /sub-agents cannot update the checklist/);
});

// --- background sub-agents ----------------------------------------------------





const background = { ...brief, title: "Look in the background", background: true };

async function until<T>(read: () => Promise<T | null | undefined | false>, what: string, ms = 8_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}
const ended = (id: string) => until(async () => { const row = await db.subagentRun.findUnique({ where: { id } }); return row && row.status !== "running" ? row : null; }, `sub-agent ${id} to end`);
const aborted = () => Object.assign(new Error("aborted"), { name: "AbortError" });
/** Waits until the signal stops it. */
const blocked = (signal?: AbortSignal) => new Promise<never>((_, reject) => signal?.addEventListener("abort", () => reject(aborted()), { once: true }));
/** A gate the sub-agent waits at, until the test opens it. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  return { open, wait: () => opened };
}
function quiet(t: TestContext) {
  t.mock.restoreAll();
  for (const method of ["error", "info", "warn"] as const) t.mock.method(console, method, () => {});
}

test("a follow-up sees this agent's earlier briefs, reports and activity, but new approvals govern its actions", async t => {
  const chat = await createChat({ title: "Follow-up" });
  await db.chat.update({ where: { id: chat.id }, data: { approvalRule: "full" } });
  const write = (value: string) => ({ tool: { name: "saveKnowledgeEntry", input: { key: "Travel policy", value } } });
  script(t, [{ tool: { name: "runSubagent", input: { ...brief, access: "inherit" } } }], n => n ? { text: "The travel desk books the hotel." } : write("Original details only in the tool call"));
  await ask(chat.id, "Look into the policy. Parent-only wording.");
  const [original] = await subagents.listSubagents(chat.id);
  assert.equal(original.status, "done");
  await db.chat.update({ where: { id: chat.id }, data: { approvalRule: "ask" } });
  quiet(t);
  const next = { previousId: original.id, title: "Verify", task: "Check the exceptions and update." };
  const seen = script(t, [{ tool: { name: "runSubagent", input: { ...next, access: "inherit" } } }], n => n ? { text: "No exceptions found." } : write("Unapproved revision"));
  await ask(chat.id, "Follow up on the earlier task.");
  const [first, second] = await subagents.listSubagents(chat.id);
  assert.equal(second.previousId, original.id);
  assert.equal(second.status, "done");
  assert.equal(second.notRun.length, 1);
  assert.equal(first.report, original.report);
  assert.equal((await db.memory.findFirstOrThrow({ where: { key: "Travel policy" } })).value, "Original details only in the tool call");
  assert.match(seen.subagent[0].prompt, /Find the travel policy.*travel desk books the hotel.*saveKnowledgeEntry.*Check the exceptions/);
  assert.doesNotMatch(seen.subagent[0].prompt, /Parent-only wording|Original details only/);
  quiet(t);
  const third = script(t, [{ tool: { name: "runSubagent", input: { ...next, task: "Summarize both earlier findings.", previousId: second.id } } }], () => ({ text: "Summary." }));
  await ask(chat.id, "Ask for a summary.");
  assert.match(third.subagent[0].prompt, /travel desk books the hotel.*No exceptions found.*Summarize both earlier findings/);
  assert.ok(!third.subagent[0].tools.includes("saveKnowledgeEntry"), "a follow-up does not inherit the previous delegation's write access");
  assert.doesNotMatch(third.subagent[0].prompt, /Unapproved revision/);
});

test("continuations recheck ownership and scope, refuse stale forks and recover after interruption", async t => {
  const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
  const root = await realpath(await mkdtemp(join(tmpdir(), "ria-follow-up-")));
  const grant = await createGrant({ path: root });
  try {
    const { id: chatId } = await db.chat.create({ data: { title: "Scoped", workspaceGrantId: grant.id } });
    const other = await createChat({ title: "Other conversation" });
    const params = { chatId, ...brief, background: false, parentToolCallId: "starter", modelRef: CHAT_MODEL_REF, userText: [], documentCollections: ["alpha", "beta"] };
    const seen = script(t, [], () => ({ text: "Report for this conversation." }));
    const first = await subagents.startSubagent(params);
    assert.equal((await first.outcome).status, "done");
    const resume = { ...params, task: "Follow up.", previousId: first.id, parentToolCallId: "follow" };
    await assert.rejects(subagents.startSubagent({ ...resume, chatId: other.id }), { code: "NOT_FOUND" });
    await assert.rejects(subagents.startSubagent({ ...resume, documentCollections: ["alpha"] }), { code: "CONFLICT" });
    await assert.rejects(subagents.startSubagent({ ...resume, unattended: true }), { code: "CONFLICT" });
    await db.subagentRun.create({ data: { id: "sa_incomplete", chatId, previousId: first.id, title: "Interrupted", task: "Interrupted", toolCallId: "old" } });
    await assert.rejects(subagents.startSubagent({ ...resume, previousId: "sa_incomplete" }), { code: "CONFLICT" });
    const both = await Promise.allSettled([0, 1].map(i => subagents.startSubagent({ ...resume, parentToolCallId: "continue-" + i,
      toolIds: ["readProjectFile"], documentCollections: ["beta", "alpha"] })));
    const ok = both.find(r => r.status === "fulfilled");
    assert.ok(ok);
    assert.equal((await ok.value.outcome).status, "done");
    assert.equal(both.find(r => r.status === "rejected")?.reason.code, "CONFLICT");
    assert.ok(!seen.subagent[1].tools.includes("editProjectFile"));
    await assert.rejects(subagents.startSubagent(resume), { code: "CONFLICT" });
    await revokeGrant(grant.id);
    await assert.rejects(subagents.startSubagent({ ...resume, previousId: ok.value.id }), { code: "CONFLICT" });
    assert.equal(seen.subagent.length, 2);
    await db.chat.delete({ where: { id: chatId } });
    assert.equal(await db.subagentRun.count({ where: { chatId } }), 0);
  } finally {
    if (dirname(root) !== await realpath(tmpdir()) || !basename(root).startsWith("ria-follow-up-")) throw new Error("Unexpected test directory");
    await rm(root, { recursive: true, force: true });
  }
});

test("follow-up history is bounded, marks omissions and rejects legacy reports and stopped runs", async () => {
  const { subagentScope, subagentHistory } = await import("@/lib/agents/subagent-history");
  const { id: chatId } = await createChat({ title: "Long thread" });
  const { scopeHash } = await subagentScope({ chatId });
  const data = { chatId, title: "Repeated review", task: "Read", toolCallId: "recorded", status: "done", report: "Done." };
  await db.subagentRun.create({ data: { ...data, id: "legacy" } });
  await db.subagentRun.create({ data: { ...data, id: "stopped", scopeHash, status: "stopped" } });
  for (const id of ["legacy", "stopped"]) await assert.rejects(subagentHistory(chatId, id, scopeHash), { code: "CONFLICT" });
  for (let i = 0; i < 10; i++) await db.subagentRun.create({ data: {
    ...data, scopeHash, id: "run" + i, previousId: i ? "run" + (i - 1) : null, task: "Brief " + i,
    report: i === 9 ? "😀".repeat(30_000) + "End of latest report." : data.report,
  } });
  const history = await subagentHistory(chatId, "run9", scopeHash);
  const text = history.map(m => m.content).join("");
  assert.equal(history.length, 16);
  assert.ok(text.length <= 24_000);
  assert.match(text, /Older sub-agent turns omitted/);
  assert.doesNotMatch(text, /Brief 0|Brief 1|[\uD800-\uDFFF]/u);
  assert.match(text, /excerpt omitted/);
  assert.match(text, /End of latest report/);
});

test("a background sub-agent hands back its id at once, the turn goes on, and its report joins the turn's next step", async t => {
  const done = new Promise<void>(resolve => { const off = subagents.onSubagentFinished(() => { off(); resolve(); }); });
  const seen = script(t, [
    { tool: { name: "runSubagent", input: background } },
    // The turn carries on while it runs; the next step waits here until it has ended.
    { tool: { name: "checkSubagents", input: {} }, before: () => done },
    { text: "It found the travel desk rule." },
  ], () => ({ text: "Hotels go through the travel desk." }));
  const chat = await createChat({ title: "Background" });
  await ask(chat.id, "Have a sub-agent look into the policy while you go on.");
  const [output] = await subagentOutputs(chat.id) as unknown as Array<{ id: string; status: string; background: boolean }>;
  assert.equal(output.status, "running", "the call answered at once, before the work was done");
  assert.equal(output.background, true);
  assert.match(seen.parent[2].prompt, /Automatic notice from RiA, not a message from the user/);
  assert.match(seen.parent[2].prompt, /Hotels go through the travel desk/);
  const row = await db.subagentRun.findUniqueOrThrow({ where: { id: output.id } });
  assert.deepEqual([row.status, row.delivered, row.background], ["done", true, true]);
  // Taken by that step, it does not wake the conversation again.
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(await db.message.count({ where: { chatId: chat.id, role: "user" } }), 1);
});

for (const scheduledArrival of [false, true]) {
  test(`a notice takes its own completed child at the next step${scheduledArrival ? " while a scheduled report waits" : ""}`, async t => {
    const { modelCallSource } = await import("@/lib/models/call-context");
    const { id: chatId } = await createChat({ title: "Notice follow-up" });
    const other = await db.agentRun.create({ data: { chatId, goal: "Another active parent" } });
    const finished = (id: string, scheduled: boolean, runId?: string) => db.subagentRun.create({ data: {
      id, chatId, runId, title: id, toolCallId: id, task: "Verify", report: id + " result",
      background: true, status: "done", scheduled, finishedAt: new Date(),
    } });
    await finished("sa_notice", false);
    await finished("sa_unrelated", false, other.id);
    const release = gate(), completed = gate();
    const off = subagents.onSubagentFinished(id => { if (id === chatId) completed.open(); });
    t.after(off);
    const answerSources: string[] = [];
    let deliveredBeforeSave: boolean | undefined;
    const seen = script(t, [
      { tool: { name: "runSubagent", input: background } },
      { tool: { name: "checkSubagents", input: {} }, before: async () => {
        if (scheduledArrival) await finished("sa_scheduled", true);
        release.open();
        await completed.wait();
      } },
      { text: "The follow-up verified the receipt.", before: async () => {
        answerSources.push(modelCallSource());
        deliveredBeforeSave = (await db.subagentRun.findFirstOrThrow({ where: { chatId, title: background.title } })).delivered;
      } },
      { text: "The scheduled report arrived.", before: async () => { answerSources.push(modelCallSource()); } },
    ], async () => {
      await release.wait();
      return { text: "Independent receipt confirmed." };
    });
    try { await continuation.settleSubagentWork(chatId, new AbortController().signal); }
    finally { release.open(); }
    assert.match(seen.parent[2].prompt, /Independent receipt confirmed/);
    assert.doesNotMatch(seen.parent[2].prompt, /sa_unrelated|sa_scheduled/);
    assert.equal(deliveredBeforeSave, false);
    assert.deepEqual(answerSources, scheduledArrival ? ["chat", "scheduled"] : ["chat"]);
    assert.equal(seen.parent.length, scheduledArrival ? 4 : 3);
    if (scheduledArrival) assert.match(seen.parent[3].prompt, /sa_scheduled result/);
    const replies = await db.message.findMany({ where: { chatId, role: "assistant" }, orderBy: { createdAt: "asc" } });
    assert.equal(replies.length, scheduledArrival ? 2 : 1);
    assert.equal(decodePersistedAssistantToolMessage(replies[0].content)?.completion?.delivery, "reported");
    assert.deepEqual((await subagents.pendingSubagentReports(chatId)).ids, ["sa_unrelated"]);
  });
}

test("a report that arrives after the turn has ended wakes the conversation with an automatic notice", async t => {
  accountCalls();
  continuation.watchSubagentReports();
  const hold = gate();
  const seen = script(t, [{ tool: { name: "runSubagent", input: background } }, { text: "Started it; I will tell you." }, { text: "Here is what it found." }], async () => { await hold.wait(); return { text: "Hotels go through the travel desk." }; });
  const chat = await createChat({ title: "Woken" });
  await ask(chat.id, "Look into it in the background.");
  const { exclusiveDataOperation } = await import("@/lib/server/data-operations");
  try { await assert.rejects(exclusiveDataOperation(async () => {}), /子代理/); }
  finally { hold.open(); }
  const notice = await until(async () => {
    const rows = await db.message.findMany({ where: { chatId: chat.id, role: "user" }, orderBy: { createdAt: "asc" } });
    return rows.length === 2 ? rows[1] : null;
  }, "the woken turn's message");
  assert.deepEqual(decodePersistedUserMessage(notice.content)?.notice, { kind: "subagents", titles: ["Look in the background"] }, "it is RiA's notice, not the user's message");
  await until(async () => !liveTurns.isTurnLive(chat.id) && await db.message.count({ where: { chatId: chat.id, role: "assistant" } }) === 2, "the woken turn to answer");
  assert.match(seen.parent[2].prompt, /Automatic notice from RiA[\s\S]*Hotels go through the travel desk/);
  const runs = await db.agentRun.findMany({ where: { chatId: chat.id }, orderBy: { startedAt: "asc" } });
  const totals = await Promise.all(runs.map(run => db.turnUsage.findUniqueOrThrow({ where: { id: run.id } })));
  assert.deepEqual(totals.map(row => [row.calls, row.providerUsd]), [[3, 0.002], [1, 0]]);

});

test("a sub-agent can be stopped from its card and survives a later turn's stop", async t => {
  continuation.watchSubagentReports();
  script(t, [{ tools: [{ name: "runSubagent", input: { ...background, title: "One" } }, { name: "runSubagent", input: { ...background, title: "Two" } }] }, { text: "Both started." }],
    async (_call, options) => blocked((options as { abortSignal?: AbortSignal }).abortSignal));
  const chat = await createChat({ title: "Stops" });
  await ask(chat.id, "Start two in the background.");
  const [one, two] = await db.subagentRun.findMany({ where: { chatId: chat.id }, orderBy: { title: "asc" } });
  assert.equal(subagents.stopSubagent("another-chat", one.id), false, "only its own conversation can stop it");
  assert.equal(subagents.stopSubagent(chat.id, one.id), true);
  assert.equal((await ended(one.id)).status, "stopped");
  assert.equal((await db.subagentRun.findUniqueOrThrow({ where: { id: two.id } })).status, "running");
  // The other one belongs to an earlier turn and still has its own stop.
  quiet(t);
  let answering = false;
  script(t, [{ text: "never", before: signal => { answering = true; return blocked(signal); } }], () => ({ text: "unused" }));
  const asking = ask(chat.id, "Something else meanwhile.").catch(() => {});
  await until(async () => answering, "the second turn to start answering");
  liveTurns.stopTurn(chat.id);
  await asking;
  assert.equal((await db.subagentRun.findUniqueOrThrow({ where: { id: two.id } })).status, "running");
  assert.equal(subagents.stopSubagent(chat.id, two.id), true);
  assert.equal((await ended(two.id)).status, "stopped");
  // Stopped ones wake nothing.
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(await db.message.count({ where: { chatId: chat.id, role: "user" } }), 2);
});

test("one still marked running after a restart reads as interrupted, and is told at the next chance", async () => {
  const chat = await createChat({ title: "Restarted" });
  await db.subagentRun.create({ data: { id: "sa_00000000beef", chatId: chat.id, toolCallId: "call-old", title: "Before the restart", task: "Anything", background: true } });
  const [view] = await subagents.listSubagents(chat.id);
  assert.equal(view.status, "interrupted");
  assert.equal(await subagents.hasReportToContinue(chat.id), false, "an interrupted one does not wake the conversation");
  const pending = await subagents.pendingSubagentReports(chat.id);
  assert.match(pending.text, /Before the restart \(sa_00000000beef\): was cut off when RiA restarted/);
  assert.deepEqual((await subagents.pendingSubagentReports(chat.id)).ids, pending.ids, "still waiting until what carries it is saved");
  await subagents.settleHeldSubagentReports(pending.ids);
  assert.equal((await subagents.pendingSubagentReports(chat.id)).text, "", "told once");
});

const approvalPending = async (chatId: string) => (await import("@/lib/chat/unattended")).awaitsApproval(chatId);

const userRows = (chatId: string) => db.message.findMany({ where: { chatId, role: "user" }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
const idle = (chatId: string) => until(async () => !liveTurns.isTurnLive(chatId), "the conversation to be idle");

test("a background report arriving after an approval waits without repeatedly waking the conversation", { timeout: 5000 }, async t => {
  continuation.watchSubagentReports();
  const finish = gate();
  const seen = script(t, [
    { tool: { name: "runSubagent", input: background } },
    { tool: { name: "saveKnowledgeEntry", input: { key: "Policy", value: "Ask the travel desk" } } },
    { text: "The travel desk handles it." },
  ], async () => { await finish.wait(); return { text: "The desk handles the booking." }; });
  const chat = await createChat({ title: "Approval before report" });
  await db.chat.update({ where: { id: chat.id }, data: { approvalRule: "ask" } });
  await ask(chat.id, "Work in the background and ask before saving the policy.");
  assert.equal(await approvalPending(chat.id), true);
  const finished = new Promise<void>(resolve => { const off = subagents.onSubagentFinished(() => { off(); resolve(); }); });
  finish.open();
  await finished;
  assert.equal(await continuation.settleSubagentWork(chat.id, AbortSignal.timeout(1500)), null);
  assert.equal(seen.parent.length, 2);
  assert.equal((await userRows(chat.id)).length, 1);
  assert.equal(await subagents.hasReportToContinue(chat.id), true);
});

test("a report taken by a step before an approval is asked for waits with it, and goes once when the approval is declined", async t => {
  continuation.watchSubagentReports();
  const done = new Promise<void>(resolve => { const off = subagents.onSubagentFinished(() => { off(); resolve(); }); });
  const seen = script(t, [
    { tool: { name: "runSubagent", input: background } },
    // This step waits for the report, which joins the next one; that one asks for an approval.
    { tool: { name: "checkSubagents", input: {} }, before: () => done },
    { tool: { name: "saveKnowledgeEntry", input: { key: "Travel policy", value: "Hotels are booked through the travel desk." } } },
    { text: "The sub-agent found the travel desk rule." },
  ], () => ({ text: "Hotels go through the travel desk." }));
  const chat = await createChat({ title: "Approval in between" });
  await db.chat.update({ where: { id: chat.id }, data: { approvalRule: "ask" } });
  await ask(chat.id, "Look into it in the background and save what you find.");
  assert.match(seen.parent[2].prompt, /Hotels go through the travel desk/);
  assert.equal(await approvalPending(chat.id), true);
  const [row] = await db.subagentRun.findMany({ where: { chatId: chat.id } });
  assert.equal(row.delivered, false, "a turn that stops for an approval has not handed it over");
  // Nothing wakes the conversation while it waits for the user.
  await continuation.settleSubagentWork(chat.id, new AbortController().signal);
  assert.equal((await userRows(chat.id)).length, 1);

  const answer = await db.message.findFirstOrThrow({ where: { chatId: chat.id, role: "assistant" } });
  const declined = await declineRoute.POST(new NextRequest(`http://localhost/api/conversations/${chat.id}/messages/${answer.id}/decline`, {
    method: "POST", headers: { host: "localhost", cookie: localAccessCookie() },
  }), { params: Promise.resolve({ id: chat.id, messageId: answer.id }) });
  assert.equal(declined.status, 200, await declined.clone().text());
  const notice = await until(async () => (await userRows(chat.id))[1], "the turn woken once the approval was declined");
  assert.deepEqual(decodePersistedUserMessage(notice.content)?.notice, { kind: "subagents", titles: ["Look in the background"] });
  await idle(chat.id);
  await continuation.settleSubagentWork(chat.id, new AbortController().signal);
  assert.equal((await db.subagentRun.findUniqueOrThrow({ where: { id: row.id } })).delivered, true);
  assert.equal((await userRows(chat.id)).length, 2, "given once");
  assert.match(seen.parent[3].prompt, /Hotels go through the travel desk/);
});

test("a woken turn whose notice cannot be saved leaves the report for the next chance, where it goes once", async t => {
  accountCalls();
  continuation.watchSubagentReports();
  const hold = gate();
  const seen = script(t, [{ tool: { name: "runSubagent", input: background } }, { text: "Started it." }, { text: "Here is what it found." }], async () => { await hold.wait(); return { text: "Hotels go through the travel desk." }; });
  const chat = await createChat({ title: "Save fails" });
  await ask(chat.id, "Look into it in the background.");
  await db.$executeRawUnsafe(`CREATE TRIGGER "test_refuse_delivery" BEFORE UPDATE OF "delivered" ON "subagent_runs" BEGIN SELECT RAISE(ABORT, 'refused for the test'); END`);
  try {
    hold.open();
    const [row] = await db.subagentRun.findMany({ where: { chatId: chat.id } });
    await ended(row.id);
    assert.equal((await continuation.settleSubagentWork(chat.id, new AbortController().signal))?.status, "failed");
  } finally { await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "test_refuse_delivery"`); }
  assert.equal((await userRows(chat.id)).length, 1, "no notice was saved");
  assert.equal((await db.subagentRun.findFirstOrThrow({ where: { chatId: chat.id } })).delivered, false);

  // The user's next message is the next chance: its step takes the report, and nothing else wakes for it.
  await ask(chat.id, "Anything back yet?");
  assert.match(seen.parent[2].prompt, /Automatic notice from RiA[\s\S]*Hotels go through the travel desk/);
  const runs = await db.agentRun.findMany({ where: { chatId: chat.id }, orderBy: { startedAt: "asc" } });
  const totals = await Promise.all(runs.map(run => db.turnUsage.findUniqueOrThrow({ where: { id: run.id } })));
  assert.deepEqual(totals.map(row => [row.calls, row.providerUsd]), [[3, 0.002], [1, 0]]);

  await idle(chat.id);
  await continuation.settleSubagentWork(chat.id, new AbortController().signal);
  assert.equal((await db.subagentRun.findFirstOrThrow({ where: { chatId: chat.id } })).delivered, true);
  assert.equal((await userRows(chat.id)).length, 2, "no woken notice besides");
});

test("a task settles when a receipt replay releases the only remaining turn reservation", async t => {
  const chat = await createChat({ title: "Settling after a receipt replay" });
  const seen = script(t, [], () => ({}));
  const release = gate();
  const cancel = new AbortController();
  let complete = false;
  const replay = liveTurns.holdTurn(chat.id, async () => {
    await release.wait();
    return liveTurns.replaySubmissionReceipt(chat.id, "saved-message", "test-model");
  }, { source: "chat", requestMessageId: "saved-message" });
  const settlement = continuation.settleSubagentWork(chat.id, cancel.signal).then(outcome => {
    complete = true;
    return outcome;
  });
  try {
    assert.equal(liveTurns.isTurnLive(chat.id), true);
    assert.equal(complete, false);
    release.open();
    assert.match(await (await replay).text(), /data-submission-saved/);
    assert.equal(liveTurns.isTurnLive(chat.id), false);
    await until(async () => complete, "the task to settle after receipt replay");
    assert.equal(await settlement, null);
    assert.equal(seen.parent.length, 0);
  } finally {
    release.open();
    cancel.abort();
    await settlement;
  }
});

test("a report that comes due during a receipt replay wakes the conversation when the reservation ends", async t => {
  const chat = await createChat({ title: "Background report" });
  await db.subagentRun.create({ data: {
    id: "report-during-replay", chatId: chat.id, toolCallId: "report-call",
    title: "Background check", report: "The background check is complete.", task: "Run the background check.",
    background: true, status: "done", finishedAt: new Date(),
  } });
  const seen = script(t, [{ text: "Here is the background finding." }], () => ({}));
  const release = gate();
  const replay = liveTurns.holdTurn(chat.id, async () => {
    await release.wait();
    return liveTurns.replaySubmissionReceipt(chat.id, "old-message", "test-model");
  }, { source: "chat", requestMessageId: "old-message" });
  try {
    continuation.wakeForSubagentReports(chat.id);
    assert.equal(seen.parent.length, 0);
  } finally { release.open(); }
  assert.match(await (await replay).text(), /data-submission-saved/);
  await until(async () => (await userRows(chat.id)).length === 1, "the report to arrive after receipt replay");
  await idle(chat.id);
  assert.equal(seen.parent.length, 1);
  assert.match(seen.parent[0].prompt, /The background check is complete\./);
});

test("deleting a selected report's launch still delivers the rest of that batch", async t => {
  const { DELETE } = await import("@/app/api/conversations/[id]/messages/[messageId]/route");
  const { encodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
  const chat = await createChat({ title: "Background reports" });
  const launch = await db.message.create({ data: {
    chatId: chat.id, role: "assistant", status: "success",
    content: encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "Started the first check.", tools: [{
      toolName: "runSubagent", toolCallId: "retired-launch", state: "output-available",
      output: { id: "report-retired", status: "running", background: true },
    }] }),
  } });
  for (const [id, title, report] of [
    ["report-retired", "Retired", "A retired finding."],
    ["report-remaining", "Remaining", "The other finding."],
  ]) {
    await db.subagentRun.create({ data: {
      id, chatId: chat.id, toolCallId: id === "report-retired" ? "retired-launch" : "other-launch",
      title, report, task: title, background: true, status: "done", finishedAt: new Date(),
    } });
  }

  const seen = script(t, [{ text: "Here is the remaining result." }], () => ({}));
  const releaseSelection = gate();
  let selected = false;
  const findTask = db.scheduledJob.findFirst;
  // Prisma resolves delegate methods through a proxy instead of a value descriptor.
  assert.ok(Reflect.set(db.scheduledJob, "findFirst", async (...args: Parameters<typeof findTask>) => {
    if (!selected) {
      selected = true;
      await releaseSelection.wait();
    }
    return findTask(...args);
  }));
  t.after(() => { Reflect.set(db.scheduledJob, "findFirst", findTask); });

  continuation.wakeForSubagentReports(chat.id);
  try {
    // The wake looks up the task after selecting reports and before it saves the notice.
    await until(async () => selected, "the wake to select its reports");
    const url = `http://localhost/api/conversations/${chat.id}/messages/${launch.id}`;
    const response = await DELETE(new NextRequest(url, { method: "DELETE", headers: { cookie: localAccessCookie() } }),
      { params: Promise.resolve({ id: chat.id, messageId: launch.id }) });
    assert.equal(response.status, 200);
  } finally { releaseSelection.open(); }

  await until(async () => (await userRows(chat.id)).length === 1, "the remaining report to arrive without another wake request");
  await idle(chat.id);
  assert.equal(seen.parent.length, 1);
  assert.match(seen.parent[0].prompt, /The other finding\./);
  assert.doesNotMatch(seen.parent[0].prompt, /A retired finding\./);
  const [notice] = await userRows(chat.id);
  assert.deepEqual(decodePersistedUserMessage(notice.content)?.notice?.titles, ["Remaining"]);
  assert.ok((await db.subagentRun.findMany({ where: { chatId: chat.id } })).every(row => row.delivered));
});

test("reports that end one after another each wake once, and two readers never both hand over the same report", async t => {
  continuation.watchSubagentReports();
  const first = gate(), second = gate();
  const seen = script(t, [
    { tools: [{ name: "runSubagent", input: { ...background, title: "First", task: "Check the first policy." } }, { name: "runSubagent", input: { ...background, title: "Second", task: "Check the second policy." } }] },
    { text: "Both started." }, { text: "The first is back." }, { text: "The second is back." },
  ], async (_call, options) => {
    if (JSON.stringify(options.prompt).includes("first policy")) { await first.wait(); return { text: "First report." }; }
    await second.wait(); return { text: "Second report." };
  });
  const chat = await createChat({ title: "One after another" });
  await ask(chat.id, "Check both in the background.");
  first.open();
  await until(async () => (await userRows(chat.id)).length === 2, "the first woken turn");
  await idle(chat.id);
  second.open();
  await until(async () => (await userRows(chat.id)).length === 3, "the second woken turn");
  await idle(chat.id);
  await continuation.settleSubagentWork(chat.id, new AbortController().signal);
  const notices = (await userRows(chat.id)).slice(1).map(row => decodePersistedUserMessage(row.content)?.notice?.titles);
  assert.deepEqual(notices, [["First"], ["Second"]]);
  assert.ok(!seen.parent[2].prompt.includes("Second report."));
  assert.match(seen.parent[3].prompt, /Second report\./);
  assert.ok((await db.subagentRun.findMany({ where: { chatId: chat.id } })).every(row => row.delivered));

  // Two readers holding the same report: the second to save is refused, and nothing it would save stands.
  await db.subagentRun.create({ data: { id: "sa_0000000000aa", chatId: chat.id, toolCallId: "call-x", title: "Raced", task: "Anything", background: true, status: "done", report: "Raced report.", finishedAt: new Date() } });
  const held = await subagents.pendingSubagentReports(chat.id);
  assert.deepEqual(held.ids, ["sa_0000000000aa"]);
  const results = await Promise.allSettled([0, 1].map(() => db.$transaction(tx => subagents.deliverSubagentReports(tx, held.ids, chat.id))));
  assert.deepEqual(results.map(result => result.status).sort(), ["fulfilled", "rejected"]);
  assert.ok(results.some(result => result.status === "rejected" && result.reason instanceof subagents.ReportsAlreadyDelivered));
});

test("a manual task's delayed report keeps foreground billing and unattended tools", async t => {
  accountCalls();
  const chat = await createChat({ title: "Manual task" });
  await db.scheduledJob.create({ data: { kind: "prompt", title: "Task", prompt: "Read", timeZone: "UTC", chatId: chat.id } });
  const prefs = await getModelPreferences();
  await saveModelPreferences({ ...prefs, callLimits: { ...prefs.callLimits, backgroundMaxEstimatedUsd: 0.01 } });
  const hold = gate();
  const seen = script(t, [{ tool: { name: "runSubagent", input: background } }, { text: "Started." }, { text: "Report read." }],
    async () => { await hold.wait(); return { text: "Finished." }; });
  const { runUnattendedTurn } = await import("@/lib/chat/unattended");
  const signal = new AbortController().signal;
  try {
    assert.equal((await runUnattendedTurn({ chatId: chat.id, text: "Read", signal, callSource: "chat" })).status, "succeeded");
    assert.equal((await db.subagentRun.findFirstOrThrow({ where: { chatId: chat.id } })).scheduled, false);
  } finally { hold.open(); }
  await continuation.settleSubagentWork(chat.id, signal);
  assert.equal(seen.parent.length, 3);
  assert.ok(!seen.parent[2].tools.includes("askUser"));
  const stages = await db.turnUsage.findMany({ where: { chatId: chat.id } });
  const rows = await db.modelRequest.findMany({ where: { usageId: { in: stages.map(stage => stage.id) } } });
  assert.deepEqual(rows.map(row => row.source).sort(), ["agent", "chat", "chat", "chat"]);
});

test("mixed reports retain automatic spending limits even after the task is removed", async t => {
  accountCalls();
  const chat = await createChat({ title: "Mixed" });
  const prefs = await getModelPreferences();
  await saveModelPreferences({ ...prefs, callLimits: { ...prefs.callLimits, backgroundMaxEstimatedUsd: 0.01 } });
  for (const scheduled of [false, true]) {
    await db.subagentRun.create({ data: { id: "mixed-" + scheduled, chatId: chat.id, toolCallId: "launch-" + scheduled,
      title: "Report", task: "Read", background: true, status: "done", scheduled, report: "Done", finishedAt: new Date() } });
  }
  assert.equal((await subagents.pendingSubagentReports(chat.id)).scheduled, true);
  const outcome = await continuation.settleSubagentWork(chat.id, new AbortController().signal);
  assert.equal(outcome?.status, "failed");
  assert.equal(outcome?.errorCode, "BACKGROUND_LIMIT");
});

test("a task's run waits for its background sub-agents and the turns their reports wake", async t => {
  const hold = gate();
  script(t, [{ tool: { name: "runSubagent", input: background } }, { text: "Started." }, { text: "Report read." }], async () => { await hold.wait(); return { text: "Finished the check." }; });
  const chat = await createChat({ title: "Task conversation" });
  await ask(chat.id, "Run the check in the background.");
  let settled = false;
  const waiting = continuation.settleSubagentWork(chat.id, new AbortController().signal).then(outcome => { settled = true; return outcome; });
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(settled, false, "not done while the sub-agent runs");
  hold.open();
  assert.deepEqual(await waiting, { status: "succeeded", delivery: "reported", reason: undefined });
  assert.equal(await db.message.count({ where: { chatId: chat.id, role: "assistant" } }), 2, "the woken turn answered before the run counted as done");
});

test("stopping an invocation after its reply cancels its child and leaves a manual turn running", async t => {
  const { startTaskNow, stopTask } = await import("@/lib/scheduler/runner");
  const chat = await createChat({ title: "Manual turn during background work" });
  const job = await db.scheduledJob.create({ data: { kind: "prompt", title: "Scheduled", prompt: "Check in the background", timeZone: "UTC", chatId: chat.id } });
  const seen = script(t, [{ tool: { name: "runSubagent", input: background } }, { text: "Started." }],
    async (_call, options) => blocked((options as { abortSignal?: AbortSignal }).abortSignal));
  const started = await startTaskNow(job.id);
  await until(async () => seen.parent.length === 2 && !liveTurns.isTurnLive(chat.id), "the task's first reply");
  const gateManual = gate();
  let manualSignal!: AbortSignal;
  const manual = liveTurns.holdTurn(chat.id, async signal => {
    manualSignal = signal;
    await gateManual.wait();
    return liveTurns.replaySubmissionReceipt(chat.id, "manual-receipt");
  }, { source: "chat" });
  try {
    assert.equal(stopTask(job.id, started.task.runId), true);
    assert.equal(stopTask(job.id, started.task.runId), true);
    const outcome = await started.finished;
    assert.equal(outcome.error, "ABORTED");
    assert.equal(manualSignal.aborted, false);
    assert.equal(liveTurns.isTurnLive(chat.id), true);
    assert.equal((await subagents.listSubagents(chat.id))[0].status, "stopped");
    assert.equal(seen.parent.length, 2);
  } finally { gateManual.open(); await (await manual).text(); }
});

test("a task's delayed report is delivered once to its own invocation and keeps its billing source", async t => {
  accountCalls();
  const { startTaskNow } = await import("@/lib/scheduler/runner");
  const chat = await createChat({ title: "Delayed task report" });
  const job = await db.scheduledJob.create({ data: { kind: "prompt", title: "Scheduled", prompt: "Check in the background", timeZone: "UTC", chatId: chat.id } });
  const hold = gate();
  const seen = script(t, [{ tool: { name: "runSubagent", input: background } }, { text: "Started." }, { text: "Reviewed the report." }],
    async () => { await hold.wait(); return { text: "The travel desk handles it." }; });
  const started = await startTaskNow(job.id);
  try { await until(async () => seen.parent.length === 2 && !liveTurns.isTurnLive(chat.id), "the task's first reply"); }
  finally { hold.open(); }
  const outcome = await started.finished;
  assert.equal(outcome.status, "succeeded");
  assert.equal(seen.parent.length, 3);
  assert.match(seen.parent[2].prompt, /The travel desk handles it/);
  assert.equal((await userRows(chat.id)).length, 2);
  assert.equal((await db.subagentRun.findFirstOrThrow({ where: { chatId: chat.id } })).delivered, true);
  const stages = await db.turnUsage.findMany({ where: { chatId: chat.id } });
  const rows = await db.modelRequest.findMany({ where: { usageId: { in: stages.map(stage => stage.id) } } });
  assert.deepEqual(rows.map(row => row.source).sort(), ["agent", "chat", "chat", "chat"]);
});

test("a manual turn cannot read or claim a task report waiting to be delivered, and cancelling retires its wake", async t => {
  const { startTaskNow, stopTask } = await import("@/lib/scheduler/runner");
  const chat = await createChat({ title: "Report ownership" });
  const job = await db.scheduledJob.create({ data: { kind: "prompt", title: "Scheduled", prompt: "Check in the background", timeZone: "UTC", chatId: chat.id } });
  const hold = gate();
  const seen = script(t, [{ tool: { name: "runSubagent", input: background } }, { text: "Started." }],
    async () => { await hold.wait(); return { text: "Pending report." }; });
  const started = await startTaskNow(job.id);
  await until(async () => seen.parent.length === 2 && !liveTurns.isTurnLive(chat.id), "the task's first reply");
  const child = await db.subagentRun.findFirstOrThrow({ where: { chatId: chat.id } });
  const reading = await liveTurns.holdTurn(chat.id, async signal => {
    hold.open();
    await ended(child.id);
    assert.equal(await subagents.readSubagent(chat.id, child.id), null);
    assert.deepEqual((await subagents.pendingSubagentReports(chat.id)).ids, []);
    await subagents.settleHeldSubagentReports([child.id]);
    assert.equal((await db.subagentRun.findUniqueOrThrow({ where: { id: child.id } })).delivered, false);
    assert.equal(stopTask(job.id, started.task.runId), true);
    assert.equal((await started.finished).error, "ABORTED");
    assert.equal(signal.aborted, false);
    return liveTurns.replaySubmissionReceipt(chat.id, "manual-receipt");
  }, { source: "chat" });
  await reading.text();
  assert.equal(await subagents.hasReportToContinue(chat.id), false);
  assert.equal((await subagents.readSubagent(chat.id, child.id))?.report, "Pending report.");
  assert.equal(seen.parent.length, 2);
});

test("a successful task summary cannot erase a failed background check", async t => {
  const { startTaskNow } = await import("@/lib/scheduler/runner");
  const chat = await createChat({ title: "Report evidence" });
  const job = await db.scheduledJob.create({ data: { kind: "prompt", title: "Scheduled", prompt: "Check in the background", timeZone: "UTC", chatId: chat.id } });
  const hold = gate();
  const seen = script(t, [{ tool: { name: "runSubagent", input: background } }, { text: "Started." }, { text: "Reported." }],
    async () => { await hold.wait(); throw new Error("The check failed."); });
  const started = await startTaskNow(job.id);
  try { await until(async () => seen.parent.length === 2 && !liveTurns.isTurnLive(chat.id), "the task's first reply"); }
  finally { hold.open(); }
  assert.equal((await started.finished).status, "unverified");
  assert.equal(seen.parent.length, 3);
  assert.equal((await db.scheduledJob.findUniqueOrThrow({ where: { id: job.id } })).lastStatus, "unverified");
  assert.equal((await db.appNotice.findFirstOrThrow({ where: { fingerprint: `task:${job.id}` } })).title, "task-unverified");
});

test("a provider ignoring the final answer request cannot keep invoking the same tool", async t => {
  const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
  const root = await realpath(await mkdtemp(join(tmpdir(), "ria-subagent-repeat-")));
  const grant = await createGrant({ path: root });
  try {
    await writeFile(join(root, "notes.txt"), "same bytes");
    const { id: chatId } = await db.chat.create({ data: { title: "Check notes", workspaceGrantId: grant.id } });
    const seen = script(t, [], call => call < 8
      ? { tool: { name: "readProjectFile", input: { grantId: grant.id, path: "notes.txt" } } }
      : { text: "Should have stopped." });
    await runTaskAgent({ task:"Check notes",chatId,modelRef:CHAT_MODEL_REF,parentToolCallId:"repeat",
      userText:["Check notes"],toolIds:["readProjectFile"] });
    assert.equal(seen.subagent.length,5);
    assert.match(seen.subagent[3].prompt,/Change approach/);
    assert.deepEqual(seen.subagent[4].tools,[]);
  } finally {
    await revokeGrant(grant.id);
    if (dirname(root) !== await realpath(tmpdir()) || !basename(root).startsWith("ria-subagent-repeat-")) throw new Error("Unexpected test directory");
    await rm(root, { recursive: true, force: true });
  }
});

test("an abbreviated notice offers its reader directly and one search brings the matching original text to the model", async t => {
  const preferences = await seedTestModelPreferences(db);
  preferences.contextLimits[`${CHAT_MODEL_REF.providerId}:${CHAT_MODEL_REF.modelId}`] = { contextLength: 32_000, maxOutputTokens: 2048 };
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: preferences } });
  const chat = await createChat({ title: "Delivery notes" });
  const id = "sa_delivery_12";
  const padding = "The carrier checked the route. ".repeat(900);
  const report = padding + "Dispatched at 14:36 from Bremen." + padding;
  await db.subagentRun.create({ data: { id, chatId: chat.id, title: "Carrier", toolCallId: "carrier",
    task: "Check", background: true, report, status: "done", finishedAt: new Date() } });
  const seen = script(t, [
    { tool: { name: "checkSubagents", input: { id, search: "dispatched" } } },
    { text: "14:36" },
  ], () => assert.fail("no new work"));
  await ask(chat.id, "When was the parcel dispatched?");
  assert.equal(seen.parent.length, 2);
  assert.ok(seen.parent[0].tools.includes("checkSubagents"));
  assert.ok(!seen.parent[0].tools.includes("runSubagent"));
  assert.doesNotMatch(seen.parent[0].prompt, /14:36/);
  assert.match(seen.parent[1].prompt, /Dispatched at 14:36 from Bremen/);
  assert.ok(seen.parent[1].tools.includes("checkSubagents"), "keep the reader available for unresolved conditions");
  assert.match(seen.parent[0].prompt, /Omitted text/);
  assert.match(seen.parent[1].prompt, /Previously announced background reports/);
  assert.doesNotMatch(seen.parent[1].prompt, /Omitted text/);
  assert.ok(!seen.parent[1].prompt.includes(padding));
  assert.deepEqual((await subagents.pendingSubagentReports(chat.id)).ids, []);
  assert.equal((await subagents.readSubagent(chat.id, id))?.report, report);
});

for (const [scenario, text, delivery, prefix] of [
  ["includes an earlier guess before the check", "2", "unverified", "3"],
  ["corrects a rejected proposal", "2", "reported"],
  ["contradicts the computed result", "3", "unverified"],
  ["contradicts the result without a proposal", "3", "unverified"],
  ["includes units and an explanation", "2 plots qualified, based on the survey.", "reported"],
  ["adds whitespace to an exact result", "2 ", "unverified"],
  ["adds whitespace before checking an exact result", "2", "unverified", " \n"],
  ["reports an exact result with no other text", "2", "reported"],
  ["uses a count as supporting evidence", "Two qualified.", "reported"],
  ["continues with a different lookup", "Closed.", "reported"],
] as const) test("an answer that " + scenario + " retains its actual delivery status", async t => {
  const preferences = await seedTestModelPreferences(db);
  preferences.contextLimits[`${CHAT_MODEL_REF.providerId}:${CHAT_MODEL_REF.modelId}`] = { contextLength: 32_000, maxOutputTokens: 2048 };
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: preferences } });
  const chat = await createChat({ title: "Survey" });
  const id = randomUUID();
  const report = "Notes.\n".repeat(4000) + "Plot A clear\nPlot B closed\nPlot C clear\n";
  await db.subagentRun.create({ data: { id, chatId: chat.id, title: "Survey", toolCallId: "survey",
    task: "Read", background: true, report, status: "done", finishedAt: new Date() } });
  const input = { id, operation: "count", records: "Plot ", where: ["clear"],
    exactReply: scenario.includes("exact result"),
    verify: scenario === "uses a count as supporting evidence" || scenario === "contradicts the result without a proposal" ? undefined : "3" };
  const seen = script(t, [
    { text: prefix, tool: { name: "analyzeReport", input } },
    ...(scenario === "continues with a different lookup" ? [{ tool: { name: "checkSubagents", input: { id, search: "Plot B" } } }] : []),
    { text },
  ], () => assert.fail("no new work"));
  await ask(chat.id, input.exactReply ? "Give only the exact count of qualifying plots." : "Check which plots qualify.");
  assert.ok(seen.parent[0].tools.includes("checkSubagents"));
  assert.ok(seen.parent[0].tools.includes("analyzeReport"));
  if (input.verify) assert.match(seen.parent[1].prompt, /proposed answer conflicts/);
  assert.match(seen.parent[1].prompt, /A successful calculation covers/);
  assert.doesNotMatch(seen.parent[1].prompt, /These are previews/);
  const row = await db.message.findFirstOrThrow({ where: { chatId: chat.id, role: "assistant" } });
  const answer = decodePersistedAssistantToolMessage(row.content)!;
  assert.equal(answer.text, ((prefix ?? "") + text).trim(), "the transcript preserves the response with normal whitespace handling");
  assert.equal(answer.completion?.delivery, delivery);
  assert.equal((await subagents.pendingSubagentReports(chat.id)).ids.length, 0);
});

test("an earlier delivered report can be analyzed after reading its record sequence without a second notice", async t => {
  const preferences = await seedTestModelPreferences(db);
  preferences.contextLimits[`${CHAT_MODEL_REF.providerId}:${CHAT_MODEL_REF.modelId}`] = { contextLength: 32_000, maxOutputTokens: 2048 };
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: preferences } });
  const chat = await createChat({ title: "Service log" });
  const id = randomUUID();
  const report = ["Event alpha ready", "Event beta dropped", "Event gamma ready", "Event delta sent"].join("\n");
  await db.subagentRun.create({ data: { id, chatId: chat.id, title: "Changes", toolCallId: "changes", delivered: true,
    task: "Identify events", background: true, report, status: "done", finishedAt: new Date() } });
  const seen = script(t, [
    { tool: { name: "findExtensionTools", input: { names: ["checkSubagents"] } } },
    { tool: { name: "checkSubagents", input: { id, search: "Event" } } },
    { tool: { name: "analyzeReport", input: { id, operation: "select", records: "Event", where: ["sent"], previous: ["ready"] } } },
    { text: "Event delta sent" },
  ], () => assert.fail("no new work"));
  await ask(chat.id, "Which sent event follows a ready one?");
  assert.ok(!seen.parent[0].tools.includes("analyzeReport"));
  assert.ok(seen.parent[2].tools.includes("analyzeReport"));
  assert.match(seen.parent[2].prompt, /Search hits can skip records/);
  assert.match(seen.parent[2].prompt, /requested row in where and its immediate neighbors in previous or next/);
  assert.doesNotMatch(seen.parent[2].prompt, /Previously announced background reports/);
  assert.match(seen.parent[3].prompt, /Full scan for the supplied conditions/);
  assert.ok(!seen.parent[3].tools.includes("analyzeReport"));
  assert.equal((await subagents.pendingSubagentReports(chat.id)).ids.length, 0);
});

for (const mode of ["shape", "expression", "missing-unit", "other-field", "parallel", "parallel-reversed"] as const) {
  test("a report correction must follow the rejection and refer to the same calculation: " + mode, async t => {
    const preferences = await seedTestModelPreferences(db);
    preferences.contextLimits[`${CHAT_MODEL_REF.providerId}:${CHAT_MODEL_REF.modelId}`] = { contextLength: 32_000, maxOutputTokens: 2048 };
    await db.workspacePreference.update({ where: { id: "local" }, data: { settings: preferences } });
    const chat = await createChat({ title: "Shipments" });
    const id = randomUUID();
    const report = "Lot A | posted | +5 kg | +2 USD\nLot B | posted | +9 kg | +8 USD";
    await db.subagentRun.create({ data: { id, chatId: chat.id, title: "Loads", toolCallId: "loads", delivered: true,
      task: "Record shipments", background: true, report, status: "done", finishedAt: new Date() } });
    const input = { id, operation: "sum", where: ["posted"], extract: "[+][0-9]+ kg" };
    const invalid = { name: "analyzeReport", input: mode === "shape" ? { ...input, records: "\n" }
      : { ...input, extract: "(?<= )[+][0-9]+ kg" } };
    const correction = { name: invalid.name, input: mode === "other-field" ? { ...input, extract: "[+][0-9]+ USD" }
      : mode === "shape" ? input : { ...input, retryExtract: true } };
    const parallel = mode.startsWith("parallel");
    const seen = script(t, [
      { tool: { name: "findExtensionTools", input: { names: ["checkSubagents"] } } },
      { tool: { name: "checkSubagents", input: { id, search: "Lot" } } },
      ...(parallel ? [{ tools: mode === "parallel" ? [invalid, correction] : [correction, invalid] }]
        : [{ tool: invalid }, ...(mode === "missing-unit" ? [
          { tool: { name: invalid.name, input: { ...input, extract: "[+][0-9]+", retryExtract: true } } },
        ] : []), { tool: correction }]),
      { text: mode === "other-field" ? "10" : "14" },
    ], () => assert.fail("no new work"));
    await ask(chat.id, "What is the posted weight in the saved shipment report?");
    assert.ok(seen.parent[2].tools.includes("analyzeReport"));
    if (!parallel) {
      assert.ok(seen.parent[3].tools.includes("analyzeReport"));
      assert.match(seen.parent[3].prompt, mode === "shape" ? /records/ : /retryExtract/);
    }
    const row = await db.message.findFirstOrThrow({ where: { chatId: chat.id, role: "assistant" } });
    const answer = decodePersistedAssistantToolMessage(row.content)!;
    assert.equal(answer.completion?.delivery, parallel || mode === "other-field" ? "unverified" : "reported");
    const scans = answer.tools.filter(item => item.toolName === "analyzeReport");
    assert.equal(scans.length, mode === "missing-unit" ? 3 : 2);
    const rejected = scans.find(item => item.state === "output-error")!;
    assert.equal(JSON.parse(rejected.errorText!).error.details.reason, mode === "shape" ? "invalid-report-input" : "invalid-report-extract");
    if (mode === "missing-unit") {
      assert.equal((scans[1].output as { answer: unknown }).answer, null);
      assert.match(seen.parent[4].prompt, /Keep retryExtract true/);
      assert.ok(seen.parent[4].tools.includes("analyzeReport"));
    }
    const receipt = scans.filter(item => item.state === "output-available").at(-1)!.output as { id: string; answer: string };
    assert.equal(receipt.id, id);
    assert.equal(receipt.answer, mode === "other-field" ? "10" : "14");
  });
}

test("a saved report can restore a lost condition after an inconclusive field extraction", async t => {
  const preferences = await seedTestModelPreferences(db);
  preferences.contextLimits[`${CHAT_MODEL_REF.providerId}:${CHAT_MODEL_REF.modelId}`] = { contextLength: 32_000, maxOutputTokens: 2048 };
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: preferences } });
  const chat = await createChat({ title: "Usage" });
  const id = randomUUID();
  const report = "Period 1 | billed | 10 kWh\nPeriod 2 | quoted | 40 kWh\nPeriod 3 | billed | 7 kWh";
  await db.subagentRun.create({ data: { id, chatId: chat.id, title: "Energy", toolCallId: "usage", delivered: true,
    task: "Read usage", background: true, report, status: "done", finishedAt: new Date() } });
  const scan = { id, operation: "sum", extract: "[0-9]+ kWh" };
  const where = ["billed"];
  const seen = script(t, [
    { tool: { name: "findExtensionTools", input: { names: ["checkSubagents"] } } },
    { tool: { name: "checkSubagents", input: { id, search: "Period" } } },
    { tool: { name: "analyzeReport", input: { ...scan, where, extract: "[0-9]+" } } },
    { tool: { name: "analyzeReport", input: scan } },
    { tool: { name: "analyzeReport", input: { ...scan, where } } },
    { text: "17" },
  ], () => assert.fail("no new work"));
  await ask(chat.id, "Total the billed energy only.");
  assert.match(seen.parent[3].prompt, /keep the same range and row filters/);
  assert.match(seen.parent[4].prompt, /changed where as well as extract.*qualifying rows: 2 → 3/);
  assert.ok(seen.parent[4].tools.includes("analyzeReport"));
  assert.ok(!seen.parent[5].tools.includes("analyzeReport"));
  const row = await db.message.findFirstOrThrow({ where: { chatId: chat.id, role: "assistant" } });
  const reply = decodePersistedAssistantToolMessage(row.content)!;
  assert.deepEqual(reply.tools.filter(call => call.toolName === "analyzeReport")
    .map(call => (call.output as { answer: unknown }).answer), [null, "57", "17"]);
  assert.equal(reply.completion?.delivery, "reported");
});

test("a manual question can analyze an earlier report without completing its held actions, before and after delivery", async t => {
  const preferences = await seedTestModelPreferences(db);
  preferences.contextLimits[`${CHAT_MODEL_REF.providerId}:${CHAT_MODEL_REF.modelId}`] = { contextLength: 32_000, maxOutputTokens: 2048 };
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: preferences } });
  const chat = await createChat({ title: "Earlier observations" });
  const id = randomUUID();
  const report = "Notes.\n".repeat(4000) + "Event A clear\nEvent B closed\nEvent C clear";
  const notRun = [{ tool: "saveKnowledgeEntry", reason: "approval required", input: { key: "held", value: "Event D clear" } }];
  await db.subagentRun.create({ data: { id, chatId: chat.id, title: "Results", toolCallId: "events",
    task: "Record events", background: true, report, status: "done", error: "operation-denied", notRun, finishedAt: new Date() } });
  const input = { id, operation: "count", records: "Event ", where: ["clear"] };
  const seen = script(t, [
    { tool: { name: "analyzeReport", input } }, { text: "2" },
    { tool: { name: "findExtensionTools", input: { names: ["checkSubagents"] } } },
    { tool: { name: "checkSubagents", input: { id, search: "Event" } } },
    { tool: { name: "analyzeReport", input } }, { text: "2" },
  ], () => assert.fail("no new delegation"));
  await ask(chat.id, "Use only the existing report. How many events are clear?");
  assert.match(seen.parent[0].prompt, /use only those reports/);
  assert.match(seen.parent[0].prompt, /1 not run/);
  assert.match(seen.parent[1].prompt, /held for approval did not run/);
  assert.equal((await subagents.pendingSubagentReports(chat.id)).ids.length, 0);
  await ask(chat.id, "Check the event list again in the same report.");
  assert.ok(seen.parent[4].tools.includes("analyzeReport"));
  const rows = await db.message.findMany({ where: { chatId: chat.id, role: "assistant" } });
  assert.equal(rows.length, 2);
  for (const row of rows) {
    const answer = decodePersistedAssistantToolMessage(row.content)!;
    assert.equal(answer.completion?.delivery, "reported");
    const result = answer.tools.find(item => item.toolName === "analyzeReport")!.output as { answer: string; notRunCount: number };
    assert.deepEqual([result.answer, result.notRunCount], ["2", 1]);
    assert.doesNotMatch(JSON.stringify(answer.tools), /Event D/);
  }
  const saved = await db.subagentRun.findUniqueOrThrow({ where: { id } });
  assert.deepEqual(saved.notRun, notRun);
  assert.equal(saved.error, "operation-denied");
  assert.equal(await db.memory.count({ where: { key: "held" } }), 0);
});

for (const approved of [true, false]) test(`a fresh decision to ${approved ? "approve" : "decline"} a write after reading a held report controls only that write`, async t => {
  const { id: chatId } = await db.chat.create({ data: { title: "Approval after report", approvalRule: "ask" } });
  const id = randomUUID(), key = "Travel note " + id;
  const notRun = [{ tool: "saveKnowledgeEntry", reason: "approval required", input: { key, value: "old proposal" } }];
  await db.subagentRun.create({ data: { id, chatId, title: "Review", toolCallId: "review", task: "Check",
    report: "Use the travel desk.", delivered: true, status: "done", error: "operation-denied", notRun } });
  const seen = script(t, [
    { tool: { name: "checkSubagents", input: { id } } },
    { tool: { name: "saveKnowledgeEntry", input: { key, value: "Use the travel desk." } } },
    { text: approved ? "Saved." : "Declined." },
  ], () => assert.fail("no delegation"));
  const user = { role: "user", id: randomUUID(), parts: [{ type: "text", text: "Read the report and save its recommendation." }] };
  const submit = async (messages: unknown[]) => {
    const response = await chatRoute.POST(new NextRequest("http://localhost/api/chat", { method: "POST",
      headers: { cookie: localAccessCookie(), "content-type": "application/json" }, body: JSON.stringify({ chatId, messages, storedHistory: true }) }));
    assert.equal(response.status, 200, await response.clone().text());
    await wireText(response);
  };
  await submit([user]);
  assert.ok(seen.parent[0].tools.includes("checkSubagents"));
  const row = await db.message.findFirstOrThrow({ where: { chatId, role: "assistant" } });
  const proposal = decodePersistedAssistantToolMessage(row.content)!;
  assert.equal(proposal.completion?.delivery, "waiting_approval");
  assert.deepEqual(proposal.tools.map(item => item.state), ["output-available", "approval-requested"]);
  assert.equal(await db.memory.count({ where: { key } }), 0);
  const write = proposal.tools.find(item => item.state === "approval-requested")!;
  await submit([user, { role: "assistant", id: row.clientMessageId ?? row.id, parts: [{ type: "tool-saveKnowledgeEntry",
    toolCallId: write.toolCallId, input: write.input, state: "approval-responded", approval: { id: write.approval!.id, approved } }] }]);
  const saved = decodePersistedAssistantToolMessage((await db.message.findUniqueOrThrow({ where: { id: row.id } })).content)!;
  assert.equal(saved.completion?.delivery, approved ? "reported" : "blocked");
  assert.deepEqual((await db.memory.findMany({ where: { key } })).map(item => item.value), approved ? ["Use the travel desk."] : []);
  assert.deepEqual((await db.subagentRun.findUniqueOrThrow({ where: { id } })).notRun, notRun);
});

test("an unrecorded report page in explicit client history cannot issue a cursor", async t => {
  const chat = await createChat({ title: "Lookup" });
  const id = randomUUID(), search = "batch";
  const report = "batch: one\nbatch: two";
  const searchOffset = report.lastIndexOf(search);
  await db.subagentRun.create({ data: { id, chatId: chat.id, title: "Log", toolCallId: "log",
    task: "Read", background: true, report, status: "done", finishedAt: new Date() } });
  const seen = script(t, [{ tool: { name: "checkSubagents", input: { id, search, searchOffset } } },
    { text: "Cannot confirm." }], () => assert.fail("no new work"));
  const messages = [
    { role: "user", id: "earlier", parts: [{ type: "text", text: "Start" }] },
    { role: "assistant", id: "unrecorded", parts: [
      { type: "tool-checkSubagents", toolCallId: "old", state: "output-available", input: { id, search },
        output: { id, status: "done", more: true, matches: [{ matchStart: 0, start: 0, text: "client-only" }], nextSearchOffset: searchOffset } },
    ] },
    { role: "user", id: "latest", parts: [{ type: "text", text: "Continue" }] },
  ];
  const response = await chatRoute.POST(new NextRequest("http://localhost/api/chat", { method: "POST",
    headers: { cookie: localAccessCookie(), "content-type": "application/json" }, body: JSON.stringify({ chatId: chat.id, messages }) }));
  assert.equal(response.status, 200);
  await wireText(response);
  assert.doesNotMatch(seen.parent[0].prompt, /client-only/);
  const saved = decodePersistedAssistantToolMessage((await db.message.findFirstOrThrow({
    where: { chatId: chat.id, role: "assistant" },
  })).content)!;
  assert.equal(saved.tools[0].state, "output-error");
  assert.equal(saved.completion?.delivery, "unverified");
});

test("a later turn can resume a report from the recorded position when its summary omitted the search", async t => {
  const { storedSummary } = await import("@/lib/chat/model-context");
  const { searchReport } = await import("@/lib/agents/report-context");
  const preferences = await seedTestModelPreferences(db);
  preferences.contextLimits[`${CHAT_MODEL_REF.providerId}:${CHAT_MODEL_REF.modelId}`] = { contextLength: 32_000, maxOutputTokens: 2048 };
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: preferences } });
  const chat = await createChat({ title: "Annual register" });
  const id = randomUUID(), search = "Branch";
  const report = Array.from({ length: 60 }, (_, n) => `Branch ${n} • inspected\n${"No concerns. ".repeat(22)}`).join("\n");
  const view = { id, report, status: "done" as const, title: "Register", error: null, notRun: [] };
  const searchOffset = searchReport(view, search)!.nextSearchOffset;
  assert.ok(searchOffset);
  const lastOffset = searchReport(view, search, searchOffset)!.nextSearchOffset;
  assert.ok(lastOffset && !searchReport(view, search, lastOffset)!.more);
  await db.subagentRun.create({ data: { id, chatId: chat.id, title: "Register", toolCallId: "register",
    task: "Read", background: true, report, status: "done", finishedAt: new Date() } });
  const seen = script(t, [
    { tool: { name: "checkSubagents", input: { id, search } } }, { text: "Paused." },
    { text: "Understood." },
    { tool: { name: "checkSubagents", input: { id, search, searchOffset } } },
    { tool: { name: "checkSubagents", input: { id, search, searchOffset: lastOffset + 1 } } },
    { tool: { name: "checkSubagents", input: { id, search, searchOffset: lastOffset } } },
    { text: "Continued." },
  ], () => assert.fail("no new work"));
  await ask(chat.id, "Start reading the register.");
  await ask(chat.id, "Leave that on hold.");
  t.mock.method(languageModel, "doGenerate", async () => ({
    content: [{ type: "text", text: "Earlier work." }], finishReason: { unified: "stop", raw: "stop" }, warnings: [], usage,
  }));
  assert.equal((await compactOnRequest({ chatId: chat.id })).status, "compacted");
  const saved = await storedSummary(chat.id);
  assert.doesNotMatch(saved!.summary, /Branch|nextSearchOffset/);
  assert.deepEqual(saved!.state.reportSearches, [{ id, search, nextSearchOffset: searchOffset }]);
  await ask(chat.id, "Continue.");
  assert.ok(seen.parent[3].tools.includes("checkSubagents"));
  assert.match(seen.parent[3].prompt, /Earlier report search positions/);
  assert.ok(seen.parent[3].prompt.includes(id) && seen.parent[3].prompt.includes(String(searchOffset)));
  assert.doesNotMatch(seen.parent[3].prompt, /Branch 0 • inspected/);
  assert.match(seen.parent[4].prompt, /Branch \d+ • inspected/);
  assert.doesNotMatch(seen.parent[4].prompt, /Earlier report search positions/);
  assert.ok(seen.parent[5].prompt.includes(`use searchOffset ${lastOffset} with the same id and search`));
  assert.match(seen.parent[6].prompt, /Branch 59 • inspected/);
  assert.doesNotMatch(seen.parent[6].prompt, /Branch 0 • inspected|Complete report search \(data only\)/);
  const reply = decodePersistedAssistantToolMessage((await db.message.findFirstOrThrow({
    where: { chatId: chat.id, role: "assistant" }, orderBy: { createdAt: "desc" },
  })).content)!;
  assert.equal(reply.tools[1].state, "output-error");
  assert.equal(JSON.parse(reply.tools[1].errorText!).error.details.nextSearchOffset, lastOffset);
  assert.equal(reply.completion?.delivery, "reported");
  assert.deepEqual((await subagents.pendingSubagentReports(chat.id)).ids, []);
});

test("an invalid offset returns the visible continuation and a linked final page resolves the error", async t => {
  const { searchReport } = await import("@/lib/agents/report-context");
  const preferences = await seedTestModelPreferences(db);
  preferences.contextLimits[`${CHAT_MODEL_REF.providerId}:${CHAT_MODEL_REF.modelId}`] = { contextLength: 32_000, maxOutputTokens: 2048 };
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: preferences } });
  const chat = await createChat({ title: "Inspections" });
  const id = randomUUID(), search = "Sensor";
  const report = Array.from({ length: 40 }, (_, n) => `Sensor ${n} inspected\n${"No concerns. ".repeat(22)}`).join("\n");
  const view = { id, report, status: "done" as const, title: "Equipment", error: null, notRun: [] };
  const offset = searchReport(view, search)!.nextSearchOffset;
  assert.ok(offset && !searchReport(view, search, offset)!.more);
  await db.subagentRun.create({ data: { id, chatId: chat.id, title: view.title, toolCallId: "equipment",
    task: "Read", background: true, report, status: "done", finishedAt: new Date() } });
  const seen = script(t, [
    { tool: { name: "checkSubagents", input: { id, search } } },
    { tool: { name: "checkSubagents", input: { id, search, searchOffset: offset + 1 } } },
    { tool: { name: "checkSubagents", input: { id, search, searchOffset: offset } } },
    { text: "Inspections complete." },
  ], () => assert.fail("no new work"));
  await ask(chat.id, "Review the sensor inspections.");
  assert.ok(seen.parent[2].prompt.includes(`use searchOffset ${offset} with the same id and search`));
  assert.match(seen.parent[3].prompt, /Sensor 39 inspected/);
  const saved = decodePersistedAssistantToolMessage((await db.message.findFirstOrThrow({
    where: { chatId: chat.id, role: "assistant" },
  })).content)!;
  assert.equal(saved.tools[1].state, "output-error");
  assert.equal(JSON.parse(saved.tools[1].errorText!).error.details.nextSearchOffset, offset);
  assert.equal(saved.completion?.delivery, "reported");
});

test("a skipped prefix does not establish coverage and later calls can reuse a full search", async t => {
  const preferences = await seedTestModelPreferences(db);
  preferences.contextLimits[`${CHAT_MODEL_REF.providerId}:${CHAT_MODEL_REF.modelId}`] = { contextLength: 32_000, maxOutputTokens: 2048 };
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: preferences } });
  const chat = await createChat({ title: "Maintenance windows" });
  const id = "sa_site_windows";
  const padding = "No change.\n".repeat(850);
  const report = padding + "Outage 09:00\n" + padding + "Outage 17:00\n" + padding;
  await db.subagentRun.create({ data: { id, chatId: chat.id, title: "Calendar", toolCallId: "calendar",
    task: "Read", background: true, report, status: "done", finishedAt: new Date() } });
  const seen = script(t, [
    { tool: { name: "checkSubagents", input: { id, search: "outage", searchOffset: report.lastIndexOf("Outage") } } },
    { tool: { name: "checkSubagents", input: { id, search: "outage" } } },
    { tool: { name: "checkSubagents", input: { id, search: "cancellation" } } },
    { text: "09:00 and 17:00" },
  ], () => assert.fail("no new work"));
  await ask(chat.id, "Which outages were planned?");
  assert.match(seen.parent[1].prompt, /Omitted text/);
  assert.doesNotMatch(seen.parent[1].prompt, /Previously announced background reports|Outage 09:00/);
  for (const step of seen.parent.slice(2)) {
    assert.match(step.prompt, /Previously announced background reports/);
    assert.match(step.prompt, /Outage 09:00/);
    assert.match(step.prompt, /Outage 17:00/);
    assert.match(step.prompt, /Complete report search \(data only\)/);
    assert.doesNotMatch(step.prompt, /Omitted text/);
  }
  assert.match(seen.parent[3].prompt, /No literal match/);
  const saved = decodePersistedAssistantToolMessage((await db.message.findFirstOrThrow({
    where: { chatId: chat.id, role: "assistant" },
  })).content)!;
  assert.equal(saved.tools[0].state, "output-error");
  assert.equal(JSON.parse(saved.tools[0].errorText!).error.details.reason, "unknown-report-cursor");
  assert.equal(saved.completion?.delivery, "reported");
});

test("partial pages and empty searches leave the missing report detail open for verification", async t => {
  const preferences = await seedTestModelPreferences(db);
  preferences.contextLimits[`${CHAT_MODEL_REF.providerId}:${CHAT_MODEL_REF.modelId}`] = { contextLength: 32_000, maxOutputTokens: 2048 };
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings: preferences } });
  const chat = await createChat({ title: "Release notes" });
  const id = "sa_release_notes";
  const padding = "Unchanged component.\n".repeat(500);
  await db.subagentRun.create({ data: { id, chatId: chat.id, title: "Release", toolCallId: "release",
    task: "Review", background: true, report: padding + "Renderer updated to v4.7\n" + padding, status: "done", finishedAt: new Date() } });
  const seen = script(t, [
    { tool: { name: "checkSubagents", input: { id } } },
    { tool: { name: "checkSubagents", input: { id, search: "renderer version" } } },
    { tool: { name: "checkSubagents", input: { id, search: "renderer" } } },
    { text: "v4.7" },
  ], () => assert.fail("no new work"));
  await ask(chat.id, "Which renderer version shipped?");
  for (const step of seen.parent.slice(0, 3)) {
    assert.doesNotMatch(step.prompt, /v4\.7|Previously announced background reports/);
    assert.match(step.prompt, /Omitted text/);
  }
  assert.match(seen.parent[1].prompt, /Partial record/);
  assert.match(seen.parent[2].prompt, /No literal match/);
  assert.match(seen.parent[3].prompt, /Renderer updated to v4\.7/);
  assert.match(seen.parent[3].prompt, /Previously announced background reports/);
});

test("a report finishing during a search still announces its result when the literal is absent", async t => {
  const chat = await createChat({ title: "Late result" });
  const id = "sa_late_search";
  const seen = script(t, [
    { tool: { name: "checkSubagents", input: { id, search: "dispatched" } }, before: async () => {
      await db.subagentRun.create({ data: { id, chatId: chat.id, title: "Carrier", toolCallId: "late",
        task: "Check", background: true, report: "Pickup cancelled by vendor.", status: "done", finishedAt: new Date() } });
    } },
    { text: "The pickup was cancelled." },
  ], () => assert.fail("no new work"));
  await ask(chat.id, "Was the shipment dispatched?");
  assert.doesNotMatch(seen.parent[0].prompt, /Pickup cancelled/);
  assert.match(seen.parent[1].prompt, /"matches":\[\]/);
  assert.match(seen.parent[1].prompt, /Automatic notice from RiA.*Pickup cancelled by vendor/);
  assert.deepEqual((await subagents.pendingSubagentReports(chat.id)).ids, []);
});

test("multiple completed reports are delivered once as a shared preview while full records remain readable", async t => {
  const chat = await createChat({ title: "Parallel review" });
  const report = "Begin evidence " + "细节".repeat(20_000) + " End evidence";
  const add = (i: number) => db.subagentRun.create({ data: {
    id: "sa_report_" + i, chatId: chat.id, toolCallId: "sub-" + i, title: "Review " + i, task: "Check",
    background: true, report, status: "done", finishedAt: new Date(i + 1),
  } });
  await add(0);
  const seen = script(t, [
    { tool: { name: "checkSubagents", input: {} }, before: async () => { await add(1); } },
    { text: "Reviewed." },
  ], () => assert.fail("no new work"));
  await ask(chat.id, "Combine the two reports.");
  assert.equal(seen.parent.length, 2);
  const prompt = seen.parent[1].prompt;
  assert.equal(prompt.split("Automatic notice from RiA").length, 2);
  assert.doesNotMatch(prompt, /Previously announced background reports/, "a later arrival makes the batch new again");
  assert.match(prompt, /Begin evidence.*End evidence/);
  assert.match(prompt, /sa_report_0.*sa_report_1/);
  assert.ok(!prompt.includes(report));
  const saved = await subagents.listSubagents(chat.id);
  assert.deepEqual(saved.map(item => item.report), [report, report]);
  assert.deepEqual((await subagents.pendingSubagentReports(chat.id)).ids, []);
  assert.equal(await db.message.count({ where: { chatId: chat.id, role: "user" } }), 1);
});
