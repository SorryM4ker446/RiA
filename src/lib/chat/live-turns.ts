import { ApiError, normalizeApiError } from "@/lib/server/api-error";
import { compactBacklog } from "@/lib/chat/stream-backlog";
import { completedChatFinish } from "@/lib/chat/finish-reason";
import { runInTurn, type TurnContext, type SlotNotice } from "@/lib/models/call-slots";
import { createUIMessageStream, createUIMessageStreamResponse } from "ai";

import { t } from "@/lib/locale";
/*
 * Turns the service holds while they run.
 *
 * A turn is no longer tied to the request that started it. The service reads
 * the answer's stream itself and keeps what it has said so far, so whoever
 * started the turn can leave, and anyone can attach to it again, from the
 * start, until it ends: the page that sent the message, the same conversation
 * opened later or in another window, a task reading its run to the end. Only
 * stopping it, or the request it was started for ending on its own terms
 * (`outer`), ends it early.
 *
 * A turn starts at once and holds no place of its own: each model call it makes
 * takes one of the service's places while it is in flight (see call-slots).
 * With all of them taken the call waits, and the turn says so on its stream
 * ("queued, n ahead"), instead of being refused. A call for a turn the user
 * asked for goes before a task's.
 *
 * Whoever listens is told when a turn starts, when it leaves the queue, and
 * when it ends, which is how the sidebar and the desktop's notifications learn
 * of answers they did not ask for.
 *
 * The registry lives as long as the service process. A turn running when the
 * service stops is lost with it, as before; its run record says so on restart.
 */

export type TurnSource = "chat" | "task";
export type TurnOutcome = "succeeded" | "failed" | "waiting_approval" | "stopped";
export type TurnEvent =
  | { type: "turn-started"; chatId: string; source: TurnSource; queued: boolean }
  | { type: "turn-queued"; chatId: string; source: TurnSource }
  | { type: "turn-running"; chatId: string; source: TurnSource }
  | { type: "turn-finished"; chatId: string; source: TurnSource; outcome: TurnOutcome; errorCode?: string };

type LiveTurn = {
  id: string;
  readonly chatId: string;
  source: TurnSource;
  /** The last message of the request that started it (the user's message, or the answer an approval resumes). */
  requestMessageId: string | null;
  submissionSaved?: boolean;
  submissionReaders?: Set<() => void>;
  controller: AbortController;
  headers: Headers | null;
  /** What the answer has said so far, as sent: server-sent events, in order. */
  chunks: Uint8Array[];
  /** Whether the last chunk ended an event, so a notice can go in between without splitting one. */
  atBoundary: boolean;
  /** Notices waiting for the end of an event. */
  pendingNotices: SlotNotice[];
  queued: boolean;
  done: boolean;
  finished: Set<() => void>;
  /** Readers waiting for the next chunk, or for the end. */
  waiting: Set<() => void>;
};

