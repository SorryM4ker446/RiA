"use client";
import { useLocale } from "@/lib/locale/client";

import { t } from "@/lib/locale";

import { Fragment, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import * as Dialog from "@radix-ui/react-dialog";
import { Archive, BarChart3, BellRing, Cpu, FolderLock, HardDrive, KeyRound, Puzzle, SlidersHorizontal, Sparkles, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { useDialogFocus } from "@/components/ui/focus-return";
import { PageHeader } from "@/components/layout/page-header";
import { WindowControls } from "@/components/layout/window-controls";
import { useDesktopRuntime } from "@/lib/use-desktop-runtime";
import { defaultSettingsSection, resolveSettingsSection, SETTINGS_PARAM, settingsUrl, type SettingsSectionId } from "@/lib/settings/sections";
import { SettingsContext, SettingsProviderScope, SettingsSectionContext, useSettingsContext } from "@/features/settings/settings-context";
import { ServiceSettings } from "@/features/settings/service-settings";
import { YourRia } from "@/features/settings/your-ria";
import { LanguageSettings } from "@/features/settings/language";
import { ThemeSettings } from "@/features/settings/theme";
import { CloseBehaviourSettings } from "@/features/settings/close-behaviour";
import { HotkeySettings } from "@/features/settings/hotkey";
import { UpdateSettings } from "@/features/settings/updates";
import { DiagnosticsSettings } from "@/features/settings/diagnostics";
import { WorkspaceReviewPreview } from "@/features/settings/workspace-review";
import { BackgroundTaskRules, TaskNotificationSettings } from "@/features/settings/task-automation";
import { NoticeCenter } from "@/features/settings/notice-center";
import { DirectoryGrantSettings } from "@/features/settings/directory-grants";
import { BackupSettings } from "@/features/settings/backup-settings";
import { ModelSettings } from "@/features/models/model-settings";
import { UsageSettings } from "@/features/models/usage-settings";
import { ExtensionManager } from "@/features/extensions/extension-manager";
import { StoragePanel } from "@/features/media/storage-panel";
import { DataLocationSettings } from "@/features/settings/data-location";

/**
 * Settings open over the page in use instead of replacing it: closing them
 * returns to exactly where you were. The overlay is part of the address
 * (`?settings=<section>`), which is the only record of whether it is open.
 */
export function SettingsProvider({ children }: { children: ReactNode }) {
  // Who reported unsaved edits, and in which section.
  const [unsaved, setUnsaved] = useState<ReadonlyMap<string, { section: SettingsSectionId; saving: boolean }>>(() => new Map());
  const markUnsaved = useCallback((id: string, section: SettingsSectionId, value: boolean, saving = false) => setUnsaved(current => {
    if (!value && !current.has(id)) return current;
    const next = new Map(current);
    if (value) next.set(id, { section, saving }); else next.delete(id);
    return next;
  }), []);
  const unsavedSections = useMemo(() => new Set(Array.from(unsaved.values(), item => item.section)), [unsaved]);
  const saving = Array.from(unsaved.values()).some(item => item.saving);
  const pushedRef = useRef(false);
  const selectTriggerRef = useRef<HTMLElement>(null);
  const [anchor, setAnchor] = useState<string | null>(null);
  const open = useCallback((section?: SettingsSectionId, target?: string) => {
    const url = settingsUrl(section ?? defaultSettingsSection(Boolean(window.riaDesktop)));
    setAnchor(target ?? null);
    // Moving between sections replaces the entry, so going back closes the
    // overlay rather than stepping through every section visited.
    if (new URL(window.location.href).searchParams.has(SETTINGS_PARAM)) window.history.replaceState(null, "", url);
    else {
      // A select drops aria-controls as soon as the option closes, before
      // the settings overlay mounts. Keep its durable button as the opener.
      const list = document.activeElement?.closest('[role="listbox"]');
      selectTriggerRef.current = list?.id ? document.querySelector<HTMLElement>(`[role="combobox"][aria-controls="${CSS.escape(list.id)}"]`) : null;
      pushedRef.current = true;
      window.history.pushState(null, "", url);
    }
  }, []);
  const clearAnchor = useCallback(() => setAnchor(null), []);
  // A click on the system notification about a new version opens where it can be installed.
  useEffect(() => window.riaDesktop?.updates?.onOpen(() => open("application", "updates")), [open]);
  const value = useMemo(() => ({ open, unsavedSections, saving, markUnsaved, pushedRef, anchor, clearAnchor }), [open, unsavedSections, saving, markUnsaved, anchor, clearAnchor]);
  return <SettingsContext.Provider value={value}>
    {children}
    {/* Reading the address suspends while a page is prerendered; only the overlay waits for it. */}
    <Suspense fallback={null}><SettingsOverlay selectTriggerRef={selectTriggerRef} /></Suspense>
  </SettingsContext.Provider>;
}

type NavItem = { id: SettingsSectionId; label: string; icon: typeof KeyRound };
const NAV_GROUPS = (): { label: string; items: NavItem[] }[] => [
  { label: t("ui.settingsOverlay.groupGeneral"), items: [
    { id: "services", label: t("ui.settings.apiKeys"), icon: KeyRound },
    { id: "application", label: t("ui.settings.application"), icon: SlidersHorizontal },
    { id: "ria", label: t("settings.yourRia.title"), icon: Sparkles },
    { id: "automation", label: t("ui.settings.automationNotifications"), icon: BellRing },
    { id: "files", label: t("ui.settings.filePermissions"), icon: FolderLock },
  ] },
  { label: t("ui.settingsOverlay.groupModels"), items: [
    { id: "models", label: t("ui.settingsOverlay.models"), icon: Cpu },
    { id: "usage", label: t("ui.settingsOverlay.usage"), icon: BarChart3 },
    { id: "extensions", label: t("ui.settingsOverlay.extensions"), icon: Puzzle },
  ] },
  { label: t("ui.settingsOverlay.groupData"), items: [
    { id: "backups", label: t("backups.title"), icon: Archive },
    { id: "storage", label: t("ui.settingsOverlay.storage"), icon: HardDrive },
  ] },
];

/** The settings sections in their side-list order, for the command palette. */
export function settingsSections(): { id: SettingsSectionId; label: string }[] {
  return NAV_GROUPS().flatMap(group => group.items.map(({ id, label }) => ({ id, label })));
}

function SectionContent({ id, active, sortAttempt }: { id: SettingsSectionId; active: boolean; sortAttempt: RefObject<number | null> }) {
  useLocale();
  switch (id) {
    case "ria": return <YourRia active={active} attempted={sortAttempt} />;
    case "services": return <ServiceSettings active={active} />;
    case "application": return <><PageHeader level={2} title={t("ui.settings.application")} /><div className="settings-panel flex flex-col"><LanguageSettings /><ThemeSettings /><CloseBehaviourSettings /><HotkeySettings /><UpdateSettings /><DiagnosticsSettings /></div></>;
    case "automation": return <><PageHeader level={2} title={t("ui.settings.automationNotifications")} /><div className="settings-panel flex flex-col"><TaskNotificationSettings /><BackgroundTaskRules /><NoticeCenter /><WorkspaceReviewPreview /></div></>;
    case "files": return <><PageHeader level={2} title={t("ui.settings.filePermissions")} /><div className="settings-panel"><DirectoryGrantSettings /></div></>;
    case "models": return <ModelSettings active={active} />;
    case "usage": return <UsageSettings />;
    case "extensions": return <ExtensionManager />;
    case "backups": return <BackupSettings active={active} />;
    case "storage": return <>
      <PageHeader level={2} title={t("ui.settingsOverlay.storage")} description={t("storage.description")} />
      <DataLocationSettings />
      <section aria-label={t("storage.mediaTitle")} className="flex flex-col gap-3">
        <div className="flex flex-col gap-1"><h2 className="text-sm font-medium">{t("storage.mediaTitle")}</h2><p className="max-w-2xl text-xs leading-5 text-muted-foreground">{t("mediaStorage.description")}</p></div>
        <StoragePanel embedded />
      </section>
    </>;
  }
}

function SettingsOverlay({ selectTriggerRef }: { selectTriggerRef: React.RefObject<HTMLElement | null> }) {
  useLocale();
  const { capture, restore } = useDialogFocus();
  const captureOpener = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    capture?.(node, selectTriggerRef.current);
    selectTriggerRef.current = null;
  }, [capture, selectTriggerRef]);
  const panel = useRef<HTMLDivElement>(null);
  const context = useSettingsContext();
  const { unsavedSections, saving, pushedRef, anchor, clearAnchor } = context;
  const confirm = useConfirm();
  const desktop = useDesktopRuntime();
  const router = useRouter();
  const raw = useSearchParams().get(SETTINGS_PARAM);
  const section = raw === null ? null : resolveSettingsSection(raw, desktop);
  // Kept while the overlay animates out, so it does not go blank as it closes.
  const [shown, setShown] = useState(section);
  if (section !== null && section !== shown) setShown(section);
  useEffect(() => { if (section === null) pushedRef.current = false; }, [section, pushedRef]);

  // Closing from here (the close button, Escape, a confirmed link) asks first
  // and then takes the settings out of the address. The address can also lose
  // them by other means: the browser's Back, or a navigation started outside
  // the overlay. With edits unsaved the overlay then stays up, held open, and
  // asks; keeping the edits puts the settings back into the address.
  const [observed, setObserved] = useState(section);
  const [leaving, setLeaving] = useState(false);
  const [held, setHeld] = useState(false);
  const [opening, setOpening] = useState(0);
  if (section !== observed) {
    setObserved(section);
    if (section !== null) {
      // An exit can reverse before Radix unmounts. Reuse the window but
      // never revive a discarded form. Canceling Back keeps it held open.
      if (observed === null && !held) setOpening(value => value + 1);
      setHeld(false); setLeaving(false);
    }
    else if (!leaving && unsavedSections.size) setHeld(true);
  }

  const confirmDiscard = useCallback(() => confirm({
    title: t("ui.settingsOverlay.discardTitle"),
    description: t("ui.settingsOverlay.discardDescription"),
    action: t("ui.settingsOverlay.discard"),
    destructive: true,
  }), [confirm]);

  useEffect(() => {
    if (!held || !shown || saving) return;
    let current = true;
    void (unsavedSections.size ? confirmDiscard() : Promise.resolve(true)).then(discard => {
      if (!current) return;
      if (discard) setHeld(false);
      else { pushedRef.current = true; window.history.pushState(null, "", settingsUrl(shown)); }
    });
    return () => { current = false; };
  }, [held, shown, saving, unsavedSections.size, confirmDiscard, pushedRef]);

  const requestClose = useCallback(async () => {
    // A confirmation drawn by the section itself is answered first.
    if (saving || document.querySelector("dialog[open]")) return;
    if (unsavedSections.size && !(await confirmDiscard())) return;
    setLeaving(true);
    if (pushedRef.current) { pushedRef.current = false; window.history.back(); }
    else window.history.replaceState(null, "", settingsUrl(null));
  }, [saving, unsavedSections, confirmDiscard, pushedRef]);

  /**
   * A link inside the settings that leads to another page would drop unsaved
   * edits on the way out, so it asks before going. Links that stay in the
   * settings (another section, a part of this one) are left alone.
   */
  const guardLink = (event: React.MouseEvent) => {
    if (!unsavedSections.size || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = (event.target as Element).closest?.("a[href]");
    if (!(link instanceof HTMLAnchorElement) || link.target === "_blank" || link.hasAttribute("download")) return;
    const url = new URL(link.href);
    if (url.origin !== window.location.origin || url.searchParams.has(SETTINGS_PARAM)) return;
    if (url.hash && url.pathname === window.location.pathname && url.search === window.location.search) return;
    event.preventDefault();
    event.stopPropagation();
    if (saving) return;
    void confirmDiscard().then(discard => {
      if (!discard) return;
      setLeaving(true);
      router.push(`${url.pathname}${url.search}${url.hash}`);
    });
  };

  const select = useCallback((next: SettingsSectionId) => {
    clearAnchor();
    window.history.replaceState(null, "", settingsUrl(next));
  }, [clearAnchor]);

  const open = section !== null || held;
  useLayoutEffect(() => {
    // Reversing an exit reuses the node, so Radix's mount autofocus won't run again.
    const node = panel.current;
    if (open && node && !node.contains(document.activeElement)) node.focus({ preventScroll: true });
  }, [open]);
  return <Dialog.Root open={open} onOpenChange={next => { if (!next) void requestClose(); }}>
    <Dialog.Portal>
      <Dialog.Overlay ref={captureOpener} className="settings-scrim">
        {/* The overlay covers the window's own title row, so it carries the caption controls and the drag handle with it. */}
        {desktop ? <div className="settings-scrim-bar desktop-titlebar-drag"><WindowControls /></div> : null}
      </Dialog.Overlay>
      <Dialog.Content
        ref={panel}
        className="settings-window"
        aria-describedby={undefined}
        // Focus lands on the window itself, so opening with the mouse shows no focus ring; Tab enters the side list.
        onOpenAutoFocus={event => {
          event.preventDefault();
          const node = event.currentTarget as HTMLElement;
          const from = document.activeElement;
          if (from instanceof HTMLElement && from !== document.body) {
            const rect = from.getBoundingClientRect();
            node.style.transformOrigin = `${rect.left + rect.width / 2 - node.offsetLeft}px ${rect.top + rect.height / 2 - node.offsetTop}px`;
          }
          node.focus({ preventScroll: true });
        }}
        onCloseAutoFocus={event => restore(event, () => document.querySelector<HTMLElement>(".workspace-rail-inner:not([inert]) [data-settings-trigger]"))}
        onPointerDownOutside={event => { if ((event.target as Element | null)?.closest(".toast-stack, .settings-scrim-bar")) event.preventDefault(); }}
        onClickCapture={guardLink}
      >
        {shown ? <SettingsProviderScope key={opening}><SettingsWindow open={section !== null} section={shown} kept={unsavedSections} desktop={desktop} anchor={anchor} onAnchorShown={clearAnchor} onSelect={select} /></SettingsProviderScope> : null}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}

function SettingsWindow({ open, section, kept, desktop, anchor, onAnchorShown, onSelect }: { open: boolean; section: SettingsSectionId; kept: ReadonlySet<SettingsSectionId>; desktop: boolean; anchor: string | null; onAnchorShown: () => void; onSelect: (section: SettingsSectionId) => void }) {
  useLocale();
  const { saving } = useSettingsContext();
  const root = useRef<HTMLDivElement>(null);
  const groups = NAV_GROUPS();
  // Checking another tab and returning must not automatically pay for a retry.
  const sortAttempt = useRef<number | null>(null);
  const order = groups.flatMap(group => group.items.map(item => item.id));
  // The open section, plus any section left with unsaved edits: those stay
  // mounted out of sight so their edits are still there on return. Every other
  // section reads fresh data when it is opened again.
  const mounted = order.filter(id => id === section || kept.has(id));
  // Which way the reader moved in the list, so the section arrives from that side; the first one shown just fades in.
  const [arrival, setArrival] = useState<{ section: SettingsSectionId; direction: "none" | "down" | "up" }>({ section, direction: "none" });
  if (arrival.section !== section) setArrival({ section, direction: order.indexOf(section) < order.indexOf(arrival.section) ? "up" : "down" });
  // Storage is managed from the desktop app; the browser lists it only when a link opened it there.
  const visibleGroups = groups.map(group => ({ ...group, items: group.items.filter(item => item.id !== "storage" || desktop || section === "storage") }));

  // Keep arrow keys and the current tab aligned with the rendered navigation
  // even when resizing the window turns the side list into a scrolling row.
  const [orientation, setOrientation] = useState<"vertical" | "horizontal">("vertical");
  useEffect(() => {
    const list = root.current?.querySelector(".settings-window-tabs");
    if (!list) return;
    const observer = new ResizeObserver(() => {
      setOrientation(getComputedStyle(list).flexDirection === "row" ? "horizontal" : "vertical");
      list.querySelector('[role="tab"][data-state="active"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
    observer.observe(list);
    return () => observer.disconnect();
  }, [section]);

  // A link can point at one part of a section. That part may only appear once
  // the section has loaded, so it is looked for as the section fills in.
  useEffect(() => {
    const panel = root.current?.querySelector(`.settings-window-panel[data-state="active"]`);
    if (!anchor || !panel) return;
    const reveal = () => {
      const target = panel.querySelector(`#${CSS.escape(anchor)}`);
      if (!target) return false;
      target.scrollIntoView({ block: "start" });
      onAnchorShown();
      return true;
    };
    if (reveal()) return;
    const observer = new MutationObserver(() => { if (reveal()) observer.disconnect(); });
    observer.observe(panel, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [anchor, section, onAnchorShown]);

  return <Tabs ref={root} value={section} onValueChange={value => onSelect(value as SettingsSectionId)} orientation={orientation} className="settings-window-body">
    <aside className="settings-window-nav">
      <Dialog.Title className="settings-window-title">{t("nav.settings")}</Dialog.Title>
      <TabsList aria-label={t("ui.settings.settingsCategories")} className="settings-window-tabs">
        {visibleGroups.map(group => <Fragment key={group.label}>
          <div role="presentation" className="settings-window-group">{group.label}</div>
          {group.items.map(item => <TabsTrigger key={item.id} value={item.id} className="side-nav-item"><item.icon aria-hidden="true" />{item.label}</TabsTrigger>)}
        </Fragment>)}
      </TabsList>
    </aside>
    <Dialog.Close asChild>
      <Button className="settings-window-close" variant="ghost" size="icon-sm" disabled={saving} aria-label={t("ui.settingsOverlay.close")}><X aria-hidden="true" /></Button>
    </Dialog.Close>
    {/* Each section scrolls on its own, so one kept in the background is still where it was left. */}
    {mounted.map(id => <TabsContent key={id} value={id} forceMount className="settings-window-panel data-[state=inactive]:hidden">
      <SettingsSectionContext.Provider value={id}><div className="settings-window-page" data-direction={id === section ? arrival.direction : undefined}><SectionContent id={id} active={open && id === section} sortAttempt={sortAttempt} /></div></SettingsSectionContext.Provider>
    </TabsContent>)}
  </Tabs>;
}
