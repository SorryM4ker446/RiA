import assert from "node:assert/strict";
import { after, beforeEach, test, type TestContext } from "node:test";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, basename, join } from "node:path";
import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import type { UIMessage } from "ai";
import { NextRequest } from "next/server";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";
import { seedTestModelPreferences, CHAT_MODEL_REF } from "../helpers/model-library";
import { languageModel, providerState, resetProviderState } from "../helpers/model-provider";
import { wireText } from "../helpers/wire-text";

const cleanup = createTestDatabase();
process.env.RIA_TEST_PROVIDER = "1";
const { db } = await import("@/db");
const route = await import("@/app/api/chat/route");
const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
const { summarizeOlderTurns } = await import("@/lib/chat/summary");
const { compactionsSettled } = await import("@/lib/chat/compaction");
const { TASK_STATE_VERSION } = await import("@/lib/chat/task-summary");
const { encodePersistedAssistantToolMessage, decodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
const { mapStoredMessagesToUI } = await import("@/features/chat/page-utils");
const { contextBudget, estimateContextTokens, MIN_CALIBRATION } = await import("@/lib/models/context-budget");
const { CALIBRATION_SAMPLES, contextCalibration, recordContextCalibration } = await import("@/lib/models/context-calibration");
const { getModelPreferences, saveModelPreferences } = await import("@/lib/models/preferences");
const { credentialRevision } = await import("@/lib/models/catalog-snapshot");
const { reasoningOrigin } = await import("@/lib/models/reasoning-replay");
const { replayTag } = await import("@/lib/models/replay-credentials");
const roots: string[] = [];
// Folder tools act only in the conversation's chosen workspace.
// These conversations run their folder's commands without asking.
const workspaceChat = async (grantId: string) => (await db.chat.create({ data: { title: "Workspace", workspaceGrantId: grantId, approvalRule: "full" } })).id;
beforeEach(async (t: TestContext) => {
  t.mock.method(console, "error", () => {}); t.mock.method(console, "info", () => {});
  resetProviderState(); globalThis.__riaRateLimitStore?.clear();
  process.env.APP_RUNTIME = "test"; process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
  await db.chat.deleteMany({}); await db.scheduledJob.deleteMany({}); await db.modelContextCalibration.deleteMany({});
  await seedTestModelPreferences(db);
});
after(async () => {
  for (const grant of await db.directoryGrant.findMany({ where: { revokedAt: null } })) await revokeGrant(grant.id);
  await db.$disconnect();
  for (const root of roots) {
    if (dirname(root) !== realpathSync.native(tmpdir()) || !basename(root).startsWith("ria-context-project-")) throw new Error("Unexpected test directory");
    rmSync(root, { recursive: true, force: true });
  }
  cleanup();
});
const ui = (id: string, role: UIMessage["role"], text: string): UIMessage => ({ id, role, parts: [{ type: "text", text }] });
function request(body: unknown, signal?: AbortSignal) { return new NextRequest("http://localhost/api/chat", { method: "POST", headers: { cookie: localAccessCookie(), "content-type": "application/json" }, body: JSON.stringify(body), signal }); }
async function capacity(contextLength: number, maxOutputTokens = 2048) {
  const settings = await seedTestModelPreferences(db);
  settings.library = settings.library.map(model => model.modelId === CHAT_MODEL_REF.modelId ? { ...model, contextLength } : model);
  settings.contextLimits = { [`openrouter:${CHAT_MODEL_REF.modelId}`]: { contextLength, maxOutputTokens } };
  await db.workspacePreference.update({ where: { id: "local" }, data: { settings } });
  return contextBudget(settings.library.find(model => model.modelId === CHAT_MODEL_REF.modelId), settings.contextLimits[`openrouter:${CHAT_MODEL_REF.modelId}`]);
}
function summaryAnswer(text: string) { return { content: [{ type: "text" as const, text }], finishReason: { unified: "stop" as const, raw: "stop" }, usage: { inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 80, text: 80, reasoning: 0 } }, warnings: [] }; }

function assertOrganizing(wire: string, folds: number) {
  const changes = wire.split("\n").filter(line => line.startsWith("data: ") && line.includes('"data-context-status"'))
    .map(line => JSON.parse(line.slice(6)));
  assert.deepEqual(changes, Array.from({ length: folds }, () => [true, false]).flat().map(organizing => ({
    type: "data-context-status", data: { organizing }, transient: true,
  })));
}

