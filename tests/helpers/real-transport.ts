import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { GENERATED_IMAGE_RESPONSE_BYTES, MEDIA_LIMITS } from "../../src/lib/media/limits-constants.ts";
import { requestBudget } from "./real-budget.ts";
import { observeReportRequest } from "./report-visibility.ts";

type Json = Record<string, unknown>;
const object = (value: unknown): Json => value && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
const amount = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
const label = (value: unknown) => typeof value === "string" && /^[\w./:+ -]{1,200}$/.test(value) ? value : null;
const effort = (value: unknown) => typeof value === "string" && /^(none|minimal|low|medium|high|xhigh|max)$/.test(value) ? value : null;

function rate(value: unknown) {
  return typeof value === "string" && value.trim() ? amount(Number(value)) : amount(value);
}

// An image submission may carry many MiB of private reference data. Check the
// wire format locally and send only counts to desktop observers.
export function imageProviderCall(body: Json, model: string | undefined) {
  if (!model || body.model !== model) throw new DOMException("Unexpected image model", "AbortError");
  const refs = body.input_references === undefined ? [] : body.input_references;
  const ratio = body.aspect_ratio;
  const invalid = () => new DOMException("Invalid image request", "AbortError");
  if (body.n !== 1 || body.response_format !== "b64_json" ||
      body.stream === true || body.messages !== undefined || body.modalities !== undefined ||
      !Array.isArray(refs) || refs.length > MEDIA_LIMITS.referenceCount ||
      (body.prompt === undefined ? !refs.length : typeof body.prompt !== "string" || !body.prompt.trim()) ||
      (ratio !== undefined && (typeof ratio !== "string" || !/^[1-9]\d?:[1-9]\d?$/.test(ratio)))) throw invalid();
  let referenceBytes = 0;
  for (const ref of refs) {
    const url = ref?.image_url?.url;
    const data = typeof url === "string" && /^data:image\/(?:png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/.exec(url);
    if (ref?.type !== "image_url" || !data || data[1].length % 4 !== 0) throw invalid();
    referenceBytes += Buffer.byteLength(data[1], "base64");
    if (referenceBytes > MEDIA_LIMITS.referenceBytes) throw invalid();
  }
  return { type: "provider-call", stream: false, messages: [], toolCount: 0, imageReferences: refs.length };
}

// The admission ID is local to the application. Never link concurrent calls
// by position or time. Ambiguous requests still count against the shared cap.
function context(database: string, provider: string, model: string | null) {
  const db = new DatabaseSync(database, { readOnly: true, timeout: 5000 });
  try {
    db.exec("BEGIN");
    // Standalone DeepSeek searches have no model in the body and no token
    // price. Link only a unique tool admission and reserve the whole remainder.
    const candidates = model === null
      ? db.prepare("SELECT id FROM model_requests WHERE status = 'pending' AND modelProvider = ? AND source = 'tool' LIMIT 2").all(provider)
      : db.prepare("SELECT id FROM model_requests WHERE status = 'pending' AND modelProvider = ? AND modelId = ? LIMIT 2").all(provider, model);
    const prefs = JSON.parse(String(db.prepare("SELECT settings FROM account_preferences WHERE id = 'local'").get()?.settings ?? "{}"));
    const item = model && prefs.library?.find((entry: Json) => entry.providerId === provider && entry.modelId === model);
    const configured = object(model && prefs.rates?.[provider + ":" + model]);
    const input = amount(configured.inputPerMillion), output = amount(configured.outputPerMillion);
    const rates = provider === "deepseek" && input !== null && output !== null ? { input, output } : null;
    return {
      requestId: candidates.length === 1 ? String(candidates[0].id) : null,
      preference: typeof prefs.thinking?.enabled === "boolean"
        ? { enabled: prefs.thinking.enabled, effort: effort(prefs.thinking.effort) } : null,
      rates, pricing: rates ? { prompt: rates.input / 1e6, completion: rates.output / 1e6 } : object(item?.pricing),
      maxOutput: amount(item?.maxOutputTokens),
    };
  } finally { db.close(); }
}

export function requestDetails(body: Json, bytes: number, pricing: Json, modelLimit: number | null, imageReferences?: number) {
  const reasoning = object(body.reasoning), thinking = object(body.thinking);
  const tools = Array.isArray(body.tools) ? body.tools : [];
  const sentLimit = amount(body.max_completion_tokens) ?? amount(body.max_tokens) ?? amount(body.max_output_tokens);
  const cap = sentLimit ?? modelLimit;
  const input = rate(pricing.prompt), output = rate(pricing.completion);
  const media = imageReferences !== undefined || (Array.isArray(body.modalities) && body.modalities.includes("image"));
  // Reserve at the published rates, including cache writes, using the whole
  // serialized input in bytes as a conservative text token estimate.
  const estimate = input === null || output === null || cap === null || media ? null :
    bytes * Math.max(input, rate(pricing.input_cache_write) ?? 0, rate(pricing.input_cache_read) ?? 0)
    + cap * output + (rate(pricing.request) ?? 0);
  return { estimate, configuration: {
    model: label(body.model), stream: body.stream === true, sentLimit, modelLimit, bytes,
    ...(imageReferences !== undefined && { imageReferences }),
    reasoningEnabled: typeof reasoning.enabled === "boolean" ? reasoning.enabled :
      thinking.type === "enabled" ? true : thinking.type === "disabled" ? false : null,
    reasoningEffort: effort(reasoning.effort) ?? effort(body.reasoning_effort),
    reasoningLimit: amount(reasoning.max_tokens), tools: tools.length,
    toolDigest: createHash("sha256").update(JSON.stringify(tools)).digest("hex"),
    parallelTools: typeof body.parallel_tool_calls === "boolean" ? body.parallel_tool_calls : null,
  } };
}

// Observe bytes on the consumer's read path. Cloning a streaming response
// would keep the upstream reader alive after cancellation.
function monitor(response: Response, settle: ReturnType<ReturnType<typeof requestBudget>>, rates: ReturnType<typeof context>["rates"], image: boolean) {
  const { status } = response;
  const meta: Json = { provider: null, model: null, quantization: null, reasoningTokens: null };
  const calls = new Set<number>();
  let costUsd: number | null = null, failed = !response.ok, incomplete = false;
  let rateLimited = false, streamEnded = false;
  const streaming = response.headers.get("content-type")?.includes("text/event-stream");
  // A valid base64 image may exceed the text receipt buffer before usage arrives.
  const limit = image && !streaming ? GENERATED_IMAGE_RESPONSE_BYTES : 16 * 1024 * 1024;
  const decoder = new TextDecoder();
  let pending = "", oversized = false;
  function consume(raw: string) {
    if (streaming && !raw.startsWith("data:")) return;
    const text = (streaming ? raw.slice(5) : raw).trim();
    if (streaming && text === "[DONE]") { streamEnded = true; return; }
    if (!text) return;
    let chunk: Json;
    try { chunk = object(JSON.parse(text)); } catch { incomplete = true; return; }
    failed ||= Boolean(chunk.error);
    const code = object(chunk.error).code;
    rateLimited ||= code === 429 || code === "429";
    for (const key of ["provider", "model", "quantization"]) meta[key] = label(chunk[key]) ?? meta[key];
    const usage = object(chunk.usage);
    const input = amount(usage.prompt_tokens), output = amount(usage.completion_tokens);
    const configured = rates && input !== null && output !== null ? (input * rates.input + output * rates.output) / 1e6 : null;
    const supplied = Object.hasOwn(usage, "cost");
    const cost = supplied ? amount(usage.cost) : configured;
    if (supplied && cost === null) incomplete = true;
    if (cost !== null) meta.costSource = supplied ? "provider" : "configured";
    if (cost !== null && costUsd !== null && cost !== costUsd) incomplete = true;
    if (cost !== null) costUsd = Math.max(cost, costUsd ?? 0);
    meta.reasoningTokens = amount(object(usage.completion_tokens_details).reasoning_tokens) ?? amount(usage.reasoning_tokens) ?? meta.reasoningTokens;
    const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
    const batch = choices[0]?.delta?.tool_calls ?? choices[0]?.message?.tool_calls;
    if (Array.isArray(batch)) batch.forEach((call, index) => calls.add(amount(call?.index) ?? index));
  }
  function finish(failure?: string) {
    // A consumer may release the stream at [DONE]. Earlier usage can still
    // change until then, so preserve the charge but stop on an early exit.
    const interrupted = streamEnded ? undefined : failure;
    settle({ status, costUsd, response: { ...meta, toolCalls: calls.size },
      failure: rateLimited ? "rate-limited" : incomplete ? "unreadable" : interrupted ?? (failed ? "provider" : undefined) });
  }
  if (!response.body) { finish("empty"); return response; }
  const reader = response.body.getReader();
  return new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          if (!oversized) consume(pending + decoder.decode());
          finish();
          controller.close();
          return;
        }
        const chunk = decoder.decode(value, { stream: true });
        if (streaming) {
          const lines = (pending + chunk).split("\n");
          pending = lines.pop()!;
          for (const line of lines) {
            if (!oversized) consume(line);
            oversized = false;
          }
        } else if (!oversized) pending += chunk;
        if (pending.length > limit) {
          pending = "";
          oversized = incomplete = true;
        }
        controller.enqueue(value);
      } catch (error) { finish("interrupted"); controller.error(error); }
    },
    cancel(reason) {
      finish("cancelled");
      return reader.cancel(reason);
    },
  }), { status, statusText: response.statusText, headers: response.headers });
}

