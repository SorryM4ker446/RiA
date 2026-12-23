"use client";
import { useConversationStore } from "@/features/chat/conversation-store";
import { useLocale } from "@/lib/locale/client";

import { t, localizeMessage } from "@/lib/locale";

import { PageHeader } from "@/components/layout/page-header";
import { ListHead, ToolbarSearch } from "@/components/layout/page-toolbar";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { useRefreshOnReturn } from "@/lib/use-refresh-on-return";
import { useCallback, useEffect, useRef, useState } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";
import { useAwaitingFirstLoad } from "@/lib/use-awaiting-first-load";
import { Reveal } from "@/components/ui/reveal";
import { HelpTip } from "@/components/ui/help-tip";
import { useToast } from "@/components/ui/toast";
import { Select, SelectContent, SelectItem, SelectSeparator, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { LAST_ACTIVE_CHAT_STORAGE_KEY } from "@/features/chat/types";
import { ConversationRow } from "@/features/conversations/conversation-row";
import { conversationsApi, type Conversation, type Filters, type WorkspaceFilter } from "@/features/conversations/api-client";
import { workspacePathDetails } from "@/features/chat/workspace-labels";
const initialFilters: Filters = { q: "", tag: "", state: "active", workspace: "all" };
const sameFilters = (a: Filters, b: Filters) => a.q === b.q && a.tag === b.tag && a.state === b.state && a.workspace === b.workspace;
/** How long typing may pause before the list follows it. */
const FILTER_DELAY_MS = 300;
export default function ConversationsPage() {
  useLocale();
  const toast = useToast();
  const router = useRouter();
  const [draft, setDraft] = useState(initialFilters);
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
  const [error, setError] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const sequence = useRef({ version: 0 });
  const mutating = useRef(false);
  const { reload: reloadSidebar, remove, onRemoved, readVersion, workspaces } = useConversationStore();
  const seenSidebarRead = useRef(readVersion);
  const workspacePaths = workspacePathDetails(workspaces);

  const applyFilters = useCallback((next: Filters) => {
    if (sameFilters(requestedFilters.current, next)) return;
    // Invalidate outstanding pages at the moment the user changes the query.
    sequence.current.version++;
    requestedFilters.current = next;
    setSelected([]);
    setCursor(null);
    setLoading(true);
    setFilters(next);
  }, []);

  const load = useCallback(async (nextCursor?: string) => {
    const version = ++sequence.current.version;
    setLoading(true); setError("");
    try {
      const result = await conversationsApi.list(filters, nextCursor);
      if (version !== sequence.current.version) return;
      completedFilters.current = filters;
      setLoadedFilters(filters);
      setChats(previous => nextCursor ? [...previous, ...result.data.filter(chat => !previous.some(item => item.id === chat.id))] : result.data);
      // A reload replaces the rows, so the selection keeps only what is still listed: a deleted or
      // newly hidden conversation would otherwise stay selected and fail the next bulk delete.
      if (!nextCursor) setSelected(previous => previous.filter(id => result.data.some(chat => chat.id === id)));
      setCursor(result.pageInfo.nextCursor);
    } catch (cause) {
      if (version === sequence.current.version) {
        if (!nextCursor && !sameFilters(completedFilters.current, filters)) {
          setChats([]);
          setLoadedFilters(filters);
        }
        setError(cause instanceof Error ? cause.message : t("conversations.error.load"));
      }
    } finally { if (version === sequence.current.version) setLoading(false); }
  }, [filters]);
  useEffect(() => { const requests = sequence.current; void load(); return () => { requests.version++; }; }, [load]);
  // Typing filters the list once it pauses; Enter applies it at once.
  useEffect(() => {
    if (sameFilters(draft, filters)) return;
    const timer = window.setTimeout(() => applyFilters(draft), FILTER_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [draft, filters, applyFilters]);
  useEffect(() => onRemoved(id => {
    setChats(current => current.filter(chat => chat.id !== id));
    setSelected(current => current.filter(selectedId => selectedId !== id));
  }), [onRemoved]);
  useEffect(() => {
    if (seenSidebarRead.current === readVersion) return;
    const first = seenSidebarRead.current === 0;
    seenSidebarRead.current = readVersion;
    if (!first && !mutating.current) void load();
  }, [readVersion, load]);
  useEffect(() => {
    if (!readVersion || !draft.workspace.startsWith("id:") || workspaces.some(item => `id:${item.id}` === draft.workspace)) return;
    const next: Filters = { ...draft, workspace: "all" };
    applyFilters(next);
    // A revoked project can no longer be selected by this filter.
    setDraft(next);
  }, [workspaces, readVersion, draft, applyFilters]);
  // A scheduled review can add a conversation while this page is open, so the
  // list is read again — silently, keeping its rows — whenever the window comes
  // back into view, instead of offering a refresh button.
  useRefreshOnReturn(() => { if (!mutating.current) void load(); });

  function submitFilters() {
    if (sameFilters(requestedFilters.current, draft)) void load();
    else applyFilters(draft);
  }
  function resetFilters() {
    setDraft(initialFilters);
    applyFilters(initialFilters);
  }

  async function act(action: () => Promise<void>) {
    if (mutating.current) return false;
    mutating.current = true; setBusy(true); setError("");
    // The sidebar lists the same conversations: it reads them again after each change here.
    try { await action(); void reloadSidebar(); return true; }
    catch (cause) { setError(cause instanceof Error ? cause.message : t("conversations.error.act")); return false; }
    finally { mutating.current = false; setBusy(false); }
  }
  function forgetActive(ids: string[]) {
    const active = window.localStorage.getItem(LAST_ACTIVE_CHAT_STORAGE_KEY);
    if (active && ids.includes(active)) window.localStorage.removeItem(LAST_ACTIVE_CHAT_STORAGE_KEY);
  }
  async function update(chat: Conversation, value: { pinned?: boolean; archived?: boolean; tags?: string[] }) {
    // A pin shows at once, and is put back if the save is refused (the error stays on screen).
    if (value.pinned !== undefined) setChats(previous => previous.map(item => item.id === chat.id ? { ...item, pinned: value.pinned! } : item));
    const saved = await act(async () => {
      await conversationsApi.update(chat.id, value);
      if (value.archived) forgetActive([chat.id]);
      toast(t("conversations.notice.updated")); await load();
    });
    if (!saved && value.pinned !== undefined) setChats(previous => previous.map(item => item.id === chat.id ? { ...item, pinned: chat.pinned } : item));
    return saved;
  }
  function open(chat: Conversation) {
    void act(async () => {
      if (chat.archived) await conversationsApi.update(chat.id, { archived: false });
      window.localStorage.setItem(LAST_ACTIVE_CHAT_STORAGE_KEY, chat.id);
      router.push("/chat");
    });
  }
  // The search field is disabled until React commits the end of the mutation.
  const focusAfterDelete = useRef(false);
  useEffect(() => {
    if (busy || !focusAfterDelete.current) return;
    focusAfterDelete.current = false;
    if (document.activeElement === document.body || document.activeElement?.closest(".selection-bar, dialog")) {
      document.getElementById("conversation-search")?.focus({ preventScroll: true });
    }
  }, [busy]);
  function removeSelected() {
    const ids = [...selected];
    dialog.current?.close();
    void act(async () => {
      const result = await conversationsApi.delete(ids);
      forgetActive(ids);
      await remove(ids);
      await load();
      toast(`${t("conversations.notice.deletedBefore")} ${result.data.deletedCount} ${t("conversations.notice.deletedAfter")}`);
      focusAfterDelete.current = true;
    });
  }
  const disabled = loading || busy;
  const changing = loading && !sameFilters(loadedFilters, filters);
  const firstPage = chats.slice(0, 50).map(chat => chat.id);
  const filtered = !sameFilters(draft, initialFilters);
  const columns = { "--cols": "16px minmax(0, 1fr) minmax(0, 8rem) 3.5rem 5.5rem 4.5rem", "--cols-narrow": "16px minmax(0, 1fr) 4rem 4.5rem" } as React.CSSProperties;
  return <main className="mx-auto flex w-full max-w-5xl flex-col gap-5">
    <PageHeader title={t("conversations.title")} description={t("conversations.description")} actions={<HelpTip label={t("conversations.helpLabel")}>{t("conversations.footnote")}</HelpTip>} />
    {/* Text filters apply as typing pauses. Selects apply immediately. */}
    {/* Two text fields and no submit button: the browser would not submit on Enter by itself. */}
    <form onSubmit={event => { event.preventDefault(); submitFilters(); }} onKeyDown={event => { if (event.key === "Enter" && event.target instanceof HTMLInputElement) { event.preventDefault(); submitFilters(); } }}>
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
    <Reveal className="-mt-5">{error ? <p role="alert" className="mt-5 rounded-lg bg-destructive/5 p-3 text-sm text-destructive shadow-hairline">{localizeMessage(error)}</p> : null}</Reveal>
    {/* Bulk actions exist only while something is selected. */}
    <Reveal className="-mt-5">{selected.length ? <div className="selection-bar mt-5">
      <span className="mr-auto text-xs text-muted-foreground" aria-live="polite">{`${t("conversations.counts.selected")} ${selected.length} / 50`}</span>
      <Button variant="ghost" size="sm" disabled={disabled} onClick={() => setSelected([])}>{t("conversations.clearSelection")}</Button>
      <Button variant="ghost" size="sm" className="text-destructive hover:bg-destructive/10" disabled={disabled} onClick={() => dialog.current?.showModal()}>{t("conversations.deleteSelected")}</Button>
    </div> : null}</Reveal>
    <div className={chats.length ? "item-list conversation-results" : "flex flex-col"} style={columns} aria-busy={disabled} data-changing={changing || undefined}>
      {chats.length ? <ListHead lead={<input type="checkbox" className="size-3.5 shrink-0 accent-foreground" aria-label={t("conversations.selectFirst50")} disabled={disabled}
        checked={selected.length > 0 && firstPage.every(id => selected.includes(id))}
        ref={node => { if (node) node.indeterminate = selected.length > 0 && !firstPage.every(id => selected.includes(id)); }}
        onChange={() => setSelected(selected.length ? [] : firstPage)} />}><span>{t("ui.columns.title")}</span><span className="col-optional">{t("ui.columns.tags")}</span><span className="col-end col-optional">{t("ui.columns.messages")}</span><span className="col-end">{t("ui.columns.updated")}</span><span /></ListHead> : null}
      {chats.map(chat => <ConversationRow key={chat.id} chat={chat} selected={selected.includes(chat.id)} disabled={disabled} selectionFull={selected.length >= 50}
        select={() => setSelected(previous => previous.includes(chat.id) ? previous.filter(id => id !== chat.id) : [...previous, chat.id])}
        open={() => open(chat)} update={value => update(chat, value)}
        download={format => { void act(async () => { await conversationsApi.download(chat.id, format); toast(t("conversations.notice.exported")); }); }} />)}
      {/* One sentence and the one thing to do next. */}
      {!chats.length && !awaitingFirstChatLoad && !error && <div className="empty-state flex flex-wrap items-center gap-x-3 gap-y-2">
        <span>{t(filtered ? "conversations.empty" : "conversations.emptyNone")}</span>
        {filtered
          ? <Button type="button" size="sm" variant="outline" onClick={resetFilters}>{t("conversations.filter.reset")}</Button>
          : <Button asChild size="sm" variant="outline"><Link href="/chat">{t("conversations.startChat")}</Link></Button>}
      </div>}
      {awaitingFirstChatLoad && <div role="status" aria-label={t("conversations.loading")} className="flex flex-col gap-2">{[0,1,2].map(key => <Skeleton key={key} className="h-20 rounded-xl" />)}</div>}
    </div>
    {cursor && <Button variant="ghost" className="self-center" disabled={disabled} onClick={() => void load(cursor)}>{t("conversations.loadMore")}</Button>}
    <dialog ref={dialog} aria-labelledby="delete-title" aria-describedby="delete-description" className="max-h-[80vh] w-[min(32rem,90vw)] overflow-y-auto rounded-lg bg-background p-6 text-foreground shadow-pop backdrop:bg-foreground/30">
      <h2 id="delete-title" className="text-lg font-semibold tracking-title">{`${t("conversations.deleteDialog.titleBefore")} ${selected.length} ${t("conversations.deleteDialog.titleAfter")}`}</h2>
      <p id="delete-description" className="mt-2 text-sm text-muted-foreground">{t("conversations.deleteDialog.description")}</p>
      <ul className="my-4 max-h-48 list-inside list-disc space-y-1 overflow-y-auto text-sm">{chats.filter(chat => selected.includes(chat.id)).map(chat => <li key={chat.id} className="break-words">{chat.title}</li>)}</ul>
      <div className="flex justify-end gap-2"><Button variant="outline" autoFocus onClick={() => dialog.current?.close()}>{t("conversations.deleteDialog.cancel")}</Button><Button variant="destructive" disabled={busy || !selected.length} onClick={removeSelected}>{t("conversations.deleteDialog.confirm")}</Button></div>
    </dialog>
  </main>;
}
