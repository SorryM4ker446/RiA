import type { UIMessage } from "ai";
import { type Dispatch, type SetStateAction, useEffect, useRef, useState } from "react";
import { t } from "@/lib/locale";
import { encodePersistedUserMessage } from "@/lib/ai/ui-message";
import { readMessageInvocation } from "@/lib/chat/invocation-schema";
import { readWorkspaceReferences } from "@/lib/project-files/reference-schema";
import { animateRemoval } from "@/lib/ui/removal";
import type { ModelRef } from "@/lib/models/preferences-schema";
import { chatApi } from "@/features/chat/api-client";
import { hasLaterUserMessage, readText, type ChatSummary, type ModelMode, type UploadableFilePart } from "@/features/chat/page-utils";
import type { DeleteTarget } from "@/features/chat/types";
import { HistoryUnavailableError, type ConversationSession } from "@/features/chat/conversation-session";

type Options = {
  session: ConversationSession;
  activeChatId: string | null;
  messages: UIMessage[];
  setMessages: (messages: UIMessage[] | ((current: UIMessage[]) => UIMessage[])) => void;
  isPending: boolean;
  isDocumentScopeSaving: boolean;
  selectedModel: ModelRef | null;
  sentChatModel: ModelRef | null;
  modelMode: ModelMode;
  generateImage: (content: string, uploadParts: UploadableFilePart[]) => Promise<void>;
  generateVideo: (content: string, uploadParts: UploadableFilePart[]) => Promise<void>;
  loadChats: () => Promise<void>;
  performDeleteChat: (chatId: string) => Promise<void>;
  setPageError: Dispatch<SetStateAction<string | null>>;
  setSentWithoutModel: (value: boolean) => void;
  onStop: () => void;
};

