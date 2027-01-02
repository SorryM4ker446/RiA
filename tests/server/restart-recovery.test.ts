import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, beforeEach, test, type TestContext } from "node:test";
import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { NextRequest } from "next/server";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";
import { CHAT_MODEL_REF, seedTestModelPreferences } from "../helpers/model-library";
import { languageModel, resetProviderState } from "../helpers/model-provider";
import { wireText } from "../helpers/wire-text";

const cleanup = createTestDatabase();
process.env.RIA_TEST_PROVIDER = "1";
const { db } = await import("@/db");
const chat = await import("@/app/api/chat/route");
const { decodePersistedAssistantToolMessage, encodePersistedAssistantToolMessage, encodePersistedUserMessage } = await import("@/lib/ai/ui-message");
const { recordStep } = await import("@/lib/agent/runs");
const { listRuns } = await import("@/lib/agent/run-history");
const { readRestartEvidence, restartStepInput, readRestartPage, selectRestartPage, matchesUnconfirmedOperation, interruptedActionCheck } = await import("@/lib/chat/restart-evidence");
const { bindTerminalApproval, getTerminalSession, runTerminalCommand, prepareBackgroundCommandContext } = await import("@/lib/terminal/runtime");
const { applyProjectEdit, bindProjectEdit } = await import("@/lib/project-files/service");
const { applyUndo, prepareUndoContext } = await import("@/lib/checkpoints/undo");
const { LOCAL_FILE_LIMITS } = await import("@/lib/local-files/limits");
const { compactionsSettled } = await import("@/lib/chat/compaction");

beforeEach(async (t: TestContext) => {
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "error", () => {});
  resetProviderState();
  globalThis.__riaRateLimitStore?.clear();
  process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
  await seedTestModelPreferences(db);
});
after(async () => { await compactionsSettled(); await db.$disconnect(); cleanup(); });

async function workspace() {
  const root = realpathSync.native(mkdtempSync(join(dirname(process.env.MEDIA_DIRECTORY!), "project-")));
  const startedAt = new Date(Date.now() - 3_600_000);
  const grant = await db.directoryGrant.create({ data: { label: "Work", path: root, realPath: root, updatedAt: startedAt } });
  const grantId = grant.id;
  const { id: chatId } = await db.chat.create({ data: { title: "Recovery", workspaceGrantId: grantId, approvalRule: "full" } });
  await db.message.create({ data: { chatId, role: "user", content: "Check progress", createdAt: new Date(+startedAt - 1_000) } });
  const { id: runId } = await db.agentRun.create({ data: { chatId, goal: "Check progress", startedAt } });
  return { root, chatId, runId, grantId, startedAt };
}

const user = (id: string) => ({ id, role: "user", parts: [{ type: "text", text: "Continue" }] });
const send = (chatId: string, ...messages: unknown[]) => chat.POST(new NextRequest("http://localhost/api/chat", {
  method: "POST", headers: { cookie: localAccessCookie(), "content-type": "application/json" },
  body: JSON.stringify({ chatId, storedHistory: true, messages }),
}));

test("restart evidence retains a skipped diagnostic only for the save that skipped it", async () => {
  const { chatId, runId, grantId } = await workspace();
  const { createChatToolSet } = await import("@/tools/execution");
  const tools = await createChatToolSet({ chatId, runId, toolIds: ["editProjectFile"] });
  for (const path of ["model.ts", "notes.txt"]) {
    const proposal = await bindProjectEdit({ grantId, path, content: "export const privateExample = 1;", deferDiagnostics: true });
    await tools.editProjectFile.execute!(proposal, { toolCallId: path, messages: [] });
  }
  const evidence = await readRestartEvidence(chatId, undefined, grantId, [], { runId, visibleHistory: [] });
  assert.ok(evidence);
  const steps = evidence.text.split("\n").filter(line => line.includes("editProjectFile"));
  assert.equal(steps.length, 2);
  assert.match(steps[0], /model\.ts.*"diagnosticsDeferred":true/);
  assert.match(steps[1], /notes\.txt/);
  assert.doesNotMatch(steps[1], /diagnosticsDeferred/);
  assert.doesNotMatch(evidence.text, /privateExample/);
});

