import assert from "node:assert/strict";
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider";
import { after, beforeEach, test, type TestContext } from "node:test";
import { NextRequest } from "next/server";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";
import { CHAT_MODEL_REF, seedTestModelPreferences } from "../helpers/model-library";
import { languageModel, resetProviderState } from "../helpers/model-provider";

const cleanup = createTestDatabase();
process.env.RIA_TEST_PROVIDER = "1";
const { db } = await import("@/db");
const { startRun, finishRun, cancelRun } = await import("@/lib/agent/runs");
const { hasReportToContinue, pendingSubagentReports, onSubagentEvent, onSubagentFinished, startSubagent, releaseTaskReports }
  = await import("@/lib/agents/subagents");
const { settleSubagentWork, startConversationSubagent } = await import("@/lib/agents/subagent-continuation");
const { compactionsSettled } = await import("@/lib/chat/compaction");
const chat = await import("@/app/api/chat/route");

beforeEach(async (t: TestContext) => {
  t.mock.method(console, "info", () => {});
  resetProviderState();
  globalThis.__riaRateLimitStore?.clear();
  process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
  await seedTestModelPreferences(db);
});
after(async () => { await compactionsSettled(); await db.$disconnect(); cleanup(); });

async function askForReports(chatId: string) {
  const response = await chat.POST(new NextRequest("http://localhost/api/chat", {
    method: "POST", headers: { cookie: localAccessCookie(), "content-type": "application/json" },
    body: JSON.stringify({ chatId, model: CHAT_MODEL_REF, messages: [
      { id: "next", role: "user", parts: [{ type: "text", text: "What did you find?" }] },
    ] }),
  }));
  assert.equal(response.status, 200, await response.text());
  await settleSubagentWork(chatId, new AbortController().signal);
}

for (const status of ["failed", "cancelled"] as const) {
  test(`a background report saved after its parent ${status} waits for the user's next turn`, async t => {
    const { id: chatId } = await db.chat.create({ data: { title: "Deferred report" } });
    const parent = await startRun({ chatId, goal: "Verify the receipt" });
    const before = languageModel.doStreamCalls.length;
    // The child has handed its result to storage, so a stop can no longer
    // change it. Settle the parent before that write publishes the report.
    const save = db.subagentRun.update;
    assert.ok(Reflect.set(db.subagentRun, "update", async (...args: Parameters<typeof save>) => {
      if (status === "cancelled") await cancelRun(parent.id, "stopped-by-user");
      else await finishRun(parent.id, "failed", "provider-error");
      return save(...args);
    }));
    t.after(() => { Reflect.set(db.subagentRun, "update", save); });
    const child = await startConversationSubagent({
      chatId, runId: parent.id, title: "Late verification", task: "Check the receipt", background: true,
      modelRef: CHAT_MODEL_REF, parentToolCallId: "verify", userText: [],
    });
    assert.equal((await child.outcome).status, "done");
    assert.equal((await db.agentRun.findUniqueOrThrow({ where: { id: parent.id } })).status, status);
    await settleSubagentWork(chatId, new AbortController().signal);
    assert.equal(languageModel.doStreamCalls.length, before);
    assert.equal(await db.message.count({ where: { chatId } }), 0);
    assert.equal(await hasReportToContinue(chatId), false);
    assert.deepEqual((await pendingSubagentReports(chatId)).ids, [child.id]);

    await askForReports(chatId);
    assert.equal(languageModel.doStreamCalls.length, before + 1);
    assert.match(JSON.stringify(languageModel.doStreamCalls.at(-1)?.prompt), /Late verification/);
    assert.equal(await db.message.count({ where: { chatId, role: "user" } }), 1);
    assert.deepEqual((await pendingSubagentReports(chatId)).ids, []);
    assert.equal((await db.subagentRun.findUniqueOrThrow({ where: { id: child.id } })).delivered, true);
  });
}