type Registry = {
  turns: Map<string, LiveTurn>;
  deleting?: Set<string>;
  listeners: Set<(event: TurnEvent) => void>;
  stopListeners?: Set<(chatId: string) => void>;
  incoming?: Map<string, { count: number; readers: Set<() => void> }>;
};
// Kept on the process, so a reloaded module in development still finds the turns already running.
const registry: Registry = ((globalThis as { __riaLiveTurns?: Registry }).__riaLiveTurns ??= { turns: new Map(), listeners: new Set() });
const encoder = new TextEncoder();
const sse = (chunk: object) => encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`);
const endsEvent = (bytes: Uint8Array) => bytes.length >= 2 && bytes[bytes.length - 1] === 10 && bytes[bytes.length - 2] === 10;

function emit(event: TurnEvent) {
  for (const listener of registry.listeners) {
    try { listener(event); } catch { /* One listener failing does not keep the others from hearing it. */ }
  }
}

/** Hears every turn start and end until the returned function is called. */
export function onTurnEvent(listener: (event: TurnEvent) => void): () => void {
  registry.listeners.add(listener);
  return () => { registry.listeners.delete(listener); };
}

/**
 * Hears each stop the user asks for, as it is asked: before the turn ends, and
 * also for one stopped while it is still starting, which never reports an end.
 * Work the turn started outside itself (background sub-agents) stops with it.
 */
export function onTurnStopRequested(listener: (chatId: string) => void): () => void {
  const listeners = registry.stopListeners ??= new Set();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Includes the interval before a plain answer has acquired a model slot. */
export function liveUsageId(chatId: string) {
  const turn = registry.turns.get(chatId);
  return turn && !turn.done ? turn.headers?.get("x-chat-usage-id") ?? turn.headers?.get("x-chat-run-id") : null;
}

/** Whether a turn is running in this conversation now, or waiting for a place to run. */
export function isTurnLive(chatId: string): boolean {
  const turn = registry.turns.get(chatId);
  return Boolean(turn && !turn.done);
}

/** Reserve every target together before the first database await. A turn
 * either already owns one of the targets or cannot start until deletion
 * has committed or rolled back. Unrelated conversations stay independent. */
export async function withConversationDeletion<T>(ids: string[], remove: () => Promise<T>): Promise<T> {
  const deleting = registry.deleting ??= new Set<string>();
  if (ids.some(id => deleting.has(id))) {
    throw new ApiError({ code: "CONFLICT", message: t("server.conversation.changed") });
  }
  if (ids.some(isTurnLive)) {
    throw new ApiError({ code: "CONFLICT", message: t("server.conversation.stillAnswering") });
  }
  for (const id of ids) deleting.add(id);
  try {
    return await remove();
  } finally {
    for (const id of ids) deleting.delete(id);
  }
}

/** Whether one of this conversation's model calls is waiting for a place now. */
export function isTurnQueued(chatId: string): boolean {
  const turn = registry.turns.get(chatId);
  return Boolean(turn && !turn.done && turn.queued);
}

/** The conversations answering now, queued ones included. */
export function liveTurnIds(): string[] {
  return [...registry.turns.values()].filter(turn => !turn.done).map(turn => turn.chatId);
}

/** Resolves once no turn is running in this conversation. */
export function waitForTurnEnd(chatId: string, signal?: AbortSignal): Promise<void> {
  const turn = registry.turns.get(chatId);
  if (!turn || turn.done) return Promise.resolve();
  return waitForSignal(turn.finished, signal);
}

/** A reserved turn can release without publishing a turn-finished event. */
export function waitForUnstartedTurnRelease(chatId: string, signal?: AbortSignal): Promise<boolean> | undefined {
  const turn = registry.turns.get(chatId);
  if (!turn || turn.done || turn.headers) return;
  return waitForSignal(turn.finished, signal).then(() => turn.headers === null);
}

/** Cover parsing before holdTurn registers the request. The header is a
 * rendezvous hint only. The validated body still determines the write. */
function trackIncoming(key: string) {
  const incoming: NonNullable<Registry["incoming"]> = registry.incoming ??= new Map();
  const entry = incoming.get(key) ?? { count: 0, readers: new Set<() => void>() };
  entry.count++;
  incoming.set(key, entry);
  return () => {
    if (--entry.count) return;
    incoming.delete(key);
    entry.readers.forEach(end => end());
  };
}

export function trackIncomingSubmission(key: string | null) {
  if (!key || !/^[\w-]{1,200}\.[\w-]{1,200}$/.test(key)) return;
  return trackIncoming(key);
}

export function trackIncomingTurn(id: string | null) {
  if (!id || !/^[a-f0-9-]{36}$/.test(id)) return;
  return trackIncoming(`turn/${id}`);
}

/** The reader may disconnect before history replacement commits. Wait only
 * for the request it read, including the interval before turn reservation. */
export async function waitForTurnSettlement(chatId: string, turnId: string, signal: AbortSignal) {
  const incoming = registry.incoming?.get(`turn/${turnId}`);
  if (incoming) await waitForSignal(incoming.readers, signal);
  const turn = registry.turns.get(chatId);
  if (turn?.id === turnId && !turn.done) await waitForSignal(turn.finished, signal);
}

/** A lookup racing preflight must not report a missing user row before the
 * matching submission has either committed or left the service. */
export async function waitForSubmission(chatId: string, messageId: string, signal: AbortSignal) {
  const incoming = registry.incoming?.get(`${chatId}.${messageId}`);
  if (incoming) await waitForSignal(incoming.readers, signal);
  const turn = registry.turns.get(chatId);
  if (!turn || turn.requestMessageId !== messageId || turn.submissionSaved) return;
  return waitForSignal(turn.submissionReaders ??= new Set(), signal);
}

export function markSubmissionSaved(chatId: string, messageId: string) {
  const turn = registry.turns.get(chatId);
  if (!turn || turn.requestMessageId !== messageId) return;
  turn.submissionSaved = true;
  turn.submissionReaders?.forEach(end => end());
}

const replayedSubmissions = new WeakSet<Response>();

/** Return the original write receipt without starting another visible turn. */
export function replaySubmissionReceipt(chatId: string, messageId: string, modelId?: string) {
  const response = createUIMessageStreamResponse({
    stream: createUIMessageStream({
      execute: ({ writer }) => writer.write({ type: "data-submission-saved", data: messageId, transient: true }),
    }),
    headers: { "x-chat-id": chatId, ...(modelId ? { "x-model-id": modelId } : {}), "Cache-Control": "no-store" },
  });
  replayedSubmissions.add(response);
  return response;
}

function waitForSignal(listeners: Set<() => void>, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const end = () => { listeners.delete(end); signal?.removeEventListener("abort", abort); resolve(); };
    const abort = () => { listeners.delete(end); reject(signal!.reason); };
    listeners.add(end);
    if (signal?.aborted) abort(); else signal?.addEventListener("abort", abort, { once: true });
  });
}

/** Reads what a turn's stream says about how it went, one server-sent event at a time. */
export function createTurnOutcomeReader() {
  const decoder = new TextDecoder();
  let pending = "", errorCode: string | null = null, finishReason: unknown, asked = false, aborted = false;
  const read = (event: string) => {
    for (const line of event.split("\n")) {
      if (!line.startsWith("data:")) continue;
      let chunk: { type?: unknown; errorText?: unknown; finishReason?: unknown };
      try { chunk = JSON.parse(line.slice(5)); } catch { continue; }
      if (chunk.type === "error") errorCode ??= errorCodeOf(chunk.errorText);
      else if (chunk.type === "tool-approval-request") asked = true;
      else if (chunk.type === "abort") aborted = true;
      else if (chunk.type === "finish") finishReason = chunk.finishReason;
    }
  };
  return {
    push(bytes: Uint8Array) {
      pending += decoder.decode(bytes, { stream: true });
      const events = pending.split("\n\n");
      pending = events.pop() ?? "";
      events.forEach(read);
    },
    finish(stopped: boolean): { outcome: TurnOutcome; errorCode?: string } {
      read(pending + decoder.decode());
      pending = "";
      if (aborted || stopped) return { outcome: "stopped" };
      if (errorCode) return { outcome: "failed", errorCode };
      // A tool can request approval before a provider runs out of output.
      if (asked) return { outcome: "waiting_approval" };
      if (!completedChatFinish(finishReason)) return { outcome: "failed", errorCode: "UPSTREAM_FAILED" };
      return { outcome: "succeeded" };
    },
  };
}

function errorCodeOf(errorText: unknown): string {
  try {
    const code = (JSON.parse(String(errorText)) as { error?: { code?: unknown } }).error?.code;
    return typeof code === "string" ? code : "INTERNAL_ERROR";
  } catch { return "INTERNAL_ERROR"; }
}

/** A reader of the turn from its first chunk, following it to its end. Leaving early leaves the turn running. */
function follow(turn: LiveTurn, identify = false): ReadableStream<Uint8Array> {
  let index = 0;
  let cancelled = false;
  let wake: (() => void) | null = null;
  return new ReadableStream<Uint8Array>({
    // A reader that joins late gets what was said so far in one piece, merged,
    // and then each piece as it comes.
    start(controller) {
      if (identify && turn.headers?.has("x-vercel-ai-ui-message-stream")) {
        controller.enqueue(sse({ type: "data-turn-identity", data: turn.id, transient: true }));
      }
      if (turn.chunks.length > 1) {
        index = turn.chunks.length;
        controller.enqueue(compactBacklog(turn.chunks.slice(0, index)));
      }
    },
    async pull(controller) {
      while (index >= turn.chunks.length && !turn.done && !cancelled) {
        await new Promise<void>(resolve => { wake = resolve; turn.waiting.add(resolve); });
        if (wake) turn.waiting.delete(wake);
        wake = null;
      }
      if (cancelled) return;
      if (index < turn.chunks.length) controller.enqueue(turn.chunks[index++]);
      else controller.close();
    },
    cancel() {
      cancelled = true;
      if (wake) { turn.waiting.delete(wake); wake(); }
    },
  });
}

function wakeAll(turn: LiveTurn) {
  const waiting = [...turn.waiting];
  turn.waiting.clear();
  for (const resume of waiting) resume();
}

/** Adds what the answer said, then any notice that was waiting for the end of an event. */
function append(turn: LiveTurn, bytes: Uint8Array) {
  turn.chunks.push(bytes);
  turn.atBoundary = endsEvent(bytes);
  if (turn.atBoundary) for (const notice of turn.pendingNotices.splice(0)) turn.chunks.push(noticeChunk(notice));
  wakeAll(turn);
}

/** A notice is transient: the page shows it while it is true, and nothing keeps it. */
const noticeChunk = (notice: SlotNotice) => sse({ type: "data-turn-status", data: notice, transient: true });

function notify(turn: LiveTurn, notice: SlotNotice) {
  if (turn.done) return;
  if (!turn.atBoundary) { turn.pendingNotices.push(notice); return; }
  turn.chunks.push(noticeChunk(notice));
  wakeAll(turn);
}

/**
 * Starts a turn the service holds. `start` begins the answer with the signal
 * that stops it and returns its streaming response; the response given back
 * reads the same stream from the service's copy, so the caller may stop reading
 * without stopping the turn. A conversation answers one turn at a time: asking
 * for a second while one runs is refused before anything is saved.
 *
 * The turn starts at once. Its model calls each take a place when they are
 * made (see call-slots); while one waits, the turn's stream says it is queued
 * and the conversation reads as queued, and the answer goes on once it runs.
 */
export async function holdTurn(chatId: string, start: (signal: AbortSignal) => Promise<Response>, options: {
  source: TurnSource;
  outer?: AbortSignal;
  /** Runs when the turn has ended and before anyone is told, so what they read then includes it. */
  settle?: (chatId: string, outcome: TurnOutcome) => Promise<void>;
  /** The last message of the request starting it, by which a stop can name this turn. */
  requestMessageId?: string | null;
  turnId?: string;
}): Promise<Response> {
  if (registry.deleting?.has(chatId)) throw new ApiError({ code: "CONFLICT", message: t("server.conversation.changed") });
  if (isTurnLive(chatId)) throw new ApiError({ code: "CONFLICT", message: t("server.conversation.stillAnswering") });
  const controller = new AbortController();
  const turn: LiveTurn = { id: options.turnId ?? crypto.randomUUID(), chatId, source: options.source, requestMessageId: options.requestMessageId ?? null, controller, headers: null, chunks: [], atBoundary: true, pendingNotices: [], queued: false, done: false, waiting: new Set(), finished: new Set() };
  registry.turns.set(chatId, turn);
  const stopWithOuter = () => controller.abort(options.outer?.reason);
  if (options.outer?.aborted) stopWithOuter();
  options.outer?.addEventListener("abort", stopWithOuter, { once: true });
  // Its calls tell it when they wait for a place, and when none waits any more.
  const context: TurnContext = { ended: false, notify: notice => {
    if (notice.state === "queued" && !turn.queued) { turn.queued = true; emit({ type: "turn-queued", chatId: turn.chatId, source: options.source }); }
    if (notice.state === "running" && turn.queued) { turn.queued = false; emit({ type: "turn-running", chatId: turn.chatId, source: options.source }); }
    notify(turn, notice);
  } };

  const outcome = createTurnOutcomeReader();
  const release = () => {
    options.outer?.removeEventListener("abort", stopWithOuter);
    context.ended = true;
    turn.done = true;
    turn.queued = false;
    wakeAll(turn);
    if (registry.turns.get(turn.chatId) === turn) registry.turns.delete(turn.chatId);
    turn.submissionReaders?.forEach(end => end());
    for (const end of turn.finished) end();
  };
  /** Ends the turn: records how it went and tells everyone. */
  const finish = async (result: { outcome: TurnOutcome; errorCode?: string }) => {
    release();
    await options.settle?.(turn.chatId, result.outcome).catch(() => console.error("chat.turn.settle_failed"));
    emit({ type: "turn-finished", chatId: turn.chatId, source: options.source, ...result });
  };
  /** Reads the answer's response to its end, keeping all it says. */
  const pump = async (response: Response) => {
    const body = response.body;
    try {
      if (!body) return;
      const reader = body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          append(turn, value);
          outcome.push(value);
        }
      } finally { reader.releaseLock(); }
    } catch {
      // The stream ended badly; what it said up to here is all there is. Its own
      // error handling has already recorded the turn's failure.
    } finally {
      await finish(body ? outcome.finish(controller.signal.aborted) : { outcome: "failed", errorCode: "INTERNAL_ERROR" });
    }
  };

  let response: Response;
  try {
    response = await runInTurn(context, () => start(controller.signal));
    // The reservation is authoritative, including on a first send. A late
    // header must never replace another turn or bypass a pending deletion.
    const responseId = response.headers.get("x-chat-id");
    if (responseId !== null && responseId !== chatId) {
      controller.abort();
      void response.body?.cancel().catch(() => console.warn("chat.turn.cancel_failed"));
      throw new ApiError({ code: "CONFLICT", message: t("server.conversation.changed") });
    }
  } catch (error) {
    // It could not start: it leaves without a trace, and the caller hears why.
    release();
    throw error;
  }
  if (replayedSubmissions.has(response)) {
    release();
    return response;
  }
  turn.headers = new Headers(response.headers);
  emit({ type: "turn-started", chatId: turn.chatId, source: options.source, queued: turn.queued });
  runInTurn(context, () => { void pump(response); });
  return new Response(follow(turn), { status: response.status, headers: turn.headers });
}

/** Attaches to the turn running in a conversation, from its start; null when none is. */
export function attachTurn(chatId: string, seenRunId?: string | null): Response | null {
  const turn = registry.turns.get(chatId);
  if (!turn || turn.done || !turn.headers) return null;
  if (seenRunId && turn.headers.get("x-chat-run-id") === seenRunId) return null;
  return new Response(follow(turn, true), { status: 200, headers: turn.headers });
}

/** Which turn a stop is meant for: the run it reads, or the last message of the request that started it. */
export type TurnBinding = { turnId?: string | null; runId?: string | null; messageId?: string | null };

/**
 * Stops the turn running in a conversation, or takes it out of the queue.
 * Whether one was there. With a binding only the turn it names is stopped: a
 * stop that arrives after that turn ended leaves the next one alone.
 */
export function stopTurn(chatId: string, binding?: TurnBinding): boolean {
  const turn = registry.turns.get(chatId);
  if (!turn || turn.done) return false;
  if (binding?.turnId && turn.id !== binding.turnId) return false;
  if (binding && !binding.turnId && (binding.runId || binding.messageId)) {
    const named = (!!binding.messageId && turn.requestMessageId === binding.messageId)
      || (!!binding.runId && turn.headers?.get("x-chat-run-id") === binding.runId);
    if (!named) return false;
  }
  turn.controller.abort(new DOMException("Stopped", "AbortError"));
  for (const listener of registry.stopListeners ?? []) {
    try { listener(chatId); } catch { /* One listener failing does not keep the others from hearing it. */ }
  }
  return true;
}
