import { isModelModeAvailable, type ModelLibraryItem, type ModelRef } from "@/lib/models/preferences-schema";
import { getModelProvider } from "@/lib/models/providers";
import { supportsOpenAIWebSearch } from "@/lib/models/providers/openai";
import { providerIds, type modelProviders, type BuiltinProviderId, type ProviderId } from "../../../electron/model-providers";

export type SearchProviderId = {
  [Id in BuiltinProviderId]: (typeof modelProviders)[Id] extends { webSearch: true } ? Id : never;
}[BuiltinProviderId];
type SearchModel = (ModelRef & { supportsWebSearch?: boolean }) | ModelLibraryItem;

// Every built-in that advertises search must select its own transport.
const searchRoutes = {
  // DeepSeek documents Responses search for this exact model.
  deepseek: id => id === "deepseek-v4-pro" ? "deepseek-native" : "deepseek-search",
  openrouter: () => "openrouter",
  openai: id => supportsOpenAIWebSearch(id) ? "openai" : null,
  anthropic: id => id.startsWith("claude-") ? "anthropic" : null,
} satisfies { [Id in SearchProviderId]: (modelId: string) => Id | `${Id}-${string}` | null };
export type SearchRoute = NonNullable<ReturnType<(typeof searchRoutes)[SearchProviderId]>>;

function configured(id: ProviderId): id is SearchProviderId {
  return Object.hasOwn(searchRoutes, id) && getModelProvider(id).isConfigured();
}

/** Search always runs through the selected chat model's provider. */
export function resolveSearchRoute(ref?: SearchModel | null): SearchRoute | null {
  if (!ref || ref.supportsWebSearch === false || !configured(ref.providerId)) return null;
  if ("modes" in ref && !isModelModeAvailable(ref, "chat")) return null;
  return searchRoutes[ref.providerId](ref.modelId);
}

export function searchConfigured(ref?: SearchModel): boolean {
  return ref ? resolveSearchRoute(ref) !== null : providerIds.some(configured);
}

/** Chat failover does not authorize a second provider to receive a paid
 * lookup. Within a provider, bind it to the model that issued the call. */
export function bindSearchRoute(selected: ModelRef | undefined, active: () => ModelRef) {
  const target = { ...active() };
  return {
    target,
    canSubmit() {
      const current = active();
      return selected?.providerId === target.providerId && current.providerId === target.providerId
        && current.modelId === target.modelId && searchConfigured(target);
    },
  };
}

/** Only transport limits documented by the search services, not a RiA quota. */
export function searchResultLimit(route: SearchRoute | null): number | undefined {
  return route === "deepseek-search" ? 50 : route === "openrouter" ? 25 : undefined;
}
