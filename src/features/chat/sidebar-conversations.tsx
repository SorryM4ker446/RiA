"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Archive, ChevronDown, ChevronRight, MoreHorizontal, PencilLine, Pin, PinOff, Plus, Trash2 } from "lucide-react";
import { Spinner } from "@/components/ui/spinner";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useToast } from "@/components/ui/toast";
import { chatApi } from "@/features/chat/api-client";
import { conversationState, useConversationStore, type ConversationState } from "@/features/chat/conversation-store";
import { conversationHref, openConversationFromHref } from "@/features/chat/open-conversation";
import type { ChatSummary } from "@/features/chat/page-utils";
import { sendChatCommand } from "@/features/commands/chat-commands";
import { t, tf } from "@/lib/locale";
import { useLocale } from "@/lib/locale/client";
import { removalKey } from "@/lib/ui/removal";
import { motionDurationMs } from "@/lib/ui/motion";
import { sidebarWorkspaces, workspacePathDetails } from "./workspace-labels";

/*
 * The conversations in the sidebar, on every page.
 *
 * Pinned and scheduled chats take precedence. The remaining conversations are
 * grouped by their authorized directory or listed under Conversations.
 */

/**
 * Most recently active first, the order the service pages the list in. A
 * conversation kept in the list from beyond the first page, or one that has
 * just been answered, takes its place by the same rule.
 */
const byActivity = (chats: ChatSummary[]) => [...chats].sort((a, b) =>
  Date.parse(b.lastMessageAt) - Date.parse(a.lastMessageAt) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));

/**
 * Which edges of a scrolling list have more beyond them, so they can fade
 * instead of cutting a row in half. Measured on scroll and whenever the list or
 * its content changes size. Reaching the end can load the next history page.
 */
function useConversationScroll({ canPage, loadMore }: {
  canPage: boolean; loadMore: () => Promise<unknown>;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState("");
  useEffect(() => {
    const node = scroller.current;
    if (!node) return;
    const measure = () => {
      const above = node.scrollTop > 1;
      const below = node.scrollTop + node.clientHeight < node.scrollHeight - 1;
      setEdges([above && "top", below && "bottom"].filter(Boolean).join(" "));
    };
    node.addEventListener("scroll", measure, { passive: true });
    // A ResizeObserver reports once when it starts watching, which takes the first measurement.
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    if (content.current) observer.observe(content.current);
    return () => { node.removeEventListener("scroll", measure); observer.disconnect(); };
  }, []);
  useEffect(() => {
    const node = scroller.current;
    if (!node || !canPage) return;
    const selector = ".sidebar-chats-scroll, .sidebar-chat-group-scroll";
    let scrollingDown = false;
    let lastTop = node.scrollTop;
    let touchY: number | undefined;
    const owns = (event: Event) => event.target instanceof Element && event.target.closest(selector) === node;
    const loadAtEnd = () => {
      if (!scrollingDown || node.closest("[inert]") || node.scrollTop + node.clientHeight < node.scrollHeight - 2) return;
      scrollingDown = false;
      void loadMore();
    };
    const onWheel = (event: WheelEvent) => {
      if (!owns(event)) return;
      scrollingDown = event.deltaY > 0 && !event.ctrlKey;
      loadAtEnd();
    };
    const onTouchStart = (event: TouchEvent) => {
      if (owns(event)) touchY = event.touches[0]?.clientY;
    };
    const onTouchMove = (event: TouchEvent) => {
      if (!owns(event)) return;
      const y = event.touches[0]?.clientY;
      scrollingDown = event.touches.length === 1 && y !== undefined && touchY !== undefined && y < touchY;
      touchY = y;
      loadAtEnd();
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.target !== node) return;
      scrollingDown = ["ArrowDown", "PageDown", "End"].includes(event.key) || (event.key === " " && !event.shiftKey);
      loadAtEnd();
    };
    const clearIntent = () => { scrollingDown = false; };
    const onScroll = () => {
      if (node.scrollTop > lastTop) loadAtEnd();
      lastTop = node.scrollTop;
    };
    node.addEventListener("wheel", onWheel, { passive: true });
    node.addEventListener("touchstart", onTouchStart, { passive: true });
    node.addEventListener("touchmove", onTouchMove, { passive: true });
    node.addEventListener("keydown", onKeyDown);
    node.addEventListener("pointerdown", clearIntent);
    node.addEventListener("scrollend", clearIntent);
    node.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      node.removeEventListener("wheel", onWheel);
      node.removeEventListener("touchstart", onTouchStart);
      node.removeEventListener("touchmove", onTouchMove);
      node.removeEventListener("keydown", onKeyDown);
      node.removeEventListener("pointerdown", clearIntent);
      node.removeEventListener("scrollend", clearIntent);
      node.removeEventListener("scroll", onScroll);
    };
  }, [canPage, loadMore]);
  return { scroller, content, edges };
}