test("recovery checks pending operations before paging past a long tail of reads and completed background commands", async () => {
  const { root, chatId, runId, grantId, startedAt } = await workspace();
  const path = "report.txt";
  await applyProjectEdit(await bindProjectEdit({ grantId, path, content: "sensitive body" }), undefined, { chatId, runId });
  await recordStep({ runId, position: 1, kind: "tool", toolName: "editProjectFile", input: { grantId, path, content: "sensitive body" } });
  await recordStep({ runId, position: 2, kind: "tool", toolName: "sendMessage", input: { binding: "old-binding" } });
  await recordStep({ runId, position: 3, kind: "tool", toolName: "generateImage", state: "waiting_approval", input: { prompt: "not started" } });
  await db.agentStep.createMany({ data: Array.from({ length: 70 }, (_, index) => ({
    runId, position: index + 4, kind: "tool", toolName: "readProjectFile", input: { grantId, path: `read-${index}` }, state: "done",
  })) });
  const launch = { id: randomUUID(), runId, grantId, grantRevision: startedAt.toISOString(), command: "append receipt", startedAt };
  await db.backgroundTerminalCommand.create({ data: launch });
  await db.backgroundTerminalCommand.createMany({ data: Array.from({ length: 70 }, (_, index) => ({
    ...launch, id: randomUUID(), command: `inspect ${index}`, startedAt: new Date(+startedAt + index + 1),
    result: { status: "completed", exitCode: 0, stdout: "", stderr: "", outputOmitted: false, finishedAt: new Date(+startedAt + 1000).toISOString() },
  })) });
  const selected = { runId, visibleHistory: [] };
  const evidence = await readRestartEvidence(chatId, "continue", grantId, [], selected, { canReadFiles: true });
  assert.ok(evidence?.history);
  const history = evidence.history;
  assert.match(evidence.text, /unknown outcomes: 3/);
  assert.match(evidence.text, /report.txt.*matches the recorded version/);
  assert.match(evidence.text, /No confirmed external receipt/);
  assert.match(evidence.text, /append receipt/);
  assert.match(evidence.text, /"offset":8/);
  assert.doesNotMatch(evidence.text, /old-binding|sensitive body/);
  assert.equal(await matchesUnconfirmedOperation(history, "runTerminalCommand", { command: "append receipt" }), true);
  assert.equal(await matchesUnconfirmedOperation(history, "runTerminalCommand", { command: "read receipt" }), false);
  assert.equal(await matchesUnconfirmedOperation(history, "sendMessage", {}), true);
  assert.equal(await matchesUnconfirmedOperation(history, "generateImage", { prompt: "not started" }), false);
  writeFileSync(join(root, path), "edited after interruption");
  const ids = new Set<string>();
  let offset: number | null = 0;
  do {
    const result = await readRestartPage(chatId, history, runId, offset);
    if (!offset) assert.match(result.text, /differs from the recorded version/);
    const records = result.text.match(/Step \d+ \(|Background command [\w-]+:/g) ?? [];
    assert.ok(records.length <= 8);
    for (const id of records) { assert.ok(!ids.has(id)); ids.add(id); }
    if (result.nextOffset === null) assert.match(result.text, /interrupted before execution/);
    offset = result.nextOffset;
  } while (offset !== null);
  assert.equal(ids.size, 144);
  const input = restartStepInput(chatId, evidence);
  assert.ok(!("history" in input));
  const selecting = selectRestartPage(chatId, history, runId, 8);
  assert.equal(input.takePage(), undefined);
  const overlapping = assert.rejects(selectRestartPage(chatId, history, runId, 16), { code: "CONFLICT" });
  await Promise.all([selecting, overlapping]);
  await assert.rejects(selectRestartPage(chatId, history, runId, 16), { code: "CONFLICT" });
  assert.match(input.takePage() ?? "", /offset 8\b/);
  assert.equal(input.takePage(), undefined);
  await selectRestartPage(chatId, history, runId, 16);
  assert.match(input.takePage() ?? "", /offset 16\b/);
  const narrow = await readRestartEvidence(chatId, "continue", grantId, [], selected, { inputTokens: 2048 });
  const next = (await readRestartPage(chatId, narrow?.history, runId, 0)).nextOffset;
  assert.ok(next && next > 0 && next < 8);
  await assert.rejects(selectRestartPage(chatId, history, randomUUID(), 0), { code: "FORBIDDEN" });
  await assert.rejects(selectRestartPage(randomUUID(), history, runId, 0), { code: "FORBIDDEN" });
  await assert.rejects(selectRestartPage(chatId, undefined, runId, 0), { code: "FORBIDDEN" });
  await db.chat.update({ where: { id: chatId }, data: { workspaceGrantId: null } });
  await assert.rejects(selectRestartPage(chatId, history, runId, 8), { code: "FORBIDDEN" });
  await db.chat.update({ where: { id: chatId }, data: { workspaceGrantId: grantId } });
  await db.directoryGrant.update({ where: { id: grantId }, data: { updatedAt: new Date(Date.now() + 1_000) } });
  await assert.rejects(readRestartPage(chatId, history, runId, 8), { code: "FORBIDDEN" });
  await assert.rejects(readRestartEvidence(chatId, "continue", grantId, [], selected), { code: "FORBIDDEN" });
});

test("an old launch survives later reads while an earlier obsolete grant cannot be hidden by newer records", async () => {
  const { chatId, runId, grantId, startedAt } = await workspace();
  const id = randomUUID();
  await recordStep({ runId, position: 1, kind: "tool", toolName: "runTerminalCommand", state: "done",
    input: { grantId, command: "background" }, output: { id, grantId, status: "running" } });
  await db.agentStep.createMany({ data: Array.from({ length: 20 }, (_, index) => ({
    runId, position: index + 2, kind: "tool", toolName: "readProjectFile", input: { grantId, path: "list.txt" }, state: "done",
  })) });
  await db.agentRun.update({ where: { id: runId }, data: { status: "succeeded", finishedAt: startedAt } });
  assert.equal((await listRuns(chatId))[0].canResume, true);
  const source = { runId, visibleHistory: [] };
  assert.match((await readRestartEvidence(chatId, undefined, grantId, [], source))!.text, /Only its launch was recorded/);
  await db.agentStep.update({ where: { runId_position: { runId, position: 1 } }, data: { input: { grantId: "previous-folder" } } });
  await assert.rejects(readRestartEvidence(chatId, undefined, grantId, [], source), { code: "FORBIDDEN" });
});

test("unfinished delegated work can be checked without reopening a settled parent answer", async () => {
  const { chatId, runId, startedAt } = await workspace();
  await db.agentRun.update({ where: { id: runId }, data: { status: "succeeded", finishedAt: startedAt } });
  await db.agentStep.create({ data: { runId, position: 1, kind: "tool", parentToolCallId: "child",
    toolName: "sendMessage", input: { subject: "Rescheduled" }, state: "running", startedAt } });
  const [parent] = await listRuns(chatId);
  assert.equal(parent.status, "succeeded");
  assert.equal(parent.canResume, true);
  const evidence = await readRestartEvidence(chatId, undefined, undefined, [], { runId, visibleHistory: [] });
  assert.match(evidence!.text, /sendMessage.*outcome unknown.*Rescheduled/);
  assert.equal(await matchesUnconfirmedOperation(evidence?.history, "sendMessage", {}), true);
});

const schedule = { title: "Recover the review", prompt: "Check progress", cron: "0 9 * * *", timeZone: "UTC" };
const pendingApproval = (runId: string, runIds?: string[], input = schedule) => encodePersistedAssistantToolMessage({
  type: "assistant-tool-message", runId, runIds, text: "", completion: { delivery: "waiting_approval" },
  tools: [{ toolName: "createTask", toolCallId: "schedule", input, state: "approval-requested", approval: { id: "decision" } }],
});

const completedReply = (runId: string, runIds: string[]) => encodePersistedAssistantToolMessage({
  type: "assistant-tool-message", runId, runIds, text: "The request was reviewed.", completion: { delivery: "reported" }, tools: [],
});

for (const retry of ["regenerating the original question", "regenerating a pending proposal", "a new follow-up"] as const) {
  test(`an unresolved background command still needs approval after restart when retrying via ${retry}`, async t => {
    const { chatId, grantId, runId, startedAt } = await workspace();
    const id = randomUUID(), command = "echo restart-test";
    const question = await db.message.findFirstOrThrow({ where: { chatId, role: "user" } });
    await db.agentRun.update({ where: { id: runId }, data: { status: "succeeded", finishedAt: startedAt } });
    await db.message.create({ data: { chatId, role: "assistant", content: completedReply(runId, [runId]), createdAt: new Date(+startedAt + 1000) } });
    await db.agentStep.create({ data: { runId, position: 1, kind: "tool", toolName: "runTerminalCommand", state: "done",
      startedAt, input: { grantId, command }, output: { id, grantId, status: "running" } } });
    await db.backgroundTerminalCommand.create({ data: { id, runId, grantId, command, startedAt, grantRevision: startedAt.toISOString() } });
    const { terminalTool } = await import("@/tools/terminal");
    const execute = t.mock.method(terminalTool, "execute", async () => { throw new Error("unexpected resubmission"); });
    const prompts: string[] = [];
    t.mock.method(languageModel, "doStream", async options => {
      prompts.push(JSON.stringify(options.prompt));
      return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] });
        if (!execute.mock.callCount()) controller.enqueue({ type: "tool-call", toolCallId: randomUUID(), toolName: "runTerminalCommand",
          input: JSON.stringify({ grantId, command, runInBackground: true }) });
        controller.enqueue({ type: "finish", finishReason: { unified: execute.mock.callCount() ? "stop" : "tool-calls", raw: undefined },
          usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } } });
        controller.close();
      } }) };
    });
    const original = retry === "regenerating the original question";
    if (!original) {
      assert.match(await wireText(await send(chatId, user("continue"))), /tool-approval-request/);
      assert.equal(execute.mock.callCount(), 0);
    }
    const messageId = original ? question.id : "continue";
    const response = retry === "a new follow-up" ? await send(chatId, user("again")) : await chat.POST(new NextRequest("http://localhost/api/chat", {
      method: "POST", headers: { cookie: localAccessCookie(), "content-type": "application/json" },
      body: JSON.stringify({ chatId, storedHistory: true, trigger: "regenerate-message", messageId,
        messages: [original ? { id: question.id, role: "user", parts: [{ type: "text", text: question.content }] } : user("continue")] }),
    }));
    const wire = await wireText(response);
    assert.equal(response.status, 200, wire);
    assert.equal(execute.mock.callCount(), 0);
    assert.match(wire, /tool-approval-request/);
    assert.doesNotMatch(prompts.at(-1)!, /Execution evidence from an earlier service process/);
  });
}

