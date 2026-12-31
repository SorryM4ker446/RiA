import { modelProviders } from "../../../../electron/model-providers";
import { indexedEmbeddings } from "./indexed-embeddings";
import { createOpenAI } from "@ai-sdk/openai";
import { readResponseWithSizeLimit, safeParseJSON } from "@ai-sdk/provider-utils";
import { APICallError } from "ai";
import { z } from "zod";
import { ApiError } from "@/lib/server/api-error";
import { t } from "@/lib/locale";
import { GENERATED_IMAGE_RESPONSE_BYTES, MEDIA_LIMITS } from "@/lib/media/limits-constants";
import { inspectImage } from "./image-bytes";
import { ImageResponseError, type ImageModelV3 } from "./types";

type Destination = { apiKey: string; baseURL: string };

function client({ apiKey, baseURL }: Destination, imageReceipt?: { cost?: number }) {
  return createOpenAI({
    apiKey, baseURL,
    fetch: async (input, init) => {
      const response = await fetch(input, { ...init, redirect: "error", cache: "no-store" });
      if (!imageReceipt || !response.body) return response;
      // The SDK's default body limit is much larger than one stored image.
      const body = await readResponseWithSizeLimit({ response, url: String(input), maxBytes: GENERATED_IMAGE_RESPONSE_BYTES });
      // The SDK strips compatible gateways' usage.cost on success. Avoid
      // parsing a large image twice for the ordinary response without it.
      const bytes = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
      if (response.ok && bytes.includes('"cost"')) {
        const parsed = await safeParseJSON({ text: bytes.toString("utf8") });
        if (parsed.success) imageReceipt.cost = receipt.safeParse(parsed.value).data?.usage.cost;
      }
      return new Response(body as BodyInit, response);
    },
  });
}

export function supportsOpenAIImage(id: string) {
  return /^(?:gpt-image-(?:1(?:\.5|-mini)?|2|2\.[56]-(?:sunburst|flare))|chatgpt-image-latest)(?:-\d{4}-\d{2}-\d{2})?$/.test(id);
}

export function supportsOpenAIEmbedding(id: string) {
  return ["text-embedding-3-small", "text-embedding-3-large", "text-embedding-ada-002"].includes(id);
}

export function openAIEmbedding(destination: Destination, id: string) {
  const width = destination.baseURL === modelProviders.openai.baseURL ? id === "text-embedding-3-large" ? 3072 : 1536 : undefined;
  return indexedEmbeddings(client(destination).embedding(id), "openai", width);
}

type ImageOptions = Parameters<ImageModelV3["doGenerate"]>[0];

async function validateInputs({ files, mask, abortSignal }: ImageOptions) {
  if (!files?.length) return;
  let source: { width: number; height: number } | undefined;
  for (const file of mask ? [...files, mask] : files) {
    abortSignal?.throwIfAborted();
    const image = file.type === "file" && await inspectImage(file.data, file.mediaType).catch(() => null);
    if (!image || (file === mask && (!image.transparent || image.width !== source?.width || image.height !== source.height))) {
      throw new ApiError({ code: "VALIDATION_ERROR", message: t(file === mask ? "settings.gateway.maskError" : "lib.media.invalidReferenceImage") });
    }
    source ??= image;
  }
}

const imageSizes = { "1:1": "1024x1024", "3:2": "1536x1024", "2:3": "1024x1536" } as const;
const refusal = z.strictObject({ error: z.object({ message: z.string().trim().min(1) }) });
const count = z.number().int().nonnegative().optional().catch(undefined);
const receipt = z.object({ usage: z.object({
  input_tokens: count, output_tokens: count, total_tokens: count, cost: z.number().nonnegative().optional().catch(undefined),
}) });

async function imageFailure(error: unknown) {
  if (!APICallError.isInstance(error)) return new ImageResponseError(undefined, {}, true);
  // The SDK's normalized error omits usage and partial results. Only a
  // complete refusal with no generation evidence is safe to resubmit.
  const { statusCode: status, responseBody } = error;
  const parsed = responseBody && await safeParseJSON({ text: responseBody });
  const body = parsed && parsed.success ? parsed.value : undefined;
  if (status && status >= 400 && status < 500 && status !== 408 && refusal.safeParse(body).success) return error;
  const usage = receipt.safeParse(body).data?.usage;
  return new ImageResponseError(status, {
    usage: { inputTokens: usage?.input_tokens, outputTokens: usage?.output_tokens, totalTokens: usage?.total_tokens },
    ...(usage?.cost !== undefined && { providerMetadata: { openai: { images: [], cost: usage.cost } } }),
  }, true);
}

export function openAIImage(destination: Destination, id: string): ImageModelV3 {
  return {
    specificationVersion: "v3", provider: "openai.image", modelId: id, maxImagesPerCall: 1,
    async doGenerate(params) {
      if (!params.prompt?.trim()) throw new ApiError({ code: "VALIDATION_ERROR", message: t("lib.media.imagePromptRequired") });
      const size = params.aspectRatio ? imageSizes[params.aspectRatio as keyof typeof imageSizes] : params.size;
      if ((params.aspectRatio && !size) || (size && !Object.values<string>(imageSizes).includes(size))
        || (params.files && (!params.files.length || params.files.length > MEDIA_LIMITS.referenceCount || params.files.some(file => file.type !== "file" || !["image/png", "image/webp", "image/jpeg"].includes(file.mediaType))))
        || (params.mask && (!params.files?.length || params.mask.type !== "file" || params.mask.mediaType !== "image/png"))) {
        throw new ApiError({ code: "VALIDATION_ERROR", message: t("settings.gateway.ratios") });
      }
      await validateInputs(params);
      params.abortSignal?.throwIfAborted();
      // The receipt belongs to this invocation, even when a model instance
      // is shared by simultaneous requests.
      const price: { cost?: number } = {};
      let result;
      try {
        result = await client(destination, price).image(id)
          .doGenerate({ ...params, size, aspectRatio: undefined });
      } catch (error) {
        if (!APICallError.isInstance(error) || !error.responseBody) params.abortSignal?.throwIfAborted();
        throw await imageFailure(error);
      }
      const format = params.providerOptions?.openai?.outputFormat ?? "png";
      const image = result.images.length === 1 && await inspectImage(result.images[0], "image/" + format).catch(() => null);
      // generateImage aggregates per-image metadata and discards other
      // top-level fields. Preserve the price even when decoding fails.
      const first = result.providerMetadata?.openai?.images[0];
      const details = first && typeof first === "object" && !Array.isArray(first) ? first : {};
      const providerMetadata = price.cost === undefined ? result.providerMetadata : {
        ...result.providerMetadata, openai: { images: [{ ...details, requestCost: price.cost }] },
      };
      if (!image) throw new ImageResponseError(200, { usage: result.usage, providerMetadata }, true);
      // Pass the validated bytes to the SDK so a later base64 decode can
      // never discard a receipt and trigger a second submission.
      return { ...result, providerMetadata, images: [image.bytes] };
    },
  };
}
