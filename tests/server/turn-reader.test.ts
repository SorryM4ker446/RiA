import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import type { UIMessageChunk } from "ai";
import { createChatTransport } from "@/features/chat/api-client";
import { ConversationSession, forgetSession, isAnswering, keptSessions, openSession, sessionFor } from "@/features/chat/conversation-session";
import { readTurn } from "@/features/chat/turn-reader";
import { attachTurn, holdTurn, isTurnLive, markSubmissionSaved, onTurnEvent, stopTurn, waitForTurnEnd } from "@/lib/chat/live-turns";
import { modelCallObserver } from "@/lib/models/call-context";
import { readText, streamTextLength } from "@/features/chat/page-utils";
import { replayedInTail } from "@/features/chat/reply-presentation";
import { encodePersistedAssistantToolMessage } from "@/lib/ai/ui-message";

const encoder = new TextEncoder();
const question = { id: "question", role: "user", content: "Find it", status: "success" };
const headers = { "content-type": "text/event-stream", "x-vercel-ai-ui-message-stream": "v1" };

for (const attached of [false, true]) test(`an ${attached ? "attached" : "original"} reader can lose two connections without losing the reply or control`, async t => {
  const id = crypto.randomUUID();
  const history = [question];
  let posts = 0, reads = 0, stops = 0;
  let push!: (chunk: object) => void;
  let cut!: (clean: boolean) => void;
  let end!: () => void;
  let turnId: string;
  const start = (key: string) => holdTurn(id, async signal => {
    turnId = key;
    const body = new ReadableStream<Uint8Array>({ start(controller) {
      push = chunk => controller.enqueue(encoder.encode("data: " + JSON.stringify(chunk) + "\n\n"));
      end = () => {
        history.push({ id: "reply", role: "assistant", content: signal.aborted ? "One two" : "One two three", status: signal.aborted ? "error" : "success" });
        push(signal.aborted ? { type: "abort" } : { type: "finish", finishReason: "stop" });
        controller.close();
      };
      signal.addEventListener("abort", end, { once: true });
    } });
    return new Response(body, { headers });
  }, { source: "chat", turnId: key });
  let resume!: () => void;
  const reconnect = new Promise<void>(resolve => { resume = resolve; });
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const sent = new Headers(init.headers);
    let response: Response | null;
    if (init.method === "POST") {
      posts++;
      response = await start(sent.get("x-ria-turn-id")!);
    } else if (init.method === "DELETE") {
      stops++;
      const target = new URL(url, "http://localhost").searchParams.get("turnId");
      assert.equal(target, turnId);
      return Response.json({ data: { stopped: stopTurn(id, { turnId: target }) } });
    } else {
      reads++;
      if (reads === Number(attached) + 1) {
        await reconnect;
      }
      response = attachTurn(id, undefined, sent.get("x-ria-resume-turn-id"));
    }
    if (!response) return new Response(null, { status: 204 });
    const reader = response.body!.getReader();
    let broken = false;
    return new Response(new ReadableStream({
      start(controller) {
        cut = clean => {
          broken = true;
          if (clean) controller.close(); else controller.error(new TypeError("Failed to fetch"));
          void reader.cancel();
        };
      },
      async pull(controller) {
        const part = await reader.read();
        if (broken) return;
        if (part.done) controller.close(); else controller.enqueue(part.value);
      },
      cancel() { return reader.cancel(); },
    }), { headers: response.headers });
  });
  const session = new ConversationSession(id, createChatTransport(id), {
    history: "ready", readHistory: async () => ({ data: [...history] }),
  });
  t.after(async () => {
    resume();
    session.dispose();
    if (isTurnLive(id)) stopTurn(id);
    await waitForTurnEnd(id);
  });
  if (attached) {
    await (await start(crypto.randomUUID())).body!.cancel();
    session.follow(true);
  } else void session.chat.sendMessage({ id: question.id, parts: [{ type: "text", text: question.content }] });
  await flush();
  push({ type: "data-submission-saved", data: question.id, transient: true });
  push({ type: "start", messageId: "reply" });
  push({ type: "start-step" });
  push({ type: "tool-input-available", toolName: "runTerminalCommand", toolCallId: "first", input: { command: "exit 7" } });
  push({ type: "tool-output-available", toolCallId: "first", output: { id: "one", exitCode: 7 } });
  push({ type: "text-start", id: "t" });
  push({ type: "text-delta", id: "t", delta: "One" });
  await flush();
  assert.equal(readText(session.chat.lastMessage!), "One");
  const binding = session.turnBinding();
  cut(false);
  await flush();
  assert.ok(isAnswering(session.chat), "the service still holds this turn");
  assert.equal(reads, Number(attached) + 1);
  await session.addNewTurns();
  session.follow(true);
  session.follow(true);
  assert.equal(readText(session.chat.lastMessage!), "One");
  assert.deepEqual(session.turnBinding(), binding);
  assert.equal(session.getSnapshot().connection, "reconnecting");
  // The next reader receives these deltas merged with the one it already saw.
  push({ type: "text-delta", id: "t", delta: " t" });
  push({ type: "text-delta", id: "t", delta: "wo" });
  await flush();
  resume();
  await flush();
  assert.equal(readText(session.chat.lastMessage!), "One two");
  assert.equal(session.getSnapshot().replayedTextLength, "One two".length);
  assert.equal(session.chat.lastMessage!.parts.filter(part => part.type === "tool-runTerminalCommand").length, 1);
  assert.equal(session.getSnapshot().connection, undefined);
  cut(true);
  await flush();
  assert.equal(reads, Number(attached) + 2);
  assert.ok(isAnswering(session.chat));
  if (attached) assert.equal(await session.requestStop(binding), true);
  else {
    push({ type: "text-delta", id: "t", delta: " three" });
    push({ type: "text-end", id: "t" });
    end();
  }
  await waitForTurnEnd(id);
  await flush();
  assert.equal(session.chat.error, undefined);
  assert.equal(session.chat.status, "ready");
  assert.equal(session.getSnapshot().replayedTextLength, undefined);
  assert.equal(readText(session.chat.lastMessage!), history.at(-1)!.content);
  assert.equal(stops, Number(attached));
  assert.equal(posts, Number(!attached));
});

const event = (part: object) => encoder.encode("data: " + JSON.stringify(part) + "\n\n");

for (const phase of ["headers", "progress"]) test(`background reader budget includes the first GET during ${phase}`, async t => {
  const host = globalThis as { window?: unknown };
  host.window = {};
  const signals: AbortSignal[] = [];
  const sessions: ConversationSession[] = [];
  const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
  let cancelled = 0;
  t.after(() => {
    for (const session of sessions) forgetSession(session.id);
    openSession(null);
    delete host.window;
  });
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    assert.equal(init.method, "GET");
    const signal = init.signal!;
    signals.push(signal);
    if (phase === "headers") return new Promise<Response>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controllers.push(controller);
        controller.enqueue(event({ type: "data-turn-identity", data: crypto.randomUUID(), transient: true }));
        controller.enqueue(event({ type: "data-context-status", data: { organizing: true }, transient: true }));
      },
      cancel() { cancelled++; },
    }), { headers });
  });
  for (let i = 0; i < 5; i++) {
    const id = crypto.randomUUID();
    const { session } = sessionFor(id, () => new ConversationSession(id, createChatTransport(id), {
      history: "ready", readHistory: async () => ({ data: [question] }),
    }));
    sessions.push(session);
    openSession(id);
    session.follow(true);
    await flush();
  }
  openSession(null);
  await flush();
  assert.equal(signals.length, 5);
  assert.deepEqual(signals.map(signal => signal.aborted), [true, true, true, false, false]);
  assert.deepEqual(keptSessions(), sessions.slice(-2).map(s => ({ id: s.id, answering: true })));
  if (phase === "progress") {
    assert.equal(cancelled, 3);
    for (const controller of controllers.slice(-2)) {
      controller.enqueue(event({ type: "data-submission-saved", data: question.id, transient: true }));
      controller.enqueue(event({ type: "start", messageId: "reply" }));
      controller.enqueue(event({ type: "text-start", id: "t" }));
      controller.enqueue(event({ type: "text-delta", id: "t", delta: "Active" }));
    }
    await flush();
    assert.deepEqual(sessions.map(s => isAnswering(s.chat)), [false, false, false, true, true]);
  }
});

