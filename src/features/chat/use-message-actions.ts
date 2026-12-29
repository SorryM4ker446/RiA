import type { UIMessage } from "ai";
import { type Dispatch, type SetStateAction, useEffect, useLayoutEffect, useRef, useState } from "react";
import { t } from "@/lib/locale";
import { encodePersistedUserMessage } from "@/lib/ai/ui-message";
import { readMessageInvocation } from "@/lib/chat/invocation-schema";
import { readWorkspaceReferences } from "@/lib/project-files/reference-schema";
import { animateRemoval } from "@/lib/ui/removal";
import type { ModelRef } from "@/lib/models/preferences-schema";
import { chatApi } from "@/features/chat/api-client";
import { canRegenerateInChat, editRequiresResend, readText, unconfirmedResultFor, type ChatSummary, type ModelMode, type UploadableFilePart } from "@/features/chat/page-utils";
import type { DeleteTarget } from "@/features/chat/types";
import { HistoryUnavailableError, type ConversationSession } from "@/features/chat/conversation-session";
import { isLiveTurnMessage, type ReplyPresentation } from "./reply-presentation";

type Options = {
  session: ConversationSession;
  activeChatId: string | null;
  messages: UIMessage[];
  reply: ReplyPresentation;
  isPending: boolean;
  isDocumentScopeSaving: boolean;
  selectedModel: ModelRef | null;
  sentChatModel: ModelRef | null;
  modelMode: ModelMode;
  generateImage: (content: string, uploadParts: UploadableFilePart[]) => Promise<boolean>;
  loadChats: () => Promise<void>;
  performDeleteChat: (chatId: string) => Promise<void>;
  setPageError: Dispatch<SetStateAction<string | null>>;
  setSentWithoutModel: (value: boolean) => void;
};

