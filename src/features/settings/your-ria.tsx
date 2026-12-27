"use client";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";
import { CircleCheck, FileText, Pencil, RotateCw, Sparkles, Trash2, X } from "lucide-react";
import { PageHeader } from "@/components/layout/page-header";
import { Spinner } from "@/components/ui/spinner";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { SettingsSection } from "@/features/settings/settings-section";
import { useSettingsDirty } from "@/features/settings/settings-context";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/components/ui/toast";
import { getApiErrorMessage } from "@/lib/api-error-message";
import { formatDateTime, localizeMessage, t, tf, type MessageKey } from "@/lib/locale";
import { workspaceFetch } from "@/lib/workspace-client";
import { useLocale } from "@/lib/locale/client";
import { animateRemoval, removalKey } from "@/lib/ui/removal";

type Note = { line: number; text: string };
type Topic = { id: string; title: string; summary: string; updatedAt: string; notes: Note[] };
type MemoryView = { content: string; revision: number; updatedAt: string | null; topics: Topic[]; unsorted: Note[]; settled: boolean; organizing: boolean; capacity?: { notes: number; maxNotes: number; full: boolean } };
type Screen = { name: "home" } | { name: "memory" } | { name: "topic"; id: string } | { name: "source" };

const ENDPOINT = "/api/memory/document";
/** Notes come and go while topics are written, so looking for changes stays this unhurried. */
const ORGANIZING_CHECK_MS = 3_000;
const UNSORTED = "unsorted";
const WHOLE_DOCUMENT = "memory-document";
const topicKey = (id: string) => `memory-topic:${id}`;
const shortDate = (value: string) => formatDateTime(value, { month: "short", day: "numeric" });
const fullDate = (value: string) => formatDateTime(value, { year: "numeric", month: "short", day: "numeric" });

function sameDocument(a: MemoryView, b: MemoryView) {
  return a.revision === b.revision && a.content === b.content;
}

// A successful edit can arrive after the server has moved these notes elsewhere.
// Keep the reader's grouping, using only lines from the acknowledged document.
function afterNoteChange(view: MemoryView, next: MemoryView, change: "edit" | { removed: number }): MemoryView {
  if (sameDocument(view, next)) return view;
  if (next.revision !== view.revision + 1) return next;
  const removed = change === "edit" ? undefined : change.removed;
  const lines = new Map([...next.topics.flatMap(topic => topic.notes), ...next.unsorted].map(note => [note.line, note]));
  const update = (notes: Note[]) => notes.flatMap(({ line }) => {
    if (line === removed) return [];
    return lines.get(removed && line > removed ? line - 1 : line) ?? [];
  });
  const topics = view.topics.flatMap(topic => {
    const notes = update(topic.notes);
    const unchanged = notes.length === topic.notes.length && notes.every((note, i) => note.text === topic.notes[i].text);
    return notes.length ? [{ ...topic, title: unchanged ? topic.title : "", notes, summary: unchanged ? topic.summary : "" }] : [];
  });
  const unsorted = update(view.unsorted);
  if (topics.reduce((count, topic) => count + topic.notes.length, unsorted.length) !== lines.size) return next;
  return { ...next, topics, unsorted };
}

/** Line numbers shift whenever a note goes, so a row is known by what it says, and the rows that stay keep their place. */
function withRowKeys(notes: Note[]) {
  const seen = new Map<string, number>();
  return notes.map(note => {
    const repeat = seen.get(note.text) ?? 0;
    seen.set(note.text, repeat + 1);
    return { ...note, rowKey: `memory-note:${repeat}:${note.text}` };
  });
}

function scrollParent(element: HTMLElement) {
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(parent).overflowY)) return parent;
  }
  return null;
}

/**
 * What RiA has come to know about you. MEMORY.md is what the model keeps and reads; the
 * topics are the same notes, sorted by the model for a person to look through.
 */