test("a joining reader shows current progress before the receipt without replaying old positions or changing the previous answer", async t => {
  const history = [question, { ...question, role: "assistant", id: "answer", content: "Earlier" }];
  const session = new ConversationSession("chat", createChatTransport("chat"), {
    history: "ready", readHistory: async () => ({ data: history.slice() }),
  });
  t.after(() => session.dispose());
  const seen = new Set<number>();
  session.subscribe(() => {
    const { notice } = session.getSnapshot();
    if (notice?.state === "queued") seen.add(notice.ahead);
  });
  let push!: (part: object) => void;
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({ start(controller) {
    push = part => controller.enqueue(event(part));
    push({ type: "data-turn-identity", data: "next", transient: true });
    push({ type: "data-turn-replay", data: { length: 3, textLength: 0 }, transient: true });
    push({ type: "data-context-status", data: { organizing: true }, transient: true });
    push({ type: "data-turn-status", data: { state: "queued", ahead: 9 }, transient: true });
    push({ type: "data-turn-status", data: { state: "queued", ahead: 1 }, transient: true });
  } }), { headers }));
  session.follow(true);
  await flush();
  assert.equal(session.getSnapshot().attaching, true);
  assert.equal(session.getSnapshot().organizing, true);
  assert.deepEqual(session.getSnapshot().notice, { state: "queued", ahead: 1 });
  assert.equal(readText(session.chat.lastMessage!), "Earlier");
  push({ type: "data-turn-status", data: { state: "running" }, transient: true });
  await flush();
  assert.equal(session.getSnapshot().notice, null);
  assert.equal(session.getSnapshot().organizing, true);
  history.push({ ...question, id: "next" });
  push({ type: "data-context-status", data: { organizing: false }, transient: true });
  push({ type: "data-submission-saved", data: "next", transient: true });
  push({ type: "start", messageId: "next-reply" });
  push({ type: "text-start", id: "t" });
  push({ type: "text-delta", id: "t", delta: "Later" });
  await flush();
  assert.deepEqual([...seen], [1]);
  assert.equal(session.getSnapshot().organizing, false);
  assert.equal(session.getSnapshot().attaching, false);
  assert.equal(readText(session.chat.lastMessage!), "Later");
});

for (const elapsed of [3200, 5000]) test(`a reader joining ${elapsed}ms after retry uses the original deadline`, async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  const id = crypto.randomUUID();
  let observer!: NonNullable<ReturnType<typeof modelCallObserver>>;
  let push!: (part: object) => void, close!: () => void;
  const response = await holdTurn(id, async () => {
    observer = modelCallObserver()!;
    return new Response(new ReadableStream({ start(controller) {
      push = part => controller.enqueue(event(part));
      close = () => controller.close();
    } }), { headers });
  }, { source: "chat" });
  const session = new ConversationSession(id, createChatTransport(id), {
    history: "ready", readHistory: async () => ({ data: [question] }),
  });
  t.after(async () => { session.dispose(); close(); await waitForTurnEnd(id); });
  await response.body!.cancel();
  t.mock.method(globalThis, "fetch", async () => attachTurn(id)!);
  const seen = new Set<number>();
  session.subscribe(() => {
    const notice = session.getSnapshot().notice;
    if (notice?.state === "retrying") seen.add(notice.seconds);
  });
  push({ type: "data-submission-saved", data: question.id, transient: true });
  push({ type: "start", messageId: "reply" });
  await flush();
  observer.retry(2, 4500);
  t.mock.timers.tick(elapsed);
  if (elapsed > 4500) {
    push({ type: "text-start", id: "t" });
    push({ type: "text-delta", id: "t", delta: "Already streaming" });
  }
  await flush();
  session.follow(true);
  await flush();
  if (elapsed < 4500) {
    assert.deepEqual(session.getSnapshot().notice, { state: "retrying", attempt: 2, seconds: 1, retryAt: 14_500 });
    t.mock.timers.tick(1299);
    assert.equal(session.getSnapshot().notice?.state, "retrying");
    t.mock.timers.tick(1);
  } else {
    assert.equal(readText(session.chat.lastMessage!), "Already streaming");
    assert.equal(seen.size, 0);
  }
  assert.equal(session.getSnapshot().notice, null);
});

test("history overtaking the receipt cancels the probe and keeps only the saved answer", async t => {
  const session = new ConversationSession("chat", createChatTransport("chat"), {
    history: "ready", readHistory: async () => ({ data: history.slice() }),
  });
  t.after(() => session.dispose());
  const history = [{ ...question, id: "earlier" }];
  let push!: (part: object) => void;
  let cancelled = false;
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    start(controller) {
      push = part => controller.enqueue(event(part));
      push({ type: "data-turn-identity", data: "turn", transient: true });
      push({ type: "data-context-status", data: { organizing: true }, transient: true });
    },
    cancel() { cancelled = true; },
  }), { headers }));
  session.follow(true);
  await flush();
  assert.equal(session.getSnapshot().organizing, true);
  history.push(question, { ...question, role: "assistant", content: "Saved", id: "answer" });
  push({ type: "data-submission-saved", data: question.id, transient: true });
  push({ type: "start", messageId: "answer" });
  push({ type: "text-start", id: "t" });
  push({ type: "text-delta", id: "t", delta: "Partial" });
  await flush();
  assert.equal(cancelled, true);
  assert.equal(session.getSnapshot().organizing, false);
  assert.equal(session.getSnapshot().attaching, false);
  assert.deepEqual(session.chat.messages.map(row => row.id), ["earlier", question.id, "answer"]);
  assert.equal(readText(session.chat.lastMessage!), "Saved");
});

for (const fromHistory of [false, true]) test(`approval recovery uses one text origin before and after a new step (history=${fromHistory})`, async t => {
  const prior = "Prior approval check. 🧭  ";
  const prefix: UIMessageChunk[] = [
    { type: "start", messageId: "review" }, { type: "start-step" }, { type: "text-start", id: "p" },
    delta(prior, "p"), { type: "text-end", id: "p" },
    { type: "tool-input-available", toolCallId: "inspect", toolName: "search", input: {} },
    { type: "tool-approval-request", toolCallId: "inspect", approvalId: "approve" },
    { type: "finish-step" }, { type: "finish", finishReason: "tool-calls" },
  ];
  const claimed: UIMessageChunk[] = [
    { type: "start", messageId: "review" }, { type: "tool-output-available", toolCallId: "inspect", output: {} },
  ];
  const opened: UIMessageChunk[] = [{ type: "start-step" }, { type: "text-start", id: "t" }];
  const replay = "One two three";
  let live!: ReadableStreamDefaultController<UIMessageChunk>;
  let posts = 0, reads = 0;
  const session = new ConversationSession("chat", {
    sendMessages: async () => ++posts === 1 ? chunks(prefix) : new ReadableStream({
      start(controller) { live = controller; for (const part of claimed) controller.enqueue(part); },
    }),
    reconnectToStream: async () => null,
    resumeTurn: async (_chat, id) => new ReadableStream({
      start(controller) {
        reads++;
        live = controller;
        controller.enqueue({ type: "data-turn-identity", data: id, transient: true });
        controller.enqueue({ type: "data-turn-replay", data: { length: 4 + replay.length, textLength: replay.length }, transient: true });
        for (const part of [...claimed, ...opened, delta(replay)]) controller.enqueue(part);
      },
    }),
  }, { history: "ready" });
  t.after(() => session.dispose());
  await session.chat.sendMessage({ text: "Please check." });
  if (fromHistory) {
    const last = session.chat.lastMessage!;
    session.chat.messages = [...session.chat.messages.slice(0, -1), { ...last, parts: last.parts.filter(p => p.type !== "step-start") }];
  }
  await session.chat.addToolApprovalResponse({ id: "approve", approved: true });
  await flush();
  assert.equal(session.chat.status, "streaming");
  const away = streamTextLength(session.chat.lastMessage!);
  for (const part of [...opened, delta("One")]) live.enqueue(part);
  await flush();
  const visible = () => session.chat.lastMessage!;
  assert.equal(readText(visible()), prior + "One");
  assert.equal(replayedInTail(visible(), "One", away), 0, "return before start-step keeps new words live");
  live.error(new Error("disconnect"));
  await flush();
  assert.equal(readText(visible()), prior + replay);
  const boundary = session.getSnapshot().replayedTextLength;
  assert.equal(replayedInTail(visible(), replay, boundary), replay.length, "the recovery never replays old words");
  live.enqueue(delta(" new"));
  await flush();
  assert.equal(replayedInTail(visible(), replay + " new", boundary), replay.length);
  assert.equal(replayedInTail(visible(), "new", boundary), 0);
  live.enqueue({ type: "text-end", id: "t" });
  live.enqueue({ type: "finish-step" });
  live.enqueue({ type: "finish", finishReason: "stop" });
  live.close();
  await flush();
  assert.equal(session.chat.error, undefined);
  assert.equal(posts, 2);
  assert.equal(reads, 1);
  assert.equal(session.getSnapshot().replayedTextLength, undefined);
});

