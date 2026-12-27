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

// The packaged main process runs without renderer dependencies. Only retire
// historical records whose optional fields the composer can decode. The
// migration tests compare these checks with the renderer's actual schemas.
const referenceKeys = new Set(["kind", "path", "grantId", "revision", "version"]);
const storedString = (value: unknown, max: number) => typeof value === "string" && value.length > 0 && value.length <= max;

export function hasReadableReferences(value: unknown) {
  if (value === undefined) return true;
  return Array.isArray(value) && value.length <= 4 && value.every(ref => {
    if (!ref || typeof ref !== "object" || !Object.keys(ref).every(key => referenceKeys.has(key))) return false;
    const { kind, path, grantId, revision, version } = ref;
    if ((kind !== "file" && kind !== "directory") || !storedString(path, 4000) || !storedString(grantId, 200)
      || (version !== undefined && !storedString(version, 200))) return false;
    if (typeof revision !== "string" || !/^\d{4}-\d\d-\d\dT[0-2]\d:\d\d:\d\d(?:\.\d+)?Z$/.test(revision)) return false;
    const date = new Date(revision);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 19) === revision.slice(0, 19);
  });
}

const uuid = /^(?:[\da-fA-F]{8}-[\da-fA-F]{4}-[1-8][\da-fA-F]{3}-[89abAB][\da-fA-F]{3}-[\da-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/;
export function isStoredSteering(target: unknown, id: unknown, text: string) {
  return typeof target === "string" && uuid.test(target) && typeof id === "string" && uuid.test(id) && storedString(text.trim(), 4000);
}
