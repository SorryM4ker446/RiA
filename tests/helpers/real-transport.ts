import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { EventSourceParserStream } from "@ai-sdk/provider-utils";
import { gatewayModelId, gatewayPath, isGatewayId, modelProviders, type GatewayProtocol, type ProviderId } from "../../electron/model-providers.ts";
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

type Connection = { baseURL: string; protocol: GatewayProtocol };
type Route = GatewayProtocol | "image" | "edit" | "embedding" | "search";
const builtins = {
  openrouter: { ...modelProviders.openrouter, baseURL: "https://openrouter.ai/api/v1" },
  deepseek: { ...modelProviders.deepseek, baseURL: "https://api.deepseek.com" },
  openai: modelProviders.openai, anthropic: modelProviders.anthropic,
};

// A gateway may use a built-in origin or a tenant-specific path on a shared
// host. Attribute calls to the selected connection, never to the hostname alone.
function destinations(selected?: ProviderId, gateway?: Connection | null) {
  const routes = new Map<string, { provider: ProviderId; route: Route }>();
  const origins = new Set(Object.values(builtins).map(connection => new URL(connection.baseURL).origin));
  function register(provider: ProviderId, { baseURL, protocol }: Connection) {
    origins.add(new URL(baseURL).origin);
    const add = (path: string, route: Route) => routes.set(baseURL + path, { provider, route });
    add(gatewayPath(protocol), protocol);
    if (provider === "deepseek") {
      add("/responses", "responses");
      add("/v1/tools/search", "search");
    } else if (protocol !== "messages") {
      add("/embeddings", "embedding");
      if (provider === "openrouter") add("/images", "image");
      else {
        add("/images/generations", "image");
        add("/images/edits", "edit");
      }
    }
  }
  if (isGatewayId(selected)) {
    if (!gateway) throw new Error("Missing model connection for request accounting");
    register(selected, gateway);
  } else if (selected) register(selected, builtins[selected]);
  else for (const id of Object.keys(builtins) as (keyof typeof builtins)[]) register(id, builtins[id]);
  return (url: URL) => {
    const destination = routes.get(url.href);
    if (!destination && (origins.has(url.origin) || selected && /\/(?:responses|messages|chat\/completions|embeddings|images(?:\/edits|\/generations)?|tools\/search)\/?$/.test(url.pathname))) {
      throw new DOMException("Unexpected provider request path", "AbortError");
    }
    return destination;
  };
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

function openAIImageCall(body: Json, model: string | undefined, edit?: FormData) {
  if (!model || body.model !== model) throw new DOMException("Unexpected image model", "AbortError");
  const invalid = () => new DOMException("Invalid image request", "AbortError");
  if (body.n !== 1 || typeof body.prompt !== "string" || !body.prompt.trim() ||
    (body.response_format !== undefined && body.response_format !== "b64_json") || body.stream || body.messages ||
    body.input_references || body.modalities || body.image || body.mask) throw invalid();
  const files = edit ? [...edit.getAll("image"), ...edit.getAll("image[]")] : [];
  if (edit) {
    if (["model", "n", "prompt"].some(key => edit.getAll(key).length !== 1) ||
      !files.length || files.length > MEDIA_LIMITS.referenceCount || edit.getAll("mask").length > 1) throw invalid();
    let size = 0;
    for (const file of [...files, ...edit.getAll("mask")]) {
      if (typeof file === "string" || !file.size || !/^image\/(png|jpeg|webp)$/.test(file.type)) throw invalid();
      size += file.size;
    }
    if (size > MEDIA_LIMITS.referenceBytes) throw invalid();
  }
  return { type: "provider-call", stream: false, messages: [], toolCount: 0, imageReferences: files.length };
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
    const configured = object(provider !== "openrouter" && model && prefs.rates?.[provider + ":" + model]);
    const input = amount(configured.inputPerMillion), output = amount(configured.outputPerMillion);
    const rates = input !== null && output !== null ? { input, output } : null;
    return {
      requestId: candidates.length === 1 ? String(candidates[0].id) : null,
      preference: typeof prefs.thinking?.enabled === "boolean"
        ? { enabled: prefs.thinking.enabled, effort: effort(prefs.thinking.effort) } : null,
      rates, pricing: rates ? { prompt: rates.input / 1e6, completion: rates.output / 1e6 } : object(item?.pricing),
      maxOutput: amount(item?.maxOutputTokens), perRequest: amount(configured.perRequest),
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
      thinking.type === "enabled" || thinking.type === "adaptive" ? true : thinking.type === "disabled" ? false : null,
    reasoningEffort: effort(reasoning.effort) ?? effort(body.reasoning_effort) ?? effort(object(body.output_config).effort),
    reasoningLimit: amount(reasoning.max_tokens) ?? amount(thinking.budget_tokens), tools: tools.length,
    toolDigest: createHash("sha256").update(JSON.stringify(tools)).digest("hex"),
    parallelTools: typeof body.parallel_tool_calls === "boolean" ? body.parallel_tool_calls : null,
  } };
}

