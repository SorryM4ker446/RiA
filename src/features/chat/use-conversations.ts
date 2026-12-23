import type { ApprovalRule } from "@/lib/approvals/rules";
import { taskApi } from "@/features/tasks/task-client";
import { t } from "@/lib/locale";
import { placeholderTitle } from "@/lib/ai/ui-message";
import { ChatSummary } from "@/features/chat/page-utils";
import type { Dispatch, SetStateAction } from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { chatApi } from "@/features/chat/api-client";
import { loadAccountChatDefaults } from "@/features/chat/preferences";
import type { ChatScopedPreferences } from "@/features/chat/types";
import { LAST_ACTIVE_CHAT_STORAGE_KEY } from "@/features/chat/types";
import { takeRequestedConversation } from "@/features/chat/open-conversation";
import type { AssistantTemplate } from "@/lib/assistants/schema";
import { useConversationStore } from "@/features/chat/conversation-store";
import { waitingChatCommand } from "@/features/commands/chat-commands";

type Options = {
  activeChatId: string | null;
  setActiveChatId: Dispatch<SetStateAction<string | null>>;
  preferences: ChatScopedPreferences;
  applyChatPreferences: (preferences: ChatScopedPreferences) => void;
  resetConversation: () => void;
  /** Stops this page reading the answer on screen; the service carries on with it. */
  setPageError: Dispatch<SetStateAction<string | null>>;
};
export function useConversations({ activeChatId, setActiveChatId, preferences, applyChatPreferences, resetConversation, setPageError }: Options) {
  const { modelMode, selectedChatModel, selectedImageModel, selectedVideoModel } = preferences;
  // The list itself is the app's, shared with the sidebar; this page decides which conversation is open.
  const store = useConversationStore();
  const { chats, setChats, isLoading: isLoadingChats, nextCursor: nextChatsCursor, isLoadingMore: isLoadingMoreChats } = store;
  const [creation, setCreation] = useState<{ workspaceGrantId?: string } | null>(null);
  const isCreatingChat = creation !== null;
  // Only an unbound composer can join a pending creation. A named conversation
  // already owns its model, history, workspace references and queued messages.
  const creatingChatRef = useRef<{ origin: string | null; result: Promise<string>; selected: boolean } | null>(null);
  const [isEphemeralSaving, setIsEphemeralSaving] = useState(false);
  const [isDocumentScopeSaving, setIsDocumentScopeSaving] = useState(false);
  const [isWorkspaceSaving, setIsWorkspaceSaving] = useState(false);
  const workspaceSavingRef = useRef(false);
  const [isApprovalSaving, setIsApprovalSaving] = useState(false);
  const approvalSavingRef = useRef(false);
  const scopeSavingRef = useRef(false);
  const [assistants, setAssistants] = useState<AssistantTemplate[]>([]);
  const [assistantsError, setAssistantsError] = useState("");
  const ephemeralSavingRef = useRef(false);
  // A save makes any read already under way stale: that read started before the
  // change and must not land after it. Each save reads the list again itself.
  const invalidateChatReads = store.invalidate;
  // The conversation reopened from the last visit before the list has answered.
  // It is active so its history loads alongside the list, but it is not shown or
  // sent to until the list confirms it still exists and is not archived.
  const [restoringChatId, setRestoringChatId] = useState<string | null>(null);
  const restoringRef = useRef<string | null>(null);
  // The page was opened to start a new conversation (a question asked on the home page, "new
  // conversation" from the palette). Until that conversation exists no other one is opened in its
  // place: reopening the last one first is what showed its messages for a moment before the new one.
  const startingFreshRef = useRef(false);
  const activeIdRef = useRef(activeChatId);
  useLayoutEffect(() => {
    activeIdRef.current = activeChatId;
    return () => {
      const creating = creatingChatRef.current;
      if (creating && creating.origin === activeChatId) creating.selected = false;
    };
  }, [activeChatId]);
  // The sidebar marks the conversation this page has open.
  const { setActiveId: publishActive, setCreating: publishCreating, onRemoved, readVersion } = store;
  useEffect(() => { publishActive(activeChatId); }, [activeChatId, publishActive]);
  useEffect(() => () => publishActive(null), [publishActive]);
  useEffect(() => { publishCreating(creation !== null, creation?.workspaceGrantId); }, [creation, publishCreating]);
  useEffect(() => () => publishCreating(false), [publishCreating]);
  const settleRestoring = () => { restoringRef.current = null; setRestoringChatId(null); };
  const activeChat = chats.find((chat) => chat.id === activeChatId) ?? null;
  /**
   * Reads the list again, keeping the open conversation in it. Which
   * conversation is open is decided below whenever a read lands, whoever asked
   * for it: this page, the sidebar or a refresh.
   */
  async function loadChats({ silent = false, include }: { silent?: boolean; include?: string } = {}) {
    const preferredId = include ?? activeIdRef.current ?? window.localStorage.getItem(LAST_ACTIVE_CHAT_STORAGE_KEY);
    const outcome = await store.reload({ include: preferredId });
    if (outcome.status !== "failed" || (preferredId && activeIdRef.current && activeIdRef.current !== preferredId)) return;
    if (!silent) setPageError(outcome.message);
    // Allow reading and drafting. Sending still needs the conversation's
    // own model and mode, which can be loaded on retry or window focus.
    settleRestoring();
  }

  // A list read before this page opened (by the sidebar, without the remembered
  // conversation in it) decides nothing here; the read this page asks for does.
  const openedAtVersion = useRef(readVersion);
  useEffect(() => {
    if (readVersion <= openedAtVersion.current) return;
    const list = chats;
    const restored = restoringRef.current;
    if (restored && activeIdRef.current === restored && !list.some((chat) => chat.id === restored)) {
      // Deleted or archived since the last visit: choose below exactly as a
      // visit without a remembered conversation would.
      activeIdRef.current = null;
      setActiveChatId(null);
    }
    if (!activeIdRef.current && !startingFreshRef.current) {
      const lastActiveId = window.localStorage.getItem(LAST_ACTIVE_CHAT_STORAGE_KEY);
      const preferred = lastActiveId ? list.find((chat) => chat.id === lastActiveId)?.id : null;
      const nextActiveId = preferred ?? list[0]?.id ?? null;
      if (!nextActiveId && lastActiveId) window.localStorage.removeItem(LAST_ACTIVE_CHAT_STORAGE_KEY);
      setActiveChatId((current) => current ?? nextActiveId);
    }
    settleRestoring();
    // Only a read that landed decides; the list changing for other reasons does not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readVersion]);

  // A conversation deleted or archived anywhere, the sidebar included: if it is
  // the one open here, the next one opens, or none.
  useEffect(() => onRemoved((id, remaining, removed) => {
    if (activeIdRef.current !== id) return;
    if (creatingChatRef.current) creatingChatRef.current.selected = false;
    const next = remaining.find(chat => (chat.workspaceGrantId ?? null) === (removed?.workspaceGrantId ?? null)) ?? remaining[0];
    const nextActiveId = next?.id ?? null;
    activeIdRef.current = nextActiveId;
    setActiveChatId(nextActiveId);
    if (!nextActiveId) {
      window.localStorage.removeItem(LAST_ACTIVE_CHAT_STORAGE_KEY);
      resetConversation();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, "confirmed"), [onRemoved]);

  async function switchActiveChat(nextChatId: string) {
    // Invalidate selection before a pending POST can resolve, even if React
    // has not committed the switch yet.
    if (creatingChatRef.current) creatingChatRef.current.selected = false;
    startingFreshRef.current = false;
    if (nextChatId === activeIdRef.current) return;
    if (restoringRef.current) settleRestoring();
    activeIdRef.current = nextChatId;
    setActiveChatId(nextChatId);
    // Palette results and notifications may refer to an older page. A loaded
    // sidebar row already carries the preferences needed to open it.
    if (!chats.some(chat => chat.id === nextChatId)) await loadChats({ include: nextChatId });
  }

  async function loadMoreChats() {
    const failure = await store.loadMore();
    if (failure) setPageError(failure);
  }

  async function createConversation(...args: Parameters<typeof chatApi.createConversation>) {
    // The new id is not known to this window until the response arrives.
    // Observe removals during that request, before a session exists to revoke.
    const removed = new Set<string>();
    const off = onRemoved(id => { removed.add(id); }, "confirmed");
    const check = store.checkAfterDisconnect();
    try {
      const { data: chat } = await chatApi.createConversation(...args);
      await check(chat.id);
      if (removed.has(chat.id)) throw new Error(t("chatState.sendContextLost"));
      setChats(previous => [chat, ...previous.filter(item => item.id !== chat.id)]);
      return chat;
    } finally { off(); }
  }

  /** Creates and opens a conversation; resolves to its id, or null when it could not be created. */
  async function createNewChat(workspaceGrantId?: string): Promise<string | null> {
    // A second click while one is being created asks for the same conversation.
    if (isCreatingChat || creatingChatRef.current) return null;
    setCreation({ workspaceGrantId });
    setPageError(null);
    const creation = (async () => {
      const defaults = await loadAccountChatDefaults();
      const chat = await createConversation(undefined, undefined, defaults.preferences, workspaceGrantId);
      if (!creatingChatRef.current?.selected) return chat.id;
      applyChatPreferences(defaults.preferences);

      startingFreshRef.current = false;
      setActiveChatId(chat.id);
      resetConversation();
      return chat.id;
    })();
    creatingChatRef.current = { origin: activeChatId, result: creation, selected: true };
    try {
      const id = await creation;
      // Once created, the visible conversation owns subsequent sends, even
      // if refreshing the sidebar is slow or the reader has switched back.
      creatingChatRef.current = null;
      await loadChats();
      return id;
    } catch (createError) {
      if (creatingChatRef.current?.selected) setPageError(createError instanceof Error ? createError.message : t("chatApi.createConversationFailed"));
      // Nothing new to open after all: the next read of the list chooses a conversation as usual.
      if (startingFreshRef.current) { startingFreshRef.current = false; void loadChats({ silent: true }); }
      return null;
    } finally {
      creatingChatRef.current = null;
      setCreation(null);
    }
  }

  async function performDeleteChat(chatId: string) {
    // Removing it from the list is what opens another, here and wherever else it is open.
    await store.remove(chatId, () => chatApi.deleteConversation(chatId));
  }

  /**
   * The conversation a message goes to, created when there is none. `onCreated`
   * hears a conversation made here before it opens, so what goes with it can be
   * made ready first.
   */
  async function ensureActiveChatId(titleSeed: string, shouldActivate?: () => boolean, onCreated?: (chatId: string) => void, templateId?: string): Promise<string> {
    if (activeChatId) return activeChatId;
    const creating = creatingChatRef.current;
    if (creating?.selected && creating.origin === null) {
      const chatId = await creating.result;
      onCreated?.(chatId);
      return chatId;
    }
    // Shortened the way the service shortens every placeholder title (36 characters, marked as cut). Cut here at
    // 40 with no mark, it differed from the title the service makes from the same words.
    const normalizedSeed = placeholderTitle(titleSeed);
    const result = createConversation(templateId ? undefined : normalizedSeed || "New Chat", templateId, {
      modelMode,
      selectedChatModel,
      selectedImageModel,
      selectedVideoModel,
    }).then(chat => chat.id);
    const request = { origin: null, result, selected: true };
    creatingChatRef.current = request;
    setCreation({});
    try {
      const chatId = await result;
      onCreated?.(chatId);
      if (request.selected && (!shouldActivate || shouldActivate())) {
        setActiveChatId(current => current ?? chatId);
      }
      return chatId;
    } finally {
      if (creatingChatRef.current === request) {
        creatingChatRef.current = null;
        setCreation(null);
      }
    }
  }
  useEffect(() => {
    // An address that names a conversation (a task, a notice) opens that one.
    const requested = takeRequestedConversation();
    if (requested) window.localStorage.setItem(LAST_ACTIVE_CHAT_STORAGE_KEY, requested);
    const remembered = window.localStorage.getItem(LAST_ACTIVE_CHAT_STORAGE_KEY);
    const waiting = requested ? null : waitingChatCommand();
    startingFreshRef.current = waiting?.type === "ask" || waiting?.type === "new-conversation";
    // The sidebar lives across routes. Opening one of its loaded rows can use
    // that list immediately, including its pages and expanded projects.
    const known = remembered ? chats.some(chat => chat.id === remembered) : readVersion > 0;
    if (known && !startingFreshRef.current) {
      const id = remembered ?? chats[0]?.id ?? null;
      activeIdRef.current = id;
      setActiveChatId(current => current ?? id);
      return;
    }
    if (remembered && !activeIdRef.current && !startingFreshRef.current) {
      restoringRef.current = remembered;
      activeIdRef.current = remembered;
      // Read once from storage on mount; reopening it now rather than after the
      // list answers is what lets the two requests run at the same time.
      setRestoringChatId(remembered);
      setActiveChatId((current) => current ?? remembered);
    }
    void loadChats();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    // Initial null means history has not loaded yet; preserve the saved selection.
    if (!activeChatId) return;
    window.localStorage.setItem(LAST_ACTIVE_CHAT_STORAGE_KEY, activeChatId);
  }, [activeChatId]);
  /**
   * Flipping the memory switch applies from the next message, and the list is
   * updated from the response rather than optimistically, so the header never
   * claims a state the server did not store.
   */
  /** Resolves whether the change was saved; the list is reloaded either way. */
  async function toggleEphemeral(next: boolean): Promise<boolean> {
    const chat = chats.find((item) => item.id === activeChatId);
    if (!chat || ephemeralSavingRef.current) return false;
    ephemeralSavingRef.current = true;
    invalidateChatReads();
    setIsEphemeralSaving(true);
    // Shown at once; a refused save puts it back when the list is read again below.
    setChats((current) => current.map((item) => (item.id === chat.id ? { ...item, ephemeral: next } : item)));
    try {
      // A task's conversation follows the task's memory switch, so the choice is saved on the task.
      if (chat.task) await taskApi.update(chat.task.id, { usesMemory: !next });
      else await chatApi.setEphemeral(chat.id, next);
      await loadChats();
      return true;
    } catch {
      await loadChats();
      return false;
    } finally {
      ephemeralSavingRef.current = false;
      setIsEphemeralSaving(false);
    }
  }

  /**
   * What the model may do in the workspace without asking, from the next tool
   * call on. A task's conversation follows the task's rule, so the choice is
   * saved on the task. Choosing one before the first message creates the
   * conversation to hold it.
   */
  async function setApprovalRule(rule: ApprovalRule): Promise<boolean> {
    if (isLoadingChats || approvalSavingRef.current) return false;
    approvalSavingRef.current = true;
    invalidateChatReads();
    setIsApprovalSaving(true);
    setPageError(null);
    let failure: string | null = null;
    let target = activeChatId;
    try {
      const task = activeChatId ? chats.find(item => item.id === activeChatId)?.task : null;
      if (task) await taskApi.update(task.id, { approvalRule: rule });
      else {
        target ??= await ensureActiveChatId(t("chatState.defaultChatTitle"));
        await chatApi.setApprovalRule(target, rule);
      }
      return true;
    } catch (cause) {
      failure = cause instanceof Error ? cause.message : t("approval.saveFailed");
      return false;
    } finally {
      await loadChats({ silent: true });
      approvalSavingRef.current = false;
      setIsApprovalSaving(false);
      if (failure !== null && activeIdRef.current === target) setPageError(failure);
    }
  }

  /**
   * The one granted folder this conversation works in, from the next message on.
   * Choosing one before the first message creates the conversation to hold it.
   * The list is reloaded either way, so the picker shows what the server stored.
   */
  async function setWorkspace(grantId: string | null): Promise<boolean> {
    if (isLoadingChats || workspaceSavingRef.current) return false;
    workspaceSavingRef.current = true;
    invalidateChatReads();
    setIsWorkspaceSaving(true);
    setPageError(null);
    let failure: string | null = null;
    let target = activeChatId;
    try {
      // A task's conversation works in the task's folder, so the choice is saved on the task.
      const task = activeChatId ? chats.find(item => item.id === activeChatId)?.task : null;
      if (task) {
        await taskApi.update(task.id, { workspaceGrantId: grantId });
        return true;
      }
      target ??= await ensureActiveChatId(t("chatState.defaultChatTitle"));
      const payload = await chatApi.setWorkspace(target, grantId);
      invalidateChatReads();
      setChats(previous => previous.map(item => item.id === target ? payload.data : item));
      return true;
    } catch (workspaceError) {
      failure = workspaceError instanceof Error ? workspaceError.message : t("ui.chat.workspace.failed");
      return false;
    } finally {
      await loadChats({ silent: true });
      workspaceSavingRef.current = false;
      setIsWorkspaceSaving(false);
      // As with the scope: a failure is said once another choice will be taken.
      if (failure !== null && activeIdRef.current === target) setPageError(failure);
    }
  }

  const loadAssistants = useCallback(async (signal?: AbortSignal) => {
    try { const payload = await chatApi.listAssistants(signal); if (!signal?.aborted) { setAssistants(payload.data); setAssistantsError(""); } }
    catch (error) { if (!signal?.aborted) setAssistantsError(error instanceof Error ? error.message : t("ui.chat.api-client.couldNotLoadAssistantTemplates")); }
  }, []);
  const canApplyAssistant = !isLoadingChats && !isCreatingChat && !isDocumentScopeSaving && restoringChatId === null &&
    (activeChatId === null || Boolean(activeChat && !activeChat.task));
  async function applyAssistant(templateId: string | null) {
    if (!canApplyAssistant || scopeSavingRef.current || (!activeChat && templateId === null)) return;
    scopeSavingRef.current = true; invalidateChatReads(); setIsDocumentScopeSaving(true); setPageError(null);
    try {
      if (activeChat) {
        const payload = await chatApi.setAssistant(activeChat.id, templateId);
        setChats(previous => previous.map(item => item.id === activeChat.id ? payload.data : item));
      } else if (templateId !== null) {
        // Choosing a template on the draft starts a conversation named after it.
        await ensureActiveChatId("", undefined, undefined, templateId);
      }
    } catch (error) {
      if (activeIdRef.current === activeChatId) setPageError(error instanceof Error ? error.message : t("ui.chat.api-client.couldNotApplyAssistantTemplate"));
    }
    finally { scopeSavingRef.current = false; setIsDocumentScopeSaving(false); }
  }

  return {
    assistants, assistantsError, loadAssistants, applyAssistant, canApplyAssistant,
    toggleEphemeral, isEphemeralSaving, isDocumentScopeSaving,
    setWorkspace, isWorkspaceSaving, setApprovalRule, isApprovalSaving, restoringChatId, isRestoringChat: (chatId: string) => restoringRef.current === chatId,
    chats, activeChat, isLoadingChats, isCreatingChat,
    loadChats, createNewChat, performDeleteChat, ensureActiveChatId, switchActiveChat,
    nextChatsCursor, isLoadingMoreChats, loadMoreChats,
  };
}