function revealInList(row: HTMLElement, list: HTMLElement) {
  const item = row.getBoundingClientRect(), bounds = list.getBoundingClientRect();
  if (item.top < bounds.top) list.scrollTop += item.top - bounds.top;
  else if (item.bottom > bounds.bottom) list.scrollTop += item.bottom - bounds.bottom;
}

function fitGroupToSidebar(frame: HTMLElement, sidebar: HTMLElement) {
  // Keep the group's space in the outer list fixed while its scrollport fits
  // the part of that space the sidebar actually shows.
  const bounds = frame.getBoundingClientRect();
  const top = sidebar.getBoundingClientRect().top + sidebar.clientTop;
  const bottom = top + sidebar.clientHeight;
  const start = Math.min(bounds.height, Math.max(0, top - bounds.top));
  const end = Math.min(bounds.height - start, Math.max(0, bounds.bottom - bottom));
  const style = getComputedStyle(frame);
  const fade = Number.parseFloat(style.getPropertyValue("--sidebar-fade"));
  const rowHeight = Number.parseFloat(style.getPropertyValue("--sidebar-chat-row-height"));
  const startFade = sidebar.scrollTop > 1 ? Math.max(0, top + fade - bounds.top - start) : 0;
  const atBottom = sidebar.scrollTop + sidebar.clientHeight >= sidebar.scrollHeight - 1;
  const endFade = atBottom ? 0 : Math.max(0, bounds.bottom - end - bottom + fade);
  // Leave room for a whole row before spending any of the viewport on the fade.
  const fadeShare = Math.min(1, Math.max(0, bounds.height - start - end - rowHeight) / (startFade + endFade || 1));
  frame.style.setProperty("--sidebar-scroll-start", `${start + startFade * fadeShare}px`);
  frame.style.setProperty("--sidebar-scroll-end", `${end + endFade * fadeShare}px`);
}