test("a multi-file code task compacts real terminal failures and passes tests before a reloaded follow-up without replay", { timeout: 30_000 }, async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-context-project-"))); roots.push(root);
  writeFileSync(join(root, "math.cjs"), "exports.add = (a, b) => a - b;\n");
  writeFileSync(join(root, "test.cjs"), [
    "const assert = require('node:assert/strict'); const {add}=require('./math.cjs');",
    "const cases = [[2,3,5], [-1,1,0]];",
    "const verify = ([a,b,expected]) => assert.equal(add(a,b),expected);",
    "if (process.env.NODE_TEST_CONTEXT) {",
    "  require('node:fs').appendFileSync('executions.txt','verify\\n');",
    "  console.log(('progress '+'0'.repeat(116)+'\\n').repeat(300));",
    "  cases.forEach(values => require('node:test').test('add '+values.join(','), () => verify(values)));",
    "} else cases.forEach(verify);",
  ].join("\n"));
  writeFileSync(join(root, "driver.cjs"), [
    "const fs=require('node:fs'); const action=process.argv[2];",
    // Two complete log pages must still exceed the available history space with tools deferred.
    "fs.appendFileSync('executions.txt',action+'\\n'); console.log(('progress '+'0'.repeat(116)+'\\n').repeat(action==='inspect'||action==='fix' ? 210 : 300));",
    "if(action==='inspect') console.log('API: add(a,b); source: '+fs.readFileSync('math.cjs','utf8'));",
    "if(action==='check') require('./test.cjs');",
    "if(action==='fix') { fs.writeFileSync('math.cjs','exports.add = (a, b) => a + b;\\n'); console.log('Modified math.cjs; public API unchanged'); }",
  ].join("\n"));
  const grant = await createGrant({ path: root });
  const budget = await capacity(80_000);
  const summaryInputs: string[] = [], prompts: string[] = [];
  t.mock.method(languageModel, "doGenerate", async options => {
    const input = JSON.stringify(options.prompt); summaryInputs.push(input);
    assert.ok(estimateContextTokens({ prompt: options.prompt, tools: options.tools }) <= budget.inputTokens);
    return summaryAnswer("Goal: fix add(a,b), preserve its public API. Evidence: inspected math.cjs. " +
      (input.includes("AssertionError") ? "Verification: node test.cjs failed with AssertionError, not yet passing. " : "") +
      (input.includes("Modified math.cjs") ? "Changes: implementation corrected; still requires verification. " : "") + "Pending: verify the real tests, then report their outcome.");
  });
  let call = 0;
  const reviewedActions = ["inspect", "fix"];
  const actions = ["inspect", "check", "fix", "verify"];
  const logIds = new Map<string, string>();
  t.mock.method(languageModel, "doStream", async options => {
    assert.ok(estimateContextTokens({ prompt: options.prompt, tools: options.tools }) <= budget.inputTokens, "every actual model step fits");
    prompts.push(JSON.stringify(options.prompt));
    // Usage matches the uncalibrated estimate, so counting anchors on a realistic size.
    const reported = estimateContextTokens({ prompt: options.prompt, tools: options.tools });
    const step = call++;
    const previousAction = actions[step - 1];
    if (reviewedActions.includes(previousAction)) {
      const result = options.prompt.flatMap(message => message.role === "tool" ? message.content : []).find(part =>
        part.type === "tool-result" && part.toolCallId === `project-${previousAction}`);
      assert.ok(result?.type === "tool-result" && result.output.type === "json");
      const output = result.output.value as { id: string; log: { id: string } };
      assert.equal(output.log.id, output.id);
      logIds.set(previousAction, output.id);
    }
    const action = actions[step];
    const readLogs = step === actions.length;
    return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      if (action) {
        const node = process.execPath.replaceAll("'", process.platform === "win32" ? "''" : "'\\''");
        const command = `${process.platform === "win32" ? "& " : ""}'${node}' ${action === "verify" ? "--test --test-reporter=tap ./test.cjs" : `./driver.cjs ${action}`}`;
        controller.enqueue({ type: "tool-call", toolName: "runTerminalCommand", toolCallId: `project-${action}`, input: JSON.stringify({ grantId: grant.id, command }) });
      } else if (readLogs) {
        for (const action of reviewedActions) {
          controller.enqueue({ type: "tool-call", toolName: "readTerminalLog", toolCallId: `log-${action}`, input: JSON.stringify({ logId: logIds.get(action), stream: "stdout", startLine: 1, lineCount: 400 }) });
        }
      } else {
        controller.enqueue({ type: "text-start", id: "answer" });
        controller.enqueue({ type: "text-delta", id: "answer", delta: "Verified: Tests: 2 passed. Public API unchanged." });
        controller.enqueue({ type: "text-end", id: "answer" });
      }
      controller.enqueue({ type: "finish", finishReason: { unified: action || readLogs ? "tool-calls" : "stop", raw: undefined }, usage: { inputTokens: { total: reported, noCache: reported, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 100, text: 100, reasoning: 0 } } });
      controller.close();
    } }) };
  });
  const goal = ui("project-goal", "user", "Fix add(a,b) in this project. Preserve the public API and run the real tests.");
  const response = await route.POST(request({ chatId: await workspaceChat(grant.id), messages: [goal] }));
  assert.equal(response.status, 200);
  const wire = await wireText(response);
  assert.equal(wire.split("\n").at(-1), "Verified: Tests: 2 passed. Public API unchanged.", JSON.stringify(wire.split("\n")
    .filter(line => line.startsWith('data: {"type":"tool-output-available"')).map(line => {
      const { toolCallId, output } = JSON.parse(line.slice(6));
      return { toolCallId, id: output.id ?? output.logId, status: output.status, stdout: output.stdout?.slice(-240), stderr: output.stderr?.slice(-240) };
    })));
  const run = await db.agentRun.findFirstOrThrow({ orderBy: { startedAt: "desc" } });
  assert.match(prompts[2], /AssertionError/);
  assert.match(prompts[3], /Modified math.cjs/);
  assert.match(prompts[4], /# pass 2/);
  assert.match(prompts.at(-1)!, /# pass 2/);
  assert.match(prompts.at(-1)!, /Historical tool record[\s\S]*readTerminalLog[\s\S]*numbered log lines/, "over-budget log pages are excerpted without losing the earlier verification");
  assert.ok(prompts.every(prompt => prompt.includes("Preserve the public API")));
  assert.equal(readFileSync(join(root, "math.cjs"), "utf8"), "exports.add = (a, b) => a + b;\n");
  assert.equal(readFileSync(join(root, "executions.txt"), "utf8"), "inspect\ncheck\nfix\nverify\n");
  const rows = await db.message.findMany({ where: { chatId: run.chatId! }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  const saved = decodePersistedAssistantToolMessage(rows.find(row => row.role === "assistant")!.content)!;
  assert.equal(saved.tools.length, 6);
  for (const action of reviewedActions) {
    const log = saved.tools.find(tool => tool.toolCallId === `log-${action}`)?.output as { logId: string; complete: boolean; nextLine: number | null };
    assert.ok(log);
    assert.equal(log.logId, logIds.get(action));
    assert.equal(log.complete, true);
    assert.equal(log.nextLine, null);
  }
  assert.equal(run.status, "succeeded", run.stopReason ?? undefined);
  assert.ok(saved.contextBudget && saved.contextBudget.excerptedToolResults! >= 1);
  assert.equal(saved.contextBudget.compactions, 0, "shortening older results to excerpts was enough for this loop");
  assertOrganizing(wire, 0);
  assert.ok((mapStoredMessagesToUI(rows).uiMessages.at(-1)!.metadata as { contextBudget?: unknown }).contextBudget);
  const outputs = saved.tools.map(tool => tool.output as { exitCode: number; stdout: string; stderr: string });
  assert.notEqual(outputs[1].exitCode, 0); assert.equal(outputs[3].exitCode, 0); assert.match(outputs[3].stdout, /# pass 2/);
  const steps = await db.agentStep.count({ where: { runId: run.id } });
  await compactionsSettled();
  await db.$disconnect();
  const followup = await route.POST(request({ chatId: run.chatId, messages: [...mapStoredMessagesToUI(rows).uiMessages, ui("after-reload", "user", "Which tests actually passed? Do not rerun them.")] }));
  assert.equal(followup.status, 200); assert.match(await wireText(followup), /Tests: 2 passed/);
  assert.equal(await db.agentStep.count({ where: { runId: run.id } }), steps);
  assert.equal(readFileSync(join(root, "executions.txt"), "utf8"), "inspect\ncheck\nfix\nverify\n");
});

test("over-budget approval preflight leaves the stored decision pending and executes no side effects", async () => {
  await capacity(40_000);
  const chat = await db.chat.create({ data: { title: "Budget refusal" } });
  const tool = { toolName: "createTask", toolCallId: "approval-tool", state: "approval-requested", input: { title: "Do not duplicate", prompt: "Do it.", cron: "0 9 * * *", timeZone: "UTC" }, approval: { id: "budget-approval" } };
  await db.message.create({ data: { chatId: chat.id, role: "user", clientMessageId: "approval-user", content: "Create one task" } });
  const reasoning = "0".repeat(60_000);
  // Compatible native reasoning is still mandatory input on approval continuation.
  const id = crypto.randomUUID();
  const origin = reasoningOrigin(CHAT_MODEL_REF, CHAT_MODEL_REF.modelId, id, replayTag(credentialRevision(CHAT_MODEL_REF.providerId), id));
  assert.ok(origin?.connectionTag);
  const original = encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "", reasoning, tools: [tool], steps: [{
    calls: [tool.toolCallId], reasoning, reasoningParts: [{ text: reasoning, replay: {
      origin,
      details: [{ type: "reasoning.text", text: reasoning, format: "anthropic-claude-v1", signature: "fixture" }],
    } }],
  }] });
  await db.message.create({ data: { chatId: chat.id, role: "assistant", clientMessageId: "approval-answer", content: original } });
  const messages: UIMessage[] = [ui("approval-user", "user", "Create one task"), { id: "approval-answer", role: "assistant", parts: [
    { type: "reasoning", text: reasoning }, { type: "tool-createTask", toolCallId: tool.toolCallId, input: tool.input, state: "approval-responded", approval: { ...tool.approval, approved: true } },
  ] }];
  const rejected = await route.POST(request({ chatId: chat.id, messages }));
  assert.equal(rejected.status, 413); assert.equal((await rejected.json()).error.code, "CONTEXT_LIMIT");
  assert.equal(await db.scheduledJob.count(), 0);
  assert.equal((await db.message.findFirstOrThrow({ where: { chatId: chat.id, role: "assistant" } })).content, original);
  await capacity(200_000);
  const retried = await route.POST(request({ chatId: chat.id, messages }));
  assert.equal(retried.status, 200); await wireText(retried);
  await compactionsSettled();
  assert.equal(await db.scheduledJob.count({ where: { title: "Do not duplicate" } }), 1);
});

test("persisted task state folds only new evidence and an obsolete summarizer cannot overwrite newer coverage", async t => {
  const chat = await db.chat.create({ data: { title: "Incremental state" } });
  const rows = [];
  for (let i = 0; i < 8; i++) rows.push(await db.message.create({ data: { chatId: chat.id, role: i % 2 ? "assistant" : "user", content: `evidence-${i}`, createdAt: new Date(i * 1000) } }));
  const messages = rows.map(row => ({ id: row.id, role: row.role, text: row.content }));
  const inputs: string[] = [];
  t.mock.method(languageModel, "doGenerate", async options => { inputs.push(JSON.stringify(options.prompt)); return summaryAnswer("Goal: preserve API. Verified: build failed. Pending: fix and test."); });
  assert.ok(await summarizeOlderTurns({ chatId: chat.id, messages, keepRecent: 6, force: true }));
  assert.ok((await db.chat.findUniqueOrThrow({ where: { id: chat.id } })).summary!.startsWith(TASK_STATE_VERSION));
  assert.ok(await summarizeOlderTurns({ chatId: chat.id, messages, keepRecent: 4, force: true }));
  assert.doesNotMatch(inputs[1], /evidence-0|evidence-1/); assert.match(inputs[1], /evidence-2/);
  const calls = inputs.length;
  await summarizeOlderTurns({ chatId: chat.id, messages, keepRecent: 4, force: true }); assert.equal(inputs.length, calls);
  t.mock.method(languageModel, "doGenerate", async () => {
    await db.chat.update({ where: { id: chat.id }, data: { summary: `${TASK_STATE_VERSION}\nNewer verified state`, summaryUpToMessageId: rows[7].id } });
    return summaryAnswer("Stale result");
  });
  assert.equal(await summarizeOlderTurns({ chatId: chat.id, messages, keepRecent: 2, force: true }), null);
  assert.match((await db.chat.findUniqueOrThrow({ where: { id: chat.id } })).summary!, /Newer verified state/);
  assert.equal(await db.message.count({ where: { chatId: chat.id } }), 8);
});

test("summary evidence distinguishes earlier output only for confirmed answers and keeps incomplete text", async t => {
  const chat = await db.chat.create({ data: { title: "Reported and interrupted answers" } });
  const rows = [];
  const outcomes = [["success", "reported"], ["success", "incomplete"], ["error", "reported"]] as const;
  for (const [i, [status, delivery]] of outcomes.entries()) {
    const earlier = "Checking item " + i + ".\n\n";
    const text = earlier + "Findings " + i;
    rows.push(await db.message.create({ data: { chatId: chat.id, role: "assistant", createdAt: new Date(i * 1000),
      status, content: encodePersistedAssistantToolMessage({
        type: "assistant-tool-message", tools: [], text, completion: { delivery },
        steps: [{ calls: [], text, reasoning: "PRIVATE-THOUGHT", phases: [{ phase: "commentary", start: 0, end: earlier.length },
          { phase: "final_answer", start: earlier.length, end: text.length }] }],
      }) } }));
  }
  const prompts: string[] = [];
  t.mock.method(languageModel, "doGenerate", async (options: LanguageModelV3CallOptions) => {
    prompts.push(JSON.stringify(options.prompt));
    return summaryAnswer("Reviewed one item.");
  });
  assert.ok(await summarizeOlderTurns({ chatId: chat.id, messages: rows, keepRecent: 0, force: true }));
  const input = prompts.join("\n");
  assert.match(input, /\[Earlier assistant output\].*Checking item 0.*\[Final answer\].*Findings 0/);
  assert.equal(input.match(/\[Final answer\]/g)?.length, 1);
  assert.match(input, /this response was incomplete.*Checking item 1.*Findings 1/);
  assert.match(input, /Checking item 2.*Findings 2/);
  assert.doesNotMatch(input, /PRIVATE-THOUGHT/);
});

test("older-turn summaries receive every tool result of a long assistant message, not only the last three", async t => {
  const chat = await db.chat.create({ data: { title: "Long tool turn" } });
  const tools = Array.from({ length: 6 }, (_, index) => ({ toolName: "runTerminalCommand", toolCallId: `step-${index}`, state: "output-available",
    input: { command: `node build-${index}.cjs` },
    output: { status: "completed", exitCode: index === 0 ? 2 : 0, stdout: `step ${index} log\n`.repeat(40), stderr: index === 0 ? "error TS2304: early-failure-marker" : "" } }));
  const rows = [];
  rows.push(await db.message.create({ data: { chatId: chat.id, role: "user", content: "Build and fix the project", createdAt: new Date(0) } }));
  rows.push(await db.message.create({ data: { chatId: chat.id, role: "assistant", createdAt: new Date(1000),
    content: encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "Investigated the build. ".repeat(100) + "final-answer-marker", tools: [
      ...tools, { toolName: "readPluginSkill", toolCallId: "skill-check", state: "output-available", input: { packageId: "build" },
        output: { packageId: "build", skills: [{ instructions: "PAST_SKILL_BODY" }] } },
    ] }) } }));
  for (let i = 2; i < 6; i++) rows.push(await db.message.create({ data: { chatId: chat.id, role: i % 2 ? "assistant" : "user", content: `later-${i}`, createdAt: new Date(i * 1000) } }));
  const inputs: string[] = [];
  t.mock.method(languageModel, "doGenerate", async options => { inputs.push(JSON.stringify(options.prompt)); return summaryAnswer("Build failed early with TS2304; later steps passed."); });
  assert.ok(await summarizeOlderTurns({ chatId: chat.id, messages: rows.map(row => ({ id: row.id, role: row.role, text: row.content })), keepRecent: 2, force: true }));
  const folded = inputs.join("\n");
  assert.match(folded, /early-failure-marker/);
  assert.match(folded, /final-answer-marker/);
  assert.match(folded, /skill-check/);
  assert.doesNotMatch(folded, /PAST_SKILL_BODY/);
  for (let index = 0; index < 6; index++) assert.match(folded, new RegExp(`step-${index}`));
  assert.doesNotMatch(folded, /earlier tool calls omitted/);
});

