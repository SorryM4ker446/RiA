import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { createTestDatabase } from "../helpers/database";

const cleanup = createTestDatabase();
const { db } = await import("@/db");
const { startRun, reserveRunStep, checkRunAllowance, cancelRun, finishRun, finishToolStep, UNKNOWN_STEP_OUTCOME } = await import("@/lib/agent/runs");
const { beginToolStep } = await import("@/lib/agent/tool-runtime");
const { createModelRuntime } = await import("@/lib/agent/model-runtime");
const { liveSubagents } = await import("@/lib/agents/live-subagents");
beforeEach(async () => { await db.agentStep.deleteMany({}); await db.agentRun.deleteMany({}); });
after(async () => { await db.$disconnect(); cleanup(); });

test("new runs can exceed the former step, failure and elapsed-time ceilings", async () => {
  const run = await startRun({ chatId: null, goal: "Keep working until the model finishes" });
  assert.equal(run.maxSteps, null);
  assert.equal(run.maxFailures, null);
  assert.equal(run.deadlineMs, null);
  const runtime = createModelRuntime({ runId: run.id });
  for (let i = 0; i < 40; i++) runtime.stepFinished();
  assert.equal(await runtime.canContinue(), true);
  await db.agentRun.update({ where: { id: run.id }, data: { startedAt: new Date(Date.now() - 3_600_000) } });
  await db.agentStep.createMany({ data: Array.from({ length: 40 }, (_, i) => ({ runId: run.id, position: i + 1, kind: "tool", state: "failed", finishedAt: new Date() })) });
  assert.deepEqual(await checkRunAllowance(run.id), { allowed: true, reason: null });
  const next = await reserveRunStep({ runId: run.id, toolName: "searchKnowledge" });
  assert.equal(next.step?.position, 41);
  await cancelRun(run.id, "stopped-by-user");
  assert.deepEqual(await checkRunAllowance(run.id), { allowed: false, reason: "run-cancelled" });
});

test("historical budgets and explicit cost limits keep their recorded behavior", async () => {
  const run = await startRun({ chatId: null, goal: "Historical limits", budget: { maxSteps: 8, maxFailures: 2, deadlineMs: 120_000 } });
  const runtime = createModelRuntime({ runId: run.id });
  for (let i = 0; i < 7; i++) runtime.stepFinished();
  assert.equal(await runtime.canContinue(), true);
  runtime.stepFinished();
  assert.equal(await runtime.canContinue(), false);
  assert.equal(runtime.refusal, "step-budget");
  await db.agentStep.createMany({ data: [1, 2].map(position => ({ runId: run.id, position, kind: "tool", state: "failed" })) });
  assert.equal((await checkRunAllowance(run.id)).reason, "failure-budget");
  const cost = await startRun({ chatId: null, goal: "Recorded cost", budget: { maxCostUsd: 1 } });
  await db.agentRun.update({ where: { id: cost.id }, data: { spentCostUsd: 1 } });
  assert.equal((await checkRunAllowance(cost.id)).reason, "cost-budget");
});

for (const action of ["model", "tool"] as const) {
  test(`a ${action} checkpoint cannot combine old spending with fresh step counts`, async t => {
    const run = await startRun({ chatId: null, goal: "Shared budget", budget: { maxCostUsd: 1, maxFailures: 2 } });
    const owner = { runId: run.id };
    const step = action === "tool" ? await beginToolStep(owner, { toolName: "review", input: {} }, {}) : undefined;
    assert.ok(!step || step.allowed);
    const read = db.agentRun.findUnique;
    t.after(() => { db.agentRun.findUnique = read; });
    db.agentRun.findUnique = (async args => {
      db.agentRun.findUnique = read;
      const row = await read.call(db.agentRun, args);
      await db.agentRun.update({ where: { id: run.id }, data: { spentCostUsd: 1 } });
      return row;
    }) as typeof read;
    if (step) {
      await assert.rejects(step.requirePermission(), { reason: "cost-budget" });
      await step.settle({ state: "skipped" });
    } else {
      const runtime = createModelRuntime(owner);
      assert.equal(await runtime.canContinue(), false);
      assert.equal(runtime.refusal, "cost-budget");
    }
  });
}

test("explicit cancellation settles outstanding steps even if the stream recorded the stop first", async () => {
  const run = await startRun({ chatId: null, goal: "Stop during delivery" });
  const { step } = await reserveRunStep({ runId: run.id, toolName: "editProjectFiles" });
  assert.ok(step);
  await db.agentStep.createMany({ data: [
    { runId: run.id, position: 2, kind: "approval", state: "waiting_approval" },
    { runId: run.id, position: 3, kind: "tool", state: "done", finishedAt: new Date() },
  ] });
  const stopped = await finishRun(run.id, "cancelled", "stream-stop");
  const first = await cancelRun(run.id, "panel-stop");
  const read = () => db.agentStep.findMany({ where: { runId: run.id }, orderBy: { position: "asc" } });
  const settled = await read();
  assert.deepEqual(first, stopped);
  assert.deepEqual(settled.map(s => [s.state, s.errorCode, !!s.finishedAt]), [
    ["cancelled", UNKNOWN_STEP_OUTCOME, true], ["cancelled", null, true], ["done", null, true],
  ]);
  assert.equal(await finishToolStep(step.id, { state: "done", output: { late: true } }), false);
  assert.deepEqual(await cancelRun(run.id, "later-stop"), first);
  assert.deepEqual(await read(), settled);
});

