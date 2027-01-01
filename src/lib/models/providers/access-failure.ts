import { APICallError } from "@ai-sdk/provider";
import { ApiError } from "@/lib/server/api-error";
import { EmbeddingResponseError, ImageResponseError, type ProviderAccessFailure } from "./types";
export type { ProviderAccessFailure } from "./types";

const rejectedKeys = new Set([
  "invalid_api_key", "incorrect_api_key", "api_key_invalid", "api_key_expired", "api_key_revoked",
  "authentication_error", "authentication_failed",
]);
const rejectedModels = new Set([
  "model_not_found", "model_does_not_exist", "model_access_denied", "model_permission_denied",
  "model_not_allowed", "model_not_authorized", "model_not_accessible", "model_forbidden",
]);

function object(value: unknown) {
  return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

function refusal(reason: Record<string, unknown> | undefined): ProviderAccessFailure | undefined {
  if (!reason) return;
  if (reason.code === 401 || reason.code === "401") return "key";
  // A specific code (e.g. moderation) takes precedence over a broad
  // permission_error category. OpenRouter also uses numeric HTTP codes.
  const value = typeof reason.code === "string" && !/^\d{3}$/.test(reason.code) ? reason.code : reason.type;
  if (typeof value !== "string") return;
  const code = value.toLowerCase();
  if (rejectedKeys.has(code)) return "key";
  if (rejectedModels.has(code)) return "model";
  if (reason.param === "model" && ["permission_denied", "permission_error", "not_found_error"].includes(code)) return "model";
}

function responseBody(value: unknown) {
  if (typeof value !== "string") return object(value);
  // An SDK may discard an unfamiliar error envelope. Never search the
  // provider's text or decode a large generation just to find an error.
  if (value.length > 64 * 1024) return;
  try { return object(JSON.parse(value)); } catch { return; }
}

/** Only a refusal of the submitted credential or model can block a future
 * attempt. A 403 can be moderation, a 404 an unsupported endpoint. */
export function providerAccessFailure(error: unknown): ProviderAccessFailure | undefined {
  for (let value = object(error), depth = 0; value && depth < 4; depth++) {
    if (value.name === "AbortError" || value.name === "TimeoutError") return;
    if (value instanceof ApiError || value instanceof ImageResponseError || value instanceof EmbeddingResponseError || APICallError.isInstance(value)) {
      if (value.accessFailure === "key" || value.accessFailure === "model") return value.accessFailure;
      if (value instanceof ApiError) return;
    }
    const status = value.statusCode;
    if (status === 401) return "key";
    const data = object(value.data);
    // The SDK assigns a synthetic 500 to unfamiliar early SSE codes.
    const streamError = status === 500 && data && (data.type === "response.failed" || data.type === "error"
      || APICallError.isInstance(value) && value.requestBodyValues === undefined);
    if (status === 402 || status === 429 || typeof status === "number" && status >= 500 && !streamError) return;
    const frame = data?.type === "response.failed" || value.type === "response.failed" ? data ?? value : undefined;
    const reason = refusal(object(object(frame?.response)?.error)) ?? refusal(object(data?.error) ?? data)
      ?? refusal(object(value.error) ?? value);
    if (reason || status !== undefined || value.responseBody !== undefined) {
      return reason ?? refusal(object(responseBody(value.responseBody)?.error));
    }
    value = object(value.lastError ?? value.cause);
  }
}
