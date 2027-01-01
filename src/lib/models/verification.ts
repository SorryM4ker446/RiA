import type { LanguageModelV3GenerateResult } from "@ai-sdk/provider";
import { t } from "@/lib/locale";
import { normalizeVector } from "@/lib/documents/vectors";
import { imageModelUnavailable } from "@/lib/media/limits";
import { ApiError } from "@/lib/server/api-error";
import { admitImageRequest, imageBillingError } from "@/lib/media/image-attempt";
import { assertCurrentCredential, beforeModelSubmission, assertModelAccess } from "./access";
import { beginModelAttempt } from "./call-controls";
import { credentialRevision } from "./catalog-snapshot";
import { acquireModelLease, getModelPreferences, modelForCall } from "./preferences";
import type { LibraryMode, ModelRef } from "./preferences-schema";
import { getModelProvider } from "./providers";
import { ChatResponseFailure } from "./providers/chat-failure";
import { EmbeddingResponseError, ImageResponseError, type ChatTransport } from "./providers/types";
import { generationFailure } from "./response-finish";
import { checkedGeneration } from "./response-tools";
import { recordModelAttempt } from "./usage";

type Measurement = { usage?: unknown; providerMetadata?: unknown };
type Probe = { mode: LibraryMode; ref: ModelRef; signal: AbortSignal; credential: string | null; draft?: boolean };

export async function sampleImage() {
  const sharp = (await import("sharp")).default;
  return sharp({ create: { width: 256, height: 256, channels: 3, background: "#ff0000" } }).png().toBuffer();
}

/** Explicit checks use normal slots and accounting. A draft cannot affect a saved credential. */
export async function measureProbe<T>(probe: Probe, run: (observe: (result: Measurement) => void) => Promise<T>,
  params?: { prompt?: unknown; tools?: readonly unknown[]; maxOutputTokens?: number }, passed?: (result: T) => boolean) {
  const { mode, ref, signal, credential, draft } = probe;
  if (mode === "image") await admitImageRequest(signal);
  // Only the sample that can actually establish access may bypass an
  // existing refusal. Later capability checks recheck the current route.
  const admission = await beginModelAttempt({ mode, ref, signal, credential, intent: draft ? "draft" : passed ? "verify" : "call",
    source: "unattributed", prompt: params?.prompt, tools: params?.tools, maxOutputTokens: params?.maxOutputTokens });
  const started = Date.now();
  let measured: Measurement = {};
  let error: unknown, verified = false;
  try {
    await beforeModelSubmission(admission.access, signal);
    const result = await run(value => { measured = value; });
    signal.throwIfAborted();
    assertModelAccess(admission.access, undefined);
    verified = !draft && !!passed?.(result);
    return result;
  } catch (cause) {
    error = cause;
    if (cause instanceof ImageResponseError || cause instanceof EmbeddingResponseError || cause instanceof ChatResponseFailure) measured = cause.measurement;
    throw mode === "image" ? imageBillingError(cause) ?? cause : cause;
  } finally {
    await recordModelAttempt({ attemptId: admission.id, access: admission.access, verified, mode, modelProvider: ref.providerId,
      modelId: ref.modelId, source: "unattributed", started, error, usage: measured.usage, metadata: measured.providerMetadata, rate: admission.rate });
    if (error === undefined) {
      signal.throwIfAborted();
      assertModelAccess(admission.access, undefined);
    }
  }
}

/** A text sample must finish with an answer. Preserve the receipt even
 * when a provider appends an unexpected action to otherwise valid text. */
export function probeText(transport: ChatTransport, raw: LanguageModelV3GenerateResult, observe: (result: Measurement) => void) {
  const result = checkedGeneration(transport.protocol, raw);
  observe(result);
  const failure = generationFailure(result.finishReason);
  if (failure) throw failure;
  if (result.content.some(part => part.type === "tool-call")) {
    throw new ApiError({ code: "UPSTREAM_FAILED", message: t("models.access.inconclusive") });
  }
  return result.finishReason.unified === "stop" ? result.content.flatMap(p => p.type === "text" ? [p.text] : []).join("").trim() : "";
}

/** A single, fixed sample. No conversation, local media, saved document, fallback or retry. */
export async function verifyModel(ref: ModelRef, mode: LibraryMode, signal: AbortSignal) {
  const probe = { ref, mode, signal, credential: credentialRevision(ref.providerId) };
  const lease = await acquireModelLease(mode, ref, "verify");
  try {
    const provider = getModelProvider(ref.providerId);
    if (!provider.isConfigured()) throw new ApiError({ code: "CONFIGURATION_ERROR",
      message: t("models.availability.unconfigured"), details: { fix: "apiKeys" } });
    const invalid = () => new ApiError({ code: "UPSTREAM_FAILED", message: t("models.access.inconclusive") });
    if (mode === "chat") {
      const model = provider.createChatModel(ref.modelId);
      const prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "Reply with just OK." }] }];
      const options = { prompt, maxOutputTokens: 256, abortSignal: signal };
      await measureProbe(probe, async observe => {
        if (!probeText(provider, await model.doGenerate(options), observe)) throw invalid();
        return true;
      }, options, Boolean);
    } else if (mode === "embedding") {
      const model = provider.createEmbeddingModel?.(ref.modelId);
      if (!model) throw invalid();
      const values = ["blue circle"];
      await measureProbe(probe, async observe => {
        const result = await model.doEmbed({ values, abortSignal: signal });
        observe(result);
        if (result.embeddings.length !== 1 || !normalizeVector(result.embeddings[0])) throw invalid();
        return true;
      }, { prompt: values }, Boolean);
    } else {
      const model = provider.createImageModel?.(ref.modelId);
      if (!model) throw invalid();
      const issue = imageModelUnavailable(lease.model.imageConstraints, lease.model.endpointImageInput);
      if (issue) throw new ApiError({ code: "VALIDATION_ERROR", message: issue });
      const count = lease.model.imageConstraints?.minReferences ?? 0;
      const files = count ? Array(count).fill({ type: "file", mediaType: "image/png", data: await sampleImage() }) : undefined;
      const prompt = "Draw a small blue circle on a white background.";
      await measureProbe(probe, async observe => {
        const result = await model.doGenerate({ files, prompt, n: 1, size: undefined, aspectRatio: undefined,
          mask: undefined, seed: undefined, providerOptions: {}, abortSignal: signal });
        observe(result);
        if (result.images.length !== 1 || !result.images[0]?.length) throw invalid();
        return true;
      }, { prompt }, Boolean);
    }
    // A newer attempt may already have refused this credential again.
    const current = modelForCall(await getModelPreferences(), mode, ref);
    assertCurrentCredential(ref.providerId, probe.credential, signal);
    if (!current?.verifiedModes?.includes(mode)) throw invalid();
  } finally { await lease.release(); }
  assertCurrentCredential(ref.providerId, probe.credential, signal);
  return probe.credential;
}
