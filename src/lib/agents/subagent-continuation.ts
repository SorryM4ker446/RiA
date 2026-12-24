import { retainDataOperation } from "@/lib/server/data-operations";
import { db } from "@/db";
import { isTurnLive, onTurnEvent, waitForUnstartedTurnRelease } from "@/lib/chat/live-turns";
import { awaitsApproval, runUnattendedTurn, type UnattendedOutcome } from "@/lib/chat/unattended";
import { hasReportToContinue, hasRunningBackgroundSubagents, onSubagentFinished, pendingSubagentReports, releaseTaskReports, stopTaskSubagents, undeliveredSubagentReports, waitForTaskSubagents, type PendingReports } from "@/lib/agents/subagents";

/*
 * What happens to a background sub-agent's report once the turn that started it
 * has ended: the conversation is woken for a turn of its own, whose message is
 * an automatic notice carrying the reports. A turn still going takes them before
 * its next step instead (stream.ts), so this only acts on an idle conversation:
 * when a report arrives with no turn running, or when a turn ends with one waiting.
 *
 * It does not act while the conversation waits for the user to approve
 * something, since a new turn would pass that request by; the reports stay
 * until the approval is answered (the turn that resumes takes them) or
 * declined (wakeForSubagentReports). Nor after a turn the user stopped, which
 * stops the sub-agents too, or one that failed.
 *
 * A report is given to the model once: it is marked delivered in the same
 * write that saves the message or answer carrying it, so a turn that fails
 * before that leaves it for the next chance, and two wakes never both send it.
 */

type State = {
  watching: boolean;
  /** Conversations a woken turn is being started or run for. */
  waking: Set<string>;
  /** Events that arrived while a wake was checking persisted state. */
  recheck: Set<string>;
  /** Woken whenever a conversation's sub-agent work may have settled. */
  waiters: Map<string, Set<() => void>>;
  /** How the last woken turn of a conversation went, for a task waiting on it. */
  lastOutcome: Map<string, UnattendedOutcome>;
};
const state: State = ((globalThis as { __riaSubagentWake?: State }).__riaSubagentWake ??= { watching: false, waking: new Set(), recheck: new Set(), waiters: new Map(), lastOutcome: new Map() });

function wakeWaiters(chatId: string) {
  const waiting = state.waiters.get(chatId);
  if (!waiting) return;
  state.waiters.delete(chatId);
  for (const resume of waiting) resume();
}

/** Starts listening for ended sub-agents and turns. Safe to call more than once. */
export function watchSubagentReports() {
  if (state.watching) return;
  state.watching = true;
  onSubagentFinished((chatId, outcome, background) => {
    if (background && (outcome.status === "done" || outcome.status === "failed")) void wakeIfDue(chatId);
    else wakeWaiters(chatId);
  });
  onTurnEvent(event => {
    if (event.type !== "turn-finished") return;
    if (event.outcome === "succeeded") void wakeIfDue(event.chatId);
    else wakeWaiters(event.chatId);
  });
}

/**
 * Wakes the conversation for reports left waiting, if it is idle and nothing
 * asks the user first: for a state change that lets it go on without a turn of
 * its own, such as the user declining a pending approval.
 */
export function wakeForSubagentReports(chatId: string) {
  watchSubagentReports();
  void wakeIfDue(chatId);
}

/** The service starting a turn of the conversation with the reports waiting for it, if it is idle and there are any. */
async function wakeIfDue(chatId: string): Promise<void> {
  if (state.waking.has(chatId)) {
    state.recheck.add(chatId);
    return;
  }
  // The live turn takes the reports at its next step or wakes them when it ends.
  const reservation = waitForUnstartedTurnRelease(chatId);
  if (!reservation && isTurnLive(chatId)) return;
  // Claim the handoff synchronously, before the parent task can release.
  let release;
  try { release = retainDataOperation("reports"); }
  catch { wakeWaiters(chatId); return; }
  state.waking.add(chatId);
  let reportsChanged = false;
  try {
    if (reservation && (!(await reservation) || isTurnLive(chatId))) return;
    if (await awaitsApproval(chatId) || !(await hasReportToContinue(chatId))) return;
    const reports = await pendingSubagentReports(chatId, [], null);
    if (!reports.text) return;
    // A task can also be started by hand. Its report is still unattended,
    // but the launch determines which spending limits apply.
    const task = await db.scheduledJob.findFirst({ where: { chatId }, select: { id: true } });
    // The reports count as given only once the notice carrying them is saved, in the same write.
    const outcome = await answerReports(chatId, reports, !!task, new AbortController().signal);
    if (outcome.reportSelectionChanged) {
      // An edit or another reader consumed part of the batch. The rejected
      // notice saved nothing. Select the remaining reports from storage again.
      reportsChanged = true;
    } else {
      if (state.waiters.has(chatId)) state.lastOutcome.set(chatId, outcome);
      reportsChanged = outcome.status === "succeeded" && await undeliveredSubagentReports(reports.ids) < reports.ids.length;
    }
  } catch {
    console.error("subagent.wake.failed");
  } finally {
    const recheck = state.recheck.delete(chatId);
    state.waking.delete(chatId);
    // Wait for a fresh event when approval blocks the wake or the write failed.
    if (recheck || reportsChanged) void wakeIfDue(chatId);
    else wakeWaiters(chatId);
    release();
  }
}