export function SidebarConversations() {
  useLocale();
  const store = useConversationStore();
  const { chats, workspaces, sidebarFolds, setSidebarFold, activeId, selectedId, workingId, isLoading, nextCursor, loadMore, isLoadingMore, isCreating, creatingWorkspaceId, projectPages } = store;
  const pathname = usePathname();
  const router = useRouter();
  const onChatPage = pathname === "/chat";
  const projects = sidebarWorkspaces(workspaces, chats);
  const toast = useToast();
  const loadOlder = useCallback(async () => {
    const failure = await loadMore();
    if (failure) toast({ title: t("sidebar.failed"), description: failure, tone: "error" });
  }, [loadMore, toast]);
  const canPage = Boolean(nextCursor);
  const { scroller, content, edges } = useConversationScroll({ canPage, loadMore: loadOlder });
  const selection = chats.find(chat => chat.id === selectedId);
  const selectedWorkspace = selection?.workspaceGrantId ?? null;
  const selectedGroup = selection?.pinned ? "pinned" : selection?.task ? "tasks" : selectedWorkspace ? `workspace:${selectedWorkspace}` : null;
  const selectedChatId = selection?.id ?? null;
  const lastSelection = useRef<{ id: string; workspace: string | null; group: string | null } | null>(null);
  const previousPositions = useRef(new Map<HTMLElement, number>());
  useLayoutEffect(() => {
    const scroll = scroller.current;
    if (!scroll || scroll.closest("[inert]")) return;
    const previous = lastSelection.current;
    const changed = Boolean(selectedChatId && previous && (previous.id !== selectedChatId || previous.group !== selectedGroup || previous.workspace !== selectedWorkspace));
    const moved = changed && previous?.id === selectedChatId && previous.workspace !== selectedWorkspace;
    if (selectedChatId) lastSelection.current = { id: selectedChatId, workspace: selectedWorkspace, group: selectedGroup };
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const positions = new Map([...scroll.querySelectorAll<HTMLElement>("[data-conversation-layout], .sidebar-chat-row")]
      .filter(node => !node.closest("[inert]")).map(node => {
        const groupOffset = node.closest(".sidebar-chat-group-scroll")?.scrollTop ?? 0;
        return [node, node.getBoundingClientRect().top + scroll.scrollTop + groupOffset];
      }));
    if (moved && !reduced) {
      const style = getComputedStyle(document.documentElement);
      const duration = motionDurationMs("--dur-base", style);
      const easing = style.getPropertyValue("--ease-out").trim();
      for (const [node, position] of positions) {
        const offset = (previousPositions.current.get(node) ?? position) - position;
        if (Math.abs(offset) > 1) node.animate([{ translate: `0 ${offset}px` }, { translate: "0 0" }], { duration, easing });
      }
    }
    previousPositions.current = positions;
    if (!changed || !selectedChatId) return;
    const row = scroll.querySelector<HTMLElement>(`[data-removal-key="${CSS.escape(selectedChatId)}"]`);
    const fold = row?.closest(".sidebar-chat-fold");
    const reveal = () => {
      if (!row || row.closest("[inert]")) return;
      const list = row.closest<HTMLElement>(".sidebar-chat-group-scroll");
      const frame = list?.parentElement;
      if (list && frame) {
        if (list.clientHeight < row.offsetHeight) {
          revealInList(frame, scroll);
          fitGroupToSidebar(frame, scroll);
        }
        revealInList(row, list);
      }
      revealInList(row, scroll);
    };
    if (selectedGroup && fold) {
      setSidebarFold(selectedGroup, false);
    }
    if (fold?.hasAttribute("inert")) {
      // The destination may be outside the viewport until the fold has opened.
      if (!reduced && typeof ResizeObserver !== "undefined") {
        const observer = new ResizeObserver(reveal);
        observer.observe(fold);
        const finished = () => { reveal(); observer.disconnect(); };
        fold.addEventListener("transitionend", finished, { once: true });
        return () => { observer.disconnect(); fold.removeEventListener("transitionend", finished); };
      }
      const frame = requestAnimationFrame(reveal);
      return () => cancelAnimationFrame(frame);
    }
    reveal();
  }, [chats, workspaces, selectedChatId, selectedGroup, selectedWorkspace, scroller, setSidebarFold]);

  const open = (id: string) => {
    openConversationFromHref(conversationHref(id));
    if (!onChatPage) router.push("/chat");
  };
  const newChat = (workspaceGrantId?: string) => sendChatCommand({ type: "new-conversation", workspaceGrantId }, { onChatPage, navigate: href => router.push(href) });

  const sorted = byActivity(chats);
  const pinned = sorted.filter(chat => chat.pinned);
  const tasks = sorted.filter(chat => !chat.pinned && chat.task);
  const others = sorted.filter(chat => !chat.pinned && !chat.task);
  const grouped = new Map(projects.map(workspace => [workspace.id, [] as ChatSummary[]]));
  const ordinary: ChatSummary[] = [];
  for (const chat of others) (grouped.get(chat.workspaceGrantId ?? "") ?? ordinary).push(chat);
  const paths = workspacePathDetails(projects);
  const conversationRows = (list: ChatSummary[]) => <Rows chats={list} activeId={activeId} selectedId={selectedId} workingId={workingId} onOpen={open} />;
  const rows = (list: ChatSummary[], { folded = false, ordinary = false } = {}) => (
    <ScrollableConversationRows canPage={canPage && list.length > 0} loadMore={loadOlder} folded={folded} ordinary={ordinary}>
      {conversationRows(list)}
    </ScrollableConversationRows>
  );
  const fold = (key: string, fallback = false) => {
    const folded = sidebarFolds?.[key] ?? fallback;
    return { folded, onToggle: () => setSidebarFold(key, !folded) };
  };
  const pinnedFold = fold("pinned");
  const taskFold = fold("tasks");

  return (
    <aside className="sidebar-chats" aria-label={t("chat.conversations.title")}>
      <div className="sidebar-chat-viewport sidebar-chats-viewport">
        <div ref={scroller} className="sidebar-chats-scroll" data-edges={edges || undefined}
          aria-busy={isLoadingMore || undefined} tabIndex={edges || canPage ? 0 : undefined}>
          <div ref={content} className="flex flex-col gap-3">
            {pinned.length ? <Group label={t("chat.conversations.pinned")} {...pinnedFold}>{rows(pinned, pinnedFold)}</Group> : null}
            {tasks.length ? <Group label={t("sidebar.tasks")} {...taskFold}>{rows(tasks, taskFold)}</Group> : null}
            {projects.length > 0 && <section aria-label={t("sidebar.projects")} className="sidebar-project-group flex flex-col" {...removalKey("workspace:")}>
              <p className="sidebar-chat-label" data-conversation-layout="">{t("sidebar.projects")}</p>
              {projects.map(workspace => {
                const projectFold = fold(`workspace:${workspace.id}`, workspace.id !== selectedWorkspace);
                const projectChats = grouped.get(workspace.id)!;
                const page = projectPages[workspace.id];
                const loading = !projectFold.folded && (!page || (page.loading && page.cursor === undefined));
                return <Group key={workspace.id} label={workspace.label} description={paths.get(workspace.id)}
                  projectId={workspace.id} createDisabled={isCreating}
                  creating={workspace.id === creatingWorkspaceId} loading={loading} waitingForRows={loading && !projectChats.length}
                  onCreate={() => newChat(workspace.id)} {...projectFold}>
                  <ProjectConversationRows workspaceId={workspace.id} folded={projectFold.folded}>
                    {conversationRows(projectChats)}
                  </ProjectConversationRows>
                </Group>;
              })}
            </section>}
            <section aria-label={t("sidebar.conversations")} className="flex flex-col">
              <div className="sidebar-chats-header" data-conversation-layout="">
                <span className="sidebar-chats-title">{t("sidebar.conversations")}</span>
                <Button type="button" variant="ghost" size="icon-sm" className="sidebar-chats-new" aria-label={t("sidebar.newChat")} title={t("sidebar.newChat")} disabled={isCreating} onClick={() => newChat()}>
                  {isCreating && !creatingWorkspaceId ? <Spinner aria-hidden="true" /> : <Plus aria-hidden="true" />}
                </Button>
              </div>
              {rows(ordinary, { ordinary: true })}
              {!chats.length && !isLoading ? <p className="sidebar-chat-empty">{t("sidebar.empty")}</p> : null}
            </section>
          </div>
        </div>
        <ConversationPagingProgress loading={isLoadingMore} />
      </div>
      <Link href="/conversations" className="sidebar-chat-manage" aria-current={pathname === "/conversations" ? "page" : undefined}>
        <span>{t("chat.conversations.manageAll")}</span>
        <ChevronRight aria-hidden="true" className="size-3" />
      </Link>
    </aside>
  );
}