function approvalReply(state: "approval-requested" | "approval-responded" | "output-available", runId = "prior") {
  return { ...question, role: "assistant", id: "review", content: encodePersistedAssistantToolMessage({
    type: "assistant-tool-message", text: state === "output-available" ? "Review\n\nSaved" : "Review", runId,
    reasoning: "Check", steps: [{ text: "Review\n\n", reasoning: "Check ", calls: ["edit"] }],
    tools: [{ toolName: "editProjectFile", toolCallId: "edit", input: {}, state,
      approval: { id: "approve", ...(state === "approval-requested" ? {} : { approved: true }) },
      ...(state === "output-available" ? { output: { saved: true } } : {}),
    }],
  }) };
}

function approvalStream(replayed = 0) {
  let push!: (part: object) => void;
  let cancelled = false;
  const response = new Response(new ReadableStream({
    start(controller) {
      push = part => controller.enqueue(event(part));
      push({ type: "data-turn-identity", data: "turn", transient: true });
      if (replayed) push({ type: "data-turn-replay", data: { length: 4 + replayed, textLength: replayed }, transient: true });
      push({ type: "start", messageId: "review", messageMetadata: { runId: "current", runIds: ["prior", "current"] } });
    },
    cancel() { cancelled = true; },
  }), { headers });
  return { response, push, cancelled: () => cancelled };
}

for (const initial of ["older", "failed", "pending", "earlier approval", "current"]) test(`an approval stream waits for its saved decision when the first history read is ${initial}`, async t => {
  const older = [{ ...question, id: "before" }, { ...question, id: "reply", role: "assistant", content: "Earlier" }];
  const approved = [...older, question, approvalReply("approval-responded")];
  let reads = 0;
  const session = new ConversationSession("chat", createChatTransport("chat"), {
    history: "ready", readHistory: async () => {
      if (++reads > 1 || initial === "current") return { data: approved };
      if (initial === "failed") throw new Error("History unavailable");
      if (initial === "pending") return { data: [...older, question, approvalReply("approval-requested")] };
      if (initial === "earlier approval") return { data: [...older, question, approvalReply("approval-responded", "first")] };
      return { data: older };
    },
  });
  session.chat.messages = [{ id: "before", role: "user", parts: [{ type: "text", text: "Find it" }] }];
  t.after(() => session.dispose());
  const backlog = initial === "current" || initial === "failed" ? "Sav".length : 0;
  const stream = approvalStream(backlog);
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    requests.push(init.method!);
    return stream.response;
  });
  session.follow(true);
  await flush();
  assert.deepEqual(session.chat.messages.map(message => message.id), ["before", "reply", question.id, "review"]);
  assert.equal(session.chat.lastMessage?.parts.some(part => "state" in part && part.state === "approval-responded"), true);
  assert.equal(reads, initial === "current" ? 1 : 2);
  stream.push({ type: "tool-output-available", toolCallId: "edit", output: { saved: true } });
  stream.push({ type: "start-step" });
  stream.push({ type: "text-start", id: "answer" });
  stream.push({ type: "text-delta", id: "answer", delta: "Saved" });
  await flush();
  assert.equal(session.chat.error, undefined);
  assert.equal(stream.cancelled(), false);
  assert.deepEqual(requests, ["GET"]);
  assert.equal(readText(session.chat.lastMessage!), "Review\n\nSaved");
  assert.equal(replayedInTail(session.chat.lastMessage!, "Saved", session.getSnapshot().replayedTextLength), backlog);
  assert.equal(session.chat.lastMessage?.parts.find(part => part.type === "reasoning")?.text, "Check ");
});

test("an approval already saved by the time its stream starts is kept without replay", async t => {
  let reads = 0;
  const session = new ConversationSession("chat", createChatTransport("chat"), {
    history: "ready", readHistory: async () => ({ data: [question, ++reads === 1
      ? approvalReply("approval-requested") : approvalReply("output-available", "current")] }),
  });
  t.after(() => session.dispose());
  const stream = approvalStream();
  t.mock.method(globalThis, "fetch", async () => stream.response);
  session.follow(true);
  await flush();
  assert.equal(stream.cancelled(), true);
  assert.equal(session.chat.status, "ready");
  assert.equal(session.getSnapshot().connection, undefined);
  assert.equal(readText(session.chat.lastMessage!), "Review\n\nSaved");
});

test("an approval missing its saved prefix leaves the transcript alone until a fresh read", async t => {
  let available = false;
  const session = new ConversationSession("chat", createChatTransport("chat"), {
    history: "ready", readHistory: async () => ({ data: available ? [question, approvalReply("approval-responded")] : [question] }),
  });
  t.after(() => session.dispose());
  const first = approvalStream(), second = approvalStream();
  let gets = 0;
  t.mock.method(globalThis, "fetch", async () => (++gets === 1 ? first : second).response);
  session.follow(true);
  await flush();
  assert.equal(first.cancelled(), true);
  assert.equal(session.getSnapshot().connection, "disconnected");
  assert.equal(session.chat.error, undefined);
  assert.deepEqual(session.chat.messages.map(message => message.id), [question.id]);
  available = true;
  session.retryRead();
  await flush();
  assert.equal(gets, 2);
  assert.equal(session.getSnapshot().connection, undefined);
  assert.equal(session.chat.lastMessage?.id, "review");
  assert.equal(readText(session.chat.lastMessage!), "Review");
});

test("eviction cancels the approval stream and ignores a late decision history", async t => {
  const stream = approvalStream();
  let reads = 0, signal: AbortSignal | undefined;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const session = new ConversationSession("chat", createChatTransport("chat"), {
    history: "ready", readHistory: async (_id, _cursor, _turn, lifetime) => {
      if (++reads === 1) return { data: [question] };
      signal = lifetime;
      await pending;
      return { data: [question, approvalReply("approval-responded")] };
    },
  });
  t.mock.method(globalThis, "fetch", async () => stream.response);
  session.follow(true);
  await flush();
  assert.equal(session.getSnapshot().attaching, true);
  session.dispose();
  assert.equal(signal?.aborted, true);
  release();
  await flush();
  assert.equal(stream.cancelled(), true);
  assert.equal(session.chat.status, "ready");
  assert.deepEqual(session.chat.messages.map(message => message.id), [question.id]);
});

