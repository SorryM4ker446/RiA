/** Retain unsent drafts for the same interval in the composer and during desktop migration. */
export const DRAFT_MAX_AGE_MS = 14 * 24 * 60 * 60_000;

/** A colon cannot occur in a conversation id. Older queues used "draft"
 * for unbound messages. Keep editing that bucket until it is empty, including
 * when a real conversation named "draft" is already open. */
export const NEW_CONVERSATION_DRAFT = ":new";
export function chatQueueKey(chatId: string, queues: object) {
  if (chatId === NEW_CONVERSATION_DRAFT && Object.hasOwn(queues, "draft")) return "draft";
  return chatId === "draft" ? ":draft" : chatId;
}

/** Older media references may have no filename. Keep their original URL and media type. */
export function isStoredAttachment(value: unknown): value is { type: "file"; url: string; mediaType: string; filename?: string } {
  if (!value || typeof value !== "object") return false;
  const part = value as Record<string, unknown>;
  return part.type === "file" && typeof part.url === "string" && typeof part.mediaType === "string"
    && (part.filename === undefined || typeof part.filename === "string");
}
