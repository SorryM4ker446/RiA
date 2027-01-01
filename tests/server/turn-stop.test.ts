import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { ChatTransport, UIMessage, UIMessageChunk } from "ai";
import { NextRequest } from "next/server";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";
import { seedTestModelPreferences } from "../helpers/model-library";
import { languageModel } from "../helpers/model-provider";

const cleanup = createTestDatabase();
process.env.RIA_TEST_PROVIDER = "1";
process.env.APP_RUNTIME = "test";
process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
const { db } = await import("@/db");
const { holdTurn, stopTurn, trackIncomingTurn, waitForTurnSettlement } = await import("@/lib/chat/live-turns");
const { POST } = await import("@/app/api/chat/route");
const { DELETE } = await import("@/app/api/chat/[id]/stream/route");
const { ConversationSession } = await import("@/features/chat/conversation-session");
const { chatApi } = await import("@/features/chat/api-client");
after(async () => { await db.$disconnect(); cleanup(); });

test("stopping a POST while the request body is still arriving prevents the model and every write", async t => {
  await seedTestModelPreferences(db);
  const { id } = await db.chat.create({ data: { title: "Parsing stop" } });
  const turnId = crypto.randomUUID();
  const cookie = localAccessCookie();
  const provider = t.mock.method(languageModel, "doStream");
  let finish!: (value: string) => void;
  const body = new ReadableStream<Uint8Array>({ start(controller) {
    finish = value => { controller.enqueue(new TextEncoder().encode(value)); controller.close(); };
  } });
  const posting = POST(new NextRequest("http://localhost/api/chat", {
    method: "POST", body, duplex: "half",
    headers: { cookie, "content-type": "application/json", "x-ria-turn-id": turnId, "x-ria-turn-chat-id": id },
  }));
  const stop = async (chatId: string) => {
    const result = await DELETE(new NextRequest(`http://localhost/api/chat/${chatId}/stream?turnId=${turnId}`, {
      method: "DELETE", headers: { cookie },
    }), { params: Promise.resolve({ id: chatId }) });
    return (await result.json()).data.stopped;
  };
  assert.equal(await stop("another-chat"), false);
  assert.equal(await stop(id), true);
  assert.equal(await stop(id), true);
  finish(JSON.stringify({ chatId: id, messages: [{ id: "first", role: "user", parts: [{ type: "text", text: "Run a task" }] }] }));
  const response = await posting;
  assert.equal(response.status, 200);
  assert.match(await response.text(), /"type":"abort"/);
  assert.equal(provider.mock.callCount(), 0);
  assert.equal(await db.message.count({ where: { chatId: id } }), 0);
  assert.equal(await db.agentRun.count({ where: { chatId: id } }), 0);
  assert.equal(await stop(id), false);
});

test("an incoming stop is released with a failed parse and never cancels the next reservation", async () => {
  const turnId = crypto.randomUUID();
  const release = trackIncomingTurn(turnId)!;
  const waiting = waitForTurnSettlement("chat", turnId, new AbortController().signal);
  assert.equal(stopTurn("chat", { turnId }), true);
  release();
  await waiting;
  assert.equal(stopTurn("chat", { turnId }), false);
  let continuePreflight!: () => void;
  const preflight = new Promise<void>(resolve => { continuePreflight = resolve; });
  const next = crypto.randomUUID();
  let started = 0;
  const turn = holdTurn("chat", async signal => {
    assert.equal(signal.aborted, false);
    await preflight;
    signal.throwIfAborted();
    started++;
    return new Response();
  }, { source: "chat", turnId: next });
  assert.equal(stopTurn("chat", { turnId }), false);
  assert.equal(stopTurn("chat", { turnId: next }), true);
  continuePreflight();
  assert.match(await (await turn).text(), /"type":"abort"/);
  assert.equal(started, 0);
});