test("a background retry checks receipts, grant revisions and the original reply without loading unrelated work", async () => {
  const { chatId, grantId, runId, startedAt } = await workspace();
  const launch = { runId, grantId, startedAt, grantRevision: startedAt.toISOString() };
  const command = "echo previous";
  const checked = randomUUID();
  await db.backgroundTerminalCommand.createMany({ data: [
    { ...launch, id: randomUUID(), command },
    { ...launch, id: checked, command: "echo checked" },
    { ...launch, id: randomUUID(), command: "echo obsolete", grantRevision: new Date(+startedAt - 1).toISOString() },
    { ...launch, id: randomUUID(), command: "echo complete", result: { status: "completed", exitCode: 0,
      stdout: "", stderr: "", outputOmitted: false, finishedAt: startedAt.toISOString() } },
  ] });
  await db.agentStep.create({ data: { runId, kind: "tool", toolName: "checkTerminalCommand", state: "done", position: 1, startedAt,
    output: { grantId, id: checked, status: "completed", exitCode: 0 } } });
  const check = (replaced?: Parameters<typeof interruptedActionCheck>[1]["replaced"]) => {
    const match = interruptedActionCheck(chatId, { signal: new AbortController().signal, workspaceId: grantId, replaced });
    return (command: string) => match("runTerminalCommand", { grantId, command }, () => assert.fail("No interrupted foreground action"));
  };
  const orphan = check();
  assert.equal(await orphan(command), true, "a launch record alone is enough");
  for (const other of ["echo different", "echo complete", "echo obsolete", "echo checked"]) {
    assert.equal(await orphan(other), false, other);
  }
  const evidence = await readRestartEvidence(chatId, undefined, grantId, []);
  assert.equal(evidence?.history?.unknown, 1);
  assert.match(evidence!.text, /checkTerminalCommand.*completed/);
  assert.equal(await matchesUnconfirmedOperation(evidence?.history, "runTerminalCommand", { command: "echo checked" }), false);
  const original = await db.message.create({ data: { chatId, role: "assistant", createdAt: new Date(+startedAt + 1000),
    content: completedReply(runId, [runId]) } });
  await db.message.create({ data: { chatId, role: "user", content: "New goal", createdAt: new Date(+startedAt + 2000) } });
  await db.message.create({ data: { chatId, role: "assistant", content: "Done", createdAt: new Date(+startedAt + 3000) } });
  assert.equal(await check()(command), false, "a later completed reply supersedes it");
  assert.equal(await check(original)(command), true, "regenerating the original question still checks its own launch");
  await db.directoryGrant.update({ where: { id: grantId }, data: { updatedAt: new Date() } });
  assert.equal(await check(original)(command), false);
  assert.equal(await orphan(command), false, "a cached guard must also respect the new revision");
});

test("a legacy background launch needs a fresh decision only until its matching stop receipt", async () => {
  const { chatId, grantId, runId, startedAt } = await workspace();
  const command = "echo legacy", id = randomUUID();
  const check = () => interruptedActionCheck(chatId, { signal: new AbortController().signal, workspaceId: grantId })(
    "runTerminalCommand", { grantId, command }, () => assert.fail("No interrupted foreground action"));
  await db.agentStep.create({ data: { runId, kind: "tool", toolName: "runTerminalCommand", state: "done", position: 1, startedAt,
    input: { grantId, command }, output: { grantId, id, status: "running" } } });
  assert.equal(await check(), true);
  await db.agentStep.create({ data: { runId, kind: "tool", toolName: "stopTerminalCommand", state: "done", position: 2, startedAt,
    output: { grantId, id, status: "stopped", exitCode: null } } });
  assert.equal(await check(), false);
});

