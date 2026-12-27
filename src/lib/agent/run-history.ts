import { performance } from "node:perf_hooks";
import { db } from "@/db";
import { decodePersistedAssistantToolMessage } from "@/lib/ai/ui-message";
import { backgroundLaunchId } from "@/lib/terminal/background-records";
import { UNKNOWN_STEP_OUTCOME, type RunBudget, type RunStatus, type StepState } from "./run-budget";
import { resolveRunMessage } from "./run-messages";

export const RESTART_INTERRUPTION = "interrupted-by-restart";

function budgetOf(run: RunBudget): RunBudget {
  return { maxSteps: run.maxSteps, maxFailures: run.maxFailures, deadlineMs: run.deadlineMs, maxCostUsd: run.maxCostUsd };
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

/** Node fixes this timestamp at process startup. Recomputing it from the
 * wall clock and uptime can move it past active runs after a clock change. */
export function currentProcessStart() {
  return Math.floor(performance.timeOrigin);
}

export async function reconcileInterruptedRuns(chatId?: string) {
  const previous = { chatId, startedAt: { lt: new Date(currentProcessStart()) } };
  const open = { status: { in: ["running", "waiting_approval"] }, finishedAt: null };
  const executing = { state: "running", finishedAt: null };

  // Keep ordinary history reads read-only. Repeat the conditions on each
  // write so concurrent readers cannot overwrite an earlier settlement.
  const pending = await db.agentRun.findFirst({
    where: { ...previous, OR: [open, { steps: { some: executing } }] },
    select: { id: true },
  });
  if (!pending) return 0;

  const finishedAt = new Date();
  const interrupted = { ...previous, ...open };
  const [, , runs] = await db.$transaction([
    // Only an interrupted wait proves the action had not started. Saved
    // approvals still belong to their messages and can be answered normally.
    db.agentStep.updateMany({
      where: { run: interrupted, state: "waiting_approval", finishedAt: null },
      data: { state: "cancelled", errorCode: "INTERRUPTED", finishedAt },
    }),
    // A stopped reply or a background child can leave a tool without a
    // receipt even after the owner settled. Its effect may already exist.
    db.agentStep.updateMany({
      where: { run: previous, ...executing },
      data: { state: "cancelled", errorCode: UNKNOWN_STEP_OUTCOME, finishedAt },
    }),
    db.agentRun.updateMany({
      where: interrupted,
      data: { status: "paused", stopReason: RESTART_INTERRUPTION, finishedAt },
    }),
  ]);
  return runs.count;
}

export async function listRuns(chatId: string, limit = 20): Promise<RunView[]> {
  await reconcileInterruptedRuns(chatId);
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