function activeResponse(turnId: string, text: string) {
  let drop!: () => void, finish!: (errorText?: string) => void;
  const response = new Response(new ReadableStream({ start(controller) {
    controller.enqueue(event({ type: "data-turn-identity", data: turnId, transient: true }));
    controller.enqueue(event({ type: "start", messageId: "reply-" + turnId }));
    controller.enqueue(event({ type: "text-start", id: "t" }));
    controller.enqueue(event({ type: "text-delta", id: "t", delta: text }));
    drop = () => controller.error(new TypeError("Failed to fetch"));
    finish = errorText => {
      controller.enqueue(event({ type: "text-end", id: "t" }));
      controller.enqueue(event(errorText ? { type: "error", errorText } : { type: "finish", finishReason: "stop" }));
      controller.close();
    };
  } }), { headers });
  return { response, drop, finish };
}

test("reopening an idle reader checks for a different turn even if its start was missed", async t => {
  const host = globalThis as { window?: unknown };
  host.window = {};
  const id = crypto.randomUUID();
  const history = [question];
  const { session } = sessionFor(id, () => new ConversationSession(id, createChatTransport(id), {
    history: "ready", readHistory: async () => ({ data: [...history] }),
  }));
  t.after(() => { forgetSession(id); openSession(null); delete host.window; });
  const first = activeResponse("first", "Earlier");
  const second = activeResponse("second", "Later");
  let gets = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    assert.equal(init.method, "GET");
    assert.equal(new Headers(init.headers).get("x-ria-resume-turn-id"), null);
    return ++gets === 1 ? first.response : second.response;
  });

  openSession(id);
  session.follow(true);
  await flush();
  const stale = session.turnBinding();
  assert.equal(stale.turnId, "first");
  openSession(null);
  history.push({ id: "reply-first", role: "assistant", content: "Earlier", status: "success" });
  first.finish();
  await flush();
  assert.equal(session.readingTurn, false);

  history.push({ ...question, id: "another" });
  openSession(id);
  await session.loadHistory({ quiet: true });
  session.follow(true);
  session.follow(true);
  await flush();
  assert.equal(gets, 2);
  assert.deepEqual(session.chat.messages.map(message => message.id), ["question", "reply-first", "another", "reply-second"]);
  assert.equal(readText(session.chat.lastMessage!), "Later");
  assert.equal(session.turnBinding().turnId, "second");
  assert.equal(await session.requestStop(stale), false);

  openSession(null);
  openSession(id);
  session.follow(true);
  await flush();
  assert.equal(gets, 2, "an active reader survives switching away and back");
  history.push({ id: "reply-second", role: "assistant", content: "Later", status: "success" });
  second.finish();
  await flush();
  openSession(id);
  session.follow(true);
  await flush();
  assert.equal(gets, 2, "a stale sidebar update during the same visit cannot restart the finished reader");
});

for (const scenario of ["same turn", "new question", "new notice", "failed GET", "failed after notice"]) {
  test(`a previous SDK failure belongs only to its turn during attachment (${scenario})`, async t => {
    const history = [question];
    const session = new ConversationSession("chat", createChatTransport("chat"), {
      history: "ready", readHistory: async () => ({ data: [...history] }),
    });
    t.after(() => session.dispose());
    let gets = 0;
    const first = activeResponse("first", "Started");
    t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
      assert.equal(init.method, "GET");
      if (++gets === 1) return first.response;
      if (gets === 2) {
        if (scenario.startsWith("failed")) throw new TypeError("Failed to fetch");
        return new Response(null, { status: 204 });
      }
      return activeResponse("second", "Recovered").response;
    });
    session.follow(true);
    await flush();
    history.push({ id: "reply-first", role: "assistant", content: "Started", status: "error" });
    first.finish("First upstream error");
    await flush();
    assert.match(session.chat.error?.message ?? "", /First upstream error/);
    session.follow(false);
    if (scenario.endsWith("notice")) session.othersTurnStarted("second");
    if (scenario === "new question") {
      history.push({ ...question, id: "next" }, { id: "reply-second", role: "assistant", content: "Done", status: "success" });
    }
    session.follow(true);
    await flush();
    assert.equal(gets, 2);
    if (scenario.startsWith("failed")) {
      assert.equal(session.getSnapshot().connection, "disconnected");
      session.follow(true);
      await flush();
      assert.equal(gets, 2);
      history.push({ ...question, id: "next" });
      session.retryRead();
      await flush();
      assert.equal(gets, 3);
      assert.equal(session.turnBinding().turnId, "second");
      assert.equal(readText(session.chat.lastMessage!), "Recovered");
    }
    assert.equal(session.getSnapshot().connection, undefined);
    assert.equal(session.chat.error?.message, scenario === "same turn" ? "First upstream error" : undefined);
  });
}

function chunks(parts: UIMessageChunk[]) {
  return new ReadableStream<UIMessageChunk>({ start(controller) {
    for (const part of parts) controller.enqueue(part);
    controller.close();
  } });
}

async function collect(stream: ReadableStream<UIMessageChunk>) {
  const parts: UIMessageChunk[] = [];
  await stream.pipeTo(new WritableStream({ write(part) { parts.push(part); } }));
  return parts;
}

const input = (inputTextDelta: string, toolCallId = "one"): UIMessageChunk =>
  ({ type: "tool-input-delta", toolCallId, inputTextDelta });
const delta = (delta: string, id = "t"): UIMessageChunk => ({ type: "text-delta", id, delta });
const thought = (delta: string): UIMessageChunk => ({ type: "reasoning-delta", id: "t", delta });

test("bursts preserve starts, metadata, block and call identities, incomplete JSON and cancellation boundaries", async t => {
  // Pin the clock so a suspended test worker cannot change a burst boundary.
  t.mock.method(performance, "now", () => 1);
  const marked: UIMessageChunk = { type: "text-delta", id: "t", delta: "M", providerMetadata: { provider: { key: "kept" } } };
  const notice: UIMessageChunk = { type: "data-turn-status", data: { state: "running" }, transient: true };
  const stop: UIMessageChunk = { type: "abort" };
  const large = "字".repeat(3000);
  const original = chunks([
    input('{"x":'), input('"'), input("bad"), input("other", "two"), input("!"), notice, input("a"),
    delta("A"), delta("B"), delta("C"), marked, delta("D"), delta("E", "two"),
    thought("a"), thought("b"), thought("c"), input("1"), input(large), input(large), stop,
  ]);
  const stream = readTurn(original, "turn", async () => assert.fail(), () => {}, new AbortController().signal);
  assert.deepEqual(await collect(stream), [
    input('{"x":'), input('"bad'), input("other", "two"), input("!"), notice, input("a"),
    delta("A"), delta("BC"), marked, delta("D"), delta("E", "two"),
    thought("a"), thought("bc"), input("1"), input(large), input(large), stop,
  ]);
});

test("the replay cursor counts original tool events across repeated disconnects and splits merged UTF-16 tails", async t => {
  t.mock.method(performance, "now", () => 1);
  const identity: UIMessageChunk = { type: "data-turn-identity", data: "turn", transient: true };
  const replay = (length: number, textLength: number): UIMessageChunk =>
    ({ type: "data-turn-replay", data: { length, textLength }, transient: true });
  const prefix = [input("a"), input("b"), input("c")];
  const finish: UIMessageChunk = { type: "finish", finishReason: "stop" };
  const connections = [
    chunks([identity, replay(6, 2), ...prefix, input("d"), delta("😀")]),
    chunks([identity, replay(10, 4), ...prefix, input("d"), delta("😀🚀"), thought("汉字"), finish]),
  ];
  const stream = readTurn(chunks(prefix), "turn", async () => connections.shift()!, () => {}, new AbortController().signal);
  assert.deepEqual(await collect(stream), [
    input("a"), input("bc"), replay(6, 2), input("d"), delta("😀"), replay(10, 4), delta("🚀"), thought("汉字"), finish,
  ]);
  assert.equal(connections.length, 0);
});

