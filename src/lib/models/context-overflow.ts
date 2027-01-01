import { ApiError } from "@/lib/server/api-error";

function object(value: unknown): Record<string, unknown> { return value && typeof value === "object" ? value as Record<string, unknown> : {}; }

// A response can echo parameters, tool schemas or even the user's prompt.
// Only the provider's rejection fields describe why the request failed.
function responseError(body: unknown): Record<string, unknown> {
  if (typeof body !== "string") return object(body);
  const first = body.trimStart()[0];
  if (first !== "{" && first !== "[") return { message: body };
  try { return object(JSON.parse(body)); } catch { return {}; }
}

function overflowMessage(text: string) {
  // Match the rejection itself, not a phrase quoted in an unrelated error.
  const message = text.trim().replace(/^(?:the|this|your)\s+/i, "");
  return message === "context_length_exceeded"
    || /^(?:prompt|input)(?: length)? (?:is )?too long\b/i.test(message)
    || /^too many tokens (?:in|for) (?:the )?(?:prompt|input|messages)\b/i.test(message)
    || /^(?:please )?reduce the length of the (?:messages|input|prompt)\b/i.test(message)
    || /^(?:(?:model|endpoint)'s )?(?:maximum|max) context (?:length|window)(?: size)?(?: is| of|:)\s*[\d,]+ tokens\b/i.test(message)
    || /^(?:(?:maximum|max) )?context (?:length|window)(?: limit)? (?:has been |is )?exceeded\b/i.test(message)
    || /^(?:request|prompt|input|messages)(?: length)? exceed(?:s|ed)? (?:the )?(?:model(?:'s)? )?(?:maximum |max )?context (?:length|window)\b/i.test(message);
}

function otherRejection(reason: Record<string, unknown>) {
  const { code, type, param } = reason;
  if (typeof param === "string" && param && !/^(messages|input|prompt)$/.test(param)) return true;
  return [code, type].some(field => typeof field === "string" && field
    && !/^(?:\d+|error|invalid_request_error|bad_request)$/i.test(field));
}

/**
 * Whether a provider refused a request because its input did not fit the
 * model's context window. Only a provider's own refusal counts: the
 * application's planned CONTEXT_LIMIT is a deliberate decision, not a
 * miscount to recover from. Adapters that withhold error text mark the
 * classification on the error's `data` instead.
 */
export function isContextOverflow(error: unknown): boolean {
  if (error instanceof ApiError) return false;
  const value = object(error), data = object(value.data);
  if (value.name === "AbortError" || value.name === "TimeoutError") return false;
  if (typeof data.contextOverflow === "boolean") return data.contextOverflow;
  const body = responseError(value.responseBody), message = responseError(typeof error === "string" ? error : value.message);
  const reasons: Record<string, unknown>[] = [object(data.error), data, object(value.error), { code: value.code, type: value.type, param: value.param },
    object(body.error), body, object(message.error), message];
  // A transport wrapper can have a code of its own. Look for the provider's
  // explicit refusal before falling back to a description.
  if (reasons.some(reason => reason.code === "context_length_exceeded" || reason.type === "context_length_exceeded")) return true;
  if (value.statusCode !== undefined && value.statusCode !== 400 && value.statusCode !== 413) return false;
  if (reasons.some(otherRejection)) return false;
  return reasons.some(item => typeof item.message === "string" && overflowMessage(item.message));
}

/** A late context error cannot justify refitting and replaying an active
 * generation. Retain the provider failure for diagnostics and status lookup. */
export function failureAfterOutput(error: unknown) {
  return isContextOverflow(error)
    ? new Error("Provider failed after starting generation", { cause: error })
    : error;
}