test("an empty stored report cannot establish that a background task was verified", async () => {
  const { id: chatId } = await db.chat.create({ data: { title: "Missing report text" } });
  const { id } = await db.subagentRun.create({ data: { id: "sa_000000000099", chatId, toolCallId: "inspect", title: "Check",
    task: "Inspect", status: "done", background: true, finishedAt: new Date() } });
  for (const report of [null, "  \n", "Checked the files."]) {
    await db.subagentRun.update({ where: { id }, data: { report } });
    for (const mode of ["pending", "wake"] as const) {
      const batch = await pendingSubagentReports(chatId, [], null, [], mode);
      assert.deepEqual(batch.ids, [id]);
      assert.equal(batch.unverified, !report?.trim());
    }
  }
});

test("claiming a notice rejects reports from another conversation without consuming the local report", async () => {
  const { deliverSubagentReports, ReportsAlreadyDelivered } = await import("@/lib/agents/subagents");
  const chat = await db.chat.create({ data: { title: "First" } });
  const other = await db.chat.create({ data: { title: "Other" } });
  const ids = ["sa_000000000097", "sa_000000000098"];
  await db.subagentRun.createMany({ data: ids.map((id, index) => ({
    id, chatId: index ? other.id : chat.id, toolCallId: id, title: "Check", report: "Result", task: "Inspect",
    status: "done", background: true, finishedAt: new Date(),
  })) });
  await assert.rejects(db.$transaction(tx => deliverSubagentReports(tx, ids, chat.id)), ReportsAlreadyDelivered);
  assert.equal(await db.subagentRun.count({ where: { id: { in: ids }, delivered: false } }), 2);
});

test("only a successful parent in this chat can wake it for a linked report", async () => {
  const { id: chatId } = await db.chat.create({ data: { title: "Report owner" } });
  const other = await db.chat.create({ data: { title: "Other chat" } });
  const foreign = await startRun({ chatId: other.id, goal: "Unrelated" });
  await finishRun(foreign.id, "succeeded");
  const active = await startRun({ chatId, goal: "In progress" });
  const paused = await startRun({ chatId, goal: "Interrupted" });
  await finishRun(paused.id, "paused", "interrupted-by-restart");
  const add = (runId: string) => db.subagentRun.create({ data: {
    id: `report-${runId}`, chatId, runId, toolCallId: "launch", title: "Check", task: "Verify",
    background: true, status: "failed", error: "provider-error", finishedAt: new Date(),
  } });
  for (const runId of [foreign.id, "missing", active.id, paused.id]) await add(runId);
  assert.equal(await hasReportToContinue(chatId), false);
  await finishRun(active.id, "succeeded");
  assert.equal(await hasReportToContinue(chatId), true, "a legitimate failure report still wakes the chat");
  assert.equal((await pendingSubagentReports(chatId)).ids.length, 4);
  assert.deepEqual((await pendingSubagentReports(chatId, [], null, [], "wake")).ids, [`report-${active.id}`]);
});