test("reconnecting on either side of an empty delta delivers its metadata exactly once", async () => {
  const identity: UIMessageChunk = { type: "data-turn-identity", data: "turn", transient: true };
  const marked: UIMessageChunk = { type: "reasoning-delta", id: "t", delta: "", providerMetadata: { riaDisplay: { reasoning: "summary" } } };
  const parts = [delta("😀"), delta(""), delta("A"), thought("思"), marked, thought(""), thought("考"), delta("B"), delta(""), delta("C")];
  const replay: UIMessageChunk = { type: "data-turn-replay", data: { length: "😀A思考BC".length + 4, textLength: "😀ABC".length }, transient: true };
  const finish: UIMessageChunk = { type: "finish", finishReason: "stop" };
  for (const preamble of [[], [replay]]) {
    for (let at = 1; at <= parts.length; at++) {
      const before = parts.slice(0, at);
      const stream = readTurn(chunks(before), "turn", async () => chunks([identity, ...preamble, ...parts, finish]),
        () => {}, new AbortController().signal);
      assert.deepEqual(await collect(stream), [...before, ...preamble, ...parts.slice(at), finish], `break after event ${at}`);
    }
  }
});

test("a quiet open stream releases a short tail and cancels the pending read on disposal", async () => {
  let push!: (part: UIMessageChunk) => void;
  let cancelled = false;
  const original = new ReadableStream<UIMessageChunk>({
    start(controller) { push = part => controller.enqueue(part); },
    cancel() { cancelled = true; },
  });
  const lifetime = new AbortController();
  const reader = readTurn(original, "turn", async () => assert.fail(), () => {}, lifetime.signal).getReader();
  push(input("a"));
  assert.deepEqual((await reader.read()).value, input("a"));
  push(input("b"));
  assert.deepEqual((await reader.read()).value, input("b"));
  lifetime.abort();
  assert.equal((await reader.read()).done, true);
  assert.equal(cancelled, true);
  assert.equal(original.locked, false);
});

for (const failure of ["headers", "identity", "eof"]) test(`attachment interrupted at ${failure} offers a single fresh read`, async t => {
  const session = new ConversationSession("chat", createChatTransport("chat"), {
    history: "ready", readHistory: async () => ({ data: [question] }),
  });
  t.after(() => session.dispose());
  let gets = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    assert.equal(init.method, "GET");
    if (++gets > 1) return activeResponse("current", "Restored").response;
    if (failure === "headers") throw new TypeError("Failed to fetch");
    return new Response(new ReadableStream({ start(controller) {
      if (failure === "identity") controller.error(new TypeError("Failed to fetch"));
      else controller.close();
    } }), { headers });
  });
  session.follow(true);
  await flush();
  session.follow(true);
  await flush();
  assert.equal(gets, 1);
  assert.equal(session.getSnapshot().connection, "disconnected");
  session.retryRead();
  session.retryRead();
  await flush();
  assert.equal(gets, 2);
  assert.equal(readText(session.chat.lastMessage!), "Restored");
  assert.equal(session.turnBinding().turnId, "current");
  assert.equal(session.getSnapshot().connection, undefined);
  assert.equal(session.chat.error, undefined);
});

for (const phase of ["headers", "identity", "eof"]) test(`a recovery signal before the first attachment fails at ${phase} permits one fresh read`, async t => {
  const session = new ConversationSession("chat", createChatTransport("chat"), {
    history: "ready", readHistory: async () => ({ data: [question] }),
  });
  t.after(() => session.dispose());
  const reads: Array<string | null> = [];
  let fail!: () => void;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    assert.equal(init.method, "GET");
    reads.push(new Headers(init.headers).get("x-ria-resume-turn-id"));
    if (reads.length === 2) throw new TypeError("Still offline");
    if (reads.length > 2) return activeResponse("current", "Recovered").response;
    if (phase === "headers") return new Promise<Response>((_, reject) => { fail = () => reject(new TypeError("Failed to fetch")); });
    return new Response(new ReadableStream({ start(controller) {
      fail = () => phase === "eof" ? controller.close() : controller.error(new TypeError("Failed to fetch"));
    } }), { headers });
  });
  session.follow(true);
  await flush();
  session.retryRead();
  session.retryRead();
  await flush();
  assert.deepEqual(reads, [null]);
  fail();
  await flush();
  assert.deepEqual(reads, [null, null]);
  assert.equal(session.getSnapshot().connection, "disconnected");
  session.retryRead();
  await flush();
  assert.deepEqual(reads, [null, null, null]);
  assert.equal(session.turnBinding().turnId, "current");
  assert.equal(session.getSnapshot().connection, undefined);
  assert.equal(readText(session.chat.lastMessage!), "Recovered");
});

test("a successful initial attachment consumes a recovery signal before the next disconnect", async t => {
  const first = activeResponse("current", "Partial");
  const session = new ConversationSession("chat", createChatTransport("chat"), {
    history: "ready", readHistory: async () => ({ data: [question] }),
  });
  t.after(() => session.dispose());
  const reads: Array<string | null> = [];
  let open!: (response: Response) => void;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    assert.equal(init.method, "GET");
    reads.push(new Headers(init.headers).get("x-ria-resume-turn-id"));
    if (reads.length === 1) return new Promise<Response>(resolve => { open = resolve; });
    throw new TypeError("Failed to fetch");
  });
  session.follow(true);
  await flush();
  session.retryRead();
  open(first.response);
  await flush();
  assert.deepEqual(reads, [null]);
  assert.equal(readText(session.chat.lastMessage!), "Partial");
  first.drop();
  await flush();
  assert.deepEqual(reads, [null, "current"]);
  assert.equal(session.getSnapshot().connection, "disconnected");
});

test("a turn announced while the first attachment is opening can wake it after a failed GET", async t => {
  const session = new ConversationSession("chat", createChatTransport("chat"), {
    history: "ready", readHistory: async () => ({ data: [question] }),
  });
  t.after(() => session.dispose());
  let fail!: (error: Error) => void, reads = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    assert.equal(init.method, "GET");
    if (++reads === 1) return new Promise<Response>((_, reject) => { fail = reject; });
    return activeResponse("second", "Recovered").response;
  });
  session.follow(true);
  await flush();
  session.othersTurnStarted("second");
  fail(new TypeError("Failed to fetch"));
  await flush();
  assert.equal(reads, 2);
  assert.equal(session.turnBinding().turnId, "second");
  assert.equal(readText(session.chat.lastMessage!), "Recovered");
});

test("a finished turn unblocks its pending read while a new turn takes over the same chat", async t => {
  const first = activeResponse("first", "Earlier");
  const second = activeResponse("second", "Later");
  let delayed!: (response: Response) => void, reads = 0;
  const session = new ConversationSession("chat", createChatTransport("chat"), {
    history: "ready", readHistory: async () => ({ data: [question] }),
  });
  t.after(() => session.dispose());
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    assert.equal(init.method, "GET");
    if (++reads === 1) return first.response;
    if (reads === 2) {
      assert.equal(new Headers(init.headers).get("x-ria-resume-turn-id"), "first");
      return new Promise<Response>(resolve => { delayed = resolve; });
    }
    return second.response;
  });
  session.follow(true);
  await flush();
  first.drop();
  await flush();
  const old = session.turnBinding();
  session.turnFinished("stale");
  assert.equal(session.getSnapshot().connection, "reconnecting");
  session.othersTurnStarted("second");
  session.turnFinished("first");
  await flush();
  assert.equal(reads, 3);
  delayed(new Response(null, { status: 204 }));
  await flush();
  assert.equal(readText(session.chat.lastMessage!), "Later");
  assert.equal(session.turnBinding().turnId, "second");
  assert.equal(await session.requestStop(old), false);
  assert.equal(isAnswering(session.chat), true);
});

