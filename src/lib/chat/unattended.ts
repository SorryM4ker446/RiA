import { generateId } from "ai";
import { awaitsApproval } from "@/lib/conversations/query";
import { storedFromSummary } from "@/lib/chat/model-context";
import { parseChatRequest } from "@/lib/chat/request";
import { answerChatRequest } from "@/lib/chat/turn";
import type { Completion, TurnResult } from "./turn-result";
import type { ReportEvidence } from "@/lib/agents/report-status";
import { holdTurn, isTurnLive, waitForTurnEnd, type TurnSource } from "@/lib/chat/live-turns";
import { ReportsAlreadyDelivered, pendingSubagentReports, releaseTaskReports, scheduledReportBatch, stopTaskSubagents, undeliveredSubagentReports, waitForTaskSubagents, type PendingReports } from "@/lib/agents/subagents";
import type { MessageNotice } from "@/lib/chat/invocation-schema";
import { markTurnAnswered } from "@/lib/conversations/mutations";
import { ApiError, normalizeApiError } from "@/lib/server/api-error";
import type { CallSource } from "@/lib/models/call-context";

/*
 * A turn nobody is watching.
 *
 * The same turn the page starts, begun from here instead: the text is added to
 * the conversation as the user's message, the model answers with the tools and
 * permissions that conversation has, and the answer is saved. The caller
 * awaits the executor's result even when nobody subscribes to the stream.
 *
 * The service holds the turn like any other, so the conversation opened while
 * it runs shows the answer as it is written.
 *
 * A run that falls due while the user is getting an answer in its
 * conversation waits for that answer to end and then goes ahead.
 *
 * Nothing is approved on the user's behalf. A tool that asks first still asks:
 * the turn stops with the request saved in the conversation, where the user
 * answers it and the turn carries on as it would have with them present.
 */

export type UnattendedOutcome = {
  status: "succeeded" | "failed" | "waiting_approval" | "skipped";
  reason?: string;
  delivery?: Completion["delivery"];
  errorCode?: string;
  reportSelectionChanged?: true;
};

class ApprovalPending extends Error {}
class RunLimitReached extends Error {}

/** How many of the conversation's latest messages go with the request; the rest is read from storage. */
const SENT_MESSAGES = 100;

export { awaitsApproval };

export async function runUnattendedTurn(params: {
  chatId: string; text: string; signal: AbortSignal; callSource?: CallSource; requestNote?: string;
  /** Who the turn is for: a task (the default), or the conversation itself, woken by an automatic notice. */
  source?: TurnSource;
  taskRunId?: string;
  /** Reserve the turn before publishing a new task conversation or spending its daily place. */
  admitRun?: (signal: AbortSignal) => Promise<boolean>;
  reportEvidence?: ReportEvidence;
  /** The message is an automatic notice, not something the user said; the conversation shows it as one. */
  notice?: MessageNotice;
  /** Background sub-agent reports the message carries; they count as given only once it is saved. */
  deliverSubagents?: string[];
}): Promise<UnattendedOutcome> {
  try {
    for (;;) {
      params.signal.throwIfAborted();
      // Someone is getting an answer here: the run waits for that turn to end
      // rather than being refused, and then reads the conversation as it is.
      if (isTurnLive(params.chatId)) {
        await waitForTurnEnd(params.chatId, params.signal);
        // Another turn may have begun as that one ended.
        if (isTurnLive(params.chatId)) continue;
      }
      params.signal.throwIfAborted();
      let result: TurnResult;
      let acquired = false;
      try {
        result = await holdTurn(params.chatId, async signal => {
          acquired = true;
          // Read only after acquiring the turn. Another window may have
          // finished and left an approval pending between the wait and here.
          if (await awaitsApproval(params.chatId)) throw new ApprovalPending();
          signal.throwIfAborted();
          if (params.admitRun && !await params.admitRun(signal)) throw new RunLimitReached();
          signal.throwIfAborted();
          const { messages } = await storedFromSummary(params.chatId);
          const input = await parseChatRequest({
            chatId: params.chatId,
            trigger: "submit-message",
            messages: [...messages.slice(-(SENT_MESSAGES - 1)), { id: generateId(), role: "user", parts: [{ type: "text", text: params.text }], ...(params.notice ? { metadata: { notice: params.notice } } : {}) }],
          });
          signal.throwIfAborted();
          return answerChatRequest(input, signal, { reportEvidence: params.reportEvidence, unattendedReport: params.source === "task" && !!params.deliverSubagents, callSource: params.callSource, requestNote: params.requestNote, deliverSubagents: params.deliverSubagents });
        }, { waitForResult: true, taskRunId: params.taskRunId,
          noticeReports: params.taskRunId ? undefined : params.deliverSubagents,
          source: params.source ?? "task", outer: params.signal, settle: markTurnAnswered });
      } catch (error) {
        if (error instanceof ApprovalPending) return { status: "waiting_approval" };
        if (error instanceof RunLimitReached) return { status: "skipped", errorCode: "BACKGROUND_LIMIT" };
        // Only a lost reservation can be retried. Once acquired, the prompt
        // may already have spent its daily place or committed a message.
        if (!acquired && error instanceof ApiError && error.code === "CONFLICT" && isTurnLive(params.chatId)) continue;
        throw error;
      }
      const { outcome, errorCode, completion } = result;
      if (outcome === "stopped") return { status: "failed", errorCode: "ABORTED" };
      return { status: outcome, ...(errorCode ? { errorCode } : {}), ...(completion ? { delivery: completion.delivery, reason: completion.reason } : {}) };
    }
  } catch (error) {
    if (params.signal.aborted) return { status: "failed", errorCode: "ABORTED" };
    if (error instanceof ReportsAlreadyDelivered) return { status: "failed", reportSelectionChanged: true };
    return { status: "failed", errorCode: normalizeApiError(error).code };
  }
}

export function answerReports(chatId: string, reports: PendingReports, task: boolean, signal: AbortSignal, taskRunId?: string) {
  return runUnattendedTurn({
    chatId, text: reports.text, signal, taskRunId, source: task ? "task" : "chat",
    callSource: scheduledReportBatch(reports, task) ? "scheduled" : "chat",
    notice: { kind: "subagents", titles: reports.titles.slice(0, 50).map(title => title.slice(0, 80)) },
    deliverSubagents: reports.ids, reportEvidence: { unverified: reports.unverified, blocked: reports.blocked },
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
        reports.blocked ||= outcome.delivery === "blocked";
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
