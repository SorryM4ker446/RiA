import type { CatalogState } from "@/lib/models/catalog";
import type { CatalogFailureReason } from "@/lib/models/providers";
import { getModelProvider, listModelProviders } from "@/lib/models/providers";
import { modelRefKey, type LibraryMode, type ModelLibraryItem, type ModelPreferences, type ModelRef } from "@/lib/models/preferences-schema";

/** Configuration is a prerequisite, independent of directory hints or a
 * particular model's access. Submission still checks the active credential. */
export function modelConfigured(ref: ModelRef) {
  return getModelProvider(ref.providerId).isConfigured();
}

/** A summary cannot spend its whole output allowance on visible text when
 * the selected model reserves some of it for reasoning. */
export function usesReasoning(model: ModelLibraryItem, preference: ModelPreferences["thinking"]) {
  return !!model.reasoning?.mandatory || preference.enabled && !!getModelProvider(model.providerId).reasoningOptions?.(preference, model);
}

/** Catalog hints never authorize or forbid generation. A manual gateway ID
 * can be absent from its directory and still be usable. */
type State = "ready" | "unconfigured" | "catalogUnavailable" | "notChecked" | "notInCatalog" | "denied";
export type ModelAvailability = {
  state: State;
  reason: CatalogFailureReason | null;
  byMode?: Partial<Record<LibraryMode, State>>;
};
export type LibraryAvailability = Record<string, ModelAvailability>;

function modeAvailability(item: ModelLibraryItem, mode: LibraryMode, catalog?: CatalogState): ModelAvailability {
  if (item.accessDenied?.[mode]) return { state: "denied", reason: null };
  if (item.verifiedModes?.includes(mode)) return { state: "ready", reason: null };
  if (catalog?.failure) return { state: "catalogUnavailable", reason: catalog.failure };
  if (!catalog?.fetchedAt) return { state: "notChecked", reason: null };
  const listed = catalog.models.some(row => row.modelId === item.modelId && !row.unlisted);
  return { state: listed ? "ready" : "notInCatalog", reason: null };
}

export function resolveLibraryAvailability(
  preferences: ModelPreferences,
  catalogs: Record<string, Record<string, CatalogState>>,
): LibraryAvailability {
  const availability: LibraryAvailability = {};
  for (const item of preferences.library) {
    const key = modelRefKey(item);
    if (!modelConfigured(item)) {
      availability[key] = { state: "unconfigured", reason: null };
      continue;
    }
    const modes = item.modes.filter(mode => !item.unavailableModes?.includes(mode));
    const states = modes.map(mode => modeAvailability(item, mode, catalogs[item.providerId]?.[mode]));
    const summary = states.find(value => value.state === "denied")
      ?? states.find(value => value.state !== "ready") ?? states[0] ?? { state: "notInCatalog", reason: null };
    availability[key] = modes.length > 1 && states.some(entry => entry.state !== summary.state)
      ? { ...summary, byMode: Object.fromEntries(modes.map((mode, i) => [mode, states[i].state])) }
      : summary;
  }
  return availability;
}

/**
 * Whether this instance holds each provider's credentials. The page reads it
 * before any call so a missing key is a sentence in the interface rather than a
 * failed request.
 */
export function describeProviders() {
  return listModelProviders().map(provider => ({
    providerId: provider.id,
    displayName: provider.displayName,
    configured: provider.isConfigured(),
    ...(provider.revision && { modes: provider.offeredModes }),
  }));
}
