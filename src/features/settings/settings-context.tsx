"use client";

import { createContext, useContext, useLayoutEffect, useId, useState, type ComponentProps, type ReactNode, type RefObject } from "react";
import { SETTINGS_PARAM, type SettingsSectionId } from "@/lib/settings/sections";

export type SettingsContextValue = {
  open: (section?: SettingsSectionId, anchor?: string) => void;
  /** The sections holding edits that are not saved yet. */
  unsavedSections: ReadonlySet<SettingsSectionId>;
  saving: boolean;
  markUnsaved: (id: string, section: SettingsSectionId, unsaved: boolean, saving?: boolean) => void;
  /** Whether opening added a history entry, so closing can go back over it instead of adding another. */
  pushedRef: RefObject<boolean>;
  anchor: string | null;
  clearAnchor: () => void;
};

export const SettingsContext = createContext<SettingsContextValue | null>(null);

/** The section a component is rendered in, so what it reports is filed under that section. */
export const SettingsSectionContext = createContext<SettingsSectionId | null>(null);

export function useSettingsContext() {
  const context = useContext(SettingsContext);
  if (!context) throw new Error("Settings are used outside SettingsProvider");
  return context;
}

/** Opens the settings overlay, at the default section when none is named. */
export function useOpenSettings() {
  return useSettingsContext().open;
}

type ProviderSection = "services" | "models";
type ProviderSelection = Partial<Record<ProviderSection, string>>;
const ProviderContext = createContext<{
  selected: ProviderSelection;
  select: (section: ProviderSection, id: string) => void;
} | null>(null);

/** Keep the two selections for this settings window, without persisting keys or changing chat defaults. */
export function SettingsProviderScope({ children }: { children: ReactNode }) {
  const [selected, setSelected] = useState<ProviderSelection>({});
  return <ProviderContext.Provider value={{
    selected, select: (section, id) => setSelected(current => ({ ...current, [section]: id })),
  }}>{children}</ProviderContext.Provider>;
}

export function useSettingsProvider(section: ProviderSection) {
  const { open } = useSettingsContext();
  const context = useContext(ProviderContext);
  if (!context) throw new Error("Provider selection requires a settings window");
  const openProvider = (target: ProviderSection, id: string) => {
    context.select(target, id);
    open(target, target === "models" ? "model-catalog" : "service-keys");
  };
  return [context.selected[section] ?? null, (id: string) => context.select(section, id), openProvider] as const;
}

/**
 * Reports that the calling section holds unsaved edits while `unsaved` is true.
 * Such a section stays open in the background while another one is viewed, and
 * closing the overlay asks before discarding it. Outside the overlay it does
 * nothing, so a section can also be shown elsewhere.
 */
export function useSettingsDirty(unsaved: boolean, saving = false) {
  const markUnsaved = useContext(SettingsContext)?.markUnsaved;
  const section = useContext(SettingsSectionContext);
  const id = useId();
  useLayoutEffect(() => {
    if (!markUnsaved || !section) return;
    markUnsaved(id, section, unsaved || saving, saving);
    return () => markUnsaved(id, section, false);
  }, [markUnsaved, section, unsaved, saving, id]);
}

/**
 * A link to a section of the settings. It keeps the page beneath and only
 * changes the overlay, so it works the same from a page and from inside the
 * overlay itself.
 */
export function SettingsLink({ section, anchor, onClick, ...props }: Omit<ComponentProps<"a">, "href"> & { section?: SettingsSectionId; anchor?: string }) {
  const { open } = useSettingsContext();
  return <a {...props} href={`?${SETTINGS_PARAM}=${section ?? ""}`} onClick={event => {
    onClick?.(event);
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    open(section, anchor);
  }} />;
}
