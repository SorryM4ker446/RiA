import { type ClipboardEvent, type DragEvent, type KeyboardEvent, useEffect, useRef, useState } from "react";
import type { MessageKey } from "@/lib/locale/zh-CN";
import type { ModelLibraryItem, ModelRef } from "@/lib/models/preferences-schema";
import type { ModelMode, UploadableFilePart } from "@/features/chat/page-utils";
import type { ComposerChoice } from "@/features/chat/use-tools";
import { MAX_QUEUED, type ComposerDraft, type ConversationSession, type QueuedMessage } from "@/features/chat/conversation-session";
import { useToast } from "@/components/ui/toast";
import { embeddedClipboardImages } from "./clipboard-content";
import { t, tf } from "@/lib/locale";

export type ComposerSubmission = { draft: ComposerDraft; chatOnly?: boolean } | { queued: QueuedMessage };

type Options = {
  session: ConversationSession;
  queue: QueuedMessage[];
  queueForApproval: boolean;
  queueNeedsReview: boolean;
  queueSelectionPending: boolean;
  sendingQueuedId?: string;
  activeChatId: string | null;
  /** The service's word on the open conversation. */
  answeringThere: boolean;
  awaitingApprovalThere: boolean;
  /** This page is answering or making something in it. */
  answeringHere: boolean;
  isPending: boolean;
  isConversationReady: boolean;
  isHistoryReady: boolean;
  isDocumentScopeSaving: boolean;
  modelMode: ModelMode;
  choice: ComposerChoice;
  selectedModel: ModelRef | null;
  selectedModelInfo: ModelLibraryItem | undefined;
  appendAttachments: (files: File[]) => void | Promise<void>;
  setPageError: (message: string) => void;
  onSubmit: (request: ComposerSubmission) => Promise<void>;
  onStop: () => void;
};

/**
 * The message box: typing, pasting and dropping files into it, and the messages
 * queued behind an answer.
 *
 * Messages written while the conversation is still answering wait in its
 * session's queue, in order, and are sent one by one once it is free: not
 * answering, here or elsewhere, and not waiting for an approval. The queue is
 * kept in this browser like the drafts. A queued message carries its text and
 * its already-uploaded attachments; a tool or skill choice is not queued.
 */