/** A labelled group of rows. Given `onToggle`, its label folds it away, easing closed. */
function Group({ label, description, projectId, createDisabled, creating, loading, waitingForRows, folded, onToggle, onCreate, children }: {
  label: string; description?: string; projectId?: string; createDisabled?: boolean; creating?: boolean; loading?: boolean;
  waitingForRows?: boolean;
  folded: boolean; onToggle: () => void; onCreate?: () => void; children: ReactNode;
}) {
  const panel = useId();
  const project = projectId !== undefined;
  const panelFolded = folded || waitingForRows;
  const createLabel = tf("sidebar.newProjectChat", { name: label });
  return (
    <section aria-label={description ? `${label} · ${description}` : label} className={project ? "sidebar-project-group flex flex-col" : "flex flex-col"}
      data-removal-group={!project || undefined} {...(project && removalKey(`workspace:${projectId}`))}>
      <div className={project ? "sidebar-project-header" : undefined} data-creating={creating || undefined} data-conversation-layout="">
        <button type="button" className={project ? "sidebar-project-toggle" : "sidebar-chat-label"} data-foldable=""
          title={description} aria-label={description ? `${label} · ${description}` : undefined}
          aria-expanded={!folded} aria-controls={panel} onClick={onToggle}>
          {project && <ProjectIndicator loading={loading && !folded} />}
          <span className={project ? "truncate" : undefined}>{label}</span>
        </button>
        {onCreate && <Button type="button" variant="ghost" size="icon-sm" className="sidebar-chats-new sidebar-project-new"
          aria-label={description ? `${createLabel} · ${description}` : createLabel} title={createLabel} disabled={createDisabled} onClick={onCreate}>
          {creating ? <Spinner aria-hidden="true" /> : <Plus aria-hidden="true" />}
        </Button>}
      </div>
      {project && <span className="sr-only" role="status">{loading && !folded ? t("chat.conversations.loadingProject") : null}</span>}
      <div id={panel} className={project ? "sidebar-chat-fold sidebar-project-children" : "sidebar-chat-fold"}
        data-folded={panelFolded || undefined} inert={panelFolded || undefined} aria-hidden={panelFolded || undefined} aria-busy={loading || undefined}>
        <div className="min-h-0 overflow-hidden">{children}</div>
      </div>
    </section>
  );
}

