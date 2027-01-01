import { embeddingFetch, indexedEmbeddings } from "./indexed-embeddings";
import { mediaResponseFailed } from "./media-response";
import { chatCompletionResponse, withChatFailures } from "./chat-failure";
import { closestEffort } from "./reasoning-effort";
import { modelProviders } from "../../../../electron/model-providers";
import { fetchCatalogJson } from "./catalog-http";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { UnsupportedFunctionalityError } from "@ai-sdk/provider";
import { z } from "zod";
import { GENERATED_IMAGE_RESPONSE_BYTES } from "@/lib/media/limits-constants";
import { IMAGE_MEDIA_TYPES } from "@/lib/media/limits";
import { ApiError } from "@/lib/server/api-error";
import { t, tf } from "@/lib/locale";
import { readLimitedJson } from "@/lib/models/catalog-read";
import { inspectImage } from "./image-bytes";
import { providerAccessFailure } from "./access-failure";
import { libraryModes, reasoningEfforts, type ReasoningCapability } from "@/lib/models/preferences-schema";
import { openRouterImagePrices } from "@/lib/models/catalog-prices";
import { openRouterCatalogCapabilities, openRouterCatalogFields } from "@/lib/models/catalog-outputs";
import { CatalogFetchError, ImageResponseError, type CatalogGenerator, type CatalogModel, type ImageModelV3, type ModelProvider } from "@/lib/models/providers/types";

const catalogMaxBodyBytes = 8 * 1024 * 1024;
const openRouterSettings = {
  baseURL: "https://openrouter.ai/api/v1",
  fetch: async (input: RequestInfo | URL, init?: RequestInit) => chatCompletionResponse(await fetch(input, init), "openrouter"),
  get apiKey() { return requiredOpenRouterKey(); },
  get headers() {
    const headers: Record<string, string> = {};
    const title = (process.env.OPENROUTER_SITE_NAME ?? process.env.OPENROUTER_X_TITLE)?.trim();
    // Fetch expects byte strings. Preserve the title's UTF-8 bytes across
    // all three APIs without letting a malformed optional value block a call.
    if (title && !/\p{Cc}/u.test(title)) headers["X-OpenRouter-Title"] = Buffer.from(title).toString("latin1");
    const raw = process.env.OPENROUTER_HTTP_REFERER;
    if (raw && URL.canParse(raw)) {
      const url = new URL(raw);
      if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) {
        url.hash = "";
        headers["HTTP-Referer"] = url.href;
      }
    }
    return headers;
  },
};
const openrouter = createOpenRouter(openRouterSettings);
const optionalCount = z.number().int().nonnegative().optional().catch(undefined);
const imageUsage = z.object({
  usage: z.object({
    prompt_tokens: optionalCount, completion_tokens: optionalCount, total_tokens: optionalCount,
    cost: z.number().nonnegative().optional().catch(undefined),
  }).optional().catch(undefined),
});
const imageOutput = z.object({
  data: z.tuple([z.object({ b64_json: z.string().min(4), media_type: z.enum(IMAGE_MEDIA_TYPES).nullish() })]),
});
// An explicit refusal can be retried on a compatible fallback. A partial
// result, including a usage object without a price, is a different outcome.
const imageRefusal = z.strictObject({
  error: z.object({ message: z.string().trim().min(1), code: z.number().optional() }),
  usage: z.strictObject({ cost: z.literal(0) }).optional(),
  openrouter_metadata: z.unknown().optional(), user_id: z.string().optional(),
});