/** Editing, answering again and deleting messages, and deleting conversations, with the dialog that confirms it. */
export function useMessageActions(options: Options) {
  const { session, activeChatId, messages, setMessages, isPending, isDocumentScopeSaving, setPageError } = options;
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [editingMessageText, updateEditingText] = useState("");
  const [retryEdit, setRetryEdit] = useState<{ chatId: string; messageId: string; queueId: string } | null>(null);
  const editRevision = useRef(0);
  const submittingEdit = useRef<number | null>(null);
  const activeSession = useRef(session);
  activeSession.current = session;
  const editingQueuedId = retryEdit?.chatId === activeChatId && retryEdit.messageId === editingMessageId ? retryEdit.queueId : undefined;
  const [pendingDelete, setPendingDelete] = useState<DeleteTarget | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  function startEditingMessage(message: UIMessage) {
    editRevision.current++;
    setRetryEdit(null);
    setEditingMessageId(message.id);
    updateEditingText(readText(message));
  }
  function cancelEditingMessage() {
    if (editingQueuedId && !session.setQueue(queue => queue.filter(item => item.id !== editingQueuedId))) {
      setPageError(t("chatState.storageUnavailable"));
      return;
    }
    editRevision.current++;
    setRetryEdit(null);
    setEditingMessageId(null);
    updateEditingText("");
  }

  function setEditingMessageText(text: string) {
    editRevision.current++;
    updateEditingText(text);
    if (!editingQueuedId || !text.trim()) return;
    const item = session.getSnapshot().queue.find(entry => entry.id === editingQueuedId && entry.held === "failed");
    const original = messages.find(message => message.id === editingMessageId);
    if (!item || !original) return;
    const workspaceReferences = readWorkspaceReferences(original.metadata, text);
    if (!session.setQueue(queue => queue.map(entry => entry === item ? { ...entry, text, workspaceReferences } : entry), undefined, item)) {
      if (activeChatId && session.queuedElsewhereWasChanged(item)) {
        const queueId = crypto.randomUUID();
        const copy = { ...item, id: queueId, text, workspaceReferences };
        if (session.setQueue(queue => [copy, ...queue.filter(entry => entry !== item)])) {
          setRetryEdit({ chatId: activeChatId, messageId: original.id, queueId });
          setPageError(t("chatState.editConflict"));
          return;
        }
      }
      setPageError(t("chatState.storageUnavailable"));
    }
  }

  async function saveEditedMessage(message: UIMessage) {
    if (isPending || isDocumentScopeSaving) return;
    const nextText = editingMessageText.trim();
    if (!nextText || !activeChatId) return;
    // Later turns were answered from the message as it was, so rewriting it would
    // leave them answering something no longer there. It goes out again at the end.
    if (editingQueuedId || hasLaterUserMessage(messages, message.id)) { await resendEditedMessage(message, nextText, activeChatId); return; }

    const workspaceReferences = readWorkspaceReferences(message.metadata, nextText);
    const previous = messages;
    setEditingMessageId(null);
    updateEditingText("");
    setMessages((current) => current.map((item) => item.id === message.id ? {
      ...item, parts: [{ type: "text", text: nextText }], metadata: { ...(item.metadata as object), workspaceReferences },
    } : item));
    try {
      const invocation = readMessageInvocation(message.metadata);
      await chatApi.editMessage(activeChatId, message.id, invocation || workspaceReferences?.length
        ? encodePersistedUserMessage({ type: "user-message", text: nextText, files: [], invocation: invocation ?? undefined, workspaceReferences }) : nextText);
    } catch (editError) {
      setMessages(previous);
      setPageError(editError instanceof Error ? editError.message : t("chatApi.saveEditFailed"));
      return;
    }
    await regenerateMessage(message.id);
  }

  /** The original and everything after it stay as they are. A failure reopens the edit. */
  async function resendEditedMessage(message: UIMessage, text: string, chatId: string) {
    if (!options.selectedModel) { options.setSentWithoutModel(true); return; }
    // Waiting for the submission lock can outlive this edit.
    const revision = editRevision.current;
    if (submittingEdit.current === revision) return;
    const queued = editingQueuedId ? session.getSnapshot().queue.find(item => item.id === editingQueuedId && item.held === "failed") : undefined;
    const id = queued?.id ?? crypto.randomUUID();
    const close = () => {
      if (editRevision.current !== revision) return;
      setRetryEdit(null);
      setEditingMessageId(null);
      updateEditingText("");
    };
    setPageError(null);
    if (options.modelMode === "image") { close(); await options.generateImage(text, []); return; }
    if (options.modelMode === "video") { close(); await options.generateVideo(text, []); return; }
    const invocation = readMessageInvocation(message.metadata);
    const workspaceReferences = readWorkspaceReferences(message.metadata, text);
    // The request is trimmed, but recovery must match the exact saved edit.
    const draft = { text: editingMessageText, attachments: [], workspaceReferences };
    const restore = (queueId = id) => {
      if (activeSession.current !== session || editRevision.current !== revision) return;
      setRetryEdit({ chatId, messageId: message.id, queueId });
      setEditingMessageId(message.id);
      updateEditingText(draft.text);
    };
    const preserveConflict = () => {
      // Another window owns the original identity now. Keep this edit separate
      // so neither retry nor cancellation can modify the other copy.
      const copy = crypto.randomUUID();
      const persisted = session.recoverDraftToQueue(copy, draft);
      restore(copy);
      if (activeSession.current === session) setPageError(t(persisted ? "chatState.editConflict" : "chatState.storageUnavailable"));
    };
    if (editingQueuedId && !queued) { preserveConflict(); return; }
    submittingEdit.current = revision;
    try {
      const result = await session.send(
        { id, role: "user", metadata: { ...(invocation ? { invocation } : {}),
          ...(workspaceReferences?.length ? { workspaceReferences } : {}), createdAt: new Date().toISOString() }, parts: [{ type: "text", text }] },
        { body: { chatId, ...(options.sentChatModel ? { model: options.sentChatModel } : {}), mode: "chat" } },
        { draft, queued, recoverRefused: "queue", onStarted: close },
      );
      if (result === "conflict") {
        if (editRevision.current === revision) preserveConflict();
        return;
      }
      if (result === "storage-error") {
        restore();
        if (activeSession.current === session) setPageError(t("chatState.storageUnavailable"));
        return;
      }
      if (result === "refused") restore();
      if (result !== "saved") return;
    } catch (sendError) {
      session.recoverDraftToQueue(id, draft);
      restore();
      if (activeSession.current === session) setPageError(sendError instanceof HistoryUnavailableError ? t("chatState.sendContextLost") : sendError instanceof Error ? sendError.message : t("chatState.sendFailed"));
      return;
    } finally {
      if (submittingEdit.current === revision) submittingEdit.current = null;
    }
    await options.loadChats();
  }

  async function regenerateMessage(messageId: string) {
    if (isPending || isDocumentScopeSaving || !activeChatId) return;
    setPageError(null);
    try {
      // The chat client keeps the transport it was made with, so the current
      // preferences travel with the request itself.
      await session.regenerate({ messageId, body: { chatId: activeChatId, ...(options.sentChatModel ? { model: options.sentChatModel } : {}), mode: options.modelMode } });
      await options.loadChats();
    } catch (regenerateError) {
      setPageError(regenerateError instanceof Error ? regenerateError.message : t("chatState.regenerateFailed"));
    }
  }

  function requestDeleteConversation(chat: ChatSummary) { setPendingDelete({ kind: "chat", chat }); }
  function requestDeleteMessage(message: UIMessage) { setPendingDelete({ kind: "message", message }); }
  function closeDeleteDialog() { if (!isDeleting) setPendingDelete(null); }

  async function performDeleteMessage(messageId: string) {
    if (!activeChatId) return;
    const previous = messages;
    await animateRemoval(messageId, () => setMessages((current) => current.filter((message) => message.id !== messageId)));
    try {
      await chatApi.deleteMessage(activeChatId, messageId);
      await options.loadChats();
    } catch (deleteError) {
      setMessages(previous);
      throw deleteError;
    }
  }

  async function confirmDelete() {
    if (!pendingDelete) return;
    setPageError(null);
    setIsDeleting(true);
    try {
      if (pendingDelete.kind === "chat") await options.performDeleteChat(pendingDelete.chat.id);
      else await performDeleteMessage(pendingDelete.message.id);
    } catch (deleteError) {
      setPageError(deleteError instanceof Error ? deleteError.message : t("chatState.deleteFailed"));
    } finally {
      setIsDeleting(false);
      setPendingDelete(null);
    }
  }

  const { onStop } = options;
  useEffect(() => {
    if (!pendingDelete) return;
    function onKeyDown(event: globalThis.KeyboardEvent) {
      if (event.key !== "Escape" || isDeleting) return;
      if (pendingDelete) {
        setPendingDelete(null);
        return;
      }
      // Escape stops a running turn. The composer is left alone: someone
      // pressing Escape to dismiss something should not silently abandon an
      // answer they were watching.
      if (isPending) onStop();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pendingDelete, isDeleting, isPending, onStop]);

  return {
    editingMessageId, editingMessageText, editingQueuedId, setEditingMessageText, startEditingMessage, cancelEditingMessage, saveEditedMessage, regenerateMessage,
    pendingDelete, isDeleting, requestDeleteConversation, requestDeleteMessage, closeDeleteDialog, confirmDelete,
  };
}
