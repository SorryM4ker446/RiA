import { sameMessagePosition, streamTextLength, unconfirmedResultFor, type TurnNotice } from "@/features/chat/page-utils";
import { t, tf } from "@/lib/locale";
import { useChatCommands, waitingChatCommand } from "@/features/commands/chat-commands";
import { workspaceFetch } from "@/lib/workspace-client";
import type { ModelMode, UploadableFilePart } from "@/features/chat/page-utils";
import { isDocumentAttachment, MEDIA_LIMITS } from "@/lib/media/limits";
import { getApiErrorFix, projectInstructionPath, refusedSubmission, getApiErrorMessage as readApiErrorMessage } from "@/lib/api-error-message";
import { replyUpdates } from "./steering-display";
import { usePanelVisibility } from "./use-panel-visibility";
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { chatApi, createChatTransport, isNotFoundError } from "@/features/chat/api-client";
import { resolveComposerModel } from "@/features/chat/preferences";
import type { InputNotice } from "@/features/chat/composer-notice";
import { useChatPreferences } from "@/features/chat/use-chat-preferences";
import { useConversations } from "@/features/chat/use-conversations";
import { useMediaGeneration } from "@/features/chat/use-media-generation";
import { DOCUMENT_TOOLS, invocationOf, useTools } from "@/features/chat/use-tools";
import { useToast } from "@/components/ui/toast";
import { COMPACT_CONTEXT_TOOL } from "@/lib/chat/compact-context";
import { workspaceReferenceLimit, workspaceReferenceText, type WorkspaceReference } from "@/lib/project-files/reference-schema";
import { OPEN_CONVERSATION_EVENT } from "@/features/chat/open-conversation";
import { useRefreshOnReturn } from "@/lib/use-refresh-on-return";
import { useConversationStore, type MemoryNotice } from "@/features/chat/conversation-store";
import {
  ConversationSession, DRAFT_CHAT, forgetSession, HistoryUnavailableError, isAnswering as chatIsAnswering, keptSession, sessionFor,
} from "@/features/chat/conversation-session";
import { useActiveSession, useSessionQueue } from "@/features/chat/use-active-session";
import { useComposer, type ComposerSubmission } from "@/features/chat/use-composer";
import { replyPresentation } from "./reply-presentation";
import { pendingQuestion, typedAnswer } from "@/features/chat/question-card";
import { useMessageActions } from "@/features/chat/use-message-actions";

export type { QueuedMessage } from "@/features/chat/conversation-session";

function watchVisibility(update: () => void) {
  document.addEventListener("visibilitychange", update);
  return () => document.removeEventListener("visibilitychange", update);
}

function usePageVisible() {
  return useSyncExternalStore(watchVisibility, () => document.visibilityState === "visible", () => true);
}

/**
 * The chat page. Each conversation is a session (conversation-session) holding
 * its messages, its message box, its queue and its notices; this page shows the
 * session of the conversation that is open, and holds only what belongs to the
 * page: which conversation is open, the model and mode, errors and dialogs.
 */