// The dedicated image catalog includes models that cannot use chat completions.
// Route edits and generation through the same endpoint, with one charge per call.
function createImageModel(modelId: string): ImageModelV3 {
  return {
    specificationVersion: "v3", provider: "openrouter", modelId, maxImagesPerCall: 1,
    async doGenerate({ prompt, files, n, mask, headers, size, aspectRatio, seed, abortSignal }) {
      abortSignal?.throwIfAborted();
      const key = requiredOpenRouterKey();
      if (mask || n !== 1) throw new UnsupportedFunctionalityError({ functionality: mask ? "image mask" : "multiple images" });
      const references = [];
      for (const file of files ?? []) {
        if (file.type !== "file" || !(IMAGE_MEDIA_TYPES as readonly string[]).includes(file.mediaType)) {
          throw new UnsupportedFunctionalityError({ functionality: "non-local or unsupported image reference" });
        }
        try { await inspectImage(file.data, file.mediaType, true); }
        catch { throw new ApiError({ code: "VALIDATION_ERROR", message: t("lib.media.invalidReferenceImage") }); }
        abortSignal?.throwIfAborted();
        const base64 = typeof file.data === "string" ? file.data : Buffer.from(file.data).toString("base64");
        references.push({ type: "image_url", image_url: { url: `data:${file.mediaType};base64,${base64}` } });
      }
      const requestHeaders = new Headers(openRouterSettings.headers);
      for (const [name, value] of Object.entries(headers ?? {})) if (value !== undefined) requestHeaders.set(name, value);
      requestHeaders.set("Content-Type", "application/json");
      requestHeaders.set("Authorization", `Bearer ${key}`);
      const timestamp = new Date();
      let response: Response | undefined;
      let body: unknown;
      try {
        response = await fetch(`${openRouterSettings.baseURL}/images`, {
          method: "POST", headers: requestHeaders, signal: abortSignal, cache: "no-store", redirect: "error",
          body: JSON.stringify({
            model: modelId, prompt: prompt || undefined, n, response_format: "b64_json", size, aspect_ratio: aspectRatio, seed,
            input_references: references.length ? references : undefined,
          }),
        });
        body = await readLimitedJson(response, response.ok ? GENERATED_IMAGE_RESPONSE_BYTES : 64 * 1024);
      } catch {
        abortSignal?.throwIfAborted();
        // A reset can arrive after the provider accepted the entire POST, even
        // before the first response header. Never re-submit on missing evidence.
        throw new ImageResponseError(response?.status, {}, true);
      }
      const usage = imageUsage.safeParse(body).data?.usage;
      const measurement = {
        usage: { inputTokens: usage?.prompt_tokens, outputTokens: usage?.completion_tokens, totalTokens: usage?.total_tokens },
        ...(usage?.cost === undefined ? {} : { providerMetadata: { openrouter: { images: [{ requestCost: usage.cost }] } } }),
      };
      const result = response.ok && !mediaResponseFailed(body) && imageOutput.safeParse(body).data?.data[0];
      const image = result && await inspectImage(result.b64_json, result.media_type, true).catch(() => null);
      if (!image) {
        // OpenRouter distinguishes no eligible route (503) from invalid or
        // missing upstream output (502). A zero price alone proves neither
        // that a timed-out request stopped nor that a partial output is safe.
        const { status } = response;
        const rejection = imageRefusal.safeParse(body).data;
        const refused = !!rejection && (rejection.error.code ?? status) === status
          && (status === 503 || (status >= 400 && status < 500 && status !== 408 && status !== 499));
        throw new ImageResponseError(status, measurement, !refused, providerAccessFailure({ statusCode: status, data: body }));
      }
      return { images: [image.bytes], warnings: [], response: { timestamp, modelId, headers: undefined }, ...measurement };
    },
  };
}

function openRouterKey() {
  return process.env[modelProviders.openrouter.apiKeyEnv]?.trim() ?? "";
}

function requiredOpenRouterKey() {
  const key = openRouterKey();
  if (!key) throw new ApiError({
    code: "CONFIGURATION_ERROR", message: tf("lib.chat.providerKeyMissing", { provider: modelProviders.openrouter.displayName }),
    details: { fix: "apiKeys" },
  });
  return key;
}

