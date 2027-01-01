import { randomUUID } from "node:crypto";
import { InvalidResponseDataError } from "@ai-sdk/provider";
import type { LanguageModelV3CallOptions, LanguageModelV3ToolCall, LanguageModelV3Prompt } from "@ai-sdk/provider";
import { APICallError } from "ai";
import { z } from "zod";
import { modelProviders, type DirectProbeId, type GatewayChecks, type GatewayDraft, type GatewayId } from "../../../electron/model-providers";
import { t } from "@/lib/locale";
import { normalizeVector } from "@/lib/documents/vectors";
import type { LibraryMode } from "./preferences-schema";
import { CatalogFetchError, getModelProvider } from "./providers";
import { measureProbe, probeText, sampleImage } from "./verification";
import { credentialRevision } from "./catalog-snapshot";
import { providerAccessFailure } from "./provider-errors";
import { generationFailure, responseFinish } from "./response-finish";
import { inspectToolBatch, type LocalToolBatch } from "./response-tools";
import { toolStreamGuard } from "./providers/tool-stream";
import { configuredGateways, gatewayCatalog, gatewayModels } from "./providers/gateway";
import { ChatResponseFailure } from "./providers/chat-failure";

type Connection = GatewayDraft & { apiKey: string };
type Measurement = { usage?: unknown; providerMetadata?: unknown };

export async function probeCatalog(connection: Connection, signal: AbortSignal, official?: DirectProbeId) {
  // A valid list with no compatible models can be shown as zero matches.
  // A library refresh must still protect any previous snapshot in this case.
  const empty = (error: unknown) => {
    if (error instanceof CatalogFetchError && error.reason === "emptyCatalog" && !error.detail) return null;
    throw error;
  };
  if (!official) {
    const catalog = await gatewayCatalog(connection, signal).catch(empty);
    return { models: catalog?.models.map(row => row.modelId) ?? [] };
  }
  const provider = getModelProvider(official);
  const catalog = await provider.createProbe(connection.apiKey).fetchCatalog(signal).catch(empty);
  const models = catalog?.models ?? [];
  const ids = (mode: LibraryMode) => models.filter(row => row.modes.includes(mode)).map(row => row.modelId);
  return {
    models: ids("chat"),
    ...(provider.offeredModes.includes("image") && { imageModels: ids("image") }),
    ...(provider.offeredModes.includes("embedding") && { embeddingModels: ids("embedding") }),
  };
}

/** Only an exact saved target and credential can change the library's access. */
export function currentProbeProvider(connection: Connection, official?: DirectProbeId) {
  if (official) {
    const provider = modelProviders[official];
    if (provider.baseURL === connection.baseURL && provider.protocol === connection.protocol
      && process.env[provider.apiKeyEnv]?.trim() === connection.apiKey) return official;
  } else if (connection.id) {
    const saved = configuredGateways().get(connection.id);
    if (saved?.baseURL === connection.baseURL && saved.protocol === connection.protocol
      && saved.revision === connection.revision && saved.apiKey === connection.apiKey) return saved.id;
  }
}

