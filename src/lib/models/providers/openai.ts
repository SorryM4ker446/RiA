import { openAIEmbedding, openAIImage, supportsOpenAIEmbedding, supportsOpenAIImage } from "./openai-media";
import { createOpenAI } from "@ai-sdk/openai";
import { wrapLanguageModel } from "ai";
import { z } from "zod";
import { t, tf } from "@/lib/locale";
import { ApiError } from "@/lib/server/api-error";
import { modelProviders } from "../../../../electron/model-providers";
import { fetchPagedCatalog } from "./catalog-http";
import { closestEffort } from "./reasoning-effort";
import { responsesError } from "./responses-failure";
import { CatalogFetchError, type CatalogModel, type ModelProvider } from "./types";
import type { ReasoningCapability } from "../preferences-schema";

const { apiKeyEnv, displayName, baseURL } = modelProviders.openai;
export { baseURL as openAIBaseURL };
const apiKey = () => process.env[apiKeyEnv]?.trim();
const modelId = z.string().max(200).regex(/^[a-zA-Z0-9][\w.-]*$/);
const page = z.object({
  data: z.array(z.unknown()).max(10_000),
  has_more: z.boolean().optional(),
  last_id: z.string().max(512).nullish(),
});
const listedModel = z.object({ id: z.string().min(1).max(512), object: z.literal("model").optional() });

// GET /models includes speech, image and other endpoints and supplies no
// capabilities. Intersect the account's list with documented Responses
// families that accept function tools and images. Never infer from "gpt-".
// https://developers.openai.com/api/docs/models
export function openAIChatCapabilities(id: string) {
  if (!modelId.safeParse(id).success) return;
  const name = id.replace(/-\d{4}-\d{2}-\d{2}$/, "");
  const reasoning = (contextLength: number, efforts: NonNullable<ReasoningCapability["efforts"]>) => ({
    contextLength, maxOutputTokens: 128_000, reasoning: { mandatory: !efforts.includes("none"), efforts },
  });
  if (["gpt-4o", "gpt-4o-mini"].includes(name)) return { contextLength: 128_000, maxOutputTokens: 16_384, reasoning: null };
  if (["gpt-4.1", "gpt-4.1-mini", "gpt-4.1-nano"].includes(name)) return { contextLength: 1_047_576, maxOutputTokens: 32_768, reasoning: null };
  if (["gpt-5", "gpt-5-mini", "gpt-5-nano"].includes(name)) return reasoning(400_000, ["minimal", "low", "medium", "high"]);
  if (name === "gpt-5.1") return reasoning(400_000, ["none", "low", "medium", "high"]);
  if (["gpt-5.2", "gpt-5.4-mini", "gpt-5.4-nano"].includes(name)) return reasoning(400_000, ["none", "low", "medium", "high", "xhigh"]);
  if (["gpt-5.4", "gpt-5.5"].includes(name)) return reasoning(1_050_000, ["none", "low", "medium", "high", "xhigh"]);
  // The SDK permits "none" on these exact GPT-6 aliases, not their dated IDs.
  const optional = ["gpt-6-sol", "gpt-6-luna", "gpt-6.1-terra"];
  if (["gpt-5.6", "gpt-5.6-sol"].includes(name) || optional.includes(id)) return reasoning(1_050_000, ["none", "low", "medium", "high", "xhigh", "max"]);
  if (optional.includes(name) || name === "gpt-6.1-sol") return reasoning(1_050_000, ["low", "medium", "high", "xhigh", "max"]);
  // The workspace currently tracks one window. Plan against the lower
  // independent input ceiling on models that enforce one.
  if (["gpt-6.2-sol", "gpt-6.3-astra"].includes(name)) return reasoning(922_000, ["low", "medium", "high", "xhigh", "max"]);
}

export function supportsOpenAIWebSearch(id: string) {
  return Boolean(openAIChatCapabilities(id)) && !/^gpt-4\.1-nano(?:-|$)/.test(id);
}

