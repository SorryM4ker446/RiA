import { notifyObserver } from "@/lib/observer";
import { randomUUID } from "node:crypto";
import { wrapLanguageModel, wrapEmbeddingModel, type LanguageModel, type EmbeddingModel } from "ai";
import { t } from "@/lib/locale";
import { dataRequestContext } from "@/lib/server/data-operations";
import { ApiError } from "@/lib/server/api-error";
import { acquireModelLease, beforeLibrarySubmission, getModelPreferences, modelForCall, modelInLibrary, withModelLease } from "@/lib/models/preferences";
import { EmbeddingResponseError, getModelProvider, type ReasoningPreference, type ToolHistory } from "@/lib/models/providers";
import { canFallback, recordModelAttempt } from "@/lib/models/usage";
import { isBackgroundCall, modelCallObserver, modelCallSource } from "./call-context";
import { beginModelAttempt } from "./call-controls";
import { assertCurrentCredential } from "./access";
import { credentialRevision } from "./catalog-snapshot";
import { replayTag } from "./replay-credentials";
import { type ModelPreferences, type ModelRef } from "@/lib/models/preferences-schema";
import { acceptsToolImages, libraryModel, modelRefKey, type ModelLibraryItem } from "@/lib/models/preferences-schema";
import { assertContextFits, contextBudget, estimateContextTokens, MIN_CALIBRATION, requestOutputCap, type ContextBudget } from "./context-budget";
import { contextCalibration } from "./context-calibration";
import { failureAfterOutput } from "./context-overflow";
import { MODEL_RETRIES, QUICK_RETRIES, retryDelay, waitForRetry } from "./model-retry";
import { continueTruncated } from "./continuation";
import { completedGeneration, generationFailure, responseFinish } from "./response-finish";
import { checkedGeneration, distinguishToolCalls, inspectToolBatch, reserveToolIds, type LocalToolBatch } from "./response-tools";
import { toolStreamGuard } from "./providers/tool-stream";
import { ChatResponseFailure } from "./providers/chat-failure";
import { needsCacheBreakpoints, withCacheBreakpoints } from "./prompt-cache";
import { projectReasoning, reasoningOrigin, streamedReasoning, tagGeneratedReasoning } from "./reasoning-replay";
import { projectTerminalInputs, sanitizeTerminalToolCall } from "@/lib/terminal/model-input";

type Model = Extract<LanguageModel, { specificationVersion: "v3" }>;
type Embed = Extract<EmbeddingModel, { specificationVersion: "v3" }>;
type StreamResult = Awaited<ReturnType<Model["doStream"]>>;
type Part = StreamResult["stream"] extends ReadableStream<infer T> ? T : never;
type StreamParams = Parameters<Model["doStream"]>[0];
type Prompt = StreamParams["prompt"];

export type ObserveOptions = {
  /** Tool IDs already used by the conversation, including records absent from the fitted prompt. */
  reservedToolCallIds?: readonly string[];
  /** Let the chat loop re-plan a truncated text reply before automatically continuing it. */
  yieldTextLimit?: () => boolean;
  /** An agent can inherit a scheduled turn’s spending limits while keeping its own usage source. */
  scheduled?: boolean;
  /** Recheck request-specific access immediately before sending each attempt. */
  beforeSubmit?: () => Promise<void>;
  /** A speculative summary has one admitted attempt on the model it was planned for. */
  singleAttempt?: boolean;
  /** This generated call repeats a prefix the conversation just sent, so it may read it from a provider's cache. */
  readsCachedPrefix?: boolean;
  /**
   * Called when the model answering changes: to the fallback when it takes
   * over, or back to the selected model when the fallback, tried first during a
   * degradation, fails. The caller re-plans the request for that model (its
   * context window and calibration) and may return the current call's prompt
   * prepared for it.
   */
  onSwitch?: (ref: ModelRef) => Promise<Prompt | undefined>;
  /** A repeated request can reissue actions under new tool call IDs. */
  onRetry?: () => void;
  /** Applied per attempt, in the terms of whichever model answers it. */
  reasoning?: ReasoningPreference;
};

