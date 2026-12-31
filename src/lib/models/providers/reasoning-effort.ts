import { reasoningEfforts, type ReasoningCapability } from "../preferences-schema";
import type { ReasoningPreference } from "./types";

/** The offered level nearest the one asked for; the higher of two equally near ones. */
export function closestEffort(wanted: NonNullable<ReasoningPreference["effort"]>, offered: ReasoningCapability["efforts"]) {
  // With no list the model takes the common levels, and `max` is too new to assume.
  if (!offered) return wanted === "max" ? "high" : wanted;
  const rank = (effort: string) => reasoningEfforts.indexOf(effort as (typeof reasoningEfforts)[number]);
  return offered.filter(effort => effort !== "none").reduce<string>((best, effort) => {
    const gap = Math.abs(rank(effort) - rank(wanted)), bestGap = Math.abs(rank(best) - rank(wanted));
    return gap < bestGap || (gap === bestGap && rank(effort) > rank(best)) ? effort : best;
  }, offered.find(effort => effort !== "none") ?? wanted);
}
