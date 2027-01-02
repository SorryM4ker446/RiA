import type { LanguageModelV3CallOptions, LanguageModelV3Prompt, LanguageModelV3StreamPart, LanguageModelV3TextPart, LanguageModelV3Usage } from "@ai-sdk/provider";
import { readDisplayPhase } from "@/lib/ai/text-phase";
import { readTextPhase, textPhaseMetadata } from "./reasoning-replay";
import { completedGeneration, CONTINUE_INSTRUCTION, MAX_CONTINUATIONS } from "./response-finish";

export { CONTINUE_INSTRUCTION, MAX_CONTINUATIONS };

type Part = LanguageModelV3StreamPart;
type Continue = (params: LanguageModelV3CallOptions) => PromiseLike<{ stream: ReadableStream<Part> }>;

/** Continuations already chained in a prompt, counted from its trailing instructions. */
export function continuationDepth(prompt: LanguageModelV3Prompt) {
  return prompt.filter(message => message.role === "user" && message.content.some(part => part.type === "text" && part.text === CONTINUE_INSTRUCTION)).length;
}

function addUsage(first: LanguageModelV3Usage, next: LanguageModelV3Usage): LanguageModelV3Usage {
  const sum = (a: number | undefined, b: number | undefined) => a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
  // Input stays the first request's: it is what this step's context held, and
  // context calibration compares it with that prompt. Every attempt, the
  // continuations' re-sent input included, is recorded on its own for billing.
  return { inputTokens: first.inputTokens, outputTokens: {
    total: sum(first.outputTokens.total, next.outputTokens.total),
    text: sum(first.outputTokens.text, next.outputTokens.text),
    reasoning: sum(first.outputTokens.reasoning, next.outputTokens.reasoning),
  } };
}

/**
 * When a text answer stops at the output limit, ask the same model to continue
 * and join adjacent plain text while preserving reasoning and phase boundaries.
 * A continuation that stops without adding answer text leaves the original
 * answer incomplete. A step that started a tool call
 * is never continued: its input would be cut mid-argument and cannot be resumed,
 * so it keeps its `length` finish and is reported as incomplete.
 */
