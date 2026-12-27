export type RunStatus = "running" | "waiting_approval" | "paused" | "succeeded" | "failed" | "cancelled";
export type StepState = "running" | "waiting_approval" | "done" | "failed" | "skipped" | "denied" | "cancelled";
export const UNKNOWN_STEP_OUTCOME = "OUTCOME_UNKNOWN";

export type RunBudget = {
  maxSteps: number | null;
  maxFailures: number | null;
  deadlineMs: number | null;
  maxCostUsd: number | null;
};

export const DEFAULT_BUDGET: RunBudget = { maxSteps: null, maxFailures: null, deadlineMs: null, maxCostUsd: null };

export function isBudgetRefusal(reason?: string | null) {
  return reason === "step-budget" || reason === "failure-budget" || reason === "cost-budget" || reason === "deadline-exceeded";
}

/** A reservation already spent its step. It still needs permission to act
 * after asynchronous preparation, including any new failures or charges. */
export function budgetRefusal(run: RunBudget & { startedAt: Date; spentCostUsd: number }, usage: {
  steps: number | "reserved"; failures: number; now: number;
}) {
  if (run.deadlineMs !== null && usage.now - run.startedAt.getTime() > run.deadlineMs) return "deadline-exceeded";
  if (run.maxSteps !== null && usage.steps !== "reserved" && usage.steps >= run.maxSteps) return "step-budget";
  if (run.maxFailures !== null && usage.failures >= run.maxFailures) return "failure-budget";
  if (run.maxCostUsd !== null && run.spentCostUsd >= run.maxCostUsd) return "cost-budget";
  return null;
}