test("a background command belongs to a legacy reply only with an unambiguous execution", async () => {
  const { chatId, grantId, runId, startedAt } = await workspace();
  const command = "echo old";
  await db.agentRun.update({ where: { id: runId }, data: { status: "succeeded", finishedAt: startedAt } });
  await db.backgroundTerminalCommand.create({ data: { id: randomUUID(), runId, grantId, command, startedAt, grantRevision: startedAt.toISOString() } });
  await db.message.create({ data: { chatId, role: "assistant", createdAt: new Date(+startedAt + 1000),
    content: encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "Started.", tools: [] }) } });
  const check = () => interruptedActionCheck(chatId, { signal: new AbortController().signal, workspaceId: grantId })(
    "runTerminalCommand", { grantId, command }, () => assert.fail("No interrupted foreground action"));
  assert.equal(await check(), true);
  await db.agentRun.create({ data: { chatId, goal: "Other execution", status: "succeeded", startedAt, finishedAt: startedAt } });
  assert.equal(await check(), false);
});

async function checkRepeatedWriteAfterApproval(t: TestContext, explicit: boolean) {
  const { chatId, runId, grantId, startedAt } = await workspace();
  const task = { ...schedule, title: explicit ? "Review a selected execution" : "Review submitted work" };
  await db.agentRun.update({ where: { id: runId }, data: { status: "succeeded", stopReason: "awaiting-approval", finishedAt: startedAt } });
  await db.agentStep.create({ data: { runId, position: 1, kind: "tool", parentToolCallId: "worker", toolName: "createTask",
    input: task, state: "running", startedAt } });
  const later = new Date(+startedAt + 5_000);
  const final = await db.agentRun.create({ data: { chatId, goal: "Finish the reply", startedAt: later, status: "succeeded", finishedAt: later } });
  if (explicit) {
    // The execution list groups the reply and resumes its latest eligible stage.
    await db.backgroundTerminalCommand.create({ data: { id: randomUUID(), runId: final.id, grantId,
      grantRevision: startedAt.toISOString(), startedAt: later, command: "check status" } });
  }
  // The approval updated the original message in place, before the final run's timestamp.
  const reply = await db.message.create({ data: { chatId, role: "assistant", createdAt: startedAt,
    content: completedReply(final.id, [runId, final.id]) } });
  const ordinary = languageModel.doStream.bind(languageModel);
  let calls = 0;
  t.mock.method(languageModel, "doStream", async (options: LanguageModelV3CallOptions) => {
    if (++calls > 1) return ordinary(options);
    return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.enqueue({ type: "tool-call", toolCallId: "repeat", toolName: "createTask", input: JSON.stringify(task) });
      controller.enqueue({ type: "finish", finishReason: { unified: "tool-calls", raw: undefined },
        usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } } });
      controller.close();
    } }) };
  });
  const response = await send(chatId, { ...user("next"), ...(explicit ? { metadata: { resumeRunId: final.id } } : {}) });
  assert.equal(response.status, 200);
  await wireText(response);
  assert.equal(await db.scheduledJob.count({ where: { title: task.title } }), 0);
  assert.equal(calls, 1);
  const row = await db.message.findFirstOrThrow({ where: { chatId, role: "assistant", id: { not: reply.id } } });
  const saved = decodePersistedAssistantToolMessage(row.content)!;
  assert.equal(saved.tools[0]?.state, "approval-requested");
  assert.equal(saved.completion?.delivery, "waiting_approval");
}

test("an ordinary follow-up after completed approval still asks before repeating a delegated write lost on restart",
  t => checkRepeatedWriteAfterApproval(t, false));
test("continuing a selected stage after completed approval asks before repeating an earlier write in that reply",
  t => checkRepeatedWriteAfterApproval(t, true));