test("pagination gaps are folded from stored evidence and an older request cannot replace newer summary coverage", async t => {
  const chat = await db.chat.create({ data: { title: "Paged history" } });
  const rows = [];
  for (let i = 0; i < 10; i++) rows.push(await db.message.create({ data: { chatId: chat.id, role: i % 2 ? "assistant" : "user", content: `stored-gap-${i}`, createdAt: new Date(i * 1000) } }));
  await db.chat.update({ where: { id: chat.id }, data: { summary: `${TASK_STATE_VERSION}\nOriginal constraint: preserve API`, summaryRevision: 0, summaryUpToMessageId: rows[1].id } });
  const inputs: string[] = [];
  t.mock.method(languageModel, "doGenerate", async options => { inputs.push(JSON.stringify(options.prompt)); return summaryAnswer("Original constraint: preserve API. Tests failed, fix remains pending."); });
  const recentPage = rows.slice(6).map(row => ({ id: row.id, role: row.role, text: row.content }));
  assert.ok(await summarizeOlderTurns({ chatId: chat.id, messages: recentPage, keepRecent: 2, force: true }));
  for (let i = 2; i <= 7; i++) assert.match(inputs.join("\n"), new RegExp(`stored-gap-${i}`));
  assert.doesNotMatch(inputs.join("\n"), /stored-gap-0|stored-gap-1/);
  const olderPage = rows.slice(0, 4).map(row => ({ id: row.id, role: row.role, text: row.content }));
  assert.equal(await summarizeOlderTurns({ chatId: chat.id, messages: olderPage, keepRecent: 2, force: true }), null);
  assert.equal((await db.chat.findUniqueOrThrow({ where: { id: chat.id } })).summaryUpToMessageId, rows[7].id);
});

