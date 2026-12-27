export type LiveSubagent = {
  id: string;
  chatId: string;
  runId?: string | null;
  taskRunId?: string;
  toolCallId: string;
  background: boolean;
  controller: AbortController;
  settling?: boolean;
  currentStep: string | null;
  /** Calls in completed SDK steps, including failed calls. */
  toolCalls?: number;
};

// This process owns the controller. A persisted row left by a previous
// process cannot authorize a new step, even if it still says "running".
const state = globalThis as typeof globalThis & { __riaLiveSubagents?: Map<string, LiveSubagent> };
export const liveSubagents = state.__riaLiveSubagents ??= new Map<string, LiveSubagent>();

export function hasRunningBackgroundSubagents(chatId: string): boolean {
  for (const child of liveSubagents.values()) if (child.chatId === chatId && child.background) return true;
  return false;
}

/** During persistence, readers still need the live record, but a stop can
 * no longer change the result already handed to the database. */
export function stopLiveSubagent(child: LiveSubagent) {
  if (child.settling || child.controller.signal.aborted) return false;
  child.controller.abort(new DOMException("Stopped", "AbortError"));
  return true;
}

export function stopRunSubagents(runId: string) {
  for (const child of liveSubagents.values()) if (child.runId === runId) stopLiveSubagent(child);
}

/** An approval continuation can share a reply with earlier background work. */
export function stopReplySubagents(chatId: string, runIds: readonly string[]) {
  for (const child of liveSubagents.values()) {
    if (child.chatId === chatId && child.runId && runIds.includes(child.runId)) stopLiveSubagent(child);
  }
}

/** The parent remains the budget and history owner after its reply ends.
 * Only a live background child can still execute under that owner. */
export function canExecuteForRun(run: { id: string; chatId: string | null; status: string; finishedAt: Date | null }, subagentId?: string, parentToolCallId?: string) {
  const open = run.finishedAt === null && (run.status === "running" || run.status === "waiting_approval");
  if (!subagentId) return open;
  const child = liveSubagents.get(subagentId);
  return !!child && child.runId === run.id && child.chatId === run.chatId
    && (parentToolCallId === undefined || child.toolCallId === parentToolCallId)
    && !child.settling && !child.controller.signal.aborted
    && (open || (run.status === "succeeded" && run.finishedAt !== null && child.background));
}