test("a stop overtaking the send is bound again when headers arrive and a failed stop leaves the reader connected", async t => {
  let ready!: () => void, release!: () => void, close!: () => void;
  const sent = new Promise<void>(resolve => { ready = resolve; });
  const headers = new Promise<void>(resolve => { release = resolve; });
  let signal: AbortSignal | undefined;
  const transport: ChatTransport<UIMessage> = {
    async reconnectToStream() { return null; },
    async sendMessages(request) {
      signal = request.abortSignal;
      ready();
      await headers;
      return new ReadableStream<UIMessageChunk>({ start(controller) {
        close = () => { controller.enqueue({ type: "abort" }); controller.close(); };
      } });
    },
  };
  const session = new ConversationSession("stopping", transport, { history: "ready" });
  const sending = session.chat.sendMessage({ text: "Hello" });
  await sent;
  const binding = session.turnBinding();
  const stopped = t.mock.method(chatApi, "stopTurn", async () => false);
  const pending = session.requestStop(binding);
  assert.equal(stopped.mock.callCount(), 1);
  release();
  assert.equal(await pending, false);
  assert.equal(stopped.mock.callCount(), 2);
  for (const call of stopped.mock.calls) assert.deepEqual(call.arguments, ["stopping", binding]);
  assert.equal(signal?.aborted, false);
  close();
  await sending;
});

test("stopping an approval continuation before it starts restores the decision without resubmitting", async () => {
  const { encodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
  const content = encodePersistedAssistantToolMessage({
    type: "assistant-tool-message", text: "Review this change", tools: [{
      toolCallId: "edit", toolName: "editProjectFile", input: {}, state: "approval-requested", approval: { id: "review" },
    }],
  });
  let submissions = 0;
  const session = new ConversationSession("pending", {
    async reconnectToStream() { return null; },
    async sendMessages() {
      if (++submissions > 1) throw new Error("Unexpected duplicate request");
      return new ReadableStream<UIMessageChunk>({ start(controller) {
        controller.enqueue({ type: "abort" });
        controller.close();
      } });
    },
  }, { readHistory: async () => ({ data: [
    { id: "ask", role: "user", content: "Edit", status: "success" },
    { id: "answer", role: "assistant", content, status: "success" },
  ] }) });
  await session.loadHistory();
  await session.chat.addToolApprovalResponse({ id: "review", approved: true });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(submissions, 1);
  assert.ok(session.chat.lastMessage?.parts.some(part => "state" in part && part.state === "approval-requested"));
});

test("updates expire on stop, cannot follow a reused client id, and cancel only children of the earlier plan", async () => {
  const { currentTurn } = await import("@/lib/agent/turn-context");
  const { steerTurn } = await import("@/lib/chat/live-turns");
  const chatId = "steer";
  const turnId = crypto.randomUUID();
  let active!: import("@/lib/chat/steering").TurnSteering;
  const start = () => holdTurn(chatId, async signal => {
    active = currentTurn()!.steering!;
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode("data: {}\n\n"));
      signal.addEventListener("abort", () => controller.close());
    } }));
  }, { source: "chat", turnId, allowSteering: true });
  const first = await start();
  const child = active.childSignal;
  active.startedTool("editProjectFile");
  const instruction = { id: crypto.randomUUID(), target: active.snapshot().target, text: "Keep originals" };
  const initial = steerTurn(chatId, instruction);
  assert.equal(child.aborted, true);
  assert.deepEqual(initial.records[0].started, ["editProjectFile"]);
  steerTurn(chatId, { ...instruction, id: crypto.randomUUID(), text: "Keep copies too" });
  active.applied(1);
  assert.ok(active.pending, "a second update arrived after preparing the first request");
  assert.equal(active.childSignal.aborted, false);
  assert.ok(stopTurn(chatId, { turnId }));
  assert.match(await first.text(), /"expired"/);
  assert.deepEqual(active.snapshot().records.map(item => item.state), ["applied", "expired"]);
  const second = await start();
  try {
    assert.throws(() => steerTurn(chatId, instruction), { code: "CONFLICT" });
    assert.deepEqual(active.snapshot().records, []);
  } finally { stopTurn(chatId, { turnId }); await second.text(); }
});
