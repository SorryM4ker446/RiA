import { APICallError, InvalidResponseDataError, type LanguageModelV3, type LanguageModelV3Usage } from "@ai-sdk/provider";
import { EventSourceParserStream, parseJsonEventStream } from "@ai-sdk/provider-utils";
import { wrapLanguageModel } from "ai";
import { z } from "zod";
import { t } from "@/lib/locale";
import { isContextOverflow } from "../context-overflow";
import { withReportedCost } from "../response-finish";
import { chatReceipt } from "./chat-usage";
import { providerAccessFailure } from "./access-failure";
import { generatedChatContent, normalizeChatBlocks } from "./chat-content";
import type { ChatTransport } from "./types";

export type ChatMeasurement = { usage?: unknown; providerMetadata?: unknown };
type FailureReceipt = ChatMeasurement & { body?: unknown };

/** A failed generation can still carry a receipt from this attempt. */
export class ChatResponseFailure extends APICallError {
  readonly measurement: ChatMeasurement;
  readonly outputStarted: boolean;
  constructor(options: ConstructorParameters<typeof APICallError>[0], { body, ...measurement }: FailureReceipt) {
    super(options);
    this.measurement = measurement;
    this.outputStarted = hasGeneratedOutput(body);
  }
}

function object(value: unknown) {
  return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

/** An SDK may throw before publishing any parts from a failed response.
 * Preserve the fact that generation started without retaining its content. */
function hasGeneratedOutput(body: unknown) {
  const frame = object(body);
  if (!frame) return false;
  const nonempty = (value: unknown) => (typeof value === "string" || Array.isArray(value)) && value.length > 0;
  if (nonempty(frame.output) || nonempty(frame.content)) return true;
  const choice = Array.isArray(frame.choices) && object(frame.choices[0]);
  const part = choice && (object(choice.delta) ?? object(choice.message));
  return !!part && [part.content, part.refusal, part.tool_calls, part.images, part.reasoning,
    part.reasoning_content, part.reasoning_details].some(nonempty);
}


// Only structured protocol fields determine the outcome. Messages can
// contain quoted prompts or diagnostics and are never copied to the error.
const statusByCode = new Map<string, number>([
  ["unauthorized", 401],
  ["permission_denied", 403], ["permission_error", 403], ["forbidden", 403],
  ["content_policy_violation", 403], ["content_filter", 403], ["moderation", 403],
  ["invalid_request_error", 400], ["bad_request", 400], ["unsupported_parameter", 400],
  ["context_length_exceeded", 400], ["request_too_large", 413], ["conflict_error", 409],
  ["billing_error", 402], ["not_found_error", 404], ["insufficient_quota", 429],
  ["rate_limit_error", 429], ["rate_limit_exceeded", 429], ["api_error", 500],
  ["server_error", 500], ["overloaded_error", 529],
]);

type Source = Pick<APICallError, "url" | "responseHeaders" | "statusCode">;

export function chatError(reason: unknown, measurement: FailureReceipt = {}, original?: Source) {
  const error = object(reason);
  const code = error?.code;
  const type = error?.type;
  const numeric = typeof code === "number" || typeof code === "string" && /^\d{3}$/.test(code) ? Number(code) : undefined;
  const status = numeric && Number.isInteger(numeric) && numeric >= 400 && numeric < 600 ? numeric
    : statusByCode.get(typeof code === "string" ? code : "") ?? statusByCode.get(typeof type === "string" ? type : "");
  const access = providerAccessFailure({ statusCode: status, error });
  const statusCode = access === "key" ? 401 : access === "model" ? 403 : status ?? original?.statusCode ?? 200;
  const data = {
    ...(code === "insufficient_quota" || type === "insufficient_quota" ? { code: "insufficient_quota" } : {}),
    ...(isContextOverflow({ statusCode, data: error }) && { contextOverflow: true }),
  };
  return Object.assign(new ChatResponseFailure({
    message: t("lib.chat.providerChatRejected"), url: original?.url ?? "", requestBodyValues: undefined,
    responseHeaders: original?.responseHeaders, statusCode, data, ...(data.code && { isRetryable: false }),
  }, measurement), { accessFailure: access });
}

export function mixedResponseError(usage?: LanguageModelV3Usage) {
  return new ChatResponseFailure({
    message: t("lib.chat.providerResponseMismatch"), url: "", requestBodyValues: undefined, statusCode: 200,
  }, { usage });
}

export function hasCompletionPayload(value: unknown, stream: boolean) {
  const body = object(value);
  const choices = body?.choices;
  if (!Array.isArray(choices)) return false;
  const first = object(choices[0]);
  if (!stream) return !!object(first?.message);
  return choices.length ? !!object(first?.delta) || !!first?.finish_reason : !!object(body?.usage);
}

// Both Chat Completions SDKs branch on the presence of "error", before
// publishing any content, tool signatures, finish reason or usage. OpenRouter
// also drops the body of generated failures, including an actual receipt.
function completionData(text: string, provider: "gateway" | "openrouter", json?: Response) {
  const marker = json ? provider === "openrouter" && /"error"\s*:/.test(text) : /"error"\s*:\s*null\s*[,}]/.test(text);
  const blocks = provider === "gateway" && /"content"\s*:\s*\[/.test(text);
  if (!blocks && !marker) return text;
  type Choice = { message?: { content?: unknown }; delta?: { content?: unknown } };
  let data: { id?: unknown; error?: unknown; choices?: Choice[] };
  try { data = JSON.parse(text); } catch { return text; }
  if (json && provider === "openrouter" && data?.error != null) {
    const generated = typeof data.id === "string" && data.id.trim() && hasCompletionPayload(data, false);
    throw chatError(data.error, { body: data, ...(generated && { usage: chatReceipt(data) }) }, {
      url: json.url, statusCode: json.status, responseHeaders: Object.fromEntries(json.headers),
    });
  }
  if (data?.error === null) {
    if (!hasCompletionPayload(data, !json)) {
      if (json) throw chatError(null);
      return text;
    }
    delete data.error;
  } else if (!blocks) return text;
  if (blocks && Array.isArray(data?.choices)) {
    for (const choice of data.choices) normalizeChatBlocks((json ? choice?.message : choice?.delta)?.content);
  }
  return JSON.stringify(data);
}

export async function chatCompletionResponse(response: Response, provider: "gateway" | "openrouter") {
  if (!response.ok || !response.body) return response;
  const type = response.headers.get("content-type")?.toLowerCase();
  if (type?.includes("text/event-stream")) {
    // Use the SDK's SSE parser for split UTF-8, multiline events and CRLF.
    // The SDK consumes only data, including [DONE]. A single pipe preserves
    // demand and propagates cancellation to the original HTTP body.
    const encoder = new TextEncoder();
    const body = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream())
      .pipeThrough(new TransformStream({
        transform({ data }, controller) {
          controller.enqueue(encoder.encode("data: " + completionData(data, provider).replaceAll("\n", "\ndata: ") + "\n\n"));
        },
      }));
    return new Response(body, response);
  }
  if (type?.includes("json")) return new Response(completionData(await response.text(), provider, response), response);
  return response;
}

