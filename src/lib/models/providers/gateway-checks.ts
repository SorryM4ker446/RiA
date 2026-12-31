import { ImageResponseError, EmbeddingResponseError } from "./types";
import { randomUUID } from "node:crypto";
import type { LanguageModelV3CallOptions, LanguageModelV3ToolCall, LanguageModelV3Prompt } from "@ai-sdk/provider";
import { APICallError } from "ai";
import { z } from "zod";
import type { DirectProbeId, GatewayChecks, GatewayDraft, GatewayId } from "../../../../electron/model-providers";
import { MAX_VECTOR_DIMENSIONS } from "@/lib/documents/vectors";
import { beginModelAttempt } from "../call-controls";
import { recordModelAttempt } from "../usage";
import { generationFailure, responseFinish, withReportedCost } from "../response-finish";
import { inspectToolBatch, type LocalToolBatch } from "../response-tools";
import { toolStreamGuard } from "./tool-stream";
import { gatewayChatModel } from "./gateway";
import { createMessagesModel } from "./anthropic";
import { ResponsesFailure } from "./responses-failure";
import { openAIEmbedding, openAIImage } from "./openai-media";

type Connection = GatewayDraft & { apiKey: string };
type Measurement = { usage?: unknown; providerMetadata?: unknown };

async function sampleImage() {
  const sharp = (await import("sharp")).default;
  return sharp({ create: { width: 256, height: 256, channels: 3, background: "#ff0000" } }).png().toBuffer();
}

export async function checkGateway(connection: Connection, modelId: string, action: "test" | "image" | "edit" | "embedding",
  signal: AbortSignal, official?: DirectProbeId) {
  // Unsaved drafts cannot borrow the billing identity of a different target.
  const providerId: GatewayId | DirectProbeId = official ?? connection.id ?? `gateway-${randomUUID()}`;
  const mode = action === "test" ? "chat" : action === "embedding" ? "embedding" : "image";
  const ref = { providerId, modelId };
  const limits = { maxOutputTokens: 256, abortSignal: signal };
  async function measure<T>(run: (observe: (result: Measurement) => void) => Promise<T>, params?: LanguageModelV3CallOptions) {
    const admission = await beginModelAttempt({ mode, ref, signal, source: "unattributed", prompt: params?.prompt, tools: params?.tools, maxOutputTokens: params?.maxOutputTokens });
    const started = Date.now();
    let measured: Measurement = {};
    let error: unknown;
    try {
      signal.throwIfAborted();
      const result = await run(value => { measured = value; });
      signal.throwIfAborted();
      return result;
    } catch (cause) {
      error = cause;
      if (cause instanceof ImageResponseError || cause instanceof EmbeddingResponseError || cause instanceof ResponsesFailure) measured = cause.measurement;
      throw cause;
    } finally {
      await recordModelAttempt({ attemptId: admission.id, mode, modelProvider: providerId, modelId, source: "unattributed",
        started, error, usage: measured.usage, metadata: measured.providerMetadata, rate: admission.rate });
    }
  }
  if (action === "embedding") return measure(async observe => {
    const result = await openAIEmbedding(connection, modelId).doEmbed({ values: ["red", "blue"], abortSignal: signal });
    observe(result);
    return { passed: result.embeddings[0].length <= MAX_VECTOR_DIMENSIONS };
  });
  if (action !== "test") {
    try {
      return await measure(async observe => {
        const files = action === "edit" ? [{ type: "file" as const, mediaType: "image/png", data: await sampleImage() }] : undefined;
        const result = await openAIImage(connection, modelId).doGenerate({
          files, prompt: "Draw a small blue circle on a white background.", n: 1, size: "1024x1024",
          aspectRatio: undefined, mask: undefined, seed: undefined, providerOptions: {}, abortSignal: signal,
        });
        observe(result);
        return { passed: true };
      });
    } catch (error) {
      signal.throwIfAborted();
      // An explicit rejection of the sample withdraws a prior edit check.
      // Preserve it on outages, account errors and uncertain generation.
      if (APICallError.isInstance(error) && [400, 404, 405, 415, 422].includes(error.statusCode ?? 0)) return { passed: false };
      throw error;
    }
  }

  // Direct Messages uses the SDK's streaming defaults. Compatible gateways
  // opt out of eager tool input, so probing them needs the same distinction.
  const model = official && connection.protocol === "messages"
    ? createMessagesModel(modelId, connection.apiKey, connection.baseURL) : gatewayChatModel(connection, modelId);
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
    return measure(async observe => {
      const result = withReportedCost(await model.doGenerate(params));
      observe(result);
      const failure = generationFailure(result.finishReason);
      if (failure) throw failure;
      return result.finishReason.unified === "stop" ? result.content.flatMap(p => p.type === "text" ? [p.text] : []).join("").trim() : "";
    }, params);
  };
  let call: LanguageModelV3ToolCall | undefined;
  async function stream(withTools: boolean) {
    const params = { ...limits, prompt: withTools ? request : basic, tools: withTools ? tools : undefined, includeRawChunks: true };
    return measure(async observe => {
      const guard = toolStreamGuard(model.provider, false, connection.protocol)!;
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
            failure ??= generationFailure(part.finishReason);
            if (failure !== undefined) throw failure;
            finish = responseFinish(model.provider, part.finishReason, batch, connection.protocol).unified;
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
      if (!APICallError.isInstance(error) || (error.statusCode !== 400 && error.statusCode !== 422)
        || error instanceof ResponsesFailure) throw error;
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
  if (connection.protocol !== "chat-completions" && checks.result && call) {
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
