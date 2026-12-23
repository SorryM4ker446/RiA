import { t } from "@/lib/locale";
import { dedupeAttachmentNames, encodeImageMessage, encodeVideoMessage, type ModelMode, type UploadableFilePart } from "@/features/chat/page-utils";
import { encodePersistedUserMessage } from "@/lib/ai/ui-message";
import { attachmentValidationError, MEDIA_LIMITS } from "@/lib/media/limits";
import { assetIdFromUrl } from "@/lib/media/message-codec";
import type { UIMessage } from "ai";
import type { ModelRef } from "@/lib/models/preferences-schema";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { type ChangeEvent, useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { chatApi, filesToUploadParts, persistConversationMessage } from "@/features/chat/api-client";
import { attachmentLabel } from "@/features/chat/draft";
import type { ConversationSession } from "@/features/chat/conversation-session";

type MediaView = {
  chatId: string | null;
  ready: boolean;
  setMessages: Dispatch<SetStateAction<UIMessage[]>>;
  reloadMessages: (chatId: string) => Promise<void>;
};
type Options = {
  /** The conversation on screen, whose draft holds the attachments. */
  session: ConversationSession;
  activeChatId: string | null;
  isConversationReady: boolean;
  isHistoryReady: boolean;
  setMessages: MediaView["setMessages"];
  reloadMessages: MediaView["reloadMessages"];
  ensureActiveChatId: (title: string, shouldActivate?: () => boolean) => Promise<string>;
  loadChats: (options?: { silent?: boolean }) => Promise<void>;
  setPageError: Dispatch<SetStateAction<string | null>>;
  modelMode: ModelMode;
  selectedImageModel: ModelRef | null;
  selectedVideoModel: ModelRef | null;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  onUserMessage: (message: { chatId: string; id: string }) => void;
};

type GenerationOptions = Pick<Options, "ensureActiveChatId" | "loadChats" | "setPageError"> & {
  kind: "image" | "video";
  model: ModelRef | null;
  content: string;
  uploadParts: UploadableFilePart[];
  getView: () => MediaView;
  isOriginView: () => boolean;
  setAsset: (messageId: string, url: string) => void;
  clearAttachments: () => void;
  setGenerating: (generating: boolean) => void;
  onUserMessage?: Options["onUserMessage"];
};

/**
 * How many attachment uploads are still running.
 *
 * The composer is locked while an upload is in flight, and a second attachment
 * can start before the first has finished. A boolean was not enough: whichever
 * upload returned first cleared the lock while the other was still running, so
 * the composer could be sent with an attachment that had not arrived.
 */
export function createUploadLock() {
  let inFlight = 0;
  return {
    begin() { inFlight += 1; },
    get busy() { return inFlight > 0; },
    /** Whether the composer is free again, so it can stop being locked. */
    end() { inFlight = Math.max(0, inFlight - 1); return inFlight === 0; }
  };
}

export type UploadLock = ReturnType<typeof createUploadLock>;

export type AttachmentUploadOptions = {
  files: File[];
  isReady?: () => boolean;
  modelMode: ModelMode;
  /** The names already in the composer, which the limits are counted against. */
  existingNames: string[];
  upload: (files: File[]) => Promise<UploadableFilePart[]>;
  setPageError: (error: string | null) => void;
  getVersion: () => number;
  /** The conversation on screen, for callers that can name it. */
  getConversationId?: () => string | null;
  getModelMode?: () => ModelMode;
  commit: (uploaded: UploadableFilePart[]) => void;
  setUploading: (uploading: boolean) => void;
  lock: UploadLock;
};

/**
 * Uploading one batch of chosen files.
 *
 * Separate from React for the same reason `runMediaGeneration` is: the
 * interesting behaviour is what happens to a result that arrives after the
 * conversation on screen has changed, which a renderer cannot express.
 */
export async function runAttachmentUpload({ files, isReady, modelMode, existingNames, upload, setPageError, getVersion, getConversationId, getModelMode, commit, setUploading, lock }: AttachmentUploadOptions) {
  // Initial history restoration can replace the draft conversation's identity.
  // File selection, paste and drop must all wait for that identity to settle.
  if (isReady && !isReady()) return;
  const combined = dedupeAttachmentNames([...existingNames, ...files.map((file) => file.name ?? "")]);
  const validation = attachmentValidationError(files, modelMode === "chat") || (modelMode === "video" && combined.length > 1 ? t("mediaGen.videoReferenceLimit") : null);
  if (validation) { setPageError(validation); return; }
  const maxAttachments = modelMode === "chat" ? MEDIA_LIMITS.attachmentCount : MEDIA_LIMITS.referenceCount;
  if (existingNames.length + files.length > maxAttachments) { setPageError(t(modelMode === "chat" ? "lib.media.tooManyAttachments" : "server.attachment.tooManyImages")); return; }
  const version = getVersion();
  const conversationId = getConversationId?.() ?? null;
  // A finished upload belongs to the conversation it was started in, so that is
  // what it is judged against — not a counter that only ever rises. Leaving a
  // conversation and coming back is not a different conversation: the reference
  // is still the user's and is still offered to them. Without an identity to
  // compare, the counter is all there is and it still decides.
  const isStillOurs = () => (!getModelMode || getModelMode() === modelMode) && (getConversationId ? getConversationId() === conversationId : version === getVersion());
  lock.begin();
  setUploading(true);
  setPageError(null);
  try {
    const uploaded = await upload(files);
    if (!isStillOurs()) return;
    commit(uploaded);
  } catch (error) {
    if (isStillOurs()) setPageError(error instanceof Error ? error.message : t("chatApi.uploadAttachmentFailed"));
  } finally {
    // The lock describes the composer, not the conversation on screen. Tying its
    // release to the view version meant an upload that outlived a conversation
    // switch never released it, and the composer stayed disabled for the rest
    // of the session.
    if (lock.end()) setUploading(false);
  }
}

// The request owns its chat ID; only the currently committed view owns UI setters.
// Keep this operation separate from React so deferred network races are testable.
export async function runMediaGeneration({ kind, model, content, uploadParts, getView, isOriginView, ensureActiveChatId, loadChats, setPageError, setAsset, clearAttachments, setGenerating, onUserMessage }: GenerationOptions) {
  if (!model) throw new Error(t("mediaGen.needModel"));
  const label = kind === "image" ? t("mediaGen.kindImage") : t("mediaGen.kindVideo");
  setGenerating(true);
  try {
    let chatId: string;
    try {
      chatId = await ensureActiveChatId(content || `${label}${t("mediaGen.defaultTitleSuffix")}`, isOriginView);
    } catch (error) {
      if (isOriginView()) setPageError(error instanceof Error ? error.message : t("chatApi.createConversationFailed"));
      return;
    }
    const userMessage: UIMessage = {
      id: crypto.randomUUID(), role: "user", metadata: { createdAt: new Date().toISOString() },
      parts: [...(content ? [{ type: "text" as const, text: content }] : []), ...uploadParts],
    };
    const assistantId = crypto.randomUUID();
    // The placeholder has no time; the answer's is when it arrived, as its row says.
    function publish(text: string, url?: string, settled = true) {
      const view = getView();
      if (view.chatId !== chatId || !view.ready) return;
      // History may have replaced the placeholder after A -> B -> A. Merge only
      // this request's messages, never replay the array captured when it started.
      view.setMessages((current) => {
        if (getView().chatId !== chatId) return current;
        const result: UIMessage = {
          id: assistantId, role: "assistant", parts: [{ type: "text", text }],
          metadata: settled ? { createdAt: new Date().toISOString() } : { mediaGenerationPending: true },
        };
        const withUser = current.some((message) => message.id === userMessage.id) ? current : [...current, userMessage];
        return withUser.some((message) => message.id === result.id)
          ? withUser.map((message) => message.id === result.id ? result : message)
          : [...withUser, result];
      });
      if (url) setAsset(assistantId, url);
    }
    if (isOriginView() || getView().chatId === chatId) onUserMessage?.({ chatId, id: userMessage.id });
    publish(`${t("mediaGen.generatingPrefix")}${label}...`, undefined, false);
    try {
      await persistConversationMessage({
        chatId, role: "user", clientMessageId: userMessage.id,
        content: uploadParts.length ? encodePersistedUserMessage({ type: "user-message", text: content, files: uploadParts.map(({ url, mediaType, filename }) => ({ url, mediaType, ...(filename ? { filename } : {}) })) }) : content,
      });
      const payload = await chatApi.generateMedia(kind, content, model, uploadParts, chatId);
      const text = `${label}${t("mediaGen.completedSuffix")} · ${payload.modelId ?? model.modelId}`;
      const result = { assetId: payload.asset.assetId, relativePath: payload.asset.relativePath, mediaType: payload.asset.mediaType, modelId: payload.modelId ?? model.modelId, text };
      await persistConversationMessage({
        chatId, role: "assistant", clientMessageId: assistantId,
        content: kind === "image" ? encodeImageMessage({ ...result, type: "image-result" }) : encodeVideoMessage({ ...result, type: "video-result" }),
      });
      publish(text, payload.asset.url);
      // A draft can become a real SDK Chat while its first history fetch is in
      // flight. Restart that fetch after persistence so it cannot hide the result.
      const view = getView();
      if (view.chatId === chatId && !view.ready) await view.reloadMessages(chatId);
      await loadChats({ silent: true });
      if (isOriginView()) clearAttachments();
    } catch (error) {
      const text = `${label}${t("mediaGen.failedSuffix")}`;
      try {
        await persistConversationMessage({ chatId, role: "assistant", content: text, clientMessageId: assistantId, status: "error" });
        const view = getView();
        if (view.chatId === chatId && !view.ready) await view.reloadMessages(chatId);
        await loadChats({ silent: true });
      } catch {
        // Keep the failure visible even if persistence is unavailable.
      }
      publish(text);
      if (isOriginView()) setPageError(error instanceof Error ? error.message : `${label}${t("mediaGen.failedShortSuffix")}`);
    }
  } finally {
    setGenerating(false);
  }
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

export function useMediaGeneration({ session, activeChatId, isConversationReady, isHistoryReady, setMessages, reloadMessages, ensureActiveChatId, loadChats, setPageError, modelMode, selectedImageModel, selectedVideoModel, textareaRef, onUserMessage }: Options) {
  const [isGeneratingImage, setIsGeneratingImage] = useState(false);
  const [isGeneratingVideo, setIsGeneratingVideo] = useState(false);
  const [isUploadingAttachments, setIsUploadingAttachments] = useState(false);
  // Attachments are part of the conversation's draft: stored as the reference the
  // upload returned rather than as the chosen file, since a file cannot be recovered
  // after a reload and a reference can.
  const attachments = useSyncExternalStore(session.subscribe, () => session.getSnapshot().draft.attachments, () => session.getSnapshot().draft.attachments);
  const [attachingImageKey, setAttachingImageKey] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const viewRef = useRef<MediaView & { session: ConversationSession }>({ chatId: activeChatId, ready: isHistoryReady, setMessages, reloadMessages, session });
  const viewVersionRef = useRef(0);
  const uploadLockRef = useRef(createUploadLock());
  const modeRef = useRef(modelMode);
  useLayoutEffect(() => {
    modeRef.current = modelMode;
    if (viewRef.current.chatId !== activeChatId) viewVersionRef.current += 1;
    viewRef.current = { chatId: activeChatId, ready: isHistoryReady, setMessages, reloadMessages, session };
  });
  const attachmentNames = attachments.map(attachmentLabel);
  const setAttachmentsOf = (target: ConversationSession, change: (current: UploadableFilePart[]) => UploadableFilePart[]) =>
    target.setDraft(draft => ({ ...draft, attachments: change(draft.attachments) }));
  const replaceAttachments = useCallback((next: UploadableFilePart[]) => setAttachmentsOf(viewRef.current.session, () => next), []);
  const reuseImageActionLabel = modelMode === "image" ? t("mediaGen.reuseEdit") : modelMode === "video" ? t("mediaGen.reuseVideoRef") : null;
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
    if (!nextFiles.length) return;
    if (uploadLockRef.current.busy) { setPageError(t("ui.chat.use-media-generation.attachmentsAreProcessingWaitBeforeAdding")); return; }
    const origin = session;
    // The upload belongs to this draft even if the user opens enough other
    // conversations to evict it. Explicit removal still revokes its writes.
    const release = origin.holdUpload();
    await runAttachmentUpload({
      files: nextFiles,
      isReady: () => isConversationReady,
      modelMode,
      existingNames: attachments.map((part) => part.filename ?? ""),
      upload: filesToUploadParts,
      setPageError: (error) => { if (viewRef.current.session === origin) setPageError(error); },
      getVersion: () => viewVersionRef.current,
      getConversationId: () => origin.id,
      getModelMode: () => viewRef.current.session === origin ? modeRef.current : modelMode,
      commit: (uploaded) => setAttachmentsOf(origin, current => [...current, ...uploaded]),
      setUploading: setIsUploadingAttachments,
      lock: uploadLockRef.current
    }).finally(release);
  }
  async function onReuseImageForEditing(params: { imageUrl: string; key: string; filenameBase: string }) {
    if (!isConversationReady) return;
    const lock = uploadLockRef.current;
    if (lock.busy) { setPageError(t("ui.chat.use-media-generation.attachmentsAreProcessingWaitBeforeAdding")); return; }
    const stored = assetIdFromUrl(params.imageUrl) !== null;
    const version = viewVersionRef.current;
    const isOriginView = () => version === viewVersionRef.current && viewRef.current.session === session && modeRef.current === modelMode;
    // A stored picture is not uploaded again: only its type is read, which takes a moment. That is the
    // reuse button's own wait, and sending waits for it, rather than the whole page turning busy (the send
    // button changing to stop, every control dimming) and back.
    if (stored) lock.begin();
    setPageError(null);
    setAttachingImageKey(params.key);
    try {
      const blob = stored ? null : await chatApi.readImage(params.imageUrl);
      const mediaType = blob ? (blob.type.startsWith("image/") ? blob.type : "image/png") : await chatApi.readStoredImageType(params.imageUrl);
      if (!isOriginView()) return;
      const extension = mediaType.includes("jpeg") ? "jpg" : mediaType.includes("webp") ? "webp" : mediaType.includes("gif") ? "gif" : "png";
      const filename = `${params.filenameBase}.${extension}`;
      if (blob) {
        await appendAttachments([new File([blob], filename, { type: mediaType })]);
      } else {
        const current = session.getSnapshot().draft.attachments;
        const count = current.length;
        if (current.some(item => item.url === params.imageUrl)) return;
        if (modelMode === "video" && count >= 1) { setPageError(t("mediaGen.videoReferenceLimit")); return; }
        if (modelMode === "chat" && count >= MEDIA_LIMITS.attachmentCount) { setPageError(t("lib.media.tooManyAttachments")); return; }
        if (modelMode === "image" && count >= MEDIA_LIMITS.referenceCount) { setPageError(t("server.attachment.tooManyImages")); return; }
        setAttachmentsOf(session, current => [...current, { type: "file", url: params.imageUrl, mediaType, filename }]);
      }
      // Focus without scrolling: the conversation stays where it was being read.
      if (isOriginView()) textareaRef.current?.focus({ preventScroll: true });
    } catch (error) {
      if (isOriginView()) setPageError(error instanceof Error ? error.message : t("mediaGen.attachImageFailed"));
    } finally {
      // The last one out clears the page's upload state, whichever kind it was.
      if (stored && lock.end()) setIsUploadingAttachments(false);
      setAttachingImageKey((current) => current === params.key ? null : current);
    }
  }
  function onAttachmentInputChange(event: ChangeEvent<HTMLInputElement>) {
    appendAttachments(Array.from(event.target.files ?? []));
    event.currentTarget.value = "";
  }

  function generate(kind: "image" | "video", content: string, uploadParts: UploadableFilePart[]) {
    const version = viewVersionRef.current;
    const origin = session;
    return runMediaGeneration({
      kind, content, uploadParts, model: kind === "image" ? selectedImageModel : selectedVideoModel,
      getView: () => viewRef.current, isOriginView: () => version === viewVersionRef.current,
      ensureActiveChatId, loadChats, setPageError, onUserMessage,
      // Only what was sent leaves the draft it came from.
      clearAttachments: () => { setAttachmentsOf(origin, current => remainingAttachments(current, uploadParts)); if (fileInputRef.current) fileInputRef.current.value = ""; },
      setGenerating: kind === "image" ? setIsGeneratingImage : setIsGeneratingVideo,
      setAsset: (id, url) => viewRef.current.session.setAsset(kind, id, url),
    });
  }
  return {
    isGeneratingImage, isGeneratingVideo, isUploadingAttachments,
    attachments, replaceAttachments,
    attachingImageKey, fileInputRef, attachmentNames, reuseImageActionLabel, clearAttachments, removeAttachmentAt,
    appendAttachments, onReuseImageForEditing, onAttachmentInputChange,
    generateImage: (content: string, uploadParts: UploadableFilePart[]) => generate("image", content, uploadParts),
    generateVideo: (content: string, uploadParts: UploadableFilePart[]) => generate("video", content, uploadParts),
  };
}
