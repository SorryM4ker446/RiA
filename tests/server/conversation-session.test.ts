import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatTransport, UIMessage, UIMessageChunk } from "ai";

// The browser's storage, as the session keeps drafts and queues in it.
const storage = new Map<string, string>();
(globalThis as { window?: unknown }).window = {
  localStorage: {
    get length() { return storage.size; },
    key: (index: number) => [...storage.keys()][index] ?? null,
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
    removeItem: (key: string) => { storage.delete(key); },
  },
};

const { ConversationSession, DRAFT_CHAT, HistoryUnavailableError, forgetSession, keepUnchanged, keptSessions, openSession, sessionFor } = await import("@/features/chat/conversation-session");
const { encodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
type Session = InstanceType<typeof ConversationSession>;

/** A service stand-in: each request is answered by the script given, or refused. */
function service(script: (push: (chunk: UIMessageChunk) => void, end: () => void) => void | "refuse") {
  const requests: UIMessage[][] = [];
  let reconnects = 0;
  const transport: ChatTransport<UIMessage> = {
    async sendMessages({ messages, abortSignal }) {
      requests.push(messages);
      let push!: (chunk: UIMessageChunk) => void, end!: () => void;
      const stream = new ReadableStream<UIMessageChunk>({ start(controller) {
        push = chunk => controller.enqueue(chunk);
        end = () => controller.close();
        // Stopping reading ends the request, as it does for the real transport.
        abortSignal?.addEventListener("abort", () => controller.error(new DOMException("Aborted", "AbortError")), { once: true });
      } });
      if (script(chunk => push(chunk), () => end()) === "refuse") throw new Error(JSON.stringify({ error: { code: "VALIDATION_ERROR" } }));
      return stream;
    },
    async reconnectToStream() { reconnects++; return null; },
  };
  return { transport, requests, reconnects: () => reconnects };
}
const answer = (text: string) => (push: (chunk: UIMessageChunk) => void, end: () => void) => {
  push({ type: "start", messageId: `answer-${text}` });
  push({ type: "text-start", id: "t" });
  push({ type: "text-delta", id: "t", delta: text });
  push({ type: "text-end", id: "t" });
  push({ type: "finish" });
  end();
};
const userMessage = (text: string): UIMessage => ({ id: crypto.randomUUID(), role: "user", parts: [{ type: "text", text }] });
const stored = (id: string, role: "user" | "assistant", content: string) => ({ id, clientMessageId: null, role, content, status: "success" as const });
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const texts = (session: Session) => session.chat.messages.map(message => message.parts.map(part => part.type === "text" ? part.text : "").join(""));

test("a sent message leaves the message box, and a refused one comes back unless something new was written", async () => {
  const ok = service(answer("Hello"));
  const session = new ConversationSession("send-ok", ok.transport, { history: "ready" });
  session.setDraft({ text: "Hi", attachments: [] });
  const taken = session.takeDraft();
  assert.deepEqual(session.getSnapshot().draft, { text: "", attachments: [] });
  assert.equal(await session.send(userMessage(taken.text), {}), false);
  assert.deepEqual(texts(session), ["Hi", "Hello"]);

  const refused = new ConversationSession("send-refused", service(() => "refuse").transport, { history: "ready" });
  refused.setDraft({ text: "Lost?", attachments: [] });
  const sent = refused.takeDraft();
  assert.equal(await refused.send(userMessage(sent.text), {}), true, "the request failed");
  assert.deepEqual(texts(refused), []);
  assert.equal(refused.restoreDraft(sent), true);
  assert.equal(refused.getSnapshot().draft.text, "Lost?");
  // Written again meanwhile: what is new stays.
  refused.setDraft({ text: "Newer", attachments: [] });
  assert.equal(refused.restoreDraft(sent), false);
  assert.equal(refused.getSnapshot().draft.text, "Newer");
});

test("a chat-only retry belongs to the restored draft and expires on edit", () => {
  const session = new ConversationSession("retry", service(answer("unused")).transport);
  const original = { text: "Original", attachments: [] };
  assert.equal(session.recoverDraft("first", original), true);
  assert.equal(session.restoredMessageId, "first");
  session.setDraft({ text: "Different", attachments: [] });
  assert.equal(session.restoredMessageId, undefined);
  assert.equal(session.recoverDraft("second", original), false);
  assert.equal(session.restoredMessageId, undefined);
  assert.equal(session.getSnapshot().draft.text, "Different");
  assert.equal(session.getSnapshot().queue[0].held, "failed");
});

test("only a matching receipt confirms a submission, even if the model fails before answering", async () => {
  const message = userMessage("Keep this");
  let saved = 0;
  const transport = service((push, end) => {
    push({ type: "data-context-status", data: { organizing: true }, transient: true });
    for (const data of ["unrelated", message.id, message.id]) push({ type: "data-submission-saved", data, transient: true });
    push({ type: "start", messageId: "empty", messageMetadata: { runId: "failed-run" } });
    push({ type: "start-step" });
    push({ type: "error", errorText: "Provider refused the call" });
    end();
  }).transport;
  const session = new ConversationSession("receipt", transport, { history: "ready" });
  assert.equal(await session.send(message, {}, { onSaved: () => saved++ }), false);
  assert.equal(saved, 1);
  assert.deepEqual(texts(session), ["Keep this"]);
  assert.deepEqual(session.getSnapshot().queue, []);
});

test("a service stop before the first token leaves no empty reply in the next submission", async () => {
  const question = userMessage("First");
  let first = true;
  const server = service((push, end) => {
    if (!first) return answer("Done")(push, end);
    first = false;
    push({ type: "data-submission-saved", data: question.id, transient: true });
    push({ type: "start", messageId: "stopped", messageMetadata: { runId: "run" } });
    push({ type: "abort" });
    end();
  });
  const session = new ConversationSession("service-stop", server.transport, { history: "ready" });
  await session.send(question, {});
  assert.deepEqual(texts(session), ["First"]);
  const next = userMessage("Continue");
  await session.send(next, {});
  assert.deepEqual(server.requests[1].map(item => item.id), [question.id, next.id]);
  assert.deepEqual(texts(session), ["First", "Continue", "Done"]);
});

for (const saved of [true, false]) test(`a disconnected submission is reconciled by id (saved=${saved})`, async () => {
  const message = userMessage("Pending");
  const id = `dropped-${saved}`;
  let confirmations = 0;
  const session = new ConversationSession(id, {
    ...service(answer("unused")).transport,
    async sendMessages() { throw new TypeError("Failed to fetch"); },
  }, { history: "ready", isSaved: async (chatId, messageId) => {
    assert.equal(chatId, id);
    assert.equal(messageId, message.id);
    return saved;
  } });
  assert.equal(await session.send(message, {}, { onSaved: () => confirmations++ }), !saved);
  assert.equal(confirmations, Number(saved));
  assert.deepEqual(texts(session), saved ? ["Pending"] : []);
  assert.deepEqual(session.getSnapshot().queue, []);
});

for (const saved of [true, false]) test(`unknown sends survive a reload without auto-resending (saved=${saved})`, async () => {
  const message = userMessage("Undecided");
  const id = `unknown-${saved}`;
  const offline = async (): Promise<never> => { throw new TypeError("Offline"); };
  const transport = { ...service(answer("unused")).transport, sendMessages: offline };
  const session = new ConversationSession(id, transport, { history: "ready", isSaved: offline });
  assert.equal(await session.send(message, {}), false);
  assert.equal(session.getSnapshot().queue[0]?.held, "unconfirmed");
  const restored = new ConversationSession(id, transport, {
    isSaved: async (_, key) => saved && key === message.id,
    readHistory: async () => ({ data: [stored("before", "user", "Earlier"), ...(saved ? [stored(message.id, "user", "Undecided")] : [])] }),
  });
  restored.hydrate();
  await restored.loadHistory();
  assert.deepEqual(texts(restored), saved ? ["Earlier", "Undecided"] : ["Earlier"]);
  assert.equal(restored.getSnapshot().draft.text, saved ? "" : "Undecided");
  assert.deepEqual(restored.getSnapshot().queue, []);
});

test("independent windows keep each pending submission until its own lookup settles", async () => {
  const id = "shared-window";
  const offline = async (): Promise<never> => { throw new TypeError("Offline"); };
  const transport = { ...service(answer("unused")).transport, sendMessages: offline };
  const windows = [offline, offline, async () => true].map(isSaved => {
    const session = new ConversationSession(id, transport, { history: "ready", isSaved, readHistory: async () => ({ data: [] }) });
    session.hydrate();
    return session;
  });
  const messages = ["Unsaved", "Saved", "Confirmed elsewhere"].map(userMessage);
  for (const [i, session] of windows.entries()) await session.send(messages[i], {});
  const checked: string[] = [];
  const reopened = new ConversationSession(id, transport, {
    isSaved: async (_, key) => { checked.push(key); return key === messages[1].id; },
    readHistory: async () => ({ data: [stored(messages[1].id, "user", "Saved")] }),
  });
  reopened.hydrate();
  await reopened.loadHistory();
  assert.deepEqual(checked.sort(), messages.slice(0, 2).map(message => message.id).sort());
  assert.equal(reopened.getSnapshot().draft.text, "Unsaved");
  assert.deepEqual(reopened.getSnapshot().queue, []);
  const again = new ConversationSession(id, transport);
  again.hydrate();
  assert.deepEqual(again.getSnapshot().queue, []);
});

test("checking a legacy inline submission preserves other queued messages", async () => {
  const id = "legacy-inline";
  const next = { id: "next", text: "Next", attachments: [] };
  storage.set("ria.chat.queue", JSON.stringify({ [id]: [{ ...next, id: "old", held: "unconfirmed" }, next] }));
  const transport = service(answer("unused")).transport;
  const session = new ConversationSession(id, transport, {
    isSaved: async (_, key) => key === "old", readHistory: async () => ({ data: [] }),
  });
  session.hydrate();
  await session.loadHistory();
  const reopened = new ConversationSession(id, transport);
  reopened.hydrate();
  assert.deepEqual(reopened.getSnapshot().queue, [next]);
});

test("a saved submission catches up when the answer finished during the lookup", async () => {
  const message = userMessage("Question");
  let start!: () => void, finish!: (saved: boolean) => void;
  const checking = new Promise<void>(resolve => { start = resolve; });
  const lookup = new Promise<boolean>(resolve => { finish = resolve; });
  const server = service(answer("unused"));
  const session = new ConversationSession("catch-up", {
    ...server.transport, async sendMessages() { throw new TypeError("Disconnected"); },
  }, {
    history: "ready", isSaved: () => { start(); return lookup; },
    readHistory: async () => ({ data: [stored(message.id, "user", "Question"), stored("reply", "assistant", "Complete")] }),
  });
  const sending = session.send(message, {});
  await checking;
  await session.addNewTurns();
  assert.deepEqual(texts(session), ["Question"]);
  finish(true);
  await sending;
  assert.deepEqual(texts(session), ["Question", "Complete"]);
  session.follow(true);
  await settle();
  assert.equal(server.reconnects(), 1);
});

test("a send the service answered has not failed, however its answer was cut short", async () => {
  // The answer starts, then the connection drops (a reload, the network): the message is with the service.
  const cut = service((push, end) => {
    push({ type: "start", messageId: "partial" });
    push({ type: "text-start", id: "t" });
    push({ type: "text-delta", id: "t", delta: "Half an" });
    end();
  });
  const dropped = new ConversationSession("send-cut", {
    ...cut.transport,
    async sendMessages(request) {
      const stream = await cut.transport.sendMessages(request);
      // The stream errors after what was said: as a request cut off part way does.
      const reader = stream.getReader();
      return new ReadableStream<UIMessageChunk>({
        async pull(controller) {
          const next = await reader.read();
          if (next.done) controller.error(new TypeError("Failed to fetch"));
          else controller.enqueue(next.value);
        },
      });
    },
  }, { history: "ready" });
  assert.equal(await dropped.send(userMessage("Keep me"), {}), false, "not a send to write again");
});

test("a send waits for the history, so reading it cannot replace what was sent", async () => {
  let release!: () => void;
  const reading = new Promise<void>(resolve => { release = resolve; });
  const session = new ConversationSession("waits", service(answer("Answer")).transport, {
    readHistory: async () => { await reading; return { data: [stored("u0", "user", "Earlier"), stored("a0", "assistant", "Earlier answer")] }; },
  });
  const sending = session.send(userMessage("Now"), {});
  await settle();
  assert.equal(session.getSnapshot().history, "loading", "an unread history is read first");
  release();
  assert.equal(await sending, false);
  assert.deepEqual(texts(session), ["Earlier", "Earlier answer", "Now", "Answer"]);

  const unreadable = new ConversationSession("unreadable", service(answer("x")).transport, { readHistory: async () => { throw new Error("down"); } });
  await assert.rejects(unreadable.send(userMessage("Now"), {}), HistoryUnavailableError);
  assert.equal(unreadable.chat.messages.length, 0, "nothing was sent");
});

test("only the latest history read lands, and a quiet one redraws only what changed", async () => {
  const replies: Array<(value: { data: unknown[] }) => void> = [];
  const session = new ConversationSession("reads", service(answer("x")).transport, { readHistory: () => new Promise(resolve => replies.push(resolve)) });
  const first = session.loadHistory();
  const second = session.loadHistory();
  replies[1]({ data: [stored("new", "user", "Newer read")] });
  await second;
  replies[0]({ data: [stored("old", "user", "Older read")] });
  await first;
  assert.deepEqual(texts(session), ["Newer read"], "the older read did not land after the newer one");

  const kept = session.chat.messages[0];
  const quiet = session.loadHistory({ quiet: true });
  replies[2]({ data: [stored("new", "user", "Newer read"), stored("added", "assistant", "Added elsewhere")] });
  await quiet;
  assert.equal(session.chat.messages[0], kept, "an unchanged message is the same object");
  assert.deepEqual(texts(session), ["Newer read", "Added elsewhere"]);
  assert.equal(session.getSnapshot().history, "ready");

  // Something happened in it while the quiet read was out: the read leaves it alone.
  const late = session.loadHistory({ quiet: true });
  session.chat.messages = [...session.chat.messages, userMessage("Typed meanwhile")];
  replies[3]({ data: [stored("new", "user", "Newer read")] });
  await late;
  assert.equal(texts(session).at(-1), "Typed meanwhile");
});

test("keepUnchanged gives back the list shown when nothing differs, and keeps unchanged messages", () => {
  const message = (id: string, text: string): UIMessage => ({ id, role: "user", parts: [{ type: "text", text }] });
  const shown = [message("a", "one"), message("b", "two")];
  assert.equal(keepUnchanged(shown, [message("a", "one"), message("b", "two")]), shown);
  const edited = keepUnchanged(shown, [message("a", "one"), message("b", "changed elsewhere")]);
  assert.equal(edited[0], shown[0]);
  assert.notEqual(edited[1], shown[1]);
});

test("a queued notice holds until the turn moves on, and a retry notice for as long as it says", async () => {
  const session = new ConversationSession("notices", service((push, end) => {
    push({ type: "data-turn-status", data: { state: "retrying", attempt: 1, seconds: 0.05 }, transient: true } as UIMessageChunk);
    setTimeout(() => { answer("done")(push, end); }, 200);
  }).transport, { history: "ready" });
  const sending = session.send(userMessage("Q"), {});
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(session.getSnapshot().notice?.state, "retrying");
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(session.getSnapshot().notice, null, "the retry's wait is over");
  await sending;

  const queued = new ConversationSession("queued", service((push, end) => {
    push({ type: "data-turn-status", data: { state: "queued", ahead: 2 }, transient: true } as UIMessageChunk);
    setTimeout(() => { answer("done")(push, end); }, 30);
  }).transport, { history: "ready" });
  const waiting = queued.send(userMessage("Q"), {});
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(queued.getSnapshot().notice, { state: "queued", ahead: 2 });
  await waiting;
  assert.equal(queued.getSnapshot().notice, null, "said until the turn moved on");
});

test("drafts and queues are kept in the browser, so a session made again reads them back", () => {
  const first = new ConversationSession("kept-draft", service(answer("x")).transport);
  first.hydrate();
  first.setDraft({ text: "Half written", attachments: [] });
  first.setQueue(() => [{ id: "q1", text: "Next", attachments: [] }]);
  const again = new ConversationSession("kept-draft", service(answer("x")).transport);
  again.hydrate();
  assert.equal(again.getSnapshot().draft.text, "Half written");
  assert.deepEqual(again.getSnapshot().queue.map(item => item.text), ["Next"]);
  // A draft moved in before it was read back is newer than what was stored; the queue is still read.
  const moved = new ConversationSession("kept-draft", service(answer("x")).transport);
  moved.setDraft({ text: "Moved in", attachments: [] }, { typed: false });
  moved.hydrate();
  assert.equal(moved.getSnapshot().draft.text, "Moved in");
  assert.deepEqual(moved.getSnapshot().queue.map(item => item.text), ["Next"]);
  // Emptied, nothing is kept.
  moved.takeDraft();
  moved.setQueue(() => []);
  const empty = new ConversationSession("kept-draft", service(answer("x")).transport);
  empty.hydrate();
  assert.deepEqual([empty.getSnapshot().draft.text, empty.getSnapshot().queue.length], ["", 0]);
});

test("a session follows a turn it is not already reading, once, and not its own again after it ends", async () => {
  const own = service(answer("Mine"));
  const session = new ConversationSession("follow", own.transport, { history: "ready" });
  await session.send(userMessage("Q"), {});
  // Its own turn just ended while the service is still said to be answering.
  session.follow(true);
  assert.equal(own.reconnects(), 0, "its own turn is not read again");
  session.follow(false);
  // Someone else's turn begins: followed once.
  session.othersTurnStarted();
  session.follow(true);
  session.follow(true);
  await settle();
  assert.equal(own.reconnects(), 1);
});

test("reconnecting names a saved run so its live copy is not appended to its saved answer", async () => {
  const question = stored("question", "user", "Question");
  const report = stored("answer-Report", "assistant", encodePersistedAssistantToolMessage({
    type: "assistant-tool-message", text: "Report", runId: "report-run", tools: [],
  }));
  let entries = [question];
  let seenRunId: string | null = null;
  const replay = service(answer("Report"));
  const session = new ConversationSession("already-saved", {
    ...replay.transport,
    async reconnectToStream({ headers }) {
      seenRunId = new Headers(headers).get("x-ria-seen-run-id");
      if (seenRunId === "report-run") return null;
      return replay.transport.sendMessages({ chatId: "already-saved", messageId: question.id, messages: [], abortSignal: undefined, trigger: "submit-message" });
    },
  }, { readHistory: async () => ({ data: entries }) });
  await session.loadHistory();
  // The report is visible in storage while the live stream is still attachable.
  entries = [question, report];
  session.follow(true);
  await settle();
  assert.equal(seenRunId, "report-run");
  assert.deepEqual(texts(session), ["Question", "Report"]);
});

test("sessions are kept for going back to: answers read in the background up to a bound, others as last seen", async () => {
  const endless = () => service(push => { push({ type: "start", messageId: "m" }); push({ type: "text-start", id: "t" }); push({ type: "text-delta", id: "t", delta: "…" }); });
  const answering: Session[] = [];
  for (const id of ["bg-1", "bg-2", "bg-3"]) {
    const { session } = sessionFor(id, () => new ConversationSession(id, endless().transport, { history: "ready" }));
    openSession(id);
    void session.send(userMessage("Q"), {});
    await settle();
    answering.push(session);
  }
  assert.equal(sessionFor("bg-2", () => { throw new Error("made again"); }).reused, true, "an open one is given back");
  sessionFor("bg-open", () => new ConversationSession("bg-open", service(answer("x")).transport));
  openSession("bg-open");
  const ids = () => keptSessions().map(entry => entry.id);
  assert.ok(!ids().includes("bg-1"), "the one seen longest ago stops being read here");
  assert.ok(ids().includes("bg-2") && ids().includes("bg-3"));
  await settle();
  assert.equal(answering[0].chat.status, "ready", "and was stopped here only");
  // The new conversation's session is never kept.
  assert.notEqual(sessionFor(DRAFT_CHAT, () => new ConversationSession(DRAFT_CHAT, service(answer("x")).transport)).session, sessionFor(DRAFT_CHAT, () => new ConversationSession(DRAFT_CHAT, service(answer("x")).transport)).session);
  // Not answering: six kept as last seen.
  const idle = Array.from({ length: 8 }, (_, index) => `idle-${index}`);
  for (const id of idle) { sessionFor(id, () => new ConversationSession(id, service(answer("x")).transport)); openSession(id); }
  openSession(null);
  assert.deepEqual(ids().filter(id => id.startsWith("idle-")).sort(), idle.slice(2).sort());
  for (const id of [...ids()]) forgetSession(id);
  assert.deepEqual(keptSessions(), []);
});

/** A service whose answers stay open until the test ends them. */
function heldService() {
  const turns: Array<{ messages: UIMessage[]; push: (chunk: UIMessageChunk) => void; end: () => void; aborted: () => boolean }> = [];
  const transport: ChatTransport<UIMessage> = {
    async sendMessages({ messages, abortSignal }) {
      let push!: (chunk: UIMessageChunk) => void, end!: () => void, aborted = false;
      const stream = new ReadableStream<UIMessageChunk>({ start(controller) {
        push = chunk => controller.enqueue(chunk);
        end = () => controller.close();
        abortSignal?.addEventListener("abort", () => { aborted = true; controller.error(new DOMException("Aborted", "AbortError")); }, { once: true });
      } });
      turns.push({ messages, push: chunk => push(chunk), end: () => end(), aborted: () => aborted });
      return stream;
    },
    async reconnectToStream() { return null; },
  };
  return { transport, turns };
}

test("a stop names the turn it was pressed for, and a late one leaves the next turn reading", async () => {
  const held = heldService();
  const session = new ConversationSession("bound-stop", held.transport, { history: "ready" });
  const question = userMessage("First");
  const first = session.send(question, {});
  await settle();
  // The request has a turn identity before any part of the answer arrives.
  const submitted = session.turnBinding();
  assert.match(submitted.turnId ?? "", /^[a-f0-9-]{36}$/);
  assert.equal(submitted.messageId, question.id);
  held.turns[0].push({ type: "data-submission-saved", data: question.id, transient: true });
  held.turns[0].push({ type: "start", messageId: "answer-1", messageMetadata: { runId: "run-1" } });
  await settle();
  const pressed = session.turnBinding();
  assert.deepEqual(pressed, submitted);
  held.turns[0].push({ type: "finish" });
  held.turns[0].end();
  await first;

  // Sent again before the page's own stop for the first turn came round.
  const again = { ...userMessage("Second"), id: question.id };
  const second = session.send(again, {});
  await settle();
  assert.notEqual(session.turnBinding().turnId, pressed.turnId);
  assert.equal(session.stopReading(pressed), false, "the stop meant for the first turn");
  assert.equal(held.turns[1].aborted(), false);
  assert.equal(session.stopReading(session.turnBinding()), true);
  await second;
  assert.equal(held.turns[1].aborted(), true);
});

test("new turns from elsewhere fill an empty conversation, update a message shown here, and never overwrite what happened meanwhile", async () => {
  let entries: unknown[] = [];
  let release: (() => void) | null = null;
  const session = new ConversationSession("from-elsewhere", service(answer("Here")).transport, {
    readHistory: async () => { if (release === null) return { data: entries }; await new Promise<void>(resolve => { release = resolve; }); return { data: entries }; },
  });
  await session.loadHistory();
  assert.deepEqual(texts(session), []);
  // The conversation's first turn was written by a task or another window.
  entries = [stored("u1", "user", "Asked elsewhere"), stored("a1", "assistant", "Waiting for approval")];
  await session.addNewTurns();
  assert.deepEqual(texts(session), ["Asked elsewhere", "Waiting for approval"]);
  const question = session.chat.messages[0];

  // The answer, same id, was carried on in another window.
  entries = [stored("u1", "user", "Asked elsewhere"), stored("a1", "assistant", "Approved and finished")];
  await session.addNewTurns();
  assert.deepEqual(texts(session), ["Asked elsewhere", "Approved and finished"]);
  assert.equal(session.chat.messages[0], question, "an unchanged message stays the same object");

  // A read still out when something happens here lands on nothing.
  release = () => {};
  const late = session.addNewTurns();
  await settle();
  session.chat.messages = [...session.chat.messages, userMessage("Sent here meanwhile")];
  entries = [stored("u1", "user", "Asked elsewhere"), stored("a1", "assistant", "Stale copy")];
  (release as () => void)();
  await late;
  assert.deepEqual(texts(session), ["Asked elsewhere", "Approved and finished", "Sent here meanwhile"]);
});

test("a history read that comes back while an answer is being read leaves the answer alone", async () => {
  const held = heldService();
  let reply!: (value: { data: unknown[] }) => void;
  let reads = 0;
  const session = new ConversationSession("late-read", held.transport, {
    readHistory: () => (++reads === 1 ? Promise.resolve({ data: [stored("u0", "user", "Earlier")] }) : new Promise(resolve => { reply = resolve; })),
  });
  await session.loadHistory();
  const sending = session.send(userMessage("Now"), {});
  await settle();
  held.turns[0].push({ type: "start", messageId: "answer-now" });
  held.turns[0].push({ type: "text-start", id: "t" });
  held.turns[0].push({ type: "text-delta", id: "t", delta: "Half an answer" });
  await settle();
  const reload = session.loadHistory();
  reply({ data: [stored("u0", "user", "Earlier")] });
  await reload;
  assert.deepEqual(texts(session), ["Earlier", "Now", "Half an answer"], "the saved history, older than the answer, did not replace it");
  held.turns[0].push({ type: "text-end", id: "t" });
  held.turns[0].push({ type: "finish" });
  held.turns[0].end();
  await sending;
  assert.deepEqual(texts(session), ["Earlier", "Now", "Half an answer"]);
});

test("a late submission lookup from an evicted session cannot overwrite the reopened conversation's queue", async () => {
  const id = "reopened-queue";
  const message = userMessage("Before eviction");
  const transport = { ...service(answer("unused")).transport, async sendMessages() { throw new TypeError("Failed to fetch"); } };
  let started!: () => void, complete!: (saved: boolean) => void;
  const checking = new Promise<void>(resolve => { started = resolve; });
  const lookup = new Promise<boolean>(resolve => { complete = resolve; });
  const old = new ConversationSession(id, transport, { history: "ready", isSaved: () => { started(); return lookup; } });
  const sending = old.send(message, {});
  await checking;
  old.dispose();

  const reopened = new ConversationSession(id, transport, {
    isSaved: async (_, key) => key === message.id,
    readHistory: async () => ({ data: [stored(message.id, "user", "Before eviction")] }),
  });
  reopened.hydrate();
  assert.equal(reopened.getSnapshot().queue[0]?.held, "unconfirmed");
  await reopened.loadHistory();
  assert.deepEqual(reopened.getSnapshot().queue, []);
  reopened.setQueue(() => [{ id: "next", text: "After reopening", attachments: [] }]);
  complete(true);
  await sending;

  const restored = new ConversationSession(id, transport);
  restored.hydrate();
  assert.deepEqual(restored.getSnapshot().queue, reopened.getSnapshot().queue);
});
