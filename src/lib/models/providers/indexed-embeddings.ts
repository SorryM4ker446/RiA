import { APICallError, wrapEmbeddingModel } from "ai";
import { safeParseJSON } from "@ai-sdk/provider-utils";
import { reportedCost } from "../response-finish";
import { providerAccessFailure } from "./access-failure";
import { mediaFetch, mediaResponseFailed } from "./media-response";
import { EmbeddingResponseError, type EmbeddingModelV3 } from "./types";

type Protocol = "openai" | "openrouter";

function embeddingFailure(protocol: Protocol, body: unknown, statusCode?: number) {
  const usage = (body as { usage?: { prompt_tokens?: unknown; input_tokens?: unknown } } | null)?.usage;
  const tokens = usage?.prompt_tokens ?? usage?.input_tokens;
  const cost = reportedCost(body);
  return new EmbeddingResponseError({
    ...(typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens >= 0 && { usage: { tokens } }),
    ...(cost !== undefined && { providerMetadata: { [protocol]: { cost } } }),
  }, statusCode, providerAccessFailure({ statusCode, data: body }));
}

export function embeddingFetch(protocol: Protocol) {
  // Accommodate a full indexing batch of 50 vectors at 16,384 dimensions
  // and up to 32 bytes per JSON coordinate, including separators.
  return mediaFetch(32 * 1024 * 1024, (body, status) => {
    if (mediaResponseFailed(body)) throw embeddingFailure(protocol, body, status);
  });
}

/** Both SDKs return vectors in response order. Restore the row-to-input mapping before indexing. */
export function indexedEmbeddings(model: EmbeddingModelV3, protocol: Protocol, defaultWidth?: number) {
  return wrapEmbeddingModel({ model, middleware: {
    specificationVersion: "v3",
    async wrapEmbed({ params, doEmbed }) {
      let result;
      try {
        result = await doEmbed();
      } catch (error) {
        // Invalid rows and HTTP errors can carry the only copy of a charge.
        if (APICallError.isInstance(error) && error.responseBody) {
          const parsed = await safeParseJSON({ text: error.responseBody });
          if (parsed.success) {
            const failure = embeddingFailure(protocol, parsed.value, error.statusCode);
            if (failure.measurement.usage || failure.measurement.providerMetadata) throw failure;
          }
        }
        throw error;
      }
      const body = result.response?.body as { data?: { index?: number }[] } | undefined;
      const data = body?.data;
      const cost = reportedCost(body);
      const providerMetadata = protocol === "openai" && cost !== undefined
        ? { ...result.providerMetadata, openai: { ...result.providerMetadata?.openai, cost } } : result.providerMetadata;
      const width = result.embeddings[0]?.length;
      const requested = params.providerOptions?.[protocol]?.dimensions;
      const expected = typeof requested === "number" ? requested : defaultWidth;
      const invalid = () => new EmbeddingResponseError({ usage: result.usage, providerMetadata });
      if (!width || width > 16384 || (expected !== undefined && expected !== width)
        || !Array.isArray(data) || data.length !== params.values.length || data.length !== result.embeddings.length) {
        throw invalid();
      }
      // OpenRouter also accepts batches that omit every index. Mixed batches are ambiguous.
      const positional = protocol === "openrouter" && data.every(row => row?.index === undefined);
      const embeddings: number[][] = [];
      for (const [position, row] of data.entries()) {
        const index = positional ? position : row?.index;
        const vector = result.embeddings[position];
        if (index == null || !Number.isInteger(index) || index < 0 || index >= data.length || embeddings[index]
          || vector.length !== width || !vector.every(n => Number.isFinite(Math.fround(n))) || !vector.some(n => Math.fround(n) !== 0)) {
          throw invalid();
        }
        embeddings[index] = vector;
      }
      return { ...result, embeddings, providerMetadata };
    },
  } });
}
