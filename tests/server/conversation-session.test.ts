import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatTransport, UIMessage, UIMessageChunk } from "ai";

// The browser's storage, as the session keeps drafts and queues in it.
const storage = new Map<string, string>();
let beforeStorageWrite: ((key: string) => void) | undefined;
(globalThis as { window?: unknown }).window = {
  localStorage: {
    get length() { return storage.size; },
    key: (index: number) => [...storage.keys()][index] ?? null,
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { beforeStorageWrite?.(key); storage.set(key, value); },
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

test("starting a send keeps the draft recoverable until its pending submission is stored", async () => {
  const transport = service(answer("Delivered")).transport;
  const source = new ConversationSession(DRAFT_CHAT, transport);
  source.setDraft({ text: "First question", attachments: [] });
  const { draft, release } = source.takeDraftForSubmission();
  assert.equal(source.hasDraft, false);
  const whileCreating = new ConversationSession(DRAFT_CHAT, transport);
  whileCreating.hydrate();
  assert.deepEqual(whileCreating.getSnapshot().draft, { ...draft, workspaceReferences: undefined });

  const target = new ConversationSession("first-submission", transport, { history: "ready" });
  const message = userMessage(draft.text);
  await target.send(message, {}, { draft, onStarted: persisted => {
    assert.equal(persisted, true);
    release?.();
    const restored = new ConversationSession(target.id, transport);
    restored.hydrate();
    assert.equal(restored.getSnapshot().queue[0]?.id, message.id);
    const afterTransfer = new ConversationSession(DRAFT_CHAT, transport);
    afterTransfer.hydrate();
    assert.equal(afterTransfer.hasDraft, false);
  } });
});

test("handing off an outgoing draft preserves edits made in another window", () => {
  const transport = service(answer("unused")).transport;
  const source = new ConversationSession("draft-handoff", transport);
  source.setDraft({ text: "Original text", attachments: [] });
  const { release } = source.takeDraftForSubmission();
  const other = new ConversationSession(source.id, transport);
  other.setDraft({ text: "Newer text", attachments: [] });
  release?.();
  const reopened = new ConversationSession(source.id, transport);
  reopened.hydrate();
  assert.equal(reopened.getSnapshot().draft.text, "Newer text");
});

test("desktop keeps drafts, queued messages and unsettled receipts across renderer origins", async () => {
  const entries = new Map<string, string>();
  const native = {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => { entries.set(key, value); },
    removeItem: (key: string) => { entries.delete(key); },
    keys: (prefix: string) => [...entries.keys()].filter(key => key.startsWith(prefix)),
  };
  const originalWindow = window;
  const setRenderer = (port: number) => {
    (globalThis as { window?: unknown }).window = {
      location: { origin: `http://127.0.0.1:${port}` }, riaDesktop: { chatStorage: native },
      get localStorage(): never { throw new Error("desktop chat storage must be independent of the renderer origin"); },
    };
  };
  const id = "desktop-draft";
  const pending = userMessage("Saved before shutdown");
  const queued = { id: "queued", text: "On the queue", attachments: [] };
  let posts = 0;
  const offline = async () => { throw new TypeError("Offline"); };
  const transport = { ...service(answer("unused")).transport, async sendMessages() { posts++; return offline(); } };
  try {
    setRenderer(38551);
    const firstRun = new ConversationSession(id, transport, { history: "ready", isSaved: offline });
    firstRun.setDraft({ text: "Still writing", attachments: [] });
    firstRun.setQueue(() => [queued]);
    await firstRun.send(pending, {});
    const noChat = new ConversationSession(DRAFT_CHAT, transport);
    noChat.setDraft({ text: "Before creating any conversation", attachments: [] });

    setRenderer(49108);
    const nextRun = new ConversationSession(id, transport, {
      isSaved: async (_, messageId) => messageId === pending.id,
      readHistory: async () => ({ data: [stored(pending.id, "user", "Saved before shutdown")] }),
    });
    nextRun.hydrate();
    assert.equal(nextRun.getSnapshot().draft.text, "Still writing");
    assert.deepEqual(nextRun.getSnapshot().queue.map(item => [item.id, item.held]), [[pending.id, "unconfirmed"], [queued.id, undefined]]);
    await nextRun.loadHistory();
    assert.deepEqual(texts(nextRun), ["Saved before shutdown"]);
    assert.deepEqual(nextRun.getSnapshot().queue, [queued]);
    assert.equal(posts, 1);
    const reopenedNoChat = new ConversationSession(DRAFT_CHAT, transport);
    reopenedNoChat.hydrate();
    assert.equal(reopenedNoChat.getSnapshot().draft.text, "Before creating any conversation");
  } finally { (globalThis as { window?: unknown }).window = originalWindow; }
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

test("a refused continuation restores the pending approval without marking its reply interrupted", async () => {
  const content = encodePersistedAssistantToolMessage({
    type: "assistant-tool-message", text: "Review this change", tools: [{
      toolCallId: "edit", toolName: "editProjectFile", input: {}, state: "approval-requested", approval: { id: "review" },
    }],
  });
  let reads = 0;
  const session = new ConversationSession("retained", {
    ...service(answer("unused")).transport,
    async sendMessages() { throw new Error(JSON.stringify({ error: { code: "CONFLICT", details: { approvalRetained: true } } })); },
  }, { readHistory: async () => {
    reads++;
    return { data: [stored("ask", "user", "Edit"), stored("answer", "assistant", content)] };
  } });
  await session.loadHistory();
  await session.chat.addToolApprovalResponse({ id: "review", approved: true });
  await settle();
  assert.equal(reads, 2);
  assert.equal(session.chat.status, "error");
  assert.equal((session.chat.lastMessage?.metadata as { interrupted?: boolean } | undefined)?.interrupted, undefined);
  assert.ok(session.chat.lastMessage?.parts.some(part => "state" in part && part.state === "approval-requested"));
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

test("reconciling in two windows preserves a newer shared draft and restores a refused submission once", async () => {
  const id = "shared-draft";
  const offline = async (): Promise<never> => { throw new TypeError("Offline"); };
  const transport = { ...service(answer("unused")).transport, sendMessages: offline };
  const writer = new ConversationSession(id, transport, { history: "ready", isSaved: offline });
  writer.hydrate();
  const original = userMessage("Original");
  await writer.send(original, {});
  let finish!: (saved: boolean) => void;
  const lookup = new Promise<boolean>(resolve => { finish = resolve; });
  const checkers = Array.from({ length: 2 }, () => {
    const window = new ConversationSession(id, transport, { isSaved: () => lookup, readHistory: async () => ({ data: [] }) });
    window.hydrate();
    return window;
  });
  const checking = checkers.map(window => window.loadHistory());
  writer.setDraft({ text: "Newer text", attachments: [] });
  writer.setQueue(queue => [...queue, { id: "next", text: "Also queued", attachments: [] }]);
  finish(false);
  await Promise.all(checking);
  const reopened = new ConversationSession(id, transport);
  reopened.hydrate();
  assert.equal(reopened.getSnapshot().draft.text, "Newer text");
  assert.deepEqual(reopened.getSnapshot().queue.map(item => item.id), [original.id, "next"]);
  assert.equal(reopened.getSnapshot().queue[0].held, "failed");
  assert.equal(checkers.flatMap(window => window.getSnapshot().queue).filter(item => item.id === original.id).length, 1);
  const editor = checkers.find(window => window.getSnapshot().queue.some(item => item.id === original.id))!;
  await editor.editQueued(original.id);
  assert.equal(editor.getSnapshot().draft.text, "Newer text");
  assert.ok(editor.getSnapshot().queue.some(item => item.id === original.id));
  const afterEdit = new ConversationSession(id, transport);
  afterEdit.hydrate();
  assert.equal(afterEdit.getSnapshot().draft.text, "Newer text");
  assert.deepEqual(afterEdit.getSnapshot().queue.map(item => item.id), [original.id, "next"]);
});

test("another window waits for an in-flight POST even before the server can see it", async () => {
  const id = "unseen-post";
  const message = userMessage("Send once");
  let open!: () => void, contacted!: () => void, close!: () => void;
  const delay = new Promise<void>(resolve => { open = resolve; });
  const requested = new Promise<void>(resolve => { contacted = resolve; });
  const transport: ChatTransport<UIMessage> = {
    async sendMessages() {
      contacted();
      await delay;
      return new ReadableStream<UIMessageChunk>({ start(controller) {
        controller.enqueue({ type: "data-submission-saved", data: message.id, transient: true });
        close = () => { controller.enqueue({ type: "finish", finishReason: "stop" }); controller.close(); };
      } });
    },
    async reconnectToStream() { return null; },
  };
  const sender = new ConversationSession(id, transport, { history: "ready" });
  const sending = sender.send(message, {});
  await requested;
  let checks = 0;
  const other = new ConversationSession(id, transport, {
    isSaved: async () => { checks++; return false; },
    readHistory: async () => ({ data: [stored(message.id, "user", "Send once")] }),
  });
  other.hydrate();
  assert.equal(other.getSnapshot().queue[0]?.id, message.id);
  const reading = other.loadHistory();
  await settle();
  assert.equal(checks, 0);
  assert.equal(other.hasDraft, false);
  open();
  try {
    await reading;
    assert.deepEqual(texts(other), ["Send once"]);
    assert.equal(other.hasDraft, false);
    assert.deepEqual(other.getSnapshot().queue, []);
  } finally { close(); await sending; }
});

test("two windows observing one queued item send it only once under its original identity", async () => {
  const id = "shared-ready-queue";
  const queued = { id: "queued-message", text: "One command", attachments: [] };
  storage.set("ria.chat.queue", JSON.stringify({ [id]: [queued] }));
  const serviceSide = service(answer("Finished"));
  const open = () => {
    const session = new ConversationSession(id, serviceSide.transport, {
      history: "ready", readHistory: async () => ({ data: [stored(queued.id, "user", queued.text)] }),
    });
    session.hydrate();
    return session;
  };
  const a = open(), b = open();
  const send = (session: Session) => {
    const item = session.getSnapshot().queue[0];
    return session.send({ ...userMessage(item.text), id: item.id }, {}, { queued: item });
  };
  await Promise.all([send(a), send(b)]);
  assert.equal(serviceSide.requests.length, 1);
  assert.equal(serviceSide.requests[0].at(-1)?.id, queued.id);
  assert.deepEqual(a.getSnapshot().queue, []);
  assert.deepEqual(b.getSnapshot().queue, []);
  assert.equal(b.hasDraft, false);
});

test("an already saved queue item is held if its pending record cannot be written", async () => {
  const id = "queue-transfer-failed";
  const serviceSide = service(answer("Already sent"));
  const session = new ConversationSession(id, serviceSide.transport, { history: "ready" });
  const queued = { id: "saved-item", text: "Keep the queued text", attachments: [] };
  session.setQueue(() => [queued]);
  beforeStorageWrite = key => {
    if (key === `ria.chat.submission.${id}/${queued.id}`) throw new DOMException("Storage full", "QuotaExceededError");
  };
  try {
    await session.send({ ...userMessage(queued.text), id: queued.id }, {}, { queued });
  } finally { beforeStorageWrite = undefined; }

  assert.equal(serviceSide.requests.length, 0);
  assert.deepEqual(session.getSnapshot().queue, [{ ...queued, held: "failed" }]);
  const reopened = new ConversationSession(id, serviceSide.transport);
  reopened.hydrate();
  assert.deepEqual(reopened.getSnapshot().queue, session.getSnapshot().queue);
});

test("reopening a queued send prefers its pending record if retiring the original queue entry failed", async () => {
  const id = "queue-retirement-failed";
  const queued = { id: "saved-item", text: "Send from the queue once", attachments: [] };
  const serviceSide = service((push, end) => {
    push({ type: "data-submission-saved", data: queued.id, transient: true });
    end();
  });
  const session = new ConversationSession(id, serviceSide.transport, { history: "ready" });
  session.setQueue(() => [queued]);
  beforeStorageWrite = key => {
    if (key === "ria.chat.queue") throw new DOMException("Storage unavailable", "QuotaExceededError");
  };
  try {
    await session.send({ ...userMessage(queued.text), id: queued.id }, {}, { queued });
  } finally { beforeStorageWrite = undefined; }

  const reopened = new ConversationSession(id, serviceSide.transport, {
    isSaved: async (_, checked) => checked === queued.id,
    readHistory: async () => ({ data: [stored(queued.id, "user", queued.text)] }),
  });
  reopened.hydrate();
  assert.deepEqual(reopened.getSnapshot().queue, [{ ...queued, held: "unconfirmed" }]);
  await reopened.loadHistory();
  assert.deepEqual(texts(reopened), [queued.text]);
  assert.deepEqual(reopened.getSnapshot().queue, []);
  assert.equal(serviceSide.requests.length, 1);
  const afterChecking = new ConversationSession(id, serviceSide.transport);
  afterChecking.hydrate();
  assert.deepEqual(afterChecking.getSnapshot().queue, []);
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

test("a receipt followed by a network disconnect still catches up with the saved reply", async () => {
  const message = userMessage("Question");
  let disconnect!: () => void;
  const transport = {
    ...service(answer("unused")).transport,
    async sendMessages() {
      return new ReadableStream<UIMessageChunk>({ start(controller) {
        controller.enqueue({ type: "data-submission-saved", data: message.id, transient: true });
        disconnect = () => controller.error(new TypeError("Failed to fetch"));
      } });
    },
  };
  const session = new ConversationSession("receipted-disconnect", transport, {
    history: "ready",
    isSaved: async () => assert.fail("the receipt already confirmed the submission"),
    readHistory: async () => ({ data: [stored(message.id, "user", "Question"), stored("reply", "assistant", "Finished")] }),
  });
  const sending = session.send(message, {}, { onSaved: () => queueMicrotask(disconnect) });
  assert.equal(await sending, false);
  assert.deepEqual(texts(session), ["Question", "Finished"]);
});

test("a replayed submission receipt recovers the existing reply without another send", async () => {
  const message = userMessage("Question from the previous request");
  const transport = service((push, end) => {
    push({ type: "data-submission-saved", data: message.id, transient: true });
    end();
  });
  const session = new ConversationSession("replayed-receipt", transport.transport, {
    history: "ready",
    isSaved: async () => assert.fail("the receipt already confirmed the submission"),
    readHistory: async () => ({ data: [stored(message.id, "user", "Question from the previous request"), stored("reply", "assistant", "Prior answer")] }),
  });
  assert.equal(await session.send(message, {}), false);
  assert.deepEqual(texts(session), ["Question from the previous request", "Prior answer"]);
  assert.equal(transport.requests.length, 1);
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
