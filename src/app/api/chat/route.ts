import { protectDataOperation } from "@/lib/server/data-operations";
import { requireLocalWorkspace } from "@/lib/local/workspace";
import { readChatSubmission, resolveChatRequest } from "@/lib/chat/request";
import { answerChatRequest } from "@/lib/chat/turn";
import { savedSubmission } from "@/lib/chat/persistence";
import { nameConversation } from "@/lib/chat/conversation-title";
import { holdTurn, isTurnLive, replaySubmissionReceipt, trackIncomingSubmission, trackIncomingTurn } from "@/lib/chat/live-turns";
import type { ModelRef } from "@/lib/models/preferences-schema";
import { markTurnAnswered } from "@/lib/conversations/mutations";
import { createApiErrorResponse, normalizeApiError } from "@/lib/server/api-error";
import { enforceRateLimit } from "@/lib/server/rate-limit";
import { NextRequest } from "next/server";

/**
 * Starts a turn. The service holds it: the page reading the answer may leave,
 * and come back to it at /api/chat/[id]/stream, without ending it. Only
 * stopping it there does. With every place for model work taken, the turn
 * waits for one, and its stream says so until it starts.
 */
async function POSTHandler(req: NextRequest) {
  let finishParsing = trackIncomingSubmission(req.headers.get("x-ria-submission"));
  const requestTurnId = req.headers.get("x-ria-turn-id");
  let finishTurnParsing = trackIncomingTurn(requestTurnId, req.headers.get("x-ria-turn-chat-id"));
  try {
    await requireLocalWorkspace(req);
    enforceRateLimit("chat");
    const submission = await readChatSubmission(req);
    const chatId = submission.targetChatId;
    const replay = async () => {
      const saved = await savedSubmission(submission);
      return saved ? replaySubmissionReceipt(saved.chatId, saved.messageId, submission.body.model?.modelId) : null;
    };
    // An existing answer may still be streaming after the write committed.
    // Replaying that receipt does not need to reserve another turn.
    if (!req.signal.aborted && isTurnLive(chatId)) {
      const receipt = await replay();
      if (receipt) return receipt;
    }
    // Given up before it was read (stopped at once): nobody wants this turn. Once
    // started, the request ending no longer ends it.
    if (req.signal.aborted) return new Response(null, { status: 204 });
    const namesConversation = submission.latestUserMessage?.text.trim() && !submission.latestUserMessage.notice && !submission.isApprovalResume && submission.body.trigger !== "regenerate-message";
    let modelRef: ModelRef | undefined;
    const response = holdTurn(chatId, async signal => {
      const receipt = await replay();
      if (receipt) return receipt;
      signal.throwIfAborted();
      const input = await resolveChatRequest(submission);
      signal.throwIfAborted();
      modelRef = input.modelRef;
      return answerChatRequest(input, signal);
    }, {
      source: "chat",
      allowSteering: submission.isApprovalResume ? "after-approval" : !submission.latestUserMessage?.notice && submission.body.trigger !== "regenerate-message",
      settle: async (chatId, outcome) => {
        if (namesConversation && modelRef && (outcome === "succeeded" || outcome === "waiting_approval")) {
          void nameConversation(chatId, modelRef);
        }
        await markTurnAnswered(chatId, outcome);
      },
      requestMessageId: submission.body.messages.at(-1)?.id ?? null,
      replaceAfter: submission.body.trigger === "regenerate-message" && submission.body.storedHistory && !submission.isApprovalResume
        ? submission.latestUserMessage?.id : undefined,
      turnId: requestTurnId && /^[a-f0-9-]{36}$/.test(requestTurnId) ? requestTurnId : undefined,
    });
    finishParsing?.();
    finishParsing = undefined;
    finishTurnParsing?.();
    finishTurnParsing = undefined;
    return await response;
  } catch (error) {
    console.error("/api/chat error", normalizeApiError(error).code);
    return createApiErrorResponse(error, "Failed to generate chat response");
  } finally {
    finishParsing?.();
    finishTurnParsing?.();
  }
}

export const POST = protectDataOperation(POSTHandler);