test("an automatic notice does not deliver another turn's stopped work, even on its next model step", async t => {
  const { id: chatId } = await db.chat.create({ data: { title: "Mixed results" } });
  const failed = await startRun({ chatId, goal: "Earlier check" });
  await finishRun(failed.id, "failed");
  const cancelled = await startRun({ chatId, goal: "Abandoned check" });
  await cancelRun(cancelled.id, "stopped-by-user");
  const saved = await startRun({ chatId, goal: "Latest check" });
  await finishRun(saved.id, "succeeded");
  const rows = [
    ["deferred-failed", failed.id, "done"], ["deferred-cancelled", cancelled.id, "failed"],
    ["deferred-stopped", saved.id, "stopped"], ["deferred-interrupted", saved.id, "interrupted"],
    ["automatic-done", saved.id, "done"], ["automatic-failed", saved.id, "failed"], ["automatic-legacy", null, "done"],
  ] as const;
  await db.subagentRun.createMany({ data: rows.map(([id, runId, status], index) => ({
    id, chatId, runId, toolCallId: id, title: id, task: "Verify", report: id + " result", background: true, status,
    scheduled: id === "automatic-failed", finishedAt: new Date(1000 + index),
  })) });
  const prompts: string[] = [];
  const stream = languageModel.doStream.bind(languageModel);
  t.mock.method(languageModel, "doStream", async (options: LanguageModelV3CallOptions) => {
    prompts.push(JSON.stringify(options.prompt));
    if (prompts.length > 1) return stream(options);
    // Two more reports arrive between the automatic notice and its next
    // step. This step must apply the same rules as the initial selection.
    await db.subagentRun.createMany({ data: [failed, saved].map(parent => ({
      id: parent === saved ? "automatic-late" : "deferred-late", chatId, runId: parent.id, toolCallId: "late",
      title: "Later", task: "Verify", report: "New result", background: true, status: "done", finishedAt: new Date(),
    })) });
    return { stream: new ReadableStream({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.enqueue({ type: "tool-call", toolCallId: "search", toolName: "searchKnowledge", input: '{"query":"receipt"}' });
      controller.enqueue({ type: "finish", finishReason: { unified: "tool-calls" },
        usage: { inputTokens: { total: 100 }, outputTokens: { total: 10 } } });
      controller.close();
    } }) };
  });
  await settleSubagentWork(chatId, new AbortController().signal);
  assert.equal(prompts.length, 2);
  const [notice, following] = prompts;
  assert.doesNotMatch(prompts.join(" "), /deferred-/);
  assert.match(notice, /automatic-done/);
  assert.match(notice, /automatic-failed/);
  assert.match(notice, /automatic-legacy/);
  assert.doesNotMatch(notice, /automatic-late/);
  assert.match(following, /automatic-late/);
  assert.equal(await hasReportToContinue(chatId), false);
  const deferred = [...rows.slice(0, 4).map(([id]) => id), "deferred-late"];
  assert.deepEqual((await pendingSubagentReports(chatId)).ids, deferred);
  await askForReports(chatId);
  assert.equal(prompts.length, 3);
  for (const id of deferred) assert.ok(prompts[2].includes(id));
  assert.deepEqual((await pendingSubagentReports(chatId)).ids, []);
});

for (const lookup of ["unrelated", "by ID", "list"] as const) {
  test(`a late automatic report keeps its own spending limits during a foreground notice (${lookup})`, async t => {
    const { modelCallSource } = await import("@/lib/models/call-context");
    const { id: chatId } = await db.chat.create({ data: { title: "Late automatic report" } });
    const add = (id: string, scheduled: boolean) => db.subagentRun.create({ data: {
      id, chatId, toolCallId: id, title: id, task: "Verify", report: id + " result", scheduled,
      background: true, status: "done", finishedAt: new Date(),
    } });
    await add(`early-manual-${lookup}`.replaceAll(" ", "-"), false);
    const id = "late-automatic-" + lookup.replaceAll(" ", "-");
    const calls: { source: string; prompt: string }[] = [];
    const stream = languageModel.doStream.bind(languageModel);
    t.mock.method(languageModel, "doStream", async (options: LanguageModelV3CallOptions) => {
      calls.push({ source: modelCallSource(), prompt: JSON.stringify(options.prompt) });
      if (calls.length > 1) return stream(options);
      await add(id, true);
      return { stream: new ReadableStream({ start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] });
        const action = lookup === "unrelated" ? { toolName: "searchKnowledge", input: { query: "receipt" } }
          : { toolName: "checkSubagents", input: lookup === "list" ? {} : { id } };
        controller.enqueue({ type: "tool-call", toolCallId: "search", toolName: action.toolName, input: JSON.stringify(action.input) });
        controller.enqueue({ type: "finish", finishReason: { unified: "tool-calls" },
          usage: { inputTokens: { total: 100 }, outputTokens: { total: 10 } } });
        controller.close();
      } }) };
    });
    await settleSubagentWork(chatId, new AbortController().signal);
    assert.deepEqual(calls.map(call => call.source), ["chat", "chat", "scheduled"]);
    assert.match(calls[0].prompt, /early-manual/);
    if (lookup === "by ID") assert.ok(!calls[1].prompt.includes(id + " result"));
    else assert.ok(!calls[1].prompt.includes(id));
    assert.ok(calls[2].prompt.includes(id + " result"));
    assert.deepEqual((await pendingSubagentReports(chatId)).ids, []);
  });
}