export function continueTruncated(stream: ReadableStream<Part>, params: LanguageModelV3CallOptions, next: Continue,
  yieldTextLimit?: () => boolean,
  tools?: { readonly preventsContinuation: boolean; readonly callOrder?: readonly number[]; readonly phaseAtTextEnd?: boolean }): ReadableStream<Part> {
  let reader = stream.getReader();
  let opening: AbortController | undefined;
  let cancelled = false;
  const text: LanguageModelV3TextPart[] = [];
  // Responses can open another item before the first one finishes.
  // The SDK places the parts in start order, irrespective of delta order.
  const active = tools?.phaseAtTextEnd ? new Map<string, LanguageModelV3TextPart>() : undefined;
  let currentText: LanguageModelV3TextPart | undefined;
  let heldEnd: Extract<Part, { type: "text-end" }> | null = null;
  let sawToolOrError = false, first: Extract<Part, { type: "finish" }> | null = null;
  let splicing: { open: Map<string, { visible: boolean; commentary: boolean }>; extended: boolean } | undefined;
  // Adapters can publish a syntactically complete argument before a
  // truncation, error or disconnect. Keep previews live and hold only the
  // local calls until their stream has a single, successful terminal receipt.
  const queued: Extract<Part, { type: "tool-call" }>[] = [];
  let invalid = false, ended = false;
  // The open text part the continuation's text joins; null once that part was
  // closed, when the continuation's text becomes a part of its own.
  let mergeId: string | null = null;
  const depth = continuationDepth(params.prompt);
  const suffix = `-continued-${depth + 1}`;
  const flush = (controller: ReadableStreamDefaultController<Part>) => { if (heldEnd) { controller.enqueue(heldEnd); heldEnd = null; } };
  const continuable = () => !invalid && !sawToolOrError && !tools?.preventsContinuation && text.some(part => part.text)
    && !params.abortSignal?.aborted && !yieldTextLimit?.() && depth < MAX_CONTINUATIONS;
  return new ReadableStream<Part>({
    async pull(controller) {
      for (;;) {
        let item: ReadableStreamReadResult<Part>;
        try { item = await reader.read(); }
        catch (error) { reader.releaseLock(); throw error; }
        if (cancelled) return;
        if (item.done) {
          reader.releaseLock();
          if (!splicing && first?.finishReason.unified === "length" && continuable()) {
            const prompt: LanguageModelV3Prompt = [...params.prompt,
              { role: "assistant", content: active ? text.filter(part => part.text) : text },
              { role: "user", content: [{ type: "text", text: CONTINUE_INSTRUCTION }] }];
            // Between streams there is no reader to cancel. Stop admission
            // immediately and also dispose of a late response from the provider.
            opening = new AbortController();
            const abortSignal = params.abortSignal ? AbortSignal.any([params.abortSignal, opening.signal]) : opening.signal;
            const continued = await next({ ...params, prompt, abortSignal });
            if (abortSignal.aborted) {
              await continued.stream.cancel(abortSignal.reason).catch(() => console.error("model.continuation.cancel_failed"));
              if (!cancelled) throw abortSignal.reason;
              return;
            }
            reader = continued.stream.getReader();
            opening = undefined;
            splicing = { open: new Map(), extended: false };
            continue;
          }
          flush(controller);
          if (!splicing && first) {
            if (!invalid && !params.abortSignal?.aborted && completedGeneration(first.finishReason.unified)) {
              const order = tools?.callOrder;
              if (order) for (const index of order) controller.enqueue(queued[index]);
              else for (const call of queued) controller.enqueue(call);
            }
            controller.enqueue(invalid ? { ...first, finishReason: { unified: "error", raw: "invalid-stream-trailer" } } : first);
          }
          controller.close();
          return;
        }
        const part = item.value;
        if (first && !splicing) {
          // Only transport metadata may follow a terminal receipt.
          if (part.type !== "raw" && part.type !== "response-metadata") {
            invalid = true;
            if (part.type !== "error") continue;
          }
          controller.enqueue(part);
          return;
        }
        if (splicing) {
          // The SDK places each part at its start event. Extending an earlier
          // part after reasoning would put new text ahead of that reasoning.
          if (part.type === "stream-start" || part.type === "response-metadata") continue;
          if (part.type === "raw") { controller.enqueue(part); return; }
          // A late phase can mark an entire block as commentary. Wait for
          // its end to count it, without retaining the continued text again.
          if (part.type === "text-start" || part.type === "text-delta" || part.type === "text-end") {
            const block = splicing.open.get(part.id) ?? { visible: false, commentary: false };
            if (part.providerMetadata) block.commentary = readDisplayPhase(part.providerMetadata) === "commentary";
            if (part.type === "text-delta") block.visible ||= /\S/.test(part.delta);
            if (part.type === "text-end") {
              splicing.extended ||= block.visible && !block.commentary;
              splicing.open.delete(part.id);
            } else splicing.open.set(part.id, block);
          }
          if (part.type === "text-start") {
            if (heldEnd && !part.providerMetadata) { mergeId = heldEnd.id; continue; }
            flush(controller);
            controller.enqueue({ ...part, id: part.id + suffix });
            return;
          }
          if (part.type === "text-delta") { controller.enqueue({ ...part, id: mergeId ?? part.id + suffix }); return; }
          if (part.type === "text-end") {
            // The inner stream has finished splicing its own continuations.
            // Later blocks belong after any intervening reasoning or tools.
            controller.enqueue({ ...part, id: mergeId ?? part.id + suffix });
            heldEnd = null;
            mergeId = null;
            return;
          }
          if (part.type === "reasoning-start" || part.type === "reasoning-delta" || part.type === "reasoning-end") {
            flush(controller);
            controller.enqueue({ ...part, id: part.id + suffix });
            return;
          }
          if (part.type === "finish") {
            flush(controller);
            const finishReason = part.finishReason.unified === "stop" && !splicing.extended ? first!.finishReason : part.finishReason;
            controller.enqueue({ ...part, finishReason, usage: addUsage(first!.usage, part.usage) });
            continue;
          }
        }
        if (part.type === "text-start" || part.type === "text-delta" || part.type === "text-end") {
          if (active) currentText = active.get(part.id);
          if (part.type === "text-start" || !currentText) {
            currentText = { type: "text", text: "" };
            if (active) {
              active.set(part.id, currentText);
              text.push(currentText);
            }
          }
          // Carry authenticated text phases through the normal prompt projection.
          // A truncated attempt cannot supply a complete native reasoning item.
          const phase = readTextPhase(part.providerMetadata);
          if (phase) currentText.providerOptions = textPhaseMetadata(phase);
          if (part.type === "text-delta") {
            if (!active && !currentText.text && part.delta) text.push(currentText);
            currentText.text += part.delta;
          } else flush(controller);
          if (part.type === "text-end") {
            // A continuation may first declare its phase when it closes.
            // Joining it here would relabel the previous response's text.
            const mergeable = !tools?.phaseAtTextEnd && !currentText.providerOptions && !part.providerMetadata;
            active?.delete(part.id);
            currentText = undefined;
            if (mergeable) { heldEnd = part; continue; }
          }
          controller.enqueue(part);
          return;
        }
        if (part.type === "tool-input-start" || part.type === "tool-call" || part.type === "error") sawToolOrError = true;
        // A spliced stream has already passed this check in its own wrapper.
        if (!splicing) {
          if (part.type === "error") invalid = true;
          if (part.type === "tool-call" && !part.providerExecuted) {
            if (ended) invalid = true;
            queued.push(part);
            continue;
          }
          if (part.type === "finish") {
            if (ended) invalid = true;
            ended = true;
            // Drain through usage settlement before another request can
            // compete for the same slot, including a tool's own model calls.
            if (queued.length || part.finishReason.unified === "length") {
              first = part;
              continue;
            }
          }
        }
        flush(controller); controller.enqueue(part); return;
      }
    },
    async cancel(reason) {
      cancelled = true;
      if (opening) { opening.abort(reason); return; }
      try { await reader.cancel(reason); }
      finally { reader.releaseLock(); }
    },
  });
}
