import { t } from "@/lib/locale";
import { encodeImageMessage, type ModelMode, type UploadableFilePart } from "@/features/chat/page-utils";
import { encodePersistedUserMessage } from "@/lib/ai/ui-message";
import { attachmentValidationError, MEDIA_LIMITS } from "@/lib/media/limits";
import { supportsOpenAIImageOptions, type OpenAIImageOptions } from "@/lib/media/generation-recipe";
import { assetIdFromUrl } from "@/lib/media/message-codec";
import type { UIMessage } from "ai";
import type { ModelRef } from "@/lib/models/preferences-schema";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { type ChangeEvent, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { chatApi, filesToUploadParts, persistConversationMessage, persistDirectResult } from "@/features/chat/api-client";
import { attachmentLabel } from "@/features/chat/draft";
import { imageDraftSelection, imageEditFor } from "./image-draft";
import { DRAFT_CHAT, type BeginDirect, type ComposerDraft, type ConversationSession } from "@/features/chat/conversation-session";

type Options = {
  /** The conversation on screen, whose draft holds the attachments. */
  session: ConversationSession;
  beginDirect: BeginDirect;
  checkAfterDisconnect: () => (id: string) => Promise<void>;
  isConversationReady: boolean;
  loadChats: (options?: { silent?: boolean }) => Promise<void>;
  setPageError: Dispatch<SetStateAction<string | null>>;
  modelMode: ModelMode;
  selectedImageModel: ModelRef | null;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  onUserMessage: (message: { chatId: string; id: string }) => void;
};

type GenerationOptions = Pick<Options, "session" | "beginDirect" | "loadChats" | "setPageError"> & {
  model: ModelRef | null;
  content: string;
  uploadParts: UploadableFilePart[];
  draft?: ComposerDraft;
  isVisible: (owner: ConversationSession) => boolean;
  onUserMessage?: Options["onUserMessage"];
};

export type AttachmentUploadOptions = {
  files: File[];
  isReady?: () => boolean;
  modelMode: ModelMode;
  existingCount: number;
  upload: (files: File[]) => Promise<UploadableFilePart[]>;
  setPageError: (error: string | null) => void;
  getOwner: () => ConversationSession | string | number | null;
  getModelMode?: () => ModelMode;
  commit: (uploaded: UploadableFilePart[]) => void;
  holdUpload: () => () => void;
};

/**
 * Uploading one batch of chosen files.
 *
 * Separate from React for the same reason `runMediaGeneration` is: the
 * interesting behaviour is what happens to a result that arrives after the
 * conversation on screen has changed, which a renderer cannot express.
 */
export async function runAttachmentUpload({ files, isReady, modelMode, existingCount, upload, setPageError, getOwner, getModelMode, commit, holdUpload }: AttachmentUploadOptions) {
  // Initial history restoration can replace the draft conversation's identity.
  // File selection, paste and drop must all wait for that identity to settle.
  if (isReady && !isReady()) return;
  const validation = attachmentValidationError(files, modelMode === "chat");
  if (validation) { setPageError(validation); return; }
  const maxAttachments = modelMode === "chat" ? MEDIA_LIMITS.attachmentCount : MEDIA_LIMITS.referenceCount;
  if (existingCount + files.length > maxAttachments) { setPageError(t(modelMode === "chat" ? "lib.media.tooManyAttachments" : "server.attachment.tooManyImages")); return; }
  const owner = getOwner();
  const isStillOurs = () => getOwner() === owner && (!getModelMode || getModelMode() === modelMode);
  const release = holdUpload();
  setPageError(null);
  try {
    const uploaded = await upload(files);
    if (!isStillOurs()) return;
    commit(uploaded);
  } catch (error) {
    if (isStillOurs()) setPageError(error instanceof Error ? error.message : t("chatApi.uploadAttachmentFailed"));
  } finally {
    release();
  }
}

/** The source owns the draft. The resolved conversation owns the prompt and
 * result. Only the currently displayed session may change the page banner.
 * Return whether the prompt was saved, independently of provider success. */
export async function runMediaGeneration({ model, content, uploadParts, draft, session, beginDirect, isVisible, loadChats, setPageError, onUserMessage }: GenerationOptions) {
  if (!model) throw new Error(t("mediaGen.needModel"));
  // History edits do not own the current composer's settings.
  const { options: imageOptions, blocked } = imageDraftSelection(draft?.imageEdit, uploadParts, model);
  if (blocked || (draft?.imageEdit?.mask && draft.attachments !== uploadParts)) return false;
  let operation: Awaited<ReturnType<BeginDirect>>;
  try {
    operation = await beginDirect("image", content || t("models.mode.image"));
  } catch (error) {
    if (isVisible(session)) setPageError(error instanceof Error ? error.message : t("chatApi.createConversationFailed"));
    return false;
  }
  const { target, finish } = operation;
  const { id: chatId, chat } = target;
  const userMessage: UIMessage = {
    id: crypto.randomUUID(), role: "user", metadata: { createdAt: new Date().toISOString() },
    parts: [...(content ? [{ type: "text" as const, text: content }] : []), ...uploadParts],
  };
  const assistantId = crypto.randomUUID();
  function publish(text: string, metadata: UIMessage["metadata"]) {
    const result: UIMessage = {
      id: assistantId, role: "assistant", parts: [{ type: "text", text }],
      metadata,
    };
    const current = chat.messages;
    const withUser = current.some(message => message.id === userMessage.id) ? current : [...current, userMessage];
    chat.messages = withUser.some(message => message.id === result.id)
      ? withUser.map(message => message.id === result.id ? result : message)
      : [...withUser, result];
  }
  let promptSaved = false;
  try {
    if (target.isDisposed) return false;
    if (isVisible(session) || isVisible(target)) onUserMessage?.({ chatId, id: userMessage.id });
    publish(t("chat.messages.generatingImage"), { mediaGenerationPending: true });
    await persistConversationMessage({
      chatId, role: "user", clientMessageId: userMessage.id,
      content: uploadParts.length ? encodePersistedUserMessage({ type: "user-message", text: content, files: uploadParts.map(({ url, mediaType, filename }) => ({ url, mediaType, ...(filename ? { filename } : {}) })) }) : content,
    });
    promptSaved = true;
    if (target.isDisposed) return true;
    const cleared = draft?.text && session.getSnapshot().draft === draft ? { ...draft, text: "" } : null;
    if (cleared) session.setDraft(cleared, { typed: false });
    let payload;
    try {
      payload = await chatApi.generateImage(content, model, uploadParts, chatId, imageOptions);
    } catch (error) {
      // A retry should keep the prompt with its references. Never replace
      // text or attachments the user changed while the provider was busy.
      if (draft && cleared && session.getSnapshot().draft === cleared) session.setDraft(draft, { typed: false });
      if (!target.isDisposed && isVisible(target)) setPageError(current => current ?? (error instanceof Error ? error.message : t("chatApi.imageGenerateFailed")));
    }
    if (target.isDisposed) return true;
    const modelId = payload?.modelId ?? model.modelId;
    const text = payload ? `${t("mediaGen.imageCompleted")} · ${modelId}` : t("mediaGen.imageFailed");
    let resultContent = text;
    if (payload) {
      const { assetId, relativePath, mediaType } = payload.asset;
      resultContent = encodeImageMessage({ type: "image-result", assetId, relativePath, mediaType, modelId, text });
    }
    const metadata = await persistDirectResult({
      chatId, promptId: userMessage.id, clientMessageId: assistantId, content: resultContent, status: payload ? "success" : "error",
    });
    if (target.isDisposed) return true;
    if (payload) target.setImage(assistantId, payload.asset.url);
    publish(text, payload ? metadata : { ...metadata, directMediaFailure: "image" });
    if (payload && uploadParts.length) session.setDraft(current => ({ ...current, attachments: remainingAttachments(current.attachments, uploadParts) }), { typed: false });
    await loadChats({ silent: true });
  } catch (error) {
    if (target.isDisposed) return promptSaved;
    if (!promptSaved) {
      // A refused prompt cannot own an assistant error row.
      chat.messages = chat.messages.filter(message => message.id !== userMessage.id && message.id !== assistantId);
    }
    if (isVisible(target)) setPageError(current => current ?? (error instanceof Error ? error.message : t("chatApi.persistMessageFailed")));
  } finally {
    try {
      // A failed first submission still owns the unbound draft. Restore it to
      // the new conversation only if both composers are unchanged. Otherwise
      // leave the ordinary draft recovery action available.
      if (draft && session.id === DRAFT_CHAT && session !== target && session.getSnapshot().draft === draft
        && !target.isDisposed && (isVisible(target) || isVisible(session))) {
        target.hydrate();
        if (!target.draftTypedHere && !target.uploading) session.moveDraftTo(target, false, { onlyIfEmpty: true });
      }
    } finally { finish(); }
  }
  return promptSaved;
}

/**
 * What the composer still holds once the turn that was just sent is finished.
 *
 * Remove the draft parts that were sent, keeping anything added while the
 * generation was running. A new part can point to the same stored asset.
 */
export function remainingAttachments(current: UploadableFilePart[], sent: UploadableFilePart[]) {
  const sentParts = new Set(sent);
  return current.filter((part) => !sentParts.has(part));
}

/** The mask belongs to a particular pair of attachments, even when other
 * references are removed, inserted or replaced with the same file again. */
function useImageOptions(session: ConversationSession, model: ModelRef | null, attachments: UploadableFilePart[]) {
  const read = () => session.getSnapshot().draft.imageEdit;
  const edit = useSyncExternalStore(session.subscribe, read, read);
  const { options: imageOptions, blocked: maskBlocked } = imageDraftSelection(edit, attachments, model);
  function setImageOptions(options: OpenAIImageOptions) {
    const draft = session.getSnapshot().draft;
    if (session.isDisposed || draft.attachments !== attachments || edit !== draft.imageEdit) return;
    if (maskBlocked) {
      if (edit?.mask) session.setDraft({ ...draft, imageEdit: imageEditFor(edit.modelId, attachments, edit) });
      else session.setDraft({ ...draft, imageEdit: undefined });
      return;
    }
    if (!supportsOpenAIImageOptions(model)) return;
    if (options.maskIndex !== undefined && attachments[options.maskIndex]?.mediaType !== "image/png") return;
    session.setDraft({ ...draft, imageEdit: imageEditFor(model.modelId, attachments, options) });
  }
  return { imageOptions, setImageOptions, maskBlocked, maskIndex: edit?.mask?.index };
}

export function useMediaGeneration({ session, beginDirect, checkAfterDisconnect, isConversationReady, loadChats, setPageError, modelMode, selectedImageModel, textareaRef, onUserMessage }: Options) {
  // Attachments are part of the conversation's draft: stored as the reference the
  // upload returned rather than as the chosen file, since a file cannot be recovered
  // after a reload and a reference can.
  const attachments = useSyncExternalStore(session.subscribe, () => session.getSnapshot().draft.attachments, () => session.getSnapshot().draft.attachments);
  const imageControls = useImageOptions(session, modelMode === "image" ? selectedImageModel : null, attachments);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const visible = useRef<ConversationSession | null>(session);
  const modeRef = useRef(modelMode);
  useLayoutEffect(() => {
    modeRef.current = modelMode;
    visible.current = session;
    return () => { visible.current = null; };
  }, [modelMode, session]);
  const attachmentNames = attachments.map(attachmentLabel);
  const setAttachmentsOf = (target: ConversationSession, change: (current: UploadableFilePart[]) => UploadableFilePart[]) =>
    target.setDraft(draft => ({ ...draft, attachments: change(draft.attachments) }));
  const reuseImageActionLabel = modelMode === "image" ? t(attachments.length ? "mediaGen.reuseReference" : "mediaGen.reuseEdit") : null;
  function clearAttachments() {
    setAttachmentsOf(session, () => []);
    if (fileInputRef.current) fileInputRef.current.value = "";
  }
  function removeAttachmentAt(index: number) {
    setAttachmentsOf(session, current => current.filter((_, position) => position !== index));
  }

  /**
   * Uploads as soon as the file is chosen, so the draft only has to remember a
   * reference. A file that fails to upload is reported here rather than at send
   * time, when the rest of the message is already written. What finishes after
   * the user moved to another conversation is kept in the one it was added to.
   */
  async function appendAttachments(nextFiles: File[]) {
    if (!nextFiles.length || session.isDisposed || visible.current !== session) return;
    if (session.uploading) { setPageError(t("ui.chat.use-media-generation.attachmentsAreProcessingWaitBeforeAdding")); return; }
    const origin = session;
    const check = checkAfterDisconnect();
    // The upload belongs to this draft even if the user opens enough other
    // conversations to evict it. Explicit removal still revokes its writes.
    await runAttachmentUpload({
      files: nextFiles,
      isReady: () => isConversationReady,
      modelMode,
      existingCount: origin.getSnapshot().draft.attachments.length,
      upload: async files => {
        const parts = await filesToUploadParts(files);
        if (!origin.isDisposed && origin.id !== DRAFT_CHAT) await check(origin.id);
        return parts;
      },
      setPageError: (error) => { if (visible.current === origin) setPageError(error); },
      getOwner: () => origin.isDisposed ? null : origin,
      getModelMode: () => visible.current === origin ? modeRef.current : modelMode,
      commit: (uploaded) => setAttachmentsOf(origin, current => [...current, ...uploaded]),
      holdUpload: origin.holdUpload,
    });
  }
  async function onReuseImageForEditing(params: { imageUrl: string; key: string; filenameBase: string }) {
    if (!isConversationReady || session.isDisposed || visible.current !== session) return;
    if (session.uploading) { setPageError(t("ui.chat.use-media-generation.attachmentsAreProcessingWaitBeforeAdding")); return; }
    const check = checkAfterDisconnect();
    const stored = assetIdFromUrl(params.imageUrl) !== null;
    const isOriginView = () => !session.isDisposed && visible.current === session && modeRef.current === modelMode;
    // A stored picture is not uploaded again: only its type is read, which takes a moment. That is the
    // reuse button's own wait, and sending waits for it, rather than the whole page turning busy (the send
    // button changing to stop, every control dimming) and back.
    const release = session.holdUpload(params.key);
    setPageError(null);
    try {
      const blob = stored ? null : await chatApi.readImage(params.imageUrl);
      const mediaType = blob ? (blob.type.startsWith("image/") ? blob.type : "image/png") : await chatApi.readStoredImageType(params.imageUrl);
      if (!isOriginView()) return;
      if (session.id !== DRAFT_CHAT) await check(session.id);
      if (!isOriginView()) return;
      const extension = mediaType.includes("jpeg") ? "jpg" : mediaType.includes("webp") ? "webp" : mediaType.includes("gif") ? "gif" : "png";
      const filename = `${params.filenameBase}.${extension}`;
      if (blob) {
        release();
        await appendAttachments([new File([blob], filename, { type: mediaType })]);
      } else {
        const current = session.getSnapshot().draft.attachments;
        const count = current.length;
        if (current.some(item => item.url === params.imageUrl)) return;
        if (modelMode === "chat" && count >= MEDIA_LIMITS.attachmentCount) { setPageError(t("lib.media.tooManyAttachments")); return; }
        if (modelMode === "image" && count >= MEDIA_LIMITS.referenceCount) { setPageError(t("server.attachment.tooManyImages")); return; }
        setAttachmentsOf(session, current => [...current, { type: "file", url: params.imageUrl, mediaType, filename }]);
      }
      // Focus without scrolling: the conversation stays where it was being read.
      if (isOriginView()) textareaRef.current?.focus({ preventScroll: true });
    } catch (error) {
      if (isOriginView()) setPageError(error instanceof Error ? error.message : t("mediaGen.attachImageFailed"));
    } finally {
      release();
    }
  }
  function onAttachmentInputChange(event: ChangeEvent<HTMLInputElement>) {
    appendAttachments(Array.from(event.target.files ?? []));
    event.currentTarget.value = "";
  }

  function generateImage(content: string, uploadParts: UploadableFilePart[], draft?: ComposerDraft) {
    return runMediaGeneration({
      content, uploadParts, draft, model: selectedImageModel,
      session, beginDirect, loadChats, setPageError, onUserMessage,
      isVisible: owner => !owner.isDisposed && visible.current === owner,
    });
  }
  return {
    attachments, fileInputRef, attachmentNames, ...imageControls, reuseImageActionLabel, clearAttachments, removeAttachmentAt,
    appendAttachments, onReuseImageForEditing, onAttachmentInputChange, generateImage,
  };
}
