import type { ModelRef } from "@/lib/models/preferences-schema";

export type SearchRoute = "deepseek-native" | "deepseek-search" | "openrouter";

/** Search always runs through the selected chat model's provider. */
export function resolveSearchRoute(ref?: ModelRef): SearchRoute | null {
  if (ref?.providerId === "deepseek" && process.env.DEEPSEEK_API_KEY?.trim()) {
    // This is the documented Responses capability, not a guessed model-family match.
    return ref.modelId === "deepseek-v4-pro" ? "deepseek-native" : "deepseek-search";
  }
  if (ref?.providerId === "openrouter" && process.env.OPENROUTER_API_KEY?.trim()) return "openrouter";
  return null;
}

export function searchConfigured(ref?: ModelRef): boolean {
  return ref ? resolveSearchRoute(ref) !== null : Boolean(process.env.DEEPSEEK_API_KEY?.trim() || process.env.OPENROUTER_API_KEY?.trim());
}

/** Only transport limits documented by the search services, not a RiA quota. */
export function searchResultLimit(route: SearchRoute | null): number | undefined {
  return route === "deepseek-search" ? 50 : route === "openrouter" ? 25 : undefined;
}