test("a command whose output would not fit reaches the model as an excerpt, runs once and keeps its whole result", { timeout: 15_000 }, async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-context-project-"))); roots.push(root);
  writeFileSync(join(root, "large.cjs"), "require('node:test').test('runs once', () => {require('node:fs').appendFileSync('once.txt','once'); console.log('0'.repeat(45000));});\n");
  const grant = await createGrant({ path: root });
  await capacity(40_000);
  let calls = 0;
  t.mock.method(languageModel, "doStream", async () => {
    const first = calls++ === 0;
    const node = process.execPath.replaceAll("'", process.platform === "win32" ? "''" : "'\\''");
    return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      if (first) controller.enqueue({ type: "tool-call", toolCallId: "large-output", toolName: "runTerminalCommand", input: JSON.stringify({ grantId: grant.id, command: `${process.platform === "win32" ? "& " : ""}'${node}' --test --test-reporter=tap ./large.cjs` }) });
      else {
        controller.enqueue({ type: "text-start", id: "recovery" });
        controller.enqueue({ type: "text-delta", id: "recovery", delta: "The saved command completed with exit code 0." });
        controller.enqueue({ type: "text-end", id: "recovery" });
      }
      controller.enqueue({ type: "finish", finishReason: { unified: first ? "tool-calls" : "stop", raw: undefined }, usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 10, text: 10, reasoning: 0 } } });
      controller.close();
    } }) };
  });
  const response = await route.POST(request({ chatId: await workspaceChat(grant.id), messages: [ui("large-output-user", "user", "Run the command once and report the tests.")] }));
  assert.equal(response.status, 200);
  const wire = await wireText(response); assert.doesNotMatch(wire, /CONTEXT_LIMIT|Invalid request body/);
  assert.match(wire, /exit code 0/, "the model carried on from the excerpt");
  assert.equal(calls, 2);
  assert.equal(readFileSync(join(root, "once.txt"), "utf8"), "once");
  const run = await db.agentRun.findFirstOrThrow({ orderBy: { startedAt: "desc" } });
  assert.equal(run.status, "succeeded"); assert.ok(run.finishedAt);
  const rows = await db.message.findMany({ where: { chatId: run.chatId! }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  const saved = decodePersistedAssistantToolMessage(rows.find(row => row.role === "assistant")!.content)!;
  assert.equal((saved.tools[0].output as { exitCode: number }).exitCode, 0);
  assert.equal(saved.tools[0].state, "output-available");
  assert.ok((saved.tools[0].output as { stdout: string }).stdout.length >= 45_000, "the stored result is whole");
  await capacity(200_000);
  const recovered = await route.POST(request({ chatId: run.chatId, messages: [...mapStoredMessagesToUI(rows).uiMessages, ui("recovery", "user", "Explain the saved result; do not execute again.")] }));
  assert.equal(recovered.status, 200); assert.match(await wireText(recovered), /exit code 0/);
  assert.equal(readFileSync(join(root, "once.txt"), "utf8"), "once");
});

