import { db } from "@/db";
import { stopRunSubagents } from "@/lib/agents/live-subagents";
import { stopTerminalCommandsForRun } from "@/lib/terminal/live-sessions";
import { DEFAULT_BUDGET, UNKNOWN_STEP_OUTCOME, type RunBudget, type RunStatus, type StepState } from "./run-budget";
import { readRunAllowance, type RunExecution } from "./run-permission";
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

export { DEFAULT_BUDGET, UNKNOWN_STEP_OUTCOME, type RunBudget, type RunStatus, type StepState };
export { checkRunAllowance } from "./run-permission";
export type { RunView } from "./run-history";

function runGoal(original: string, updates: readonly string[] = []) {
  return [original.slice(0, 500), ...updates].join("\n[User update] ");
}

export async function recordRunInstructions(id: string, chatId: string, original: string, updates: readonly string[]) {
  const goal = runGoal(original, updates);
  const saved = await db.agentRun.updateMany({ where: { id, chatId, status: "running", finishedAt: null }, data: { goal } });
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

/** Reserve budget and a unique position before any tool side effect. */
export async function reserveRunStep(params: RunExecution & { toolName: string; toolCallId?: string; input?: unknown },
  onReserved?: (id: string) => void) {
  if (params.subagentId && !params.parentToolCallId) return { step: null, reason: "run-mismatch" };
  return db.$transaction(async tx => {
    const allowance = await readRunAllowance(tx, params);
    if (!allowance.allowed) return { step: null, reason: allowance.reason };
    const latest = await tx.agentStep.aggregate({ where: { runId: params.runId }, _max: { position: true } });
    const step = await tx.agentStep.create({ data: {
      runId: params.runId, position: (latest._max.position ?? 0) + 1,
      kind: "tool", toolName: params.toolName, toolCallId: params.toolCallId, parentToolCallId: params.parentToolCallId ?? null, state: "running",
      ...(params.input === undefined ? {} : { input: params.input as Prisma.InputJsonValue }),
    } });
    // Make the reservation visible to its live owner before another
    // transaction can observe the committed row and cancel this run.
    onReserved?.(step.id);
    return { step, reason: null };
  });
}

/** The live owner observed cancellation before handing this step to a tool.
 * A simultaneous stop from the execution panel may have closed it first.
 * Refine only that provisional outcome, never an actual tool receipt. */
export async function cancelUndispatchedStep(id: string) {
  try {
    const result = await db.agentStep.updateMany({
      where: { id, OR: [{ state: "running", finishedAt: null }, { state: "cancelled", errorCode: UNKNOWN_STEP_OUTCOME }] },
      data: { state: "cancelled", errorCode: "INTERRUPTED", finishedAt: new Date() },
    });
    return result.count === 1;
  } catch {
    console.error("agent.step.close_failed");
    return false;
  }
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
  const saved = await db.agentRun.findUnique({ where: { id: runId } });
  // A successfully delivered reply can leave background work running. A
  // later, losing attempt to close that reply must not stop its children.
  if (saved?.status === "failed" || saved?.status === "cancelled") stopRunSubagents(runId);
  return saved;
}

/** Stops a run and marks its unfinished steps, so nothing appears to be in flight. */
export async function cancelRun(runId: string, reason: string) {
  const run = await db.$transaction(async tx => {
    const finishedAt = new Date();
    await tx.agentRun.updateMany({
      where: { id: runId, status: { in: ["running", "waiting_approval"] }, finishedAt: null },
      data: { status: "cancelled", stopReason: reason, finishedAt },
    });
    // The stream can acknowledge its abort before this explicit stop
    // reaches the database. Preserve the first reason and finish cleanup.
    const saved = await tx.agentRun.findUnique({ where: { id: runId } });
    if (saved?.status !== "cancelled") return saved;
    await tx.agentStep.updateMany({
      where: { runId, state: "waiting_approval", finishedAt: null },
      data: { state: "cancelled", finishedAt },
    });
    await tx.agentStep.updateMany({
      where: { runId, state: "running", finishedAt: null },
      data: { state: "cancelled", errorCode: UNKNOWN_STEP_OUTCOME, finishedAt },
    });
    return saved;
  });
  if (!run) throw new ApiError({ code: "NOT_FOUND", message: t("server.run.notFound") });
  if (run.status === "cancelled") {
    stopRunSubagents(runId);
    stopTerminalCommandsForRun(runId);
  }
  return run;
}
