import { notifyObserver } from "@/lib/observer";
import { TurnSteering } from "./steering";
import { ApiError, normalizeApiError } from "@/lib/server/api-error";
import { compactBacklog } from "@/lib/chat/stream-backlog";
import type { TurnExecution, TurnResult } from "./turn-result";
import { runInTurn, type TurnContext, type SlotNotice } from "@/lib/agent/turn-context";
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
export type TurnOutcome = TurnResult["outcome"];
export type TurnFinish = { outcome: TurnOutcome; errorCode?: string; questionId?: string; usageId?: string };
export type TurnEvent =
  | { type: "turn-started"; chatId: string; turnId: string; source: TurnSource; queued: boolean }
  | { type: "turn-queued"; chatId: string; source: TurnSource }
  | { type: "turn-running"; chatId: string; source: TurnSource }
  | ({ type: "turn-finished"; chatId: string; turnId: string; source: TurnSource } & TurnFinish);

type LiveTurn = {
  id: string;
  taskRunId?: string;
  readonly chatId: string;
  source: TurnSource;
  /** The last message of the request that started it (the user's message, or the answer an approval resumes). */
  requestMessageId: string | null;
  replaceAfter?: string;
  submissionSaved?: boolean;
  submissionReaders?: Set<() => void>;
  controller: AbortController;
  headers: Headers | null;
  /** What the answer has said so far, as sent: server-sent events, in order. */
  chunks: Uint8Array[];
  /** Whether the last chunk ended an event, so a notice can go in between without splitting one. */
  atBoundary: boolean;
  /** Notices waiting for the end of an event. */
  steering?: TurnSteering;
  pendingNotices: Uint8Array[];
  queued: boolean;
  settling?: boolean;
  done: boolean;
  finished: Set<() => void>;
  /** Readers waiting for the next chunk, or for the end. */
  waiting: Set<() => void>;
};