async function calibrationRun(t: TestContext, contextLength: number, reportedFirstInput: (budget: ReturnType<typeof contextBudget>) => number) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-context-project-"))); roots.push(root);
  writeFileSync(join(root, "small.cjs"), "require('node:fs').appendFileSync('once.txt','once'); console.log('0'.repeat(4000)); console.log('Tests: 1 passed');\n");
  const grant = await createGrant({ path: root });
  const budget = await capacity(contextLength);
  let calls = 0;
  t.mock.method(languageModel, "doStream", async () => {
    const first = calls++ === 0;
    const node = process.execPath.replaceAll("'", process.platform === "win32" ? "''" : "'\\''");
    // The provider counts more input than estimated, as a less efficient tokenizer would.
    const reported = first ? reportedFirstInput(budget) : 10;
    return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      if (first) controller.enqueue({ type: "tool-call", toolCallId: "small-output", toolName: "runTerminalCommand", input: JSON.stringify({ grantId: grant.id, command: `${process.platform === "win32" ? "& " : ""}'${node}' ./small.cjs` }) });
      else { controller.enqueue({ type: "text-start", id: "a" }); controller.enqueue({ type: "text-delta", id: "a", delta: "Tests: 1 passed" }); controller.enqueue({ type: "text-end", id: "a" }); }
      controller.enqueue({ type: "finish", finishReason: { unified: first ? "tool-calls" : "stop", raw: undefined }, usage: { inputTokens: { total: reported, noCache: reported, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 10, text: 10, reasoning: 0 } } });
      controller.close();
    } }) };
  });
  const response = await route.POST(request({ chatId: await workspaceChat(grant.id), messages: [ui("calibration-user", "user", "Run the command once and report the tests.")] }));
  assert.equal(response.status, 200);
  const wire = await wireText(response);
  const run = await db.agentRun.findFirstOrThrow({ orderBy: { startedAt: "desc" } });
  const rows = await db.message.findMany({ where: { chatId: run.chatId! }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  const saved = decodePersistedAssistantToolMessage(rows.find(row => row.role === "assistant")!.content)!;
  assert.equal((saved.tools[0].output as { exitCode: number }).exitCode, 0);
  assert.equal(readFileSync(join(root, "once.txt"), "utf8"), "once");
  return { wire, calls, run, saved };
}

test("provider input usage above the local estimate makes the next step refuse instead of overflowing", { timeout: 15_000 }, async t => {
  const result = await calibrationRun(t, 40_000, budget => budget.inputTokens);
  assert.match(result.wire, /CONTEXT_LIMIT/);
  assert.equal(result.calls, 1, "the step that would exceed the provider's real count was not submitted");
  assert.equal(result.run.stopReason, "context-limit");
  // A turn ending in an error still records its context accounting.
  assert.ok(result.saved.contextBudget!.usageCalibration! > 1);
  assert.ok(result.saved.contextBudget!.checks >= 2);
});

test("provider usage calibration is applied to later steps and recorded with a completed turn", { timeout: 15_000 }, async t => {
  const result = await calibrationRun(t, 1_000_000, () => 100_000);
  assert.equal(result.calls, 2);
  assert.equal(result.run.status, "succeeded");
  assert.ok(result.saved.contextBudget!.usageCalibration! > 1);
  assert.ok(result.saved.contextBudget!.estimatedInputTokens > 100_000, "the calibrated estimate covers the provider's count");
  assert.equal(result.saved.contextBudget!.budget.counting, "character-class-estimate");
  // The next request to this model starts from the recorded scale, before any usage is seen.
  const learned = await contextCalibration(CHAT_MODEL_REF);
  assert.ok(learned > 1);
  t.mock.method(languageModel, "doStream", async () => ({ stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
    controller.enqueue({ type: "stream-start", warnings: [] });
    controller.enqueue({ type: "text-start", id: "b" }); controller.enqueue({ type: "text-delta", id: "b", delta: "ok" }); controller.enqueue({ type: "text-end", id: "b" });
    controller.enqueue({ type: "finish", finishReason: { unified: "stop", raw: undefined }, usage: { inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: 0 } } });
    controller.close();
  } }) }));
  const next = await route.POST(request({ chatId: result.run.chatId, messages: [ui("calibrated-next", "user", "Summarize the result.")] }));
  assert.equal(next.status, 200); await wireText(next);
  const rows = await db.message.findMany({ where: { chatId: result.run.chatId! }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  const latest = decodePersistedAssistantToolMessage(rows.filter(row => row.role === "assistant").at(-1)!.content)!;
  assert.equal(latest.contextBudget!.usageCalibration, learned);
});