/** Editing, answering again and deleting messages, and deleting conversations, with the dialog that confirms it. */
export function useMessageActions(options: Options) {
  const { session, activeChatId, messages, reply, isPending, isDocumentScopeSaving, setPageError } = options;
  // Only opening/closing an editor changes the transcript. Its field owns
  // keystrokes, and save reads the exact value at the time of the action.
  const [editor, setEditor] = useState<{ session: ConversationSession; messageId: string; initial: string; tailId: string; queueId?: string } | null>(null);
  const editingText = useRef("");
  const editRevision = useRef(0);
  const submittingEdit = useRef<number | null>(null);
  const activeSession = useRef<ConversationSession | null>(session);
  useLayoutEffect(() => {
    activeSession.current = session;
    editRevision.current++;
    return () => { activeSession.current = null; };
  }, [session]);
  const editingMessageId = editor?.session === session ? editor.messageId : null;
  const editingQueuedId = editingMessageId ? editor?.queueId : undefined;
  const [pendingDelete, setPendingDelete] = useState<(DeleteTarget & { owner?: ConversationSession }) | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  if (editor && editor.session !== session) setEditor(null);
  if (pendingDelete?.kind === "message" && !isDeleting && (pendingDelete.owner !== session
    || !messages.includes(pendingDelete.message) || protectedMessage(pendingDelete.message.id))) {
    setPendingDelete(null);
  }

  function protectedMessage(id: string) {
    const state = session.getSnapshot();
    return state.regenerating || state.savingEditId === id || state.submitting === id || state.queue.some(item => item.id === id && item.held === "unconfirmed")
      || isLiveTurnMessage(session.chat.messages, id, session.chat.status, reply.live);
  }

  function canChange(message: UIMessage) {
    return activeSession.current === session && !session.isDisposed && session.chat.messages.includes(message) && !unconfirmedResultFor(message) && !protectedMessage(message.id);
  }

  function startEditingMessage(message: UIMessage) {
    if (isPending || reply.live || !canChange(message)) return;
    editRevision.current++;
    editingText.current = readText(message);
    const tailId = session.chat.messages.filter(item => !unconfirmedResultFor(item)).at(-1)!.id;
    setEditor({ session, messageId: message.id, initial: editingText.current, tailId });
  }
  function cancelEditingMessage() {
    // A conflict receipt delivered by flush must not re-create a cancelled edit.
    editRevision.current++;
    if (editingQueuedId && !session.discardFailedEdit(editingQueuedId)) {
      setPageError(t("chatState.storageUnavailable"));
      return;
    }
    setEditor(null);
  }

  function setEditingMessageText(text: string) {
    const revision = ++editRevision.current;
    editingText.current = text;
    if (!editor || !editingQueuedId) return;
    const item = session.getSnapshot().queue.find(entry => entry.id === editingQueuedId && entry.held === "failed");
    const original = messages.find(message => message.id === editingMessageId);
    if (!item || !original) return;
    const workspaceReferences = readWorkspaceReferences(original.metadata, text);
    session.updateFailedEdit(item, { ...item, text, workspaceReferences }, queueId => {
      if (revision !== editRevision.current || activeSession.current !== session) return;
      if (queueId) {
        editRevision.current++;
        setEditor({ ...editor, initial: text, queueId });
      }
      setPageError(t(queueId ? "chatState.editConflict" : "chatState.storageUnavailable"));
    });
  }

  async function saveEditedMessage(message: UIMessage) {
    if (!editor || isPending || isDocumentScopeSaving || reply.live || !canChange(message) || message.id !== editingMessageId) return;
    const nextText = editingText.current.trim();
    if (!nextText || !activeChatId) return;
    if (editingQueuedId || editRequiresResend(messages, message.id, options.modelMode, session.getSnapshot())) {
      await resendEditedMessage(message, nextText, activeChatId);
      return;
    }

    const workspaceReferences = readWorkspaceReferences(message.metadata, nextText);
    const revision = editRevision.current;
    setEditor(null);
    const edited: UIMessage = {
      ...message, parts: [{ type: "text", text: nextText }], metadata: { ...(message.metadata as object), workspaceReferences },
    };
    let expectedEdit: Awaited<ReturnType<ConversationSession["saveUserEdit"]>>;
    try {
      const invocation = readMessageInvocation(message.metadata);
      const content = invocation || workspaceReferences?.length
        ? encodePersistedUserMessage({ type: "user-message", text: nextText, files: [], invocation: invocation ?? undefined, workspaceReferences }) : nextText;
      expectedEdit = await session.saveUserEdit(message, edited, content, { text: editingText.current, attachments: [], workspaceReferences }, editor);
    } catch (editError) {
      if (activeSession.current === session) setPageError(editError instanceof Error ? editError.message : t("chatApi.saveEditFailed"));
      return;
    }
    // A completed PATCH belongs to its original session. A follow-up using
    // the old view's model and mode can start only while that view survives.
    if (expectedEdit && revision === editRevision.current && session.chat.messages.includes(edited)
      && !editRequiresResend(session.chat.messages, message.id, options.modelMode, session.getSnapshot())) await regenerateMessage(message.id, expectedEdit);
  }

  /** The original and everything after it stay as they are. A failure reopens the edit. */
  async function resendEditedMessage(message: UIMessage, text: string, chatId: string) {
    if (!editor) return;
    if (!options.selectedModel) { options.setSentWithoutModel(true); return; }
    // Waiting for the submission lock can outlive this edit.
    const revision = editRevision.current;
    if (submittingEdit.current === revision) return;
    const queued = editingQueuedId ? session.getSnapshot().queue.find(item => item.id === editingQueuedId && item.held === "failed") : undefined;
    const id = queued?.id ?? crypto.randomUUID();
    const close = () => {
      if (editRevision.current !== revision) return;
      setEditor(null);
    };
    setPageError(null);
    const invocation = readMessageInvocation(message.metadata);
    const workspaceReferences = readWorkspaceReferences(message.metadata, text);
    // The request is trimmed, but recovery must match the exact saved edit.
    const draft = { text: editingText.current, attachments: [], workspaceReferences };
    const restore = (queueId = id) => {
      if (activeSession.current !== session || editRevision.current !== revision) return;
      setEditor({ ...editor, initial: draft.text, queueId });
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
    if (options.modelMode === "image") {
      if (queued && session.queuedElsewhereWasChanged(queued)) { preserveConflict(); return; }
      close();
      const saved = await options.generateImage(text, []);
      if (session.isDisposed) return;
      if (saved) {
        if (queued && !session.setQueue(items => items.filter(item => item !== queued), undefined, queued)
          && activeSession.current === session) setPageError(t("chatState.storageUnavailable"));
      } else if (activeSession.current === session && editRevision.current === revision) {
        setEditor({ ...editor, initial: draft.text });
      } else if (!queued) {
        session.recoverDraftToQueue(id, draft);
      }
      return;
    }
    submittingEdit.current = revision;
    try {
      const result = await session.send(
        { id, role: "user", metadata: { ...(invocation ? { invocation } : {}),
          ...(workspaceReferences?.length ? { workspaceReferences } : {}), createdAt: new Date().toISOString() }, parts: [{ type: "text", text }] },
        { body: { chatId, ...(options.sentChatModel ? { model: options.sentChatModel } : {}), mode: "chat" } },
        { draft, queued, recoverRefused: "queue", onStarted: close, shouldStart: () => editRevision.current === revision && canChange(message) },
      );
      if (result === "conflict") {
        if (editRevision.current === revision && activeSession.current === session) preserveConflict();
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

  async function regenerateMessage(messageId: string, expectedEdit?: { historyRevision: number; tailId: string }) {
    const target = session.chat.messages.find(item => item.id === messageId);
    if (isPending || isDocumentScopeSaving || !activeChatId || reply.live || !target || !canChange(target)) return;
    if (!canRegenerateInChat(target, options.modelMode, session.getSnapshot())) return;
    setPageError(null);
    try {
      // The chat client keeps the transport it was made with, so the current
      // preferences travel with the request itself.
      await session.regenerate({ messageId, body: { chatId: activeChatId, ...(options.sentChatModel ? { model: options.sentChatModel } : {}), mode: "chat", expectedEdit } });
      await options.loadChats();
    } catch (regenerateError) {
      if (activeSession.current === session) setPageError(regenerateError instanceof Error ? regenerateError.message : t("chatState.regenerateFailed"));
    }
  }

  function requestDeleteConversation(chat: ChatSummary) { setPendingDelete({ kind: "chat", chat }); }
  function requestDeleteMessage(message: UIMessage) {
    if (canChange(message)) setPendingDelete({ kind: "message", message, owner: session });
  }
  function closeDeleteDialog() { if (!isDeleting) setPendingDelete(null); }

  async function performDeleteMessage(message: UIMessage) {
    if (!activeChatId || !canChange(message)) return;
    await animateRemoval(message.id, async () => {
      if (!canChange(message)) return;
      await chatApi.deleteMessage(activeChatId, message.id);
      if (session.isDisposed) return;
      session.removeDeletedMessage(message.id);
      await options.loadChats();
    });
  }

  async function confirmDelete() {
    if (!pendingDelete || isDeleting) return;
    setPageError(null);
    setIsDeleting(true);
    try {
      if (pendingDelete.kind === "chat") await options.performDeleteChat(pendingDelete.chat.id);
      else if (pendingDelete.owner === session) await performDeleteMessage(pendingDelete.message);
    } catch (deleteError) {
      if (activeSession.current === session) setPageError(deleteError instanceof Error ? deleteError.message : t("chatState.deleteFailed"));
    } finally {
      setIsDeleting(false);
      setPendingDelete(null);
    }
  }

  useEffect(() => {
    if (!pendingDelete) return;
    function onKeyDown(event: globalThis.KeyboardEvent) {
      if (event.key !== "Escape" || isDeleting) return;
      setPendingDelete(null);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pendingDelete, isDeleting]);

  return {
    editingMessageId, editingMessageText: editor?.initial ?? "", editingQueuedId, setEditingMessageText, startEditingMessage, cancelEditingMessage, saveEditedMessage, regenerateMessage,
    pendingDelete, isDeleting, requestDeleteConversation, requestDeleteMessage, closeDeleteDialog, confirmDelete,
  };
}