const openRouterModelIdSchema = openRouterCatalogFields.shape.id;
const rawModel = openRouterCatalogFields.extend({
  name: z.string().max(240).nullable().optional(), description: z.string().max(2000).nullable().optional(),
  context_length: z.number().int().positive().nullable().optional(),
  supported_parameters: z.union([z.array(z.string()), z.record(z.string(), z.unknown())]).nullable().optional(),
  reasoning: z.unknown().optional(),
  pricing: z.record(z.string(), z.unknown()).nullable().optional(),
  pricing_skus: z.record(z.string(), z.unknown()).nullable().optional(),
}).passthrough();

const catalogEnvelope = z.object({ data: z.array(z.unknown()).max(20_000) }).passthrough();

function referenceSupport(value: unknown) {
  if (typeof value === "boolean") return value;
  if (!value || typeof value !== "object") return null;
  const max = (value as { max?: unknown }).max;
  return typeof max === "number" && Number.isInteger(max) && max >= 0 ? max > 0 : null;
}

const imageEndpoints = z.object({ endpoints: z.array(z.object({
  supported_parameters: z.record(z.string(), z.unknown()).optional(),
})).max(500) });

function endpointImageInput(value: unknown) {
  const parsed = imageEndpoints.safeParse(value);
  if (!parsed.success || !parsed.data.endpoints.length) return null;
  const support = parsed.data.endpoints.map(endpoint => referenceSupport(endpoint.supported_parameters?.input_references));
  // Price-only details give no evidence for or against image editing.
  return support.includes(true) ? true : support.includes(null) ? null : false;
}

const declaredReasoning = z.object({ mandatory: z.boolean(), supported_efforts: z.array(z.string()).nullish() });

/**
 * A malformed field reads as not stated rather than failing the row, and a model
 * that lists the parameter without describing it is not known to be switchable.
 */
function reasoningCapability(declared: unknown, parameterNames: string[]): ReasoningCapability | null | undefined {
  const parsed = declaredReasoning.safeParse(declared);
  if (!parsed.success) return parameterNames.includes("reasoning") ? undefined : null;
  const efforts = reasoningEfforts.filter(effort => parsed.data.supported_efforts?.includes(effort));
  return { mandatory: parsed.data.mandatory, ...(efforts.length ? { efforts } : {}) };
}

const isGenerator = (item: CatalogModel | { generator: CatalogGenerator }): item is { generator: CatalogGenerator } => "generator" in item;