test("a request that uses up its compaction calls keeps labelled excerpts, completes and reports why", { timeout: 60_000 }, async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-context-project-"))); roots.push(root);
  writeFileSync(join(root, "step.cjs"), "require('node:fs').appendFileSync('steps.txt','x'); console.log('0'.repeat(4000)); console.log('step done');\n");
  const grant = await createGrant({ path: root });
  // The window is the fixed prompt (system text and tool definitions, which grow with what RiA offers) plus
  // room the six steps outgrow, so they need more folds than the allowance gives whatever the fixed part is.
  // Measure with the same on-demand tool groups as the constrained request.
  await capacity(32_000);
  let fixed = 0;
  t.mock.method(languageModel, "doStream", async options => {
    fixed = estimateContextTokens({ prompt: options.prompt, tools: options.tools });
    return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.enqueue({ type: "text-start", id: "m" }); controller.enqueue({ type: "text-delta", id: "m", delta: "ok" }); controller.enqueue({ type: "text-end", id: "m" });
      controller.enqueue({ type: "finish", finishReason: { unified: "stop", raw: undefined }, usage: { inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: 0 } } });
      controller.close();
    } }) };
  });
  await wireText(await route.POST(request({ chatId: await workspaceChat(grant.id), messages: [ui("measure-user", "user", "Run the six steps.")] })));
  const budget = await capacity(fixed + 12_000);
  await saveModelPreferences({ ...await getModelPreferences(), callLimits: { ...(await getModelPreferences()).callLimits, compactionCallsPerTurn: 1 } });
  // The bulk is in the calls, which excerpts leave alone, so summaries are needed.
  let summaries = 0, calls = 0, summaryPrompt = "", sawFallback = false;
  t.mock.method(languageModel, "doGenerate", async options => { summaries++; summaryPrompt = JSON.stringify(options.prompt); return summaryAnswer("Steps ran; continue with the next step."); });
  t.mock.method(languageModel, "doStream", async options => {
    const step = calls++;
    const reported = estimateContextTokens({ prompt: options.prompt, tools: options.tools });
    assert.ok(reported + budget.outputTokens <= budget.contextWindow, "provider-counted input and reserved output fit the configured window");
    sawFallback ||= JSON.stringify(options.prompt).includes("incomplete evidence excerpts");
    const node = process.execPath.replaceAll("'", process.platform === "win32" ? "''" : "'\\''");
    return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      if (step < 6) controller.enqueue({ type: "tool-call", toolCallId: `step-${step}`, toolName: "runTerminalCommand", input: JSON.stringify({ grantId: grant.id, command: `${process.platform === "win32" ? "& " : ""}'${node}' ./step.cjs # ${"0".repeat(1500)}` }) });
      else { controller.enqueue({ type: "text-start", id: "a" }); controller.enqueue({ type: "text-delta", id: "a", delta: "All steps done" }); controller.enqueue({ type: "text-end", id: "a" }); }
      controller.enqueue({ type: "finish", finishReason: { unified: step < 6 ? "tool-calls" : "stop", raw: undefined }, usage: { inputTokens: { total: reported, noCache: reported, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 10, text: 10, reasoning: 0 } } });
      controller.close();
    } }) };
  });
  const response = await route.POST(request({ chatId: await workspaceChat(grant.id), messages: [ui("allowance-user", "user", "Run the six steps.")] }));
  const wire = await wireText(response);
  assert.equal(response.status, 200); assert.match(wire, /All steps done/);
  assert.equal(summaries, 1, "no summary call beyond the allowance");
  assert.equal(sawFallback, true, "the continuing request is given labelled fallback evidence");
  assert.match(summaryPrompt, /request being worked on[\s\S]*Run the six steps\./, "a fold during a turn knows what the work is for, though no folded evidence shows it");
  assert.match(summaryPrompt, /are not a user message/, "and its own writing rules are not mistaken for one");
  assert.equal(readFileSync(join(root, "steps.txt"), "utf8"), "xxxxxx");
  const run = await db.agentRun.findFirstOrThrow({ orderBy: { startedAt: "desc" } });
  assert.equal(run.status, "succeeded");
  const rows = await db.message.findMany({ where: { chatId: run.chatId! }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  const saved = decodePersistedAssistantToolMessage(rows.find(row => row.role === "assistant")!.content)!;
  assert.equal(saved.contextBudget!.compactionAllowanceExhausted, true);
  assert.equal(saved.contextBudget!.degraded, true);
  assert.ok(saved.contextBudget!.compactions >= 2);
  assertOrganizing(wire, saved.contextBudget!.compactions);
  assert.ok(wire.indexOf('"tool-output-available"') < wire.indexOf('"data-context-status"'));
  assert.ok(wire.lastIndexOf('"data-context-status"') < wire.indexOf('"text-delta"'));
  assert.ok(saved.contextBudget!.estimatedInputTokens <= budget.inputTokens, "the final request also fits the local input budget");
});

