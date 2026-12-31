import { t } from "@/lib/locale";
import { steeringRequest } from "@/lib/chat/steering";
import { DRAFT_MAX_AGE_MS as MAX_AGE_MS, NEW_CONVERSATION_DRAFT, isStoredAttachment } from "../../../electron/chat-draft-policy";
import type { UploadableFilePart } from "@/features/chat/page-utils";
import { workspaceReferencesSchema, type WorkspaceReference } from "@/lib/project-files/reference-schema";
import { chatStorage, mutateChatStorage, type ChatStorage, type ChatStorageChange, type StoredVersion } from "./chat-storage";
import { imageEditSchema, type ImageEdit } from "./image-draft";

/**
 * An unsent message, kept per conversation.
 *
 * The text is small enough to keep as text. An attachment is not: the browser
 * cannot hand a file back after a reload, so the file is uploaded the moment it
 * is chosen and the draft keeps the reference the server already gave it. That
 * is what lets a draft survive a restart and still be sendable — and it is also
 * why the upload happens on selection rather than on send: waiting until send
 * would mean the file is only known at the last moment, which is exactly when
 * it cannot be recovered.
 *
 * An uploaded-but-never-sent attachment becomes an unreferenced file. The media
 * store already accounts for those: it keeps them for a grace period and
 * reclaims them, so an abandoned draft costs disk for a while and nothing more.
 */
export type ChatDraft = {
  text: string;
  attachments: UploadableFilePart[];
  imageEdit?: ImageEdit;
  workspaceReferences?: WorkspaceReference[];
  updatedAt: number;
  queueTransfer?: string;
  pendingUpdate?: { target: string; id: string };
};

const DRAFT_KEY_PREFIX = "ria.chat.draft.";
/** The draft key prefix before the product was renamed RiA. */
const LEGACY_DRAFT_KEY_PREFIX = "private-ai.chat.draft.";

function getChatDraftKey(chatId: string | null) {
  return `${DRAFT_KEY_PREFIX}${chatId ?? NEW_CONVERSATION_DRAFT}`;
}

function getLegacyChatDraftKey(chatId: string | null) {
  return `${LEGACY_DRAFT_KEY_PREFIX}${chatId ?? NEW_CONVERSATION_DRAFT}`;
}

export function draftSnapshot(storage: ChatStorage, chatId: string | null) {
  const key = getChatDraftKey(chatId), legacyKey = getLegacyChatDraftKey(chatId);
  return { key, legacyKey, current: storage.getItem(key), legacy: storage.getItem(legacyKey) };
}

type DraftSnapshot = ReturnType<typeof draftSnapshot>;

export function draftChanges(snapshot: DraftSnapshot, value: string | null): ChatStorageChange[] {
  return [
    { key: snapshot.key, expected: snapshot.current, value },
    { key: snapshot.legacyKey, expected: snapshot.legacy, value: null },
  ];
}

export function draftValue(draft: Omit<ChatDraft, "updatedAt">) {
  if (!draft.text && draft.attachments.length === 0) return null;
  // Even a server rejection for excessive length must return the full editable input.
  return JSON.stringify({ text: draft.text, queueTransfer: draft.queueTransfer, pendingUpdate: draft.pendingUpdate, attachments: draft.attachments,
    workspaceReferences: draft.workspaceReferences, imageEdit: draft.imageEdit, updatedAt: Date.now() } satisfies ChatDraft);
}

/** Only intact drafts can be expired or migrated on read. A partially
 * readable draft may still contain useful text or attachment references. */