test("only a failed or stopped owner releases its unfinished children, preserving settled work and other turns", async t => {
  const chatId = (await db.chat.create({ data: { title: "Background ownership" } })).id;
  const owner = await startRun({ chatId, goal: "Failed" });
  const other = await startRun({ chatId, goal: "Saved" });
  const child = (id: string, runId: string, settling = false) => {
    const controller = new AbortController();
    liveSubagents.set(id, { id, runId, chatId, toolCallId: id, background: true, controller, currentStep: null, settling });
    t.after(() => { liveSubagents.delete(id); });
    return controller.signal;
  };
  const active = child("active", owner.id);
  const saving = child("saving", owner.id, true);
  const sibling = child("sibling", other.id);
  await finishRun(other.id, "succeeded");
  await finishRun(other.id, "failed", "late");
  await cancelRun(other.id, "late");
  assert.equal(sibling.aborted, false);
  await finishRun(owner.id, "failed", "persistence-error");
  assert.deepEqual([active.aborted, saving.aborted, sibling.aborted], [true, false, false]);
});

test("a revised answer checks updated limits and stays stopped after a refusal", async () => {
  const run = await startRun({ chatId: null, goal: "Change limits while running" });
  const runtime = createModelRuntime({ runId: run.id });
  runtime.stepFinished();
  assert.equal(await runtime.canContinue(), true);
  await db.agentRun.update({ where: { id: run.id }, data: { maxSteps: 2 } });
  await runtime.requirePermission();
  runtime.stepFinished();
  assert.equal(runtime.refusal, null);
  assert.equal(await runtime.canContinue(), false);
  assert.equal(runtime.refusal, "step-budget");
  await db.agentRun.update({ where: { id: run.id }, data: { maxSteps: null } });
  await assert.rejects(runtime.requirePermission(), { code: "CONFLICT" });
  assert.equal(await createModelRuntime({ runId: run.id }).canContinue(), true);
});

test("a refused context may be refitted once, and cannot spend a charge that was withdrawn during the refit", async () => {
  const run = await startRun({ chatId: null, goal: "Retry one rejected prompt", budget: { maxCostUsd: 1 } });
  const runtime = createModelRuntime({ runId: run.id });
  const rejected = Object.assign(new Error("Context window exceeded"), { statusCode: 400 });
  const failure = async () => { throw rejected; };
  let refits = 0, resends = 0;
  await assert.rejects(runtime.recover(failure, async () => { refits++; return []; }, async () => {
    resends++;
    return failure();
  }), error => error === rejected);
  assert.deepEqual([refits, resends, runtime.completedSteps], [1, 1, 0]);
  await assert.rejects(runtime.recover(failure, async () => {
    await db.agentRun.update({ where: { id: run.id }, data: { spentCostUsd: 1 } });
    return [];
  }, async () => { resends++; }), { code: "CONFLICT" });
  assert.equal(runtime.refusal, "cost-budget");
  assert.equal(resends, 1);
});

test("cancellation during access verification prevents a retry even without a run ledger", async () => {
  const stop = new AbortController();
  const runtime = createModelRuntime({ signal: stop.signal }, { verifyTarget: async () => { stop.abort(); } });
  let touched = false;
  await assert.rejects(runtime.recover(async () => { throw new Error("Input is too long"); },
    async () => { touched = true; return []; }, async () => { touched = true; }), { name: "AbortError" });
  assert.equal(touched, false);
});


test("a reservation needs its live child, parent call and matching conversation", async t => {
  const chatId = (await db.chat.create({ data: { title: "Owner" } })).id;
  const run = await startRun({ chatId, goal: "Check delegation" });
  const child = { id: "verifier", runId: run.id, chatId, toolCallId: "original", background: true, controller: new AbortController(), currentStep: null };
  liveSubagents.set(child.id, child);
  t.after(() => { liveSubagents.delete(child.id); });
  const operation = { chatId, runId: run.id, subagentId: child.id, toolName: "searchKnowledge", parentToolCallId: child.toolCallId };
  for (const invalid of [{ chatId: "other" }, { parentToolCallId: undefined }, { parentToolCallId: "other" }, { subagentId: "unknown" }]) {
    assert.deepEqual(await reserveRunStep({ ...operation, ...invalid }), { step: null, reason: "run-mismatch" });
  }
  await db.agentRun.update({ where: { id: run.id }, data: { status: "succeeded" } });
  assert.equal((await reserveRunStep(operation)).step, null);
  await finishRun(run.id, "succeeded");
  assert.equal((await reserveRunStep(operation)).step?.position, 1);
  child.controller.abort();
  assert.deepEqual(await reserveRunStep(operation), { step: null, reason: "run-succeeded" });
  assert.equal(await db.agentStep.count({ where: { runId: run.id } }), 1);
});

