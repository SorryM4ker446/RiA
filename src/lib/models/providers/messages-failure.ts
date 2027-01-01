import { APICallError } from "ai";
import { z } from "zod";
import { providerAccessFailure } from "./access-failure";

// Messages can refuse a request inside a successful HTTP stream. The SDK
// wraps a first-event refusal in a synthetic 500 and forwards later ones
// as the bare error object. Keep both on the normal HTTP retry policy.
const streamStatus = new Map<string, number>([
  ["invalid_request_error", 400], ["billing_error", 402],
  ["permission_error", 403], ["not_found_error", 404], ["conflict_error", 409],
  ["request_too_large", 413], ["rate_limit_error", 429], ["api_error", 500], ["overloaded_error", 529],
]);
const streamError = z.object({ type: z.string(), message: z.string() });

export function messagesStreamError(error: unknown) {
  const first = APICallError.isInstance(error) ? error : undefined;
  let value = error;
  if (first) {
    if (first.statusCode !== 500 || first.isRetryable || !first.responseBody) return error;
    try { value = JSON.parse(first.responseBody); } catch { return error; }
  }
  const reason = streamError.safeParse(value).data;
  if (!reason) return error;
  const refused = providerAccessFailure(reason);
  const statusCode = refused === "key" ? 401 : refused === "model" ? 403 : streamStatus.get(reason.type);
  if (!statusCode) return error;
  if (!first) return Object.assign(new Error(reason.message), { type: reason.type, statusCode });
  return new APICallError({
    message: first.message, statusCode, url: first.url, requestBodyValues: first.requestBodyValues,
    responseBody: first.responseBody, responseHeaders: first.responseHeaders, data: reason,
  });
}
