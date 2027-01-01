"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type PointerEvent as ReactPointerEvent } from "react";
import { usePathname, useRouter } from "next/navigation";
import * as Dialog from "@radix-ui/react-dialog";
import { CornerDownLeft, Cpu, GripHorizontal, Keyboard, MessageSquarePlus, MessagesSquare, PanelRight, Pin, Search, Settings2, TextCursorInput, X } from "lucide-react";
import { t } from "@/lib/locale";
import { useLocale } from "@/lib/locale/client";
import { cn } from "@/lib/utils/cn";
import { focusReturnOrigin } from "@/components/ui/focus-return";
import { dismissOpenTooltips } from "@/components/ui/tooltip";
import { useOpenSettings } from "@/features/settings/settings-context";
import { settingsSections } from "@/features/settings/settings-overlay";
import { conversationsApi, type Conversation } from "@/features/conversations/api-client";
import { sendChatCommand, type ChatCommand } from "@/features/commands/chat-commands";
import { isModelModeAvailable, modelRefKey, type ModelLibraryItem } from "@/lib/models/preferences-schema";
import { useModelPreferencesVersion } from "@/features/models/preference-events";
import { modelChoiceLabels } from "@/features/models/model-label";

type Icon = ComponentType<{ className?: string; "aria-hidden"?: boolean }>;
type Item = { id: string; group: string; label: string; icon: Icon; hint?: string; run: () => void };
export type PalettePage = { href: string; label: string; icon: Icon };