function decodeDraft(raw: string | null): { draft: ChatDraft | null; damaged: boolean } {
  if (raw === null) return { draft: null, damaged: false };
  try {
    const parsed = JSON.parse(raw) as Partial<ChatDraft>;
    const text = typeof parsed.text === "string" ? parsed.text : "";
    const attachments = Array.isArray(parsed.attachments) ? parsed.attachments.filter(isUploadablePart) : [];
    const updatedAt = parsed.updatedAt;
    if (typeof updatedAt !== "number" || !Number.isFinite(updatedAt)) return { draft: null, damaged: true };
    const references = workspaceReferencesSchema.safeParse(parsed.workspaceReferences);
    const edit = imageEditSchema.optional().safeParse(parsed.imageEdit);
    const pending = parsed.pendingUpdate;
    const pendingUpdate = pending && steeringRequest.safeParse({ target: pending.target, id: pending.id, text }).success
      ? { target: pending.target, id: pending.id } : undefined;
    const damaged = typeof parsed.text !== "string" || !Array.isArray(parsed.attachments)
      || (pending !== undefined && !pendingUpdate)
      || !edit.success || attachments.length !== parsed.attachments.length || (parsed.workspaceReferences !== undefined && !references.success);
    if ((!text && !attachments.length) || Date.now() - updatedAt > MAX_AGE_MS) return { draft: null, damaged };
    return { damaged, draft: { text, attachments, updatedAt,
      ...(typeof parsed.queueTransfer === "string" ? { queueTransfer: parsed.queueTransfer } : {}),
      ...(pendingUpdate && { pendingUpdate }),
      // Never turn a partially readable mask into a normal upload.
      ...(parsed.imageEdit !== undefined && { imageEdit: edit.success && attachments.length === parsed.attachments?.length ? edit.data : null }),
      workspaceReferences: references.data } };
  } catch { return { draft: null, damaged: true }; }
}

export function snapshotDraft(snapshot: StoredVersion) {
  return decodeDraft(snapshot.current ?? snapshot.legacy ?? null).draft;
}

/** A null id reads the draft of the conversation not created yet. */
export function readChatDraft(chatId: string | null, observed?: (version: StoredVersion) => void): ChatDraft | null {
  if (typeof window === "undefined") return null;
  try {
    const snapshot = draftSnapshot(chatStorage(), chatId);
    observed?.(snapshot);
    const raw = snapshot.current ?? snapshot.legacy;
    const { draft, damaged } = decodeDraft(raw);
    if (damaged) return draft;
    if (snapshot.legacy !== null || (raw !== null && !draft)) {
      // Import or expire only the version actually inspected.
      const migrated = mutateChatStorage(storage => {
        const live = draftSnapshot(storage, chatId);
        return live.current === snapshot.current && live.legacy === snapshot.legacy ? draftChanges(live, draft ? raw : null) : null;
      });
      if (migrated) observed?.({ current: draft ? raw : null });
    }
    return draft;
  } catch { return null; }
}

export function writeChatDraft(chatId: string | null, draft: Omit<ChatDraft, "updatedAt">, observed?: (version: StoredVersion) => void, expected?: StoredVersion) {
  const value = draftValue(draft);
  const saved = mutateChatStorage(storage => {
    const snapshot = draftSnapshot(storage, chatId);
    if (expected && (expected.current !== snapshot.current || (expected.legacy ?? null) !== snapshot.legacy)) return null;
    return draftChanges(snapshot, value);
  });
  if (saved) observed?.({ current: value });
  return saved;
}

/** A transfer holds the exact persisted source until the destination is durable. */
export type DraftRelease = (() => boolean) & { changes(storage: ChatStorage): ChatStorageChange[]; committed?(): void };

export function releaseStoredChatDraft(chatId: string | null, draft: Omit<ChatDraft, "updatedAt">, version?: StoredVersion): DraftRelease | undefined {
  try {
    const snapshot = draftSnapshot(chatStorage(), chatId);
    if (version && (version.current !== snapshot.current || (version.legacy ?? null) !== snapshot.legacy)) return;
    const saved = snapshotDraft(snapshot);
    if (!saved || saved.text !== draft.text
      || JSON.stringify(saved.attachments) !== JSON.stringify(draft.attachments)
      || JSON.stringify(saved.imageEdit) !== JSON.stringify(draft.imageEdit)
      || JSON.stringify(saved.workspaceReferences) !== JSON.stringify(draft.workspaceReferences)) return;
    const changes = (storage: ChatStorage) => {
      const current = draftSnapshot(storage, chatId);
      return current.current === snapshot.current && current.legacy === snapshot.legacy ? draftChanges(current, null) : [];
    };
    return Object.assign(() => mutateChatStorage(changes), { changes });
  } catch { /* The original draft may only be available in this window. */ }
}

export function clearChatDraft(chatId: string | null) {
  return writeChatDraft(chatId, { text: "", attachments: [] });
}
export const isUploadablePart = isStoredAttachment;

/** What the composer shows for an attachment that survived a restart. */
export function attachmentLabel(part: UploadableFilePart) {
  return part.filename?.trim() || t("mediaGen.untitledFile");
}