export function useComposer(options: Options) {
  const { session, queue, activeChatId, isPending, isConversationReady, modelMode, choice, selectedModel, selectedModelInfo } = options;
  const toast = useToast();
  const queueInsteadOfSend = modelMode === "chat" && (options.answeringHere || options.answeringThere || options.queueForApproval);
  const canQueue = (draft: ComposerDraft) => session.getSnapshot().startingSend !== "replan" && !session.getSnapshot().sendingUpdate
    && draft.imageEdit !== null && !draft.imageEdit?.mask
    && !session.isUnconfirmedUpdate(draft) && Boolean(activeChatId) && isConversationReady && queueInsteadOfSend && !choice.tool && !choice.skills.length
    && !session.uploading && (draft.text.trim().length > 0 || draft.attachments.length > 0) && session.getSnapshot().queue.length < MAX_QUEUED;

  function queueMessage(draft: ComposerDraft) {
    if (!canQueue(draft) || session.getSnapshot().draft !== draft) return;
    if (!session.queueDraft()) options.setPageError(t("chatState.storageUnavailable"));
  }
  function removeQueued(id: string) { if (!session.setQueue(current => current.filter(item => item.id !== id))) options.setPageError(t("chatState.storageUnavailable")); }
  /** Back into the message box to change, out of the queue. Only into an empty box, so nothing typed is lost. */
  function editQueued(id: string) {
    if (session.hasDraft || session.uploading) { toast(t("chat.queue.occupied")); return; }
    void session.editQueued(id).then(saved => { if (!saved) options.setPageError(t("chatState.storageUnavailable")); });
  }

  // What sending would refuse keeps the next message queued, where it can be
  // changed or removed, and the queue says why instead of seeming stuck.
  const nextQueued = queue[0];
  const review = options.queueNeedsReview && nextQueued?.queuedMode !== "chat";
  const queueHeldBy: { key: MessageKey; values?: Record<string, string>; review?: boolean; confirmable?: boolean } | null = !nextQueued || modelMode !== "chat" ? null
    : nextQueued.steeringId ? { key: "chat.queue.unconfirmed" }
    : nextQueued.held === "failed" || nextQueued.imageEdit === null || nextQueued.imageEdit?.mask ? { key: "chat.queue.heldFailed" }
    : !selectedModel ? { key: "chat.queue.heldNoModel", review }
    : nextQueued.attachments.some((part: UploadableFilePart) => part.mediaType.startsWith("image/")) && !selectedModelInfo?.supportsImageInput
      ? { key: selectedModelInfo ? "chat.queue.heldNoImages" : "chatState.imageInputUnverified", values: { modelId: selectedModel.modelId }, review }
    : !selectedModelInfo ? { key: "chat.queue.reviewUnverifiedModel", values: { modelId: selectedModel.modelId }, confirmable: true }
    : review ? { key: "chat.queue.reviewAfterModeChange", confirmable: true } : null;
  const queueHeld = queueHeldBy !== null;
  const canSendNext = Boolean(activeChatId && nextQueued && !nextQueued.held && !options.sendingQueuedId && !options.queueForApproval && !options.queueSelectionPending &&
    !isPending && !options.isDocumentScopeSaving && !options.answeringThere && !options.awaitingApprovalThere &&
    isConversationReady && options.isHistoryReady && modelMode === "chat");
  // A single-model or template-bound conversation may have no other model
  // to select. Confirm just the displayed head, via the ordinary queue send.
  const confirmQueued = canSendNext && queueHeldBy?.confirmable
    ? () => void options.onSubmit({ queued: nextQueued }) : undefined;
  // The next queued message goes once the conversation is free. It leaves the
  // queue only once it is actually on its way (sending takes it out).
  const sendNext = useRef(options.onSubmit);
  useEffect(() => { sendNext.current = options.onSubmit; });
  useEffect(() => {
    if (!canSendNext || queueHeld) return;
    void sendNext.current({ queued: nextQueued });
  }, [canSendNext, nextQueued, queueHeld]);

  /**
   * Dropping a file on the composer attaches it the same way choosing it does.
   * The drag only counts when it actually carries files, so dragging selected
   * text does not light up the whole composer.
   */
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  function onComposerDragOver(event: DragEvent<HTMLElement>) {
    if (!Array.from(event.dataTransfer?.types ?? []).includes("Files")) return;
    event.preventDefault();
    event.dataTransfer!.dropEffect = "copy";
    setIsDraggingFiles(true);
  }
  function onComposerDragLeave(event: DragEvent<HTMLElement>) {
    // Only clear when the pointer actually left the composer; dragging across
    // its children fires leave events that would otherwise flicker the outline.
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setIsDraggingFiles(false);
  }
  function onComposerDrop(event: DragEvent<HTMLElement>) {
    const files = Array.from(event.dataTransfer?.files ?? []);
    setIsDraggingFiles(false);
    if (!files.length) return;
    event.preventDefault();
    void options.appendAttachments(files);
  }
  function onTextareaPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const pastedFiles = Array.from(event.clipboardData?.items ?? [])
      .filter((item) => item.kind === "file")
      .map((item) => item.getAsFile())
      .filter((file): file is File => Boolean(file));
    if (pastedFiles.length > 0) {
      if (!event.clipboardData.getData("text/plain")) event.preventDefault();
      void options.appendAttachments(pastedFiles);
      return;
    }
    // The textarea inserts text/plain normally. Inline image bytes from rich
    // selections go through the same attachment validation and upload path.
    const embedded = embeddedClipboardImages(event.clipboardData?.getData("text/html") ?? "");
    if ("error" in embedded) {
      options.setPageError(tf("chat.composer.pasteImagesRefused", { reason: t(embedded.error) }));
      return;
    }
    if (embedded.files.length) void options.appendAttachments(embedded.files);
  }

  function handleTextareaKeyDown(event: KeyboardEvent<HTMLTextAreaElement>, draft: ComposerDraft) {
    if (event.nativeEvent.isComposing) return;
    // Escape in the message box stops a running answer; with Shift it is the
    // "focus the message box" shortcut, which is already satisfied here.
    if (event.key === "Escape" && !event.shiftKey && isPending) {
      event.preventDefault();
      options.onStop();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (event.repeat) return;
      if (canQueue(draft)) { queueMessage(draft); return; }
      if (queueInsteadOfSend || isPending || !isConversationReady) return;
      if (!draft.text.trim() && !draft.attachments.length && !choice.document) return;
      void options.onSubmit({ draft });
    }
  }

  return {
    queuedMessages: queue, queueHeldBy, confirmQueued, queueInsteadOfSend, canQueue, queueMessage, removeQueued, editQueued,
    isDraggingFiles, onComposerDragOver, onComposerDragLeave, onComposerDrop, onTextareaPaste, handleTextareaKeyDown,
  };
}