export function YourRia({ active, attempted }: { active: boolean; attempted: RefObject<number | null> }) {
  useLocale();
  const confirm = useConfirm();
  const toast = useToast();
  const [latest, setLatest] = useState<MemoryView | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  // Sorting only changes the presentation. Adopt it on navigation or explicit
  // request, but never hold back a change to the document behind the lines.
  const [reading, setReading] = useState<MemoryView | null>(null);
  const receive = useCallback((data: MemoryView) => {
    if (data.organizing) attempted.current = Math.max(attempted.current ?? 0, data.revision);
    setLatest(data);
    setReading(current => current && !sameDocument(current, data) ? data : current);
    setLoadFailed(false);
  }, [attempted]);
  const [editing, setEditing] = useState<MemoryView | null>(null);
  const finishEdit = useCallback(() => setEditing(null), []);
  const view = editing ?? reading ?? latest;
  const regrouped = useMemo(() => !!view && !!latest && view !== latest && sameDocument(view, latest)
    && JSON.stringify(view.topics) !== JSON.stringify(latest.topics), [view, latest]);
  const [busy, setBusy] = useState(false);
  useSettingsDirty(!!editing, busy);
  const [screen, setScreen] = useState<Screen>({ name: "home" });
  // "enter" until the reader moves between its screens: arriving at the section is the settings window's motion, shared by every section.
  const [direction, setDirection] = useState<"enter" | "forward" | "back">("enter");
  const root = useRef<HTMLDivElement>(null);
  const changing = useRef(false);
  const lastRead = useRef(0);
  const [sortPhase, setSortPhase] = useState<"checking" | "starting" | null>(null);
  const visit = useRef(0);
  useLayoutEffect(() => () => { visit.current++; }, [active]);
  useLayoutEffect(() => () => { lastRead.current++; }, []);

  /** Only the latest read counts, and none that was overtaken by a change made since. */
  const load = useCallback(async (check = false) => {
    const read = ++lastRead.current;
    setSortPhase(check ? "checking" : null);
    const body = await workspaceFetch(ENDPOINT, { cache: "no-store" })
      .then(response => response.ok ? response.json() : null).catch(() => null);
    if (read !== lastRead.current) return;
    const data: MemoryView | undefined = body?.data;
    if (!data) { setSortPhase(null); setLoadFailed(true); return; }
    receive(data);
    return data;
  }, [receive]);
  useEffect(() => { void load(); }, [load]);

  const organizing = !!latest?.organizing;
  useEffect(() => {
    if (!active || !latest?.organizing || busy || loadFailed) return;
    const timer = setTimeout(() => { if (!changing.current) void load(); }, ORGANIZING_CHECK_MS);
    return () => clearTimeout(timer);
  }, [active, latest, busy, loadFailed, load]);

  // Entering Manage checks the latest revision even when the overview was
  // already open during an extraction. Reads and polling never start a call.
  async function sort(retry = false) {
    if (!view || sortPhase === "starting" || organizing || changing.current) return;
    const opening = visit.current;
    const current = retry ? latest : await load(true);
    if (!current) return;
    if (opening !== visit.current || current.settled || current.organizing || (!retry && attempted.current === current.revision)) {
      setSortPhase(null);
      return;
    }
    attempted.current = Math.max(attempted.current ?? 0, current.revision);
    setSortPhase("starting");
    const read = ++lastRead.current;
    const body = await workspaceFetch(`${ENDPOINT}?revision=${current.revision}`, { method: "POST" })
      .then(response => response.ok ? response.json() : null).catch(() => null);
    if (read !== lastRead.current) return;
    setSortPhase(null);
    if (!body?.data) {
      if (opening === visit.current) toast({ title: t("settings.yourRia.memory.organizeFailed"), tone: "error" });
      return;
    }
    receive(body.data);
  }

  /** The server decides first; only a change it accepted reaches the screen. */
  async function change(request: () => Promise<Response>, options: { done: MessageKey; failed: MessageKey; removing?: string; note?: "edit" | { removed: number } }) {
    if (!view || changing.current) return false;
    changing.current = true; setBusy(true);
    lastRead.current++;
    setSortPhase(null);
    try {
      const response = await request();
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        toast({ title: t(options.failed), description: localizeMessage(getApiErrorMessage(body, t("settings.yourRia.memory.changed"))), tone: "error" });
        await load();
        return false;
      }
      toast(t(options.done));
      const commit = () => flushSync(() => {
        setEditing(null);
        receive(body.data);
        if (options.note) setReading(afterNoteChange(view, body.data, options.note));
      });
      if (options.removing) await animateRemoval(options.removing, commit); else commit();
      return true;
    } catch { toast({ title: t(options.failed), tone: "error" }); return false; }
    finally { changing.current = false; setBusy(false); }
  }

  const deleteLines = (lines: number[], options: { done: MessageKey; removing: string; note?: { removed: number } }) => change(
    () => workspaceFetch(`${ENDPOINT}?revision=${view!.revision}&lines=${lines.join(",")}`, { method: "DELETE" }),
    { ...options, failed: "settings.yourRia.memory.failed" },
  );
  const saveNote = (line: number, text: string) => change(
    () => workspaceFetch(ENDPOINT, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ revision: view!.revision, line, text }) }),
    { done: "settings.yourRia.memory.saved", failed: "settings.yourRia.memory.saveFailed", note: "edit" },
  );
  async function deleteTopic(topic: Topic) {
    if (await confirm({ title: tf("settings.yourRia.memory.confirmTopicTitle", { title: topic.title }), description: tf("settings.yourRia.memory.confirmTopicDescription", { count: topic.notes.length }), action: t("settings.yourRia.memory.delete"), destructive: true }))
      await deleteLines(topic.notes.map(note => note.line), { done: "settings.yourRia.memory.topicDeleted", removing: topicKey(topic.id) });
  }
  async function deleteAll() {
    if (await confirm({ title: t("settings.yourRia.memory.confirmTitle"), description: t("settings.yourRia.memory.confirmDescription"), action: t("settings.yourRia.memory.deleteAll"), destructive: true }))
      await change(() => workspaceFetch(`${ENDPOINT}?revision=${view!.revision}`, { method: "DELETE" }), { done: "settings.yourRia.memory.allDeleted", failed: "settings.yourRia.memory.failed", removing: WHOLE_DOCUMENT });
  }

  const topics = (view?.topics ?? []).map((topic, index) => topic.title ? topic : {
    ...topic, title: tf("settings.yourRia.memory.pendingTopic", { number: index + 1 }),
  });
  const noteCount = topics.reduce((total, topic) => total + topic.notes.length, view?.unsorted.length ?? 0);
  const unsortedTopic = useMemo<Topic | null>(() => view?.unsorted.length ? { id: UNSORTED, title: t("settings.yourRia.memory.unsorted"), summary: "", updatedAt: view.updatedAt ?? "", notes: view.unsorted } : null, [view]);
  const openTopic = screen.name === "topic" ? [...topics, ...(unsortedTopic ? [unsortedTopic] : [])].find(topic => topic.id === screen.id) ?? null : null;
  const shown: Screen = screen.name === "topic" && !openTopic && view ? { name: "memory" } : screen;
  if (shown !== screen) {
    setScreen(shown);
    setReading(latest);
  }
  const shownKey = shown.name === "topic" ? `topic:${shown.id}` : shown.name;

  const returnLine = useRef<number | undefined>(undefined);
  const returnNote = useRef<number | null>(null);
  function go(next: Screen, way: "forward" | "back") {
    // The list and its details belong to the same visit, even during a slow check.
    if (next.name === "home") visit.current++;
    returnLine.current = next.name === "memory" ? openTopic?.notes[0]?.line : undefined;
    if (next.name !== "topic") setReading(next.name === "memory" ? latest : null);
    setDirection(way);
    setScreen(next);
  }

  function showResults() {
    flushSync(() => setReading(latest));
    root.current?.querySelector<HTMLButtonElement>(".memory-topic-open")?.focus({ preventScroll: true });
  }

  // On the way back, the same note may now belong to another group.
  const arrived = useRef(shownKey);
  useLayoutEffect(() => {
    if (!active || busy || editing || !root.current) return;
    const index = returnNote.current;
    returnNote.current = null;
    if (arrived.current === shownKey) {
      if (index !== null) {
        const buttons = root.current.querySelectorAll<HTMLButtonElement>(".memory-note-actions button:first-child");
        buttons[Math.min(index, buttons.length - 1)]?.focus({ preventScroll: true });
      }
      return;
    }
    arrived.current = shownKey;
    const scroller = scrollParent(root.current);
    const target = returnLine.current && view ? [...view.topics, ...(unsortedTopic ? [unsortedTopic] : [])]
      .findIndex(topic => topic.notes.some(note => note.line === returnLine.current)) : -1;
    returnLine.current = undefined;
    const row = root.current.querySelectorAll<HTMLButtonElement>(".memory-topic-open")[target];
    scroller?.scrollTo({ top: 0, behavior: "instant" });
    (row ?? root.current.querySelector<HTMLElement>("[data-ria-focus]"))?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "nearest", behavior: "instant" });
  }, [active, busy, editing, shownKey, view, unsortedTopic]);

  const failed = <div className="memory-load-failed"><p>{t("settings.yourRia.memory.loadFailed")}</p><Button type="button" size="sm" variant="ghost" onClick={() => void load()}>{t("settings.yourRia.memory.retry")}</Button></div>;
  const loading = <div className="memory-loading"><Skeleton className="h-4 w-24" /><Skeleton className="h-4 w-full" /><Skeleton className="h-4 w-2/3" /></div>;
  // The way back, a line of small print above the screen's title: each step returns to that screen,
  // and the nearest one takes the keyboard on arrival, as the back button did.
  const trail = (...steps: { label: string; to: Screen }[]) => <nav className="page-trail" aria-label={t("settings.yourRia.path")}>
    {steps.map((step, index) => <span key={step.label} className="page-trail-step">
      <button type="button" disabled={!!editing || busy} data-ria-focus={index === steps.length - 1 ? "" : undefined} onClick={() => go(step.to, "back")}>{step.label}</button>
    </span>)}
  </nav>;
  const home = { label: t("settings.yourRia.title"), to: { name: "home" } as Screen };
  const memory = { label: t("settings.yourRia.memory.title"), to: { name: "memory" } as Screen };

  const sorting = organizing || (!!sortPhase && !latest?.settled);
  const progress = <span className="memory-organizing" role="status"><Spinner aria-hidden="true" />{t("settings.yourRia.memory.organizing")}</span>;
  function topicStatus() {
    if (loadFailed) return <>
      <span role="status">{t("settings.yourRia.memory.refreshFailed")}</span>
      <Button size="sm" variant="ghost" className="memory-organize" disabled={busy} onClick={() => void load()}>
        <RotateCw aria-hidden="true" />{t("settings.yourRia.memory.retry")}
      </Button>
    </>;
    if (sorting) return progress;
    if (regrouped) return <>
      <span role="status" className="sr-only">{t("settings.yourRia.memory.topicsReady")}</span>
      <Button size="sm" variant="secondary" className="memory-organize memory-results" disabled={busy} onClick={showResults}>
        <CircleCheck aria-hidden="true" />{t("settings.yourRia.memory.showResults")}
      </Button>
    </>;
    if (!latest?.settled) return <>
      <span role="status">{t("settings.yourRia.memory.incomplete")}</span>
      <Button size="sm" variant="ghost" className="memory-organize" disabled={busy} title={t("settings.yourRia.memory.sortHint")} onClick={() => void sort(true)}>
        <RotateCw aria-hidden="true" />{t("settings.yourRia.memory.organize")}
      </Button>
    </>;
    return null;
  }

  let header: ReactNode;
  let content: ReactNode;
  if (shown.name === "home") {
    header = <PageHeader level={2} title={t("settings.yourRia.title")} />;
    const memoryHint = !view ? (loadFailed ? t("settings.yourRia.memory.loadFailed") : "") : !noteCount ? t("settings.yourRia.memory.empty")
      : view.settled ? tf("settings.yourRia.memory.count", { topics: view.topics.length, notes: noteCount }) : tf("settings.yourRia.memory.countUnsorted", { notes: noteCount });
    content = <>
      {/* Two sections like those of the other settings pages: an icon on the rail, a title, a line about it, and its one action. The memory carries the page's own icon. */}
      <SettingsSection icon={Sparkles} title={t("settings.yourRia.memory.title")}
        action={view ? <Button type="button" size="sm" variant="secondary" data-ria-focus="" onClick={() => { go({ name: "memory" }, "forward"); void sort(); }}>{t("settings.yourRia.memory.manage")}</Button>
          : loadFailed ? <Button type="button" size="sm" variant="ghost" onClick={() => void load()}>{t("settings.yourRia.memory.retry")}</Button> : null}>
        <div className="text-xs leading-relaxed text-muted-foreground">{memoryHint || <Skeleton className="h-4 w-32" />}</div>
        <p className="text-xs leading-relaxed text-muted-foreground">{t("settings.yourRia.memory.sortHint")}</p>
        {view?.capacity?.full ? <p role="status" className="memory-full text-xs leading-relaxed text-warning">{tf("settings.yourRia.memory.full", { max: view.capacity.maxNotes })}</p> : null}
      </SettingsSection>
      <SettingsSection icon={FileText} title="MEMORY.md"
        action={view ? <Button type="button" size="sm" variant="secondary" onClick={() => go({ name: "source" }, "forward")}>{t("settings.yourRia.source.view")}</Button> : null}>
        <p className="text-xs leading-relaxed text-muted-foreground">{t("settings.yourRia.source.description")}</p>
      </SettingsSection>
    </>;
  } else if (shown.name === "memory") {
    header = <PageHeader level={2} trail={trail(home)} title={t("settings.yourRia.memory.title")} description={t("settings.yourRia.memory.description")} />;
    content = <>
      {view?.capacity?.full ? <p role="status" className="memory-full text-xs leading-relaxed text-warning">{tf("settings.yourRia.memory.full", { max: view.capacity.maxNotes })}</p> : null}
      {!view ? (loadFailed ? failed : loading) : noteCount ? <section className="memory-groups" aria-label={t("settings.yourRia.memory.topics")}>
        <div className="memory-group-title">
          <span>{t("settings.yourRia.memory.topics")}</span>
          <span className="memory-sort-status">{topicStatus()}</span>
        </div>
        <ul className="item-list">
          {topics.map(topic => <li key={topic.id} className="item-row memory-topic" {...removalKey(topicKey(topic.id))}>
            <button type="button" disabled={busy} className="item-row-open memory-topic-open" onClick={() => go({ name: "topic", id: topic.id }, "forward")}>
              <span className="memory-topic-title">{topic.title}</span>
              <span className="memory-topic-summary truncate">{topic.summary || topic.notes[0].text}</span>
              <span className="memory-topic-date">{tf("settings.yourRia.memory.updatedOn", { date: shortDate(topic.updatedAt) })}</span>
            </button>
            <Button type="button" size="icon" variant="ghost" className="item-row-action memory-row-icon" disabled={busy} aria-label={tf("settings.yourRia.memory.deleteTopicNamed", { title: topic.title })} onClick={() => void deleteTopic(topic)}><Trash2 aria-hidden="true" /></Button>
          </li>)}
          {unsortedTopic ? <li key={UNSORTED} className="item-row memory-topic">
            <button type="button" disabled={busy} className="item-row-open memory-topic-open" onClick={() => go({ name: "topic", id: UNSORTED }, "forward")}>
              <span className="memory-topic-title">{unsortedTopic.title}</span>
              <span className="memory-topic-summary truncate">{unsortedTopic.notes[0].text}</span>
              <span className="memory-topic-date">{tf("settings.yourRia.memory.noteCount", { notes: unsortedTopic.notes.length })}</span>
            </button>
          </li> : null}
        </ul>
      </section> : loadFailed ? failed : <p className="empty-state memory-empty">{t("settings.yourRia.memory.empty")}</p>}
    </>;
  } else if (shown.name === "topic") {
    const topic = openTopic;
    header = <PageHeader level={2} trail={trail(home, memory)} title={topic?.title ?? t("settings.yourRia.memory.title")}
      actions={topic && topic.id !== UNSORTED ? <Button type="button" size="sm" variant="secondary" disabled={busy || !!editing} onClick={() => void deleteTopic(topic)}>{t("settings.yourRia.memory.delete")}</Button> : null} />;
    content = <>
      {!view ? (loadFailed ? failed : loading) : topic ? <>
        <dl className="memory-facts">
          {topic.updatedAt ? <div><dt>{t("settings.yourRia.memory.lastUpdated")}</dt><dd>{fullDate(topic.updatedAt)}</dd></div> : null}
          {topic.summary ? <div><dt>{t("settings.yourRia.memory.summary")}</dt><dd>{topic.summary}</dd></div> : null}
          <div><dt className="memory-group-title">
            <span>{t("settings.yourRia.memory.details")}</span>
            {!loadFailed && sorting ? progress : regrouped ?
              <span className="memory-sort-status" role="status"><CircleCheck aria-hidden="true" />{t("settings.yourRia.memory.returnToResults")}</span> : null}
          </dt><dd>
            <ul className="memory-notes">{withRowKeys(topic.notes).map((note, index) => <NoteRow key={note.rowKey} note={note} busy={busy}
              stale={!latest || !sameDocument(view, latest)}
              onEdit={editing ? undefined : () => { returnNote.current = index; setEditing(view); }} onCancel={finishEdit}
              onSave={text => saveNote(note.line, text)}
              onDelete={() => {
                returnNote.current = index;
                void deleteLines([note.line], { done: "settings.yourRia.memory.deleted", removing: note.rowKey, note: { removed: note.line } });
              }} />)}</ul>
          </dd></div>
        </dl>
      </> : null}
    </>;
  } else {
    header = <PageHeader level={2} trail={trail(home)} title="MEMORY.md" description={t("settings.yourRia.source.description")}
      actions={view?.content ? <Button type="button" size="sm" variant="ghost" className="memory-clear" disabled={busy} onClick={() => void deleteAll()}>{t("settings.yourRia.memory.deleteAll")}</Button> : null} />;
    content = <>
      {!view ? (loadFailed ? failed : loading) : view.content ? <pre className="memory-source" tabIndex={0} {...removalKey(WHOLE_DOCUMENT)}>
        {view.content.trimEnd().split("\n").map((line, index) => <span key={index} data-heading={line.startsWith("#") || undefined}>{line}{"\n"}</span>)}
      </pre> : <p className="empty-state memory-empty">{t("settings.yourRia.memory.empty")}</p>}
    </>;
  }

  // The header and the screen below it arrive together, from the side the reader is heading.
  return <div ref={root} className="contents">
    <div key={`${shownKey}:header`} className="ria-screen" data-direction={direction}>{header}</div>
    <div className="settings-panel flex flex-col">
      <section className="settings-section ria-panel">
        <div key={shownKey} className="ria-screen" data-direction={direction}>{content}</div>
      </section>
    </div>
  </div>;
}

