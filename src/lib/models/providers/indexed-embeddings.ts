import { wrapEmbeddingModel } from "ai";
import { reportedCost } from "../response-finish";
import { EmbeddingResponseError, type EmbeddingModelV3 } from "./types";

/** Both SDKs return vectors in response order. Restore the row-to-input mapping before indexing. */
export function indexedEmbeddings(model: EmbeddingModelV3, protocol: "openai" | "openrouter", defaultWidth?: number) {
  return wrapEmbeddingModel({ model, middleware: {
    specificationVersion: "v3",
    async wrapEmbed({ params, doEmbed }) {
      const result = await doEmbed();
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
