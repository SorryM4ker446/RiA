import { generateImage } from "ai";
import { db } from "@/db";
import { t } from "@/lib/locale";
import { getImageModel } from "@/lib/ai/client";
import { imageRequestSchema } from "./request-schemas";
import { ApiError } from "@/lib/server/api-error";
import { describeProviderFailure, providerNameOf } from "@/lib/models/provider-errors";
import { attemptAccess } from "@/lib/models/attempt-access";
import { setupServerProxy } from "@/lib/server/proxy";
import { resolveImageInputs } from "@/lib/media/messages";
import { createMediaAsset, readMediaAsset, toMediaReference, validateMediaBytes } from "@/lib/media/storage";
import { supportsOpenAIImageOptions, type GenerationRecipe } from "@/lib/media/generation-recipe";
import { beforeLibrarySubmission, preferredModelFrom, getModelPreferences } from "@/lib/models/preferences";
import { getModelProvider } from "@/lib/models/providers";
import { ImageResponseError } from "@/lib/models/providers/types";
import { libraryModel, modelRefKey, type ModelRef } from "@/lib/models/preferences-schema";
import { beginModelAttempt } from "@/lib/models/call-controls";
import { credentialRevision } from "@/lib/models/catalog-snapshot";
import { MODEL_CALL_DEADLINE_MS } from "@/lib/models/call-deadlines";
import { canFallback, recordModelAttempt } from "@/lib/models/usage";
import { admitImageRequest, imageBillingError } from "./image-attempt";
import { imageConstraintError, MEDIA_LIMITS } from "./limits";

export async function imageGenerationModels(referenceCount: number, requested?: ModelRef, allowFallback = true, settings?: Awaited<ReturnType<typeof getModelPreferences>>) {
  const preferences = settings ?? await getModelPreferences();
  const primary = preferredModelFrom(preferences, "image", requested);
  // A missing credential is never permission to send the user's image to
  // another connection, even if the old endpoint check is also unavailable.
  if (!getModelProvider(primary.providerId).isConfigured()) throw new ApiError({
    code: "CONFIGURATION_ERROR", message: t("lib.models.providerNotConfigured"), details: { fix: "apiKeys" } });
  const cached = libraryModel(preferences, "image", primary);
  if (!cached) throw new ApiError({ code: "CONFIGURATION_ERROR", message: `${t("lib.models.modelWord")} ${primary.modelId} ${t("lib.models.removedSuffix")}` });
  const incompatibility = (item: NonNullable<typeof cached>) =>
    imageConstraintError(item.imageConstraints, referenceCount) ??
    (referenceCount > 0 && item.endpointImageInput !== true ? t("lib.media.noImageEndpoint") : null);
  const alternate = allowFallback ? preferences.image.fallback : null;
  const primaryKey = modelRefKey(primary);
  const alternateModel = alternate && modelRefKey(alternate) !== primaryKey ? libraryModel(preferences, "image", alternate) : null;
  const fallback = alternateModel && getModelProvider(alternateModel.providerId).isConfigured() && !incompatibility(alternateModel) ? alternate : null;
  const issue = incompatibility(cached);
  if (issue && !fallback) throw new ApiError({ code: "VALIDATION_ERROR", message: issue });
  const candidates: ModelRef[] = [...(issue ? [] : [primary]), ...(fallback ? [fallback] : [])];
  return { candidates, primaryKey, incompatibility, primary };
}