const sameRef = (a: ModelRef, b: ModelRef) => a.providerId === b.providerId && a.modelId === b.modelId;
const unsupportedImages = (prompt: Prompt, model: ModelLibraryItem) => prompt.some(message => {
  if (message.role === "user") return !model.supportsImageInput && message.content.some(part => part.type === "file");
  if (message.role !== "tool" && message.role !== "assistant") return false;
  return !acceptsToolImages(model) && message.content.some(part => part.type === "tool-result" && part.output.type === "content"
    && part.output.value.some(item => item.type === "image-data" || item.type === "image-url"));
});

function checkInput(model: ModelLibraryItem, params: StreamParams) {
  const issue = params.tools?.length && !model.supportsTools ? t("lib.models.chatNoTools")
    : unsupportedImages(params.prompt, model) ? t(model.supportsImageInput ? "lib.models.chatNoToolImage" : "lib.models.chatNoImage") : null;
  if (issue) throw new ApiError({ code: "VALIDATION_ERROR", message: `${t("lib.models.chatPrefix")} ${model.modelId} ${issue}` });
}

/**
 * How long a chat model that failed stays degraded. Within the window its calls
 * go to the fallback first, instead of every request waiting on the same
 * failure and its retries; the model is still tried if the fallback fails, and
 * is tried first again once the window ends. A success clears it early.
 */
export const DEGRADED_FOR_MS = 5 * 60_000;
type Degradation = { fallback: string; until: number; revision: string | null; fallbackRevision: string | null };
// Shared by every request in the service; kept on globalThis so a module reload
// in development does not forget an outage.
const degradationStore = globalThis as typeof globalThis & { __riaChatDegradations?: Map<string, Degradation> };
const degradations = degradationStore.__riaChatDegradations ??= new Map<string, Degradation>();
function degradedTo(primary: ModelRef, fallback: ModelRef) {
  const key = modelRefKey(primary), entry = degradations.get(key);
  if (!entry) return false;
  if (entry.until <= Date.now() || entry.revision !== credentialRevision(primary.providerId)) {
    degradations.delete(key);
    return false;
  }
  return entry.fallback === modelRefKey(fallback) && entry.fallbackRevision === credentialRevision(fallback.providerId);
}
/** Forgets every degradation. */
export function clearChatDegradations() { degradations.clear(); }