function answerReports(chatId: string, reports: PendingReports, task: boolean, signal: AbortSignal, taskRunId?: string) {
  return runUnattendedTurn({
    chatId, text: reports.text, signal, taskRunId, source: task ? "task" : "chat",
    callSource: (reports.scheduled ?? task) ? "scheduled" : "chat",
    notice: { kind: "subagents", titles: reports.titles.slice(0, 50).map(title => title.slice(0, 80)) },
    deliverSubagents: reports.ids, unverifiedReports: reports.unverified,
  });
}

/** A task owns its original prompt and every report turn spawned by it.
 * A manual turn in the same chat can delay acquiring a turn for a report,
 * but cannot supply its result or receive the task's cancellation. */
export async function runTaskWithReports(params: Parameters<typeof runUnattendedTurn>[0] & { taskRunId: string }): Promise<UnattendedOutcome> {
  const { taskRunId, chatId, signal } = params;
  const stop = () => stopTaskSubagents(taskRunId);
  signal.addEventListener("abort", stop, { once: true });
  let outcome: UnattendedOutcome | undefined;
  try {
    outcome = await runUnattendedTurn(params);
    while (outcome.status === "succeeded" && await waitForTaskSubagents(taskRunId)) {
      if (signal.aborted) return { status: "failed", errorCode: "ABORTED" };
      const reports = await pendingSubagentReports(chatId, [], taskRunId);
      if (!reports.ids.length) break;
      // A new report can resolve a pending child. Other failed checks or
      // denied actions from earlier turns still need independent evidence.
      if (outcome.delivery === "blocked" || (outcome.delivery === "unverified" && outcome.reason !== "awaiting-subagents")) {
        reports.unverified = true;
      }
      const answered = await answerReports(chatId, reports, true, signal, taskRunId);
      if (answered.reportSelectionChanged) continue;
      outcome = answered;
      if (outcome.status === "succeeded" && await undeliveredSubagentReports(reports.ids)) {
        outcome = { status: "failed", errorCode: "INTERNAL_ERROR" };
      }
    }
    return outcome;
  } catch (error) {
    outcome = undefined;
    throw error;
  } finally {
    if (signal.aborted || !outcome || outcome.status === "failed") {
      stop();
      await waitForTaskSubagents(taskRunId);
    }
    signal.removeEventListener("abort", stop);
    await releaseTaskReports(taskRunId, signal.aborted || outcome?.errorCode === "ABORTED");
  }
}

/** Observe ordinary chat wake-ups. Cancelling this wait cannot stop a turn. */
export async function settleSubagentWork(chatId: string, signal: AbortSignal): Promise<UnattendedOutcome | null> {
  watchSubagentReports();
  state.lastOutcome.delete(chatId);
  // A report left waiting is woken for once here; one a wake could not take stays for the next request.
  let woke = false;
  for (;;) {
    if (signal.aborted) return { status: "failed", errorCode: "ABORTED" };
    const working = hasRunningBackgroundSubagents(chatId) || state.waking.has(chatId) || isTurnLive(chatId);
    const due = !working && await hasReportToContinue(chatId) && !(await awaitsApproval(chatId));
    if (!working && (!due || woke)) break;
    await new Promise<void>(resolve => {
      const waiting = state.waiters.get(chatId) ?? new Set();
      const reservationWait = new AbortController();
      const done = () => {
        if (!waiting.delete(done)) return;
        if (!waiting.size && state.waiters.get(chatId) === waiting) state.waiters.delete(chatId);
        signal.removeEventListener("abort", done);
        reservationWait.abort();
        resolve();
      };
      waiting.add(done);
      state.waiters.set(chatId, waiting);
      if (signal.aborted) { done(); return; }
      signal.addEventListener("abort", done, { once: true });
      // Receipt replays and failed starts release their reservation without a
      // turn-finished event. Published turns still wake us after settlement.
      const reservation = waitForUnstartedTurnRelease(chatId, reservationWait.signal);
      void reservation?.then(unstarted => { if (unstarted) done(); }, () => { /* Another event already woke us. */ });
      // A report due but not yet woken for (the turn that would take it had just ended) is woken now.
      if (due) { woke = true; void wakeIfDue(chatId); }
    });
  }
  const outcome = state.lastOutcome.get(chatId) ?? null;
  state.lastOutcome.delete(chatId);
  return outcome;
}
