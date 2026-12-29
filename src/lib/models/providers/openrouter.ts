import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { UnsupportedFunctionalityError } from "@ai-sdk/provider";
import { z } from "zod";
import { GENERATED_IMAGE_RESPONSE_BYTES, MEDIA_LIMITS } from "@/lib/media/limits-constants";
import { IMAGE_MEDIA_TYPES } from "@/lib/media/limits";
import { BodyReadError, readLimitedJson } from "@/lib/models/catalog-read";
import { imageDimensions } from "@/lib/models/input-size";
import { libraryModes, reasoningEfforts, type ReasoningCapability } from "@/lib/models/preferences-schema";
import { openRouterImagePrices } from "@/lib/models/catalog-prices";
import { openRouterCatalogCapabilities, openRouterCatalogFields } from "@/lib/models/catalog-outputs";
import { CatalogFetchError, ImageResponseError, type CatalogGenerator, type CatalogModel, type ImageModelV3, type ModelProvider, type ReasoningPreference } from "@/lib/models/providers/types";

const catalogMaxBodyBytes = 8 * 1024 * 1024;
const openRouterSettings = {
  baseURL: "https://openrouter.ai/api/v1",
  apiKey: process.env.OPENROUTER_API_KEY,
  headers: {
    ...(process.env.OPENROUTER_HTTP_REFERER ? { "HTTP-Referer": process.env.OPENROUTER_HTTP_REFERER } : {}),
    ...((process.env.OPENROUTER_SITE_NAME ?? process.env.OPENROUTER_X_TITLE)
      ? { "X-OpenRouter-Title": process.env.OPENROUTER_SITE_NAME ?? process.env.OPENROUTER_X_TITLE! }
      : {}),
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
  error: z.object({ message: z.string().trim().min(1) }),
  openrouter_metadata: z.unknown().optional(), user_id: z.string().optional(),
});

async function decodeImageResult({ b64_json: encoded, media_type: declared }: z.infer<typeof imageOutput>["data"][0]) {
  if (encoded.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) ||
      Buffer.byteLength(encoded, "base64") > MEDIA_LIMITS.generatedImageBytes) return null;
  const bytes = Buffer.from(encoded, "base64");
  // Keep non-raster input away from the native decoder. Match the pixel limit
  // for local image reads, counting all pages of an animated result together.
  const limitInputPixels = 25_000_000;
  const size = imageDimensions(bytes);
  if (!size || size.width * size.height > limitInputPixels) return null;
  const { default: sharp } = await import("sharp");
  const image = sharp(bytes, { failOn: "warning", limitInputPixels, pages: -1 });
  const info = await image.metadata();
  const mediaType = `image/${info.format}`;
  if (!IMAGE_MEDIA_TYPES.some(type => type === mediaType) || (declared && declared !== mediaType) ||
      info.width * info.height > limitInputPixels) return null;
  // Metadata alone can succeed even if the pixel data is truncated or corrupt.
  await image.stats();
  return bytes;
}

// The dedicated image catalog includes models that cannot use chat completions.
// Route edits and generation through the same endpoint, with one charge per call.
function createImageModel(modelId: string): ImageModelV3 {
  return {
    specificationVersion: "v3", provider: "openrouter", modelId, maxImagesPerCall: 1,
    async doGenerate({ prompt, files, n, mask, headers, size, aspectRatio, seed, abortSignal }) {
      abortSignal?.throwIfAborted();
      const key = openRouterKey();
      if (!key) throw new ImageResponseError(401);
      if (mask || n !== 1) throw new UnsupportedFunctionalityError({ functionality: mask ? "image mask" : "multiple images" });
      const references = files?.map(file => {
        if (file.type !== "file" || !(IMAGE_MEDIA_TYPES as readonly string[]).includes(file.mediaType)) {
          throw new UnsupportedFunctionalityError({ functionality: "non-local or unsupported image reference" });
        }
        const base64 = typeof file.data === "string" ? file.data : Buffer.from(file.data).toString("base64");
        return { type: "image_url", image_url: { url: `data:${file.mediaType};base64,${base64}` } };
      });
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
            input_references: references?.length ? references : undefined,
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
      const result = response.ok && imageOutput.safeParse(body).data?.data[0];
      const image = result && await decodeImageResult(result).catch(() => null);
      if (!image) {
        // A gateway timeout can carry a complete error envelope even while
        // generation continues at the upstream provider.
        const timedOut = response.status === 504 || response.status === 524;
        const uncertain = usage?.cost === undefined && (response.ok || timedOut || !imageRefusal.safeParse(body).success);
        throw new ImageResponseError(response.status, measurement, uncertain);
      }
      return { images: [image], warnings: [], response: { timestamp, modelId, headers: undefined }, ...measurement };
    },
  };
}