/** Membership, persistent admission and accounting surround each provider attempt. */
export function observeLanguageModel(model: Model, ref: ModelRef, alternate: (ref: ModelRef) => Model, options: ObserveOptions = {}) {
  const modelRef = ref;
  const credential = credentialRevision(ref.providerId);
  const credentials = new Map([[ref.providerId, credential]]);
  // Use the credential captured for the attempt, even if a different key
  // becomes active while the response is in flight. Each item gets its own
  // tag so no stable account identifier enters message history.
  const originFor = (selected: ModelRef, modelId: string, id = randomUUID()) =>
    reasoningOrigin(selected, modelId, id, replayTag(credentials.get(selected.providerId), id));
  // A wrapper serves one request. `current` is the model the caller has planned
  // it for: the selected one, until the fallback takes over and keeps the rest
  // of the request, or the selected one again if the fallback fails first.
  let current: ModelRef = modelRef;
  // Planning a switch is reversible until a response is handed to the caller.
  // A later tool result may only return to that fallback, after fresh admission.
  let answeringFallback: ModelRef | undefined;
  // The SDK uses one ID namespace for all tool parts in an assistant message.
  const usedToolIds = new Set(options.reservedToolCallIds);
  let toolHistory: ToolHistory | undefined;
  const callSource = modelCallSource();
  const background = isBackgroundCall(callSource, options.scheduled);
  // An unattended call under a money ceiling spends its allowance on every
  // attempt, so it is not retried; without one it is, like any other.
  const retriable = async () => {
    if (options.singleAttempt) return false;
    if (!background) return true;
    const limits = (await getModelPreferences()).callLimits;
    return limits.backgroundMaxEstimatedUsd === null && limits.backgroundDailyEstimatedUsd === null;
  };
  /** The wait before trying again, said on the turn's stream so the page can show it. */
  const announceRetry = (attempt: number, delay: number) => {
    const observer = modelCallObserver();
    if (observer) void notifyObserver("model.retry.notify_failed", () => observer.retry(attempt, delay));
  };
  // A background call under a monetary ceiling is priced from its output cap, so
  // one with no known limit, which otherwise sends none, is bounded by the
  // planning reservation: it needs a figure to be priced at all.
  const pricedCap = (cap: number | undefined, capacity: ContextBudget, limits: ModelPreferences["callLimits"]) =>
    capacity.outputLimit === null && background && (limits.backgroundMaxEstimatedUsd !== null || limits.backgroundDailyEstimatedUsd !== null) ? Math.min(cap ?? capacity.outputTokens, capacity.outputTokens) : cap;
  /**
   * The output cap for one attempt on `target`. Callers that plan context (the
   * chat step manager, summaries) measure input more precisely, so this gate
   * refuses only input that cannot fit even at the lowest calibration. The cap
   * is sized from the learned calibration, which never understates the input.
   */
  const plannedCap = async (target: ModelRef, params: { prompt: unknown; tools?: unknown; maxOutputTokens?: number }) => {
    const settings = await getModelPreferences();
    const capacity = contextBudget(modelForCall(settings, "chat", target), settings.contextLimits[modelRefKey(target)]);
    const input = { prompt: params.prompt, tools: params.tools };
    assertContextFits(capacity, input, MIN_CALIBRATION);
    const estimated = estimateContextTokens(input, await contextCalibration(target));
    return pricedCap(requestOutputCap(capacity, params.maxOutputTokens, estimated), capacity, settings.callLimits);
  };
  /**
   * Who may answer a call, in the order they are tried. The fallback is a
   * candidate only if it can do everything the call asks of the selected model:
   * call the same tools, read the same images. Within a request the fallback
   * that took over keeps answering; across requests, while the selected model
   * is degraded, the fallback is tried first.
   */
  const candidatesFor = async (params: { prompt: Prompt; tools?: readonly unknown[] }): Promise<ModelRef[]> => {
    if (answeringFallback) return [answeringFallback];
    if (options.singleAttempt) return [modelRef];
    const settings = await getModelPreferences();
    if (!modelForCall(settings, "chat", modelRef)) return [modelRef];
    const configured = settings.chat.fallback;
    const fallbackModel = configured && getModelProvider(configured.providerId).isConfigured()
      ? libraryModel(settings, "chat", configured) : null;
    const fallback = configured && fallbackModel && !sameRef(configured, modelRef)
      && (!params.tools?.length || fallbackModel.supportsTools) && !unsupportedImages(params.prompt, fallbackModel) ? configured : null;
    if (!fallback) return [modelRef];
    if (!credentials.has(fallback.providerId)) credentials.set(fallback.providerId, credentialRevision(fallback.providerId));
    return degradedTo(modelRef, fallback) ? [fallback, modelRef] : [modelRef, fallback];
  };
  /** The call as the model now answering should receive it, re-planned by the caller when that model changes. */
  const switchTo = async <T extends { prompt: Prompt }>(selected: ModelRef, params: T): Promise<T> => {
    assertCurrentCredential(modelRef.providerId, credential);
    assertCurrentCredential(selected.providerId, credentials.get(selected.providerId) ?? null);
    current = selected;
    toolHistory = undefined;
    const prompt = await options.onSwitch?.(selected);
    return prompt ? { ...params, prompt } : params;
  };
  /** The selected model failing over to the fallback degrades it; the selected model answering ends that. */
  const noteFallingBack = (selected: ModelRef, next: ModelRef) => {
    if (sameRef(selected, modelRef)) degradations.set(modelRefKey(modelRef), { fallback: modelRefKey(next),
      until: Date.now() + DEGRADED_FOR_MS, revision: credential, fallbackRevision: credentials.get(next.providerId) ?? null });
  };
  const noteAnswered = (selected: ModelRef) => {
    if (sameRef(selected, modelRef)) degradations.delete(modelRefKey(modelRef));
    else answeringFallback = selected;
  };
  const withReasoning = async <T extends { providerOptions?: Record<string, Record<string, unknown>> }>(selected: ModelRef, params: T): Promise<T> => {
    if (!options.reasoning) return params;
    const own = getModelProvider(selected.providerId).reasoningOptions?.(options.reasoning, await modelInLibrary("chat", selected));
    return own ? { ...params, providerOptions: { ...params.providerOptions, ...own } } : params;
  };

  // Generation and streaming use the same prompt projection, admission
  // estimate and retry policy. Only a provider failure can change models.
  const prepareRequest = async (selected: ModelRef, params: StreamParams, cachePrefix: boolean) => {
    const prompt = projectReasoning(params.prompt, selected, true, id => replayTag(credentials.get(selected.providerId), id));
    const base = await withReasoning(selected, { ...params, prompt: projectTerminalInputs(prompt) });
    toolHistory ??= getModelProvider(selected.providerId).createToolHistory?.();
    const history = toolHistory?.(selected, base);
    const projected = history ? { ...base, prompt: history.prompt } : base;
    return { history, selectedParams: { ...projected, maxOutputTokens: await plannedCap(selected, projected),
      ...(cachePrefix && needsCacheBreakpoints(selected) ? { prompt: withCacheBreakpoints(projected.prompt) } : {}) } };
  };
  // Once text has been delivered, a continuation belongs to that provider.
  // A change to the fallback preference affects future handoffs only.
  const admit = (ref: ModelRef, params: StreamParams, fallback: boolean, continuing = false) =>
    beginModelAttempt({ mode: "chat", ref, source: callSource, background, prompt: params.prompt, tools: params.tools,
      maxOutputTokens: params.maxOutputTokens, fallback, signal: params.abortSignal, credential: credentials.get(ref.providerId) ?? null,
      fallbackFrom: fallback && !continuing ? { ref: modelRef, revision: credential } : undefined });
  function attempts(candidates: ModelRef[], signal?: AbortSignal) {
    let index = 0, retries = 0;
    return {
      get selected() { return candidates[index]; },
      // A degradation is only a preference. If the fallback cannot fit a
      // different request, re-plan it for the user's original model. Never
      // bypass admission, authorization or a continuation's fixed target.
      skipUndersizedFallback(error: unknown) {
        const next = candidates[index + 1];
        if (signal?.aborted || !next || !sameRef(next, modelRef)
          || !(error instanceof ApiError) || error.code !== "CONTEXT_LIMIT") return false;
        index++;
        retries = 0;
        return true;
      },
      async recover(error: unknown) {
        if (signal?.aborted) throw error;
        if (error instanceof ChatResponseFailure && error.outputStarted) throw failureAfterOutput(error);
        const next = candidates[index + 1];
        const delay = await retriable() ? retryDelay(error, retries, signal, next ? QUICK_RETRIES : MODEL_RETRIES) : null;
        if (delay !== null) {
          options.onRetry?.();
          announceRetry(++retries, delay);
          await waitForRetry(delay, signal);
          return;
        }
        if (!next || !canFallback(error, signal)) throw error;
        assertCurrentCredential(candidates[index].providerId, credentials.get(candidates[index].providerId) ?? null, signal);
        assertCurrentCredential(next.providerId, credentials.get(next.providerId) ?? null, signal);
        noteFallingBack(candidates[index], next);
        index++;
        retries = 0;
      },
    };
  }

  return wrapLanguageModel({ model, middleware: {
    specificationVersion: "v3",
    async wrapGenerate({ params }) {
      const candidates = await candidatesFor(params);
      const context = dataRequestContext();
      let base = params;
      // Even a non-streaming error can include evidence of generation.
      // The attempt policy checks it before permitting another submission.
      const plan = attempts(candidates, params.abortSignal);
      for (;;) {
        const selected = plan.selected, started = Date.now();
        const isFallback = !sameRef(selected, modelRef);
        let admission: Awaited<ReturnType<typeof beginModelAttempt>> | undefined;
        let awaitingProvider = false;
        try {
          if (!sameRef(selected, current)) base = await switchTo(selected, params);
          const { selectedParams, history } = await prepareRequest(selected, base, options.readsCachedPrefix === true);
          const result = await withModelLease("chat", selected, async item => {
            checkInput(item, selectedParams);
            admission = await admit(selected, selectedParams, isFallback);
            const provider = isFallback ? alternate(selected) : model;
            await options.beforeSubmit?.();
            await beforeLibrarySubmission(admission.access, params.abortSignal, model => checkInput(model, selectedParams));
            params.abortSignal?.throwIfAborted();
            awaitingProvider = true;
            const result = await provider.doGenerate(selectedParams);
            awaitingProvider = false;
            return checkedGeneration(getModelProvider(selected.providerId).protocol, result);
          });
          const failure = generationFailure(result.finishReason);
          if (!failure) history?.generated(result);
          const receipt = admission;
          admission = undefined;
          if (receipt) await recordModelAttempt({ attemptId: receipt.id, access: receipt.access, requestId: context?.requestId, mode: "chat", modelId: selected.modelId, modelProvider: selected.providerId, started, usage: result.usage, metadata: result.providerMetadata, error: failure, fallback: isFallback, rate: receipt.rate });
          if (!failure) noteAnswered(selected);
          reserveToolIds(selectedParams.prompt, usedToolIds);
          const distinguish = distinguishToolCalls(usedToolIds);
          const origin = result.response?.modelId ? originFor(selected, result.response.modelId) : undefined;
          const content = tagGeneratedReasoning(result, origin, getModelProvider(selected.providerId).protocol).filter(part =>
            part.type !== "tool-call" || part.providerExecuted || completedGeneration(result.finishReason.unified));
          return { ...result, content: content.map(part => distinguish(part.type === "tool-call" ? sanitizeTerminalToolCall(part) : part)) };
        } catch (error) {
          if (admission) await recordModelAttempt({ attemptId: admission.id, access: admission.access, requestId: context?.requestId, mode: "chat", modelId: selected.modelId, modelProvider: selected.providerId, started, error, fallback: isFallback,
            usage: awaitingProvider && error instanceof ChatResponseFailure ? error.measurement.usage : undefined });
          if (!admission && !awaitingProvider && plan.skipUndersizedFallback(error)) continue;
          if (!awaitingProvider) throw error;
          await plan.recover(error);
        }
      }
    },
    wrapStream: async function stream({ params, continuing }: { params: StreamParams; continuing?: ModelRef }): Promise<StreamResult> {
      const target = continuing ?? answeringFallback ?? modelRef;
      const libraryModel = modelForCall(await getModelPreferences(), "chat", target);
      if (!libraryModel) throw new ApiError({ code: "CONFIGURATION_ERROR", message: `${t("lib.models.modelWord")} ${target.modelId} ${t("lib.models.removedSuffix")}` });
      if (params.tools?.length && !libraryModel.supportsTools) throw new ApiError({ code: "VALIDATION_ERROR", message: `${t("lib.models.chatPrefix")} ${target.modelId} ${t("lib.models.chatNoTools")}` });
      // A continuation appends to text already delivered. Rebuilding the step
      // for a different model would discard that text and the continuation prompt.
      const candidates = continuing ? [continuing] : await candidatesFor(params);
      if (candidates.some(ref => sameRef(ref, target))) checkInput(libraryModel, params);
      // The call as sent to the model now answering; re-planned when that changes.
      let base = params;
      reserveToolIds(params.prompt, usedToolIds);
      // Each candidate is retried after a transient failure before the next is
      // tried. Only failures before any part reaches the caller get here.
      const plan = attempts(candidates, params.abortSignal);
      for (;;) {
        const selected = plan.selected, started = Date.now();
        const isFallback = !sameRef(selected, modelRef);
        let reader: ReadableStreamDefaultReader<Part> | undefined;
        let guard: ReturnType<typeof toolStreamGuard> | undefined;
        let finished: Extract<Part, { type: "finish" }> | undefined;
        let streamError: unknown;
        let providerError = false;
        let settlement: Promise<void> | undefined;
        const signal = params.abortSignal;
        let cancelled = false;
        let output: ReadableStreamDefaultController<Part> | undefined;
        let awaitingProvider = false;
        let admission: Awaited<ReturnType<typeof beginModelAttempt>> | undefined;
        let releaseLease: (() => Promise<void>) | undefined;
        const context = dataRequestContext();
        const record = async (error?: unknown) => {
          try {
            if (!admission) return;
            const receipt = awaitingProvider && !reader && error instanceof ChatResponseFailure ? error.measurement : guard?.failedResponse ?? finished;
            // A disconnect can follow a verified usage frame but precede
            // the SDK's finish. Only the guard knows which receipt matched.
            const usage = receipt?.usage ?? guard?.receivedUsage;
            await recordModelAttempt({ attemptId: admission.id, access: admission.access, requestId: context?.requestId, mode: "chat", modelId: selected.modelId, modelProvider: selected.providerId, started, usage, metadata: receipt?.providerMetadata, error, fallback: isFallback, rate: admission.rate });
          } finally { await releaseLease?.(); }
        };
        // EOF, failure and cancellation can overlap while usage is being saved.
        // The first outcome owns the reader and lease until settlement completes.
        const settle = (outcome: "ended" | "failed" | "cancelled", reason?: unknown) => {
          if (settlement) return settlement;
          // A consumer can stop reading as soon as we publish the provider's
          // error. Its cleanup cannot turn that refusal into a cancellation.
          if (streamError !== undefined) { outcome = "failed"; reason = streamError; }
          signal?.removeEventListener("abort", stop);
          // Publish the shared promise before calling a provider that may re-enter cancellation.
          return settlement = Promise.resolve().then(async () => {
            // Some providers queue a billing receipt directly behind the
            // error. Cancel before yielding so this read can only consume
            // available data. Never forward a tail event to the SDK.
            const tail = providerError && !finished && outcome !== "ended" ? guard?.readReceipt() : undefined;
            try {
              if (outcome !== "ended") await reader?.cancel(reason);
            } catch (error) {
              // Preserve an existing provider failure or stop when closing its stream.
              if (outcome === "cancelled") throw error;
              if (error !== reason) console.error("model.stream.cancel_failed");
            } finally {
              if (tail) {
                const receipt = await tail;
                if (receipt?.value?.type === "finish") finished = receipt.value;
              }
              reader?.releaseLock();
              await record(outcome === "cancelled" ? new DOMException("Cancelled", "AbortError") : reason);
            }
          });
        };
        const stop = () => {
          cancelled = true;
          void settle("failed", signal?.reason).then(
            () => output?.error(signal?.reason),
            error => { console.error("model.stream.settle_failed"); output?.error(error); },
          );
        };
        try {
          if (!continuing && !sameRef(selected, current)) {
            base = await switchTo(selected, params);
            reserveToolIds(base.prompt, usedToolIds);
          }
          const lease = await acquireModelLease("chat", selected);
          releaseLease = lease.release;
          checkInput(lease.model, base);
          const { selectedParams, history } = await prepareRequest(selected, base, true);
          admission = await admit(selected, selectedParams, isFallback, !!continuing);
          const provider = isFallback ? alternate(selected) : model;
          const adapter = getModelProvider(selected.providerId);
          const { protocol } = adapter;
          guard = toolStreamGuard(adapter, selectedParams.includeRawChunks);
          await options.beforeSubmit?.();
          await beforeLibrarySubmission(admission.access, params.abortSignal, model => checkInput(model, selectedParams));
          params.abortSignal?.throwIfAborted();
          awaitingProvider = true;
          const result = await provider.doStream({ ...selectedParams, includeRawChunks: true });
          const source = guard.transform(result.stream, selectedParams.tools, history?.raw).getReader();
          reader = source;
          const read = async (): Promise<ReadableStreamReadResult<Part>> => {
            const item = await source.read();
            if (!item.done && item.value.type === "error") providerError = true;
            return item;
          };
          const buffered: Part[] = [];
          // The SDK may stop consuming without cancelling the provider. Keep
          // the reader interruptible from the first read through transport EOF.
          signal?.throwIfAborted();
          signal?.addEventListener("abort", stop, { once: true });
          for (;;) {
            const item = await read();
            signal?.throwIfAborted();
            if (item.done) throw new Error("Provider ended without a result");
            if (item.value.type === "error") throw item.value.error;
            if (item.value.type === "finish") {
              finished = item.value;
              const failure = generationFailure(item.value.finishReason);
              // A gateway can withhold encrypted reasoning or a partial
              // action from its visible stream. Neither can be replayed.
              if (failure && !guard?.preventsRetry) throw failure;
            }
            buffered.push(item.value);
            if (!["stream-start", "response-metadata", "text-start", "reasoning-start"].includes(item.value.type) || buffered.length >= 32) break;
          }
          const responseId = randomUUID();
          // Some adapters publish the response ID and model as separate events.
          const metadataOrigin = (part: Part) => part.type === "response-metadata" && part.modelId
            ? originFor(selected, part.modelId, responseId) : undefined;
          let origin = buffered.map(metadataOrigin).find(value => value !== undefined);
          const emitReasoning = streamedReasoning(protocol);
          const distinguish = distinguishToolCalls(usedToolIds);
          let batch: LocalToolBatch = "none";
          const emit = (controller: ReadableStreamDefaultController<Part>, part: Part) => {
            history?.observe(part);
            batch = inspectToolBatch(batch, part);
            if (part.type === "finish") {
              finished = { ...part, finishReason: responseFinish(protocol, part.finishReason, batch) };
              part = finished;
              streamError ??= generationFailure(finished.finishReason);
            }
            origin ??= metadataOrigin(part);
            const distinct = distinguish(part);
            emitReasoning(controller, distinct.type === "tool-call" ? sanitizeTerminalToolCall(distinct) : distinct, origin);
          };
          const observed = new ReadableStream<Part>({
            start(controller) {
              output = controller;
              for (const part of buffered) emit(controller, part);
            },
            async pull(controller) {
              try {
                // A terminal provider failure is already visible downstream.
                // Do not wait for EOF or admit another action on that stream.
                if (streamError !== undefined) {
                  await settle("failed", streamError);
                  if (!cancelled) controller.close();
                  return;
                }
                const item = await read();
                if (cancelled) return;
                if (item.done) {
                  if (finished?.finishReason.unified === "tool-calls" && !streamError && !guard?.invalid) history?.completed();
                  await settle("ended", finished ? undefined : new Error("Incomplete model stream"));
                  if (!cancelled) controller.close();
                  return;
                }
                if (finished && item.value.type !== "raw" && item.value.type !== "response-metadata") streamError = new Error("Conflicting stream ending");
                if (item.value.type === "error") streamError = item.value.error ?? new Error("Model stream failed");
                emit(controller, item.value);
              } catch (error) {
                if (cancelled) return;
                await settle("failed", error);
                if (!cancelled) controller.error(error);
              }
            },
            cancel(reason) { cancelled = true; return settle("cancelled", reason); },
          });
          noteAnswered(selected);
          // A continuation is a call of its own through this same wrapper:
          // admitted, recorded, retried and context-checked like any other.
          return { ...result, stream: continueTruncated(observed, base, next => stream({ params: next, continuing: selected }), options.yieldTextLimit, guard) };
        } catch (error) {
          await settle("failed", error);
          if (!admission && !awaitingProvider && plan.skipUndersizedFallback(error)) continue;
          if (!awaitingProvider) throw error;
          if (guard?.preventsRetry) throw failureAfterOutput(error);
          await plan.recover(error);
        }
      }
    },
  } });
}