export function meteredFetch(fetch: typeof globalThis.fetch, database: string, file: string, maxUsd: number, {
  imageModel = process.env.RIA_REAL_IMAGE_MODEL?.trim(), observeImage,
}: { imageModel?: string; observeImage?: (call: ReturnType<typeof imageProviderCall>) => void } = {}): typeof globalThis.fetch {
  const reserve = requestBudget(file, maxUsd);
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const provider = url.origin === "https://openrouter.ai" ? "openrouter" : url.origin === "https://api.deepseek.com" ? "deepseek" : null;
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    if (!provider || method.toUpperCase() !== "POST") return fetch(input, init);
    if (provider === "openrouter" && !["/api/v1/chat/completions", "/api/v1/embeddings", "/api/v1/images"].includes(url.pathname)) {
      throw new DOMException("Unexpected OpenRouter request path", "AbortError");
    }
    const json = typeof init?.body === "string" ? init.body : await new Request(input instanceof Request ? input.clone() : input, init).text();
    let body: Json;
    try { body = object(JSON.parse(json)); }
    catch { throw new DOMException("Invalid provider request JSON", "AbortError"); }
    const search = provider === "deepseek" && url.pathname === "/v1/tools/search";
    const image = provider === "openrouter" && url.pathname === "/api/v1/images" ? imageProviderCall(body, imageModel) : null;
    if (!image && (body.response_format === "b64_json" || body.input_references !== undefined ||
        (Array.isArray(body.modalities) && body.modalities.includes("image")))) {
      throw new DOMException("Unexpected image request path", "AbortError");
    }
    const model = search ? null : label(body.model);
    if (!model && !search) throw new Error("No model on provider request");
    const { requestId, preference, pricing, maxOutput, rates } = context(database, provider, model);
    const { estimate, configuration } = requestDetails(body, Buffer.byteLength(json), pricing, maxOutput, image?.imageReferences);
    const settle = reserve(requestId, estimate, { provider, preference, rates, ...configuration });
    try {
      if (image) observeImage?.(image);
      else observeReportRequest(database, body, requestId);
      return monitor(await fetch(input, init), settle, rates, !!image);
    } catch (error) {
      settle({ status: null, costUsd: null, response: {}, failure: "transport" });
      throw error;
    }
  };
}
