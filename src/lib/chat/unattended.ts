import { generateId } from "ai";
import { db } from "@/db";
import { decodePersistedAssistantToolMessage } from "@/lib/ai/ui-message";
import { storedFromSummary } from "@/lib/chat/model-context";
import { parseChatRequest } from "@/lib/chat/request";
import { answerChatRequest } from "@/lib/chat/turn";
import type { Completion, TurnResult } from "./finish-reason";
import { holdTurn, isTurnLive, waitForTurnEnd, type TurnSource } from "@/lib/chat/live-turns";
import { ReportsAlreadyDelivered } from "@/lib/agents/subagents";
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
  status: "succeeded" | "failed" | "waiting_approval";
  reason?: string;
  delivery?: Completion["delivery"];
  errorCode?: string;
  reportSelectionChanged?: true;
};

class ApprovalPending extends Error {}

/** How many of the conversation's latest messages go with the request; the rest is read from storage. */
const SENT_MESSAGES = 100;

/** Whether the conversation's latest answer is still waiting for the user to approve a tool call. */
export async function awaitsApproval(chatId: string, client: Pick<typeof db, "message"> = db): Promise<boolean> {
  const latest = await client.message.findFirst({ where: { chatId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { role: true, content: true } });
  if (latest?.role !== "assistant") return false;
  return decodePersistedAssistantToolMessage(latest.content)?.tools.some(tool => tool.state === "approval-requested") ?? false;
}

export async function runUnattendedTurn(params: {
  chatId: string; text: string; signal: AbortSignal; callSource?: CallSource; requestNote?: string;
  /** Who the turn is for: a task (the default), or the conversation itself, woken by an automatic notice. */
  source?: TurnSource;
  taskRunId?: string;
  unverifiedReports?: boolean;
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
      try {
        result = await holdTurn(params.chatId, async signal => {
          // Read only after acquiring the turn. Another window may have
          // finished and left an approval pending between the wait and here.
          if (await awaitsApproval(params.chatId)) throw new ApprovalPending();
          const { messages } = await storedFromSummary(params.chatId);
          const input = await parseChatRequest({
            chatId: params.chatId,
            trigger: "submit-message",
            messages: [...messages.slice(-(SENT_MESSAGES - 1)), { id: generateId(), role: "user", parts: [{ type: "text", text: params.text }], ...(params.notice ? { metadata: { notice: params.notice } } : {}) }],
          });
          signal.throwIfAborted();
          return answerChatRequest(input, signal, { unverifiedReports: params.unverifiedReports, unattendedReport: params.source === "task" && !!params.deliverSubagents, callSource: params.callSource, requestNote: params.requestNote, deliverSubagents: params.deliverSubagents });
        }, { waitForResult: true, taskRunId: params.taskRunId, source: params.source ?? "task", outer: params.signal, settle: markTurnAnswered });
      } catch (error) {
        if (error instanceof ApprovalPending) return { status: "waiting_approval" };
        // Another turn began between the wait and the start: wait for that one too.
        if (error instanceof ApiError && error.code === "CONFLICT" && isTurnLive(params.chatId)) continue;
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