/** Both the SDK's early check and the consumer of raw events must stop on
 * a terminal refusal. A response.failed event need not include details,
 * and the server need not close the connection after sending it. */
export function nativeStreamFailure(value: unknown, protocol: "messages" | "responses", source?: Source,
  messageInput?: LanguageModelV3Usage["inputTokens"]) {
  const event = object(value);
  if (!event) return;
  const envelope = object(protocol === "responses" ? event.response : event.message);
  const reason = event.error ?? envelope?.error ?? (event.type === "error" ? event : undefined);
  if (!reason && !(protocol === "responses" && (event.type === "response.failed" || envelope?.status === "failed"))) return;
  const usage = chatReceipt(envelope ?? event, { messageInput });
  return chatError(reason, { usage, body: envelope ?? event }, source);
}

// Before returning a stream, both SDKs can throw on the first error.
// Responses drops the opening response ID, Messages drops detailed codes.
// Inspect only that prefix, leaving the wire data and normal output intact.
export async function checkEventStreamStart(response: Response, protocol: "messages" | "responses") {
  if (!response.ok || !response.body || !response.headers.get("content-type")?.includes("text/event-stream")) return response;
  const [prefix, stream] = response.body.tee();
  const reader = parseJsonEventStream({ stream: prefix, schema: z.unknown() }).getReader();
  try {
    let first: string | undefined;
    for (;;) {
      const next = await reader.read();
      if (next.done || !next.value.success) break;
      const event = next.value.value as { type?: string; response?: { id?: string } } | null;
      const id = event?.response?.id;
      if (first && id && id !== first) throw mixedResponseError();
      const error = nativeStreamFailure(event, protocol, { url: response.url, responseHeaders: Object.fromEntries(response.headers) });
      if (error) throw error;
      if (protocol === "messages" || event?.type !== "response.created" && event?.type !== "response.in_progress") break;
      first ??= id;
    }
    return new Response(stream, response);
  } catch (error) {
    void stream.cancel(error).catch(() => undefined);
    throw error;
  } finally {
    // Cancelling one branch waits for the other branch to finish.
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** A compatible service can reply with an error envelope over HTTP 200.
 * Some SDKs reject it as malformed JSON or accept choices alongside it. */
function sdkChatError(error: unknown) {
  if (InvalidResponseDataError.isInstance(error) && object(error.data)?.error !== undefined) {
    return chatError(object(error.data)?.error, { usage: chatReceipt(error.data), body: error.data });
  }
  if (!APICallError.isInstance(error) || error instanceof ChatResponseFailure) return error;
  if (error.statusCode === 200) {
    let body: unknown;
    if (error.responseBody && error.responseBody.length <= 64 * 1024) {
      try { body = JSON.parse(error.responseBody); } catch { return error; }
    }
    const reason = object(body)?.error ?? object(error.data);
    if (reason) return chatError(reason, { usage: chatReceipt(body), body }, error);
  }
  return error;
}

export function withChatFailures(model: LanguageModelV3, { protocol, sdkFormat }: ChatTransport) {
  return wrapLanguageModel({ model, middleware: {
    specificationVersion: "v3",
    async wrapGenerate({ doGenerate }) {
      let result;
      try { result = await doGenerate(); } catch (error) { throw sdkChatError(error); }
      const reason = object(result.response?.body)?.error;
      if (reason != null) throw chatError(reason, { usage: withReportedCost(result).usage, body: result.response?.body });
      return protocol === "chat-completions" && sdkFormat !== "normalized"
        ? generatedChatContent(result, sdkFormat === "openrouter") : result;
    },
    async wrapStream({ doStream }) {
      try { return await doStream(); } catch (error) { throw sdkChatError(error); }
    },
  } });
}