for (const match of [true, false]) test(`a failure notice preceding the identity preamble ${match ? "matches" : "cannot replace"} the attached turn`, async t => {
  const session = new ConversationSession("chat", createChatTransport("chat"), {
    history: "ready", readHistory: async () => ({ data: [question] }),
  });
  t.after(() => session.dispose());
  let resolve!: (res: Response) => void;
  const first = new Promise<Response>(done => { resolve = done; });
  let reads = 0;
  t.mock.method(globalThis, "fetch", async () => ++reads === 1 ? first : new Response(null, { status: 204 }));
  session.follow(true);
  await flush();
  assert.equal(reads, 1);
  session.turnFinished(match ? "current" : "old", { outcome: "failed", errorCode: "UPSTREAM_FAILED" });
  resolve(new Response(event({ type: "data-turn-identity", data: "current", transient: true }), { headers }));
  await flush();
  assert.equal(session.getSnapshot().readFailure, match ? "UPSTREAM_FAILED" : undefined);
  assert.equal(session.getSnapshot().connection, undefined);
  assert.equal(session.getSnapshot().attaching, false);
  assert.equal(session.chat.status, "ready");
});

for (const historyFails of [false, true]) test(`the next question commits after its reader attaches${historyFails ? " and the receipt history read fails" : ""}`, async t => {
  const first = activeResponse("first", "Earlier");
  const history = [question];
  let unavailable = false;
  const session = new ConversationSession("chat", createChatTransport("chat"), {
    history: "ready", readHistory: async () => {
      if (unavailable) throw new Error("History unavailable");
      return { data: [...history] };
    },
  });
  t.after(() => session.dispose());
  const next = { ...question, id: "next-question", content: "A different question" };
  let reads = 0, startAnswer!: () => void;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    assert.equal(init.method, "GET");
    if (++reads === 1) return first.response;
    if (reads === 2) return new Promise<Response>(() => {});
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(event({ type: "data-turn-identity", data: "next", transient: true }));
      controller.enqueue(event({ type: "data-context-status", data: { organizing: true }, transient: true }));
      startAnswer = () => {
        controller.enqueue(event({ type: "data-submission-saved", data: next.id, transient: true }));
        controller.enqueue(event({ type: "start", messageId: "reply-next" }));
        controller.enqueue(event({ type: "text-start", id: "t" }));
        controller.enqueue(event({ type: "text-delta", id: "t", delta: "Separate answer" }));
      };
      if (reads > 3) startAnswer();
    } }), { headers });
  });
  session.follow(true);
  await flush();
  first.drop();
  await flush();
  history.push({ ...question, id: "reply-first", role: "assistant", content: "Earlier" });
  session.othersTurnStarted("next");
  session.turnFinished("first");
  await flush();
  assert.equal(session.turnBinding().turnId, "next");
  assert.equal(session.getSnapshot().attaching, true);
  assert.equal(readText(session.chat.lastMessage!), "Earlier");
  history.push(next);
  unavailable = historyFails;
  startAnswer();
  await flush();
  if (historyFails) {
    assert.equal(session.getSnapshot().connection, "disconnected");
    assert.equal(readText(session.chat.lastMessage!), "Earlier");
    unavailable = false;
    session.retryRead();
    await flush();
  }
  assert.equal(reads, historyFails ? 4 : 3);
  assert.equal(session.getSnapshot().attaching, false);
  assert.equal(session.getSnapshot().connection, undefined);
  assert.deepEqual(session.chat.messages.map(message => [message.id, readText(message)]), [
    [question.id, question.content], ["reply-first", "Earlier"], [next.id, next.content], ["reply-next", "Separate answer"],
  ]);
});

test("a pending question can be stopped before it commits without altering the previous answer", async t => {
  const history = [question, { ...question, id: "answer", role: "assistant", content: "Earlier" }];
  const session = new ConversationSession("chat", createChatTransport("chat"), {
    history: "ready", readHistory: async () => ({ data: [...history] }),
  });
  t.after(() => session.dispose());
  let end!: () => void;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (init.method === "DELETE") {
      assert.equal(new URL(url, "http://localhost").searchParams.get("turnId"), "pending");
      end();
      return Response.json({ data: { stopped: true } });
    }
    assert.equal(init.method, "GET");
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(event({ type: "data-turn-identity", data: "pending", transient: true }));
      controller.enqueue(event({ type: "data-context-status", data: { organizing: true }, transient: true }));
      end = () => { controller.enqueue(event({ type: "abort" })); controller.close(); };
    } }), { headers });
  });
  session.follow(true);
  await flush();
  assert.equal(session.getSnapshot().attaching, true);
  assert.equal(await session.requestStop(session.turnBinding()), true);
  await flush();
  assert.equal(session.getSnapshot().attaching, false);
  assert.equal(session.chat.status, "ready");
  assert.equal(session.chat.error, undefined);
  assert.deepEqual(session.chat.messages.map(message => message.id), ["question", "answer"]);
  assert.equal(readText(session.chat.lastMessage!), "Earlier");
});

for (const phase of ["opening", "history", "headers", "after 204", "no GET"]) test(`a fast failure in another window survives ${phase} without binding a stop`, async t => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let reads = 0, gets = 0;
  const session = new ConversationSession("chat", createChatTransport("chat"), {
    history: "ready", readHistory: async () => {
      if (++reads === 1 && (phase === "history" || phase === "opening")) {
        await pending;
        return { data: [] };
      }
      return { data: [question] };
    },
  });
  t.after(() => { release(); session.dispose(); });
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    assert.equal(init.method, "GET");
    gets++;
    if (phase === "headers") await pending;
    return new Response(null, { status: 204 });
  });
  session.othersTurnStarted("current");
  if (phase === "opening") void session.loadHistory();
  else if (phase !== "no GET") session.follow(true);
  await flush();
  const fail = () => session.turnFinished("current", { outcome: "failed", errorCode: "UPSTREAM_FAILED", questionId: question.id });
  fail();
  release();
  await session.addNewTurns();
  await flush();
  assert.equal(session.getSnapshot().readFailure, "UPSTREAM_FAILED");
  assert.equal(session.turnBinding().turnId, null);
  assert.equal(await session.requestStop(session.turnBinding()), false);
  assert.equal(gets, phase === "no GET" || phase === "opening" ? 0 : 1);
  session.clearReadFailure();
  fail();
  await session.addNewTurns();
  assert.equal(session.getSnapshot().readFailure, undefined);
});

for (const scenario of ["unannounced", "different id", "superseded", "unknown start", "new question", "saved reply", "later reply", "reopened", "unknown history"]) {
  test(`an unbound failure stays with its own unanswered question (${scenario})`, async t => {
    const history = [question];
    const reply = { ...question, id: "reply", role: "assistant", content: "Saved elsewhere" };
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const session = new ConversationSession("chat", createChatTransport("chat"), {
      history: "ready", readHistory: async () => {
        await pending;
        if (scenario === "unknown history") throw new Error("Offline");
        return { data: history.slice() };
      },
    });
    t.after(() => { release(); session.dispose(); });
    if (scenario !== "unannounced") session.othersTurnStarted("current");
    session.turnFinished(scenario === "different id" ? "other" : "current", { outcome: "failed", errorCode: "UPSTREAM_FAILED", questionId: question.id });
    const refreshing = session.addNewTurns();
    if (scenario === "superseded") session.othersTurnStarted("later");
    if (scenario === "unknown start") session.othersTurnStarted();
    if (scenario === "new question") history.push({ ...question, id: "next" });
    if (scenario === "saved reply") history.push(reply);
    release();
    await refreshing;
    if (scenario === "later reply" || scenario === "reopened") {
      assert.equal(session.getSnapshot().readFailure, "UPSTREAM_FAILED");
      history.push(reply);
      if (scenario === "reopened") await session.loadHistory({ quiet: true });
      else await session.addNewTurns();
    }
    assert.equal(session.getSnapshot().readFailure, undefined);
    assert.equal(session.chat.lastMessage?.id, scenario === "unknown history" ? undefined : history.at(-1)?.id);
  });
}

