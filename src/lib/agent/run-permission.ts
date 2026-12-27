import type { Prisma } from "@prisma/client";
import { db } from "@/db";
import { canExecuteForRun } from "@/lib/agents/live-subagents";
import { budgetRefusal, isBudgetRefusal } from "./run-budget";

/** The run owns the ledger. Only the caller's current execution can spend it. */
export type RunExecution = {
  runId: string;
  chatId?: string | null;
  subagentId?: string;
  parentToolCallId?: string;
};

type Checkpoint = { reservedStepId?: string; completedSteps?: number };

export async function readRunAllowance(client: Prisma.TransactionClient, owner: RunExecution,
  checkpoint: Checkpoint = {}): Promise<{ allowed: boolean; reason: string | null }> {
  const { reservedStepId, completedSteps = 0 } = checkpoint;
  const { runId, chatId, subagentId, parentToolCallId } = owner;
  const run = await client.agentRun.findUnique({
    where: { id: runId, ...(reservedStepId ? { steps: { some: {
      id: reservedStepId, state: "running", finishedAt: null, parentToolCallId: parentToolCallId ?? null,
    } } } : {}) },
    select: { id: true, chatId: true, status: true, startedAt: true, finishedAt: true, stopReason: true,
      maxSteps: true, maxFailures: true, deadlineMs: true, maxCostUsd: true, spentCostUsd: true },
  });
  if (!run) return { allowed: false, reason: reservedStepId ? "step-closed" : "run-missing" };
  // Most checkpoints only need the run row. If limits require counting
  // steps, read the owner, spending and counts together in one snapshot.
  if (client === db && (run.maxFailures !== null || (!reservedStepId && run.maxSteps !== null))) {
    return db.$transaction(tx => readRunAllowance(tx, owner, checkpoint));
  }
  if (run.chatId !== null && chatId !== undefined && chatId !== run.chatId) return { allowed: false, reason: "run-mismatch" };
  if (!canExecuteForRun(run, subagentId, parentToolCallId)) {
    if (run.status === "failed" && run.stopReason && isBudgetRefusal(run.stopReason)) return { allowed: false, reason: run.stopReason };
    const openStatus = run.status === "running" || run.status === "waiting_approval";
    return { allowed: false, reason: openStatus ? "run-mismatch" : `run-${run.status}` };
  }
  const reason = budgetRefusal(run, {
    // A multi-call batch can spend more tool positions than model steps.
    // A resumed answer can use several model steps without calling a tool.
    steps: reservedStepId ? "reserved" : run.maxSteps === null ? 0
      : Math.max(completedSteps, await client.agentStep.count({ where: { runId } })),
    failures: run.maxFailures === null ? 0 : await client.agentStep.count({ where: { runId, state: "failed" } }),
    now: Date.now(),
  });
  // An expiry observed by a late child cannot change a settled parent.
  if (reason === "deadline-exceeded" && !run.finishedAt) {
    await client.agentRun.updateMany({ where: { id: runId, finishedAt: null, status: run.status },
      data: { status: "failed", stopReason: reason, finishedAt: new Date() } });
  }
  return { allowed: reason === null, reason };
}

export function checkRunAllowance(runId: string, subagentId?: string) {
  return readRunAllowance(db, { runId, subagentId });
}

export type ExecutionScope = {
  verifyTarget?: () => Promise<void>;
  verifyStoredAccess?: (client: Prisma.TransactionClient) => Promise<void>;
};

/** Inspect files before acquiring SQLite. The database then checks the
 * scope, approval and allowance together, including a reserved tool step.
 * A database write supplies its own transaction after preflight. */
export async function executionRefusal(owner: RunExecution | null, checkpoint: Checkpoint = {},
  scope?: ExecutionScope, verifyApproval?: (client: Prisma.TransactionClient) => Promise<string | null>,
  tx?: Prisma.TransactionClient) {
  if (!tx) await scope?.verifyTarget?.();
  const verifyStoredAccess = scope?.verifyStoredAccess;
  async function check(client: Prisma.TransactionClient) {
    await verifyStoredAccess?.(client);
    const refusal = await verifyApproval?.(client);
    if (refusal || !owner) return refusal ?? null;
    try { return (await readRunAllowance(client, owner, checkpoint)).reason; }
    catch {
      console.error("agent.run.allowance_failed");
      return "run-budget-unreadable";
    }
  }
  if (tx) return check(tx);
  return verifyStoredAccess || (owner && verifyApproval) ? db.$transaction(check) : check(db);
}
