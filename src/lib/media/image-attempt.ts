import { t } from "@/lib/locale";
import { getModelPreferences, withModelSettingsLock } from "@/lib/models/preferences";
import { ImageResponseError } from "@/lib/models/providers/types";
import { usageCost } from "@/lib/models/usage";
import { ApiError } from "@/lib/server/api-error";
import { enforceRateLimit } from "@/lib/server/rate-limit";

/** Generations and paid samples spend the same image allowance. */
export function admitImageRequest(signal: AbortSignal) {
  return withModelSettingsLock(async () => {
    const preferences = await getModelPreferences();
    signal.throwIfAborted();
    enforceRateLimit("image", preferences.callLimits.imageRequestsPerMinute);
    return preferences;
  });
}

export function imageBillingError(error: unknown, measurement = error instanceof ImageResponseError ? error.measurement : undefined) {
  if (measurement && (usageCost("image", measurement.usage, measurement.providerMetadata).costUsd ?? 0) > 0) {
    return new ApiError({ code: "UPSTREAM_FAILED", message: t("lib.media.chargedNoImage") });
  }
  if (error instanceof ImageResponseError && error.billingUncertain) {
    return new ApiError({ code: "UPSTREAM_FAILED", message: t("lib.media.imageChargeUnknown") });
  }
}