// Observe bytes on the consumer's read path. Cloning a streaming response
// would keep the upstream reader alive after cancellation.
type Quote = { route: Route; rates: ReturnType<typeof context>["rates"]; perRequest: number | null };
function monitor(response: Response, settle: ReturnType<ReturnType<typeof requestBudget>>, { route, rates, perRequest }: Quote) {
  const { status } = response;
  if (!response.body) {
    settle({ status, costUsd: null, response: {}, failure: "empty" });
    return response;
  }
  const image = route === "image" || route === "edit";
  const meta: Json = { provider: null, model: null, quantization: null, reasoningTokens: null };
  const calls = new Set<number>();
  let costUsd: number | null = null, failed = !response.ok, incomplete = false;
  let rateLimited = false, streamEnded = false, imageReturned = false;
  let terminalCost = false;
  const streaming = response.headers.get("content-type")?.toLowerCase().includes("text/event-stream");
  let responseId: string | undefined;
  let input: number | null = null, output: number | null = null, cacheRead = 0, cacheWrite = 0;
  // A valid base64 image may exceed the text receipt buffer before usage arrives.
  const limit = image && !streaming ? GENERATED_IMAGE_RESPONSE_BYTES : 16 * 1024 * 1024;
  const decoder = new TextDecoder();
  let pending = "";
  function consume(raw: string) {
    const text = raw.trim();
    if (streaming && text === "[DONE]") {
      if (route === "chat-completions") streamEnded = true;
      return;
    }
    if (!text) return;
    let chunk: Json;
    try { chunk = object(JSON.parse(text)); } catch { incomplete = true; return; }
    const frame = object(route === "responses" ? chunk.response ?? chunk : route === "messages" ? chunk.message ?? chunk : chunk);
    const error = object(frame.error ?? chunk.error ?? chunk);
    failed ||= Boolean(frame.error || chunk.error || chunk.type === "error" || chunk.type === "response.failed" || frame.status === "failed");
    rateLimited ||= error.code === 429 || error.code === "429" || error.code === "rate_limit_exceeded" || error.type === "rate_limit_error";
    for (const key of ["provider", "model", "quantization"]) meta[key] = label(frame[key]) ?? meta[key];
    if (streaming && typeof frame.id === "string") {
      responseId ??= frame.id;
      if (frame.id !== responseId) incomplete = true;
    }
    if (streamEnded && chunk.type !== "ping") incomplete = true;
    if (route === "responses") {
      streamEnded ||= chunk.type === "response.completed" || chunk.type === "response.incomplete" || chunk.type === "response.failed";
      if (object(chunk.item).type === "function_call" && typeof chunk.output_index === "number") calls.add(chunk.output_index);
      if (Array.isArray(frame.output)) frame.output.forEach((part, i) => { if (part?.type === "function_call") calls.add(i); });
    } else if (route === "messages") {
      streamEnded ||= chunk.type === "message_stop";
      if (object(chunk.content_block).type === "tool_use" && typeof chunk.index === "number") calls.add(chunk.index);
      if (Array.isArray(frame.content)) frame.content.forEach((part, i) => { if (part?.type === "tool_use") calls.add(i); });
    } else if (image) {
      const item = Array.isArray(frame.data) && frame.data.length === 1 ? frame.data[0] : null;
      failed ||= !!(frame.incomplete_details || item?.error || item?.incomplete_details || item?.status === "failed");
      imageReturned = typeof item?.b64_json === "string" && !!item.b64_json;
    }
    const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
    const batch = choices[0]?.delta?.tool_calls ?? choices[0]?.message?.tool_calls;
    if (Array.isArray(batch)) batch.forEach((call, index) => calls.add(amount(call?.index) ?? index));
    const usage = object(frame.usage);
    if (Object.hasOwn(usage, "cost")) {
      const cost = amount(usage.cost);
      if (cost === null) incomplete = true;
      else {
        if (costUsd !== null && cost !== costUsd) incomplete = true;
        meta.costSource = "provider";
        costUsd = Math.max(cost, costUsd ?? 0);
        terminalCost ||= !streaming || route === "chat-completions" || streamEnded || (chunk.type === "message_delta" && !!object(chunk.delta).stop_reason);
      }
    }
    // Responses snapshots before completion and Messages' opening output
    // count are provisional. Messages cache reads/writes are additional
    // inputs, while other protocols include them in their input total.
    if (streaming && route === "responses" && !streamEnded) return;
    const count = (n: unknown, fallback: number | null) => {
      if (n == null) return fallback;
      if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0) return n;
      incomplete = true;
      return null;
    };
    input = count(usage.prompt_tokens ?? usage.input_tokens, input);
    if (route === "messages") {
      cacheRead = count(usage.cache_read_input_tokens, cacheRead) ?? 0;
      cacheWrite = count(usage.cache_creation_input_tokens, cacheWrite) ?? 0;
      if (streaming && !(chunk.type === "message_delta" && object(chunk.delta).stop_reason)) return;
    }
    output = count(usage.completion_tokens ?? usage.output_tokens, output);
    const details = object(usage.completion_tokens_details ?? usage.output_tokens_details);
    meta.reasoningTokens = amount(details.reasoning_tokens) ?? amount(details.thinking_tokens) ?? amount(usage.reasoning_tokens) ?? meta.reasoningTokens;
  }
  // Feed the SDK's SSE parser without teeing or reserializing the actual
  // response. Drain the observer before settling a cancellation or EOF.
  const events = streaming ? new EventSourceParserStream({ maxBufferSize: limit }) : undefined;
  const writer = events?.writable.getWriter();
  const drained = events?.readable.pipeTo(new WritableStream({ write({ data }) { consume(data); } }))
    .catch(() => { incomplete = true; });
  async function complete(failure?: string) {
    if (writer) {
      await writer.close().catch(() => { incomplete = true; });
      await drained;
    }
    const interrupted = streamEnded ? undefined : failure ?? (streaming ? "interrupted" : undefined);
    if (costUsd !== null && !terminalCost && !failed && !interrupted) incomplete = true;
    if (costUsd === null && !failed && !incomplete && !interrupted) {
      if (image && imageReturned) costUsd = perRequest;
      else if (!image && rates && input !== null && output !== null) {
        costUsd = amount(((input + cacheRead + cacheWrite) * rates.input + output * rates.output) / 1e6);
      }
      if (costUsd !== null) meta.costSource = "configured";
    }
    settle({ status, costUsd, response: { ...meta, toolCalls: calls.size },
      failure: rateLimited ? "rate-limited" : incomplete ? "unreadable" : interrupted ?? (failed ? "provider" : undefined) });
  }
  const reader = response.body.getReader();
  let closing: Promise<void> | undefined;
  const finish = (failure?: string) => closing ??= complete(failure);
  return new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          if (!writer && !incomplete) consume(pending + decoder.decode());
          await finish();
          controller.close();
          return;
        }
        const chunk = decoder.decode(value, { stream: true });
        if (writer) await writer.write(chunk).catch(() => { incomplete = true; });
        else if (pending.length + chunk.length > limit) incomplete = true;
        else if (!incomplete) pending += chunk;
        controller.enqueue(value);
      } catch (error) { await finish("interrupted"); controller.error(error); }
    },
    async cancel(reason) {
      await Promise.all([finish("cancelled"), reader.cancel(reason)]);
    },
  }), { status, statusText: response.statusText, headers: response.headers });
}

