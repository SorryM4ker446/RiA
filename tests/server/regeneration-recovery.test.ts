import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatTransport, UIMessage, UIMessageChunk } from "ai";
import { ConversationSession, HistoryUnavailableError } from "@/features/chat/conversation-session";

const stored = (id: string, role: "user" | "assistant", content: string) => ({
  id: `row-${id}`, clientMessageId: id, role, content, status: "success", createdAt: "2026-12-17T00:00:00.000Z",
});
const question = stored("question", "user", "Question");
const original = stored("original", "assistant", "Saved answer");
const replacement = stored("replacement", "assistant", "Replacement");
const ids = (session: ConversationSession) => session.chat.messages.map(message => message.id);

function stream(chunks: UIMessageChunk[]) {
  return new ReadableStream<UIMessageChunk>({ start(controller) {
    for (const chunk of chunks) controller.enqueue(chunk);
    controller.close();
  } });
}

function transport(finishReason: "stop" | "content-filter" | "length" | "disconnect") {
  const requests: string[][] = [];
  let turnId: string | null = null;
  const client: ChatTransport<UIMessage> = {
    async sendMessages(request) {
      requests.push(request.messages.map(message => message.id));
      turnId = new Headers(request.headers).get("x-ria-turn-id");
      if (finishReason === "disconnect") throw new TypeError("Disconnected");
      return stream([
        { type: "start", messageId: replacement.clientMessageId },
        { type: "text-start", id: "text" },
        { type: "text-delta", id: "text", delta: replacement.content },
        { type: "text-end", id: "text" },
        { type: "finish", finishReason },
      ]);
    },
    async reconnectToStream() { return null; },
  };
  return { client, requests, turnId: () => turnId };
}

for (const reason of ["content-filter", "length", "disconnect"] as const) {
  test(`regeneration ending with ${reason} uses only the settled saved branch`, async () => {
    const server = transport(reason);
    let settle!: (data: { data: unknown[] }) => void;
    let started!: () => void;
    const reconciling = new Promise<void>(resolve => { started = resolve; });
    const session = new ConversationSession(`regenerate-${reason}`, server.client, {
      readHistory: async (_chat, _cursor, turnId) => {
        if (!turnId) return { data: [question, original] };
        assert.equal(turnId, server.turnId());
        started();
        return new Promise(resolve => { settle = resolve; });
      },
    });
    await session.loadHistory();
    const pending = session.regenerate({ messageId: original.clientMessageId });
    await reconciling;
    assert.equal(session.getSnapshot().regenerating, true);
    await assert.rejects(session.send({ id: "next", role: "user", parts: [{ type: "text", text: "Next" }] }, {}), HistoryUnavailableError);
    settle({ data: [question, original] });
    await pending;
    assert.deepEqual(ids(session), ["question", "original"]);
    await session.addNewTurns();
    assert.deepEqual(ids(session), ["question", "original"]);
    assert.equal(session.getSnapshot().regenerating, false);
  });
}

test("a committed replacement removes all of the old branch in the initiating and observing windows", async () => {
  const server = transport("stop");
  const later = stored("later", "user", "Later");
  const laterAnswer = stored("later-answer", "assistant", "Later answer");
  let current = [question, original, later, laterAnswer];
  const readHistory = async (_chat: string, _cursor?: string, turnId?: string) => {
    if (turnId) current = [question, replacement];
    return { data: current };
  };
  const source = new ConversationSession("regenerate-committed", server.client, { readHistory });
  const observer = new ConversationSession(source.id, server.client, { readHistory });
  await source.loadHistory();
  await observer.loadHistory();
  await source.regenerate({ messageId: original.clientMessageId });
  await observer.addNewTurns();
  assert.deepEqual(ids(source), ["question", "replacement"]);
  assert.deepEqual(ids(observer), ids(source));
});

test("failed history reconciliation restores the previous snapshot and blocks new submissions until reload", async () => {
  const server = transport("stop");
  let available = true;
  const session = new ConversationSession("regenerate-unreachable", server.client, {
    readHistory: async (_chat, _cursor, turnId) => {
      if (!available) throw new Error("History unavailable");
      if (turnId) {
        assert.equal(turnId, server.turnId());
        return { data: [question, replacement] };
      }
      return { data: [question, original] };
    },
  });
  await session.loadHistory();
  available = false;
  await assert.rejects(session.regenerate({ messageId: original.clientMessageId }), /History unavailable/);
  assert.deepEqual(ids(session), ["question", "original"]);
  assert.equal(session.getSnapshot().history, "error");
  await assert.rejects(session.send({ id: "next", role: "user", parts: [{ type: "text", text: "Next" }] }, {}), HistoryUnavailableError);
  available = true;
  await session.loadHistory();
  assert.equal(session.getSnapshot().history, "ready");
  assert.deepEqual(ids(session), ["question", "replacement"]);
});

for (const olderFirst of [false, true]) {
  test(`a delayed older page cannot restore a replaced branch (older page resolves ${olderFirst ? "first" : "last"})`, async () => {
    const server = transport("stop");
    let phase: "initial" | "refresh" = "initial";
    let settleOlder!: (value: { data: unknown[] }) => void;
    let settleRecent!: (value: { data: unknown[] }) => void;
    const session = new ConversationSession("replacement-page-race", server.client, {
      readHistory: async (_chat, cursor) => {
        if (cursor) return new Promise(resolve => { settleOlder = resolve; });
        if (phase === "initial") return { data: [question, original], pageInfo: { nextCursor: "older" } };
        return new Promise(resolve => { settleRecent = resolve; });
      },
    });
    await session.loadHistory();
    phase = "refresh";
    const older = session.loadOlder();
    const recent = session.addNewTurns();
    const replaced = { data: [stored("new-question", "user", "New question"), replacement] };
    const obsolete = { data: [stored("old-question", "user", "Old question"), stored("old-answer", "assistant", "Old answer")] };
    if (olderFirst) {
      settleOlder(obsolete);
      await older;
      settleRecent(replaced);
      await recent;
    } else {
      settleRecent(replaced);
      await recent;
      settleOlder(obsolete);
      await older;
    }
    assert.deepEqual(ids(session), ["new-question", "replacement"]);
    assert.equal(session.getSnapshot().loadingOlder, false);
  });
}
