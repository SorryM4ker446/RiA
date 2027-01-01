import { safeParseJSON } from "@ai-sdk/provider-utils";
import { APICallError } from "ai";
import { chatError, ChatResponseFailure, nativeStreamFailure } from "./chat-failure";
import { chatReceipt } from "./chat-usage";

export async function responsesError(error: unknown) {
  if (!APICallError.isInstance(error) || error instanceof ChatResponseFailure) return error;
  const event = error.data as { type?: unknown } | undefined;
  if (error.requestBodyValues === undefined && (event?.type === "response.failed" || event?.type === "error")) {
    return nativeStreamFailure(event, "responses", error) ?? error;
  }
  // The SDK assigns status 400 and a decoded object to a successful HTTP
  // response with an error field. A validation failure has a string body
  // and status 200. Neither path exposes the usage in the normal result.
  const { responseBody } = error;
  const text = typeof responseBody === "string";
  const parsed = text && await safeParseJSON({ text: responseBody });
  const body = (parsed && parsed.success ? parsed.value : responseBody) as {
    id?: unknown; status?: unknown; output?: unknown; error?: unknown;
  } | null;
  if (!body || typeof body !== "object") return error;
  const identified = typeof body.id === "string" && !!body.id.trim();
  if (text && error.statusCode && error.statusCode >= 400) {
    // Preserve real HTTP status, headers and codes. Error metadata alone
    // is not a receipt for a generation.
    if (!identified || body.status !== "failed") return error;
    return new ChatResponseFailure({ ...error, message: error.message }, { usage: chatReceipt(body), body });
  }
  if (!body.error) return error;
  const measured = identified && (body.status === "failed" || Array.isArray(body.output));
  return chatError(body.error, { body, ...(measured && { usage: chatReceipt(body) }) }, error);
}