export function meteredFetch(fetch: typeof globalThis.fetch, database: string, file: string, maxUsd: number, {
  provider: selected, gateway, model: chatModel, imageModel = process.env.RIA_REAL_IMAGE_MODEL?.trim(), observeImage,
}: { provider?: ProviderId; gateway?: Connection | null; model?: string; imageModel?: string;
  observeImage?: (call: ReturnType<typeof imageProviderCall>) => void } = {}): typeof globalThis.fetch {
  const reserve = requestBudget(file, maxUsd);
  const destination = destinations(selected, gateway);
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    if (method.toUpperCase() !== "POST") return fetch(input, init);
    const target = destination(url);
    if (!target) return fetch(input, init);
    const { provider, route } = target;
    const clone = () => new Request(input instanceof Request ? input.clone() : input, init);
    let body: Json;
    let bytes = 0, form: FormData | undefined;
    if (route === "edit") {
      try { form = init?.body instanceof FormData ? init.body : await clone().formData(); }
      catch { throw new DOMException("Invalid image request", "AbortError"); }
      for (const value of form.values()) bytes += typeof value === "string" ? Buffer.byteLength(value) : value.size;
      body = { model: form.get("model"), n: Number(form.get("n")), prompt: form.get("prompt") };
    } else {
      const json = typeof init?.body === "string" ? init.body : await clone().text();
      bytes = Buffer.byteLength(json);
      try { body = object(JSON.parse(json)); }
      catch { throw new DOMException("Invalid provider request JSON", "AbortError"); }
    }
    const image = route !== "image" && route !== "edit" ? null
      : provider === "openrouter" ? imageProviderCall(body, imageModel) : openAIImageCall(body, imageModel, form);
    if (!image && (body.response_format === "b64_json" || body.input_references !== undefined ||
        (Array.isArray(body.modalities) && body.modalities.includes("image")))) {
      throw new DOMException("Unexpected image request path", "AbortError");
    }
    const model = route === "search" || !gatewayModelId(body.model) ? null : body.model;
    if (!model && route !== "search") throw new DOMException("No model on provider request", "AbortError");
    if (chatModel && !image && model && model !== chatModel) throw new DOMException("Unexpected provider model", "AbortError");
    // Native search tools can incur charges outside the configured token
    // rates. Only a total reported by the upstream can settle that request.
    const search = route === "search" || (Array.isArray(body.tools) && body.tools.some(tool =>
      typeof tool?.type === "string" && /^(?:openrouter:)?web_search(?:_|$)/.test(tool.type)));
    const { requestId, preference, pricing, maxOutput, rates, perRequest } = context(database, provider, model);
    const { estimate, configuration } = requestDetails(body, bytes, pricing, maxOutput, image?.imageReferences);
    const settle = reserve(requestId, image ? perRequest : estimate,
      { provider, route, preference, rates, ...configuration, ...(image && { perRequest }) }, search);
    try {
      if (image) observeImage?.(image);
      else observeReportRequest(database, body, requestId);
      const response = await fetch(input, { ...init, redirect: "error" });
      return monitor(response, settle, { route, rates: search ? null : rates, perRequest });
    } catch (error) {
      settle({ status: null, costUsd: null, response: {}, failure: "transport" });
      throw error;
    }
  };
}
