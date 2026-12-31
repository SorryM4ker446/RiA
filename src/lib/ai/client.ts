import { wrapImageModel } from "ai";
import { observeLanguageModel, observeEmbeddingModel, type ObserveOptions } from "@/lib/models/observe-language";
import { withModelLease } from "@/lib/models/preferences";
import { getModelProvider } from "@/lib/models/providers";
import { ApiError } from "@/lib/server/api-error";
import { t } from "@/lib/locale";
import type { ModelLibraryItem, ModelRef } from "@/lib/models/preferences-schema";

type ModelValidator = (model: ModelLibraryItem) => void;

/**
 * Resolve SDK models by provider and model ID. Each wrapped invocation
 * acquires a library lease, including chat attempts using a fallback.
 * A missing factory means the adapter cannot serve the requested mode.
 */
function requireResult<T>(value: T | undefined, mode: string): T {
  if (value) return value;
  throw new ApiError({ code: "VALIDATION_ERROR", message: `${t("lib.models.providerNoModePrefix")} ${mode} ${t("lib.models.providerNoModeSuffix")}` });
}

export function getChatModel(ref: ModelRef, options?: ObserveOptions) {
  const provider = getModelProvider(ref.providerId);
  return observeLanguageModel(
    provider.createChatModel(ref.modelId),
    ref,
    alternate => getModelProvider(alternate.providerId).createChatModel(alternate.modelId),
    options,
  );
}

export function getEmbeddingModel(ref: ModelRef, beforeSubmit?: () => Promise<void>) {
  const provider = getModelProvider(ref.providerId);
  return observeEmbeddingModel(
    requireResult(provider.createEmbeddingModel?.(ref.modelId), "embedding"),
    ref, beforeSubmit,
  );
}

export function getImageModel(ref: ModelRef, validate?: ModelValidator, beforeSubmit?: () => Promise<void>) {
  const provider = getModelProvider(ref.providerId);
  return wrapImageModel({
    model: requireResult(provider.createImageModel?.(ref.modelId), "image"),
    middleware: {
      specificationVersion: "v3",
      async wrapGenerate({ doGenerate, params }) {
        return withModelLease("image", ref, async model => {
          validate?.(model);
          await beforeSubmit?.();
          params.abortSignal?.throwIfAborted();
          return doGenerate();
        });
      },
    },
  });
}
