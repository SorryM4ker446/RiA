import { APICallError } from "@ai-sdk/provider";
import { readResponseWithSizeLimit, safeParseJSON } from "@ai-sdk/provider-utils";
import { t } from "@/lib/locale";

type Outcome = { error?: unknown; status?: unknown; incomplete_details?: unknown };

function failed(body: Outcome | null) {
  return body?.error != null || body?.incomplete_details != null
    || typeof body?.status === "string" && !["completed", "success", "succeeded", "ok"].includes(body.status.toLowerCase());
}

/** A usable data row cannot override an error on the request or any row. */
export function mediaResponseFailed(value: unknown) {
  const body = value as Outcome & { data?: unknown } | null;
  return failed(body) || Array.isArray(body?.data) && body.data.some(failed);
}

/** Bound the original POST response before handing it to an SDK. The SDK
 * schemas may discard errors and prices from otherwise valid data. */
export function mediaFetch(maxBytes: number, inspect: (body: unknown, status: number) => void): typeof fetch {
  return async (input, init) => {
    const response = await fetch(input, { ...init, redirect: "error", cache: "no-store" });
    if (!response.body) return response;
    const url = String(input);
    const body = await readResponseWithSizeLimit({ response, url, maxBytes }).catch(cause => {
      if (response.ok) throw cause;
      init?.signal?.throwIfAborted();
      // Even a truncated rejection can establish a bad credential via HTTP.
      throw new APICallError({ message: t("lib.chat.providerResponseUnreadable"), statusCode: response.status,
        url, requestBodyValues: undefined, cause, isRetryable: false });
    });
    if (response.ok) {
      // Avoid a second JSON decode for ordinary large images and vectors.
      // Only the parsed envelope can establish an error, never user text.
      const bytes = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
      if (['"cost"', '"error"', '"status"', '"incomplete_details"', "\\u"].some(field => bytes.includes(field))) {
        const parsed = await safeParseJSON({ text: bytes.toString("utf8") });
        if (parsed.success) inspect(parsed.value, response.status);
      }
    }
    return new Response(body as BodyInit, response);
  };
}