test("deferred reports cannot fill the automatic notice or dilute a scheduled report's spending limit", async () => {
  const { id: chatId } = await db.chat.create({ data: { title: "Report overflow" } });
  const parent = await startRun({ chatId, goal: "Stopped" });
  await finishRun(parent.id, "failed");
  const base = { chatId, background: true, status: "done", toolCallId: "launch", title: "Report", task: "Verify", report: "Complete" };
  await db.subagentRun.createMany({ data: Array.from({ length: 120 }, (_, index) => ({
    ...base, id: `deferred-report-${index}`, runId: parent.id, scheduled: false, finishedAt: new Date(index),
  })) });
  await db.subagentRun.createMany({ data: [
    { ...base, id: "eligible-manual", scheduled: false, finishedAt: new Date(1001) },
    { ...base, id: "eligible-scheduled", scheduled: true, finishedAt: new Date(1002) },
  ] });
  assert.ok(!(await pendingSubagentReports(chatId)).ids.includes("eligible-manual"));
  const selected = await pendingSubagentReports(chatId, [], null, [], "wake");
  assert.deepEqual(selected.ids, ["eligible-manual", "eligible-scheduled"]);
  assert.equal(selected.scheduled, true);
  assert.deepEqual((await pendingSubagentReports(chatId, selected.ids, null, selected.previews, "wake")).ids, []);
});

test("a task's live report ownership also applies to automatic notices", async t => {
  const { runInTurn } = await import("@/lib/agent/turn-context");
  const { id: chatId } = await db.chat.create({ data: { title: "Owned result" } });
  const taskRunId = "task-owner";
  const child = await runInTurn({ ended: false, taskRunId, notify() {} }, () => startSubagent({
    chatId, title: "Task report", task: "Verify", background: true, modelRef: CHAT_MODEL_REF,
    parentToolCallId: "launch", userText: [],
  }));
  t.after(() => releaseTaskReports(taskRunId, true));
  assert.equal((await child.outcome).status, "done");
  await settleSubagentWork(chatId, new AbortController().signal);
  assert.equal(await hasReportToContinue(chatId), false);
  assert.deepEqual((await pendingSubagentReports(chatId, [], null, [], "wake")).ids, []);
  assert.deepEqual((await pendingSubagentReports(chatId, [], taskRunId)).ids, [child.id]);
});

test("observer failures cannot interrupt later listeners or expose private sub-agent details", async t => {
  const { id: chatId } = await db.chat.create({ data: { title: "Observers" } });
  const diagnostics: unknown[][] = [], heard: string[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => diagnostics.push(args));
  const failure = new Error("private report data");
  t.after(onSubagentEvent(event => {
    if (event.status === "running") throw failure;
    return Promise.reject(failure);
  }));
  t.after(onSubagentEvent(event => { heard.push(event.status); }));
  t.after(onSubagentFinished(() => { throw failure; }));
  t.after(onSubagentFinished(() => Promise.reject(failure)));
  t.after(onSubagentFinished((_chatId, outcome) => { heard.push("finished-" + outcome.status); }));
  const child = await startSubagent({
    chatId, title: "Check", task: "Inspect", background: false, modelRef: CHAT_MODEL_REF, parentToolCallId: "launch", userText: [],
  });
  assert.equal((await child.outcome).status, "done");
  assert.deepEqual(heard, ["running", "done", "finished-done"]);
  assert.deepEqual(diagnostics, Array.from({ length: 4 }, () => ["subagent.listener_failed"]));
});