test("only linked stages of the adjacent reply guard a repeat, without changing the selected execution or its page", async () => {
  const { chatId, runId, grantId, startedAt } = await workspace();
  const time = (seconds: number) => new Date(+startedAt + seconds * 1000);
  const other = await db.chat.create({ data: { title: "Other chat" } });
  const stage = async (title: string, seconds: number, owner = chatId) => {
    const run = await db.agentRun.create({ data: { chatId: owner, goal: title, startedAt: time(seconds),
      status: "succeeded", finishedAt: time(seconds) } });
    await db.agentStep.create({ data: { runId: run.id, position: 1, kind: "tool", state: "running",
      parentToolCallId: "worker", toolName: "createTask", input: { title }, startedAt: time(seconds) } });
    return run.id;
  };
  const earlier = await stage("older question", -2);
  const foreign = await stage("other conversation", 1, other.id);
  const first = await stage("first write", 1);
  const second = await stage("second write", 2);
  const unlinked = await stage("unrelated", 3);
  const receipt = { runId: first, grantId, grantRevision: startedAt.toISOString(), startedAt: time(1) };
  await db.backgroundTerminalCommand.createMany({ data: [
    { ...receipt, id: randomUUID(), command: "earlier pending command" },
    { ...receipt, id: randomUUID(), grantRevision: time(-1).toISOString(), command: "expired grant" },
    { ...receipt, id: randomUUID(), grantId: "other-workspace", command: "different workspace" },
  ] });
  await db.agentRun.update({ where: { id: runId }, data: { startedAt: time(4), status: "succeeded", finishedAt: time(4) } });
  await db.backgroundTerminalCommand.createMany({ data: Array.from({ length: 9 }, (_, index) => ({
    id: randomUUID(), runId, grantId, grantRevision: startedAt.toISOString(), command: "check " + index,
    startedAt: new Date(+time(4) + index), result: { status: "completed", exitCode: 0, stdout: "", stderr: "",
      outputOmitted: false, finishedAt: time(5).toISOString() },
  })) });
  const reply = await db.message.create({ data: { chatId, role: "assistant", createdAt: time(1),
    content: completedReply(runId, [earlier, foreign, first, second, runId]) } });
  const ordinary = await readRestartEvidence(chatId, "follow-up", grantId, []);
  const selected = await readRestartEvidence(chatId, undefined, grantId, [], { runId, visibleHistory: [] });
  assert.equal(selected?.sourceRunId, runId);
  assert.deepEqual(selected?.history?.records, ordinary?.history?.records);
  for (const evidence of [ordinary, selected]) {
    const history = evidence?.history;
    assert.ok(history);
    assert.equal(history.runId, runId);
    assert.equal(history.goal, "Check progress");
    assert.equal(history.unknown, 0);
    assert.equal(history.records.length, 9);
    assert.doesNotMatch(evidence.text, /first write|second write|earlier pending command/);
    assert.match((await readRestartPage(chatId, history, runId, 8)).text, /check 0/);
    await assert.rejects(readRestartPage(chatId, history, first), { code: "FORBIDDEN" });
    for (const title of ["first write", "second write"]) assert.equal(await matchesUnconfirmedOperation(history, "createTask", { title }), true);
    for (const title of ["older question", "other conversation", "unrelated"]) {
      assert.equal(await matchesUnconfirmedOperation(history, "createTask", { title }), false);
    }
    assert.equal(await matchesUnconfirmedOperation(history, "runTerminalCommand", { command: "earlier pending command" }), true);
    for (const command of ["expired grant", "different workspace"]) {
      assert.equal(await matchesUnconfirmedOperation(history, "runTerminalCommand", { command }), false);
    }
  }
  const separate = await readRestartEvidence(chatId, undefined, grantId, [], { runId: unlinked, visibleHistory: [] });
  assert.equal(await matchesUnconfirmedOperation(separate?.history, "createTask", { title: "unrelated" }), true);
  assert.equal(await matchesUnconfirmedOperation(separate?.history, "createTask", { title: "first write" }), false);

  // A decision on the follow-up keeps its prior guards. A later, independent user turn drops them.
  const next = await db.message.create({ data: { chatId, role: "user", content: "Continue", createdAt: time(6) } });
  const unrelated = await stage("past the reply window", 6);
  const current = await stage("current write", 7);
  const pending = await db.message.create({ data: { chatId, role: "assistant", createdAt: time(8), content: pendingApproval(current) } });
  await db.message.update({ where: { id: reply.id }, data: { content: completedReply(runId, [first, second, runId, unrelated]) } });
  const selectedAgain = await readRestartEvidence(chatId, undefined, grantId, [], { runId, visibleHistory: [] });
  assert.equal(await matchesUnconfirmedOperation(selectedAgain?.history, "createTask", { title: "first write" }), true);
  assert.equal(await matchesUnconfirmedOperation(selectedAgain?.history, "createTask", { title: "past the reply window" }), false);
  const outside = await readRestartEvidence(chatId, undefined, grantId, [], { runId: unrelated, visibleHistory: [] });
  assert.equal(await matchesUnconfirmedOperation(outside?.history, "createTask", { title: "first write" }), false);
  for (const source of [undefined, { runId, visibleHistory: [] }]) {
    const resumed = await readRestartEvidence(chatId, next.id, grantId, [], source, { approvalReplyId: pending.id });
    assert.equal(resumed?.history?.runId, runId);
    for (const title of ["first write", "second write", "current write"]) {
      assert.equal(await matchesUnconfirmedOperation(resumed?.history, "createTask", { title }), true);
    }
    assert.equal(await matchesUnconfirmedOperation(resumed?.history, "createTask", { title: "past the reply window" }), false);
  }
  const later = await readRestartEvidence(chatId, "another", grantId, []);
  assert.equal(await matchesUnconfirmedOperation(later?.history, "createTask", { title: "first write" }), false);
});

const reportNotice = { kind: "subagents" as const, titles: ["Review"] };
const approvalScenarios = ["ordinary reply", "report notice", "explicit history", "omitted notice metadata"] as const;
for (const scenario of approvalScenarios) {
  test(`resuming an approval after restart honors one decision and blocks a repeat of an unconfirmed delegated write (${scenario})`,
    t => checkResumedWrite(t, scenario));
}

async function checkResumedWrite(t: TestContext, scenario: typeof approvalScenarios[number]) {
  const { chatId, runId, startedAt } = await workspace();
  const task = { ...schedule, title: "Review after " + scenario };
  const question = await db.message.findFirstOrThrow({ where: { chatId, role: "user" } });
  const notice = scenario !== "ordinary reply";
  const text = notice ? "Review the attached report." : question.content;
  if (notice) {
    const earlier = new Date(+startedAt - 2_000);
    await db.message.create({ data: { chatId, role: "user", content: "Previous task", createdAt: new Date(+earlier - 1_000) } });
    const prior = await db.agentRun.create({ data: { chatId, goal: "Unrelated earlier execution", startedAt: earlier } });
    await db.agentStep.create({ data: { runId: prior.id, position: 1, kind: "tool", toolName: "createTask",
      input: { title: "Unrelated earlier write" }, state: "running", startedAt: earlier } });
    await db.message.update({ where: { id: question.id }, data: { content: encodePersistedUserMessage({
      type: "user-message", text, files: [], notice: reportNotice,
    }) } });
  }
  await db.agentRun.update({ where: { id: runId }, data: { status: "succeeded", stopReason: "awaiting-approval", finishedAt: startedAt } });
  await db.agentStep.create({ data: { runId, position: 1, kind: "tool", parentToolCallId: "worker", toolName: "createTask",
    input: task, state: "running", startedAt } });
  const reply = await db.message.create({ data: { chatId, role: "assistant", clientMessageId: "pending", content: pendingApproval(runId, undefined, task) } });
  let calls = 0;
  let prompt = "";
  t.mock.method(languageModel, "doStream", async (options: LanguageModelV3CallOptions) => ({ stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
    prompt = JSON.stringify(options.prompt);
    const repeat = ++calls === 1;
    controller.enqueue({ type: "stream-start", warnings: [] });
    if (repeat) controller.enqueue({ type: "tool-call", toolCallId: "repeat", toolName: "createTask", input: JSON.stringify(task) });
    controller.enqueue({ type: "finish", finishReason: { unified: repeat ? "tool-calls" : "stop", raw: undefined },
      usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } } });
    controller.close();
  } }) }));
  const decision = { id: "pending", role: "assistant", parts: [{ type: "tool-createTask", state: "approval-responded",
    toolCallId: "schedule", input: task, approval: { id: "decision", approved: true } }] };
  const response = await chat.POST(new NextRequest("http://localhost/api/chat", {
    method: "POST", headers: { cookie: localAccessCookie(), "content-type": "application/json" },
    body: JSON.stringify({ chatId, storedHistory: scenario === "ordinary reply" || scenario === "report notice",
      messages: [{ id: question.id, role: "user", parts: [{ type: "text", text }],
        ...(notice && scenario !== "omitted notice metadata" ? { metadata: { notice: reportNotice } } : {}) }, decision] }),
  }));
  assert.equal(response.status, 200);
  await wireText(response);
  assert.equal(await db.scheduledJob.count({ where: { title: task.title } }), 1);
  assert.equal(calls, 1);
  assert.match(prompt, /unknown outcomes: 1/);
  assert.doesNotMatch(prompt, /Unrelated earlier/);
  const saved = decodePersistedAssistantToolMessage((await db.message.findUniqueOrThrow({ where: { id: reply.id } })).content)!;
  assert.equal(saved.tools.at(-1)?.toolCallId, "repeat");
  assert.equal(saved.tools.at(-1)?.state, "approval-requested");
  assert.equal(saved.completion?.delivery, "waiting_approval");
}