function openRouterKey() {
  return process.env.OPENROUTER_API_KEY?.trim() ?? "";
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

function hasPositiveReferenceLimit(value: unknown) {
  if (value === true) return true;
  if (!value || typeof value !== "object") return false;
  const max = (value as { max?: unknown }).max;
  return typeof max === "number" && max > 0;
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

/** The offered level nearest the one asked for; the higher of two equally near ones. */
function closestEffort(wanted: NonNullable<ReasoningPreference["effort"]>, offered: ReasoningCapability["efforts"]) {
  // With no list the model takes the common levels, and `max` is too new to assume.
  if (!offered) return wanted === "max" ? "high" : wanted;
  const rank = (effort: string) => reasoningEfforts.indexOf(effort as (typeof reasoningEfforts)[number]);
  return offered.filter(effort => effort !== "none").reduce<string>((best, effort) => {
    const gap = Math.abs(rank(effort) - rank(wanted)), bestGap = Math.abs(rank(best) - rank(wanted));
    return gap < bestGap || (gap === bestGap && rank(effort) > rank(best)) ? effort : best;
  }, offered.find(effort => effort !== "none") ?? wanted);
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
    // Three ways the provider says it will search on its own: the `:online`
    // variant of any slug, a per-request search-context price, or a declared
    // web search parameter. Any of them means the answer is grounded by the
    // provider and billed for it, which the user is told rather than left to
    // discover on an invoice.
    providerSearch: /:online$/.test(row.id) || Object.keys(row.pricing ?? row.pricing_skus ?? {}).some(key => key.includes("search")) || parameterNames.some(x => /web[_-]?search/i.test(x)),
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
  let response: Response;
  try {
    response = await fetch(openRouterCatalogUrls[mode], {
      method: "GET", cache: "no-store", redirect: "error", signal,
      headers: { Accept: "application/json", ...(openRouterKey() ? { Authorization: `Bearer ${openRouterKey()}` } : {}) },
    });
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw new CatalogFetchError("timeout");
    throw new CatalogFetchError("network");
  }
  if (response.status === 401 || response.status === 403) { await response.body?.cancel(); throw new CatalogFetchError("unauthorized", String(response.status)); }
  if (!response.ok) { await response.body?.cancel(); throw new CatalogFetchError("http", String(response.status)); }

  let decoded: unknown;
  try { decoded = await readLimitedJson(response, catalogMaxBodyBytes); }
  catch (error) {
    if (error instanceof BodyReadError) throw new CatalogFetchError(error.failure);
    // A body that stops arriving is this machine's connection failing, not a
    // response OpenRouter returned in a shape it did not intend. Reporting it
    // as a malformed catalog tells the user their provider is sending
    // something broken, and the reason is kept against the cached snapshot.
    if (error instanceof Error && error.name === "AbortError") throw new CatalogFetchError("timeout");
    throw new CatalogFetchError("network");
  }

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
        if (signal.aborted) continue;
        const controller = new AbortController();
        const abort = () => controller.abort();
        signal.addEventListener("abort", abort, { once: true });
        const timer = setTimeout(abort, 3_000);
        try {
          const [author, slug] = model.modelId.split("/");
          const response = await fetch(`https://openrouter.ai/api/v1/images/models/${encodeURIComponent(author)}/${encodeURIComponent(slug)}/endpoints`, {
            method: "GET", cache: "no-store", redirect: "error", signal: controller.signal,
            headers: { Accept: "application/json", ...(openRouterKey() ? { Authorization: `Bearer ${openRouterKey()}` } : {}) },
          });
          if (!response.ok) { await response.body?.cancel(); continue; }
          const prices = openRouterImagePrices(await readLimitedJson(response, 512 * 1024));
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

export const openRouterProvider: ModelProvider = {
  id: "openrouter",
  displayName: "OpenRouter",
  isTrustedModelId: (value) => openRouterModelIdSchema.safeParse(value).success,
  offeredModes: ["chat", "image", "embedding"],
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
  createChatModel: (modelId) => openrouter(modelId),
  createImageModel,
  createEmbeddingModel: (modelId) => openrouter.textEmbeddingModel(modelId),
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
      if (!response.ok) return null;
      const decoded = await readLimitedJson(response, 2 * 1024 * 1024);
      const parsed = z.object({ endpoints: z.array(z.object({ supported_parameters: z.record(z.string(), z.unknown()).optional() }).passthrough()).max(500) }).safeParse(decoded);
      if (!parsed.success || !parsed.data.endpoints.length) return false;
      return parsed.data.endpoints.some(endpoint => hasPositiveReferenceLimit(endpoint.supported_parameters?.input_references));
    } catch { return null; }
    finally { clearTimeout(timer); }
  },
};