export function useChatState(toggleRecords: (chatId: string | null) => void) {
  const [activeChatId, setActiveChatId] = useState<string | null>(null);
  const [sentMessage, setSentMessage] = useState<{ chatId: string; id: string } | null>(null);
  const activeChatIdRef = useRef(activeChatId);
  activeChatIdRef.current = activeChatId;
  const [pageError, setPageError] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const {
    modelMode, setModelMode, selectedChatModel: preferredChatModel, selectedImageModel,
    queueNeedsReview, queueSelectionPending, onModelSelect: selectPreferredModel,
    isLoadingPreferences, preferencesError: preferencesNotice, modelLibrary, clearPreferencesError, defaultChatModel, modelLoadError, reloadModels,
  } = useChatPreferences(activeChatId);
  // A send with no model chosen is not an error: nothing was requested. It
  // turns the model hint on, and choosing a model or another mode turns it off.
  const [sentWithoutModel, setSentWithoutModel] = useState(false);
  // Why the last send did not leave the composer, when nothing was requested:
  // kept as a message key so it follows a language switch.
  const [inputNotice, setInputNotice] = useState<InputNotice | null>(null);
  const [isModelMenuOpen, setIsModelMenuOpen] = useState(false);
  function onModelSelect(value: string, mode: ModelMode = modelMode) {
    if (!value || (mode === "chat" && activeChat?.assistantConfig?.model)) return;
    setSentWithoutModel(false);
    setInputNotice(null);
    selectPreferredModel(value, mode);
  }
  /** Nothing of the page is left over from the conversation that was open. */
  function resetConversation() { setInputNotice(null); setSentWithoutModel(false); }
  const {
    chats, activeChat, isLoadingChats, isCreatingChat,
    loadChats, createNewChat, performDeleteChat, ensureActiveChatId, switchActiveChat,
    nextChatsCursor, isLoadingMoreChats, loadMoreChats, toggleEphemeral, isEphemeralSaving,
    isDocumentScopeSaving, assistants, assistantsError, loadAssistants, applyAssistant, canApplyAssistant,
    setWorkspace, isWorkspaceSaving, setApprovalRule, isApprovalSaving, restoringChatId, isRestoringChat,
  } = useConversations({ activeChatId, setActiveChatId, preferences: { modelMode, selectedChatModel: preferredChatModel, selectedImageModel }, resetConversation, setPageError });
  // The open conversation once it is known to exist: what history-bound panels may show.
  const confirmedChatId = restoringChatId === null ? activeChatId : null;
  // A task's conversation uses the task's model, or the default chat model while
  // it names none; the server decides it for every turn there, so none is sent.
  const taskOfChat = activeChat?.task ?? null;
  const selectedChatModel = taskOfChat ? taskOfChat.model ?? defaultChatModel : activeChat?.assistantConfig?.model ?? preferredChatModel;
  const sentChatModel = taskOfChat ? null : selectedChatModel;
  const toast = useToast();
  const selectingModel = useChatCommands(command => {
    if (command.type === "new-conversation") void createNewChat(command.workspaceGrantId);
    else if (command.type === "ask") void askInNewChat(command.text);
    else if (command.type === "open-conversation") void switchActiveChat(command.id);
    else if (command.type === "focus-composer") {
      const input = textareaRef.current;
      if (input && !input.closest('[inert], [aria-hidden="true"]')) input.focus();
    } else if (command.type === "select-model") onModelSelect(command.model, "chat");
    else if (command.type === "toggle-records") toggleRecords(activeChatId);
  }, {
    ready: !isLoadingChats,
    chatId: activeChatId,
    modelReady: !isLoadingPreferences && activeChatId === confirmedChatId && (!!activeChatId || !chats.length),
  });

  // --- the open conversation's session ---------------------------------------------------------

  const transportFor = (chatId: string) => createChatTransport(chatId === DRAFT_CHAT ? null : chatId);
  const makeSession = (chatId: string, fresh = false) => new ConversationSession(chatId, transportFor(chatId), fresh ? { history: "ready" } : {});
  const { session, state, draftRecovery, messages, addToolApprovalResponse: respondToApproval, status, error, clearError } = useActiveSession(confirmedChatId, transportFor);
  // Confirm both the conversation and the last submission before starting another turn.
  const { unconfirmed, fullHeldQueue } = state;
  const replanning = state.startingSend === "replan";
  const isConversationReady = !replanning && !unconfirmed && !fullHeldQueue && !selectingModel && !isLoadingPreferences && restoringChatId === null && !isWorkspaceSaving && !isApprovalSaving && (activeChatId !== null || !isLoadingChats);
  // The session's transport was created when this conversation opened. A decision
  // continues with the model selected when the user gives it.
  const [decision, setDecision] = useState<{ session: ConversationSession; id?: string } | null>(null);
  const addToolApprovalResponse: typeof respondToApproval = async ({ options, ...response }) => {
    const request = { session, id: session.chat.lastMessage?.id };
    setDecision(request);
    try {
      await respondToApproval({
        ...response, options: { ...options, body: { ...options?.body, model: sentChatModel ?? undefined, mode: "chat" } },
      });
    } finally { setDecision(current => current === request ? null : current); }
  };
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const isHistoryReady = state.history === "ready";
  const isLoadingHistory = state.history === "loading";
  // A model call inside compaction can itself be queued or retrying.
  const turnNotice: TurnNotice | null = state.notice ?? (state.organizing && (state.attaching || status === "submitted" || status === "streaming")
    ? { state: "organizing" } : null);

  const openingHistory = useRef<{ target: ConversationSession; read: ReturnType<ConversationSession["loadHistory"]> } | null>(null);
  /** Reads a session's history, saying why it could not be read when it is the one on screen. */
  async function readHistoryOf(target: ConversationSession, options: { quiet?: boolean } = {}) {
    const read = target.loadHistory(options);
    openingHistory.current = { target, read };
    const { error: readError } = await read;
    if (openingHistory.current?.read === read) openingHistory.current = null;
    if (!readError || (sessionRef.current !== target && !isRestoringChat(target.id))) return;
    // A remembered conversation deleted since the last visit is not an error
    // to report: the list is about to replace it with another one.
    if (isNotFoundError(readError) && isRestoringChat(target.id)) return;
    const reason = readError instanceof Error ? readError.message : t("chatApi.listMessagesFailed");
    setPageError(`${reason} ${t("chatState.historyRecovery")}`);
  }

  // Opening a conversation reads its history; one this window kept is shown as it
  // was at once and checked against what is saved.
  useEffect(() => {
    if (!activeChatId) { resetConversation(); return; }
    setPageError(null);
    resetConversation();
    // Load the remembered history alongside the list. Keep the composer in
    // new-chat storage until the list confirms the destination still exists.
    const target = session.id === activeChatId ? session : sessionFor(activeChatId, () => makeSession(activeChatId)).session;
    target.hydrate();
    const { history, queue, startingSend } = target.getSnapshot();
    if (history === "idle" || history === "error") void readHistoryOf(target);
    // A new conversation can have a local preview before its first history
    // read. Reopening it checks for the saved result without resubmitting.
    else if (history === "ready" && (target.historyRead || queue.some(item => item.held === "unconfirmed")
      || target.chat.messages.some(message => unconfirmedResultFor(message))
      || (target.chat.lastMessage && !target.readingTurn && !startingSend))) {
      void readHistoryOf(target, { quiet: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeChatId]);

  // The provider and its listeners outlive this page, as does the
  // session cache. Register one stable listener for the provider's lifetime.
  const { onRemoved: onConversationRemoved, checkAfterDisconnect } = useConversationStore();
  useEffect(() => { onConversationRemoved(forgetSession, "confirmed"); }, [onConversationRemoved]);

  // --- folding earlier turns -----------------------------------------------------------------

  // A fold can happen during a turn or just after one, so a finished turn looks again.
  useEffect(() => { if (status === "ready") void session.loadCompaction(); }, [status, session]);

  // --- media and tools -------------------------------------------------------------------------

  // First sends reserve the draft until its real conversation exists. A later
  // selection cannot redirect persistence, messages or busy state to a new view.
  async function beginDirect(kind: "conversion" | "image", title: string) {
    return session.beginDirect(kind, async () => {
      const id = await ensureActiveChatId(title, () => sessionRef.current === session,
        created => { sessionFor(created, () => makeSession(created, true)); });
      return id === session.id ? session : keptSession(id);
    });
  }

  const isUploadingAttachments = !!state.uploading;
  const attachingImageKey = state.attachingImageKey ?? null;
  const isGeneratingImage = state.directOperation === "image";
  const isCompacting = state.directOperation === "compaction";
  const converting = state.directOperation === "conversion";
  const isConverting = converting || isCompacting;
  const {
    attachments, fileInputRef, attachmentNames, imageOptions, setImageOptions, maskBlocked, maskIndex, reuseImageActionLabel, clearAttachments, removeAttachmentAt,
    appendAttachments, onReuseImageForEditing, onAttachmentInputChange, generateImage,
  } = useMediaGeneration({ session, beginDirect, checkAfterDisconnect, isConversationReady, loadChats, setPageError, modelMode, selectedImageModel, textareaRef, onUserMessage: setSentMessage });
  const {
    tools, skills, toolCatalogError, loadToolCatalog, choice, chooseTool, toggleSkill, removeLastChoice, removeTool,
    setToolDocument, setToolFormat, setToolTargetLocale, clearChoice, convertDocuments, compactContext,
  } = useTools({ session, beginDirect, loadChats, modelMode });

  // --- what the page is busy with --------------------------------------------------------------

  // A send between leaving the message box and reaching its conversation's client
  // (creating the conversation, waiting for its history to be read).
  const startingSend = !!state.startingSend;
  const canStop = !!state.attaching || chatIsAnswering(session.chat) || status === "submitted" || status === "streaming";
  const answeringNow = startingSend || !!state.submitting || canStop;
  // Uploads, reading history and compacting can block sending independently
  // of a turn. Only an active chat stream can accept a stop request.
  const isWorking = answeringNow || state.regenerating || !!state.recoveringApprovalId || isGeneratingImage || converting;
  // Only the visible conversation owns the short-lived result. Running work
  // stays in the session, so switching back during a request still shows it.
  const [compactResult, setCompactResult] = useState<{ owner: ConversationSession; status: "compacted" | "nothing" } | null>(null);
  if (compactResult && (compactResult.owner !== session || isWorking || isCompacting)) setCompactResult(null);
  useEffect(() => {
    if (!compactResult) return;
    const timer = window.setTimeout(() => setCompactResult(current => current === compactResult ? null : current), 2200);
    return () => window.clearTimeout(timer);
  }, [compactResult]);
  const compactionFeedback = isCompacting ? "organizing" as const : compactResult?.status;
  const isPending = isLoadingPreferences || isWorking || !!state.savingEditId || isUploadingAttachments || state.loadingOlder || isConverting;
  const continuationId = state.recoveringApprovalId ?? (decision?.session === session ? decision.id ?? null : null);
  // A kept session or hidden window can advance without a network replay.
  // Suppress everything received while away, including SDK updates that
  // have not yet reached the throttled transcript when the window returns.
  const pageVisible = usePageVisible();
  const onOpen = useMemo(() => {
    if (!pageVisible) return null;
    const last = session.chat.lastMessage;
    return last?.role === "assistant" && session.chat.status === "streaming"
      ? { reader: session.turnBinding().readSequence, id: last.id, length: streamTextLength(last) } : null;
  }, [session, pageVisible]);
  const last = messages.at(-1);
  const replayedTextLength = !pageVisible && status === "streaming" && last?.role === "assistant"
    ? streamTextLength(last)
    : Math.max(state.replayedTextLength ?? 0,
      onOpen && onOpen.reader === session.turnBinding().readSequence && onOpen.id === last?.id ? onOpen.length : 0);
  const reply = useMemo(() => ({
    ...replyPresentation(last, status, converting, continuationId), replayedTextLength,
  }), [last, status, converting, continuationId, replayedTextLength]);
  // The sidebar's dot for this conversation: something is being answered or made in it.
  const isAnsweringHere = answeringNow || isGeneratingImage || converting;
  const { setWorkingId: publishWorking } = useConversationStore();
  useEffect(() => { publishWorking(isAnsweringHere ? activeChatId : null); }, [isAnsweringHere, activeChatId, publishWorking]);
  useEffect(() => () => publishWorking(null), [publishWorking]);
  // Until the list says which conversation to restore, and that conversation's
  // history has been asked for, the transcript has nothing true to show. Showing
  // the empty-conversation welcome then is what made chat open on the welcome,
  // swap to the placeholder and then to the messages each time it was returned to.
  // A conversation this window kept is open as soon as it is chosen: it shows what it showed.
  // A question asked on another page is on its way into a conversation that is still being made.
  // Until it is there the transcript is still opening, as above: neither the conversation last open
  // nor the empty welcome of the new one is shown in between. The transcript shows the question
  // itself meanwhile, where its message will be.
  const [arrivingQuestion, setArrivingQuestion] = useState<string | null>(() => { const waiting = waitingChatCommand(); return waiting?.type === "ask" ? waiting.text : null; });
  // It belongs to the conversation made for it. Once that one is known, another conversation opened
  // meanwhile shows nothing of the question, and coming back to its own shows it again until it is sent.
  const [askChatId, setAskChatId] = useState<string | null>(null);
  const askArriving = arrivingQuestion !== null && (askChatId === null || activeChatId === askChatId);
  // Only until its message is there: from then on the transcript has that message to show.
  const isOpeningConversation = (askArriving && messages.length === 0) || restoringChatId !== null || (activeChatId ? state.history === "idle" : isLoadingChats);
  const displayedModel = modelMode === "chat" ? selectedChatModel : selectedImageModel;
  // Keep the saved reference visible. A retired connection cannot receive
  // the draft, including a message waiting in this conversation's queue.
  const { available, hint } = resolveComposerModel(displayedModel, modelMode, modelLibrary, {
    attempted: sentWithoutModel, fixedByTemplate: !!activeChat?.assistantConfig?.model,
  });
  const selectedModelInfo = modelLoadError ? undefined : available;
  // After a failed library read, the server can check a saved chat reference
  // on explicit submission. Never revive a known removal or guess a task default.
  const canCheckOnSend = modelLoadError && activeChatId && modelMode === "chat"
    && (!taskOfChat || taskOfChat.model) && (!modelLibrary || available);
  const selectedModel = selectedModelInfo || canCheckOnSend ? displayedModel : null;
  const modelHint = isLoadingPreferences || modelLoadError ? null : hint ?? null;
  const { visibility: panelVisibility, toggle: togglePanel } = usePanelVisibility();
  const draftError = state.draftStorageError === "conflict" ? t("chatState.editConflict")
    : state.draftStorageError ? t("chatState.storageUnavailable") : null;
  // The decision was not accepted. Recover by reading its saved state,
  // never by automatically resubmitting the user's answer.
  const retryApprovalHistory = state.history === "error" && state.recoveringApprovalId && confirmedChatId ? () => {
    const current = session.getSnapshot();
    if (sessionRef.current !== session || current.history !== "error" || !current.recoveringApprovalId) return;
    clearError();
    return session.loadHistory();
  } : null;
  const retryConversation = retryApprovalHistory ?? (activeChatId && !activeChat && pageError ? () => {
    setPageError(null);
    return loadChats({ include: activeChatId });
  } : null);
  // A manual send can bring back a more specific refusal from the server.
  const preferencesError = error && modelLoadError ? null : preferencesNotice;
  const effectiveError = retryApprovalHistory ? t("chatState.approvalRecovery") : unconfirmed ? t("chatState.unconfirmed") : pageError ?? draftError ?? preferencesError
    ?? (error ? readApiErrorMessage(error.message, t("chatState.requestFailed"))
      : state.readFailure ? `${t("lib.chat.generateFailed")} (${state.readFailure})`
      : state.damagedQueue ? t("chatState.damagedQueue") : null);

  /**
   * One failure, one message.
   *
   * An app-level fault — an expired local token, an unreachable database — makes
   * the tool catalog and the task list fail with the exact same message. Each
   * panel rendering its own copy made a single problem look like three, so a
   * panel stands down whenever it would only echo the banner above it. An
   * unrelated panel failure still surfaces on its own, because the comparison
   * is exact.
   */
  const withoutGlobalEcho = (message: string | null) => message && message === effectiveError ? null : message;
  // Where the failure can be fixed, when the service named it: a key to add or
  // replace, or a model to choose. Read from the error's details, never its wording.
  const errorFix = !pageError && !preferencesError && error ? getApiErrorFix(error.message) : null;
  const rulesPath = !pageError && !preferencesError && error ? projectInstructionPath(error.message, activeChat?.workspaceGrantId) : null;
  const openProjectRules = rulesPath && activeChatId && !isWorkspaceSaving && typeof window !== "undefined" && window.riaDesktop?.openFile
    ? async () => {
      try {
        const response = await fetch("/api/terminal/files/resolve", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ grantId: activeChat?.workspaceGrantId, instructionChatId: activeChatId, path: rulesPath }) });
        if (!response.ok) throw new Error();
        const { data } = await response.json();
        if (activeChatIdRef.current !== activeChatId) return;
        if (!(await window.riaDesktop?.openFile?.(data.absolutePath))?.opened) throw new Error();
      } catch { toast(t("ui.chat.edited-files.couldNotOpenFile")); }
    } : undefined;
  const refusal = error && refusedSubmission(error.message);
  const retryChatOnly = !pageError && !preferencesError && refusal?.canChatOnly && refusal.id === state.restoredMessageId &&
    modelMode === "chat" && !isPending && !isWorkspaceSaving && !activeChat?.awaitingApproval &&
    !choice.tool && !invocationOf(choice) && !pendingQuestion(messages) && session.hasDraft
    ? () => { if (refusal.id === session.restoredMessageId) void onSubmit({ draft: session.getSnapshot().draft, chatOnly: true }); } : undefined;

  // --- stopping ---------------------------------------------------------------------------------

  /**
   * Stops the answer. The service holds the turn, so it is the service that is
   * asked: it stops the model, saves what was written and ends the stream, which
   * this page reads to its end like any other. A failed stop keeps the
   * reader attached so progress remains visible and the user can try again.
   * Stopping abandons the request, not the question: the message is in the
   * conversation, and what is in the message box stays where it is.
   *
   * Both the request and the page's own stop are bound to the turn shown when
   * stop was pressed, in the conversation it was pressed in: if that turn ended
   * meanwhile and another began (sent again here, or from another window), or
   * the user moved to another conversation, nothing else is stopped.
   */
  const onStop = useCallback(() => {
    if (!canStop || sessionRef.current !== session) return;
    const chatId = activeChatIdRef.current;
    const target = sessionRef.current;
    if (chatId && (chatIsAnswering(target.chat) || target.getSnapshot().attaching || target.getSnapshot().regenerating)) {
      const binding = target.turnBinding();
      void target.requestStop(binding).catch(() => false).then(stopped => {
        if (!stopped && sessionRef.current === target && target.turnBinding().readSequence === binding.readSequence
          && (chatIsAnswering(target.chat) || target.getSnapshot().attaching)) toast(t("runs.error.stop"));
      });
    }
  }, [canStop, session, toast]);

  // --- sending ----------------------------------------------------------------------------------

  /**
   * Sends what the message box holds, or a message that waited in the queue
   * (`queued`), which brings its own text and attachments and no tool choice and
   * leaves the message box as it is.
   */
  async function onSubmit(request: ComposerSubmission) {
    const queued = "queued" in request ? request.queued : undefined;
    const chatOnly = "chatOnly" in request && request.chatOnly;
    // A picture still being added from the conversation belongs to this message: it waits for it.
    if (isPending || isDocumentScopeSaving || !isConversationReady || session.getSnapshot().directOperation || (!queued && session.uploading)) return;
    // A second event may still carry the render from before takeDraft or dequeue.
    const current = session.getSnapshot();
    if (sessionRef.current !== session || session.isDisposed || current.startingSend || current.submitting
      || ("queued" in request ? current.queue[0] !== request.queued : current.draft !== request.draft)) return;
    if (current.sendingQueuedId || (queued ? queued.held : session.isUnconfirmedUpdate(current.draft))) return;
    if (queued ? queued.imageEdit === null || queued.imageEdit?.mask : maskBlocked) return;
    if (queued && (reply.live || current.recoveringApprovalId || replyPresentation(session.chat.lastMessage, session.chat.status).live)) return;
    const draft = current.draft;
    setCompactResult(null);
    setInputNotice(null);
    const source = session;
    const typed = queued ? queued.text : draft.text;
    const files = queued ? queued.attachments : draft.attachments;
    const chosenTool = modelMode === "chat" && !queued ? choice.tool : null;
    const invocation = modelMode === "chat" && !queued ? invocationOf(choice, files.length) : null;
    const isDocumentTool = Boolean(chosenTool && DOCUMENT_TOOLS.has(chosenTool.id));
    // With a question waiting, words typed here are the answer, in the user's own words.
    const question = !queued && !chosenTool && !files.length && typed.trim() ? pendingQuestion(messages) : null;
    if (question) {
      try {
        await addToolApprovalResponse({ id: question.approvalId, approved: true, reason: typedAnswer(question.input, typed.trim()) });
        if (source.getSnapshot().draft === draft) source.setDraft({ ...draft, text: "" }, { typed: false });
      } catch (answerError) { if (sessionRef.current === source) setPageError(answerError instanceof Error ? answerError.message : t("chat.ask.failed")); }
      return;
    }
    if (isDocumentTool && files.some(part => !isDocumentAttachment(part.mediaType))) { setInputNotice({ key: "chat.document.onlyDocuments" }); return; }
    if (isDocumentTool && !files.length && !invocation?.document) { setInputNotice({ key: "ui.chat.use-chat-state.chooseAKnowledgeDocumentFirst" }); return; }
    // Whatever was typed says what to keep; no model answers this one.
    if (chosenTool?.id === COMPACT_CONTEXT_TOOL) {
      const focus = draft.text.trim();
      setPageError(null);
      const restoreChoice = clearChoice();
      source.setDraft(current => ({ ...current, text: "" }), { typed: false });
      const cleared = source.getSnapshot().draft;
      let finish: (() => void) | undefined;
      try {
        finish = source.holdDirectOperation("compaction");
        const { status: outcome, freedTokens } = await compactContext(focus);
        if (source.isDisposed) return;
        if (outcome === "compacted") await source.loadCompaction({ lastMessageId: messages.at(-1)?.id, tokens: freedTokens });
        if (!source.isDisposed && sessionRef.current === source) setCompactResult({ owner: source, status: outcome });
      } catch (submitError) {
        if (source.isDisposed) return;
        if (source.getSnapshot().draft === cleared) {
          source.setDraft(draft, { typed: false });
          if (sessionRef.current === source) restoreChoice();
        }
        if (sessionRef.current !== source) return;
        setPageError(submitError instanceof Error ? submitError.message : t("chat.compact.failed"));
      } finally {
        // Releasing an inactive session can evict it. Recover its draft first.
        finish?.();
      }
      return;
    }
    // Nothing to say to a model: the choice itself is the whole request.
    if (chosenTool?.surface.user?.run === "direct" && !draft.text.trim()) {
      setPageError(null);
      const restoreChoice = clearChoice();
      const result = await convertDocuments({ draft, format: choice.format, invocation: invocation! });
      if (!result || result.target.isDisposed || (sessionRef.current !== result.target && sessionRef.current !== source)) return;
      if (result.retryDraft === result.target.getSnapshot().draft) restoreChoice(result.target);
      if ("error" in result) setPageError(result.error instanceof Error ? result.error.message : t("chatState.toolRunFailed"));
      return;
    }
    const content = typed.trim() || (isDocumentTool && invocation?.document ? tf("chat.document.readRequest", { name: invocation.document.filename }) : "");
    const hasContent = content.length > 0;
    if (!hasContent && !files.length) return;
    if (!selectedModel) {
      if (modelLoadError) reloadModels();
      else setSentWithoutModel(true);
      return;
    }
    setPageError(null);
    if (modelMode !== "chat" && files.some(part => !part.mediaType.startsWith("image/"))) {
      setInputNotice({ key: "ui.chat.use-chat-state.pDFAndWordAttachmentsAreSupported" });
      return;
    }
    // A restored draft or a switch from chat can carry more images than a new image upload.
    if (modelMode === "image" && files.length > MEDIA_LIMITS.referenceCount) {
      setInputNotice({ key: "server.attachment.tooManyImages" });
      return;
    }
    if (modelMode === "chat" && files.some(part => part.mediaType.startsWith("image/")) && !selectedModelInfo?.supportsImageInput) {
      setInputNotice({ key: selectedModelInfo ? "chatState.imageInputUnsupported" : "chatState.imageInputUnverified", values: { modelId: selectedModel.modelId } });
      return;
    }

    // Past every refusal. The attachments are already uploaded references, so a
    // send no longer depends on reading a file that may no longer be in memory.
    const uploadParts: UploadableFilePart[] = files;
    if (modelMode === "image") {
      // Keep the reference images available for retry until generation succeeds.
      await generateImage(content, uploadParts, queued ? undefined : draft);
      return;
    }
    // What is sent leaves the message box (or the queue) now, and comes back if the request fails.
    let transfer;
    try { transfer = queued ? { draft: queued, release: undefined } : source.takeDraftForSubmission(); }
    catch { setPageError(t("chatState.storageUnavailable")); return; }
    const { draft: taken, release } = transfer;
    const workspaceReferences = chatOnly ? undefined : taken.workspaceReferences?.filter(ref => content.includes(workspaceReferenceText(ref.path)));
    const message = { id: queued?.id ?? crypto.randomUUID(), role: "user" as const, metadata: { ...(invocation ? { invocation } : {}),
      ...(workspaceReferences?.length ? { workspaceReferences } : {}), createdAt: new Date().toISOString() }, parts: [...uploadParts, ...(hasContent ? [{ type: "text" as const, text: content }] : [])] };
    const restoreChoice = queued ? undefined : clearChoice(message.id);
    let target: ConversationSession = source;
    /** The message goes back where it can be seen: the conversation it was meant for. */
    let accepted = false;
    const putBack = () => {
      if (accepted) return;
      const into = source.id === DRAFT_CHAT && target !== source ? target : source;
      if (queued && into.getSnapshot().queue.includes(queued)) return;
      if (into.recoverDraft(message.id, taken, release) && sessionRef.current === into) restoreChoice?.();
    };
    try {
      // Once a message belongs to a conversation, a pending "New chat" must
      // never take it, including automatic sends from a recovered queue.
      if (source.id === DRAFT_CHAT) {
        const created = source.holdSendStart();
        try {
          const id = await ensureActiveChatId(content || t("chatState.defaultChatTitle"), () => sessionRef.current === source,
            chatId => { sessionFor(chatId, () => makeSession(chatId, true)); });
          const destination = keptSession(id);
          if (!destination) throw new HistoryUnavailableError();
          target = destination;
        } finally { created(); }
      }
      const chatId = target.id;
      const result = await target.send(message, { body: { chatId, ...(chatOnly ? { chatOnly: true } : {}), ...(sentChatModel ? { model: sentChatModel } : {}), mode: "chat" } }, {
        draft: taken,
        queued,
        sourceDraft: release,
        shouldStart: queued ? () => !target.getSnapshot().recoveringApprovalId
          && !replyPresentation(target.chat.lastMessage, target.chat.status).live : undefined,
        recoverRefused: true,
        onStarted: pendingPersisted => {
          if (pendingPersisted) release?.();
        },
        onSaved: () => {
          accepted = true;
          release?.();
          if (!queued && sessionRef.current === target) setSentMessage({ chatId, id: message.id });
        },
      });
      if (result === "refused") { putBack(); return; }
      if (result === "storage-error" && sessionRef.current === target) setPageError(t("chatState.storageUnavailable"));
      if (accepted) await loadChats();
    } catch (submitError) {
      putBack();
      if (sessionRef.current === target || sessionRef.current === source) {
        setPageError(submitError instanceof HistoryUnavailableError ? t("chatState.sendContextLost") : submitError instanceof Error ? submitError.message : t("chatState.sendFailed"));
      }
    }
  }

  const canResumeExecution = Boolean(confirmedChatId && isConversationReady && isHistoryReady && modelMode === "chat"
    && selectedModel && !isPending && !isDocumentScopeSaving && !isWorkspaceSaving && !activeChat?.answering && !activeChat?.awaitingApproval);

  async function resumeExecution(runId: string) {
    if (!canResumeExecution || !confirmedChatId) return;
    const source = session;
    setPageError(null);
    try {
      const result = await source.send({
        id: crypto.randomUUID(), role: "user", metadata: { resumeRunId: runId, createdAt: new Date().toISOString() },
        parts: [{ type: "text", text: t("chat.run.resumeRequest") }],
      }, { body: { chatId: confirmedChatId, ...(sentChatModel ? { model: sentChatModel } : {}), mode: "chat" } });
      if (result === "saved") await loadChats();
    } catch (error) {
      if (sessionRef.current === source) setPageError(error instanceof Error ? error.message : t("chatState.sendFailed"));
    }
  }

  // --- the message box, the queue, and message actions ------------------------------------------

  const actions = useMessageActions({
    session, activeChatId, messages, reply, isPending, isDocumentScopeSaving, selectedModel, sentChatModel, modelMode,
    generateImage, loadChats, performDeleteChat, setPageError, setSentWithoutModel,
  });
  const queue = useSessionQueue(session, actions.editingQueuedId);
  const pendingMessageIds = useMemo(() => {
    const ids = new Set(queue.filter(item => item.held === "unconfirmed").map(item => item.id));
    if (state.submitting) ids.add(state.submitting);
    if (state.savingEditId) ids.add(state.savingEditId);
    return ids;
  }, [queue, state.submitting, state.savingEditId]);
  // Typing an answer to a question still answers it. An action needs its
  // own explicit decision before a follow-up can run.
  const lastReply = messages.at(-1);
  // A deletion or replacement can expose an earlier reply in the same session.
  const steering = state.steering?.ownerMessageId && state.steering.ownerMessageId !== lastReply?.id ? undefined : state.steering;
  const updates = useMemo(() => replyUpdates(lastReply?.role === "assistant" ? lastReply.metadata : undefined, steering?.records),
    [lastReply, steering]);
  const queueForApproval = modelMode === "chat" && !!reply.waitingFor && !pendingQuestion(messages);
  const composer = useComposer({
    queueForApproval, queueNeedsReview, queueSelectionPending, sendingQueuedId: state.sendingQueuedId,
    session, queue: queue.filter(item => item.held !== "unconfirmed"), activeChatId,
    answeringThere: Boolean(activeChat?.answering) && !reply.waitingFor, awaitingApprovalThere: !!activeChat?.awaitingApproval || reply.live, answeringHere: isAnsweringHere,
    isPending, isConversationReady, isHistoryReady: Boolean(confirmedChatId) && isHistoryReady, isDocumentScopeSaving,
    modelMode, choice, selectedModel, selectedModelInfo, appendAttachments, setPageError, onSubmit, onStop,
  });

  // --- following what happens in the open conversation -----------------------------------------

  /*
   * An answer this page did not ask for (a task's run, another window, this page
   * before it was reloaded) is read as it is written: once the history is shown,
   * the session attaches to the turn the service is holding, from its start.
   */
  const [othersTurn, setOthersTurn] = useState(0);
  useEffect(() => {
    if (confirmedChatId && !startingSend) session.follow(Boolean(activeChat?.answering));
  }, [session, confirmedChatId, startingSend, activeChat?.answering, status, state.history, state.submitting, state.savingEditId, state.directOperation, state.regenerating, state.recoveringApprovalId, othersTurn]);
  const isWorkingRef = useRef(isWorking);
  isWorkingRef.current = isWorking;
  const confirmedRef = useRef(confirmedChatId);
  confirmedRef.current = confirmedChatId;
  /** Adds what was written to the open conversation since it was read: a task's run, another window. */
  const addNewTurns = useCallback(() => {
    const current = sessionRef.current;
    current.retryRead();
    if (!confirmedRef.current || current.id !== confirmedRef.current || isWorkingRef.current) return;
    void current.addNewTurns();
  }, []);
  useRefreshOnReturn(retryApprovalHistory ?? addNewTurns);
  const { onTurn, onMemory, onChanged } = useConversationStore();
  // A reconnect can also span two turns without ever showing an idle
  // sidebar. Its live chat IDs warrant a GET, never a stop binding.
  useEffect(() => {
    if (!confirmedChatId || session.id !== confirmedChatId) return;
    session.retryRead();
    return onChanged((source, answering) => {
      if (source !== "reconnect") return;
      session.retryRead();
      if (answering?.includes(session.id) && !session.readingTurn) {
        session.recheckAttachment();
        session.follow(true);
      }
    });
  }, [session, confirmedChatId, onChanged]);
  // A turn that ended without this page reading it (it attached too late, or not
  // at all) has its answer read from what was saved.
  useEffect(() => onTurn(notice => {
    if (notice.type === "turn-finished") keptSession(notice.chatId)?.turnFinished(notice.turnId, notice);
    const current = sessionRef.current;
    if (notice.chatId !== confirmedRef.current || notice.chatId !== current.id) {
      const owner = keptSession(notice.chatId);
      if (notice.type === "turn-started") owner?.othersTurnStarted(notice.turnId);
      else if (owner?.getSnapshot().directOperation) void owner.addNewTurns();
      return;
    }
    if (notice.type === "turn-started") { current.othersTurnStarted(notice.turnId); setOthersTurn(count => count + 1); return; }
    if (chatIsAnswering(current.chat)) return;
    if (notice.type === "turn-finished") void current.addNewTurns();
  }), [onTurn]);
  // The model's "I'll remember that" only asks for a note; what was actually kept is said
  // under the answer that asked, in a line of small print once that answer has ended.
  const [memoryNoteByMessageId, setMemoryNoteByMessageId] = useState<Record<string, MemoryNotice>>({});
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  useEffect(() => onMemory(notice => {
    if (notice.chatId !== confirmedRef.current) return;
    const answers = messagesRef.current.filter(message => message.role === "assistant");
    const asked = [...answers].reverse().find(message => message.parts.some(part => part.type === "tool-extractMemory")) ?? answers.at(-1);
    if (asked) setMemoryNoteByMessageId(current => ({ ...current, [asked.id]: notice }));
  }), [onMemory]);
  // Open and in view, what arrived in it has been read.
  const checkingRead = useRef<typeof activeChat>(null);
  const markingRead = useRef<typeof activeChat>(null);
  const { update: updateSummary, reload: reloadSummaries } = useConversationStore();
  const historyShown = Boolean(confirmedChatId) && isHistoryReady;
  useEffect(() => {
    if (!historyShown || !confirmedChatId || !activeChat?.unread || !pageVisible || isWorking || state.savingEditId) {
      checkingRead.current = null;
      return;
    }
    // A sidebar refresh can precede a cached page's refresh. A live stream
    // can also finish without reading a saved page. Reconcile once per new
    // position, sharing the open request and leaving a failed read unread.
    if (!state.readThrough || !sameMessagePosition(activeChat, { ...state.readThrough, id: session.id })) {
      if (checkingRead.current && sameMessagePosition(activeChat, checkingRead.current)) return;
      checkingRead.current = activeChat;
      const opening = openingHistory.current;
      const read = opening?.target === session ? opening.read : session.addNewTurns();
      void read.then(() => {
        if (checkingRead.current !== activeChat || confirmedRef.current !== confirmedChatId) return;
        const displayed = session.getSnapshot().readThrough;
        if (displayed && displayed !== state.readThrough && !sameMessagePosition(activeChat, { ...displayed, id: session.id })) {
          void reloadSummaries({ include: confirmedChatId, background: true });
        }
      });
      return;
    }
    checkingRead.current = null;
    const pending = markingRead.current;
    if (pending && sameMessagePosition(pending, activeChat)) return;
    markingRead.current = activeChat;
    void chatApi.markRead(activeChat).then(async ({ data }) => {
      if (data.id !== confirmedChatId) return;
      if (sameMessagePosition(data, activeChat)) {
        updateSummary(activeChat, data, "readThrough");
      } else if (markingRead.current === activeChat && confirmedRef.current === confirmedChatId) {
        await session.addNewTurns();
        if (markingRead.current === activeChat && confirmedRef.current === confirmedChatId) {
          await reloadSummaries({ include: confirmedChatId, background: true });
        }
      }
    }).catch(() => { /* Still unread; tried again on the next change. */ })
      .finally(() => { if (markingRead.current === activeChat) markingRead.current = null; });
  }, [historyShown, confirmedChatId, activeChat, pageVisible, isWorking, state.savingEditId, state.readThrough, updateSummary, reloadSummaries, session]);

  /*
   * Leaving a conversation while it answers leaves the answer to the service,
   * which goes on writing and saving it, and this window goes on reading it in
   * the background, so coming back shows it where it has got to.
   */
  const openRequestedConversation = useEffectEvent((id: string) => {
    void switchActiveChat(id);
  });
  // Another page, a notice or a system notification asked for a conversation.
  useEffect(() => {
    const open = (event: Event) => {
      openRequestedConversation((event as CustomEvent<string>).detail);
    };
    window.addEventListener(OPEN_CONVERSATION_EVENT, open);
    return () => window.removeEventListener(OPEN_CONVERSATION_EVENT, open);
  }, []);
  const previousStatus = useRef({ chatId: activeChatId, status });
  useEffect(() => {
    const previous = previousStatus.current;
    previousStatus.current = { chatId: activeChatId, status };
    if (previous.chatId === activeChatId && previous.status !== status && status === "ready") void loadChats();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeChatId, status]);

  async function loadOlderMessages() {
    if (isPending || isLoadingHistory) return;
    const target = session;
    const { error: readError } = await target.loadOlder();
    if (readError && sessionRef.current === target) setPageError(readError instanceof Error ? readError.message : t("chatState.loadOlderFailed"));
  }

  function onModeSelect(value: ModelMode) {
    setSentWithoutModel(false);
    setInputNotice(null);
    setModelMode(value);
  }
  // A model that cannot call tools cannot carry on from an answer, so this records the
  // rejection without a model call and leaves the conversation free for the next message.
  const declineApprovals = useCallback(async (messageId: string, revising = false) => {
    // A later approval round may reuse the same reply ID. Only decline the
    // requests shown when the user clicked, even if a refresh lands first.
    const original = messages.at(-1);
    if (!activeChatId || session.id !== activeChatId || session.isDisposed || !original || original.id !== messageId || original !== session.chat.lastMessage) return false;
    const approvals = original.parts.flatMap(part => "state" in part && part.state === "approval-requested" && part.approval ? [part.approval.id] : []);
    if (!approvals.length) return false;
    const response = await workspaceFetch(`/api/conversations/${activeChatId}/messages/${encodeURIComponent(messageId)}/decline`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ approvals, revising }),
    });
    if (!response.ok) throw new Error(readApiErrorMessage(await response.json().catch(() => null), t("chatState.requestFailed")));
    const reason = t("chat.messages.approvalRejectedReason");
    if (session.isDisposed || session.chat.lastMessage !== original) return false;
    const metadata = original.metadata as { completion?: import("@/lib/chat/finish-reason").Completion } | undefined;
    session.chat.messages = session.chat.messages.map(message => message !== original ? message : { ...message,
      metadata: { ...metadata, completion: { ...metadata?.completion, delivery: "blocked", reason: "operation-denied" } },
      parts: message.parts.map(part =>
      "state" in part && part.state === "approval-requested" && "approval" in part && part.approval
        ? { ...part, state: "output-denied", approval: { ...part.approval, approved: false, reason } } as unknown as typeof part
        : part) });
    return true;
  }, [activeChatId, messages, session]);

  const replan = async (draft: import("./conversation-session").ComposerDraft, message: (typeof messages)[number]) => {
    if (sessionRef.current !== session || isPending || !isConversationReady || session.uploading || !selectedModel || session.isUnconfirmedUpdate(draft) || session.chat.lastMessage !== message ||
      session.getSnapshot().draft !== draft || session.getSnapshot().startingSend || session.isDisposed) return;
    // Unlike an ordinary send, the draft stays in place until the decline succeeds.
    // Keep it editable on failure or when the user leaves this conversation.
    const release = session.holdSendStart("replan");
    let declined = false;
    try { declined = await declineApprovals(message.id, true); }
    catch (error) {
      if (sessionRef.current === session) setPageError(error instanceof Error ? error.message : t("chatState.requestFailed"));
    } finally { release(); }
    if (declined && sessionRef.current === session && session.chat.lastMessage?.id === message.id)
      await onSubmit({ draft });
  };

  const setInput = useCallback((text: string | ((current: string) => string)) => {
    if (sessionRef.current !== session || session.getSnapshot().startingSend === "replan") return;
    session.setDraft(current => ({ ...current, text: typeof text === "function" ? text(current.text) : text }));
  }, [session]);
  const insertWorkspaceReference = useCallback((reference: WorkspaceReference, start: number, end: number) => {
    if (sessionRef.current !== session || session.getSnapshot().startingSend === "replan") return false;
    const draft = session.getSnapshot().draft;
    const selected = draft.workspaceReferences?.filter(ref => ref.path !== reference.path && draft.text.includes(workspaceReferenceText(ref.path))) ?? [];
    if (selected.length >= workspaceReferenceLimit) {
      setInputNotice({ key: "chat.workspaceReference.limit" });
      return false;
    }
    const token = workspaceReferenceText(reference.path) + " ";
    session.setDraft({ ...draft, text: draft.text.slice(0, start) + token + draft.text.slice(end), workspaceReferences: [...selected, reference] });
    return true;
  }, [session]);

  // A question asked on another page (the home page's quick ask) starts a new conversation. Once that
  // conversation is open and ready, the question joins its queue, which sends it as soon as it is free
  // and says why when something holds it back (no model, for one). Nothing is queued if creating failed.
  // The conversation is usually open and ready before creating it has finished, so recording the
  // question also asks for the check again rather than waiting for the conversation to change.
  const pendingAsk = useRef<{ text: string; chatId: string } | null>(null);
  const [askRecorded, setAskRecorded] = useState(0);
  async function askInNewChat(text: string) {
    const chatId = await createNewChat();
    if (!chatId) { setArrivingQuestion(null); return; }
    setAskChatId(chatId);
    pendingAsk.current = { text, chatId };
    setAskRecorded(count => count + 1);
  }
  useEffect(() => {
    const ask = pendingAsk.current;
    if (!ask || activeChatId !== ask.chatId || session.id !== ask.chatId || !isConversationReady) return;
    const id = crypto.randomUUID();
    const question = { text: ask.text, attachments: [] };
    if (!session.setQueue(current => [...current, { id, ...question, queuedMode: "chat" }])) {
      // The home command has already been consumed. Keep the question editable
      // without replacing a draft or retrying the send on the next render.
      session.recoverDraft(id, question);
      setArrivingQuestion(null);
      setPageError(t("chatState.storageUnavailable"));
    }
    pendingAsk.current = null;
  }, [activeChatId, isConversationReady, session, askRecorded]);
  // The question has arrived once it shows as a message, or once the queue says why it is held back
  // (no model, a mode that sends nothing), which the empty conversation has to be there to say.
  const askShown = messages.length > 0 || composer.queueHeldBy !== null || (composer.queuedMessages.length > 0 && modelMode !== "chat");
  useEffect(() => {
    if (arrivingQuestion !== null && !pendingAsk.current && askRecorded > 0 && askShown) setArrivingQuestion(null);
  }, [arrivingQuestion, askRecorded, askShown]);

  return {
    queueForApproval, sendingQueuedId: state.sendingQueuedId,
    queueInsteadOfSend: composer.queueInsteadOfSend,
    steerQueued: async (target: string, item: (typeof queue)[number]) => {
      if (sessionRef.current !== session) return;
      textareaRef.current?.focus({ preventScroll: true });
      const done = await session.steerQueued(target, item);
      if (!done && sessionRef.current === session && !session.isDisposed) {
        const current = session.getSnapshot().queue.find(entry => entry.id === item.id);
        if (!current?.steeringId) toast(t(current === item ? "chat.queue.unchanged" : "chat.queue.changed"));
      }
    },
    updates, steering, sendingUpdate: state.sendingUpdate, updateError: state.updateError,
    submitting: state.submitting, regenerating: state.regenerating, pendingMessageIds, canStop,
    declineApprovals, replan, replanning,
    toggleEphemeral, isEphemeralSaving, isDocumentScopeSaving, assistants, assistantsError, loadAssistants, applyAssistant, canApplyAssistant,
    setWorkspace, isWorkspaceSaving, setApprovalRule, isApprovalSaving, loadChats,
    nextChatsCursor, isLoadingMoreChats, loadMoreChats, olderMessagesCursor: state.olderCursor, isLoadingOlderMessages: state.loadingOlder, loadOlderMessages,
    isLoadingChats, isCreatingChat, createNewChat, askInNewChat, chats, activeChatId, switchActiveChat,
    requestDeleteConversation: actions.requestDeleteConversation,
    compaction: state.compaction ?? null,
    freedByCompaction: state.freedByCompaction && state.freedByCompaction.lastMessageId === messages.at(-1)?.id ? state.freedByCompaction.tokens : 0,
    queuedMessages: composer.queuedMessages.filter(item => item.id !== actions.editingQueuedId), queueHeldBy: composer.queueHeldBy, confirmQueued: composer.confirmQueued,
    canQueue: composer.canQueue, queueMessage: composer.queueMessage, removeQueued: composer.removeQueued, editQueued: composer.editQueued,
    turnNotice, compactionFeedback, activeChat, isPending, isWorking, isLoadingPreferences, isOpeningConversation, arrivingQuestion: askArriving ? arrivingQuestion : null, isConversationReady, isConverting, modelMode, selectedModel: displayedModel, selectedModelInfo, defaultChatModel, onModeSelect,
    onModelSelect, modelHint, inputNotice, dismissInputNotice: () => setInputNotice(null), isModelMenuOpen, setIsModelMenuOpen, isHistoryReady: historyShown, isLoadingHistory, confirmedChatId, messages, sentMessage, imageByMessageId: state.images, videoByMessageId: state.videos,
    status, editingMessageId: actions.editingMessageId, startEditingMessage: actions.startEditingMessage, regenerateMessage: actions.regenerateMessage, requestDeleteMessage: actions.requestDeleteMessage,
    setEditingMessageText: actions.setEditingMessageText, editingMessageText: actions.editingMessageText, saveEditedMessage: actions.saveEditedMessage, cancelEditingMessage: actions.cancelEditingMessage,
    attachingImageKey, onReuseImageForEditing, reuseImageActionLabel, addToolApprovalResponse, onStop, onSubmit, canResumeExecution, resumeExecution,
    removeAttachmentAt: (index: number) => { setInputNotice(null); removeAttachmentAt(index); }, isUploadingAttachments, isDraggingFiles: composer.isDraggingFiles, onComposerDragOver: composer.onComposerDragOver, onComposerDragLeave: composer.onComposerDragLeave, onComposerDrop: composer.onComposerDrop,
    tools, skills, choice, chooseTool, toggleSkill, removeLastChoice, removeTool, setToolDocument, setToolFormat, setToolTargetLocale, toolCatalogError: withoutGlobalEcho(toolCatalogError), loadToolCatalog,
    setInput, insertWorkspaceReference, handleTextareaKeyDown: composer.handleTextareaKeyDown, onTextareaPaste: composer.onTextareaPaste,
    textareaRef, session, reply, onAttachmentInputChange, fileInputRef, attachments,
    clearAttachments, attachmentNames, selectedImageModel, imageOptions, setImageOptions, maskBlocked, maskIndex,
    selectedChatModel, pendingDelete: actions.pendingDelete, isDeleting: actions.isDeleting, closeDeleteDialog: actions.closeDeleteDialog, confirmDelete: actions.confirmDelete,
    attaching: state.attaching, connection: state.connection, effectiveError, errorFix, openProjectRules, retryChatOnly, retryConversation, draftRecovery, memoryNoteByMessageId, setPageError,
    clearError: () => { clearError(); session.clearReadFailure(); }, clearPreferencesError, modelLibrary,
    retryModels: !retryConversation && !unconfirmed && !pageError && !draftError && modelLoadError && preferencesError ? reloadModels : null,
    panelVisibility, togglePanel,
  };
}
export type ChatState = ReturnType<typeof useChatState>;