test("a failed turn without a stream names only its own confirmed question", async t => {
  const id = crypto.randomUUID();
  const session = new ConversationSession(id, createChatTransport(id), {
    history: "ready", readHistory: async () => ({ data: [question] }),
  });
  t.after(() => session.dispose());
  const receipts: Array<string | undefined> = [];
  t.after(onTurnEvent(event => {
    if (event.chatId !== id) return;
    if (event.type === "turn-started") session.othersTurnStarted(event.turnId);
    if (event.type === "turn-finished") {
      receipts.push(event.questionId);
      session.turnFinished(event.turnId, event);
    }
  }));
  for (const saved of [undefined, "other", question.id]) {
    await holdTurn(id, async () => {
      if (saved) markSubmissionSaved(id, saved);
      return { response: new Response(null, { headers }), result: Promise.resolve({ outcome: "failed", errorCode: "UPSTREAM_FAILED" }) };
    }, { source: "chat", requestMessageId: question.id, waitForResult: true });
    await session.addNewTurns();
    assert.equal(session.getSnapshot().readFailure, saved === question.id ? "UPSTREAM_FAILED" : undefined);
  }
  assert.deepEqual(receipts, [undefined, undefined, question.id]);
});

for (const link of ["runId", "usageId"] as const) {
  test(`a lost failure after partial output matches only its own interrupted reply by ${link}`, async t => {
    const id = crypto.randomUUID();
    const answer = (usageId: string, status = "error") => ({
      ...question, role: "assistant", id: "partial", status, content: encodePersistedAssistantToolMessage({
        type: "assistant-tool-message", text: "Some text.", tools: [], [link]: usageId,
      }),
    });
    let history = [question, answer("current")];
    const session = new ConversationSession(id, createChatTransport(id), {
      history: "ready", readHistory: async () => ({ data: history.slice() }),
    });
    t.after(() => session.dispose());
    t.after(onTurnEvent(event => {
      if (event.chatId !== id) return;
      if (event.type === "turn-started") session.othersTurnStarted(event.turnId);
      if (event.type === "turn-finished") session.turnFinished(event.turnId, event);
    }));
    const fail = async () => {
      await holdTurn(id, async () => {
        markSubmissionSaved(id, question.id);
        const key = link === "runId" ? "x-chat-run-id" : "x-chat-usage-id";
        return { response: new Response(null, { headers: { ...headers, [key]: "current" } }),
          result: Promise.resolve({ outcome: "failed", errorCode: "UPSTREAM_FAILED" }) };
      }, { source: "chat", requestMessageId: question.id, waitForResult: true });
      await session.addNewTurns();
    };
    await fail();
    assert.equal(session.getSnapshot().readFailure, "UPSTREAM_FAILED");
    assert.equal(readText(session.chat.lastMessage!), "Some text.");
    for (history of [[question, answer("replacement")], [question, answer("current", "success")],
      [{ ...question, id: "other" }, answer("current")]]) {
      await session.addNewTurns();
      assert.equal(session.getSnapshot().readFailure, undefined);
      await fail();
      assert.equal(session.getSnapshot().readFailure, undefined);
    }
  });
}

for (const latest of ["unanswered", "answered", "new question", "superseded"]) test(`an attached reader checks the question before showing a delayed failure (${latest})`, async t => {
  const history = [question];
  const session = new ConversationSession("chat", createChatTransport("chat"), {
    history: "ready", readHistory: async () => ({ data: history.slice() }),
  });
  t.after(() => session.dispose());
  let reads = 0;
  t.mock.method(globalThis, "fetch", async () => ++reads === 1
    ? new Response(event({ type: "data-turn-identity", data: "first", transient: true }), { headers })
    : new Response(null, { status: 204 }));
  session.follow(true);
  await flush();
  assert.equal(session.turnBinding().turnId, "first");
  assert.equal(reads, 2);

  if (latest === "answered") history.push({ ...question, role: "assistant", id: "answer", content: "Saved" });
  if (latest === "new question") history.push({ ...question, id: "next" });
  if (latest === "superseded") {
    session.othersTurnStarted("second");
    session.turnFinished("second", { outcome: "stopped" });
  }
  await session.addNewTurns();
  session.turnFinished("first", { outcome: "failed", questionId: question.id, errorCode: "UPSTREAM_FAILED" });
  assert.equal(session.getSnapshot().readFailure, undefined);
  await session.addNewTurns();
  assert.equal(session.getSnapshot().readFailure, latest === "unanswered" ? "UPSTREAM_FAILED" : undefined);
});

for (const phase of ["before", "pending", "after"]) test(`a failure without an assistant row stays visible when its notice arrives ${phase} reconnect`, async t => {
  const session = new ConversationSession("chat", createChatTransport("chat"), {
    history: "ready", readHistory: async () => ({ data: [question] }),
  });
  t.after(() => session.dispose());
  let disconnect!: () => void, gets = 0;
  t.mock.method(globalThis, "fetch", async () => {
    if (++gets === 1) return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(event({ type: "data-turn-identity", data: "first", transient: true }));
      controller.enqueue(event({ type: "start", messageId: "empty" }));
      disconnect = () => controller.error(new TypeError("Failed to fetch"));
    } }), { headers });
    if (phase === "pending") return new Promise<Response>(() => {});
    return new Response(null, { status: 204 });
  });
  session.follow(true);
  await flush();
  const fail = () => session.turnFinished("first", { outcome: "failed", errorCode: "UPSTREAM_FAILED" });
  if (phase === "before") fail();
  disconnect();
  await flush();
  if (phase !== "before") fail();
  await flush();
  assert.equal(session.getSnapshot().connection, undefined);
  assert.equal(session.getSnapshot().readFailure, "UPSTREAM_FAILED");
  assert.deepEqual(session.chat.messages.map(message => message.role), ["user"]);
  session.clearReadFailure();
  assert.equal(session.getSnapshot().readFailure, undefined);
});

test("a new turn started elsewhere while an approval response was disconnecting is followed once", async t => {
  const content = encodePersistedAssistantToolMessage({
    type: "assistant-tool-message", text: "Review", tools: [{
      toolCallId: "edit", toolName: "editProjectFile", input: {}, state: "approval-requested", approval: { id: "review" },
    }],
  });
  const history = [question, { id: "approved", role: "assistant", content, status: "success" }];
  const session = new ConversationSession("chat", createChatTransport("chat"), {
    readHistory: async () => ({ data: [...history] }),
  });
  t.after(() => session.dispose());
  let drop!: () => void, gets = 0, posts = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    if (init.method === "POST") {
      ++posts;
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(event({ type: "start", messageId: "approved" }));
        controller.enqueue(event({ type: "tool-output-available", toolCallId: "edit", output: { saved: true } }));
        drop = () => controller.error(new TypeError("Failed to fetch"));
      } }), { headers });
    }
    if (++gets === 1) return new Promise<Response>(() => {});
    return activeResponse("next", "Another reply").response;
  });
  await session.loadHistory();
  await session.chat.addToolApprovalResponse({ id: "review", approved: true });
  await flush();
  const first = session.turnBinding().turnId!;
  session.follow(true);
  drop();
  await flush();
  assert.equal(session.getSnapshot().connection, "reconnecting");
  history.push({ ...question, id: "next-question" });
  session.othersTurnStarted("next");
  session.turnFinished(first);
  await flush();
  assert.equal(gets, 2);
  assert.equal(posts, 1);
  assert.equal(session.turnBinding().turnId, "next");
  assert.equal(readText(session.chat.lastMessage!), "Another reply");
});