/** Ctrl on Windows and Linux, ⌘ on macOS. */
const modifierLabel = () => (typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl");
const withModifier = (event: KeyboardEvent) => (/Mac|iPhone|iPad/.test(navigator.platform) ? event.metaKey : event.ctrlKey) && !event.altKey;
const focusesComposer = (event: KeyboardEvent) => event.key === "Escape" && event.shiftKey && !withModifier(event);

type FocusOrigin = { layer: EventTarget | null } & ReturnType<typeof focusReturnOrigin>;

// Radix defers restoration until after unmount. A new panel may already
// own the return target, or the command itself may have moved focus.
function restoreFocus(event: Event, origin: React.RefObject<FocusOrigin | null>) {
  event.preventDefault();
  if (!origin.current || origin.current.layer !== event.target) return;
  const { target, parent } = origin.current;
  origin.current = null;
  if (document.activeElement !== document.body || parent?.dataset.state === "closed") return;
  // A progress dialog may have replaced its buttons while the panel was open.
  const destination = target?.isConnected && !target.matches(":disabled") ? target : parent;
  if (destination?.isConnected && !destination.closest('[inert], [aria-hidden="true"]')) destination.focus({ preventScroll: true });
}

const EDGE = 8;
type Position = { left: number; top: number };
/** Keeps a moved panel whole inside the window. */
const clampToWindow = (left: number, top: number, width: number, height: number): Position => ({
  left: Math.min(Math.max(EDGE, left), Math.max(EDGE, window.innerWidth - width - EDGE)),
  top: Math.min(Math.max(EDGE, top), Math.max(EDGE, window.innerHeight - height - EDGE)),
});

const OPEN_EVENT = "ria:open-command-palette";
/** Marks a control that opens the palette, so pressing it never counts as clicking away. */
const PALETTE_TRIGGER = "data-command-palette-trigger";

/**
 * A slim search field in the title-bar row that opens the palette. It names
 * the shortcut, so the keyboard path is learnt by seeing it.
 */
export function CommandSearchButton() {
  useLocale();
  return (
    <button
      type="button"
      className="command-search desktop-titlebar-interactive"
      aria-haspopup="dialog"
      aria-keyshortcuts="Control+K Meta+K"
      {...{ [PALETTE_TRIGGER]: "" }}
      // The row toggles maximise on double-click; a quick second press here must not.
      onDoubleClick={event => event.stopPropagation()}
      onClick={() => window.dispatchEvent(new Event(OPEN_EVENT))}
    >
      <Search aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="min-w-0 truncate">{t("commands.search")}</span>
      <kbd className="command-search-key" suppressHydrationWarning>{modifierLabel()} K</kbd>
    </button>
  );
}

/** Every keyboard shortcut, as the help panel lists them. */
export function shortcutList() {
  const mod = modifierLabel();
  return [
    { keys: [mod, "K"], label: t("commands.openPalette") },
    { keys: [mod, "Shift", "O"], label: t("commands.newConversation") },
    { keys: ["Shift", "Esc"], label: t("commands.focusComposer") },
    { keys: [mod, "Shift", "E"], label: t("commands.toggleRecords") },
    { keys: ["Esc"], label: t("commands.stopGenerating") },
    { keys: [mod, "/"], label: t("commands.shortcuts") },
  ];
}

/**
 * Ctrl/⌘+K: one box to go anywhere — a page, a settings section, a
 * conversation — or to do the common things without reaching for the mouse.
 * Also owns the app-wide shortcuts, so they are defined in one place.
 *
 * The box floats without a scrim and never blocks the page behind it. By
 * default it is transient: it closes when a command runs, when the user
 * clicks or focuses elsewhere, and on Escape, Ctrl/⌘+K or the close button.
 * Pinned — with the pin button, or simply by dragging it aside — it is kept
 * beside the work: commands run without closing it, clicks elsewhere leave it
 * in place (dimmed while it lacks focus), and Ctrl/⌘+K brings focus back.
 * Escape, the close button or Ctrl/⌘+K while it has focus still dismiss it.
 */
export function CommandPalette({ pages }: { pages: PalettePage[] }) {
  useLocale();
  const router = useRouter();
  const pathname = usePathname();
  const openSettings = useOpenSettings();
  const [open, setOpen] = useState(false);
  const [help, setHelp] = useState(false);
  const [query, setQuery] = useState("");
  const [activeId, setActiveId] = useState<string | null>(null);
  const composing = useRef(false);
  // Rows with the search they answer, so a slower earlier search never shows under a newer query.
  const [conversations, setConversations] = useState<{ search: string; rows: Conversation[] }>({ search: "", rows: [] });
  const [models, setModels] = useState<ModelLibraryItem[]>([]);
  const [position, setPosition] = useState<Position | null>(null);
  const [pinned, setPinned] = useState(false);
  const listId = useId();
  const list = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const helpPanel = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const returnFocus = useRef<FocusOrigin | null>(null);
  const helpReturnFocus = useRef<FocusOrigin | null>(null);
  const attachPanel = useCallback((node: HTMLDivElement | null) => {
    panel.current = node;
    if (node && returnFocus.current) returnFocus.current.layer = node;
  }, []);

  const changeOpen = useCallback((value: boolean) => {
    setOpen(value);
    if (!value) { setQuery(""); setActiveId(null); setPosition(null); setPinned(false); }
  }, []);

  // Closed: open. Open but set aside: take focus back. Open with focus: close.
  const summon = useCallback((toggle = true) => {
    if (panel.current?.closest('[inert], [aria-hidden="true"]')) return;
    if (panel.current?.contains(document.activeElement)) {
      if (toggle) changeOpen(false);
      return;
    }
    const focused = focusReturnOrigin();
    const origin = helpPanel.current?.contains(focused.target) ? helpReturnFocus.current : focused;
    if (origin?.target && !panel.current?.contains(origin.target)) returnFocus.current = { ...origin, layer: panel.current };
    composing.current = false;
    if (panel.current) { input.current?.focus(); input.current?.select(); }
    else changeOpen(true);
  }, [changeOpen]);

  const chat = useCallback((command: ChatCommand) => sendChatCommand(command, { onChatPage: pathname === "/chat", navigate: href => router.push(href) }), [pathname, router]);

  useEffect(() => {
    // Radix handles Escape at document capture. Its top layer may still be
    // the previous dialog, or a tooltip behind the focused panel.
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const active = document.activeElement;
      const close = helpPanel.current?.contains(active) ? setHelp : panel.current?.contains(active) ? changeOpen : null;
      if (!close) return;
      event.stopPropagation();
      if (composing.current || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      dismissOpenTooltips();
      close(false);
      if (focusesComposer(event)) chat({ type: "focus-composer" });
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || composing.current) return;
      const key = event.key.toLowerCase();
      if (withModifier(event) && !event.shiftKey && key === "k") { event.preventDefault(); summon(); return; }
      if (withModifier(event) && !event.shiftKey && key === "/") { event.preventDefault(); setHelp(value => !value); return; }
      if (withModifier(event) && event.shiftKey && key === "o") { event.preventDefault(); chat({ type: "new-conversation" }); return; }
      if (withModifier(event) && event.shiftKey && key === "e") { event.preventDefault(); chat({ type: "toggle-records" }); return; }
      if (focusesComposer(event)) { event.preventDefault(); chat({ type: "focus-composer" }); }
    };
    const onOpen = () => summon(false);
    window.addEventListener("keydown", onEscape, true);
    window.addEventListener("keydown", onKey);
    window.addEventListener(OPEN_EVENT, onOpen);
    return () => {
      window.removeEventListener("keydown", onEscape, true);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener(OPEN_EVENT, onOpen);
    };
  }, [changeOpen, chat, summon]);

  // The panel itself can grow when results arrive, even in a stationary window.
  const moved = position !== null;
  useLayoutEffect(() => {
    const node = panel.current;
    if (!moved || !node) return;
    const keep = () => {
      const { width, height } = node.getBoundingClientRect();
      setPosition(old => {
        if (!old) return old;
        const next = clampToWindow(old.left, old.top, width, height);
        return next.left === old.left && next.top === old.top ? old : next;
      });
    };
    const observer = new ResizeObserver(keep);
    observer.observe(node);
    window.addEventListener("resize", keep);
    return () => { observer.disconnect(); window.removeEventListener("resize", keep); };
  }, [moved]);

  function startDrag(event: ReactPointerEvent<HTMLElement>) {
    const node = panel.current;
    if (event.button !== 0 || !node || (event.target as HTMLElement).closest("input, button")) return;
    // Keeps the caret in the search box while the box is carried.
    event.preventDefault();
    input.current?.focus();
    const box = node.getBoundingClientRect();
    const from = { x: event.clientX, y: event.clientY };
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    const move = (next: PointerEvent) => {
      // Carrying it aside says it should stay there.
      setPinned(true);
      setPosition(clampToWindow(box.left + next.clientX - from.x, box.top + next.clientY - from.y, node.offsetWidth, node.offsetHeight));
    };
    const end = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", end);
      handle.removeEventListener("pointercancel", end);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
  }

  // The chat models in the library, read each time the palette opens.
  const modelVersion = useModelPreferencesVersion();
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    fetch("/api/models", { cache: "no-store" }).then(response => response.ok ? response.json() : null)
      .then((payload: { data?: { library?: ModelLibraryItem[] } } | null) => { if (!cancelled) setModels((payload?.data?.library ?? []).filter(model => model.modes.includes("chat"))); })
      .catch(() => { if (!cancelled) setModels([]); });
    return () => { cancelled = true; };
  }, [open, modelVersion]);

  // Recent conversations until two characters are typed, then a search of titles and messages.
  // The service searches from two characters, so a single one filters the recent titles here.
  const search = conversationSearch(query);
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      conversationsApi.list({ q: search, tag: "", state: "active" })
        .then(page => { if (!cancelled) setConversations({ search, rows: page.data }); })
        .catch(() => { if (!cancelled) setConversations({ search, rows: [] }); });
    }, search ? 150 : 0);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [open, search]);

  const items = useMemo(() => {
    // A pinned box stays for the next command; a transient one is done.
    const close = (action: () => void) => () => {
      if (pinned) { setQuery(""); setActiveId(null); } else changeOpen(false);
      action();
    };
    const mod = modifierLabel();
    const choiceLabel = modelChoiceLabels(models);
    const all: Item[] = [
      { id: "new", group: t("commands.group.actions"), label: t("commands.newConversation"), icon: MessageSquarePlus, hint: `${mod} Shift O`, run: close(() => chat({ type: "new-conversation" })) },
      { id: "focus", group: t("commands.group.actions"), label: t("commands.focusComposer"), icon: TextCursorInput, hint: "Shift Esc", run: close(() => chat({ type: "focus-composer" })) },
      { id: "records", group: t("commands.group.actions"), label: t("commands.toggleRecords"), icon: PanelRight, hint: `${mod} Shift E`, run: close(() => chat({ type: "toggle-records" })) },
      { id: "help", group: t("commands.group.actions"), label: t("commands.shortcuts"), icon: Keyboard, hint: `${mod} /`, run: close(() => setHelp(true)) },
      ...pages.map(page => ({ id: `page:${page.href}`, group: t("commands.group.pages"), label: page.label, icon: page.icon, run: close(() => router.push(page.href)) })),
      ...models.filter(model => isModelModeAvailable(model, "chat")).map(model => ({
        id: `model:${modelRefKey(model)}`, group: t("commands.group.models"), label: choiceLabel(model), icon: Cpu,
        run: close(() => chat({ type: "select-model", model: modelRefKey(model) })),
      })),
      ...settingsSections().map(section => ({ id: `settings:${section.id}`, group: t("commands.group.settings"), label: section.label, icon: Settings2, run: close(() => openSettings(section.id)) })),
    ];
    const text = query.trim().toLowerCase();
    const matching = text ? all.filter(item => item.label.toLowerCase().includes(text)) : all;
    const rows = conversations.search === search ? conversations.rows : [];
    const shown = search || !text ? rows : rows.filter(conversation => conversation.title.toLowerCase().includes(text));
    const found: Item[] = shown.slice(0, 8).map(conversation => ({ id: `chat:${conversation.id}`, group: t("commands.group.conversations"), label: conversation.title, icon: MessagesSquare, run: close(() => chat({ type: "open-conversation", id: conversation.id })) }));
    return [...matching, ...found];
  }, [chat, changeOpen, conversations, models, openSettings, pages, pinned, query, router, search]);

  // A new query selects its first match once. If a refresh removes that
  // command, wait for a new selection instead of executing its neighbour.
  if (open && activeId === null && items.length) setActiveId(items[0].id);
  const current = items.findIndex(item => item.id === activeId);
  const groupId = (group: string) => listId + "-group-" + encodeURIComponent(group);
  const optionId = (item: Item) => `${listId}-${item.id.replace(/[%\s]/g, encodeURIComponent)}`;
  useEffect(() => { list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" }); }, [current, activeId]);

  function move(step: -1 | 1) {
    if (!items.length) return;
    const from = current < 0 && step === -1 ? 0 : current;
    setActiveId(items[(from + step + items.length) % items.length].id);
  }

  return <>
    <Dialog.Root open={open} onOpenChange={changeOpen} modal={false}>
      <Dialog.Portal>
        <Dialog.Content
          ref={attachPanel} className="command-palette" aria-describedby={undefined}
          data-moved={position ? true : undefined} data-pinned={pinned || undefined}
          style={position ? { left: position.left, top: position.top, translate: "none" } : undefined}
          // Only a click elsewhere means leaving. Focus that a page moves on its
          // own (a composer focusing itself after navigation) or a Tab out does not.
          onFocusOutside={event => event.preventDefault()}
          onPointerDownOutside={event => {
            if (pinned || (event.target as HTMLElement | null)?.closest(`[${PALETTE_TRIGGER}]`)) event.preventDefault();
            else returnFocus.current = null;
          }}
          onCloseAutoFocus={event => restoreFocus(event, returnFocus)}
          onEscapeKeyDown={event => event.preventDefault()}
        >
          <Dialog.Title className="sr-only">{t("commands.label")}</Dialog.Title>
          <label className="command-palette-search" onPointerDown={startDrag}>
            <Search aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
            <input
              ref={input}
              role="combobox" aria-expanded aria-controls={listId} aria-autocomplete="list" aria-label={t("commands.label")}
              aria-activedescendant={items[current] ? optionId(items[current]) : undefined}
              placeholder={t("commands.placeholder")} value={query} autoFocus
              onCompositionStart={() => { composing.current = true; }}
              onCompositionEnd={() => { composing.current = false; }}
              onBlur={() => { composing.current = false; }}
              onChange={event => { setQuery(event.target.value); setActiveId(null); }}
              onKeyDown={event => {
                if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key === "ArrowDown") { event.preventDefault(); move(1); }
                else if (event.key === "ArrowUp") { event.preventDefault(); move(-1); }
                else if (event.key === "Enter" && items[current]) { event.preventDefault(); items[current].run(); }
              }}
            />
            <button type="button" className="command-palette-close" aria-pressed={pinned} aria-label={t("commands.pin")} title={t(pinned ? "commands.unpin" : "commands.pin")} onClick={() => setPinned(value => !value)}><Pin aria-hidden="true" className="size-3.5" /></button>
            <Dialog.Close className="command-palette-close" aria-label={t("commands.close")} title={t("commands.close")}><X aria-hidden="true" className="size-4" /></Dialog.Close>
          </label>
          <div ref={list} id={listId} role="listbox" aria-label={t("commands.label")} className="command-palette-list">
            {items.length ? items.map((item, index) => <Fragment key={item.id} id={groupId(item.group)} group={index === 0 || items[index - 1].group !== item.group ? item.group : null}>
              <div id={optionId(item)} role="option" aria-describedby={groupId(item.group)} aria-selected={index === current} data-index={index}
                className={cn("command-palette-item", index === current && "is-active")}
                onPointerMove={() => { if (index !== current) setActiveId(item.id); }}
                onClick={item.run}>
                <item.icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate">{item.label}</span>
                {item.hint ? <kbd className="command-palette-hint">{item.hint}</kbd> : index === current ? <CornerDownLeft aria-hidden="true" className="size-3.5 text-muted-foreground" /> : null}
              </div>
            </Fragment>) : <p className="px-3 py-6 text-center text-sm text-muted-foreground">{t("commands.empty")}</p>}
          </div>
          <div className="command-palette-footer" onPointerDown={startDrag} title={t("commands.drag")}>
            <span className="inline-flex min-w-0 items-center gap-1.5 truncate">{pinned ? <Pin aria-hidden="true" className="size-3 shrink-0" /> : <GripHorizontal aria-hidden="true" className="size-3.5 shrink-0" />}{t(pinned ? "commands.pinnedHint" : "commands.dragHint")}</span>
            <span className="ml-auto flex shrink-0 items-center gap-3">
              <span><kbd className="command-palette-hint">↑↓</kbd> {t("commands.hint.select")}</span>
              <span><kbd className="command-palette-hint">↵</kbd> {t("commands.hint.run")}</span>
              <span><kbd className="command-palette-hint">Esc</kbd> {t("commands.hint.close")}</span>
            </span>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
    <Dialog.Root open={help} onOpenChange={setHelp} modal={false}>
      <Dialog.Portal>
        <Dialog.Content ref={helpPanel} className="command-palette command-palette-help" aria-describedby={undefined}
          onOpenAutoFocus={event => {
            const focused = focusReturnOrigin();
            const origin = focused.target ? focused : returnFocus.current ?? helpReturnFocus.current;
            helpReturnFocus.current = origin && { ...origin, layer: event.target };
          }}
          onPointerDownOutside={() => { helpReturnFocus.current = null; }}
          onCloseAutoFocus={event => restoreFocus(event, helpReturnFocus)}
          onEscapeKeyDown={event => event.preventDefault()}
        >
          <Dialog.Title className="px-4 pb-2 pt-4 text-sm font-semibold">{t("commands.shortcuts")}</Dialog.Title>
          <dl className="flex flex-col px-2 pb-3">
            {shortcutList().map(shortcut => <div key={shortcut.label} className="flex items-center justify-between gap-4 rounded-[--radius-inner] px-2 py-2 text-sm">
              <dt className="text-muted-foreground">{shortcut.label}</dt>
              <dd className="flex shrink-0 gap-1">{shortcut.keys.map(key => <kbd key={key} className="command-palette-hint">{key}</kbd>)}</dd>
            </div>)}
          </dl>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  </>;
}

/** The service's conversation search: two characters or more, otherwise none. */
function conversationSearch(query: string) {
  const text = query.trim();
  return Array.from(text).length >= 2 ? text : "";
}

/** A group heading before the first item of each group. */
function Fragment({ id, group, children }: { id: string; group: string | null; children: React.ReactNode }) {
  return <>{group ? <div id={id} role="presentation" className="command-palette-group">{group}</div> : null}{children}</>;
}
