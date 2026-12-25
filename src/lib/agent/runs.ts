import { db } from "@/db";
import { canExecuteForRun, liveSubagents, stopLiveSubagent } from "@/lib/agents/live-subagents";
import { decodePersistedAssistantToolMessage } from "@/lib/ai/ui-message";
import { resolveRunMessage } from "./run-messages";
import { stopTerminalCommandsForRun } from "@/lib/terminal/live-sessions";
import { backgroundLaunchId } from "@/lib/terminal/background-records";
import type { Prisma } from "@prisma/client";
import { ApiError } from "@/lib/server/api-error";

import { t } from "@/lib/locale";
/**
 * Execution records.
 *
 * A run is one assistant turn that used tools. It exists so three things can be
 * true at once: the reader can see what was done and what it produced, the work
 * follows any recorded limits, and stopping the
 * remaining steps is a recorded fact rather than a disappearance.
 *
 * Starting a tool-enabled turn and reserving a step require database success.
 * Reporting an outcome after the work already happened is best-effort. An
 * unreadable or unrecordable budget must never authorize a side effect.
 */

export type RunStatus = "running" | "waiting_approval" | "paused" | "succeeded" | "failed" | "cancelled";
export type StepState = "running" | "waiting_approval" | "done" | "failed" | "skipped" | "denied" | "cancelled";
export const RESTART_INTERRUPTION = "interrupted-by-restart";
export const UNKNOWN_STEP_OUTCOME = "OUTCOME_UNKNOWN";

export const DEFAULT_BUDGET = { maxSteps: null, maxFailures: null, deadlineMs: null } as const;

export type RunBudget = {
  maxSteps: number | null;
  maxFailures: number | null;
  deadlineMs: number | null;
  maxCostUsd: number | null;
};

function budgetOf(run: RunBudget): RunBudget {
  return { maxSteps: run.maxSteps, maxFailures: run.maxFailures, deadlineMs: run.deadlineMs, maxCostUsd: run.maxCostUsd };
}

function runGoal(original: string, updates: readonly string[] = []) {
  return [original.slice(0, 500), ...updates].join("\n[User update] ");
}

export async function recordRunInstructions(id: string, chatId: string, original: string, updates: readonly string[]) {
  const goal = runGoal(original, updates);
  const saved = await db.agentRun.updateMany({ where: { id, chatId, status: "running" }, data: { goal } });
  if (!saved.count) throw new ApiError({ code: "CONFLICT", message: t("server.conversation.changed") });
}

export async function startRun(params: { chatId: string | null; goal: string; updates?: readonly string[]; budget?: Partial<RunBudget> }) {
  const budget = { ...DEFAULT_BUDGET, ...params.budget };
  return db.agentRun.create({
    data: {
      chatId: params.chatId,
      goal: runGoal(params.goal, params.updates),
      status: "running",
      maxSteps: budget.maxSteps,
      maxFailures: budget.maxFailures,
      deadlineMs: budget.deadlineMs,
      maxCostUsd: budget.maxCostUsd ?? null,
    },
  });
}

/**
 * Whether another step may start. A refused step is a recorded decision, not an
 * error: the answer continues with what it already has.
 */
export async function checkRunAllowance(runId: string, subagentId?: string): Promise<{ allowed: boolean; reason: string | null }> {
  return readRunAllowance(db, runId, subagentId);
}

