import { resolveSearchRoute, prepareProviderSearch, SearchResponseError, type SearchRoute } from "./provider-search";
import type { ModelRef } from "@/lib/models/preferences-schema";
import { beforeLibrarySubmission, withModelLease } from "@/lib/models/preferences";
import { t } from "@/lib/locale";
import { beginModelAttempt } from "@/lib/models/call-controls";
import { recordModelAttempt } from "@/lib/models/usage";
import { ApiError } from "@/lib/server/api-error";
import type { ToolSkipReason } from "../types";
import type { WebSearchInput } from "./inputs";
export type { WebSearchInput } from "./inputs";

export type WebSearchResultItem = {
  title: string;
  url: string;
  snippet: string;
  score: number | null;
  source: SearchRoute;
};

export type WebSearchOutput = {
  /**
   * Set when no lookup was made, and why. Absent on a search that ran. A
   * caller cannot tell "found nothing" from "never looked" without it.
   */
  skipped?: "resultBudget" | ToolSkipReason;

  query: string;
  results: WebSearchResultItem[];
  requestId?: string;
  provider?: WebSearchResultItem["source"];
  evidenceSummary?: string;
  usage?: { searchRequests: number | null; costUsd: number | null };
};

export async function runWebSearch(input: WebSearchInput, signal?: AbortSignal, modelRef?: ModelRef,
  options: { beforeSubmit?: () => Promise<void>; scheduled?: boolean } = {}): Promise<WebSearchOutput> {
  const route = resolveSearchRoute(modelRef);
  const unavailable = () => new ApiError({ code: "CONFIGURATION_ERROR", message: t("lib.tools.webSearchNotConfigured") });
  if (!route || !modelRef) throw unavailable();
  if (signal?.aborted) throw new ApiError({ code: "TIMEOUT", message: "Web search was cancelled." });
  const ref = modelRef;
  const started = Date.now();
  // A failed provider search is reported as is. It is never repeated on another
  // engine, which could bypass access policies or duplicate a billable search.
  return withModelLease("chat", ref, async model => {
    if (resolveSearchRoute(model) !== route) throw unavailable();
    const request = prepareProviderSearch(route, input, ref);
    // Only the standalone DeepSeek Search API omits the selected model.
    const admission = await beginModelAttempt({ mode: "chat", ref, source: "tool", ...request.admission,
      background: options.scheduled, signal, intent: route === "deepseek-search" ? "search" : "call" });
    try {
      await options.beforeSubmit?.();
      // A lease keeps the entry in the library. A catalog refresh can still
      // revoke hosted search while this request waits for admission.
      await beforeLibrarySubmission(admission.access, signal, current => {
        if (resolveSearchRoute(current) !== route) throw unavailable();
      });
      signal?.throwIfAborted();
      const result = await request.execute(signal);
      await recordModelAttempt({ attemptId: admission.id, access: admission.access, source: "tool", mode: "chat", modelId: ref.modelId, modelProvider: ref.providerId, started, usage: result.usage, metadata: result.metadata, rate: admission.rate });
      return result.output;
    } catch (error) {
      const receipt = error instanceof SearchResponseError ? error.receipt : undefined;
      await recordModelAttempt({ attemptId: admission.id, access: admission.access, source: "tool", mode: "chat", modelId: ref.modelId, modelProvider: ref.providerId, started, error, ...receipt });
      throw error;
    }
  });
}
