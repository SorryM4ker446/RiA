export const taskContextModes = ["fresh", "summary", "fork"] as const;
const reasons = ["window", "scope", "unavailable", "summary-failed", "allowance", "constraints"] as const;

export type TaskContextMode = typeof taskContextModes[number];

/** In-memory inputs shared by the parent, delegation checks and handoff planner. */
export type ParentFileLine = { line: number; text: string; startColumn?: number; truncated?: true; nextColumn?: number };
export type ParentRecord =
  | { kind: "user" | "assistant"; text: string }
  | { kind: "readProjectFile"; grantId: string; path: string; hash: string; lines: ParentFileLine[] }
  | { kind: "readDocument"; documentId: string; contentHash: string; offset: number; text: string };

export type ParentContext = {
  chatId: string; runId: string | null;
  summary: string; excerpts: string; omittedSummary: boolean;
  incompleteRequest?: boolean;
  records: readonly ParentRecord[]; updates: readonly string[];
};

export type TaskContextInput = {
  task: string; runId?: string | null;
  context?: TaskContextMode; parentContext?: ParentContext;
};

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