async function readRunAllowance(client: Prisma.TransactionClient, runId: string, subagentId?: string, parentToolCallId?: string): Promise<{ allowed: boolean; reason: string | null }> {
  const run = await client.agentRun.findUnique({ where: { id: runId } });
  if (!run) return { allowed: false, reason: "run-missing" };
  if (!canExecuteForRun(run, subagentId, parentToolCallId)) return { allowed: false, reason: `run-${run.status}` };
  if (run.deadlineMs !== null && Date.now() - run.startedAt.getTime() > run.deadlineMs) {
    await client.agentRun.updateMany({ where: { id: runId, finishedAt: null }, data: { status: "failed", stopReason: "deadline-exceeded", finishedAt: new Date() } });
    return { allowed: false, reason: "deadline-exceeded" };
  }
  if (run.maxSteps !== null && await client.agentStep.count({ where: { runId } }) >= run.maxSteps) return { allowed: false, reason: "step-budget" };
  if (run.maxFailures !== null && await client.agentStep.count({ where: { runId, state: "failed" } }) >= run.maxFailures) return { allowed: false, reason: "failure-budget" };
  if (run.maxCostUsd !== null && run.spentCostUsd >= run.maxCostUsd) return { allowed: false, reason: "cost-budget" };
  return { allowed: true, reason: null };
}

/** Reserve budget and a unique position before any tool side effect. */
export async function reserveRunStep(params: { runId: string; toolName: string; toolCallId?: string; parentToolCallId?: string; subagentId?: string; input?: unknown }) {
  return db.$transaction(async tx => {
    const allowance = await readRunAllowance(tx, params.runId, params.subagentId, params.parentToolCallId);
    if (!allowance.allowed) return { step: null, reason: allowance.reason };
    const latest = await tx.agentStep.aggregate({ where: { runId: params.runId }, _max: { position: true } });
    const step = await tx.agentStep.create({ data: {
      runId: params.runId, position: (latest._max.position ?? 0) + 1,
      kind: "tool", toolName: params.toolName, toolCallId: params.toolCallId, parentToolCallId: params.parentToolCallId ?? null, state: "running",
      ...(params.input === undefined ? {} : { input: params.input as Prisma.InputJsonValue }),
    } });
    return { step, reason: null };
  });
}

/**
 * The next free step position for a run.
 *
 * Counted from the rows the run already holds rather than from zero in each
 * caller, because positions are unique per run: a second tool set built for the
 * same run restarted its own counter at 1, collided with the index, and lost
 * the step entirely.
 */
export async function nextStepPositionForRun(runId: string | null): Promise<number> {
  if (!runId) return 1;
  const count = await db.agentStep.count({ where: { runId } }).catch(() => 0);
  return count + 1;
}

export async function recordStep(params: {
  runId: string;
  position: number;
  kind: "tool" | "approval" | "answer" | "note";
  toolName?: string;
  state?: StepState;
  input?: unknown;
  output?: unknown;
  errorCode?: string | null;
  finished?: boolean;
}) {
  return db.agentStep.create({
    data: {
      runId: params.runId,
      position: params.position,
      kind: params.kind,
      toolName: params.toolName ?? null,
      state: params.state ?? "running",
      input: params.input === undefined ? undefined : (params.input as never),
      output: params.output === undefined ? undefined : (params.output as never),
      errorCode: params.errorCode ?? null,
      finishedAt: params.finished ? new Date() : null,
    },
  });
}

export async function updateStep(stepId: string, data: { state?: StepState; output?: unknown; errorCode?: string | null; finished?: boolean }) {
  return db.agentStep.updateMany({
    where: { id: stepId, finishedAt: null },
    data: {
      ...(data.state ? { state: data.state } : {}),
      ...(data.output === undefined ? {} : { output: data.output as never }),
      ...(data.errorCode === undefined ? {} : { errorCode: data.errorCode }),
      ...(data.finished ? { finishedAt: new Date() } : {}),
    },
  });
}

/** The operation may have taken effect. If its receipt cannot be saved,
 * close only a still-open step and tell the caller to withhold verification.
 * Never repeat the operation or replace a concurrent cancellation. */
export async function finishToolStep(id: string, data: { state: StepState; output?: unknown; errorCode?: string | null }) {
  try {
    return (await updateStep(id, { ...data, finished: true })).count === 1;
  } catch {
    console.error("agent.step.receipt_failed");
    await updateStep(id, { state: data.state === "skipped" ? "skipped" : "failed",
      errorCode: UNKNOWN_STEP_OUTCOME, finished: true }).catch(() => console.error("agent.step.close_failed"));
    return false;
  }
}