export function observeEmbeddingModel(model: Embed, ref: ModelRef, beforeSubmit?: () => Promise<void>) {
  const modelRef = ref;
  const credential = credentialRevision(ref.providerId);
  return wrapEmbeddingModel({ model, middleware: { specificationVersion: "v3", async wrapEmbed({ doEmbed, params }) {
   const context = dataRequestContext();
   const started = Date.now();
   let admission: Awaited<ReturnType<typeof beginModelAttempt>> | undefined;
   return withModelLease("embedding", modelRef, async () => {
     admission = await beginModelAttempt({ mode: "embedding", ref: modelRef, prompt: params.values, source: "embedding", signal: params.abortSignal, credential });
     await beforeSubmit?.();
     await beforeLibrarySubmission(admission.access, params.abortSignal);
     params.abortSignal?.throwIfAborted();
     return doEmbed();
   }).then(async result => {
     if (admission) await recordModelAttempt({ attemptId: admission.id, access: admission.access, source: "embedding", requestId: context?.requestId, mode: "embedding", modelId: modelRef.modelId, modelProvider: modelRef.providerId, started, usage: result.usage, metadata: result.providerMetadata, rate: admission!.rate });
     return result;
   }).catch(async error => {
     if (admission) await recordModelAttempt({ attemptId: admission.id, access: admission.access, source: "embedding", requestId: context?.requestId, mode: "embedding", modelId: modelRef.modelId, modelProvider: modelRef.providerId, started, error,
       rate: admission.rate, usage: error instanceof EmbeddingResponseError ? error.measurement.usage : undefined,
       metadata: error instanceof EmbeddingResponseError ? error.measurement.providerMetadata : undefined });
     throw error;
   });
  } } });
}