test("stored calibration keeps recent samples only, ignores invalid ratios and lowers the estimate no further than its floor", async () => {
  await recordContextCalibration(CHAT_MODEL_REF, 50);
  assert.equal(await contextCalibration(CHAT_MODEL_REF), 50);
  for (const invalid of [null, Number.NaN, -1, 0, Infinity]) await recordContextCalibration(CHAT_MODEL_REF, invalid);
  assert.equal(await contextCalibration(CHAT_MODEL_REF), 50);
  for (let i = 0; i < CALIBRATION_SAMPLES; i++) await recordContextCalibration(CHAT_MODEL_REF, 0.7);
  assert.equal(await contextCalibration(CHAT_MODEL_REF), 0.7, "an old outlier ages out and lower provider counts lower the scale");
  for (let i = 0; i < CALIBRATION_SAMPLES; i++) await recordContextCalibration(CHAT_MODEL_REF, 0.00001);
  assert.equal(await contextCalibration(CHAT_MODEL_REF), MIN_CALIBRATION, "never below the documented overestimate");
  await db.modelContextCalibration.update({ where: { modelKey: `openrouter:${CHAT_MODEL_REF.modelId}` }, data: { samples: "not json" } });
  assert.equal(await contextCalibration(CHAT_MODEL_REF), 1);
});

test("output exhaustion marks partial answers and runs failed with explicit recovery guidance", async t => {
  t.mock.method(languageModel, "doStream", async () => ({ stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
    controller.enqueue({ type: "stream-start", warnings: [] });
    controller.enqueue({ type: "text-start", id: "partial" });
    controller.enqueue({ type: "text-delta", id: "partial", delta: "Still investigating" });
    controller.enqueue({ type: "text-end", id: "partial" });
    controller.enqueue({ type: "finish", finishReason: { unified: "length", raw: "length" }, usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 10, text: 10, reasoning: 0 } } });
    controller.close();
  } }) }));
  const response = await route.POST(request({ messages: [ui("output-limit", "user", "Investigate the problem")] }));
  await wireText(response);
  const run = await db.agentRun.findFirstOrThrow({ orderBy: { startedAt: "desc" } });
  assert.equal(run.status, "failed"); assert.equal(run.stopReason, "output-limit");
  assert.equal((await db.message.findFirstOrThrow({ where: { chatId: run.chatId!, role: "assistant" } })).status, "error");
  const { executionGuidance } = await import("@/lib/execution-messages");
  assert.match(executionGuidance("output-limit"), /输出上限/);
  assert.match(executionGuidance("context-limit"), /输入预算/);
});

test("a step the provider refuses as over its window is compacted and sent again once", async t => {
  const requests: { prompt: unknown; tools: unknown }[] = [];
  t.mock.method(languageModel, "doGenerate", async () => summaryAnswer("Earlier: the user asked about the release plan."));
  t.mock.method(languageModel, "doStream", async options => {
    requests.push({ prompt: options.prompt, tools: options.tools });
    if (requests.length === 1) throw Object.assign(new Error("This model's maximum context length is 8192 tokens. Please reduce the length of the messages."), { statusCode: 400 });
    return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.enqueue({ type: "text-start", id: "a" }); controller.enqueue({ type: "text-delta", id: "a", delta: "Recovered answer" }); controller.enqueue({ type: "text-end", id: "a" });
      controller.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 2, text: 2, reasoning: 0 } } });
      controller.close();
    } }) };
  });
  const response = await route.POST(request({ messages: [
    ui("o-1", "user", "What is in the release plan?"), ui("o-2", "assistant", "OLDEST-ANSWER-MARKER " + "Release checklist. ".repeat(60)),
    ui("o-3", "user", "And the schedule?"), ui("o-4", "assistant", "Schedule answer"),
    ui("o-5", "user", "Summarize both"),
  ] }));
  assert.equal(response.status, 200);
  const wire = await wireText(response);
  assert.match(wire, /Recovered answer/);
  assertOrganizing(wire, 1);
  assert.ok(wire.lastIndexOf('"data-context-status"') < wire.indexOf('"text-delta"'));
  assert.equal(requests.length, 2, "resent exactly once");
  assert.ok(estimateContextTokens(requests[1]) < estimateContextTokens(requests[0]));
  assert.deepEqual(requests[1].tools, requests[0].tools);
  const prompts = requests.map(request => JSON.stringify(request.prompt));
  assert.match(prompts[0], /OLDEST-ANSWER-MARKER/);
  assert.doesNotMatch(prompts[1], /OLDEST-ANSWER-MARKER/, "the resent step no longer carries the folded turn");
  assert.match(prompts[1], /Summary of earlier conversation/);
  assert.match(prompts[1], /Summarize both/);
  const run = await db.agentRun.findFirstOrThrow({ orderBy: { startedAt: "desc" } });
  assert.equal(run.status, "succeeded");
  const saved = decodePersistedAssistantToolMessage((await db.message.findFirstOrThrow({ where: { chatId: run.chatId!, role: "assistant" } })).content);
  assert.equal(saved?.contextBudget?.overflowRecoveries, 1);
  assert.doesNotMatch(JSON.stringify(saved), /data-context-status/);
});

