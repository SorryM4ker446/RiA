"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { reloadRestoredWorkspace, takeRestoreNotice } from "./workspace-restore";
import { useToast } from "@/components/ui/toast";
import { chatApi, type ConversationWorkspace } from "@/features/chat/api-client";
import { sidebarWorkspaces } from "@/features/chat/workspace-labels";
import { mergeConversationReceipt, sameModelPreferences, type ChatSummary, type SummaryChange } from "@/features/chat/page-utils";
import type { ChatScopedPreferences } from "@/features/chat/types";
import { taskApi } from "@/features/tasks/task-client";
import { announceModelPreferencesChanged } from "@/features/models/preference-events";
import { lastActiveChatKey } from "@/features/chat/open-conversation";
import { t } from "@/lib/locale";
import { animateRemoval } from "@/lib/ui/removal";
import { useRefreshOnReturn } from "@/lib/use-refresh-on-return";
import type { TurnFinish } from "@/lib/chat/live-turns";
import type { SchedulerSource } from "@/lib/conversations/events";
import type { SubagentEvent } from "@/lib/agents/subagents";

type ChangeListener = (source: SchedulerSource | "reconnect", answering?: readonly string[]) => void;

/*
 * The conversations the app lists, in one place.
 *
 * The sidebar shows them on every page and the chat page works in one of them,
 * so both read and change the same list: a conversation renamed, pinned,
 * archived or deleted in either is what the other shows next. The list is read
 * from the service page by page; the store keeps what it has read.
 *
 * Besides the stored state, it carries what only this window knows: which
 * conversation the chat page has open, and which one is answering right now.
 *
 * It follows the service's account of what happens to the conversations
 * (/api/conversations/events) rather than asking on a timer: when anything
 * changes, anywhere, the list is read again, and when a turn starts or ends the
 * chat page is told, so it can show an answer it did not ask for.
 */

/** Changes arriving together are read once: a turn ending saves its answer and marks it unread at nearly the same moment. */
const COALESCE_MS = 120;
const SIDEBAR_FOLDS = "sidebar:collapsed-sections";

function readSidebarFolds(): Record<string, boolean> {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(SIDEBAR_FOLDS) ?? "{}");
    if (Array.isArray(value)) return Object.fromEntries(value.filter(key => key === "pinned" || key === "tasks").map(key => [key, true]));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([, folded]) => typeof folded === "boolean"));
  } catch { /* Use the standard sections if a saved preference cannot be read. */ }
  return {};
}

export type TurnNotice = Partial<TurnFinish> & {
  type: "turn-started" | "turn-finished"; chatId: string; turnId?: string; source: "chat" | "task"; title?: string | null;
};
export type SubagentNotice = SubagentEvent;
type SubagentListener = (notice: SubagentNotice | "ready") => void;
/** What a background note-taking run did for a conversation (see announceMemoryWrite). */
export type MemoryNotice = { chatId: string; outcome: "updated" | "unchanged" | "full" | "failed"; added: number; updated: number; removed: number; dropped: number };

export type ReloadOutcome = { status: "read"; list: ChatSummary[]; version: number } | { status: "superseded" } | { status: "failed"; message: string };
type ListRead = { version: number; source: "mount" | "return" | "change" };
type RemovedListener = (id: string, remaining: ChatSummary[], removed: ChatSummary | undefined, archived?: boolean) => void;
type RemovalPhase = "confirmed" | "after-animation";
type ProjectPage = { cursor?: string | null; loading?: boolean; error?: string };
export type ModelPreferenceWrite = {
  value: ChatScopedPreferences;
  waitsForTask: boolean;
  settled: Promise<{ confirmed: Partial<ChatScopedPreferences> | null; error?: string }>;
};
type TaskSelection = Pick<NonNullable<ChatSummary["task"]>, "id" | "model"> & { switchMode: boolean };
function sameTaskModel(a: TaskSelection["model"], b: TaskSelection["model"]) {
  return a?.providerId === b?.providerId && a?.modelId === b?.modelId;
}