const referenceRange = z.object({ min: optionalCount, max: optionalCount });
const imageFormats = z.object({ values: z.array(z.string()).min(1) });
function imageConstraints(parameters: Record<string, unknown> | string[]) {
  if (Array.isArray(parameters)) return {};
  const range = referenceRange.safeParse(parameters.input_references).data;
  const formats = imageFormats.safeParse(parameters.output_format).data?.values;
  return {
    ...(range?.min !== undefined && { minReferences: range.min }),
    ...(range?.max !== undefined && { maxReferences: range.max }),
    ...(formats && { outputSupported: formats.some(format => {
      const type = format.trim().toLowerCase().replace(/^image\//, "");
      return type === "jpg" || IMAGE_MEDIA_TYPES.some(mediaType => mediaType === `image/${type}`);
    }) }),
  };
}

function normalizeOpenRouterRow(value: unknown, mode: (typeof libraryModes)[number]): CatalogModel | { generator: CatalogGenerator } | null {
  const parsed = rawModel.safeParse(value);
  if (!parsed.success) return null;
  const row = parsed.data;
  const { maxOutputTokens, outputDeclarations, outputs, imageInput, supported } = openRouterCatalogCapabilities(row, mode);
  // Any video output rules out chat, even on a row with no completion
  // capacity. Only unanimous image declarations can add an image capability.
  const video = outputs.includes("video");
  if (mode === "chat" && (video || (maxOutputTokens !== 0 && outputs.includes("image")))) {
    const media: CatalogGenerator["outputs"] = [];
    if (maxOutputTokens !== 0 && outputDeclarations.every(types => types.includes("image"))) media.push("image");
    if (video) media.push("video");
    return { generator: { modelId: row.id, outputs: media } };
  }
  if (!supported) return null;
  const parameters = row.supported_parameters ?? [];
  const parameterNames = Array.isArray(parameters) ? parameters : Object.keys(parameters);
  return {
    providerId: "openrouter",
    modelId: row.id,
    name: row.name?.trim() || row.id,
    description: row.description?.slice(0, 2000) ?? "",
    modes: [mode],
    ...(mode === "image" ? { imageConstraints: imageConstraints(parameters) } : {}),
    ...(imageInput !== undefined && { providerSupportsImageInput: imageInput }),
    supportsImageInput: imageInput ?? parameterNames.some(x => x === "image" || x === "input_image" || (mode === "image" && x === "input_references")),
    endpointImageInput: null,
    supportsTools: mode === "chat" && parameterNames.some(x => ["tools", "tool_choice"].includes(x)),
    ...(mode === "chat" ? { outputs } : {}),
    ...(mode === "chat" && row.supported_parameters == null && { toolsUnspecified: true }),
    // The :online variant enables a web plugin on ordinary chat requests.
    // A search price or optional parameter alone does not activate it.
    providerSearch: /:online$/.test(row.id),
    ...(mode === "chat" ? { reasoning: reasoningCapability(row.reasoning, parameterNames) } : {}),
    contextLength: row.context_length && row.top_provider?.context_length ? Math.min(row.context_length, row.top_provider.context_length) : row.context_length ?? row.top_provider?.context_length ?? null,
    maxOutputTokens: maxOutputTokens || null,
    pricing: Object.fromEntries(Object.entries({ ...row.pricing_skus, ...row.pricing }).filter(([k, v]) => k.length <= 40 && ["string", "number"].includes(typeof v) && String(v).length <= 80).slice(0, 12).map(([k, v]) => [k, String(v)])),
  };
}

const openRouterCatalogUrls: Record<(typeof libraryModes)[number], string> = {
  chat: "https://openrouter.ai/api/v1/models?output_modalities=text",
  image: "https://openrouter.ai/api/v1/images/models",
  embedding: "https://openrouter.ai/api/v1/embeddings/models",
};

async function fetchOpenRouterCatalog(mode: (typeof libraryModes)[number], signal: AbortSignal) {
  const key = openRouterKey();
  const decoded = await fetchCatalogJson(openRouterCatalogUrls[mode], key ? { Authorization: "Bearer " + key } : {}, signal, catalogMaxBodyBytes);
  const envelope = catalogEnvelope.safeParse(decoded);
  if (!envelope.success) throw new CatalogFetchError("invalidShape");
  const seen = new Set<string>();
  const models: CatalogModel[] = [];
  const generators = new Map<string, CatalogGenerator>();
  let invalidRows = 0;
  // A handful of malformed or duplicated rows is normal for a live third-party
  // feed and says nothing about the rows that parsed cleanly. Discarding the
  // whole catalog over a few bad entries reported "unavailable" with zero
  // models while the rest were perfectly usable, so the count travels back as
  // a warning and only an entirely empty result is a failure.
  for (const value of envelope.data.data) {
    const item = normalizeOpenRouterRow(value, mode);
    // Left out on purpose, not malformed: it is not counted as a skipped row.
    if (!item) { invalidRows++; continue; }
    if (isGenerator(item)) {
      const { modelId, outputs } = item.generator;
      const previous = generators.get(modelId);
      generators.set(modelId, previous ? { modelId, outputs: [...new Set([...previous.outputs, ...outputs])] } : item.generator);
      continue;
    }
    const model: CatalogModel = item;
    if (seen.has(model.modelId)) { invalidRows++; continue; }
    seen.add(model.modelId);
    models.push(model);
  }
  if (models.length === 0 && generators.size === 0) throw new CatalogFetchError("emptyCatalog", invalidRows ? String(invalidRows) : undefined);
  if (mode === "chat") {
    // A separate text row can coexist with image generation, but conflicting
    // video outputs in this response rule out chat regardless of row order.
    for (const [id, generator] of generators) {
      if (seen.has(id) && !generator.outputs.includes("video")) generators.delete(id);
    }
    return { models: models.filter(model => !generators.has(model.modelId)), invalidRows, generators: [...generators.values()] };
  }
  if (mode === "image") {
    // Price discovery is bounded and shares the catalog's cancellation. Never
    // follow the feed's endpoint URLs: construct them on the trusted API host.
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(6, models.length) }, async () => {
      while (next < models.length) {
        const model = models[next++];
        model.priceInfo = { rates: [], updatedAt: null, error: true };
        if (signal.aborted || key !== openRouterKey()) continue;
        const controller = new AbortController();
        const abort = () => controller.abort();
        signal.addEventListener("abort", abort, { once: true });
        const timer = setTimeout(abort, 3_000);
        try {
          const [author, slug] = model.modelId.split("/");
          const response = await fetch(`https://openrouter.ai/api/v1/images/models/${encodeURIComponent(author)}/${encodeURIComponent(slug)}/endpoints`, {
            method: "GET", cache: "no-store", redirect: "error", signal: controller.signal,
            headers: { Accept: "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
          });
          if (!response.ok) { await response.body?.cancel(); continue; }
          const details = await readLimitedJson(response, 512 * 1024);
          model.endpointImageInput = endpointImageInput(details);
          const prices = openRouterImagePrices(details);
          model.priceInfo = { ...prices, updatedAt: new Date().toISOString() };
        } catch {
          // Missing optional prices must not make a usable model disappear.
        } finally {
          clearTimeout(timer);
          signal.removeEventListener("abort", abort);
        }
      }
    }));
  }
  return { models, invalidRows };
}