for (const action of ["model", "tool"] as const) {
  test(`a template change before the final budget snapshot blocks the delegated ${action}`, async t => {
    const { prepareDelegation } = await import("@/lib/agents/task-runtime");
    const { parentCapabilities } = await import("@/lib/agent/delegation");
    const { executeRegisteredTool, getToolDescriptor } = await import("@/tools/catalog");
    const config = { name: "Review", instructions: "Review", tools: ["runSubagent", "saveKnowledgeEntry"],
      collections: [], templateId: "desk", templateRevision: 1 };
    const { id: chatId } = await db.chat.create({ data: { title: "Review", assistantConfig: config, approvalRule: "full" } });
    const { id: runId } = await startRun({ chatId, goal: "Review", budget: { maxFailures: 2 } });
    const owner = { chatId, runId, subagentId: "review", parentToolCallId: "child" };
    liveSubagents.set(owner.subagentId, { id: owner.subagentId, chatId, runId, toolCallId: owner.parentToolCallId,
      background: false, controller: new AbortController(), currentStep: null });
    const delegation = await prepareDelegation({ chatId, access: "inherit",
      parentCapabilities: parentCapabilities(null, config.tools.map(id => ({ id }))) });
    const original = db.$transaction;
    t.after(() => { db.$transaction = original; liveSubagents.delete(owner.subagentId); });
    let revoked = false, sent = false;
    db.$transaction = (async (...args) => {
      if (!revoked && (action === "model" || await db.agentStep.count({ where: { runId } }))) {
        revoked = true;
        await db.chat.update({ where: { id: chatId }, data: { assistantConfig: { ...config, tools: ["runSubagent"] } } });
      }
      return original.apply(db, args);
    }) as typeof db.$transaction;
    if (action === "model") {
      const runtime = createModelRuntime(owner, delegation.scope);
      await assert.rejects(runtime.requirePermission(), { code: "FORBIDDEN" });
    } else {
      const tool = { ...getToolDescriptor("saveKnowledgeEntry")!, execute: async () => { sent = true; return {}; } };
      await assert.rejects(executeRegisteredTool(tool, { key: "Note", value: "Keep", binding: { replaces: null } },
        { ...owner, delegation, trigger: "auto", automaticApproval: "allow" }), { code: "FORBIDDEN" });
    }
    assert.equal(revoked, true);
    assert.equal(sent, false);
    await db.chat.update({ where: { id: chatId }, data: { assistantConfig: config } });
    await assert.rejects(delegation.verifyWorkspace(), { code: "FORBIDDEN" });
  });
}

test("work already stopped at admission never reserves a position", async () => {
  const run = await startRun({ chatId: null, goal: "Canceled before launch", budget: { maxSteps: 1 } });
  await assert.rejects(beginToolStep({ runId: run.id }, { toolName: "searchKnowledge", input: {} }, {
    signal: AbortSignal.abort(), verifyAccess: async () => null,
  }), { name: "AbortError" });
  assert.equal(await db.agentStep.count({ where: { runId: run.id } }), 0);
  assert.equal((await checkRunAllowance(run.id)).allowed, true);
});

test("closing a step while access is being verified invalidates a late permission", async () => {
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const step = await beginToolStep(null, { toolName: "editProjectFile", input: {} }, {
    verifyAccess: async () => { await gate; return null; },
  });
  assert.ok(step.allowed);
  const waiting = step.canStart();
  const permission = step.requirePermission();
  await step.settle({ state: "cancelled" });
  resume();
  assert.equal(await waiting, false);
  await assert.rejects(permission, { reason: "step-closed" });
});

test("concurrent cleanup joins the first receipt and a missing receipt is reported just once", async t => {
  const run = await startRun({ chatId: null, goal: "Lost receipt" });
  const diagnostics: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) => { diagnostics.push(args); });
  let reported = 0;
  const step = await beginToolStep({ runId: run.id }, { toolName: "editProjectFiles", input: {} }, {
    verifyAccess: async () => null,
    onReceiptFailure() { reported++; throw new Error("observer details"); },
  });
  assert.ok(step.allowed);
  assert.ok(await step.recordProgress({ copied: 1 }));
  await cancelRun(run.id, "stop");
  const settling = step.settle({ state: "done", output: { copied: 2 } });
  assert.equal(step.settle({ state: "skipped" }), settling);
  await settling;
  assert.equal(reported, 1);
  assert.deepEqual(diagnostics, [["agent.step.observer_failed"]]);
  assert.equal(await step.recordProgress({ copied: 3 }), false);
  const record = await db.agentStep.findFirstOrThrow({ where: { runId: run.id } });
  assert.equal(record.state, "cancelled");
  assert.equal(record.errorCode, UNKNOWN_STEP_OUTCOME);
  assert.deepEqual(record.output, { copied: 1 });
});
