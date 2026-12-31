import type { ModelRef } from "@/lib/models/preferences-schema";
import { supportsOpenAIWebSearch } from "@/lib/models/providers/openai";
import { isGatewayId, modelProviders, providerIds, type BuiltinProviderId } from "../../../electron/model-providers";

export type SearchRoute = "deepseek-native" | "deepseek-search" | "openrouter" | "openai" | "anthropic";
type SearchModel = ModelRef & { supportsWebSearch?: boolean };

function configured(id: BuiltinProviderId) {
  const provider = modelProviders[id];
  return provider?.webSearch && Boolean(process.env[provider.apiKeyEnv]?.trim());
}

/** Search always runs through the selected chat model's provider. */
export function resolveSearchRoute(ref?: SearchModel): SearchRoute | null {
  if (!ref || ref.supportsWebSearch === false || isGatewayId(ref.providerId) || !configured(ref.providerId)) return null;
  if (ref.providerId === "deepseek") {
    // This is the documented Responses capability, not a guessed model-family match.
    return ref.modelId === "deepseek-v4-pro" ? "deepseek-native" : "deepseek-search";
  }
  if (ref.providerId === "openrouter") return "openrouter";
  if (ref.providerId === "openai" && supportsOpenAIWebSearch(ref.modelId)) return "openai";
  if (ref.providerId === "anthropic" && ref.modelId.startsWith("claude-")) return "anthropic";
  return null;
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