function ProjectConversationRows({ workspaceId, folded, children }: { workspaceId: string; folded: boolean; children: ReactNode }) {
  const { projectPages, loadProjectPage } = useConversationStore();
  const page = projectPages[workspaceId];
  const cursor = page?.cursor;
  const toast = useToast();
  const loadMore = useCallback(async () => {
    const failure = await loadProjectPage(workspaceId, cursor ?? undefined);
    if (failure) toast({ title: t("sidebar.failed"), description: failure, tone: "error" });
  }, [loadProjectPage, workspaceId, cursor, toast]);
  const wasFolded = useRef(folded);
  useEffect(() => {
    const reopened = wasFolded.current && !folded;
    wasFolded.current = folded;
    if (!folded && (!page || (reopened && page.error && cursor === undefined))) void loadMore();
  }, [folded, page, cursor, loadMore]);

  return <ScrollableConversationRows canPage={Boolean(cursor || page?.error)} loadMore={loadMore} folded={folded} loading={Boolean(cursor && page?.loading)}>
    {children}
  </ScrollableConversationRows>;
}

function ConversationPagingProgress({ loading }: { loading: boolean }) {
  return <>
    <span className="sidebar-chat-paging-progress" data-loading={loading || undefined} aria-hidden="true"><Spinner className="size-3" /></span>
    <span className="sr-only" aria-live="polite">{loading ? t("chat.conversations.loadingMore") : null}</span>
  </>;
}

