import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, beforeEach, test, type TestContext } from "node:test";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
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
const { decodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
const { listRuns, recordStep } = await import("@/lib/agent/runs");
const { readRestartEvidence, readRestartPage, selectRestartPage, matchesUnconfirmedOperation } = await import("@/lib/chat/restart-evidence");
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
  assert.ok(prepareBackgroundCommandContext(chatId)?.text.includes(input.binding.sessionId));
  writeFileSync(join(root, "AGENTS.md"), "Use complete sentences.");
  assert.match(await wireText(await send(chatId, user("retry"))), /Generated answer/);
  const prompt = JSON.stringify(calls.mock.calls[0].arguments[0].prompt);
  assert.match(prompt, /reverted.txt/);
  assert.ok(prompt.includes(input.binding.sessionId));
  assert.equal(prepareUndoContext(chatId), undefined);
  assert.equal(prepareBackgroundCommandContext(chatId), undefined);
});
