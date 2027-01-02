import type { ChatTransport, UIMessage, UIMessageChunk } from "ai";
import { burstWriter, cursorSize } from "@/lib/chat/stream-deltas";

export type ReadConnection = "reconnecting" | "disconnected";
export type TurnTransport = ChatTransport<UIMessage> & {
  resumeTurn?: (chatId: string, turnId: string | null, signal: AbortSignal, headers?: HeadersInit) => Promise<ReadableStream<UIMessageChunk> | null>;
};

/** Keep the SDK's original message, tools and decisions intact. Only the
 * read subscription changes. No prompt or approval is submitted here. */
export function readTurn(stream: ReadableStream<UIMessageChunk>, initialId: string | null,
  resume: (turnId: string, signal: AbortSignal) => Promise<ReadableStream<UIMessageChunk> | null>,
  changed: (state?: ReadConnection, retry?: () => void) => void, lifetime: AbortSignal) {
  let reader: ReadableStreamDefaultReader<UIMessageChunk> | undefined = stream.getReader();
  let id = initialId, offset = 0, skip = 0;
  let ended = false, awaitingIdentity = false, lastAttempt = -1;
  const controller = new AbortController();
  const { signal } = controller;
  let wake: (() => void) | undefined;
  let output: ReadableStreamDefaultController<UIMessageChunk>;
  let burst: ReturnType<typeof burstWriter<UIMessageChunk>>;
  let replayThrough = 0;
  const progress = new Map<string, UIMessageChunk>();

  function cleanup() {
    if (signal.aborted) return;
    lifetime.removeEventListener("abort", finish);
    burst.reset();
    progress.clear();
    controller.abort();
    wake?.();
    if (reader) {
      void reader.cancel().catch(() => { /* Already disconnected. */ });
      reader.releaseLock();
      reader = undefined;
    }
    changed();
  }
  function finish() {
    if (signal.aborted) return;
    cleanup();
    output.close();
  }

  async function reconnect(turnId: string) {
    // Clean EOF without a finish is also ambiguous. Only the service knows
    // if this turn still exists. Never poll a broken link without progress.
    while (!signal.aborted) {
      if (lastAttempt === offset) {
        await new Promise<void>(resolve => { wake = resolve; changed("disconnected", resolve); });
        wake = undefined;
        if (signal.aborted) return;
      }
      lastAttempt = offset;
      changed("reconnecting");
      if (signal.aborted) return;
      let replay: ReadableStream<UIMessageChunk> | null;
      try { replay = await resume(turnId, signal); }
      catch { continue; }
      if (!replay) { finish(); return; }
      if (signal.aborted) { await replay.cancel(); return; }
      reader = replay.getReader();
      awaitingIdentity = true;
      skip = offset;
      return;
    }
  }

  return new ReadableStream<UIMessageChunk>({
    start(target) {
      output = target;
      burst = burstWriter<UIMessageChunk>(part => target.enqueue(part));
      if (lifetime.aborted) finish();
      else lifetime.addEventListener("abort", finish, { once: true });
    },
    async pull() {
      while (reader && !signal.aborted) {
        let part: UIMessageChunk | undefined;
        try { part = (await reader.read()).value; }
        catch (error) {
          if (signal.aborted) return;
          if (!id && !ended) { cleanup(); throw error; }
        }
        if (signal.aborted) return;
        if (!part) {
          reader.releaseLock();
          reader = undefined;
          burst.flush();
          if (ended) { finish(); return; }
          if (!id) { cleanup(); throw new Error("Missing turn identity"); }
          await reconnect(id);
          continue;
        }
        // Replacement and identity belong to the GET preamble, never to the
        // replay cursor. A late reader cannot adopt another turn's identity.
        if (awaitingIdentity) {
          if (part.type === "data-turn-replacement") continue;
          if (part.type !== "data-turn-identity" || part.data !== id) { finish(); return; }
          awaitingIdentity = false;
          if (!skip) changed();
          continue;
        }
        if (part.type === "data-turn-replay") {
          const length = (part.data as { length?: number } | undefined)?.length;
          if (length !== undefined && Number.isSafeInteger(length) && length >= offset) replayThrough = length;
        } else if (part.type === "data-turn-identity" && typeof part.data === "string") id = part.data;
        else if (part.type !== "data-turn-replacement") {
          const count = cursorSize(part);
          if (skip && skip >= count) {
            skip -= count;
            if (!skip) changed();
            continue;
          }
          if (skip && (part.type === "text-delta" || part.type === "reasoning-delta")) {
            part = { ...part, delta: part.delta.slice(skip) };
            skip = 0;
            changed();
          }
          offset += cursorSize(part);
        }
        ended ||= part.type === "finish" || part.type === "abort" || part.type === "error";
        // A saved queue position or context-folding notice can already be
        // obsolete. Deliver only the latest of each at the replay boundary.
        // Receipts and tool state still reach the consumer in original order.
        if (replayThrough && (part.type === "data-turn-status" || part.type === "data-context-status") && part.transient) {
          burst.flush();
          progress.set(part.type, part);
        } else burst.write(part);
        if (replayThrough && (offset >= replayThrough || ended)) {
          burst.flush();
          if (!ended) for (const notice of progress.values()) output.enqueue(notice);
          progress.clear();
          replayThrough = 0;
        }
        if ((output.desiredSize ?? 0) <= 0) return;
      }
    },
    cancel: cleanup,
  });
}