function ProjectIndicator({ loading }: { loading?: boolean }) {
  return <span className="sidebar-page-indicator" data-loading={loading || undefined} aria-hidden="true">
    <ChevronDown className="sidebar-project-chevron size-3" />
    {loading && <span className="sidebar-page-spinner"><Spinner className="size-3" /></span>}
  </span>;
}

function ScrollableConversationRows({ canPage, loadMore, folded, loading, ordinary = false, children }: {
  canPage: boolean; loadMore: () => Promise<unknown>; folded: boolean; loading?: boolean; ordinary?: boolean; children: ReactNode;
}) {
  const { scroller, content, edges } = useConversationScroll({ canPage: canPage && !folded, loadMore });
  const viewport = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const frame = viewport.current;
    const sidebar = frame?.closest<HTMLElement>(".sidebar-chats-scroll");
    const rows = content.current;
    if (!frame || !sidebar || !rows || folded) return;
    const measure = () => fitGroupToSidebar(frame, sidebar);
    const fit = () => {
      frame.style.setProperty("--sidebar-content-height", `${rows.getBoundingClientRect().height}px`);
      frame.setAttribute("data-measured", "");
      measure();
    };
    const observer = new ResizeObserver(fit);
    observer.observe(frame);
    observer.observe(rows);
    observer.observe(sidebar);
    if (sidebar.firstElementChild) observer.observe(sidebar.firstElementChild);
    sidebar.addEventListener("scroll", measure, { passive: true });
    fit();
    return () => { observer.disconnect(); sidebar.removeEventListener("scroll", measure); };
  }, [content, folded]);
  return <div ref={viewport} className="sidebar-chat-group-frame" data-ordinary={ordinary || undefined}>
    <div ref={scroller} className="sidebar-chat-group-scroll" data-edges={edges || undefined}
      aria-busy={loading || undefined} tabIndex={!folded && (edges || canPage) ? 0 : undefined}>
      <div ref={content}>{children}</div>
    </div>
    {loading !== undefined && <ConversationPagingProgress loading={loading && !folded} />}
  </div>;
}

const STATE_LABEL: Record<Exclude<ConversationState, null>, string> = { queued: "sidebar.state.queued", working: "sidebar.state.working", task: "sidebar.state.task", approval: "sidebar.state.approval", unread: "sidebar.state.unread" };

function Rows({ chats, activeId, selectedId, workingId, onOpen }: { chats: ChatSummary[]; activeId: string | null; selectedId: string | null; workingId: string | null; onOpen: (id: string) => void }) {
  return <ul className="sidebar-chat-list flex flex-col">{chats.map(chat => <Row key={chat.id} chat={chat} active={chat.id === selectedId} state={conversationState(chat, workingId, activeId)} onOpen={onOpen} />)}</ul>;
}

