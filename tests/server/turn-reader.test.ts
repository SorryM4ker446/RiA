import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { createChatTransport } from "@/features/chat/api-client";
import { ConversationSession, isAnswering } from "@/features/chat/conversation-session";
import { attachTurn, holdTurn, isTurnLive, stopTurn, waitForTurnEnd } from "@/lib/chat/live-turns";
import { readText } from "@/features/chat/page-utils";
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
  } else void session.chat.sendMessage({ id: question.id, text: question.content });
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
  assert.equal(readText(session.chat.lastMessage!), history.at(-1)!.content);
  assert.equal(stops, Number(attached));
  assert.equal(posts, Number(!attached));
});

const event = (part: object) => encoder.encode("data: " + JSON.stringify(part) + "\n\n");
function activeResponse(turnId: string, text: string) {
  let drop!: () => void;
  const response = new Response(new ReadableStream({ start(controller) {
    controller.enqueue(event({ type: "data-turn-identity", data: turnId, transient: true }));
    controller.enqueue(event({ type: "start", messageId: "reply-" + turnId }));
    controller.enqueue(event({ type: "text-start", id: "t" }));
    controller.enqueue(event({ type: "text-delta", id: "t", delta: text }));
    drop = () => controller.error(new TypeError("Failed to fetch"));
  } }), { headers });
  return { response, drop };
}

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
