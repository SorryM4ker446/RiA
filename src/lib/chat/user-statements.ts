import { decodePersistedAssistantToolMessage, decodePersistedUserMessage, USER_MESSAGE_PREFIX } from "@/lib/ai/ui-message";
import { decodeMediaMessage } from "@/lib/media/message-codec";
import { appliedInstructions } from "./steering";

/** The user role also stores automatic notices. Only the author's own
 * message text is eligible, without files, tool choices or other metadata. */
export function storedUserText(content: string) {
  const user = decodePersistedUserMessage(content, { authorOnly: true });
  if (!user && content.startsWith(USER_MESSAGE_PREFIX)) return;
  const text = user?.text ?? decodeMediaMessage(content)?.text ?? content;
  return text.trim() ? text : undefined;
}

export function userStatements(message: { id: string; role: string; content: string }) {
  const messageId = message.id;
  if (message.role === "user") {
    const text = storedUserText(message.content);
    return text ? [{ messageId, text }] : [];
  }
  if (message.role !== "assistant" || !message.content.includes('"steering"')) return [];
  return appliedInstructions(decodePersistedAssistantToolMessage(message.content)?.steering)
    .map((text, index) => ({ messageId, appliedUserUpdate: index + 1, text }));
}