test("a provider refusal is reported without resending a larger summary", async t => {
  let calls = 0, summaries = 0;
  t.mock.method(languageModel, "doGenerate", async () => { summaries++; return summaryAnswer("Earlier work. ".repeat(120)); });
  t.mock.method(languageModel, "doStream", async () => { calls++; throw Object.assign(new Error("Prompt is too long"), { statusCode: 400 }); });
  const response = await route.POST(request({ messages: [
    ui("r-1", "user", "First"), ui("r-2", "assistant", "One"), ui("r-3", "user", "Continue without editing."),
  ] }));
  const wire = await wireText(response);
  assertOrganizing(wire, 1);
  assert.match(wire, /"type":"error"/);
  assert.equal(summaries, 1);
  assert.equal(calls, 1);
  assert.match(wire, /CONTEXT_LIMIT/);
  const run = await db.agentRun.findFirstOrThrow({ orderBy: { startedAt: "desc" } });
  assert.equal(run.status, "failed");
  assert.equal(run.stopReason, "context-limit");
});

test("a second refusal after recovery is reported instead of retried again", async t => {
  const sizes: number[] = [];
  t.mock.method(languageModel, "doGenerate", async () => summaryAnswer("Earlier work."));
  t.mock.method(languageModel, "doStream", async options => {
    sizes.push(estimateContextTokens({ prompt: options.prompt, tools: options.tools }));
    throw Object.assign(new Error("maximum context length exceeded"), { statusCode: 400 });
  });
  const response = await route.POST(request({ messages: [ui("r-1", "user", "First"), ui("r-2", "assistant", "First findings. ".repeat(60)), ui("r-3", "user", "Second"), ui("r-4", "assistant", "Two"), ui("r-5", "user", "Third")] }));
  const wire = await wireText(response);
  assertOrganizing(wire, 1);
  assert.ok(wire.lastIndexOf('"data-context-status"') < wire.indexOf('"type":"error"'));
  assert.equal(sizes.length, 2);
  assert.ok(sizes[1] < sizes[0]);
  assert.match(wire, /CONTEXT_LIMIT/);
  const run = await db.agentRun.findFirstOrThrow({ orderBy: { startedAt: "desc" } });
  assert.equal(run.status, "failed");
  assert.equal(run.stopReason, "context-limit");
});

test("a window error after visible text keeps the partial answer without replaying the step", async t => {
  const { observeLanguageModel } = await import("@/lib/models/observe-language");
  providerState.chatFactory = (ref, options) => observeLanguageModel(languageModel, ref, () => languageModel, options);
  const calls = t.mock.method(languageModel, "doStream", async () => ({
    stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.enqueue({ type: "text-start", id: "partial" });
      controller.enqueue({ type: "text-delta", id: "partial", delta: "First finding." });
      controller.enqueue({ type: "text-end", id: "partial" });
      controller.enqueue({ type: "error", error: new Error("Prompt is too long") });
      controller.close();
    } }),
  }));
  const wire = await wireText(await route.POST(request({ messages: [
    ui("p-1", "user", "First"), ui("p-2", "assistant", "First details. ".repeat(60)), ui("p-3", "user", "Continue."),
  ] })));
  assert.equal(calls.mock.callCount(), 1);
  assertOrganizing(wire, 0);
  assert.match(wire, /"type":"text-delta"[\s\S]*"type":"text-end"[\s\S]*CONTEXT_LIMIT/);
  assert.match(wire, /First finding\./);
  const run = await db.agentRun.findFirstOrThrow({ orderBy: { startedAt: "desc" } });
  assert.equal(run.stopReason, "context-limit");
  const reply = await db.message.findFirstOrThrow({ where: { chatId: run.chatId!, role: "assistant" }, orderBy: { createdAt: "desc" } });
  assert.equal(reply.status, "error");
  assert.match(reply.content, /First finding/);
});

test("compacting context is listed for people and never offered to the model, whatever an assistant allows", async () => {
  const { createChatToolSet } = await import("@/tools/catalog");
  const { getToolDescriptor } = await import("@/tools/builtins");
  const restricted = await createChatToolSet({ modelRef: CHAT_MODEL_REF, toolIds: ["createTask"] });
  assert.deepEqual(Object.keys(restricted), ["createTask", "readWorkspaceActivity", "extractMemory", "readConversationHistory", "updatePlan", "askUser"], "the model's own underlying tools come with any tool");
  assert.ok(!("compactContext" in await createChatToolSet({ modelRef: CHAT_MODEL_REF })));
  assert.equal(getToolDescriptor("compactContext")?.surface.user?.run, "direct", "a person runs it from the slash menu, with no model answering");
});
