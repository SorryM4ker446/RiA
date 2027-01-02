import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import type { UIMessageChunk } from "ai";

/** GET preambles belong to the connection. Only the original turn's events
 * advance the cursor. Adjacent text and reasoning can be joined on replay. */
export function cursorSize(part: { type: string; delta?: unknown }): number {
  switch (part.type) {
    case "data-turn-replacement":
    case "data-turn-identity":
    case "data-turn-replay":
      return 0;
    case "text-delta":
    case "reasoning-delta":
      // An empty delta may carry metadata. It needs its own replay position.
      return typeof part.delta === "string" && part.delta.length ? part.delta.length : 1;
    default:
      return 1;
  }
}

type Part = UIMessageChunk | LanguageModelV3StreamPart;
type Delta = Extract<Part, { type: "text-delta" | "reasoning-delta" | "tool-input-delta" }>;

// The SDK reparses tool input and snapshots each update. Bound plain
// bursts before SDK processing and after deduplication on the reader.
// The cursor always counts the events that actually went on the wire.
const maxUnits = 4096; // At most 12 KiB of UTF-8, even with unpaired surrogates.
const maxBurstMs = 8;
const deltaText = (part: Delta) => "inputTextDelta" in part ? part.inputTextDelta : part.delta;
const deltaId = (part: Delta) => "toolCallId" in part ? part.toolCallId : part.id;
function isPlainDelta(part: Part): part is Delta {
  if (!part || (part.type !== "text-delta" && part.type !== "reasoning-delta" && part.type !== "tool-input-delta")) return false;
  // The SDK may explicitly set undefined on the server. JSON drops it.
  const text = deltaText(part);
  if (typeof text !== "string" || !text.length || typeof deltaId(part) !== "string") return false;
  const keys = Object.keys(part).length;
  return keys === 3 || (keys === 4 && "providerMetadata" in part && part.providerMetadata === undefined);
}

export function burstWriter<T extends Part>(emit: (part: T) => void) {
  let type: Delta["type"] | undefined, id: string, until = 0;
  let pending: T & Delta | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function reset() {
    clearTimeout(timer);
    type = undefined;
    pending = undefined;
    timer = undefined;
  }
  function flush() {
    if (pending) emit(pending);
    reset();
  }
  function write(part: T) {
    if (!isPlainDelta(part)) {
      flush();
      emit(part);
      return;
    }
    const now = performance.now();
    const text = deltaText(part);
    if (type !== part.type || id !== deltaId(part) || now >= until || text.length + (pending ? deltaText(pending).length : 0) > maxUnits) {
      flush();
      type = part.type;
      id = deltaId(part);
      until = now + maxBurstMs;
      emit(part);
    } else if (!pending) {
      pending = { ...part };
      // Let already readable chunks drain in this task. The deadline above
      // also bounds a long run of microtasks that keeps a timer from firing.
      timer = setTimeout(flush, 0);
    } else if ("inputTextDelta" in pending) pending.inputTextDelta += text;
    else pending.delta += text;
  }
  return { write, flush, reset };
}

/** Group only after the adapter has validated the provider stream and
 * decided continuations. The SDK still receives every boundary and complete
 * tool call. Backpressure stops the reader after the first output. */
export function coalesceModelDeltas(source: ReadableStream<LanguageModelV3StreamPart>) {
  const reader = source.getReader();
  let output: ReadableStreamDefaultController<LanguageModelV3StreamPart>;
  let sent = false, released = false;
  const burst = burstWriter<LanguageModelV3StreamPart>(part => {
    sent = true;
    output.enqueue(part);
  });
  function release() {
    released = true;
    burst.reset();
    reader.releaseLock();
  }
  return new ReadableStream<LanguageModelV3StreamPart>({
    start(controller) { output = controller; },
    async pull(controller) {
      sent = false;
      while (!sent) {
        let item: ReadableStreamReadResult<LanguageModelV3StreamPart>;
        try { item = await reader.read(); }
        catch (error) {
          if (released) return;
          // With no read-ahead the waiting consumer receives the last
          // partial text before its next read observes the stream error.
          burst.flush();
          release();
          throw error;
        }
        if (released) return;
        if (item.done) {
          burst.flush();
          release();
          controller.close();
          return;
        }
        burst.write(item.value);
      }
    },
    cancel(reason) {
      const cancelled = reader.cancel(reason);
      release();
      return cancelled;
    },
  }, { highWaterMark: 0 });
}