test("a new automatic report notice does not resume the preceding execution after a restart", async t => {
  const { runUnattendedTurn } = await import("@/lib/chat/unattended");
  const { chatId, runId, startedAt } = await workspace();
  await db.agentStep.create({ data: { runId, position: 1, kind: "tool", toolName: "createTask",
    input: { title: "Unrelated earlier write" }, state: "running", startedAt } });
  const ordinary = languageModel.doStream.bind(languageModel);
  const prompts: string[] = [];
  t.mock.method(languageModel, "doStream", async (options: LanguageModelV3CallOptions) => {
    prompts.push(JSON.stringify(options.prompt));
    return ordinary(options);
  });
  const result = await runUnattendedTurn({ chatId, text: "Review the attached report.", callSource: "chat", source: "chat",
    notice: reportNotice, signal: new AbortController().signal });
  assert.equal(result.status, "succeeded");
  assert.equal(prompts.length, 1);
  assert.doesNotMatch(prompts[0], /Unrelated earlier write|Execution evidence from/);
  assert.equal(prompts[0].includes(runId), false);
});

test("approval recovery checks linked writes across decisions without changing the original page or reading other turns", async () => {
  const { chatId, grantId, runId, startedAt } = await workspace();
  const time = (seconds: number) => new Date(+startedAt + seconds * 1000);
  await db.agentStep.createMany({ data: Array.from({ length: 9 }, (_, index) => ({
    runId, position: index + 1, kind: "tool", toolName: "readProjectFile", state: "done", input: { grantId, path: "document-" + index },
  })) });
  const question = await db.message.create({ data: { chatId, role: "user", content: "Continue", createdAt: time(2) } });
  const other = await db.chat.create({ data: { title: "Other conversation" } });
  const stage = async (title: string, startedAt: Date, owner = chatId) => {
    const run = await db.agentRun.create({ data: { chatId: owner, goal: title, startedAt, status: "succeeded",
      stopReason: "awaiting-approval", finishedAt: startedAt } });
    await db.agentStep.create({ data: { runId: run.id, kind: "tool", parentToolCallId: "worker", position: 1,
      toolName: "createTask", input: { title }, state: "running", startedAt } });
    return run.id;
  };
  const earlier = await stage("earlier", time(-1));
  const first = await stage("first decision", time(3));
  const second = await stage("second decision", time(5));
  await stage("unlinked", time(6));
  const foreign = await stage("other chat", time(6), other.id);
  await db.message.create({ data: { chatId, role: "user", content: "Next request", createdAt: time(7) } });
  const later = await stage("later", time(8));
  const live = await stage("current process", new Date());
  await db.backgroundTerminalCommand.create({ data: { id: randomUUID(), runId: first, grantId, grantRevision: startedAt.toISOString(),
    startedAt: time(3), command: "append receipt" } });
  const reply = await db.message.create({ data: { chatId, role: "assistant", createdAt: time(4),
    content: pendingApproval(second, [earlier, first, foreign, later, live]) } });
  for (const source of [undefined, { runId, visibleHistory: [] }]) {
    const evidence = await readRestartEvidence(chatId, question.id, grantId, [], source, { approvalReplyId: reply.id });
    const history = evidence?.history;
    assert.ok(history);
    assert.equal(history.runId, runId);
    assert.equal(history.unknown, 0);
    assert.equal(history.records.length, 9);
    assert.doesNotMatch(evidence.text, /document-0|decision|append receipt/);
    assert.match((await readRestartPage(chatId, history, runId, 8)).text, /document-0/);
    await assert.rejects(readRestartPage(chatId, history, second), { code: "FORBIDDEN" });
    for (const title of ["first decision", "second decision"]) {
      assert.equal(await matchesUnconfirmedOperation(history, "createTask", { title }), true, title);
    }
    for (const title of ["unlinked", "earlier", "later", "other chat", "current process"]) {
      assert.equal(await matchesUnconfirmedOperation(history, "createTask", { title }), false, title);
    }
    assert.equal(await matchesUnconfirmedOperation(history, "runTerminalCommand", { command: "append receipt" }), true);
  }
});

test("approval recovery pages only the linked unknown operations still in scope", async () => {
  const { chatId, runId, grantId, startedAt } = await workspace();
  await db.agentRun.update({ where: { id: runId }, data: { status: "succeeded", stopReason: "awaiting-approval", finishedAt: startedAt } });
  await db.message.create({ data: { chatId, role: "assistant", clientMessageId: "reply", content: pendingApproval(runId) } });
  await db.agentStep.createMany({ data: Array.from({ length: 70 }, (_, index) => ({
    runId, position: index + 1, kind: "tool", toolName: "createTask", input: { title: "job-" + index }, state: "running", startedAt,
  })) });
  await db.agentStep.create({ data: { runId, position: 71, kind: "tool", toolName: "createTask",
    input: { title: "not started" }, state: "waiting_approval", startedAt } });
  const command = { runId, grantId, grantRevision: startedAt.toISOString(), startedAt };
  await db.backgroundTerminalCommand.createMany({ data: [
    { ...command, id: randomUUID(), command: "receipt missing" },
    { ...command, id: randomUUID(), command: "older permission", grantRevision: new Date(+startedAt - 1).toISOString() },
    { ...command, id: randomUUID(), command: "already settled", result: { status: "completed", exitCode: 0,
      stdout: "", stderr: "", outputOmitted: false, finishedAt: startedAt.toISOString() } },
  ] });
  const history = (await readRestartEvidence(chatId, undefined, grantId, [], undefined, { approvalReplyId: "reply" }))?.history;
  assert.ok(history);
  assert.equal(history.runId, runId);
  assert.equal(history.unknown, 71);
  assert.equal(history.records.length, 71);
  assert.equal((await readRestartPage(chatId, history, runId)).nextOffset, 8);
  const last = await readRestartPage(chatId, history, runId, 64);
  assert.match(last.text, /receipt missing/);
  assert.equal(last.nextOffset, null);
  assert.equal(await matchesUnconfirmedOperation(history, "createTask", { title: "job-0" }), true);
  assert.equal(await matchesUnconfirmedOperation(history, "createTask", { title: "not started" }), false);
  for (const command of ["older permission", "already settled"]) {
    assert.equal(await matchesUnconfirmedOperation(history, "runTerminalCommand", { command }), false);
  }
  await db.directoryGrant.update({ where: { id: grantId }, data: { updatedAt: new Date() } });
  await assert.rejects(matchesUnconfirmedOperation(history, "runTerminalCommand", { command: "receipt missing" }), { code: "FORBIDDEN" });
  await assert.rejects(readRestartPage(chatId, history, runId), { code: "FORBIDDEN" });
});