const transport = { protocol: modelProviders.openrouter.protocol, sdkFormat: "openrouter" } as const;

export const openRouterProvider = {
  id: "openrouter",
  displayName: modelProviders.openrouter.displayName,
  isTrustedModelId: (value) => openRouterModelIdSchema.safeParse(value).success,
  ...transport,
  offeredModes: modelProviders.openrouter.modes,
  isConfigured: () => Boolean(openRouterKey()),
  // With no effort chosen nothing is sent, so the model's own default stands. A
  // model that must reason rejects being turned off, and one not known to be
  // switchable is left alone rather than risking that refusal on every message.
  reasoningOptions: (preference, model) => {
    const capability = model?.reasoning;
    if (capability === null) return undefined;
    if (!preference.enabled) {
      if (!capability || capability.mandatory) return undefined;
      return { openrouter: { reasoning: capability.efforts?.includes("none") ? { effort: "none" } : { enabled: false } } };
    }
    return preference.effort ? { openrouter: { reasoning: { effort: closestEffort(preference.effort, capability?.efforts) } } } : undefined;
  },
  fetchCatalog: fetchOpenRouterCatalog,
  createChatModel: (modelId) => withChatFailures(openrouter(modelId), transport),
  createImageModel,
  createEmbeddingModel: (modelId) => indexedEmbeddings(createOpenRouter({
    ...openRouterSettings, fetch: embeddingFetch("openrouter"),
  }).textEmbeddingModel(modelId), "openrouter"),
  probeImageInput: async (modelId) => {
    if (!openRouterModelIdSchema.safeParse(modelId).success) return null;
    const [author, slug] = modelId.split("/");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    try {
      const response = await fetch(`https://openrouter.ai/api/v1/images/models/${encodeURIComponent(author)}/${encodeURIComponent(slug)}/endpoints`, {
        method: "GET", cache: "no-store", redirect: "error", signal: controller.signal,
        headers: { Accept: "application/json", ...(openRouterKey() ? { Authorization: `Bearer ${openRouterKey()}` } : {}) },
      });
      if (!response.ok) { await response.body?.cancel(); return null; }
      return endpointImageInput(await readLimitedJson(response, 2 * 1024 * 1024));
    } catch { return null; }
    finally { clearTimeout(timer); }
  },
} satisfies ModelProvider;