type Store = {
  chats: ChatSummary[];
  workspaces: ConversationWorkspace[];
  sidebarFolds: Record<string, boolean> | null;
  setSidebarFold: (group: string, folded: boolean) => void;
  setChats: Dispatch<SetStateAction<ChatSummary[]>>;
  /** Until the list has been read once. Reading it again keeps showing what it has. */
  isLoading: boolean;
  nextCursor: string | null;
  isLoadingMore: boolean;
  /**
   * Reads the first page again. `include` is a conversation to keep in the list
   * even when it is not on that page (the one the chat page has open), unless it
   * is gone or archived. A `background` read (a refresh nobody asked for) steps
   * aside while another read is under way instead of making it stale.
   */
  reload: (options?: { include?: string | null; background?: boolean }) => Promise<ReloadOutcome>;
  /** A page which already reads on mount and focus only needs to follow changes. */
  lastRead: ListRead;
  loadMore: () => Promise<string | null>;
  projectPages: Record<string, ProjectPage | undefined>;
  loadProjectPage: (workspaceId: string, cursor?: string) => Promise<string | null>;
  /** Makes reads already under way stale: they started before a change and must not land after it. */
  invalidate: () => void;
  update: (before: Pick<ChatSummary, "id"> & Partial<ChatSummary>, saved: ChatSummary, change: SummaryChange) => void;
  pendingModelPreferences: (id: string) => ModelPreferenceWrite | undefined;
  saveModelPreferences: (chat: ChatSummary, value: ChatScopedPreferences, task?: TaskSelection) => ModelPreferenceWrite;
  /** Takes a conversation out of the list (deleted or archived) and tells whoever has it open. */
  remove: <T>(ids: string | string[], commit: () => Promise<T>) => Promise<T>;
  /** `remaining` is the list without it, for a page that has to open another. */
  onRemoved: (listener: RemovedListener, phase?: RemovalPhase) => () => void;
  checkAfterDisconnect: () => (id: string) => Promise<void>;
  /** Changes to lists outside the sidebar, including a catch-up on reconnect. */
  onChanged: (listener: ChangeListener) => () => void;
  /** The conversation the chat page has open, and the one answering in this window. */
  activeId: string | null;
  selectedId: string | null;
  setActiveId: (id: string | null) => void;
  workingId: string | null;
  setWorkingId: (id: string | null) => void;
  /** While the chat page creates a conversation, so a second click cannot ask for another. */
  isCreating: boolean;
  creatingWorkspaceId: string | undefined;
  setCreating: (creating: boolean, workspaceGrantId?: string) => void;
  /** Hears a turn start or end in any conversation, whoever started it. */
  onTurn: (listener: (notice: TurnNotice) => void) => () => void;
  /** Hears what each background note-taking run did, until the returned function is called. */
  onMemory: (listener: (notice: MemoryNotice) => void) => () => void;
  /** Hears each sub-agent start, step and end, in any conversation. */
  onSubagent: (listener: SubagentListener) => () => void;
};

const ConversationStoreContext = createContext<Store | null>(null);

