import { useEffect, useState } from "react";
import type { CatalogState } from "@/lib/models/catalog";
import type { LibraryMode, ProviderId } from "@/lib/models/preferences-schema";

/**
 * Model preferences are edited in the settings window while the chat page
 * stays mounted underneath it. Each successful change is announced here, so the
 * chat page reads the library and defaults again instead of offering the ones
 * it loaded when it opened.
 */
const MODEL_PREFERENCES_CHANGED = "ria:model-preferences-changed";

export function announceModelPreferencesChanged() {
  window.dispatchEvent(new Event(MODEL_PREFERENCES_CHANGED));
}

export function onModelPreferencesChanged(listener: () => void): () => void {
  window.addEventListener(MODEL_PREFERENCES_CHANGED, listener);
  return () => window.removeEventListener(MODEL_PREFERENCES_CHANGED, listener);
}

/** Re-run a mounted selector's existing read without replacing its draft. */
export function useModelPreferencesVersion() {
  const [version, setVersion] = useState(0);
  useEffect(() => onModelPreferencesChanged(() => setVersion(value => value + 1)), []);
  return version;
}

export type CatalogResponse = { catalogs: Record<string, Partial<Record<LibraryMode, CatalogState>>> };
export type CatalogRefresh = { providerId: ProviderId; modes: readonly LibraryMode[]; request: Promise<CatalogResponse>; signal: AbortSignal };
const pending = new Set<CatalogRefresh>();
const subscribers = new Set<(refresh: CatalogRefresh) => void>();

// A key change can refresh a directory while its panel opens, closes or
// switches providers. Share the in-flight request only. Once it settles the
// next panel reads the service's own cache.
export async function shareCatalogRefresh(refresh: CatalogRefresh) {
  pending.add(refresh);
  try {
    for (const listener of subscribers) listener(refresh);
    return await refresh.request;
  } finally {
    pending.delete(refresh);
  }
}

export function onCatalogRefresh(listener: (refresh: CatalogRefresh) => void) {
  subscribers.add(listener);
  for (const refresh of pending) listener(refresh);
  return () => { subscribers.delete(listener); };
}
