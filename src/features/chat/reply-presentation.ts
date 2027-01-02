import { isToolUIPart, lastAssistantMessageIsCompleteWithApprovalResponses, type ChatStatus, type UIMessage } from "ai";
import { latestPlan } from "@/tools/definitions/update-plan";
import { collectEditedFiles } from "@/lib/terminal/file-change-summary";
import { getDocumentSources, getWebSearchSources } from "./message-presentation";
import { isToolPart, streamTextLength } from "./page-utils";

/** The newest turn owns its progress, including a pause for approval or a question.
 * Uploads, pagination, compaction and other work on the page do not restart it. */
export function replyPresentation(last: UIMessage | undefined, status: ChatStatus, converting = false, continuationId: string | null = null) {
  const answer = last?.role === "assistant" ? last : undefined;
  const metadata = answer?.metadata as { mediaGenerationPending?: boolean; interrupted?: boolean } | undefined;
  const waitingFor = answer?.parts.find(part => isToolUIPart(part) && part.state === "approval-requested");
  // The SDK publishes the decision before submitting the continuation. Only
  // an in-flight decision here can bridge that gap. History can contain the
  // same approval response with no request running.
  const continuing = answer && !metadata?.interrupted && (
    ((status === "ready" || status === "error") && answer.id === continuationId) ||
    (status === "submitted" && lastAssistantMessageIsCompleteWithApprovalResponses({ messages: [answer] }))
  );
  const generating = metadata?.mediaGenerationPending || (converting && answer?.parts.some(part =>
    part.type === "tool-convertDocument" && part.state === "input-available"));
  // Reconnecting can submit while the latest saved answer is still on screen.
  // It belongs to the prior turn unless resuming a decision on that answer.
  const live = Boolean((status === "submitted" && !answer) || status === "streaming" || waitingFor || continuing || generating);

  let answering = false, reasoning = false, textSinceTool = false, writing = false;
  if (live && answer) {
    for (const part of answer.parts) {
      if (part.type === "text" && part.text.trim()) {
        textSinceTool = answering = true;
        writing = part.state === "streaming";
        reasoning = false;
      } else if (part.type === "reasoning" && part.text.trim()) {
        // An empty reasoning span can carry provider replay metadata after
        // the final paragraph. Only visible thought starts a new disclosure.
        writing = answering = false;
        reasoning = status === "streaming" && part.state === "streaming";
      } else if (isToolUIPart(part)) {
        writing = textSinceTool = reasoning = false;
      }
    }
  }
  const plan = live && answer && !textSinceTool ? latestPlan(answer.parts) : null;
  return { live, streaming: status === "streaming", writing: writing && status === "streaming" && !waitingFor, waitingFor, reasoning, answering, plan };
}

export type ReplyPresentation = ReturnType<typeof replyPresentation> & { replayedTextLength?: number };

/** A picture or an applied update can put the tail in a view of its own.
 * Subtract the live suffix in the full assistant's coordinate system. */
export function replayedInTail(message: UIMessage, tail: string, replayed = 0) {
  const live = Math.max(0, streamTextLength(message, "visible") - replayed);
  return Math.max(0, tail.length - live);
}

/** The results used by both the completed row and its unread indicator. */
export function replyResults(message: UIMessage) {
  const web = getWebSearchSources(message.parts.filter(isToolPart));
  return {
    changes: collectEditedFiles(message.parts),
    web: [...new Map(web.map(source => [source.url, source])).values()],
    documents: getDocumentSources(message),
  };
}
export type ReplyResults = ReturnType<typeof replyResults>;

/** Recheck at action time too, including after a confirmation dialog. */
export function isLiveTurnMessage(messages: UIMessage[], messageId: string, status: ChatStatus, protectedTurn = false) {
  const last = messages.at(-1);
  if (!last || (!protectedTurn && !replyPresentation(last, status).live)) return false;
  if (last.id === messageId) return true;
  const question = messages.at(-2);
  return last.role === "assistant" && question?.role === "user" && question.id === messageId;
}