test("a failed reconnect keeps the partial reply and needs a new signal before trying again", async t => {
  const original = activeResponse("turn", "Existing");
  const session = new ConversationSession("chat", createChatTransport("chat"), {
    history: "ready", readHistory: async () => ({ data: [question] }),
  });
  t.after(() => session.dispose());
  let gets = 0;
  t.mock.method(globalThis, "fetch", async () => {
    if (++gets === 1) return original.response;
    if (gets === 2) throw new TypeError("Failed to fetch");
    return activeResponse("turn", "Existing and new").response;
  });
  session.follow(true);
  await flush();
  original.drop();
  await flush();
  session.follow(true);
  await session.addNewTurns();
  assert.equal(gets, 2);
  assert.equal(session.getSnapshot().connection, "disconnected");
  assert.equal(readText(session.chat.lastMessage!), "Existing");
  session.retryRead();
  session.retryRead();
  await flush();
  assert.equal(gets, 3);
  assert.equal(session.getSnapshot().connection, undefined);
  assert.equal(readText(session.chat.lastMessage!), "Existing and new");
});

for (const timing of ["before", "after"]) test(`a new turn announced ${timing} a failed read wakes the previous reader even if its finish notice was missed`, async t => {
  const original = activeResponse("first", "Partial");
  const history = [question];
  const session = new ConversationSession("chat", createChatTransport("chat"), {
    history: "ready", readHistory: async () => ({ data: history.slice() }),
  });
  t.after(() => session.dispose());
  const reads: Array<string | null> = [];
  let fail!: (error: Error) => void;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    assert.equal(init.method, "GET");
    reads.push(new Headers(init.headers).get("x-ria-resume-turn-id"));
    if (reads.length === 1) return original.response;
    if (reads.length === 2) return new Promise<Response>((_, reject) => { fail = reject; });
    if (reads.length === 3) return new Response(null, { status: 204 });
    return activeResponse("second", "Independent").response;
  });
  session.follow(true);
  await flush();
  original.drop();
  await flush();
  const first = session.turnBinding();
  assert.equal(session.getSnapshot().connection, "reconnecting");
  if (timing === "after") {
    fail(new TypeError("Failed to fetch"));
    await flush();
    assert.equal(session.getSnapshot().connection, "disconnected");
  }
  session.othersTurnStarted("first");
  await flush();
  assert.deepEqual(reads, [null, "first"]);
  history.push({ ...question, id: "reply-first", role: "assistant", content: "Partial and saved" },
    { ...question, id: "next", content: "A separate question" });
  session.othersTurnStarted("second");
  session.othersTurnStarted("second");
  if (timing === "before") fail(new TypeError("Failed to fetch"));
  await flush();
  assert.deepEqual(reads, [null, "first", "first", null]);
  assert.equal(session.turnBinding().turnId, "second");
  assert.equal(session.getSnapshot().connection, undefined);
  assert.equal(await session.requestStop(first), false);
  assert.deepEqual(session.chat.messages.map(message => readText(message)),
    ["Find it", "Partial and saved", "A separate question", "Independent"]);
});

for (const failed of [false, true]) test(`the next turn's ${failed ? "failure" : "completion"} wakes a disconnected reader once after its start could not`, async t => {
  const first = activeResponse("first", "Partial");
  const history = [question];
  const session = new ConversationSession("chat", createChatTransport("chat"), {
    history: "ready", readHistory: async () => ({ data: history.slice() }),
  });
  t.after(() => session.dispose());
  const reads: Array<string | null> = [];
  let settle!: () => void;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    assert.equal(init.method, "GET");
    reads.push(new Headers(init.headers).get("x-ria-resume-turn-id"));
    if (reads.length === 1) return first.response;
    if (reads.length <= 3) throw new TypeError("Offline");
    if (reads.length === 4) return new Promise<Response>((resolve, reject) => {
      settle = () => failed ? reject(new TypeError("Still offline")) : resolve(new Response(null, { status: 204 }));
    });
    return new Response(null, { status: 204 });
  });
  session.follow(true);
  await flush();
  first.drop();
  await flush();
  history.push({ ...question, id: "reply-first", role: "assistant", content: "Partial and saved" },
    { ...question, id: "next", content: "A separate question" });
  session.othersTurnStarted("second");
  await flush();
  session.turnFinished("unrelated", { outcome: "failed", errorCode: "UPSTREAM_FAILED" });
  await flush();
  assert.deepEqual(reads, [null, "first", "first"]);
  assert.equal(session.getSnapshot().connection, "disconnected");

  if (!failed) history.push({ ...question, id: "reply-second", role: "assistant", content: "Independent and saved" });
  const finish = () => session.turnFinished("second", failed ? { outcome: "failed", errorCode: "UPSTREAM_FAILED" } : { outcome: "succeeded" });
  finish();
  session.follow(false);
  await flush();
  assert.deepEqual(reads, [null, "first", "first", "first"]);
  assert.equal(session.turnBinding().turnId, "first");
  assert.equal(session.getSnapshot().readFailure, undefined);
  finish();
  settle();
  await flush();
  finish();
  await flush();
  if (failed) {
    // A duplicate finish cannot keep retrying or apply its error to the first turn.
    assert.deepEqual(reads, [null, "first", "first", "first"]);
    assert.equal(session.getSnapshot().connection, "disconnected");
    assert.equal(session.getSnapshot().readFailure, undefined);
    assert.equal(readText(session.chat.lastMessage!), "Partial");
  } else {
    assert.equal(session.getSnapshot().connection, undefined);
    assert.equal(session.chat.status, "ready");
    assert.deepEqual(session.chat.messages.map(message => readText(message)), history.map(message => message.content));
  }
});

test("a successful replay consumes a wake without carrying it into a later disconnect", async t => {
  const first = activeResponse("turn", "Partial");
  const resumed = activeResponse("turn", "Partial and new");
  const session = new ConversationSession("chat", createChatTransport("chat"), {
    history: "ready", readHistory: async () => ({ data: [question] }),
  });
  t.after(() => session.dispose());
  let resolve!: (response: Response) => void, reads = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    assert.equal(init.method, "GET");
    if (++reads === 1) return first.response;
    if (reads === 2) return new Promise<Response>(done => { resolve = done; });
    throw new TypeError("Failed to fetch");
  });
  session.follow(true);
  await flush();
  first.drop();
  await flush();
  session.retryRead();
  resolve(resumed.response);
  await flush();
  assert.equal(session.getSnapshot().connection, undefined);
  assert.equal(readText(session.chat.lastMessage!), "Partial and new");
  resumed.drop();
  await flush();
  assert.equal(reads, 3);
  assert.equal(session.getSnapshot().connection, "disconnected");
});

test("a turn announcement permits just one retry and cannot wake a disposed reader", async t => {
  const first = activeResponse("first", "Partial");
  const session = new ConversationSession("chat", createChatTransport("chat"), {
    history: "ready", readHistory: async () => ({ data: [question] }),
  });
  t.after(() => { if (!session.isDisposed) session.dispose(); });
  const reads: Array<string | null> = [];
  let fail!: (error: Error) => void;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    assert.equal(init.method, "GET");
    reads.push(new Headers(init.headers).get("x-ria-resume-turn-id"));
    if (reads.length === 1) return first.response;
    return new Promise<Response>((_, reject) => { fail = reject; });
  });
  session.follow(true);
  await flush();
  first.drop();
  await flush();
  session.othersTurnStarted("second");
  fail(new TypeError("Failed to fetch"));
  await flush();
  assert.deepEqual(reads, [null, "first", "first"]);
  session.othersTurnStarted("second");
  fail(new TypeError("Failed to fetch"));
  await flush();
  session.othersTurnStarted("second");
  await flush();
  assert.equal(session.getSnapshot().connection, "disconnected");
  assert.deepEqual(reads, [null, "first", "first"]);
  session.retryRead();
  await flush();
  assert.equal(reads.length, 4);
  session.othersTurnStarted("third");
  session.dispose();
  fail(new TypeError("Failed to fetch"));
  await flush();
  assert.deepEqual(reads, [null, "first", "first", "first"]);
});
