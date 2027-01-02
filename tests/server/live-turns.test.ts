import { classifyAnswer, type TurnResult } from "@/lib/chat/finish-reason";
import assert from "node:assert/strict";
import { test } from "node:test";

const { attachTurn, holdTurn, isTurnLive, isTurnQueued, onTurnEvent, stopTurn, trackIncomingTurn, waitForTurnEnd, waitForTurnSettlement } = await import("@/lib/chat/live-turns");
const { currentTurn, runInTurn } = await import("@/lib/agent/turn-context");
const { modelCallSource, withModelCallSource } = await import("@/lib/models/call-context");
const { acquireSlot, setSlotCapacity, slotForCall, slotUsage } = await import("@/lib/models/call-slots");
let capacity = 8;
setSlotCapacity(async () => capacity);

const encoder = new TextEncoder();
const sse = (chunk: object) => encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`);

/** A turn whose chunks are released by the test, ending when told or when its signal stops it. */
function scriptedTurn(headers: Record<string, string> = {}, outcome: TurnResult = { outcome: "succeeded" }) {
  let push!: (chunk: object) => void, end!: () => void, signal!: AbortSignal;
  const start = async (given: AbortSignal) => {
    signal = given;
    let settle!: (result: TurnResult) => void;
    const result = new Promise<TurnResult>(resolve => { settle = resolve; });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        push = chunk => controller.enqueue(sse(chunk));
        end = () => { settle(outcome); controller.close(); };
        given.addEventListener("abort", () => { controller.enqueue(sse({ type: "abort" })); settle({ outcome: "stopped" }); controller.close(); }, { once: true });
      },
    });
    return { response: new Response(body, { headers: { "content-type": "text/event-stream", ...headers } }), result };
  };
  return { start, push: (chunk: object) => push(chunk), end: () => end(), signal: () => signal };
}

async function readAll(response: Response) {
  return new TextDecoder().decode(await new Response(response.body).arrayBuffer());
}
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

test("a refused turn releases another request waiting for its conversation", async () => {
  let refuse!: (error: Error) => void;
  const starting = holdTurn("refused", () => new Promise((_, reject) => { refuse = reject; }), { source: "task" });
  const waiting = waitForTurnEnd("refused", AbortSignal.timeout(1000));
  refuse(new Error("Could not start"));
  await assert.rejects(starting, /Could not start/);
  await waiting;
  assert.equal(isTurnLive("refused"), false);
});

test("history reconciliation waits for its incoming request and held turn, not an unrelated replacement", async () => {
  const turnId = crypto.randomUUID();
  const parsed = trackIncomingTurn(turnId)!;
  const signal = AbortSignal.timeout(1000);
  let settled = false;
  const waiting = waitForTurnSettlement("replace", turnId, signal).then(() => { settled = true; });
  await settle();
  assert.equal(settled, false);
  const turn = scriptedTurn();
  const response = await holdTurn("replace", turn.start, { source: "chat", turnId });
  parsed();
  await settle();
  assert.equal(settled, false);
  await waitForTurnSettlement("replace", crypto.randomUUID(), signal);
  await response.body!.cancel();
  turn.end();
  await waiting;
  assert.equal(settled, true);
});

test("a held turn keeps running when its reader leaves, and anyone attaching reads it from the start", async () => {
  const events: unknown[] = [];
  const off = onTurnEvent(event => events.push(event));
  const turn = scriptedTurn({ "x-chat-run-id": "held-run" });
  const first = await holdTurn("held", turn.start, { source: "chat", turnId: "held-turn" });
  turn.push({ type: "start", messageId: "a" });
  turn.push({ type: "text-delta", id: "t", delta: "Hel" });
  // The page that sent the message goes away mid-answer.
  await first.body!.cancel();
  await settle();
  assert.equal(isTurnLive("held"), true);
  assert.equal(turn.signal().aborted, false, "leaving is not stopping");

  assert.equal(attachTurn("held", "held-run"), null, "a reader that has this run's saved answer skips replay");
  // A reader with an older saved run gets everything said so far and what follows.
  const again = attachTurn("held", "previous-run")!;
  assert.ok(again);
  const reading = readAll(again);
  turn.push({ type: "text-delta", id: "t", delta: "lo" });
  turn.push({ type: "finish", finishReason: "stop" });
  turn.end();
  const text = await reading;
  assert.match(text, /"messageId":"a"[\s\S]*"delta":"Hel"[\s\S]*"delta":"lo"[\s\S]*"finish"/);
  await settle();
  assert.equal(isTurnLive("held"), false);
  assert.equal(attachTurn("held"), null, "nothing to attach to once it ended");
  assert.deepEqual(events, [
    { type: "turn-started", chatId: "held", turnId: "held-turn", source: "chat", queued: false },
    { type: "turn-finished", chatId: "held", turnId: "held-turn", source: "chat", outcome: "succeeded" },
  ]);
  off();
});

test("stopping ends the turn through its signal, and a second turn in the same conversation waits its turn", async () => {
  const events: unknown[] = [];
  const off = onTurnEvent(event => events.push(event));
  const turn = scriptedTurn();
  const response = await holdTurn("busy", turn.start, { source: "task", turnId: "busy-turn" });
  const reading = readAll(response);
  let started = false;
  await assert.rejects(holdTurn("busy", async () => { started = true; return new Response(""); }, { source: "chat" }), (error: { code?: string }) => error.code === "CONFLICT");
  assert.equal(started, false, "refused before anything of it starts");

  assert.equal(stopTurn("busy"), true);
  assert.equal(turn.signal().aborted, true);
  await reading;
  await settle();
  assert.equal(stopTurn("busy"), false, "nothing left to stop");
  assert.deepEqual(events.at(-1), { type: "turn-finished", chatId: "busy", turnId: "busy-turn", source: "task", outcome: "stopped" });
  off();
});

test("the request that started a task's turn ending stops it; a turn that asks or fails says so", async () => {
  const events: { type: string; outcome?: string; errorCode?: string; chatId?: string }[] = [];
  const off = onTurnEvent(event => events.push(event));
  const outer = new AbortController();
  const stopped = scriptedTurn();
  const reading = readAll(await holdTurn("outer", stopped.start, { source: "task", outer: outer.signal }));
  outer.abort();
  await reading;
  assert.equal(stopped.signal().aborted, true);

  const asking = scriptedTurn({}, { outcome: "waiting_approval" });
  const asked = readAll(await holdTurn("asking", asking.start, { source: "chat" }));
  asking.push({ type: "tool-approval-request", approvalId: "x", toolCallId: "y" });
  asking.end();
  await asked;

  const failing = scriptedTurn({}, { outcome: "failed", errorCode: "RATE_LIMITED" });
  const failed = readAll(await holdTurn("failing", failing.start, { source: "chat" }));
  failing.push({ type: "error", errorText: JSON.stringify({ error: { code: "RATE_LIMITED" } }) });
  failing.end();
  await failed;
  await settle();
  const finished = events.filter(event => event.type === "turn-finished").map(({ chatId, outcome, errorCode }) => ({ chatId, outcome, errorCode }));
  assert.deepEqual(finished, [
    { chatId: "outer", outcome: "stopped", errorCode: undefined },
    { chatId: "asking", outcome: "waiting_approval", errorCode: undefined },
    { chatId: "failing", outcome: "failed", errorCode: "RATE_LIMITED" },
  ]);
  off();
});

test("turn completion requires a successful finish or an actionable approval", () => {
  const base = { stopped: false, waiting: false, finishReason: "stop", text: "Answer", operations: [] };
  for (const reason of [undefined, "other", "length", "content-filter", "tool-calls"]) {
    const result = classifyAnswer({ ...base, finishReason: reason });
    assert.equal(result.outcome, "failed");
    assert.equal(result.errorCode, "UPSTREAM_FAILED");
  }
  assert.equal(classifyAnswer(base).outcome, "succeeded");
  assert.equal(classifyAnswer({ ...base, text: "   " }).completion?.reason, "empty-report");
  const approval = { ...base, waiting: true, finishReason: "length" };
  assert.equal(classifyAnswer(approval).outcome, "waiting_approval");
  assert.equal(classifyAnswer({ ...approval, stopped: true }).outcome, "stopped");
  const failed = classifyAnswer({ ...approval, errorCode: "INTERNAL_ERROR" });
  assert.equal(failed.outcome, "failed");
  assert.equal(failed.errorCode, "INTERNAL_ERROR");
});

test("a final-looking chunk cannot settle a turn ahead of its actual failed write", async () => {
  const turn = scriptedTurn({}, { outcome: "failed", errorCode: "INTERNAL_ERROR" });
  const result = holdTurn("saving", turn.start, { source: "task", waitForResult: true });
  turn.push({ type: "finish", finishReason: "stop" });
  await settle();
  assert.ok(isTurnLive("saving"));
  turn.end();
  assert.deepEqual(await result, { outcome: "failed", errorCode: "INTERNAL_ERROR" });
  assert.equal(isTurnLive("saving"), false);
});

test("a throwing settlement observer cannot keep a saved turn busy", async t => {
  const errors = t.mock.method(console, "error", () => {});
  const events: unknown[] = [];
  t.after(onTurnEvent(event => events.push(event)));
  const result = await holdTurn("notify", async () => ({
    response: new Response("done"), result: Promise.resolve({ outcome: "succeeded" as const }),
  }), { source: "task", turnId: "notify-turn", waitForResult: true, settle() { throw new Error("private notification"); } });
  assert.deepEqual(result, { outcome: "succeeded" });
  assert.equal(isTurnLive("notify"), false);
  assert.deepEqual(events, [
    { type: "turn-started", chatId: "notify", turnId: "notify-turn", source: "task", queued: false },
    { type: "turn-finished", chatId: "notify", turnId: "notify-turn", source: "task", outcome: "succeeded" },
  ]);
  assert.deepEqual(errors.mock.calls.map(call => call.arguments), [["chat.turn.settle_failed"]]);
});

test("a locked response body still settles from the executor's receipt", async t => {
  const errors = t.mock.method(console, "error", () => {});
  const response = new Response("busy");
  const reader = response.body!.getReader();
  t.after(() => reader.releaseLock());
  const receipt: TurnResult = { outcome: "failed", errorCode: "RATE_LIMITED" };
  const result = await holdTurn("locked", async () => ({ response, result: Promise.resolve(receipt) }),
    { source: "task", waitForResult: true });
  assert.deepEqual(result, receipt);
  assert.equal(isTurnLive("locked"), false);
  assert.deepEqual(errors.mock.calls.map(call => call.arguments), [["chat.turn.stream_failed"]]);
});

test("an executor rejection is handled immediately while the stream drains", async () => {
  let close!: () => void;
  const body = new ReadableStream({ start(controller) { close = () => controller.close(); } });
  const result = holdTurn("rejected", async () => ({
    response: new Response(body), result: Promise.reject(new Error("failed before drain")),
  }), { source: "task", waitForResult: true });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.ok(isTurnLive("rejected"));
  close();
  assert.deepEqual(await result, { outcome: "failed", errorCode: "INTERNAL_ERROR" });
  assert.equal(isTurnLive("rejected"), false);
});

test("a failed start releases its reservation and a response cannot displace another conversation", async () => {
  await assert.rejects(holdTurn("broken", async () => { throw new Error("no model"); }, { source: "chat" }));
  assert.equal(isTurnLive("broken"), false);

  const turn = scriptedTurn({ "x-chat-id": "made" });
  const reading = readAll(await holdTurn("made", turn.start, { source: "chat" }));
  const other = scriptedTurn({ "x-chat-id": "made" });
  await assert.rejects(holdTurn("other", other.start, { source: "chat" }), { code: "CONFLICT" });
  assert.equal(other.signal().aborted, true);
  assert.equal(isTurnLive("other"), false);
  assert.equal(isTurnLive("made"), true);
  assert.equal(turn.signal().aborted, false);
  turn.end();
  await reading;
});

/** Reads a stream until `until` appears in what it said, leaving the rest unread. */
async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, until: string, sofar = "") {
  const decoder = new TextDecoder();
  while (!sofar.includes(until)) { const item = await reader.read(); if (item.done) break; sofar += decoder.decode(item.value); }
  return sofar;
}

/** A turn whose model call is made after it has started, as an answer's steps are, and held until released. */
function turnWithCall(priority: "foreground" | "background", options: { signal?: AbortSignal } = {}) {
  const turn = scriptedTurn();
  let release: (() => void) | null = null, granted = false, failed: unknown = null;
  const start = async (given: AbortSignal) => {
    const response = await turn.start(given);
    // Started inside the turn, so the call tells the turn while it waits.
    void slotForCall(priority, options.signal ?? given).then(slot => { release = slot.release; granted = true; }, error => { failed = error; });
    return response;
  };
  return { ...turn, start, granted: () => granted, failed: () => failed, release: () => { release?.(); release = null; } };
}

test("a turn holds no place while it is not calling a model, so another turn starts at once beside it", async () => {
  capacity = 1;
  const busy = scriptedTurn(), other = scriptedTurn();
  const busyReading = readAll(await holdTurn("tools-running", busy.start, { source: "task" }));
  let started = false;
  const otherReading = readAll(await holdTurn("beside-it", async signal => { started = true; return other.start(signal); }, { source: "chat" }));
  assert.equal(started, true, "nothing waits for the first turn's tools");
  assert.equal(isTurnQueued("beside-it"), false);
  assert.equal(slotUsage().inUse, 0, "neither turn holds a place of its own");
  busy.end(); other.end(); await busyReading; await otherReading;
  capacity = 8;
});

test("nested model calls report queue positions only to the owning turn until its last wait ends", async t => {
  capacity = 1;
  const busy = await slotForCall("foreground");
  const cancel = new AbortController();
  t.after(() => { capacity = 8; cancel.abort(); busy.release(); });
  let ready!: () => void;
  const queued = new Promise<void>(resolve => { ready = resolve; });
  const states: string[] = [];
  const owner: NonNullable<ReturnType<typeof currentTurn>> = {
    ended: false, notify(notice) {
      states.push(notice.state);
      if (notice.state === "queued" && notice.ahead === 1) ready();
    },
  };
  const [first, second] = withModelCallSource("chat", () => runInTurn(owner, () => {
    assert.equal(modelCallSource(), "chat");
    const first = withModelCallSource("summary", () => slotForCall("background", cancel.signal));
    const second = withModelCallSource("tool", () => slotForCall("background"));
    return [first, second];
  }));
  await queued;
  assert.equal(owner.waiting, 2);
  // Cancellation reorders the queue in another turn's async context.
  const other: string[] = [];
  runInTurn({ ended: false, notify: event => other.push(event.state) }, () => cancel.abort());
  await assert.rejects(first, { name: "AbortError" });
  assert.equal(owner.waiting, 1);
  assert.deepEqual(other, []);
  assert.ok(!states.includes("running"));
  busy.release();
  (await second).release();
  assert.equal(owner.waiting, 0);
  assert.equal(states.at(-1), "running");
  assert.equal(states.filter(state => state === "running").length, 1);
  assert.deepEqual(slotUsage(), { inUse: 0, waiting: 0 });
});

test("a call waits for a place another call holds; its turn says it is queued, then running, and gives the place back", async () => {
  capacity = 1;
  const events: { type: string; chatId: string }[] = [];
  const off = onTurnEvent(event => events.push(event));
  const inFlight = await slotForCall("background");
  const turn = turnWithCall("foreground");
  let context!: NonNullable<ReturnType<typeof currentTurn>>;
  const response = await holdTurn("waiting-call", signal => {
    context = currentTurn()!;
    return turn.start(signal);
  }, { source: "chat" });
  const reader = response.body!.getReader();
  const waiting = await readUntil(reader, "data-turn-status");
  assert.match(waiting, /"state":"queued","ahead":0/);
  assert.equal(isTurnQueued("waiting-call"), true);
  assert.equal(turn.granted(), false);
  // An independent review can finish while this call still waits.
  context.notify({ state: "running" });
  const stillQueued = isTurnQueued("waiting-call");
  // The other call ends: this one runs, and the turn says so.
  inFlight.release();
  await settle();
  assert.equal(turn.granted(), true);
  assert.equal(isTurnQueued("waiting-call"), false);
  turn.push({ type: "text-delta", id: "t", delta: "answer" });
  turn.release();
  turn.end();
  const rest = await readUntil(reader, "answer", waiting);
  assert.match(rest, /"state":"running"[\s\S]*"delta":"answer"/);
  await settle();
  assert.deepEqual(events.filter(event => event.chatId === "waiting-call").map(event => event.type), ["turn-started", "turn-queued", "turn-running", "turn-finished"]);
  assert.equal(slotUsage().inUse, 0, "every place is given back");
  off();
  capacity = 8;
  assert.equal(stillQueued, true);
});

test("queue changes before admission are published with the accepted turn only", async t => {
  const events: string[] = [];
  t.after(onTurnEvent(event => {
    if (event.chatId === "opening") events.push(event.type === "turn-started" ? `start:${event.queued}` : event.type);
  }));
  await assert.rejects(holdTurn("opening", async () => {
    currentTurn()!.notify({ state: "queued", ahead: 0 });
    throw new Error("preflight failed");
  }, { source: "chat" }));
  const turn = scriptedTurn();
  const response = await holdTurn("opening", signal => {
    currentTurn()!.notify({ state: "queued", ahead: 0 });
    return turn.start(signal);
  }, { source: "chat" });
  turn.end();
  assert.match(await readAll(response), /"state":"queued"/);
  assert.deepEqual(events, ["start:true", "turn-finished"]);
});

test("a background call outlives its reply without sending stale queue events to the next turn", async t => {
  let finishRead!: (value: number) => void;
  const delayed = new Promise<number>(resolve => { finishRead = resolve; });
  setSlotCapacity(() => delayed);
  t.after(() => setSlotCapacity(async () => capacity));
  const events: string[] = [];
  const chatId = "new-owner";
  t.after(onTurnEvent(event => { if (event.chatId === chatId) events.push(event.type); }));
  const occupied = await slotForCall("foreground");
  const parent = scriptedTurn();
  let context!: NonNullable<ReturnType<typeof currentTurn>>;
  let child!: ReturnType<typeof slotForCall>;
  const response = await holdTurn(chatId, signal => {
    context = currentTurn()!;
    child = slotForCall("background", signal);
    return parent.start(signal);
  }, { source: "chat" });
  parent.end();
  await readAll(response);
  const next = scriptedTurn();
  const replacement = await holdTurn(chatId, next.start, { source: "chat" });
  // A second waiter confirms that the queue reached the child's position.
  let report!: (ahead: number) => void;
  const position = new Promise<number>(resolve => { report = resolve; });
  const follower = acquireSlot({ priority: "background", onWait: report });
  finishRead(1);
  const ahead = await position;
  const waiting = context.waiting ?? 0;
  // A review can also hold a reference to the original turn across an await.
  context.notify({ state: "queued", ahead });
  context.notify({ state: "running" });
  occupied.release();
  (await child).release();
  (await follower)();
  assert.equal(isTurnQueued(chatId), false);
  next.end();
  assert.doesNotMatch(await readAll(replacement), /data-turn-status/);
  assert.equal(ahead, 1);
  assert.equal(waiting, 0);
  assert.deepEqual(events, ["turn-started", "turn-finished", "turn-started", "turn-finished"]);
  assert.deepEqual(slotUsage(), { inUse: 0, waiting: 0 });
});

test("a failed event listener cannot interrupt delivery to the other turn observers", async t => {
  const diagnostics: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) => diagnostics.push(args));
  const events: string[] = [];
  t.after(onTurnEvent(event => {
    if (event.type === "turn-started") throw new Error("private start details");
    return Promise.reject(new Error("private finish details"));
  }));
  t.after(onTurnEvent(event => { events.push(event.type); }));
  const turn = scriptedTurn();
  const response = await holdTurn("observers", turn.start, { source: "chat" });
  turn.end();
  await readAll(response);
  assert.deepEqual(events, ["turn-started", "turn-finished"]);
  assert.deepEqual(diagnostics, [["chat.turn.listener_failed"], ["chat.turn.listener_failed"]]);
  assert.equal(isTurnLive("observers"), false);
});

test("the user's calls go before a task's waiting for the same place", async () => {
  capacity = 1;
  const inFlight = await slotForCall("foreground");
  const task = turnWithCall("background"), chat = turnWithCall("foreground");
  const taskReading = readAll(await holdTurn("task-call", task.start, { source: "task" }));
  await settle();
  const chatReading = readAll(await holdTurn("chat-call", chat.start, { source: "chat" }));
  await settle();
  assert.equal(slotUsage().waiting, 2);
  inFlight.release(); await settle();
  assert.deepEqual([chat.granted(), task.granted()], [true, false], "the user's call went first though it asked second");
  chat.release(); await settle();
  assert.equal(task.granted(), true);
  task.release();
  task.end(); chat.end(); await taskReading; await chatReading; await settle();
  assert.equal(slotUsage().inUse, 0);
  capacity = 8;
});

test("stopping a turn whose call waits takes the call out of the queue, and the turn ends as stopped", async () => {
  capacity = 1;
  const inFlight = await slotForCall("foreground");
  const events: { type: string; chatId: string; outcome?: string }[] = [];
  const off = onTurnEvent(event => events.push(event));
  const turn = turnWithCall("foreground");
  const reading = readAll(await holdTurn("stopped-waiting", turn.start, { source: "chat" }));
  await settle();
  assert.equal(slotUsage().waiting, 1);
  assert.equal(stopTurn("stopped-waiting"), true);
  assert.match(await reading, /"type":"abort"/);
  await settle();
  assert.equal(slotUsage().waiting, 0, "the waiting call left the queue");
  assert.equal(turn.granted(), false);
  assert.ok(turn.failed(), "the call was given up, not granted later");
  assert.deepEqual(events.filter(event => event.chatId === "stopped-waiting" && event.type === "turn-finished").map(event => event.outcome), ["stopped"]);
  inFlight.release();
  await settle();
  assert.equal(slotUsage().inUse, 0);
  off();
  capacity = 8;
});

test("a stop that names a turn stops only that one: a late stop leaves the next turn in the conversation alone", async () => {
  const first = scriptedTurn({ "x-chat-run-id": "run-first" });
  const reading = readAll(await holdTurn("named", first.start, { source: "chat", requestMessageId: "message-first", turnId: "first-turn" }));
  // Named by the message its request carried (before its answer has said which run it is) or by its run.
  assert.equal(stopTurn("named", { messageId: "message-other" }), false);
  assert.equal(stopTurn("named", { runId: "run-other" }), false);
  assert.equal(isTurnLive("named"), true);
  first.end();
  await reading;
  await settle();

  const second = scriptedTurn({ "x-chat-run-id": "run-second" });
  const next = readAll(await holdTurn("named", second.start, { source: "chat", requestMessageId: "message-second", turnId: "second-turn" }));
  // The stop meant for the first turn arrives now.
  assert.equal(stopTurn("named", { runId: "run-first", messageId: "message-first" }), false);
  assert.equal(stopTurn("named", { turnId: "first-turn", messageId: "message-second" }), false, "a message id cannot override an obsolete turn id");
  assert.equal(second.signal().aborted, false, "the turn after it goes on");
  assert.equal(stopTurn("named", { runId: "run-first", messageId: "message-second" }), true, "either name is enough");
  await next;
  assert.equal(second.signal().aborted, true);
  // Without a name, whatever runs is stopped, as before.
  const third = scriptedTurn({ "x-chat-run-id": "run-third" });
  const last = readAll(await holdTurn("named", third.start, { source: "chat" }));
  assert.equal(stopTurn("named"), true);
  await last;
});

test("a late window receives the already written range before replay and later deltas stay live", async () => {
  const turn = scriptedTurn({ "x-vercel-ai-ui-message-stream": "v1" });
  const original = (await holdTurn("late-window", turn.start, { source: "chat", turnId: "late" })).body!.getReader();
  for (const part of [
    { type: "text-start", id: "a" },
    { type: "text-delta", id: "a", delta: "船" },
    { type: "text-delta", id: "a", delta: "🛶 " },
  ]) {
    turn.push(part);
    assert.deepEqual((await original.read()).value, sse(part));
  }
  const late = attachTurn("late-window")!.body!.getReader();
  turn.push({ type: "text-delta", id: "a", delta: "new" });
  turn.end();
  assert.deepEqual((await late.read()).value, sse({ type: "data-turn-identity", data: "late", transient: true }));
  assert.deepEqual((await late.read()).value, sse({ type: "data-turn-replay", data: { length: 5, textLength: 4 }, transient: true }));
  assert.match(new TextDecoder().decode((await late.read()).value), /"delta":"船🛶 "/);
  assert.deepEqual((await late.read()).value, (await original.read()).value);
  assert.equal((await late.read()).done, true);
  await original.cancel();
});

test("a window attaching to a tool-free answer learns the turn's identity without replaying it in the original response", async () => {
  const first = scriptedTurn({ "x-vercel-ai-ui-message-stream": "v1" });
  const original = readAll(await holdTurn("attached", first.start, { source: "chat", turnId: "attached-first" }));
  const attached = attachTurn("attached")!.body!.getReader();
  const { value } = await attached.read();
  const wire = new TextDecoder().decode(value);
  assert.match(wire, /"type":"data-turn-identity","data":"attached-first","transient":true/);
  await attached.cancel();
  first.end();
  assert.doesNotMatch(await original, /data-turn-identity/);
  const second = scriptedTurn({ "x-vercel-ai-ui-message-stream": "v1" });
  const replacement = readAll(await holdTurn("attached", second.start, { source: "chat", turnId: "attached-second" }));
  assert.equal(attachTurn("attached", null, "attached-first"), null, "a reconnect never follows the replacement turn");
  assert.equal(stopTurn("attached", { turnId: "attached-first" }), false);
  assert.equal(stopTurn("attached", { turnId: "attached-second" }), true);
  await replacement;
});
