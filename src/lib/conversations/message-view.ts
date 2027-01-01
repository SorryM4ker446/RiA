import type { Message } from "@prisma/client";
import { displaySteps } from "@/lib/ai/message-steps";
import { ASSISTANT_TOOL_MESSAGE_PREFIX } from "@/lib/ai/ui-message";
import { t } from "@/lib/locale";
import { ApiError } from "@/lib/server/api-error";

/** A window can exchange visible steps, never native replay. Limit the
 * projection to the envelope so an extension's own output stays intact. */
function visibleContent(role: Message["role"], content: string) {
  if (role !== "assistant" || !content.startsWith(ASSISTANT_TOOL_MESSAGE_PREFIX)) return content;
  let payload: { type?: unknown; text?: unknown; tools?: unknown; steps?: unknown } | null;
  try { payload = JSON.parse(content.slice(ASSISTANT_TOOL_MESSAGE_PREFIX.length)); }
  catch { return; }
  if (payload?.type !== "assistant-tool-message" || typeof payload.text !== "string" || !Array.isArray(payload.tools)) return;
  // Direct tool receipts are compared byte for byte by the window.
  if (payload.steps === undefined) return content;
  payload.steps = displaySteps.safeParse(payload.steps).data;
  return ASSISTANT_TOOL_MESSAGE_PREFIX + JSON.stringify(payload);
}

export function submittedMessageContent(role: Message["role"], content: string) {
  const visible = visibleContent(role, content);
  if (visible === undefined) throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.chat.invalidParts") });
  return visible;
}

/** Request context belongs to the server's next prompt. */
export function messageForDisplay({ id, chatId, clientMessageId, role, content, status, createdAt }: Message) {
  return { id, chatId, clientMessageId, role, content: visibleContent(role, content) ?? t("server.message.unreadable"), status, createdAt };
}