type Registry = {
  turns: Map<string, LiveTurn>;
  deleting?: Set<string>;
  listeners: Set<(event: TurnEvent) => void>;
  incoming?: Map<string, { count: number; readers: Set<() => void>; stoppedFor?: Set<string>; chatId?: string }>;
};
// Kept on the process, so a reloaded module in development still finds the turns already running.
const registry: Registry = ((globalThis as { __riaLiveTurns?: Registry }).__riaLiveTurns ??= { turns: new Map(), listeners: new Set() });
const encoder = new TextEncoder();
const sse = (chunk: object) => encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`);
const endsEvent = (bytes: Uint8Array) => bytes.length >= 2 && bytes[bytes.length - 1] === 10 && bytes[bytes.length - 2] === 10;

function emit(event: TurnEvent) {
  for (const listener of registry.listeners) void notifyObserver("chat.turn.listener_failed", () => listener(event));
}

/** Hears every turn start and end until the returned function is called. */
export function onTurnEvent(listener: (event: TurnEvent) => void): () => void {
  registry.listeners.add(listener);
  return () => { registry.listeners.delete(listener); };
}

function usageIdOf(turn: LiveTurn) {
  return turn.headers?.get("x-chat-usage-id") ?? turn.headers?.get("x-chat-run-id");
}

/** Includes the interval before a plain answer has acquired a model slot. */
export function liveUsageId(chatId: string) {
  const turn = registry.turns.get(chatId);
  return turn && !turn.done ? usageIdOf(turn) : null;
}

/** Whether a turn is running in this conversation now, or waiting for a place to run. */
export function isTurnLive(chatId: string): boolean {
  const turn = registry.turns.get(chatId);
  return Boolean(turn && !turn.done);
}

export function isTaskTurnSettling(taskRunId: string): boolean {
  return [...registry.turns.values()].some(turn => turn.taskRunId === taskRunId && turn.settling);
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
function trackIncoming(key: string, chatId?: string) {
  const incoming: NonNullable<Registry["incoming"]> = registry.incoming ??= new Map();
  const entry = incoming.get(key) ?? { count: 0, readers: new Set<() => void>(), chatId };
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

export function trackIncomingTurn(id: string | null, chatId?: string | null) {
  if (!id || !/^[a-f0-9-]{36}$/.test(id)) return;
  return trackIncoming(`turn/${id}`, chatId ?? undefined);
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

/** A reader of the turn from its first chunk, following it to its end. Leaving early leaves the turn running. */
function follow(turn: LiveTurn, identify = false): ReadableStream<Uint8Array> {
  let index = 0;
  let cancelled = false;
  let wake: (() => void) | null = null;
  return new ReadableStream<Uint8Array>({
    // A reader that joins late gets what was said so far in one piece, merged,
    // and then each piece as it comes.
    start(controller) {
      const joining = identify && turn.headers?.has("x-vercel-ai-ui-message-stream");
      if (joining) {
        if (turn.replaceAfter) controller.enqueue(sse({ type: "data-turn-replacement", data: turn.replaceAfter, transient: true }));
        controller.enqueue(sse({ type: "data-turn-identity", data: turn.id, transient: true }));
      }
      if (turn.chunks.length > 1 || (joining && turn.chunks.length)) {
        index = turn.chunks.length;
        const { bytes, replay } = compactBacklog(turn.chunks);
        if (joining && replay.length) controller.enqueue(sse({ type: "data-turn-replay", data: replay, transient: true }));
        controller.enqueue(bytes);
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
  if (turn.atBoundary) turn.chunks.push(...turn.pendingNotices.splice(0));
  wakeAll(turn);
}

/** A notice is transient: the page shows it while it is true, and nothing keeps it. */
const noticeChunk = (notice: SlotNotice) => sse({ type: "data-turn-status", data: notice, transient: true });

function notify(turn: LiveTurn, notice: Uint8Array) {
  if (turn.done) return;
  if (!turn.atBoundary) { turn.pendingNotices.push(notice); return; }
  turn.chunks.push(notice);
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
type StartTurn = (signal: AbortSignal) => Promise<Response | TurnExecution>;
type HoldOptions = {
  noticeReports?: readonly string[];
  allowSteering?: boolean | "after-approval";
  waitForResult?: boolean;
  source: TurnSource;
  outer?: AbortSignal;
  taskRunId?: string;
  /** Runs when the turn has ended and before anyone is told, so what they read then includes it. */
  settle?: (chatId: string, outcome: TurnOutcome) => Promise<void>;
  /** The last message of the request starting it, by which a stop can name this turn. */
  requestMessageId?: string | null;
  replaceAfter?: string;
  turnId?: string;
};

/** A stop during parsing or preflight has no published turn to follow. */
function cancelledBeforeStart(chatId: string, options: HoldOptions): Response | TurnResult {
  if (options.waitForResult) return { outcome: "stopped" };
  return createUIMessageStreamResponse({
    stream: createUIMessageStream({ execute: ({ writer }) => writer.write({ type: "abort" }) }),
    headers: { "x-chat-id": chatId, "Cache-Control": "no-store" },
  });
}

export function holdTurn(chatId: string, start: StartTurn, options: HoldOptions & { waitForResult: true }): Promise<TurnResult>;
export function holdTurn(chatId: string, start: StartTurn, options: HoldOptions & { waitForResult?: false }): Promise<Response>;
export async function holdTurn(chatId: string, start: StartTurn, options: HoldOptions): Promise<Response | TurnResult> {
  if (options.outer?.aborted || (options.turnId && registry.incoming?.get(`turn/${options.turnId}`)?.stoppedFor?.has(chatId))) {
    return cancelledBeforeStart(chatId, options);
  }
  if (registry.deleting?.has(chatId)) throw new ApiError({ code: "CONFLICT", message: t("server.conversation.changed") });
  if (isTurnLive(chatId)) throw new ApiError({ code: "CONFLICT", message: t("server.conversation.stillAnswering") });
  const controller = new AbortController();
  const turn: LiveTurn = { id: options.turnId ?? crypto.randomUUID(), chatId, source: options.source, taskRunId: options.taskRunId, requestMessageId: options.requestMessageId ?? null, replaceAfter: options.replaceAfter, controller, headers: null, chunks: [], atBoundary: true, pendingNotices: [], queued: false, done: false, waiting: new Set(), finished: new Set() };
  registry.turns.set(chatId, turn);
  const stopWithOuter = () => { if (!turn.settling) controller.abort(options.outer?.reason); };
  options.outer?.addEventListener("abort", stopWithOuter, { once: true });
  // Its calls tell it when they wait for a place, and when none waits any more.
  const context: TurnContext = { ended: false, beginSettlement: () => { turn.settling = true; }, taskRunId: options.taskRunId,
    noticeReports: options.noticeReports ? new Set(options.noticeReports) : undefined, notify: notice => {
    // A background call or review may finish under a later turn in this chat.
    if (turn.done || registry.turns.get(chatId) !== turn) return;
    // A review may end while a different call from this turn still waits.
    if (notice.state === "running" && context.waiting) return;
    // Before response validation the reservation is private. The start
    // event carries the initial queue state if the turn is accepted.
    if (notice.state === "queued" && !turn.queued) {
      turn.queued = true;
      if (turn.headers) emit({ type: "turn-queued", chatId: turn.chatId, source: options.source });
    }
    if (notice.state === "running" && turn.queued) {
      turn.queued = false;
      if (turn.headers) emit({ type: "turn-running", chatId: turn.chatId, source: options.source });
    }
    notify(turn, noticeChunk(notice));
  } };

  if (options.allowSteering && options.source === "chat" && !options.taskRunId) {
    turn.steering = context.steering = new TurnSteering(data => {
      if (turn.headers) notify(turn, sse({ type: "data-turn-steering", data, transient: true }));
    }, options.allowSteering === "after-approval");
    controller.signal.addEventListener("abort", () => turn.steering?.close(), { once: true });
  }
  let result: Promise<TurnResult> | undefined;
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
  // This is the only consumer of the wire format. It retains progress for
  // subscribers. Only the executor can say whether the answer was saved.
  const drain = async (response: Response) => {
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      reader = response.body?.getReader();
      let first = true;
      while (reader) {
        const { done, value } = await reader.read();
        if (done) break;
        append(turn, value);
        if (first && turn.steering) notify(turn, sse({ type: "data-turn-steering", data: turn.steering.snapshot(), transient: true }));
        first = false;
      }
    } catch {
      console.error("chat.turn.stream_failed");
    } finally { reader?.releaseLock(); }
  };
  const pump = async (response: Response): Promise<TurnResult> => {
    let settled: TurnResult;
    try {
      await drain(response);
      settled = result ? await result
        : controller.signal.aborted ? { outcome: "stopped" } : { outcome: "failed", errorCode: "INTERNAL_ERROR" };
      // Unread state is advisory. A failed notification cannot undo an answer.
      const { settle } = options;
      if (settle) await notifyObserver("chat.turn.settle_failed", () => settle(turn.chatId, settled.outcome));
    } finally { release(); }
    // A late reader can miss the entire stream, including the receipt. Only
    // identify a question that this turn actually saved. A partial answer
    // also has its own usage link, distinct from a later regeneration.
    const questionId = settled.outcome === "failed" && turn.submissionSaved && turn.requestMessageId;
    const usageId = questionId && usageIdOf(turn);
    emit({ type: "turn-finished", chatId: turn.chatId, turnId: turn.id, source: options.source, outcome: settled.outcome,
      ...(questionId ? { questionId } : {}), ...(usageId ? { usageId } : {}),
      ...(settled.errorCode ? { errorCode: settled.errorCode } : {}) });
    return settled;
  };

  let response: Response;
  try {
    const execution = await runInTurn(context, () => start(controller.signal));
    if ("response" in execution) {
      response = execution.response;
      // The executor may fail before the stream drains or its headers validate.
      result = execution.result.catch(error => ({
        outcome: "failed" as const, errorCode: normalizeApiError(error).code,
      }));
    } else response = execution;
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
    if (controller.signal.aborted && error === controller.signal.reason) return cancelledBeforeStart(chatId, options);
    throw error;
  }
  if (replayedSubmissions.has(response)) {
    release();
    if (options.waitForResult) return { outcome: "failed", errorCode: "CONFLICT" };
    return response;
  }
  turn.headers = new Headers(response.headers);
  emit({ type: "turn-started", chatId: turn.chatId, turnId: turn.id, source: options.source, queued: turn.queued });
  const finished = runInTurn(context, () => pump(response));
  if (options.waitForResult) return finished;
  return new Response(follow(turn), { status: response.status, headers: turn.headers });
}

export function steerTurn(chatId: string, input: Parameters<TurnSteering["submit"]>[0]) {
  const turn = registry.turns.get(chatId);
  if (!turn?.headers || turn.done || turn.settling || turn.controller.signal.aborted || !turn.steering?.submit(input)) {
    throw new ApiError({ code: "CONFLICT", message: t("chat.steer.refused") });
  }
  return turn.steering.snapshot();
}

/** Attaches to the turn running in a conversation, from its start; null when none is. */
export function attachTurn(chatId: string, seenRunId?: string | null, expectedTurnId?: string | null): Response | null {
  const turn = registry.turns.get(chatId);
  if (!turn || turn.done || !turn.headers) return null;
  if (expectedTurnId != null && turn.id !== expectedTurnId) return null;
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
  if (binding?.turnId && turn?.id !== binding.turnId) {
    const incoming = registry.incoming?.get(`turn/${binding.turnId}`);
    if (!incoming || (incoming.chatId && incoming.chatId !== chatId)) return false;
    (incoming.stoppedFor ??= new Set()).add(chatId);
    return true;
  }
  if (!turn || turn.done || turn.settling) return false;
  if (binding && !binding.turnId && (binding.runId || binding.messageId)) {
    const named = (!!binding.messageId && turn.requestMessageId === binding.messageId)
      || (!!binding.runId && turn.headers?.get("x-chat-run-id") === binding.runId);
    if (!named) return false;
  }
  turn.controller.abort(new DOMException("Stopped", "AbortError"));
  return true;
}