/**
 * Closes a run, and only the first close counts.
 *
 * A run that already holds a finish keeps the outcome it was closed with. The
 * turn closing its own run would otherwise overwrite the deadline refusal a
 * step recorded while it was being refused, leaving a run that was stopped for
 * running out of time reading as a plain success.
 */
export async function finishRun(runId: string, status: RunStatus, reason?: string) {
  await db.agentRun.updateMany({
    where: { id: runId, finishedAt: null },
    data: { status, stopReason: reason ?? null, finishedAt: new Date() },
  });
  return db.agentRun.findUnique({ where: { id: runId } });
}

/** Null means the run has no model-step ceiling. */
export async function runStepCeiling(runId: string | null) {
  if (!runId) return null;
  const run = await db.agentRun.findUniqueOrThrow({ where: { id: runId }, select: { maxSteps: true } });
  return run.maxSteps;
}

/**
 * Whether the run still has room for another step.
 *
 * This is the same decision the tool wrapper makes, exposed separately so the
 * model's stop condition can ask it. Without that, a stopped or over-budget run
 * stopped taking *tool* steps but kept issuing provider requests, because the
 * refusal came back as an ordinary tool result the SDK treated as a completed
 * step. Failing closed matters here for the same reason as in the tool wrapper:
 * a run whose budget cannot be read is exactly the run worth stopping.
 */
export async function runStillAllowsStep(runId: string | null): Promise<boolean> {
  if (!runId) return true;
  const allowance = await checkRunAllowance(runId).catch(() => ({ allowed: false, reason: "run-budget-unreadable" }));
  return allowance.allowed;
}

/** Stops a run and marks its unfinished steps, so nothing appears to be in flight. */
export async function cancelRun(runId: string, reason: string) {
  const cancelled = await db.$transaction(async tx => {
    const finishedAt = new Date();
    const open = { in: ["running", "waiting_approval"] };
    const updated = await tx.agentRun.updateMany({
      where: { id: runId, status: open, finishedAt: null },
      data: { status: "cancelled", stopReason: reason, finishedAt },
    });
    if (updated.count) await tx.agentStep.updateMany({
      where: { runId, state: open, finishedAt: null },
      data: { state: "cancelled", finishedAt },
    });
    return updated.count;
  });
  if (cancelled) {
    for (const child of liveSubagents.values()) {
      if (child.runId === runId) stopLiveSubagent(child);
    }
    stopTerminalCommandsForRun(runId);
  }
  const run = await db.agentRun.findUnique({ where: { id: runId } });
  if (!run) throw new ApiError({ code: "NOT_FOUND", message: t("server.run.notFound") });
  return run;
}

export type RunView = {
  usageIds?: string[];
  messageId?: string;
  id: string;
  chatId: string | null;
  goal: string;
  status: RunStatus;
  stopReason: string | null;
  canResume?: boolean;
  startedAt: string;
  finishedAt: string | null;
  budget: RunBudget & { spentCostUsd: number };
  steps: {
    id: string;
    position: number;
    kind: string;
    toolName: string | null;
    toolCallId?: string | null;
    /** A task sub-agent's call: the call that started the sub-agent. */
    parentToolCallId?: string | null;
    state: StepState;
    input?: unknown;
    output: unknown;
    errorCode: string | null;
    startedAt: string;
    finishedAt: string | null;
  }[];
};

/**
 * A run that was in flight when the process went away cannot still be running.
 * Marking it interrupted is what keeps a restart from replaying anything: the
 * record says the turn stopped and waits for a decision, instead of the next
 * request picking up where an answer that never finished left off.
 */