export async function generateStoredImage(value: unknown, signal: AbortSignal, { allowFallback = true, background = false,
  loadLocalImages, beforeSubmit }: { allowFallback?: boolean; background?: boolean; beforeSubmit?: () => Promise<void>; loadLocalImages?: () => Promise<{ bytes: Buffer; verify: () => Promise<void> }[]> } = {}) {
  const preferences = await admitImageRequest(signal);
  const body = imageRequestSchema.parse(value);
  if (body.chatId && !await db.chat.findFirst({ where: { id: body.chatId }, select: { id: true } })) throw new ApiError({ code: "NOT_FOUND", message: t("server.conversation.notFound") });
  const assets = await resolveImageInputs(body.inputImages);
  const local = loadLocalImages ? await loadLocalImages() : [];
  if (assets.length + local.length > MEDIA_LIMITS.referenceCount || local.reduce((total, image) => total + image.bytes.byteLength, assets.reduce((total, asset) => total + asset.byteSize, 0)) > MEDIA_LIMITS.referenceBytes) {
    throw new ApiError({ code: "PAYLOAD_TOO_LARGE", message: t("server.localContent.imageBudget") });
  }
  const { quality, outputFormat, maskIndex } = body;
  const specific = Boolean(quality || outputFormat || maskIndex !== undefined);
  const { candidates, primary, primaryKey, incompatibility } = await imageGenerationModels(
    assets.length + local.length - (maskIndex !== undefined ? 1 : 0), body.model, allowFallback && !specific, preferences);
  const origin = { ref: primary, revision: credentialRevision(primary.providerId) };
  const credentials = candidates.map(candidate => credentialRevision(candidate.providerId));
  if (specific && !supportsOpenAIImageOptions(candidates[0])) {
    throw new ApiError({ code: "VALIDATION_ERROR", message: t("settings.gateway.unsupportedOptions") });
  }
  let model = candidates[0];
  const bytes = [...await Promise.all(assets.map(readMediaAsset)), ...local.map(image => image.bytes)];
  const mask = maskIndex === undefined ? undefined : bytes.splice(maskIndex, 1)[0];
  const access = attemptAccess(local.length ? async () => {
    for (const image of local) await image.verify();
    await beforeSubmit?.();
  } : beforeSubmit);
  setupServerProxy();
  // The image SDK passes through the supplied signal without its own deadline.
  const callSignal = AbortSignal.any([signal, AbortSignal.timeout(MODEL_CALL_DEADLINE_MS)]);
  let output: { uint8Array: Uint8Array; mediaType: string } | undefined;
  for (let attempt = 0; attempt < candidates.length; attempt++) {
    model = candidates[attempt];
    const usedFallback = modelRefKey(model) !== primaryKey;
    const started = Date.now();
    const admission = await beginModelAttempt({ mode: "image", ref: model, prompt: body.prompt, fallback: usedFallback,
      credential: credentials[attempt], fallbackFrom: usedFallback ? origin : undefined, source: "media", background, signal: callSignal });
    const rates = admission.rate;
    let measurement: ImageResponseError["measurement"] | undefined;
    try {
      const validateModel = (authorizedModel: Parameters<typeof incompatibility>[0]) => {
        const issue = incompatibility(authorizedModel);
        if (issue) throw new ApiError({ code: "VALIDATION_ERROR", message: issue });
      };
      callSignal.throwIfAborted();
      const generated = await generateImage({
        model: getImageModel(model, validateModel, async () => {
          await access.beforeSubmit?.();
          await beforeLibrarySubmission(admission.access, callSignal, validateModel);
        }), n: 1, abortSignal: callSignal, maxRetries: 0,
        prompt: bytes.length ? { images: bytes, mask, ...(body.prompt ? { text: body.prompt } : {}) } : body.prompt,
        ...(specific ? { providerOptions: { openai: { ...(quality && { quality }), ...(outputFormat && { outputFormat }) } } } : {}),
        ...(body.aspectRatio ? { aspectRatio: body.aspectRatio } : {}),
      });
      measurement = { usage: generated.usage, providerMetadata: generated.providerMetadata };
      callSignal.throwIfAborted();
      // Once an image has arrived it may already be billed. A malformed
      // success must retain its measured cost and must not start a fallback.
      try {
        validateMediaBytes(generated.image.uint8Array, generated.image.mediaType, MEDIA_LIMITS.generatedImageBytes);
      } catch {
        throw new ImageResponseError(200, measurement, true);
      }
      output = generated.image;
      await recordModelAttempt({ attemptId: admission.id, access: admission.access, source: "media", mode: "image", modelId: model.modelId, modelProvider: model.providerId, started, usage: generated.usage, metadata: generated.providerMetadata, fallback: usedFallback, rate: rates });
      break;
    } catch (error) {
      if (error instanceof ImageResponseError) measurement = error.measurement;
      await recordModelAttempt({ attemptId: admission.id, access: admission.access, source: "media", mode: "image", modelId: model.modelId, modelProvider: model.providerId,
        started, error: callSignal.aborted ? callSignal.reason : error, fallback: usedFallback,
        usage: measurement?.usage, metadata: measurement?.providerMetadata, rate: rates });
      callSignal.throwIfAborted();
      if (!access.canFallback()) throw error;
      const billing = imageBillingError(error, measurement);
      if (billing) throw billing;
      // A rejected key or a delisted model says so, and where to fix it, instead of "try again later".
      if (attempt + 1 === candidates.length || !canFallback(error, callSignal)) throw describeProviderFailure(error, providerNameOf(model.providerId));
    }
  }
  callSignal.throwIfAborted();
  if (!output) throw new ApiError({ code: "UPSTREAM_FAILED", message: t("lib.media.noOutput") });
  const recipe: GenerationRecipe = {
    ...(quality && { quality }), ...(outputFormat && { outputFormat }), ...(maskIndex !== undefined && { maskIndex }),
    version: 1, type: "image", modelId: model.modelId, modelProvider: model.providerId, prompt: body.prompt,
    inputImages: assets.map(asset => ({ assetId: asset.id, mediaType: asset.mediaType as GenerationRecipe["inputImages"][number]["mediaType"] })),
    ...(body.aspectRatio ? { aspectRatio: body.aspectRatio } : {}),
  };
  const asset = await createMediaAsset({ bytes: output.uint8Array, mediaType: output.mediaType,
    kind: "generated-image", modelId: model.modelId, modelProvider: model.providerId,
    description: body.prompt, ...(local.length ? {} : { generation: recipe }), sourceChatId: body.chatId });
  return { modelId: model.modelId, modelProvider: model.providerId, asset: toMediaReference(asset) };
}
