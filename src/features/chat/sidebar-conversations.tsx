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

const hasScrollOverflow = (node: Element) => node.scrollHeight > node.clientHeight + 1;

/**
 * Which edges of a scrolling list have more beyond them, so they can fade
 * instead of cutting a row in half. Measured on scroll and whenever the list or
 * its content changes size. Reaching the end can load the next history page.
 */
function useConversationScroll({ cursor, loadMore }: {
  cursor?: string | null; loadMore: () => Promise<unknown>;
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
    if (!node || !cursor) return;
    const selector = ".sidebar-chats-scroll, .sidebar-chat-group-scroll";
    let scrollingDown = false;
    let lastTop = node.scrollTop;
    const owns = (event: Event) => event.target instanceof Element && event.target.closest(selector) === node;
    const loadAtEnd = () => {
      if (!scrollingDown || node.closest("[inert]") || !hasScrollOverflow(node) || node.scrollTop + node.clientHeight < node.scrollHeight - 2) return;
      scrollingDown = false;
      void loadMore();
    };
    const onWheel = (event: WheelEvent) => {
      if (!owns(event)) return;
      scrollingDown = event.deltaY > 0 && !event.ctrlKey;
      loadAtEnd();
    };
    const onTouchMove = (event: TouchEvent) => { if (owns(event)) scrollingDown = true; };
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
    node.addEventListener("touchmove", onTouchMove, { passive: true });
    node.addEventListener("keydown", onKeyDown);
    node.addEventListener("pointerdown", clearIntent);
    node.addEventListener("scrollend", clearIntent);
    node.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      node.removeEventListener("wheel", onWheel);
      node.removeEventListener("touchmove", onTouchMove);
      node.removeEventListener("keydown", onKeyDown);
      node.removeEventListener("pointerdown", clearIntent);
      node.removeEventListener("scrollend", clearIntent);
      node.removeEventListener("scroll", onScroll);
    };
  }, [cursor, loadMore]);
  return { scroller, content, edges };
}

function revealInList(row: HTMLElement, list: HTMLElement) {
  const item = row.getBoundingClientRect(), bounds = list.getBoundingClientRect();
  if (item.top < bounds.top) list.scrollTop += item.top - bounds.top;
  else if (item.bottom > bounds.bottom) list.scrollTop += item.bottom - bounds.bottom;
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
  const pagingCursor = isLoadingMore ? null : nextCursor;
  const { scroller, content, edges } = useConversationScroll({ cursor: pagingCursor, loadMore: loadOlder });
  const lastFilledCursor = useRef<string | null>(null);
  useEffect(() => {
    const scroll = scroller.current;
    if (isLoading || !nextCursor || projects.length || !scroll || scroll.closest("[inert]") || lastFilledCursor.current === nextCursor) return;
    // A genuinely short initial page can fill the viewport. Observer and focus
    // changes while opening conversations do not start more reads.
    if (hasScrollOverflow(scroll) || Array.from(scroll.querySelectorAll(".sidebar-chat-group-scroll")).some(hasScrollOverflow)) return;
    lastFilledCursor.current = nextCursor;
    void loadOlder();
  }, [isLoading, nextCursor, projects.length, scroller, loadOlder]);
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
      const duration = Number.parseFloat(style.getPropertyValue("--dur-base"));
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
      if (list) revealInList(row, list);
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
    <ScrollableConversationRows cursor={pagingCursor} loadMore={loadOlder} folded={folded} ordinary={ordinary}>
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
      <div ref={scroller} className="sidebar-chats-scroll" data-edges={edges || undefined} tabIndex={edges ? 0 : undefined}>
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
          {nextCursor && <ConversationPageAction loading={isLoadingMore} onLoad={loadOlder} />}
        </div>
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
          {project && <PageIndicator project loading={loading && !folded} />}
          <span className={project ? "truncate" : undefined}>{label}</span>
          {!project && <ChevronDown aria-hidden="true" className="size-3" />}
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
  const cursor = page?.cursor ?? null;
  const loadMore = useCallback(() => loadProjectPage(workspaceId, cursor ?? undefined), [loadProjectPage, workspaceId, cursor]);
  useEffect(() => {
    if (!folded && !page) void loadProjectPage(workspaceId);
  }, [folded, page, loadProjectPage, workspaceId]);

  return <ScrollableConversationRows cursor={page?.loading || page?.error ? null : cursor} loadMore={loadMore} folded={folded}>
    {children}
    {(cursor || page?.error) && <ConversationPageAction loading={page?.loading} error={page?.error} onLoad={loadMore} />}
  </ScrollableConversationRows>;
}

function ConversationPageAction({ loading, error, onLoad }: { loading?: boolean; error?: string; onLoad: () => Promise<unknown> }) {
  const errorId = useId();
  return <div className="sidebar-chat-more">
    <button type="button" className="sidebar-chat-more-button" aria-disabled={loading || undefined}
      aria-describedby={error ? errorId : undefined} title={error} onClick={() => { if (!loading) void onLoad(); }}>
      <PageIndicator loading={loading} />
      {error ? t("ui.chat.chat-toolbar.retry") : t("sidebar.loadOlder")}
    </button>
    <span id={errorId} className="sr-only" role="status">{loading ? t("chat.conversations.loadingMore") : error}</span>
  </div>;
}

function PageIndicator({ loading, project = false }: { loading?: boolean; project?: boolean }) {
  return <span className="sidebar-page-indicator" data-loading={loading || undefined} aria-hidden="true">
    <ChevronDown className={project ? "sidebar-project-chevron size-3" : "size-3"} />
    {loading && <span className="sidebar-page-spinner"><Spinner className="size-3" /></span>}
  </span>;
}

function ScrollableConversationRows({ cursor, loadMore, folded, ordinary = false, children }: {
  cursor: string | null; loadMore: () => Promise<unknown>; folded: boolean; ordinary?: boolean; children: ReactNode;
}) {
  const { scroller, content, edges } = useConversationScroll({ cursor: folded ? null : cursor, loadMore });
  return <div ref={scroller} className="sidebar-chat-group-scroll" data-ordinary={ordinary || undefined} data-edges={edges || undefined} tabIndex={edges && !folded ? 0 : undefined}>
    <div ref={content}>{children}</div>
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
    try { store.update((await chatApi.renameConversation(chat.id, title)).data); } catch (cause) { failed(cause); }
  }
  async function setPinned(pinned: boolean) {
    try { store.update((await chatApi.setPinned(chat.id, pinned)).data); } catch (cause) { failed(cause); }
  }
  async function archive() {
    try {
      await chatApi.setArchived(chat.id, true);
      await removeRow();
      toast({ title: t("sidebar.archived"), description: t("sidebar.archivedHint") });
    } catch (cause) { failed(cause); }
  }
  async function remove() {
    if (!await confirm({ title: t("chat.delete.titleChat"), description: t("chat.delete.bodyChat"), action: t("chat.delete.confirm"), destructive: true })) return;
    try { await chatApi.deleteConversation(chat.id); await removeRow(); } catch (cause) { failed(cause); }
  }
  async function removeRow() {
    const item = row.current;
    const sameGroup = item?.closest("section");
    const next = [item?.nextElementSibling, item?.previousElementSibling].flatMap(sibling => sibling?.querySelector<HTMLButtonElement>(".sidebar-chat-open") ?? []);
    const groupButton = sameGroup?.querySelector<HTMLButtonElement>(".sidebar-project-toggle");
    const sidebar = item?.closest(".sidebar-chats");
    await store.remove(chat.id);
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