export const openaiProvider = {
  id: "openai",
  displayName,
  protocol: modelProviders.openai.protocol,
  offeredModes: modelProviders.openai.modes,
  isConfigured: () => Boolean(apiKey()),
  isTrustedModelId: value => modelId.safeParse(value).success,
  reasoningOptions(preference, model) {
    const efforts = model?.reasoning?.efforts;
    if (!efforts?.length) return;
    const effort = preference.enabled
      ? preference.effort && closestEffort(preference.effort, efforts)
      : !model?.reasoning?.mandatory && efforts.includes("none") && "none";
    return effort ? { openai: { reasoningEffort: effort } } : undefined;
  },
  async fetchCatalog(mode, signal) {
    const key = apiKey();
    if (!key) throw new CatalogFetchError("unauthorized");
    const url = new URL(`${baseURL}/models`);
    const headers = { Authorization: "Bearer " + key };
    return fetchPagedCatalog({
      url, headers, signal, page, cursorParam: "after",
      model(value): CatalogModel | null | undefined {
        const row = listedModel.safeParse(value);
        if (!row.success) return null;
        const id = row.data.id;
        if (mode !== "chat") {
          const image = mode === "image";
          if (!(image ? supportsOpenAIImage(id) : supportsOpenAIEmbedding(id))) return;
          return {
            providerId: "openai", modelId: id, name: id, description: "", modes: [mode], outputs: [mode],
            supportsTools: false, supportsImageInput: image, endpointImageInput: image || null,
            ...(image && { imageConstraints: { maxReferences: 4, outputSupported: true } }),
            contextLength: null, providerSearch: false, pricing: {},
          };
        }
        const supported = openAIChatCapabilities(id);
        if (!supported) return;
        return {
          providerId: "openai", modelId: id, name: id, description: "", modes: ["chat"], outputs: ["text"],
          supportsTools: true, supportsImageInput: true, providerSupportsImageInput: true, supportsWebSearch: supportsOpenAIWebSearch(id),
          endpointImageInput: null, providerSearch: false, pricing: {}, ...supported,
        };
      },
    });
  },
  probeImageInput: async id => supportsOpenAIImage(id),
  createImageModel: id => openAIImage(destination(id, supportsOpenAIImage), id),
  createEmbeddingModel: id => openAIEmbedding(destination(id, supportsOpenAIEmbedding), id),
  createChatModel(id) {
    const key = apiKey();
    if (!key) throw new ApiError({ code: "CONFIGURATION_ERROR", message: tf("lib.chat.providerKeyMissing", { provider: displayName }), details: { fix: "apiKeys" } });
    return createResponsesModel(id, key, baseURL);
  },
} satisfies ModelProvider;

function destination(id: string, supported: (id: string) => boolean) {
  const key = apiKey();
  if (!key) throw new ApiError({ code: "CONFIGURATION_ERROR", message: tf("lib.chat.providerKeyMissing", { provider: displayName }), details: { fix: "apiKeys" } });
  if (!supported(id)) throw new ApiError({ code: "VALIDATION_ERROR", message: t("lib.models.notInCatalog") });
  return { apiKey: key, baseURL };
}

export function createResponsesModel(id: string, key: string, baseURL: string) {
  const model = createOpenAI({
    apiKey: key, baseURL,
    fetch: (input, init) => fetch(input, { ...init, redirect: "error", cache: "no-store" }),
  }).responses(id);
  return wrapLanguageModel({ model, middleware: {
    specificationVersion: "v3",
    // RiA owns history. Responses would otherwise store it and may turn
    // optional tool arguments into required ones during schema normalization.
    transformParams: async ({ params }) => ({
      ...params,
      providerOptions: { openai: { ...params.providerOptions?.openai, store: false } },
      tools: params.tools?.map(tool => tool.type === "function" ? { ...tool, strict: tool.strict ?? false } : tool),
    }),
    async wrapStream({ doStream }) {
      try { return await doStream(); }
      catch (error) { throw await responsesError(error); }
    },
    async wrapGenerate({ doGenerate }) {
      let result;
      try { result = await doGenerate(); }
      catch (error) { throw await responsesError(error); }
      type Item = { type: string; status?: string; id?: string; call_id?: string };
      const body = result.response?.body as { status?: string; incomplete_details?: unknown; output?: Item[] } | undefined;
      // A failed response without an error object can look like a normal stop.
      if (body?.status === "failed") return { ...result, finishReason: { unified: "error", raw: "failed" } };
      if (result.finishReason.unified !== "tool-calls") return result;
      // The SDK can expand one wire item into several calls. Validate the
      // original item IDs before assigning local IDs to the normalized calls.
      const ids = new Set<string>();
      if (body?.status !== "completed" || body.incomplete_details != null || !body.output || body.output.some(item => {
        if (item.type !== "function_call") return false;
        if (item.status !== "completed" || !item.id?.trim() || ids.has(item.id) || !item.call_id?.trim()) return true;
        ids.add(item.id);
        return false;
      })) {
        return { ...result, finishReason: { unified: "error", raw: "incomplete-tool-input" } };
      }
      return result;
    },
  } });
}