export function ConversationStoreProvider({ children }: { children: ReactNode }) {
  const toast = useToast();
  useEffect(() => {
    const notice = takeRestoreNotice();
    if (notice) toast(`${t("backups.restoreNoticeBefore")} ${notice.version}${t("backups.restoreNoticeAfter")}${notice.cleanupFailed ? t("backups.restoreNoticeCleanupFailed") : ""}`);
  }, [toast]);
  const [chats, setChats] = useState<ChatSummary[]>([]);
  const [workspaces, setWorkspaces] = useState<ConversationWorkspace[]>([]);
  const workspacesRef = useRef(workspaces);
  const workspaceExit = useRef<AbortController | null>(null);
  const [projectPages, setProjectPages] = useState<Store["projectPages"]>({});
  const projectRequests = useRef(new Map<string, AbortController>());
  const [sidebarFolds, setSidebarFolds] = useState<Record<string, boolean> | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [activeId, setOpenId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [workingId, setWorkingId] = useState<string | null>(null);
  const [creation, setCreation] = useState<{ workspaceGrantId?: string } | null>(null);
  const isCreating = creation !== null;
  const creatingWorkspaceId = creation?.workspaceGrantId;
  const setCreating = useCallback((creating: boolean, workspaceGrantId?: string) => {
    setCreation(creating ? { workspaceGrantId } : null);
  }, []);
  const [lastRead, setLastRead] = useState<ListRead>({ version: 0, source: "mount" });
  const request = useRef(0);
  const inFlight = useRef(0);
  const visibleIdRef = useRef(activeId ?? selectedId);
  useEffect(() => { visibleIdRef.current = activeId ?? selectedId; }, [activeId, selectedId]);
  const loadingMore = useRef<object | null>(null);
  const cursorRef = useRef<string | null>(null);
  const removedListeners = useRef(new Map<RemovedListener, RemovalPhase>());
  const removing = useRef(new Map<string, Promise<void>>());
  const chatsRef = useRef(chats);
  useEffect(() => { chatsRef.current = chats; }, [chats]);
  const turnListeners = useRef(new Set<(notice: TurnNotice) => void>());
  const memoryListeners = useRef(new Set<(notice: MemoryNotice) => void>());
  const subagentListeners = useRef(new Set<SubagentListener>());
  const changedListeners = useRef(new Set<ChangeListener>());
  // Only writes started and completed on the same ready stream can rely on
  // hearing every removal. The initial connection has no such guarantee.
  const connection = useRef<object | null>(null);
  const checkAfterDisconnect = useCallback(() => {
    const initial = connection.current;
    return async (id: string) => {
      // The stream can miss a removal while disconnected, even for a row
      // beyond the refreshed sidebar page. Only recheck interrupted writes.
      if (initial && connection.current === initial) return;
      const { data } = await chatApi.getConversation(id);
      if (!data || data.archived) throw new Error(t("chatState.sendContextLost"));
    };
  }, []);
  // Coalesce overlapping refreshes. A change must still reach the filtered
  // list even if a second window return is queued after it.
  const readAgain = useRef<"return" | "change" | null>(null);
  // A foreground read started after a stream notice may already cover it.
  // Keep notices separate from reads required by removals and invalidations.
  const pendingNotice = useRef<{ due: boolean } | null>(null);
  const pendingReadIds = useRef<Set<string> | null>(null);

  const invalidatePage = useCallback(() => {
    loadingMore.current = null;
    setIsLoadingMore(false);
  }, []);

  const invalidate = useCallback((replace = false) => {
    // A write can invalidate the very read that would enable a conversation
    // opened from search. Keep that read scheduled unless a new one replaces it.
    if (!replace && inFlight.current) readAgain.current = "change";
    request.current += 1;
    // An invalidated page cannot release its own lock in finally. A local
    // preference write can invalidate it without starting a fresh list read.
    invalidatePage();
    workspaceExit.current?.abort();
    for (const controller of projectRequests.current.values()) controller.abort();
  }, [invalidatePage]);
  const clearProjectRequests = useCallback(() => {
    for (const controller of projectRequests.current.values()) controller.abort();
    projectRequests.current.clear();
  }, []);
  useEffect(() => () => {
    workspaceExit.current?.abort();
    clearProjectRequests();
  }, [clearProjectRequests]);
  const setActiveId = useCallback((id: string | null) => {
    setOpenId(id);
    if (id) setSelectedId(id);
  }, []);
  const setSidebarFold = useCallback((group: string, folded: boolean) => {
    setSidebarFolds(current => current?.[group] === folded ? current : { ...current, [group]: folded });
  }, []);

  // The docked rail and the temporarily expanded rail share the same choices.
  useEffect(() => { setSidebarFolds(readSidebarFolds()); }, []);
  useEffect(() => {
    if (!sidebarFolds) return;
    try { window.localStorage.setItem(SIDEBAR_FOLDS, JSON.stringify(sidebarFolds)); } catch { /* Folding still applies in this window. */ }
  }, [sidebarFolds]);

  const update = useCallback<Store["update"]>((before, saved, change) => {
    if (!removing.current.has(before.id)) setChats(current => mergeConversationReceipt(current, before, saved, change));
  }, []);
  const reconcileReceipts = useCallback((ids: Set<string>, rows: ChatSummary[]) => {
    const revision = request.current;
    for (const chat of rows) {
      if (!chat.unread || !ids.has(chat.id)) continue;
      void chatApi.getConversation(chat.id).then(({ data }) => {
        if (!data || request.current !== revision) return;
        update(chat, data, "unread");
      }).catch(() => { /* A reconnect or a later change refreshes unread state. */ });
    }
  }, [update]);

  const reload = useCallback(async ({ include = visibleIdRef.current, background = false }: { include?: string | null; background?: boolean } = {},
    source: ListRead["source"] = "change"): Promise<ReloadOutcome> => {
    if (removing.current.size) {
      readAgain.current = "change";
      return { status: "superseded" };
    }
    if (background && inFlight.current > 0) {
      if (source === "change") readAgain.current = "change";
      else if (source === "return") readAgain.current ??= "return";
      return { status: "superseded" };
    }
    invalidate(true);
    const id = request.current;
    const notice = pendingNotice.current;
    const receipts = new Set<string>();
    pendingReadIds.current = receipts;
    let committed: ChatSummary[] | undefined;
    inFlight.current += 1;
    try {
      const payload = await chatApi.listConversations();
      const list = payload.data ?? [];
      let unavailable: "archived" | "deleted" | undefined;
      if (include && !list.some(chat => chat.id === include)) {
        const kept = await chatApi.getConversation(include);
        if (kept.data && !kept.data.archived) list.push(kept.data);
        // A missing row in a paged list proves nothing. A second read can
        // confirm another window deleted or archived this known conversation.
        else if (kept.data === null) unavailable = "deleted";
        else if (kept.data?.archived) unavailable = "archived";
      }
      if (id !== request.current) return { status: "superseded" };
      if (include && unavailable) {
        const removed = chatsRef.current.find(chat => chat.id === include);
        setSelectedId(current => current === include ? null : current);
        for (const listener of removedListeners.current.keys()) listener(include, list, removed, unavailable === "archived");
      }
      const grants = payload.workspaces;
      const commit = () => {
        // A first page fetched for A may arrive after the user opens B from
        // an older page. Preserve B's settings until its own read lands.
        const current = visibleIdRef.current;
        if (current && current !== include && !list.some(chat => chat.id === current)) {
          const known = chatsRef.current.find(chat => chat.id === current);
          if (known) {
            list.push(known);
            readAgain.current = "change";
          }
        } else if (notice && notice === pendingNotice.current) {
          // Only this notice is covered. A change during the read still needs its own refresh.
          pendingNotice.current = null;
        }
        // A page started during the refresh still belongs to the old list,
        // even if the new first page happens to return the same cursor.
        invalidatePage();
        clearProjectRequests();
        setProjectPages({});
        committed = list;
        setChats(list);
        if (grants) {
          workspacesRef.current = grants;
          setWorkspaces(grants);
        }
        cursorRef.current = payload.pageInfo?.nextCursor ?? null;
        setNextCursor(cursorRef.current);
        setIsLoading(false);
        // Confirming a missing selection also notified removal listeners. A
        // filtered list may still need the archived row even on window return.
        setLastRead({ version: id, source: unavailable ? "change" : source });
      };
      const visible = grants ? sidebarWorkspaces(grants, list) : null;
      const remainingProjects = new Set(visible?.map(workspace => workspace.id));
      const removed = visible ? sidebarWorkspaces(workspacesRef.current, chatsRef.current).filter(workspace => !remainingProjects.has(workspace.id)) : [];
      if (visible && removed.length) {
        const exit = new AbortController();
        workspaceExit.current = exit;
        const keys = visible.length ? removed.map(workspace => `workspace:${workspace.id}`) : ["workspace:"];
        try { await animateRemoval(keys, commit, { signal: exit.signal, disableFocus: true }); }
        finally { if (workspaceExit.current === exit) workspaceExit.current = null; }
        if (exit.signal.aborted) return { status: "superseded" };
      } else commit();
      return { status: "read", list, version: id };
    } catch (error) {
      if (id !== request.current) return { status: "superseded" };
      // A list that could not be read cannot disprove anything; it stays as it was.
      setIsLoading(false);
      return { status: "failed", message: error instanceof Error ? error.message : t("chatApi.listConversationsFailed") };
    } finally {
      inFlight.current -= 1;
      if (pendingReadIds.current === receipts) {
        pendingReadIds.current = null;
        if (receipts.size) reconcileReceipts(receipts, committed ?? chatsRef.current);
      }
      if (!inFlight.current && pendingNotice.current?.due) {
        pendingNotice.current = null;
        readAgain.current = "change";
      }
      if (inFlight.current === 0 && !removing.current.size && readAgain.current) {
        const next = readAgain.current;
        readAgain.current = null;
        void reloadRef.current({ background: true }, next);
      }
    }
  }, [clearProjectRequests, invalidate, invalidatePage, reconcileReceipts]);
  const reloadRef = useRef(reload);
  useEffect(() => { reloadRef.current = reload; }, [reload]);

  const loadMore = useCallback(async (): Promise<string | null> => {
    const cursor = cursorRef.current;
    if (!cursor || loadingMore.current || removing.current.size || workspaceExit.current) return null;
    const owner = {};
    loadingMore.current = owner;
    setIsLoadingMore(true);
    try {
      const page = await chatApi.listConversations(cursor);
      if (owner !== loadingMore.current) return null;
      setChats(current => [...current, ...page.data.filter(chat => !current.some(item => item.id === chat.id))]);
      cursorRef.current = page.pageInfo?.nextCursor ?? null;
      setNextCursor(cursorRef.current);
      return null;
    } catch (error) {
      return owner === loadingMore.current ? (error instanceof Error ? error.message : t("conversationsHook.loadMoreFailed")) : null;
    } finally {
      if (owner === loadingMore.current) invalidatePage();
    }
  }, [invalidatePage]);

  const loadProjectPage = useCallback(async (workspaceId: string, cursor?: string): Promise<string | null> => {
    if (projectRequests.current.has(workspaceId) || !workspacesRef.current.some(workspace => workspace.id === workspaceId)) return null;
    const controller = new AbortController();
    const id = request.current;
    projectRequests.current.set(workspaceId, controller);
    setProjectPages(current => ({ ...current, [workspaceId]: { cursor, loading: true } }));
    let next: ProjectPage | undefined = cursor ? { cursor } : undefined;
    try {
      const page = await chatApi.listProjectConversations(workspaceId, cursor, controller.signal);
      if (controller.signal.aborted || id !== request.current) return null;
      setChats(current => {
        const ids = new Set(current.map(chat => chat.id));
        const additions = page.data.filter(chat => !ids.has(chat.id) && !removing.current.has(chat.id));
        return additions.length ? [...current, ...additions] : current;
      });
      next = { cursor: page.pageInfo?.nextCursor ?? null };
      return null;
    } catch (error) {
      if (controller.signal.aborted || id !== request.current) return null;
      const failure = error instanceof Error ? error.message : t("conversationsHook.loadMoreFailed");
      next = { cursor, error: failure };
      return failure;
    } finally {
      if (projectRequests.current.get(workspaceId) === controller) {
        projectRequests.current.delete(workspaceId);
        setProjectPages(current => ({ ...current, [workspaceId]: next }));
      }
    }
  }, []);

  const applyRemoval = useCallback(async (ids: string[]) => {
    // The service event may precede the response to the same local action.
    // Both callers must wait for the same DOM removal before restoring focus.
    const requested = [...new Set(ids)];
    const pending = requested.flatMap(id => removing.current.get(id) ?? []);
    const targets = requested.filter(id => !removing.current.has(id));
    if (!targets.length) { await Promise.all(pending); return; }
    let finish!: () => void;
    const finished = new Promise<void>(resolve => { finish = resolve; });
    for (const id of targets) removing.current.set(id, finished);
    invalidate();
    // Revoke writers as soon as the mutation succeeds. List rows can still
    // finish their removal animation before they leave the DOM.
    const notify = (phase: RemovalPhase) => {
      const previous = chatsRef.current;
      const remaining = previous.filter(chat => !removing.current.has(chat.id));
      for (const id of targets) {
        for (const [listener, timing] of removedListeners.current) {
          if (phase === timing) listener(id, remaining, previous.find(chat => chat.id === id));
        }
      }
    };
    try {
      const remembered = window.localStorage.getItem(lastActiveChatKey());
      if (remembered && targets.includes(remembered)) window.localStorage.removeItem(lastActiveChatKey());
      notify("confirmed");
      await animateRemoval(targets, () => {
        setChats(current => current.filter(chat => !targets.includes(chat.id)));
        setSelectedId(current => current && targets.includes(current) ? null : current);
        notify("after-animation");
      });
    } finally {
      for (const id of targets) removing.current.delete(id);
      finish();
      if (!removing.current.size && !inFlight.current && readAgain.current) {
        readAgain.current = null;
        void reloadRef.current({ background: true });
      }
    }
    await Promise.all(pending);
  }, [invalidate]);

  const onRemoved = useCallback((listener: RemovedListener, phase: RemovalPhase = "after-animation") => {
    removedListeners.current.set(listener, phase);
    return () => { removedListeners.current.delete(listener); };
  }, []);

  // The chat page can unmount and reopen between two selections. Keep each
  // conversation's writes in order until the last one settles or the row leaves.
  const modelWrites = useRef(new Map<string, ModelPreferenceWrite & { owner: object }>());
  useEffect(() => {
    const writes = modelWrites.current;
    const off = onRemoved(id => { writes.delete(id); }, "confirmed");
    return () => { off(); writes.clear(); };
  }, [onRemoved]);
  const pendingModelPreferences = useCallback((id: string) => modelWrites.current.get(id), []);
  const saveModelPreferences = useCallback<Store["saveModelPreferences"]>(({ id, modelPreferences, task: originalTask }, value, task) => {
    const writes = modelWrites.current;
    const previous = writes.get(id);
    const owner = previous?.owner ?? {};
    const ownsWrite = () => writes.get(id)?.owner === owner;
    // Changing a task doesn't advance the conversation timestamp. Compare
    // the task itself so a late response cannot undo a newer list refresh.
    const publishTask = (model: TaskSelection["model"]) => {
      if (!task || !originalTask) return;
      setChats(rows => rows.map(row => row.id === id && row.task?.id === task.id && sameTaskModel(row.task.model, originalTask.model)
        ? { ...row, task: { ...row.task, model } } : row));
    };
    const prior = previous?.settled ?? Promise.resolve({ confirmed: modelPreferences ?? null });
    const settled: ModelPreferenceWrite["settled"] = prior.then(async ({ confirmed }) => {
      if (!ownsWrite()) return { confirmed };
      try {
        // A task turn omits the model from the request. Change its owner
        // before enabling chat mode, even when the user leaves this page.
        if (task) {
          const { data } = await taskApi.update(task.id, { model: task.model });
          if (!ownsWrite()) return { confirmed };
          if (data?.id !== task.id || data.chatId !== id || !sameTaskModel(data.model, task.model)) throw new Error(t("tasks.saveFailed"));
          invalidate();
          publishTask(data.model);
          if (!task.switchMode) return { confirmed };
        }
        const { data } = await chatApi.setModelPreferences(id, value);
        if (!ownsWrite()) return { confirmed };
        if (data?.id !== id || !data.modelPreferences) throw new Error(t("chatPrefs.saveFailed"));
        invalidate();
        update({ id, modelPreferences: confirmed }, data, "modelPreferences");
        return { confirmed: data.modelPreferences };
      } catch (error) {
        if (!ownsWrite()) return { confirmed };
        // A missing response can follow a committed write. Verify that
        // conversation before rolling back a selection on a reopened page.
        const message = error instanceof Error ? error.message : t("chatPrefs.saveFailed");
        const latest = await chatApi.getConversation(id).catch(() => null);
        if (!ownsWrite()) return { confirmed };
        const saved = latest?.data;
        if (saved?.id === id && "modelPreferences" in saved) {
          invalidate();
          update({ id, modelPreferences: confirmed }, saved, "modelPreferences");
          if (task && saved.task?.id === task.id) publishTask(saved.task.model);
          const taskSaved = !task || (saved.task?.id === task.id && sameTaskModel(saved.task.model, task.model));
          const matched = taskSaved && ((task && !task.switchMode) || (!saved.queueNeedsReview && sameModelPreferences(saved.modelPreferences, value)));
          return { confirmed: saved.modelPreferences ?? null, error: matched ? undefined : message };
        }
        const known = chatsRef.current.find(row => row.id === id);
        if (!task && known?.modelPreferences && !known.queueNeedsReview && sameModelPreferences(known.modelPreferences, value)) return { confirmed: known.modelPreferences };
        return { confirmed, error: message };
      } finally {
        if (writes.get(id)?.settled === settled) writes.delete(id);
      }
    });
    const write = { value, settled, owner, waitsForTask: !!task };
    writes.set(id, write);
    return write;
  }, [invalidate, update]);

  const remove = useCallback(async <T,>(ids: string | string[], commit: () => Promise<T>) => {
    // A removed row can already have been restored and reopened when the
    // original response arrives. Only apply removals not yet observed.
    const remaining = new Set(Array.isArray(ids) ? ids : [ids]);
    const off = onRemoved(id => { remaining.delete(id); });
    try {
      const result = await commit();
      if (remaining.size) await applyRemoval([...remaining]);
      return result;
    } finally { off(); }
  }, [applyRemoval, onRemoved]);

  const onChanged = useCallback((listener: ChangeListener) => {
    changedListeners.current.add(listener);
    return () => { changedListeners.current.delete(listener); };
  }, []);

  const onSubagent = useCallback((listener: SubagentListener) => {
    subagentListeners.current.add(listener);
    return () => { subagentListeners.current.delete(listener); };
  }, []);
  const onMemory = useCallback((listener: (notice: MemoryNotice) => void) => {
    memoryListeners.current.add(listener);
    return () => { memoryListeners.current.delete(listener); };
  }, []);
  const onTurn = useCallback((listener: (notice: TurnNotice) => void) => {
    turnListeners.current.add(listener);
    return () => { turnListeners.current.delete(listener); };
  }, []);

  // The list is read when the app opens, and again when the window comes back
  // into view. A page below that reads the list on mount (chat) has already
  // asked by the time this runs; only a page that does not leaves the first read to the store.
  useEffect(() => {
    const remembered = window.localStorage.getItem(lastActiveChatKey());
    if (remembered) setSelectedId(current => current ?? remembered);
    if (request.current === 0) void reload({ include: remembered, background: true }, "mount");
  }, [reload]);
  useRefreshOnReturn(() => { void reload({ background: true }, "return"); });
  // Whatever changes the conversations elsewhere (a task, another window, the
  // service finishing an answer) is heard here and read again. The browser
  // reconnects a dropped connection by itself; `ready` on each connection reads
  // the list again, so nothing said while it was away is missed.
  useEffect(() => {
    if (typeof EventSource === "undefined") return;
    const source = new EventSource("/api/conversations/events");
    let timer = 0;
    const readSoon = () => {
      window.clearTimeout(timer);
      const notice = { due: false };
      pendingNotice.current = notice;
      timer = window.setTimeout(() => {
        if (pendingNotice.current !== notice) return;
        if (inFlight.current > 0) { notice.due = true; return; }
        pendingNotice.current = null;
        void reloadRef.current({ include: visibleIdRef.current, background: true });
      }, COALESCE_MS);
    };
    // The first connection's `ready` comes while the page's own first read is under way.
    let refreshOnReady = false;
    const tellChanged: ChangeListener = (source, answering) => {
      for (const listener of changedListeners.current) {
        try { listener(source, answering); } catch { /* One listener failing does not keep the others from hearing it. */ }
      }
    };
    const tellSubagents = (notice: SubagentNotice | "ready") => {
      for (const listener of subagentListeners.current) {
        try { listener(notice); } catch { /* One listener failing does not keep the others from hearing it. */ }
      }
    };
    source.addEventListener("error", () => { connection.current = null; refreshOnReady = true; });
    source.addEventListener("restored", event => {
      const result = JSON.parse(event.data);
      reloadRestoredWorkspace(result.safetyBackupId, result.cleanupFailed);
    });
    source.addEventListener("ready", event => {
      const ready = event.data ? JSON.parse(event.data) : null;
      if (ready) reloadRestoredWorkspace(ready.version);
      connection.current = {};
      // A background task can finish after the card's first read but before this subscription.
      tellSubagents("ready");
      if (refreshOnReady) {
        readSoon();
        tellChanged("reconnect", Array.isArray(ready?.answering) ? ready.answering : undefined);
      } else if (Array.isArray(ready?.scheduler)) {
        for (const list of ready.scheduler) {
          if (list === "tasks" || list === "notices") tellChanged(list);
        }
      }
      refreshOnReady = true;
    });
    source.addEventListener("model-access", announceModelPreferencesChanged);
    source.addEventListener("scheduler", event => {
      let list: unknown;
      try { list = JSON.parse(event.data); } catch { return; }
      if (list === "tasks" || list === "notices") tellChanged(list);
    });
    source.addEventListener("changed", event => {
      let readIds: unknown;
      try {
        const change = JSON.parse((event as MessageEvent<string>).data);
        readIds = change?.readIds;
        if (Array.isArray(change?.removedIds)) {
          // Deleting a conversation detaches its task. Archiving keeps the link.
          if (change.removedIds.some((id: string) => !change.archivedAt?.[id])) tellChanged("tasks");
          // A later unarchive may already have arrived over HTTP.
          const ids = change.removedIds.filter((id: string) => {
            const archivedAt = change.archivedAt?.[id];
            const known = typeof archivedAt === "string" && chatsRef.current.find(chat => chat.id === id);
            return !known || !known.updatedAt || known.updatedAt <= archivedAt;
          });
          if (ids.length) void applyRemoval(ids);
        }
      } catch { /* Older notices only request a full read. */ }
      if (!Array.isArray(readIds)) { readSoon(); return; }
      // The incoming snapshot can introduce an unread row we haven't seen yet.
      // Recheck only affected rows without replacing either paged list.
      if (pendingReadIds.current) {
        for (const id of readIds) pendingReadIds.current.add(id);
      } else reconcileReceipts(new Set(readIds), chatsRef.current);
    });
    source.addEventListener("turn", event => {
      let notice: TurnNotice;
      try { notice = JSON.parse((event as MessageEvent<string>).data); } catch { return; }
      readSoon();
      for (const listener of turnListeners.current) {
        try { listener(notice); } catch { /* One listener failing does not keep the others from hearing it. */ }
      }
    });
    source.addEventListener("memory", event => {
      let notice: MemoryNotice;
      try { notice = JSON.parse((event as MessageEvent<string>).data); } catch { return; }
      for (const listener of memoryListeners.current) {
        try { listener(notice); } catch { /* One listener failing does not keep the others from hearing it. */ }
      }
    });
    source.addEventListener("subagent", event => {
      let notice: SubagentNotice;
      try { notice = JSON.parse((event as MessageEvent<string>).data); } catch { return; }
      tellSubagents(notice);
    });
    return () => { connection.current = null; pendingNotice.current = null; window.clearTimeout(timer); source.close(); };
  }, [applyRemoval, reconcileReceipts]);

  const value = useMemo<Store>(() => ({
    checkAfterDisconnect, pendingModelPreferences, saveModelPreferences,
    chats, workspaces, sidebarFolds, setSidebarFold, setChats, isLoading, nextCursor, isLoadingMore, reload, lastRead, loadMore, projectPages, loadProjectPage, invalidate, update, remove, onRemoved, onChanged,
    activeId, selectedId, setActiveId, workingId, setWorkingId, isCreating, creatingWorkspaceId, setCreating, onTurn, onMemory, onSubagent,
  }), [chats, workspaces, sidebarFolds, setSidebarFold, isLoading, nextCursor, isLoadingMore, reload, lastRead, loadMore, projectPages, loadProjectPage, invalidate, update, remove, onRemoved, onChanged, checkAfterDisconnect, pendingModelPreferences, saveModelPreferences, activeId, selectedId, setActiveId, workingId, isCreating, creatingWorkspaceId, setCreating, onTurn, onMemory, onSubagent]);
  return <ConversationStoreContext.Provider value={value}>{children}</ConversationStoreContext.Provider>;
}

export function useConversationStore(): Store {
  const store = useContext(ConversationStoreContext);
  if (!store) throw new Error("useConversationStore must be used inside ConversationStoreProvider");
  return store;
}

/**
 * What a conversation's dot says: an answer waiting for its turn, its task running, an answer being written in
 * it (here, in another window or by a task), an approval waiting, or an answer
 * not opened yet. The conversation open on the chat page is being read, so it
 * is never unread.
 */
export type ConversationState = "queued" | "working" | "task" | "approval" | "unread" | null;

export function conversationState(chat: ChatSummary, workingId: string | null, activeId: string | null = null): ConversationState {
  // Waiting for a place to answer: it starts by itself once one frees up.
  if (chat.queued) return "queued";
  if (chat.task?.running) return "task";
  if (chat.id === workingId || chat.answering) return "working";
  if (chat.awaitingApproval) return "approval";
  return chat.unread && chat.id !== activeId ? "unread" : null;
}