/** One memory in a topic. A person can reword it or delete it; either goes to MEMORY.md itself. */
function NoteRow({ note, busy, stale, onEdit, onCancel, onSave, onDelete }: {
  note: Note & { rowKey: string }; busy: boolean; stale: boolean;
  onEdit?: () => void; onCancel: () => void; onSave: (text: string) => Promise<boolean>; onDelete: () => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const editing = draft !== null;
  const cancel = useCallback(() => { setDraft(null); onCancel(); }, [onCancel]);
  // Ahead of the settings dialog, which listens for Escape before React would see it: only the edit is being left.
  useEffect(() => {
    if (!editing) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || document.activeElement !== editor.current) return;
      event.stopPropagation();
      if (!event.isComposing && !busy) cancel();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [editing, busy, cancel]);
  async function save() {
    const text = draft?.trim();
    if (!text || busy || stale) return;
    if (text === note.text || await onSave(text)) cancel();
  }
  if (draft !== null) return <li className="memory-note memory-note-editing" {...removalKey(note.rowKey)}>
    <Textarea ref={editor} autoFocus className="min-h-[72px]" maxLength={500} aria-label={t("settings.yourRia.memory.editLine")} value={draft} readOnly={busy}
      onChange={event => setDraft(event.target.value)}
      onKeyDown={event => {
        if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void save(); }
      }} />
    {stale && <p role="alert" className="text-xs text-warning">{t("settings.yourRia.memory.staleDraft")}</p>}
    <div className="memory-note-edit-actions">
      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={cancel}>{t("settings.yourRia.memory.cancel")}</Button>
      <Button type="button" size="sm" disabled={busy || stale || !draft.trim()} onClick={() => void save()}>{t("settings.yourRia.memory.save")}</Button>
    </div>
  </li>;
  return <li className="memory-note" {...removalKey(note.rowKey)}>
    <span className="memory-note-text">{note.text}</span>
    <span className="memory-note-actions">
      <Button type="button" size="icon" variant="ghost" className="memory-row-icon" disabled={busy || !onEdit} aria-label={t("settings.yourRia.memory.editLine")} onClick={() => { onEdit?.(); setDraft(note.text); }}><Pencil aria-hidden="true" /></Button>
      <Button type="button" size="icon" variant="ghost" className="memory-row-icon" disabled={busy || !onEdit} aria-label={t("settings.yourRia.memory.deleteLine")} onClick={onDelete}><X aria-hidden="true" /></Button>
    </span>
  </li>;
}