test("visible parent results do not hide a delegated action with the same call ID", async () => {
  const { chatId, runId } = await workspace();
  await db.agentStep.createMany({ data: [
    { runId, position: 1, kind: "tool", toolName: "runSubagent", toolCallId: "call0", state: "done" },
    { runId, position: 2, kind: "tool", toolName: "sendMessage", toolCallId: "call0", parentToolCallId: "call0", state: "done", output: { receipt: "sent-once" } },
  ] });
  const evidence = await readRestartEvidence(chatId, "continue", undefined, [
    { role: "user", content: "Check progress" },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "call0", toolName: "runSubagent", output: { type: "text", value: "Report" } }] },
    { role: "user", content: "Continue" },
  ]);
  assert.match(evidence?.text ?? "", /sendMessage.*sent-once/);
  assert.doesNotMatch(evidence!.text, /Step 1 /);
});

test("unconfirmed file writes require a fresh decision across equivalent relative paths", async () => {
  const { chatId, runId, grantId } = await workspace();
  for (const [index, path] of ["./docs/first.txt/", "docs/second.txt"].entries()) {
    await recordStep({ runId, position: index + 1, kind: "tool", toolName: "editProjectFile", input: { grantId, path } });
  }
  const evidence = await readRestartEvidence(chatId, undefined, grantId, [], { runId, visibleHistory: [] });
  const matches = (path: string) => matchesUnconfirmedOperation(evidence?.history, "editProjectFile", { grantId, path });
  assert.equal(await matches("docs/first.txt"), true);
  assert.equal(await matches(".\\docs\\second.txt\\"), true);
  assert.equal(await matches("./docs/second.txt "), true);
  assert.equal(await matches("./docs/third.txt"), false);
});

test("a shortened path or a command cut off at a space still matches the unresolved operation", async () => {
  const { chatId, runId, grantId } = await workspace();
  const { summarizeForRecord } = await import("@/tools/execution");
  const path = "abc/".repeat(50) + "draft.txt";
  await recordStep({ runId, position: 1, kind: "tool", toolName: "editProjectFile", input: summarizeForRecord({ grantId, path }) });
  const command = "echo " + "a".repeat(194) + " done";
  await recordStep({ runId, position: 2, kind: "tool", toolName: "runTerminalCommand", input: summarizeForRecord({ grantId, command }) });
  const evidence = await readRestartEvidence(chatId, undefined, grantId, [], { runId, visibleHistory: [] });
  assert.equal(await matchesUnconfirmedOperation(evidence?.history, "editProjectFile", { grantId, path }), true);
  assert.equal(await matchesUnconfirmedOperation(evidence?.history, "runTerminalCommand", { grantId, command }), true);
});

test("restart evidence identifies an earlier skill page without inserting its instructions", async () => {
  const { chatId, runId, grantId } = await workspace();
  const input = { packageId: "sample", path: "SKILL.md" };
  await db.agentStep.create({ data: { runId, position: 1, kind: "tool", toolName: "readPluginSkill",
    state: "done", input, output: { ...input, offset: 0, contents: "STALE_GUIDANCE" } } });
  const evidence = await readRestartEvidence(chatId, undefined, grantId, [], { runId, visibleHistory: [] });
  assert.ok(evidence);
  assert.match(evidence.text, /readPluginSkill.*SKILL\.md/);
  assert.doesNotMatch(evidence.text, /STALE_GUIDANCE/);
});

test("restart evidence identifies each delegated directory even when a long query fills the input excerpt", async () => {
  const { chatId, runId, grantId } = await workspace();
  for (const [index, directory] of ["alpha", "beta"].entries()) {
    await db.agentStep.create({ data: { runId, position: index + 1, kind: "tool", state: "done",
      parentToolCallId: `parent-${index}`, toolName: "searchProjectFiles",
      input: { grantId, literal: "q".repeat(200), delegatedDirectory: directory }, output: { path: "notes.txt" } } });
  }
  const evidence = await readRestartEvidence(chatId, undefined, grantId, [], { runId, visibleHistory: [] });
  const [, first, second] = evidence!.text.split(/\n(?=Step \d+ )/);
  assert.match(first, /Step 1 .*Delegated directory: "alpha".*notes\.txt/s);
  assert.match(second, /Step 2 .*Delegated directory: "beta".*notes\.txt/s);
});