export async function checkGateway(connection: Connection, modelId: string, action: "test" | "image" | "edit" | "embedding",
  signal: AbortSignal, official?: DirectProbeId) {
  // Unsaved drafts cannot borrow the billing identity of a different target.
  const providerId: GatewayId | DirectProbeId = official ?? connection.id ?? `gateway-${randomUUID()}`;
  const mode = action === "test" ? "chat" : action === "embedding" ? "embedding" : "image";
  const provider = official && getModelProvider(official);
  const probe = provider?.createProbe(connection.apiKey);
  const unsupported = () => ({ error: t("settings.gateway.unsupportedModel") });
  if (probe && !probe.supportsModel(modelId, mode)) return unsupported();
  const models = probe ?? gatewayModels(connection);
  const ref = { providerId, modelId };
  const limits = { maxOutputTokens: 256, abortSignal: signal };
  const draft = currentProbeProvider(connection, official) === undefined;
  const credential = draft ? null : credentialRevision(providerId);
  function measure<T>(run: (observe: (result: Measurement) => void) => Promise<T>, params?: LanguageModelV3CallOptions,
    passed?: (result: T) => boolean) {
    return measureProbe({ mode, ref, signal, credential, draft }, run, params, passed);
  }
  if (action === "embedding") {
    const model = models.createEmbeddingModel?.(modelId);
    if (!model) return unsupported();
    return measure(async observe => {
      const result = await model.doEmbed({ values: ["red", "blue"], abortSignal: signal });
      observe(result);
      return { passed: result.embeddings.length === 2 && result.embeddings.every(value => !!normalizeVector(value)) };
    }, undefined, result => result.passed);
  }
  if (action !== "test") {
    const model = models.createImageModel?.(modelId);
    if (!model) return unsupported();
    try {
      return await measure(async observe => {
        const files = action === "edit" ? [{ type: "file" as const, mediaType: "image/png", data: await sampleImage() }] : undefined;
        const result = await model.doGenerate({
          files, prompt: "Draw a small blue circle on a white background.", n: 1, size: "1024x1024",
          aspectRatio: undefined, mask: undefined, seed: undefined, providerOptions: {}, abortSignal: signal,
        });
        observe(result);
        return { passed: true };
      }, undefined, result => result.passed);
    } catch (error) {
      signal.throwIfAborted();
      if (providerAccessFailure(error)) throw error;
      // An explicit rejection of the sample withdraws a prior edit check.
      // Preserve it on outages, account errors and uncertain generation.
      if (APICallError.isInstance(error) && [400, 404, 405, 415, 422].includes(error.statusCode ?? 0)) return { passed: false };
      throw error;
    }
  }

  const model = models.createChatModel(modelId);
  const transport = provider ?? connection;
  const checks: GatewayChecks = { basic: null, stream: null, tools: null, result: null, image: null };
  const ask = (text: string): LanguageModelV3Prompt => [{ role: "user", content: [{ type: "text", text }] }];
  const tools: LanguageModelV3CallOptions["tools"] = [{
    type: "function", name: "ria_probe", description: "Return a test code. No external actions.",
    inputSchema: { type: "object", properties: { value: { type: "string", enum: ["ping"] } }, required: ["value"], additionalProperties: false },
  }];
  const basic = ask("Reply with just OK.");
  const request = ask("Call ria_probe once with value ping. Then return only the exact test code from the tool result.");
  const generate = (prompt: LanguageModelV3Prompt, withTools = false) => {
    const params = { ...limits, prompt, tools: withTools ? tools : undefined };
    return measure<string>(async observe => probeText(transport, await model.doGenerate(params), observe), params, prompt === basic ? Boolean : undefined);
  };
  let call: LanguageModelV3ToolCall | undefined;
  async function stream(withTools: boolean) {
    const params = { ...limits, prompt: withTools ? request : basic, tools: withTools ? tools : undefined, includeRawChunks: true };
    return measure(async observe => {
      const guard = toolStreamGuard(transport);
      const result = await model.doStream(params);
      const reader = guard.transform(result.stream, params.tools).getReader();
      const cancel = () => { void reader.cancel(signal.reason).catch(() => undefined); };
      signal.addEventListener("abort", cancel, { once: true });
      let text = "", finish: string | undefined, batch: LocalToolBatch = "none";
      let candidate: LanguageModelV3ToolCall | undefined;
      let duplicate = false, failure: unknown;
      try {
        signal.throwIfAborted();
        for (;;) {
          const item = await reader.read();
          if (item.done) break;
          const part = item.value;
          // The SDK can emit an error or a rejected tool call before it
          // flushes usage. Read that receipt before deciding the probe.
          if (part.type === "error") {
            failure ??= part.error ?? new Error("Model stream failed");
            if (guard.failedResponse) {
              observe(guard.failedResponse);
              throw failure;
            }
            if (finish) throw failure;
            continue;
          }
          if (finish) throw new Error("Conflicting stream ending");
          batch = inspectToolBatch(batch, part);
          if (part.type === "text-delta") text += part.delta;
          if (part.type === "tool-call") {
            if (candidate) duplicate = true;
            candidate ??= part;
          }
          if (part.type === "finish") {
            observe(guard.failedResponse ?? part);
            // A cleanly closed sample with tool fragments but no completion
            // does not prove tool support. A transport or provider error
            // still stops the entire sequence.
            // The compatible SDK also emits an empty-data validation error
            // immediately before its synthetic finish on a missing receipt.
            if (withTools && part.finishReason.raw === "missing-tool-finish"
              && (failure === undefined || InvalidResponseDataError.isInstance(failure) && failure.data === undefined)) return false;
            failure ??= generationFailure(part.finishReason);
            if (failure !== undefined) throw failure;
            finish = responseFinish(transport.protocol, part.finishReason, batch).unified;
          }
        }
        signal.throwIfAborted();
        if (failure !== undefined) throw failure;
        if (!finish) throw new Error("Incomplete model stream");
        if (guard.invalid || duplicate) return false;
        if (!withTools) return !candidate && finish === "stop" && !!text.trim();
        if (!candidate || candidate.providerExecuted || !candidate.toolCallId || candidate.toolName !== "ria_probe"
          || !z.strictObject({ value: z.literal("ping") }).safeParse(JSON.parse(candidate.input)).success
          || finish !== "tool-calls") return false;
        call = candidate;
        return true;
      } finally {
        signal.removeEventListener("abort", cancel);
        await reader.cancel().catch(() => undefined);
      }
    }, params);
  }
  async function check(key: keyof GatewayChecks, run: () => Promise<boolean>) {
    signal.throwIfAborted();
    try { checks[key] = await run(); }
    catch (error) {
      signal.throwIfAborted();
      // Only a rejected request shape is evidence against this feature.
      // Stop the paid sequence on transport, service or admission failures.
      if (providerAccessFailure(error) || !APICallError.isInstance(error) || (error.statusCode !== 400 && error.statusCode !== 422)
        || error instanceof ChatResponseFailure) throw error;
      checks[key] = false;
    }
  }
  await check("basic", async () => Boolean(await generate(basic)));
  await check("stream", () => stream(false));
  await check("tools", () => stream(true));
  if (checks.tools && call) {
    const { toolName, toolCallId } = call;
    const code = randomUUID().slice(0, 8);
    await check("result", async () => (await generate([...request,
      { role: "assistant", content: [{ type: "tool-call", toolName, toolCallId, input: { value: "ping" } }] },
      { role: "tool", content: [{ type: "tool-result", toolName, toolCallId, output: { type: "text", value: code } }] },
    ], true)) === code);
  }
  const sample = await sampleImage();
  await check("image", async () => /^red[.!]?$/i.test(await generate([{ role: "user", content: [
    { type: "text", text: "What is the main color? Reply with one English word." },
    { type: "file", mediaType: "image/png", data: sample },
  ] }])));
  // The Chat Completions SDK serializes multimodal tool outputs as JSON
  // text. Never send image bytes through that conversion, even for a test.
  if (transport.protocol !== "chat-completions" && checks.result && call) {
    const { toolName, toolCallId } = call;
    await check("toolImage", async () => /^red[.!]?$/i.test(await generate([
      ...ask("Call ria_probe once with value ping. Name the main color of the returned image in one English word."),
      { role: "assistant", content: [{ type: "tool-call", toolName, toolCallId, input: { value: "ping" } }] },
      { role: "tool", content: [{ type: "tool-result", toolName, toolCallId, output: { type: "content", value: [
        { type: "image-data", mediaType: "image/png", data: sample.toString("base64") },
      ] } }] },
    ], true)));
  }
  return { checks };
}