export function currentProcessStart() {
  // Derived from the process itself, not remembered from the first call: a
  // remembered "now" is later than every run started since the server booted, so
  // the first look at the records marked a run that is still in flight as
  // interrupted — and reloading the module restarted that clock.
  return Date.now() - process.uptime() * 1000;
}

export async function reconcileInterruptedRuns(chatId?: string) {
  const startedAt = currentProcessStart();
  const open = { in: ["running", "waiting_approval"] };
  const orphans = await db.agentRun.findMany({
    // A background child may still have had a tool in flight after the parent
    // was settled. Reconcile the step without reopening or changing that reply.
    where: { chatId, startedAt: { lt: new Date(startedAt) }, OR: [
      { status: open },
      { steps: { some: { parentToolCallId: { not: null }, state: open } } },
    ] },
    select: { id: true },
  });
  if (orphans.length === 0) return 0;
  const ids = orphans.map(run => run.id);
  const finishedAt = new Date();
  return db.$transaction(async tx => {
    await tx.agentStep.updateMany({
      where: { runId: { in: ids }, state: "waiting_approval" },
      data: { state: "cancelled", errorCode: "INTERRUPTED", finishedAt },
    });
    // A tool may have changed something before it could record a result.
    await tx.agentStep.updateMany({
      where: { runId: { in: ids }, state: "running" },
      data: { state: "cancelled", errorCode: UNKNOWN_STEP_OUTCOME, finishedAt },
    });
    const { count } = await tx.agentRun.updateMany({
      where: { id: { in: ids }, status: open },
      data: { status: "paused", stopReason: RESTART_INTERRUPTION, finishedAt },
    });
    return count;
  });
}

export async function listRuns(chatId: string, limit = 20): Promise<RunView[]> {
  // Cheap and self-healing: a stale "running" row is corrected the first time
  // anyone looks at the records after a restart.
  await reconcileInterruptedRuns(chatId).catch(() => 0);
  const processStart = new Date(currentProcessStart());
  const runs = await db.agentRun.findMany({
    where: { chatId },
    orderBy: { startedAt: "desc" },
    take: limit,
    include: {
      steps: { orderBy: { position: "asc" } },
      backgroundCommands: { where: { startedAt: { lt: processStart } }, select: { id: true }, take: 1 },
    },
  });
  // The list may contain only the newest stage of a resumed answer.
  const messages = await Promise.all(runs.map(async run => {
    const message = await resolveRunMessage(chatId, run);
    if (!message) return {};
    const usageIds = decodePersistedAssistantToolMessage(message.content)?.runIds;
    return { messageId: message.clientMessageId?.trim() || message.id, ...(usageIds?.length ? { usageIds } : {}) };
  }));
  return runs.map((run, index) => ({
    ...messages[index],
    id: run.id,
    chatId: run.chatId,
    goal: run.goal,
    status: run.status as RunStatus,
    stopReason: run.stopReason,
    canResume: (run.status === "paused" && run.stopReason === RESTART_INTERRUPTION)
      || (run.finishedAt !== null && run.startedAt < processStart && (run.backgroundCommands.length > 0
        || run.steps.some(step => step.errorCode === UNKNOWN_STEP_OUTCOME || backgroundLaunchId(step)))),
    startedAt: run.startedAt.toISOString(),
    finishedAt: run.finishedAt?.toISOString() ?? null,
    budget: { ...budgetOf(run), spentCostUsd: run.spentCostUsd },
    steps: run.steps.map((step) => ({
      id: step.id,
      position: step.position,
      kind: step.kind,
      toolName: step.toolName,
      toolCallId: step.toolCallId,
      ...(step.parentToolCallId ? { parentToolCallId: step.parentToolCallId } : {}),
      input: step.input,
      state: step.state as StepState,
      output: step.output,
      errorCode: step.errorCode,
      startedAt: step.startedAt.toISOString(),
      finishedAt: step.finishedAt?.toISOString() ?? null,
    })),
  }));
}
