import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createTestDatabase } from "../helpers/database";

const cleanup = createTestDatabase();
const { db } = await import("@/db");
const { listRuns, reconcileInterruptedRuns } = await import("@/lib/agent/run-history");
const { UNKNOWN_STEP_OUTCOME } = await import("@/lib/agent/run-budget");
const { matchesUnconfirmedOperation, readRestartEvidence } = await import("@/lib/chat/restart-evidence");
const { encodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
const { awaitsApproval } = await import("@/lib/conversations/query");
after(async () => { await db.$disconnect(); cleanup(); });

const startedAt = new Date(1000), finishedAt = new Date(2000);

for (const status of ["cancelled", "failed", "succeeded"]) {
  test(`a tool with no receipt under a ${status} answer requires verification after restart`, async () => {
    const { id: chatId } = await db.chat.create({ data: { title: "Lost receipt" } });
    await db.message.create({ data: { chatId, role: "user", content: "Schedule the briefing", createdAt: new Date(0) } });
    const run = await db.agentRun.create({ data: {
      chatId, status, startedAt, finishedAt, goal: "Schedule the briefing", stopReason: "original-reason",
    } });
    const input = { title: "Briefing" };
    const step = await db.agentStep.create({ data: {
      runId: run.id, kind: "tool", toolName: "createTask", position: 1, startedAt, input,
    } });
    // The next turn may arrive before the execution panel has ever been opened.
    const evidence = await readRestartEvidence(chatId, "next", undefined, []);
    assert.match(evidence?.text ?? "", /createTask.*outcome unknown.*Briefing/);
    assert.equal(await matchesUnconfirmedOperation(evidence?.history, "createTask", input), true);
    assert.equal(await matchesUnconfirmedOperation(evidence?.history, "createTask", { title: "Other" }), false);
    const stored = await db.agentStep.findUniqueOrThrow({ where: { id: step.id } });
    assert.deepEqual([stored.state, stored.errorCode], ["cancelled", UNKNOWN_STEP_OUTCOME]);
    assert.ok(stored.finishedAt);
    const [view] = await listRuns(chatId);
    assert.equal(view.canResume, true);
    assert.equal(view.steps[0].finishedAt, stored.finishedAt.toISOString());
    assert.deepEqual(await db.agentRun.findUnique({ where: { id: run.id } }), run);
  });
}

test("a settled approval survives recovery of a background operation", async () => {
  const { id: chatId } = await db.chat.create({ data: { title: "Approval" } });
  const run = await db.agentRun.create({ data: {
    chatId, status: "succeeded", stopReason: "awaiting-approval", startedAt, finishedAt, goal: "Schedule",
  } });
  const content = encodePersistedAssistantToolMessage({
    type: "assistant-tool-message", runId: run.id, text: "", completion: { delivery: "waiting_approval" },
    tools: [{ toolName: "createTask", toolCallId: "schedule", input: {}, state: "approval-requested", approval: { id: "pending" } }],
  });
  await db.message.create({ data: { chatId, role: "assistant", content, clientMessageId: "reply" } });
  await db.agentStep.createMany({ data: [
    { runId: run.id, position: 1, kind: "approval", state: "waiting_approval", startedAt, finishedAt },
    { runId: run.id, position: 2, kind: "tool", toolName: "sendMessage", parentToolCallId: "child", startedAt },
  ] });
  const [view] = await listRuns(chatId);
  assert.deepEqual([view.messageId, view.status, view.stopReason], ["reply", "succeeded", "awaiting-approval"]);
  assert.deepEqual(view.steps.map(step => [step.state, step.errorCode]), [
    ["waiting_approval", null], ["cancelled", UNKNOWN_STEP_OUTCOME],
  ]);
  assert.equal(await awaitsApproval(chatId), true);
});

test("only open records in the selected chat are interrupted and two readers settle them once", async () => {
  const { id: chatId } = await db.chat.create({ data: { title: "Previous service" } });
  const previous = { chatId, startedAt, goal: "Wait for approval", status: "waiting_approval" };
  const settled = await db.agentRun.create({ data: { ...previous, finishedAt } });
  const outside = await db.agentRun.create({ data: { ...previous, chatId: null } });
  const open = await db.agentRun.create({ data: previous });
  await db.agentStep.create({ data: { runId: open.id, kind: "tool", position: 1, startedAt, state: "waiting_approval" } });
  const counts = await Promise.all([reconcileInterruptedRuns(chatId), reconcileInterruptedRuns(chatId)]);
  assert.deepEqual(counts.sort(), [0, 1]);
  assert.deepEqual(await db.agentRun.findUnique({ where: { id: settled.id } }), settled);
  assert.deepEqual(await db.agentRun.findUnique({ where: { id: outside.id } }), outside);
  const run = await db.agentRun.findUniqueOrThrow({ where: { id: open.id }, include: { steps: true } });
  assert.equal(run.status, "paused");
  assert.deepEqual([run.steps[0].state, run.steps[0].errorCode], ["cancelled", "INTERRUPTED"]);
  assert.deepEqual(run.steps[0].finishedAt, run.finishedAt);
});

test("a failed recovery rolls back its steps and exposes the failure to the execution panel", async () => {
  const { id: chatId } = await db.chat.create({ data: { title: "Interrupted" } });
  const { id: runId } = await db.agentRun.create({ data: { chatId, goal: "Schedule", startedAt } });
  const step = await db.agentStep.create({ data: { runId, kind: "tool", position: 1, startedAt } });
  await db.$executeRawUnsafe(`CREATE TRIGGER refuse_recovery BEFORE UPDATE OF status ON agent_runs
    WHEN NEW.status = 'paused' BEGIN SELECT RAISE(ABORT, 'refused'); END`);
  try {
    await assert.rejects(listRuns(chatId));
    assert.deepEqual(await db.agentStep.findUnique({ where: { id: step.id } }), step);
  } finally { await db.$executeRawUnsafe("DROP TRIGGER refuse_recovery"); }
  const [view] = await listRuns(chatId);
  assert.equal(view.status, "paused");
  assert.equal(view.steps[0].errorCode, UNKNOWN_STEP_OUTCOME);
});

test("a wall clock adjustment cannot make a live run look interrupted", async t => {
  const { id: chatId } = await db.chat.create({ data: { title: "Current service" } });
  const run = await db.agentRun.create({ data: { chatId, goal: "In progress" } });
  const later = Date.now() + 3_600_000;
  t.mock.method(Date, "now", () => later);
  assert.equal(await reconcileInterruptedRuns(chatId), 0);
  assert.deepEqual(await db.agentRun.findUnique({ where: { id: run.id } }), run);
});


test("diagnostics preserve budget categories and omit arbitrary errors and execution details", async () => {
  const { exportExecutionDiagnostics } = await import("@/lib/scheduler/history");
  const errors = ["step-budget", "cost-budget", "deadline-exceeded", "failure-budget", "run-budget-unreadable", "step-budget private example"];
  const attempt = await db.agentRun.create({ data: {
    goal: "private example", status: "failed", finishedAt: new Date(),
    steps: { create: errors.map((errorCode, index) => ({
      position: index + 1, kind: "tool", state: "skipped", errorCode, finishedAt: new Date(), input: { value: "private example" },
    })) },
  } });
  await db.scheduledRun.createMany({ data: errors.map(errorCode => ({
    kind: "prompt", requestId: "private example", status: "failed", errorCode, finishedAt: new Date(),
  })) });
  const diagnostics = await exportExecutionDiagnostics();
  const allowed = [...errors.slice(0, -1), "other"];
  assert.deepEqual(diagnostics.scheduled.map(row => row.errorCode).sort(), [...allowed].sort());
  const run = diagnostics.agents.find(row => row.steps.length === errors.length);
  assert.deepEqual(run?.steps.map(step => step.errorCode), allowed);
  const exported = JSON.stringify(diagnostics);
  assert.ok(!exported.includes("private example"));
  assert.ok(!exported.includes(attempt.id));
});