function Row({ chat, active, state, onOpen }: { chat: ChatSummary; active: boolean; state: ConversationState; onOpen: (id: string) => void }) {
  useLocale();
  const store = useConversationStore();
  const confirm = useConfirm();
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(chat.title);
  const row = useRef<HTMLLIElement>(null);
  const stateLabel = state ? t(STATE_LABEL[state] as Parameters<typeof t>[0]) : null;

  const failed = (cause: unknown) => toast({ title: t("sidebar.failed"), description: cause instanceof Error ? cause.message : undefined, tone: "error" });
  async function rename() {
    const title = draft.trim();
    setEditing(false);
    if (!title || title === chat.title) return;
    try { store.update(chat, (await chatApi.renameConversation(chat.id, title)).data, "title"); } catch (cause) { failed(cause); }
  }
  async function setPinned(pinned: boolean) {
    try { store.update(chat, (await chatApi.setPinned(chat.id, pinned)).data, "pinned"); } catch (cause) { failed(cause); }
  }
  async function archive() {
    try {
      await removeRow(() => chatApi.setArchived(chat.id, true));
      toast({ title: t("sidebar.archived"), description: t("sidebar.archivedHint") });
    } catch (cause) { failed(cause); }
  }
  async function remove() {
    if (!await confirm({ title: t("chat.delete.titleChat"), description: t("chat.delete.bodyChat"), action: t("chat.delete.confirm"), destructive: true })) return;
    try { await removeRow(() => chatApi.deleteConversation(chat.id)); } catch (cause) { failed(cause); }
  }
  async function removeRow(commit: () => Promise<unknown>) {
    // A service event can unmount the row before the HTTP response arrives.
    const item = row.current;
    const sameGroup = item?.closest("section");
    const next = [item?.nextElementSibling, item?.previousElementSibling].flatMap(sibling => sibling?.querySelector<HTMLButtonElement>(".sidebar-chat-open") ?? []);
    const groupButton = sameGroup?.querySelector<HTMLButtonElement>(".sidebar-project-toggle");
    const sidebar = item?.closest(".sidebar-chats");
    await store.remove(chat.id, commit);
    requestAnimationFrame(() => {
      if (document.activeElement !== document.body && !item?.contains(document.activeElement)) return;
      const target = [...next, sidebar?.querySelector<HTMLButtonElement>('.sidebar-chat-open[aria-current="true"]'),
        groupButton, sidebar?.querySelector<HTMLButtonElement>(".sidebar-chats-header .sidebar-chats-new")]
        .find(button => button?.isConnected && !button.closest("[inert]"));
      target?.focus({ preventScroll: true });
    });
  }
  const onKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") { event.preventDefault(); void rename(); }
    if (event.key === "Escape") { event.preventDefault(); setDraft(chat.title); setEditing(false); }
  };

  return (
    <li ref={row} {...removalKey(chat.id)} className="sidebar-chat-row" data-active={active || undefined} data-attention={state ?? undefined}>
      {editing ? (
        <input autoFocus className="sidebar-chat-rename" aria-label={t("chat.conversations.rename")} value={draft}
          onChange={event => setDraft(event.target.value)} onKeyDown={onKey} onBlur={() => void rename()} onFocus={event => event.currentTarget.select()} maxLength={200} />
      ) : (
        <button type="button" className="sidebar-chat-open" aria-current={active ? "true" : undefined}
          onClick={() => onOpen(chat.id)}>
          {/* Cut short, the whole title shows on hover; the end the menu button covers counts as cut. */}
          <span className="sidebar-chat-title truncate" data-tip-reserve="38">{chat.title}</span>
          {chat.task && <span className="sr-only">{t("sidebar.taskConversation")}</span>}
          {stateLabel ? <span className="sr-only">{stateLabel}</span> : null}
          <span aria-hidden="true" className="sidebar-chat-dot" data-state={state ?? undefined} />
        </button>
      )}
      {editing ? null : <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button size="icon-sm" variant="ghost" className="sidebar-chat-actions" aria-label={tf("chat.conversations.actions", { title: chat.title })}>
            <MoreHorizontal aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" sideOffset={4}>
          <DropdownMenuGroup>
            <DropdownMenuItem onSelect={() => { setDraft(chat.title); setEditing(true); }}><PencilLine aria-hidden="true" />{t("chat.conversations.rename")}</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void setPinned(!chat.pinned)}>{chat.pinned ? <PinOff aria-hidden="true" /> : <Pin aria-hidden="true" />}{chat.pinned ? t("conversationRow.unpin") : t("conversationRow.pin")}</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void archive()}><Archive aria-hidden="true" />{t("conversationRow.archive")}</DropdownMenuItem>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            <DropdownMenuItem variant="destructive" onSelect={() => void remove()}><Trash2 aria-hidden="true" />{t("chat.common.delete")}</DropdownMenuItem>
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>}
    </li>
  );
}