test("delegation under full access still requires a fresh decision before repeating an unknown command", async t => {
  const { root, chatId, runId, grantId } = await workspace();
  const { createChatToolSet } = await import("@/tools/execution");
  const command = process.platform === "win32" ? "Add-Content duplicate.txt done" : "echo done >> duplicate.txt";
  await recordStep({ runId, position: 1, kind: "tool", toolName: "runTerminalCommand", input: { grantId, command } });
  const evidence = await readRestartEvidence(chatId, undefined, grantId, [], { runId, visibleHistory: [] });
  assert.equal(evidence?.history?.unknown, 1);
  const resumed = await db.agentRun.create({ data: { chatId, goal: "Continue" } });
  const tools = await createChatToolSet({ modelRef: CHAT_MODEL_REF, chatId, runId: resumed.id, restartHistory: evidence.history });
  const original = languageModel.doGenerate.bind(languageModel);
  let calls = 0;
  t.mock.method(languageModel, "doGenerate", async options => {
    if (!JSON.stringify(options.prompt).includes("You are a sub-agent of RiA")) return original(options);
    const first = calls++ === 0;
    return {
      content: first ? [{ type: "tool-call", toolName: "runTerminalCommand", toolCallId: "call0", input: JSON.stringify({ grantId, command }) }]
        : [{ type: "text", text: "Report" }],
      finishReason: { unified: first ? "tool-calls" : "stop", raw: undefined }, warnings: [],
      usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } },
    };
  });
  const outcome = await tools.runSubagent.execute!({ task: "Check the receipt", title: "Check", access: "inherit" }, { toolCallId: "call0", messages: [] }) as { status: string; notRun: unknown[] };
  assert.equal(calls, 2);
  assert.equal(outcome.status, "done");
  assert.equal(existsSync(join(root, "duplicate.txt")), false);
  assert.equal(outcome.notRun.length, 1);
  const step = await db.agentStep.findFirstOrThrow({ where: { runId: resumed.id, toolName: "runTerminalCommand" } });
  assert.equal(step.state, "skipped");
});

test("an automatic continuation can page again after approval and cannot reuse it for a second unknown command", async t => {
  const { root, chatId, runId, grantId } = await workspace();
  const command = (file: string) => process.platform === "win32" ? `Add-Content ${file} done` : `echo done >> ${file}`;
  const first = command("first.txt"), second = command("second.txt");
  await recordStep({ runId, position: 1, kind: "tool", toolName: "runTerminalCommand", input: { grantId, command: first } });
  await recordStep({ runId, position: 2, kind: "tool", toolName: "runTerminalCommand", input: { grantId, command: second } });
  await db.agentStep.createMany({ data: Array.from({ length: 8 }, (_, index) => ({
    runId, position: index + 3, kind: "tool", toolName: "readProjectFile", input: { grantId, path: index ? `document-${index}` : "page-two-only.txt" }, state: "done",
  })) });
  const prompts: string[] = [];
  t.mock.method(languageModel, "doStream", async options => {
    prompts.push(JSON.stringify(options.prompt));
    const step = prompts.length;
    assert.ok(step <= 4, "a repeated command must wait for a separate decision");
    return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      const page = step === 1 || step === 3;
      controller.enqueue({ type: "tool-call", toolCallId: `call-${step}`, toolName: page ? "readConversationHistory" : "runTerminalCommand",
        input: JSON.stringify(page ? { restartRunId: runId, offset: 8 } : { grantId, command: step === 2 ? first : second }) });
      controller.enqueue({ type: "finish", finishReason: { unified: "tool-calls", raw: undefined },
        usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } } });
      controller.close();
    } }) };
  });
  const pending = async () => {
    const row = await db.message.findFirstOrThrow({ where: { chatId, role: "assistant" } });
    assert.doesNotMatch(row.content, /page-two-only/);
    const saved = decodePersistedAssistantToolMessage(row.content)!;
    assert.equal(saved.completion?.delivery, "waiting_approval");
    return { id: row.clientMessageId ?? row.id, call: saved.tools.at(-1)! };
  };
  await wireText(await send(chatId, user("continue")));
  assert.equal(prompts.length, 2);
  assert.doesNotMatch(prompts[0], /page-two-only/);
  assert.match(prompts[1], /page-two-only/);
  assert.equal(existsSync(join(root, "first.txt")), false);
  const { id, call } = await pending();
  assert.equal(call.toolCallId, "call-2");
  await wireText(await send(chatId, user("continue"), { id, role: "assistant", parts: [{ type: "tool-runTerminalCommand", state: "approval-responded",
    toolCallId: call.toolCallId, input: call.input, approval: { id: call.approval!.id, approved: true } }] }));
  assert.equal(prompts.length, 4);
  assert.match(prompts[2], /unknown outcomes: 2/);
  assert.match(prompts[3], /page-two-only/);
  assert.equal((await pending()).call.toolCallId, "call-4");
  assert.equal(readFileSync(join(root, "first.txt"), "utf8").trim(), "done");
  assert.equal(existsSync(join(root, "second.txt")), false);
});

test("a rejected preflight keeps background completion and undo notices for the next accepted turn", async t => {
  const { root, chatId, runId, grantId } = await workspace();
  await applyProjectEdit(await bindProjectEdit({ grantId, path: "reverted.txt", content: "draft" }), undefined, { chatId, runId });
  assert.equal((await applyUndo(chatId, [runId]))[0].status, "undone");
  const input = await bindTerminalApproval({ grantId, command: "echo done", runInBackground: true });
  await runTerminalCommand(input, undefined, null, { chatId });
  // Await the session itself. A model-side check would consume the very
  // notice this test needs, and shell startup time depends on runner load.
  const sessions = (globalThis as { __riaTerminalSessions?: Map<string, { done: Promise<void> }> }).__riaTerminalSessions;
  const session = sessions?.get(input.binding.sessionId);
  assert.ok(session);
  await session.done;
  assert.ok(getTerminalSession(input.binding.sessionId).finishedAt);
  writeFileSync(join(root, "AGENTS.md"), "a".repeat(LOCAL_FILE_LIMITS.fileBytes + 1));
  const calls = t.mock.method(languageModel, "doStream");
  const refused = await send(chatId, user("retry"));
  assert.equal(refused.status, 413);
  assert.equal(calls.mock.calls.length, 0);
  assert.match(prepareUndoContext(chatId)!.text, /reverted.txt/);
  assert.ok((await prepareBackgroundCommandContext(chatId))?.text.includes(input.binding.sessionId));
  writeFileSync(join(root, "AGENTS.md"), "Use complete sentences.");
  assert.match(await wireText(await send(chatId, user("retry"))), /Generated answer/);
  const prompt = JSON.stringify(calls.mock.calls[0].arguments[0].prompt);
  assert.match(prompt, /reverted.txt/);
  assert.ok(prompt.includes(input.binding.sessionId));
  assert.equal(prepareUndoContext(chatId), undefined);
  assert.equal(await prepareBackgroundCommandContext(chatId), undefined);
});
