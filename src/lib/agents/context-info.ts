export const taskContextModes = ["fresh", "summary", "fork"] as const;
const reasons = ["window", "scope", "unavailable", "summary-failed", "allowance", "constraints"] as const;

export type TaskContextMode = typeof taskContextModes[number];
/** Missing actual means the child stopped or was blocked before applying a mode. */
export type TaskContextRecord = {
  requested: TaskContextMode;
  actual?: TaskContextMode;
  reason?: typeof reasons[number];
};
export type TaskContextInfo = TaskContextRecord & { actual: TaskContextMode };

/** Only mode metadata travels with a run or its saved tool receipt. */
export function readTaskContextInfo(value: unknown): TaskContextRecord | undefined {
  if (!value || typeof value !== "object") return;
  const fields = value as Record<string, unknown>;
  const requested = taskContextModes.find(mode => mode === fields.requested);
  const actual = taskContextModes.find(mode => mode === fields.actual);
  const reason = reasons.find(code => code === fields.reason);
  if (!requested || (fields.actual !== undefined && !actual) || (fields.reason !== undefined && !reason)) return;
  return { requested, ...(actual && { actual }), ...(reason && { reason }) };
}
