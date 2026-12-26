"use client";
import { useConversationStore } from "@/features/chat/conversation-store";
import { useLocale } from "@/lib/locale/client";

import { t, localizeMessage } from "@/lib/locale";

import { PageHeader } from "@/components/layout/page-header";
import { ListHead, ToolbarSearch } from "@/components/layout/page-toolbar";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { useRefreshOnReturn } from "@/lib/use-refresh-on-return";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";
import { useAwaitingFirstLoad } from "@/lib/use-awaiting-first-load";
import { Reveal } from "@/components/ui/reveal";
import { HelpTip } from "@/components/ui/help-tip";
import { useToast } from "@/components/ui/toast";
import { Select, SelectContent, SelectItem, SelectSeparator, SelectTrigger, SelectValue } from "@/components/ui/select";
import { lastActiveChatKey } from "@/features/chat/open-conversation";
import { ConversationRows, SELECTION_LIMIT } from "@/features/conversations/conversation-row";
import { conversationsApi, type Conversation, type Filters, type WorkspaceFilter } from "@/features/conversations/api-client";
import { workspacePathDetails } from "@/features/chat/workspace-labels";
const initialFilters: Filters = { q: "", tag: "", state: "active", workspace: "all" };
const sameFilters = (a: Filters, b: Filters) => a.q === b.q && a.tag === b.tag && a.state === b.state && a.workspace === b.workspace;
/** How long typing may pause before the list follows it. */
const FILTER_DELAY_MS = 300;
function sameTargets(before: Conversation[], after: Conversation[]) {
  return before.length === after.length && before.every(({ id, title }, i) => id === after[i].id && title === after[i].title);
}
export default function ConversationsPage() {
  useLocale();
  const toast = useToast();
  const router = useRouter();
  const [draft, setDraft] = useState(initialFilters);
  const [composing, setComposing] = useState(false);
  const [filters, setFilters] = useState(initialFilters);
  const requestedFilters = useRef(initialFilters);
  const completedFilters = useRef(initialFilters);
  const [loadedFilters, setLoadedFilters] = useState(initialFilters);
  const [chats, setChats] = useState<Conversation[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  // The filters are the query: re-running them is silent, changing them earns a
  // first paint again.
  const awaitingFirstChatLoad = useAwaitingFirstLoad(loading, JSON.stringify(filters));
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");
  const error = [actionError, loadError].filter(Boolean).map(message => localizeMessage(message)).join(" ");
  const dialog = useRef<HTMLDialogElement>(null);
  const confirmation = useRef<Conversation[]>([]);
  const sequence = useRef({ version: 0 });
  const mutating = useRef(false);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const { reload: reloadSidebar, remove, onRemoved, lastRead, workspaces, activeId, selectedId } = useConversationStore();
  const include = activeId ?? selectedId;
  const seenSidebarRead = useRef(lastRead.version);
  const workspacePaths = useMemo(() => workspacePathDetails(workspaces), [workspaces]);

  const applyFilters = useCallback((next: Filters) => {
    if (sameFilters(requestedFilters.current, next)) return;
    // Invalidate outstanding pages at the moment the user changes the query.
    sequence.current.version++;
    requestedFilters.current = next;
    setActionError("");
    setSelected([]);
    setCursor(null);
    setLoading(true);
    setFilters(next);
  }, []);

  const load = useCallback(async (nextCursor?: string) => {
    // A save may finish after a newer query has been applied.
    const query = requestedFilters.current;
    const version = ++sequence.current.version;
    setLoading(true); setLoadError("");
    try {
      const result = await conversationsApi.list(query, nextCursor);
      if (version !== sequence.current.version) return;
      completedFilters.current = query;
      setLoadedFilters(query);
      setChats(previous => {
        if (!nextCursor) return result.data;
        const known = new Set(previous.map(chat => chat.id));
        return [...previous, ...result.data.filter(chat => !known.has(chat.id))];
      });
      // A reload replaces the rows, so the selection keeps only what is still listed: a deleted or
      // newly hidden conversation would otherwise stay selected and fail the next bulk delete.
      if (!nextCursor) setSelected(previous => previous.filter(id => result.data.some(chat => chat.id === id)));
      setCursor(result.pageInfo.nextCursor);
    } catch (cause) {
      if (version === sequence.current.version) {
        if (!nextCursor && !sameFilters(completedFilters.current, query)) {
          setChats([]);
          setLoadedFilters(query);
        }
        setLoadError(cause instanceof Error ? cause.message : t("conversations.error.load"));
      }
    } finally { if (version === sequence.current.version) setLoading(false); }
  }, []);
  useEffect(() => { const requests = sequence.current; void load(); return () => { requests.version++; }; }, [load, filters]);
  // Typing filters the list once it pauses; Enter applies it at once.
  useEffect(() => {
    if (composing || sameFilters(draft, filters)) return;
    const timer = window.setTimeout(() => applyFilters(draft), FILTER_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [draft, filters, applyFilters, composing]);
  useEffect(() => onRemoved((id, _remaining, _removed, archived) => {
    if (archived && requestedFilters.current.state !== "active") return;
    setChats(current => current.filter(chat => chat.id !== id));
    setSelected(current => current.filter(selectedId => selectedId !== id));
  }), [onRemoved]);
  // Read independently of the sidebar on return. A slower sidebar response
  // must not reset pages loaded since this refresh.
  useRefreshOnReturn(() => { void load(); });
  useEffect(() => {
    const query = requestedFilters.current;
    if (lastRead.version && query.workspace.startsWith("id:") && !workspaces.some(item => `id:${item.id}` === query.workspace)) {
      // Revoke only the workspace. Unfinished input still belongs to the editor.
      seenSidebarRead.current = lastRead.version;
      applyFilters({ ...query, workspace: "all" });
      setDraft(current => ({ ...current, workspace: "all" }));
      return;
    }
    // Keep a newer external read pending until the local save and its own
    // first-page refresh have finished.
    if (busy || seenSidebarRead.current >= lastRead.version) return;
    seenSidebarRead.current = lastRead.version;
    if (lastRead.source === "change") void load();
  }, [workspaces, lastRead, busy, load, applyFilters]);

  function submitFilters() {
    if (sameFilters(requestedFilters.current, draft)) void load();
    else applyFilters(draft);
  }
  function resetFilters() {
    setDraft(initialFilters);
    applyFilters(initialFilters);
  }

  const act = useCallback(async (action: () => Promise<void>) => {
    if (mutating.current) return false;
    mutating.current = true; setBusy(true); setActionError("");
    try { await action(); return true; }
    catch (cause) { setActionError(cause instanceof Error ? cause.message : t("conversations.error.act")); return false; }
    finally { mutating.current = false; setBusy(false); }
  }, []);
  const refreshAfterWrite = useCallback(async (removed: string[] = []) => {
    if (!mounted.current) {
      void reloadSidebar({ background: true });
      return;
    }
    // A removed sidebar selection is no longer an active chat to retain.
    // Rechecking it could remove a valid archived row from the All results.
    const keep = include && !removed.includes(include) ? include : null;
    // React can deliver the sidebar read after the user has loaded another
    // page. Its result belongs to this refresh, even if the sidebar was slower.
    const [sidebar] = await Promise.all([reloadSidebar({ include: keep }), load()]);
    if (sidebar.status === "read") seenSidebarRead.current = Math.max(seenSidebarRead.current, sidebar.version);
  }, [reloadSidebar, include, load]);
  const update = useCallback(async (chat: Conversation, value: { pinned?: boolean; archived?: boolean; tags?: string[] }) => {
    if (mutating.current) return false;
    // A pin shows at once, and is put back if the save is refused (the error stays on screen).
    const optimistic = value.pinned === undefined ? null : { ...chat, pinned: value.pinned };
    if (optimistic) setChats(previous => previous.map(item => item === chat ? optimistic : item));
    const saved = await act(async () => {
      const save = () => conversationsApi.update(chat.id, value);
      if (value.archived) await remove(chat.id, save);
      else await save();
      toast(t("conversations.notice.updated")); await refreshAfterWrite(value.archived ? [chat.id] : []);
    });
    if (!saved && optimistic) setChats(previous => previous.map(item => item === optimistic ? chat : item));
    return saved;
  }, [act, refreshAfterWrite, remove, toast]);
  const open = useCallback((chat: Conversation) => {
    void act(async () => {
      if (chat.archived) await conversationsApi.update(chat.id, { archived: false });
      if (!mounted.current) {
        void reloadSidebar({ background: true });
        return;
      }
      window.localStorage.setItem(lastActiveChatKey(), chat.id);
      router.push("/chat");
      void reloadSidebar({ include: chat.id });
    });
  }, [act, reloadSidebar, router]);
  const download = useCallback((id: string, format: "markdown" | "json") => {
    void act(async () => { await conversationsApi.download(id, format); toast(t("conversations.notice.exported")); });
  }, [act, toast]);
  const select = useCallback((id: string) => {
    setSelected(previous => {
      if (previous.includes(id)) return previous.filter(item => item !== id);
      return previous.length < SELECTION_LIMIT ? [...previous, id] : previous;
    });
  }, []);
  // The search field is disabled until React commits the end of the mutation.
  const focusAfterDelete = useRef(false);
  useEffect(() => {
    if (busy || !focusAfterDelete.current) return;
    focusAfterDelete.current = false;
    if (document.activeElement === document.body || document.activeElement?.closest(".selection-bar, dialog")) {
      document.getElementById("conversation-search")?.focus({ preventScroll: true });
    }
  }, [busy]);
  const disabled = loading || busy;
  const pending = composing || !sameFilters(draft, filters);
  const targets = useMemo(() => {
    if (!selected.length) return [];
    const ids = new Set(selected);
    return chats.filter(chat => ids.has(chat.id));
  }, [chats, selected]);
  // A page refresh can remove, rename or reorder rows while the dialog is open.
  useLayoutEffect(() => {
    if (dialog.current?.open && (pending || !sameTargets(confirmation.current, targets))) dialog.current.close();
  }, [pending, targets]);
  function removeSelected() {
    if (disabled || pending || !targets.length || !sameTargets(confirmation.current, targets)) return;
    const ids = targets.map(chat => chat.id);
    dialog.current?.close();
    void act(async () => {
      const result = await remove(ids, () => conversationsApi.delete(ids));
      await refreshAfterWrite(ids);
      toast(`${t("conversations.notice.deletedBefore")} ${result.data.deletedCount} ${t("conversations.notice.deletedAfter")}`);
      focusAfterDelete.current = true;
    });
  }
  const changing = loading && !sameFilters(loadedFilters, filters);
  const firstPage = useMemo(() => chats.slice(0, SELECTION_LIMIT).map(chat => chat.id), [chats]);
  const allSelected = selected.length > 0 && firstPage.every(id => selected.includes(id));
  const filtered = !sameFilters(draft, initialFilters);
  const columns = { "--cols": "16px minmax(0, 1fr) minmax(0, 8rem) 3.5rem 5.5rem 4.5rem", "--cols-narrow": "16px minmax(0, 1fr) 4rem 4.5rem" } as React.CSSProperties;
  return <main className="mx-auto flex w-full max-w-5xl flex-col gap-5">
    <PageHeader title={t("conversations.title")} description={t("conversations.description")} actions={<HelpTip label={t("conversations.helpLabel")}>{t("conversations.footnote")}</HelpTip>} />
    {/* Text filters apply as typing pauses. Selects apply immediately. */}
    {/* Two text fields and no submit button: the browser would not submit on Enter by itself. */}
    <form onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
      onSubmit={event => { event.preventDefault(); if (!composing) submitFilters(); }}
      onKeyDown={event => {
        if (event.key !== "Enter" || !(event.target instanceof HTMLInputElement)) return;
        if (composing || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        event.preventDefault();
        submitFilters();
      }}>
      <fieldset disabled={busy} className="conversation-filters page-toolbar min-w-0">
        <ToolbarSearch id="conversation-search" aria-label={t("conversations.filter.searchLabel")} value={draft.q} maxLength={200} placeholder={t("ui.conversations.searchTitlesOrMessageText")} onChange={event => setDraft({ ...draft, q: event.target.value })} />
        <input id="conversation-tag" className="toolbar-chip-input" aria-label={t("conversations.filter.tagLabel")} value={draft.tag} maxLength={32} placeholder={t("ui.conversations.filterTags")} onChange={event => setDraft({ ...draft, tag: event.target.value })} />
        <Select onValueChange={value => { const next = { ...draft, state: value as Filters["state"] }; setDraft(next); applyFilters(next); }} value={draft.state}>
          <SelectTrigger id="conversation-state" variant="chip" className="w-36" aria-label={t("conversations.filter.stateLabel")}><span className="mr-1.5 text-muted-foreground">{t("ui.columns.status")}</span><SelectValue className="inline" /></SelectTrigger>
          <SelectContent>
            <SelectItem value="active">{t("conversations.filter.stateActive")}</SelectItem>
            <SelectItem value="archived">{t("conversations.filter.stateArchived")}</SelectItem>
            <SelectItem value="all">{t("conversations.filter.stateAll")}</SelectItem>
          </SelectContent>
        </Select>
        <Select value={draft.workspace} onValueChange={value => {
          const next = { ...draft, workspace: value as WorkspaceFilter };
          setDraft(next);
          applyFilters(next);
        }}>
          <SelectTrigger id="conversation-workspace" variant="chip" className="w-36" aria-label={t("conversations.filter.workspaceLabel")}
            title={workspaces.find(workspace => `id:${workspace.id}` === draft.workspace)?.realPath}>
            <span className="mr-1.5 text-muted-foreground">{t("ui.chat.workspace.label")}</span><SelectValue className="inline">
              {draft.workspace === "all" ? t("conversations.filter.stateAll") : undefined}
            </SelectValue>
          </SelectTrigger>
          <SelectContent align="end" className="conversation-workspace-options">
            <SelectItem value="all">{t("conversations.filter.workspaceAll")}</SelectItem>
            {workspaces.length > 0 && <SelectSeparator />}
            {workspaces.map(workspace => <SelectItem key={workspace.id} value={`id:${workspace.id}`}
              description={workspacePaths.get(workspace.id)} title={workspace.realPath}>{workspace.label}</SelectItem>)}
            <SelectSeparator />
            <SelectItem value="none">{t("conversations.filter.workspaceNone")}</SelectItem>
          </SelectContent>
        </Select>
        {/* Always laid out, shown only while something is filtered, so the search box never changes width. */}
        <Button type="button" size="sm" variant="ghost" className={filtered ? "text-muted-foreground" : "invisible"} aria-hidden={!filtered || undefined} tabIndex={filtered ? undefined : -1} onClick={resetFilters}>{t("conversations.filter.reset")}</Button>
      </fieldset>
    </form>
    <Reveal className="-mt-5">{error ? <p role="alert" className="mt-5 rounded-lg bg-destructive/5 p-3 text-sm text-destructive shadow-hairline">{error}</p> : null}</Reveal>
    {/* Bulk actions exist only while something is selected. */}
    <Reveal className="-mt-5">{selected.length ? <div className="selection-bar mt-5">
      <span className="mr-auto text-xs text-muted-foreground" aria-live="polite">{`${t("conversations.counts.selected")} ${selected.length} / ${SELECTION_LIMIT}`}</span>
      <Button variant="ghost" size="sm" disabled={disabled} onClick={() => setSelected([])}>{t("conversations.clearSelection")}</Button>
      <Button variant="ghost" size="sm" className="text-destructive hover:bg-destructive/10" disabled={disabled || pending} onClick={() => {
        confirmation.current = targets;
        dialog.current?.showModal();
      }}>{t("conversations.deleteSelected")}</Button>
    </div> : null}</Reveal>
    <div className={chats.length ? "item-list conversation-results" : "flex flex-col"} style={columns} aria-busy={disabled} data-changing={changing || undefined}>
      {chats.length ? <ListHead lead={<input type="checkbox" className="size-3.5 shrink-0 accent-foreground" aria-label={t("conversations.selectFirst50")} disabled={disabled}
        checked={allSelected}
        ref={node => { if (node) node.indeterminate = selected.length > 0 && !allSelected; }}
        onChange={() => setSelected(selected.length ? [] : firstPage)} />}><span>{t("ui.columns.title")}</span><span className="col-optional">{t("ui.columns.tags")}</span><span className="col-end col-optional">{t("ui.columns.messages")}</span><span className="col-end">{t("ui.columns.updated")}</span><span /></ListHead> : null}
      {chats.length > 0 && <ConversationRows chats={chats} selected={selected} disabled={disabled}
        select={select} open={open} update={update} download={download} />}
      {/* One sentence and the one thing to do next. */}
      {!chats.length && !awaitingFirstChatLoad && !error && <div className="empty-state flex flex-wrap items-center gap-x-3 gap-y-2">
        <span>{t(filtered ? "conversations.empty" : "conversations.emptyNone")}</span>
        {filtered
          ? <Button type="button" size="sm" variant="outline" onClick={resetFilters}>{t("conversations.filter.reset")}</Button>
          : <Button asChild size="sm" variant="outline"><Link href="/chat">{t("conversations.startChat")}</Link></Button>}
      </div>}
      {awaitingFirstChatLoad && <div role="status" aria-label={t("conversations.loading")} className="flex flex-col gap-2">{[0,1,2].map(key => <Skeleton key={key} className="h-20 rounded-xl" />)}</div>}
    </div>
    {cursor && <Button variant="ghost" className="self-center" disabled={disabled || pending} onClick={() => void load(cursor)}>{t("conversations.loadMore")}</Button>}
    <dialog ref={dialog} aria-labelledby="delete-title" aria-describedby="delete-description" className="max-h-[80vh] w-[min(32rem,90vw)] overflow-y-auto rounded-lg bg-background p-6 text-foreground shadow-pop backdrop:bg-foreground/30">
      <h2 id="delete-title" className="text-lg font-semibold tracking-title">{`${t("conversations.deleteDialog.titleBefore")} ${selected.length} ${t("conversations.deleteDialog.titleAfter")}`}</h2>
      <p id="delete-description" className="mt-2 text-sm text-muted-foreground">{t("conversations.deleteDialog.description")}</p>
      <ul className="my-4 max-h-48 list-inside list-disc space-y-1 overflow-y-auto text-sm">{targets.map(chat => <li key={chat.id} className="break-words">{chat.title}</li>)}</ul>
      <div className="flex justify-end gap-2"><Button variant="outline" autoFocus onClick={() => dialog.current?.close()}>{t("conversations.deleteDialog.cancel")}</Button><Button variant="destructive" disabled={disabled || pending || !targets.length} onClick={removeSelected}>{t("conversations.deleteDialog.confirm")}</Button></div>
    </dialog>
  </main>;
}
