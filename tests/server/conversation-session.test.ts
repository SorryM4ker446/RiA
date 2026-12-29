import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { join } from "node:path";
import { DesktopChatStorage, type ComposerEdit } from "../../electron/chat-storage";
import { createTempDirectory } from "../helpers/temp-directory";
import type { ChatTransport, UIMessage, UIMessageChunk } from "ai";
import type { HistorySource } from "@/features/chat/conversation-session";
import { encodeMediaMessage } from "@/lib/media/message-codec";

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

/** The real database and edit ordering, with IPC calls counted at the bridge. */
function desktopComposer(t: TestContext) {
  const { root, remove } = createTempDirectory("ria-composer-");
  const file = join(root, "chat-storage.db");
  const store = new DesktopChatStorage(file);
  const previous = window;
  const calls = { sync: 0, edits: 0 };
  const native = {
    getItem(key: string) { calls.sync++; return store.getItem(key); },
    keys(prefix: string) { calls.sync++; return store.keys(prefix); },
    compareAndSet(input: unknown) { calls.sync++; return store.compareAndSet(input); },
    edit(input: ComposerEdit) { calls.edits++; return store.edit(1, input); },
    flushEdits(ticket: string) { calls.sync++; return store.flushEdits(1, ticket); },
  };
  (globalThis as { window?: unknown }).window = { riaDesktop: { chatStorage: native } };
  const server = service(answer("Delivered"));
  const open = (id = "editor") => {
    const session = new ConversationSession(id, server.transport, { history: "ready" });
    session.hydrate();
    return session;
  };
  t.after(() => { (globalThis as { window?: unknown }).window = previous; store.close(); remove(); });
  return { store, calls, open, file, server };
}

test("desktop input, attachment changes and clearing hand off immediately and survive closing before a reply", async t => {
  const { open, store, calls, file } = desktopComposer(t);
  const previous = JSON.stringify({ text: "legacy", updatedAt: Date.now(), attachments: [] });
  store.setItem("private-ai.chat.draft.editor", previous);
  const session = open();
  assert.equal(session.getSnapshot().draft.text, "legacy");
  const writes = t.mock.method(store, "compareAndSet");
  const before = calls.sync;
  for (const text of ["输入", "", "new"]) session.setDraft({ text, attachments: [] });
  session.setDraft(draft => ({ ...draft, attachments: [{ type: "file", mediaType: "image/png", url: "/image" }] }));
  assert.equal(session.getSnapshot().draft.text, "new");
  assert.equal(calls.sync, before);
  assert.equal(calls.edits, 4);
  store.close();
  assert.equal(writes.mock.callCount(), 1);
  const reopened = new DesktopChatStorage(file);
  try {
    assert.equal(JSON.parse(reopened.getItem("ria.chat.draft.editor")!).attachments[0].url, "/image");
    assert.equal(reopened.getItem("private-ai.chat.draft.editor"), null);
  } finally { reopened.close(); }
  await settle();
  assert.equal(session.getSnapshot().draftStorageError, undefined);
});

test("an unacknowledged edit is retired atomically and typing before submission replaces only its own source", async t => {
  const { open, store } = desktopComposer(t);
  const session = open();
  session.setDraft({ text: "outgoing", attachments: [] });
  const { draft, release } = session.takeDraftForSubmission();
  session.setDraft({ text: "next", attachments: [] });
  const key = "ria.chat.draft.editor";
  session.flushEdits();
  const duringLock = open().getSnapshot();
  assert.equal(duringLock.draft.text, "next");
  assert.deepEqual(duringLock.queue.map(item => [item.text, item.held]), [["outgoing", "failed"]]);
  const message = userMessage(draft.text);
  assert.equal(await session.send(message, {}, { draft, sourceDraft: release, onStarted: () => {
    assert.equal(open().getSnapshot().draft.text, "next");
    assert.equal(open().getSnapshot().queue[0].id, message.id);
    release?.();
  } }), "saved");
  session.setDraft({ text: "next edited", attachments: [] });
  assert.ok(session.queueDraft());
  await settle();
  assert.equal(store.getItem(key), null);
  assert.deepEqual(open().getSnapshot().queue.map(item => item.text), ["next edited"]);
});

test("a conflicting draft survives creation or lock wait, and reservation failure leaves the field intact", t => {
  const { open, store } = desktopComposer(t);
  const local = open(), remote = open();
  remote.setDraft({ text: "winner", attachments: [] });
  remote.flushEdits();
  local.setDraft({ text: "local", attachments: [] });
  local.flushEdits();
  const unavailable = t.mock.method(store, "compareAndSet", () => false);
  assert.throws(() => local.takeDraftForSubmission());
  assert.equal(local.getSnapshot().draft.text, "local");
  unavailable.mock.restore();
  local.takeDraftForSubmission();
  const restart = open().getSnapshot();
  assert.equal(restart.draft.text, "winner");
  assert.deepEqual(restart.queue.map(item => [item.held, item.text]), [["failed", "local"]]);
  local.setDraft({ text: "second", attachments: [] });
  local.flushEdits();
  assert.deepEqual(open().getSnapshot().queue.map(item => item.text), ["second", "local"]);
  local.setDraft({ text: "second edited", attachments: [] });
  local.flushEdits();
  assert.deepEqual(open().getSnapshot().queue.map(item => item.text), ["second edited", "local"]);
  const peer = open();
  const discarded = peer.getSnapshot().queue[0].id;
  assert.ok(peer.discardFailedEdit(discarded));
  local.setDraft({ text: "more", attachments: [] });
  local.flushEdits();
  assert.deepEqual(open().getSnapshot().queue.map(item => item.text), ["more", "local"]);
  assert.notEqual(open().getSnapshot().queue[0].id, discarded);
  local.setDraft({ text: "", attachments: [] });
  local.flushEdits();
  assert.equal(local.getSnapshot().draftStorageError, false);
  assert.deepEqual(open().getSnapshot().queue.map(item => item.text), ["local"]);
  assert.equal(open().getSnapshot().draft.text, "winner");
});

test("a new-chat conflict cannot automatically transfer the other window's text", t => {
  const { open } = desktopComposer(t);
  const a = open(DRAFT_CHAT), b = open(DRAFT_CHAT);
  b.setDraft({ text: "external", attachments: [] });
  b.flushEdits();
  a.setDraft({ text: "here", attachments: [] });
  const destination = open();
  if (a.leaveComposer()) a.moveDraftTo(destination);
  assert.equal(destination.hasDraft, false);
  const restored = open(DRAFT_CHAT).getSnapshot();
  assert.equal(restored.draft.text, "external");
  assert.deepEqual(restored.queue.map(item => item.text), ["here"]);
});

for (const first of [true, false]) {
  test(`a ${first ? "first" : "same-chat"} conversion retry leaves a newer draft from another window in place`, async t => {
    const { settleConversionDraft } = await import("@/features/chat/use-tools");
    const { open } = desktopComposer(t);
    const source = first ? open(DRAFT_CHAT) : open();
    const target = first ? open() : source;
    const file = (filename: string) => ({ type: "file" as const, filename, mediaType: "application/pdf", url: "/api/media/" + crypto.randomUUID() });
    const done = file("converted.pdf"), failed = file("retry.pdf");
    const submitted = { text: "", attachments: [done, failed] };
    source.setDraft(submitted);
    source.flushEdits();
    const operation = await source.beginDirect("conversion", async () => target);
    try {
      // The destination was already hydrated before the other window wrote to storage.
      const other = open();
      const newer = { text: "Next question", attachments: [file("other.pdf")] };
      other.setDraft(newer);
      other.flushEdits();
      const retry = settleConversionDraft(source, target, submitted, [done], true);
      source.flushEdits();
      const reopened = open().getSnapshot();
      assert.equal(reopened.draft.text, newer.text);
      assert.deepEqual(reopened.draft.attachments, newer.attachments);
      assert.deepEqual(source.getSnapshot().draft.attachments, [failed]);
      if (first) {
        assert.equal(retry, undefined);
        assert.deepEqual(reopened.queue, []);
        assert.deepEqual(open(DRAFT_CHAT).getSnapshot().draft.attachments, [failed]);
      } else {
        assert.equal(retry, source.getSnapshot().draft);
        assert.deepEqual(reopened.queue.map(item => [item.held, item.attachments]), [["failed", [failed]]]);
      }
    } finally { operation.finish(); }
  });
}

test("a stale clear never licenses a later write and a conflicting draft is kept separately on leave", async t => {
  const { open, store } = desktopComposer(t);
  const owner = open();
  owner.setDraft({ text: "original", attachments: [] });
  owner.flushEdits();
  const other = open();
  other.setDraft({ text: "external", attachments: [] });
  other.flushEdits();
  owner.setDraft({ text: "", attachments: [] });
  store.flushEdits();
  owner.setDraft({ text: "local", attachments: [] });
  owner.flushEdits();
  assert.equal(owner.getSnapshot().draftStorageError, "conflict");
  assert.equal(owner.getSnapshot().draft.text, "local");
  owner.leaveComposer();
  await settle();
  const reopened = open().getSnapshot();
  assert.equal(reopened.draft.text, "external");
  assert.deepEqual(reopened.queue.map(item => [item.text, item.held]), [["local", "failed"]]);
  assert.equal(owner.getSnapshot().draft.text, "external");
  owner.setDraft({ text: "editing the refreshed version", attachments: [] });
  owner.flushEdits();
  assert.equal(open().getSnapshot().draft.text, "editing the refreshed version");
});

for (const separate of [false, true]) test(`leaving retries a failed clear of only this window's version (separate=${separate})`, t => {
  const { open, store } = desktopComposer(t);
  const owner = open();
  if (separate) {
    const peer = open();
    peer.setDraft({ text: "external", attachments: [] });
    peer.flushEdits();
  }
  owner.setDraft({ text: "", attachments: [{ type: "file", mediaType: "image/png", url: "/last" }] });
  owner.flushEdits();
  const unavailable = t.mock.method(store, "applyEdit", () => { throw new Error("temporarily unavailable"); });
  owner.setDraft({ text: "", attachments: [] });
  owner.flushEdits();
  assert.equal(owner.getSnapshot().draftStorageError, true);
  unavailable.mock.restore();
  const blocked = t.mock.method(store, "compareAndSet", () => { throw new Error("temporarily unavailable"); });
  assert.equal(owner.leaveComposer(), false);
  assert.equal(owner.hasDraft, false);
  assert.equal(owner.getSnapshot().draftStorageError, true);
  blocked.mock.restore();
  owner.leaveComposer();
  assert.equal(owner.getSnapshot().draftStorageError, false);
  const reopened = open().getSnapshot();
  assert.deepEqual(reopened.draft.attachments, []);
  assert.equal(reopened.draft.text, separate ? "external" : "");
  assert.deepEqual(reopened.queue, []);
});

for (const separate of [false, true]) test(`a clear that failed before leaving never deletes a newer version (separate=${separate})`, t => {
  const { open, store } = desktopComposer(t);
  const owner = open();
  if (separate) {
    const writer = open();
    writer.setDraft({ text: "winner", attachments: [] });
    writer.flushEdits();
  }
  owner.setDraft({ text: "first", attachments: [] });
  owner.flushEdits();
  const peer = open();
  const unavailable = t.mock.method(store, "applyEdit", () => { throw new Error("temporarily unavailable"); });
  owner.setDraft({ text: "", attachments: [] });
  owner.flushEdits();
  unavailable.mock.restore();
  if (separate) {
    const copy = peer.getSnapshot().queue[0];
    peer.updateFailedEdit(copy, { ...copy, text: "external" }, () => assert.fail());
  } else peer.setDraft({ text: "external", attachments: [] });
  peer.flushEdits();
  assert.equal(owner.leaveComposer(), false);
  const reopened = open().getSnapshot();
  assert.equal(reopened.draft.text, separate ? "winner" : "external");
  assert.deepEqual(reopened.queue.map(item => item.text), separate ? ["external"] : []);
});

test("a failed desktop batch keeps the last committed predecessor and ignores delayed acknowledgements", async t => {
  const { open, store } = desktopComposer(t);
  const session = open();
  session.setDraft({ text: "saved", attachments: [] });
  store.flushEdits();
  session.setDraft({ text: "x".repeat(2621441), attachments: [] });
  session.flushEdits();
  assert.equal(session.getSnapshot().draftStorageError, true);
  assert.equal(open().getSnapshot().draft.text, "saved");
  session.setDraft({ text: "shorter", attachments: [] });
  session.flushEdits();
  await settle();
  assert.equal(session.getSnapshot().draftStorageError, false);
  assert.equal(open().getSnapshot().draft.text, "shorter");
});

test("editing a refused send never rewrites another window's version or loses an unrelated queue", async t => {
  const { open, calls, server } = desktopComposer(t);
  const session = open();
  const draft = { text: "first", attachments: [] };
  assert.ok(session.recoverDraftToQueue("rejected", draft));
  const other = open();
  assert.ok(open("other").setQueue(() => [{ ...draft, id: "unrelated" }]));
  const before = calls.sync;
  const edit = (owner: Session, text: string, failed: (copyId?: string) => void = () => assert.fail()) => {
    const item = owner.getSnapshot().queue[0];
    owner.updateFailedEdit(item, { ...item, text }, failed);
  };
  edit(session, "second");
  edit(session, "third");
  assert.equal(calls.sync, before);
  session.flushEdits();
  let conflict: string | undefined;
  edit(other, "foreign edit", id => { conflict = id; });
  other.leaveComposer();
  assert.ok(conflict);
  assert.deepEqual(open().getSnapshot().queue.map(item => [item.id, item.text]), [[conflict, "foreign edit"], ["rejected", "third"]]);
  assert.ok(other.discardFailedEdit(conflict));
  assert.equal(open("other").getSnapshot().queue[0].id, "unrelated");
  const queued = session.getSnapshot().queue[0];
  assert.equal(await session.send(userMessage(queued.text), {}, { queued, shouldStart: () => false }), "superseded");
  assert.equal(server.requests.length, 0);
  edit(session, "before cancel");
  assert.ok(session.setQueue(() => []));
  await settle();
  assert.deepEqual(open().getSnapshot().queue, []);
});

test("leaving a refused edit after a temporary storage failure persists the latest version", t => {
  const { open, store } = desktopComposer(t);
  const session = open();
  assert.ok(session.recoverDraftToQueue("rejected", { text: "first", attachments: [] }));
  const original = session.getSnapshot().queue[0];
  const failure = t.mock.method(store, "applyEdit", () => { throw new Error("temporarily unavailable"); });
  const report = t.mock.fn();
  session.updateFailedEdit(original, { ...original, text: "last" }, report);
  session.flushEdits();
  assert.equal(report.mock.callCount(), 1);
  failure.mock.restore();
  session.leaveComposer();
  assert.deepEqual(open().getSnapshot().queue.map(item => item.text), ["last"]);
});

test("discarding an edit before its conflict receipt never re-creates it or removes the winner", t => {
  const { open } = desktopComposer(t);
  const a = open();
  assert.ok(a.recoverDraftToQueue("rejected", { text: "first", attachments: [] }));
  const b = open();
  for (const [session, text] of [[b, "winner"], [a, "discard"]] as const) {
    const original = session.getSnapshot().queue[0];
    session.updateFailedEdit(original, { ...original, text }, () => assert.fail());
    if (session === b) b.flushEdits();
  }
  assert.ok(a.discardFailedEdit("rejected"));
  assert.deepEqual(open().getSnapshot().queue.map(item => item.text), ["winner"]);
});

test("uploads keep their session across eviction, but removal revokes late writes", () => {
  const server = service(answer("unused"));
  const ids = Array.from({ length: 10 }, (_, i) => "upload-owner-" + i);
  const visit = (id: string) => {
    const { session } = sessionFor(id, () => new ConversationSession(id, server.transport));
    openSession(id);
    return session;
  };
  try {
    const origin = visit(ids[0]);
    const release = origin.holdUpload();
    ids.slice(1).forEach(visit);
    assert.equal(visit(ids[0]), origin);
    origin.setDraft({ text: "latest", attachments: [] });
    release();
    forgetSession(ids[0]);
    const reopened = visit(ids[0]);
    reopened.setDraft({ text: "new owner", attachments: [] });
    origin.setDraft({ text: "late", attachments: [] });
    assert.equal(JSON.parse(storage.get("ria.chat.draft." + origin.id)!).text, "new owner");
  } finally { ids.forEach(forgetSession); openSession(null); }
});

test("a sent message leaves the message box, and a refused one comes back unless something new was written", async () => {
  const ok = service(answer("Hello"));
  const session = new ConversationSession("send-ok", ok.transport, { history: "ready" });
  session.setDraft({ text: "Hi", attachments: [] });
  const taken = session.takeDraft();
  assert.deepEqual(session.getSnapshot().draft, { text: "", attachments: [] });
  assert.equal(await session.send(userMessage(taken.text), {}), "saved");
  assert.deepEqual(texts(session), ["Hi", "Hello"]);

  const refused = new ConversationSession("send-refused", service(() => "refuse").transport, { history: "ready" });
  refused.setDraft({ text: "Lost?", attachments: [] });
  const sent = refused.takeDraft();
  assert.equal(await refused.send(userMessage(sent.text), {}), "refused", "the request failed");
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
    compareAndSet: (changes: { key: string; expected: string | null; value: string | null }[]) => {
      if (changes.some(change => (entries.get(change.key) ?? null) !== change.expected)) return false;
      for (const { key, value } of changes) { if (value === null) entries.delete(key); else entries.set(key, value); }
      return true;
    },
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
  assert.equal(await session.send(message, {}, { onSaved: () => saved++ }), "saved");
  assert.equal(saved, 1);
  assert.deepEqual(texts(session), ["Keep this"]);
  assert.deepEqual(session.getSnapshot().queue, []);
});

for (const saved of [true, false]) test(`an unconfirmed result stays with its exact prompt across edits (saved=${saved})`, async t => {
  const { open } = desktopComposer(t);
  const session = open();
  const original = userMessage("Before");
  const edited = { ...userMessage("After"), id: original.id };
  const preview: UIMessage = {
    id: "preview", role: "assistant", metadata: { unconfirmedResultFor: original.id },
    parts: [{ type: "text", text: "Result before the edit" }],
  };
  session.chat.messages = [original, preview];
  session.setImage(preview.id, "/api/media/generated");
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    if (init.method === "PATCH") return saved ? Response.json({ historyRevision: 2 })
      : Response.json({ error: { message: "Edit refused" } }, { status: 400 });
    return Response.json({ data: [stored(original.id, "user", saved ? "After" : "Before")] });
  });
  const refresh = t.mock.method(session, "addNewTurns");
  const saving = session.saveUserEdit(original, edited, "After", { text: "After", attachments: [] }, { initial: "Before", tailId: original.id });
  if (saved) {
    await saving;
    assert.deepEqual(texts(session), ["After"]);
    assert.deepEqual(session.getSnapshot().images, {});
    // Even without a replacement answer, a refresh must not attach the old result.
    await session.addNewTurns();
    assert.deepEqual(texts(session), ["After"]);
  } else {
    await assert.rejects(saving, /Edit refused/);
    await refresh.mock.calls[0].result;
    assert.deepEqual(texts(session), ["Before", "Result before the edit"]);
    assert.equal(session.getSnapshot().images.preview, "/api/media/generated");
  }
});

for (const committed of [false, true]) test(`a failed edit response preserves the exact edit and rechecks history without resending (committed=${committed})`, async t => {
  const { open, server } = desktopComposer(t);
  const session = open();
  const original = userMessage("Before");
  const edited = { ...userMessage("After"), id: original.id };
  const draft = { text: "  After  ", attachments: [] };
  session.chat.messages = [original];
  let patches = 0;
  const refresh = t.mock.method(session, "addNewTurns");
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    if (init.method === "PATCH") {
      patches++;
      if (committed) throw new TypeError("Connection lost");
      return Response.json({ error: { message: "Unavailable" } }, { status: 503 });
    }
    return Response.json({ data: [stored(original.id, "user", committed ? "After" : "Before")] });
  });
  const saving = session.saveUserEdit(original, edited, "After", draft, { initial: "Before", tailId: original.id });
  session.setDraft({ text: "Next question", attachments: [] });
  await assert.rejects(saving, committed ? /Connection lost/ : /Unavailable/);
  const reopened = open();
  assert.equal(reopened.getSnapshot().draft.text, "Next question");
  assert.deepEqual(reopened.getSnapshot().queue.map(item => [item.text, item.held]), [[draft.text, "failed"]]);
  assert.equal(refresh.mock.callCount(), 1);
  await refresh.mock.calls[0].result;
  assert.deepEqual(texts(session), [committed ? "After" : "Before"]);
  assert.equal(patches, 1);
  assert.equal(server.requests.length, 0);
});

test("a refused continuation restores the pending approval without marking its reply interrupted", async () => {
  const content = encodePersistedAssistantToolMessage({
    type: "assistant-tool-message", text: "Review this change", tools: [{
      toolCallId: "edit", toolName: "editProjectFile", input: {}, state: "approval-requested", approval: { id: "review" },
    }],
  });
  let reads = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const session = new ConversationSession("retained", {
    ...service(answer("unused")).transport,
    async sendMessages() { throw new Error(JSON.stringify({ error: { code: "CONFLICT", details: { approvalRetained: true } } })); },
  }, { readHistory: async () => {
    reads++;
    if (reads === 2) await gate;
    return { data: [stored("ask", "user", "Edit"), stored("answer", "assistant", content)] };
  } });
  await session.loadHistory();
  await session.chat.addToolApprovalResponse({ id: "review", approved: true });
  await settle();
  assert.equal(session.getSnapshot().recoveringApprovalId, session.chat.lastMessage?.id);
  await session.addNewTurns();
  session.follow(true);
  await settle();
  assert.equal(reads, 2);
  release();
  await settle();
  assert.equal(session.getSnapshot().recoveringApprovalId, undefined);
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
  assert.equal(await session.send(message, {}, { onSaved: () => confirmations++ }), saved ? "saved" : "refused");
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
  assert.equal(await session.send(message, {}), "unconfirmed");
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

for (const retry of [false, true]) test(`reopening a queued send prefers its pending record if retiring the original queue entry failed (retry=${retry})`, async () => {
  const id = "queue-retirement-failed-" + retry;
  const queued = { id: "saved-item", text: "Send from the queue once", attachments: [], ...(retry ? { held: "failed" as const } : {}) };
  const serviceSide = service((push, end) => {
    push({ type: "data-submission-saved", data: queued.id, transient: true });
    end();
  });
  const session = new ConversationSession(id, serviceSide.transport, { history: "ready" });
  session.setQueue(() => [queued]);
  const stale = new ConversationSession(id, serviceSide.transport, { history: "ready", readHistory: async () => ({ data: [] }) });
  stale.hydrate();
  const editor = new ConversationSession(id, serviceSide.transport);
  editor.hydrate();
  beforeStorageWrite = key => {
    if (key === "ria.chat.queue") throw new DOMException("Storage unavailable", "QuotaExceededError");
  };
  try {
    await session.send({ ...userMessage(queued.text), id: queued.id }, {}, { queued });
  } finally { beforeStorageWrite = undefined; }

  const original = stale.getSnapshot().queue[0];
  assert.equal(await stale.send({ ...userMessage(original.text), id: original.id }, {}, { queued: original }), "conflict");
  assert.equal(serviceSide.requests.length, 1);
  await editor.editQueued(queued.id);
  assert.equal(editor.hasDraft, false);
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
  assert.equal(await sending, "saved");
  assert.deepEqual(texts(session), ["Question", "Finished"]);
});

async function disconnectedUpdate(t: TestContext, id: string) {
  const target = crypto.randomUUID();
  const question = userMessage("Review the plan");
  const entries = [stored(question.id, "user", "Review the plan")];
  let disconnect!: () => void, attach!: (stream: ReadableStream<UIMessageChunk>) => void;
  let noteNext!: () => void;
  const nextStarted = new Promise<void>(resolve => { noteNext = resolve; });
  const replay = new Promise<ReadableStream<UIMessageChunk>>(resolve => { attach = resolve; });
  let opening!: () => void;
  const reconnecting = new Promise<void>(resolve => { opening = resolve; });
  const session = new ConversationSession(id, {
    async sendMessages({ messages }) {
      return new ReadableStream<UIMessageChunk>({ start(controller) {
        if (messages.at(-1)?.id !== question.id) {
          disconnect = () => controller.close();
          noteNext();
          return;
        }
        controller.enqueue({ type: "data-submission-saved", data: question.id, transient: true });
        controller.enqueue({ type: "data-turn-steering", data: { target, open: true, records: [] }, transient: true });
        disconnect = () => controller.error(new TypeError("Failed to fetch"));
      } });
    },
    async reconnectToStream() { opening(); return replay; },
  }, { history: "ready", readHistory: async () => ({ data: entries }) });
  session.hydrate();
  const ready = new Promise<void>(resolve => {
    const off = session.subscribe(() => { if (session.getSnapshot().steering?.open) { off(); resolve(); } });
  });
  const sending = session.send(question, {});
  await ready;
  let finish!: (response: Response) => void;
  const response = new Promise<Response>(resolve => { finish = resolve; });
  let update!: { id: string; text: string };
  t.mock.method(globalThis, "fetch", (_url: unknown, init: RequestInit) => {
    update = JSON.parse(String(init.body));
    return response;
  });
  session.setDraft({ text: "Keep the originals", attachments: [] });
  const posting = session.steer(target, session.getSnapshot().draft);
  assert.ok(session.getSnapshot().sendingUpdate);
  disconnect();
  assert.equal(await sending, "saved");
  const record = { id: update.id, text: update.text, state: "applied" as const, started: [] };
  return { session, entries, posting, finish, attach, reconnecting, target, record, nextStarted, disconnect: () => disconnect() };
}

for (const edit of [false, true]) {
  test(`an update confirmed before the reconnect replays its receipt ${edit ? "preserves a new draft" : "clears the original draft"}`, async t => {
    const { session, posting, finish, attach, reconnecting, target, record } = await disconnectedUpdate(t, "update-reconnect-" + edit);
    const resume = session.chat.resumeStream();
    await reconnecting;
    if (edit) session.setDraft({ text: "Later question", attachments: [] });
    const data = { target, open: true, records: [record] };
    finish(Response.json({ data }));
    await posting;
    attach(new ReadableStream<UIMessageChunk>({ start(controller) {
      controller.enqueue({ type: "data-turn-steering", data, transient: true });
      controller.close();
    } }));
    await resume;
    assert.equal(session.getSnapshot().steering?.records[0].id, record.id);
    assert.equal(session.getSnapshot().draft.text, edit ? "Later question" : "");
    assert.equal(session.getSnapshot().sendingUpdate, false);
  });
}

test("saved update history confirms a draft when both live receipts were lost", async t => {
  const { session, entries, posting, finish, record } = await disconnectedUpdate(t, "update-history");
  finish(new Response(null, { status: 503 }));
  await posting;
  assert.ok(session.getSnapshot().updateError);
  const reply = (id: string) => stored("reply", "assistant", encodePersistedAssistantToolMessage({
    type: "assistant-tool-message", text: "Report", tools: [], steering: [{ ...record, id }],
  }));
  entries.push(reply(crypto.randomUUID()));
  await session.addNewTurns();
  assert.equal(session.getSnapshot().draft.text, record.text);
  entries[1] = reply(record.id);
  await session.addNewTurns();
  assert.equal(session.getSnapshot().draft.text, "");
  assert.equal(session.getSnapshot().updateError, false);
});

async function liveQueue(t: TestContext, id: string, target = crypto.randomUUID()) {
  let emit!: (chunk: UIMessageChunk) => void, finish!: () => void;
  const { transport } = service((push, end) => { emit = push; finish = end; });
  const session = new ConversationSession(id, transport, { history: "ready" });
  session.hydrate();
  let sending = session.chat.sendMessage(userMessage("Review the plan"));
  const publish = async (records: { id: string; text: string }[] = []) => {
    const data = { target, open: true, records: records.map(item => ({ ...item, state: "received", started: [] })) };
    const received = new Promise<void>(resolve => {
      const off = session.subscribe(() => { if (session.getSnapshot().steering === data) { off(); resolve(); } });
    });
    emit({ type: "data-turn-steering", data, transient: true });
    await received;
  };
  const end = () => { finish(); return sending; };
  const reconnect = async () => {
    let opened!: () => void;
    const ready = new Promise<void>(resolve => { opened = resolve; });
    transport.reconnectToStream = async () => new ReadableStream<UIMessageChunk>({ start(controller) {
      emit = chunk => controller.enqueue(chunk);
      finish = () => controller.close();
      opened();
    } });
    sending = session.chat.resumeStream();
    await ready;
    await publish();
  };
  t.after(async () => { if (session.getSnapshot().steering?.open) await end(); });
  await publish();
  return { session, publish, target, end, reconnect };
}

test("a disconnected direct update is held across refresh and retired by its replayed receipt", async t => {
  const { session, target, finish, posting, record } = await disconnectedUpdate(t, "direct-update-refresh");
  assert.equal(session.getSnapshot().sendingUpdate, false);
  assert.ok(session.isUnconfirmedUpdate(session.getSnapshot().draft));
  assert.equal(session.queueDraft(), false);
  assert.throws(() => session.takeDraftForSubmission(), HistoryUnavailableError);
  session.dispose();
  const { session: reopened, publish } = await liveQueue(t, session.id, target);
  assert.equal(reopened.getSnapshot().draft.text, record.text);
  assert.ok(reopened.isUnconfirmedUpdate(reopened.getSnapshot().draft));
  assert.ok(reopened.getSnapshot().updateError);
  await publish([{ ...record, id: crypto.randomUUID() }]);
  assert.equal(reopened.getSnapshot().draft.text, record.text);
  await publish([record]);
  assert.equal(reopened.getSnapshot().draft.text, "");
  assert.equal(reopened.getSnapshot().updateError, false);
  finish(new Response(null, { status: 503 }));
  await posting;
  const again = new ConversationSession(session.id, service(answer("unused")).transport);
  again.hydrate();
  assert.equal(again.getSnapshot().draft.text, "");
});

test("a direct update keeps its identity after another turn starts and only clears its own draft", async t => {
  const { session, finish, posting, nextStarted, disconnect } = await disconnectedUpdate(t, "direct-update-next");
  const other = new ConversationSession(session.id, service(answer("unused")).transport);
  other.hydrate();
  const text = other.getSnapshot().draft.text;
  other.setDraft({ text: "Different draft", attachments: [] });
  other.setDraft({ text, attachments: [] });
  const next = session.chat.sendMessage({ text: "Queued question" });
  await nextStarted;
  finish(new Response());
  await posting;
  assert.equal(session.getSnapshot().draft.text, "");
  const fresh = new ConversationSession(session.id, service(answer("unused")).transport);
  fresh.hydrate();
  assert.equal(fresh.getSnapshot().draft.text, text);
  assert.equal(fresh.isUnconfirmedUpdate(fresh.getSnapshot().draft), false);
  disconnect();
  await next;
});

test("desktop direct updates retry the original request after restart and ignore changed drafts", async t => {
  const { open } = desktopComposer(t);
  const { session, target } = await liveQueue(t, "desktop-direct-retry");
  session.setDraft({ text: "Keep originals", attachments: [] });
  const sent: { id: string; target: string; text: string }[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return new Response(null, { status: 503 });
  });
  await session.steer(target, session.getSnapshot().draft);
  const next = await liveQueue(t, session.id);
  await next.session.steer(next.target, next.session.getSnapshot().draft);
  assert.equal(sent.length, 1);
  const retry = await liveQueue(t, session.id, target);
  await retry.session.steer(target, retry.session.getSnapshot().draft);
  assert.deepEqual(sent, [sent[0], sent[0]]);
  retry.session.setDraft({ text: "Later", attachments: [] });
  retry.session.setDraft({ text: sent[0].text, attachments: [] });
  await retry.publish(sent);
  assert.equal(retry.session.getSnapshot().draft.text, sent[0].text);
  assert.ok(!retry.session.getSnapshot().updateError);
  const restored = open(session.id);
  assert.equal(restored.getSnapshot().draft.text, sent[0].text);
  assert.equal(restored.isUnconfirmedUpdate(restored.getSnapshot().draft), false);
});

test("direct updates do not post if their draft receipt cannot be persisted", async t => {
  const { session, target } = await liveQueue(t, "direct-update-storage");
  session.setDraft({ text: "Keep originals", attachments: [] });
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response());
  beforeStorageWrite = key => { if (key.startsWith("ria.chat.draft.")) throw new Error("storage unavailable"); };
  try { await session.steer(target, session.getSnapshot().draft); }
  finally { beforeStorageWrite = undefined; }
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(session.getSnapshot().draft.text, "Keep originals");
  assert.equal(session.getSnapshot().draftStorageError, true);
  assert.equal(session.getSnapshot().updateError, false);
  assert.equal(session.isUnconfirmedUpdate(session.getSnapshot().draft), false);
});

test("a queued update is held on disk before posting and a stream receipt removes only that entry", async t => {
  const { open } = desktopComposer(t);
  const { session, target, publish } = await liveQueue(t, "queued-steering");
  const first = { id: "first", text: "Later", attachments: [] };
  const second = { id: "second", text: "Keep originals", attachments: [] };
  assert.ok(session.setQueue(() => [first, second]));
  session.setDraft({ text: "Independent draft", attachments: [] });
  const draft = session.getSnapshot().draft;
  let complete!: (response: Response) => void;
  const response = new Promise<Response>(resolve => { complete = resolve; });
  let posted!: (data: { id: string; text: string; target: string }) => void;
  const request = new Promise<Parameters<typeof posted>[0]>(resolve => { posted = resolve; });
  const fetch = t.mock.method(globalThis, "fetch", (_url: unknown, init: RequestInit) => {
    posted(JSON.parse(String(init.body)));
    return response;
  });
  const posting = session.steerQueued(target, second);
  assert.equal(session.getSnapshot().sendingQueuedId, second.id);
  assert.equal(await session.steerQueued(target, first), false);
  await session.steer(target, draft);
  const data = await request;
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(data.target, target);
  assert.equal(data.text, second.text);
  const held = { ...second, held: "failed", steeringTarget: target, steeringId: data.id };
  assert.deepEqual(open(session.id).getSnapshot().queue, [first, held]);
  await publish([data]);
  assert.equal(await posting, true, "the stream receipt releases the submission lock before HTTP returns");
  assert.deepEqual(session.getSnapshot().queue, [first]);
  assert.deepEqual(open(session.id).getSnapshot().queue, [first]);
  assert.equal(session.getSnapshot().sendingUpdate, false);
  assert.equal(session.getSnapshot().sendingQueuedId, undefined);
  complete(new Response(null, { status: 503 }));
  await response;
  assert.equal(session.getSnapshot().draft, draft);
  assert.ok(!session.getSnapshot().updateError);
});

test("ending the turn releases an unconfirmed queued update and a late response respects subsequent edits", async t => {
  const { session, target, end } = await liveQueue(t, "queued-steering-disconnected");
  const item = { id: "one", text: "Keep originals", attachments: [] };
  assert.ok(session.setQueue(() => [item]));
  let posted!: () => void, complete!: (response: Response) => void;
  const request = new Promise<void>(resolve => { posted = resolve; });
  const response = new Promise<Response>(resolve => { complete = resolve; });
  t.mock.method(globalThis, "fetch", () => { posted(); return response; });
  const posting = session.steerQueued(target, item);
  await request;
  await end();
  assert.equal(session.getSnapshot().sendingQueuedId, undefined);
  assert.equal(await posting, false);
  assert.equal(session.getSnapshot().queue[0].held, "failed");
  assert.ok(await session.editQueued(item.id));
  assert.equal(session.getSnapshot().draft.text, item.text);
  complete(new Response());
  await response;
  assert.equal(session.getSnapshot().draft.text, item.text);
  assert.deepEqual(session.getSnapshot().queue, []);
});

test("a late confirmation settles a retried queued update with the same request identity", async t => {
  const { session, target, end, reconnect } = await liveQueue(t, "queued-steering-late-receipt");
  const item = { id: "first", text: "Keep originals", attachments: [] };
  assert.ok(session.setQueue(() => [item]));
  const attempts: { id: string; finish: (response: Response) => void }[] = [];
  const signals: (() => void)[] = [];
  const firstPosted = new Promise<void>(resolve => { signals.push(resolve); });
  const retryPosted = new Promise<void>(resolve => { signals.push(resolve); });
  t.mock.method(globalThis, "fetch", (_url: unknown, init: RequestInit) => new Promise<Response>(finish => {
    attempts.push({ id: JSON.parse(String(init.body)).id, finish });
    signals.shift()?.();
  }));
  const original = session.steerQueued(target, item);
  await firstPosted;
  await end();
  assert.equal(await original, false);
  await reconnect();
  const retry = session.steerQueued(target, session.getSnapshot().queue[0]);
  await retryPosted;
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].id, attempts[1].id);
  attempts[0].finish(new Response());
  attempts[1].finish(new Response(null, { status: 503 }));
  assert.equal(await retry, true);
  assert.deepEqual(session.getSnapshot().queue, []);
  await end();
});

test("an unconfirmed queued update survives reload and retries only with its original target and id", async t => {
  const { session, target } = await liveQueue(t, "queued-steering-retry");
  const item = { id: "first", text: "Keep originals", attachments: [] };
  assert.ok(session.setQueue(() => [item]));
  const sent: { target: string; id: string; text: string }[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    if (sent.length === 1) throw new TypeError("disconnected");
    return Response.json({ data: {} });
  });
  assert.equal(await session.steerQueued(target, item), false);
  assert.ok(!session.getSnapshot().updateError);
  const other = await liveQueue(t, session.id);
  const [held] = other.session.getSnapshot().queue;
  assert.equal(held.held, "failed");
  assert.equal(await other.session.steerQueued(other.target, held), false);
  const reopened = await liveQueue(t, session.id, target);
  assert.equal(await reopened.session.steerQueued(target, reopened.session.getSnapshot().queue[0]), true);
  assert.deepEqual(sent, [sent[0], sent[0]]);
  assert.deepEqual(reopened.session.getSnapshot().queue, []);
  assert.equal(await session.steerQueued(target, session.getSnapshot().queue[0]), false);
  assert.equal(sent.length, 2);
});

test("history and replay retire exactly the queued update saved before a restart", async t => {
  const { session, target } = await liveQueue(t, "queued-steering-history");
  const rows = ["first", "second"].map(id => ({ id, text: "Keep originals", attachments: [] }));
  assert.ok(session.setQueue(() => rows));
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  for (const item of rows) assert.equal(await session.steerQueued(target, item), false);
  const reopened = await liveQueue(t, session.id, target);
  const [one, two] = reopened.session.getSnapshot().queue;
  await reopened.publish([{ id: one.steeringId!, text: "Different instruction" }]);
  assert.equal(reopened.session.getSnapshot().queue.length, 2);
  await reopened.publish([{ id: one.steeringId!, text: one.text }]);
  assert.deepEqual(reopened.session.getSnapshot().queue, [two]);
  const reply = stored("reply", "assistant", encodePersistedAssistantToolMessage({
    type: "assistant-tool-message", text: "Report", tools: [],
    steering: [{ id: two.steeringId!, text: two.text, state: "applied", started: [] }],
  }));
  const restored = new ConversationSession(session.id, service(answer("unused")).transport, {
    readHistory: async (_id, cursor) => cursor ? { data: [reply] }
      : { data: [stored("later", "user", "Next task")], pageInfo: { nextCursor: "before-later" } },
  });
  restored.hydrate();
  assert.deepEqual(restored.getSnapshot().queue, [two]);
  await restored.loadHistory();
  assert.deepEqual(restored.getSnapshot().queue, [two]);
  await restored.loadOlder();
  assert.deepEqual(restored.getSnapshot().queue, []);
});

test("a queued update confirmed by a second reader clears both copies without deleting later messages", async t => {
  const { session, target } = await liveQueue(t, "queued-steering-readers");
  const item = { id: "first", text: "Keep originals", attachments: [] };
  assert.ok(session.setQueue(() => [item]));
  let arrived!: () => void, finish!: (response: Response) => void;
  const posted = new Promise<void>(resolve => { arrived = resolve; });
  t.mock.method(globalThis, "fetch", () => new Promise<Response>(resolve => { finish = resolve; arrived(); }));
  const posting = session.steerQueued(target, item);
  await posted;
  const other = await liveQueue(t, session.id, target);
  const [held] = other.session.getSnapshot().queue;
  await other.publish([{ id: held.steeringId!, text: held.text }]);
  const later = { id: "later", text: item.text, attachments: [] };
  assert.ok(other.session.setQueue(queue => [...queue, later]));
  finish(Response.json({ data: {} }));
  assert.equal(await posting, true);
  assert.deepEqual(session.getSnapshot().queue, []);
  const fresh = new ConversationSession(session.id, service(answer("unused")).transport);
  fresh.hydrate();
  assert.deepEqual(fresh.getSnapshot().queue, [later]);
});

test("a queued update rechecks ownership and the live turn after waiting for a submission lock", async t => {
  const { holdSubmissionLock } = await import("@/features/chat/submission-lock");
  const { session, target, end } = await liveQueue(t, "queued-steering-locked");
  const rows = ["removed", "late"].map(id => ({ id, text: id, attachments: [] }));
  assert.ok(session.setQueue(() => rows));
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response());
  const other = new ConversationSession(session.id, service(answer("unused")).transport);
  other.hydrate();
  const unlock = await holdSubmissionLock(session.id, rows[0].id);
  const removed = session.steerQueued(target, rows[0]);
  assert.ok(other.setQueue(queue => queue.slice(1)));
  unlock();
  assert.equal(await removed, false);
  const release = await holdSubmissionLock(session.id, rows[1].id);
  const late = session.steerQueued(target, rows[1]);
  await end();
  release();
  assert.equal(await late, false);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(session.getSnapshot().queue[0].held, "failed");
  assert.ok(await session.editQueued(rows[1].id));
  assert.equal(session.getSnapshot().draft.text, "late");
});

test("only workspace references still present in the message prevent steering", async t => {
  const { session, target } = await liveQueue(t, "queued-steering-references");
  const workspaceReferences = [{ path: "one.txt", kind: "file" as const, grantId: "grant", revision: new Date().toISOString() }];
  const item = { id: "one", text: 'Review @"one.txt"', workspaceReferences, attachments: [] };
  const plain = { ...item, id: "two", text: "Keep originals" };
  assert.ok(session.setQueue(() => [item, plain]));
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response());
  assert.equal(await session.steerQueued(target, item), false);
  assert.equal(await session.steerQueued(target, plain), true);
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(session.getSnapshot().queue, [item]);
});

test("queued updates require valid plain text and durable storage before posting", async t => {
  const { session, target } = await liveQueue(t, "queued-steering-storage");
  const rows = ["  ", "a".repeat(4001), "With image", "Plain"].map((text, i) => ({
    id: String(i), text, attachments: i === 2 ? [{ type: "file" as const, mediaType: "image/png", url: "/image" }] : [],
  }));
  assert.ok(session.setQueue(() => rows));
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response());
  for (const item of rows.slice(0, 3)) assert.equal(await session.steerQueued(target, item), false);
  session.setDraft({ text: rows[1].text, attachments: [] });
  await session.steer(target, session.getSnapshot().draft);
  beforeStorageWrite = key => { if (key === "ria.chat.queue") throw new Error("storage unavailable"); };
  try { assert.equal(await session.steerQueued(target, rows[3]), false); }
  finally { beforeStorageWrite = undefined; }
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(session.getSnapshot().queue, rows);
  const reopened = new ConversationSession(session.id, service(answer("unused")).transport);
  reopened.hydrate();
  assert.deepEqual(reopened.getSnapshot().queue, rows);
  assert.ok(!session.getSnapshot().sendingUpdate);
});

test("a receipted stream ending mid-answer without an error reconciles the saved reply exactly once", async () => {
  const message = userMessage("Question");
  const transport = service((push, end) => {
    push({ type: "data-submission-saved", data: message.id, transient: true });
    push({ type: "start", messageId: "reply" });
    push({ type: "text-start", id: "t" });
    push({ type: "text-delta", id: "t", delta: "Partial" });
    end();
  });
  let reads = 0;
  const session = new ConversationSession("partial-eof", transport.transport, {
    history: "ready",
    isSaved: async () => assert.fail("the receipt already confirmed the submission"),
    readHistory: async () => {
      reads++;
      return { data: [stored(message.id, "user", "Question"), stored("reply", "assistant", "Partial followed by the rest")] };
    },
  });
  assert.equal(await session.send(message, {}), "saved");
  assert.deepEqual(texts(session), ["Question", "Partial followed by the rest"]);
  assert.equal(reads, 1);
  assert.equal(transport.requests.length, 1);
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
  assert.equal(await session.send(message, {}), "saved");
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
  assert.equal(await dropped.send(userMessage("Keep me"), {}), "saved", "not a send to write again");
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
  assert.equal(await sending, "saved");
  assert.deepEqual(texts(session), ["Earlier", "Earlier answer", "Now", "Answer"]);

  const unreadable = new ConversationSession("unreadable", service(answer("x")).transport, { readHistory: async () => { throw new Error("down"); } });
  await assert.rejects(unreadable.send(userMessage("Now"), {}), HistoryUnavailableError);
  assert.equal(unreadable.chat.messages.length, 0, "nothing was sent");
});

test("only the latest history read lands, and a quiet one redraws only what changed", async () => {
  const position = (messageCount: number) => ({ lastMessageAt: "2026-10-03T00:01:00Z", messageCount });
  const replies: Array<(value: { data: unknown[]; readThrough: ReturnType<typeof position> }) => void> = [];
  const session = new ConversationSession("reads", service(answer("x")).transport, { readHistory: () => new Promise(resolve => replies.push(resolve)) });
  const first = session.loadHistory();
  const second = session.loadHistory();
  replies[1]({ data: [stored("new", "user", "Newer read")], readThrough: position(2) });
  await second;
  replies[0]({ data: [stored("old", "user", "Older read")], readThrough: position(1) });
  await first;
  assert.deepEqual(session.getSnapshot().readThrough, position(2));
  assert.deepEqual(texts(session), ["Newer read"], "the older read did not land after the newer one");

  const kept = session.chat.messages[0];
  const quiet = session.loadHistory({ quiet: true });
  replies[2]({ data: [stored("new", "user", "Newer read"), stored("added", "assistant", "Added elsewhere")], readThrough: position(3) });
  await quiet;
  assert.equal(session.chat.messages[0], kept, "an unchanged message is the same object");
  assert.deepEqual(texts(session), ["Newer read", "Added elsewhere"]);
  assert.equal(session.getSnapshot().history, "ready");

  // Something happened in it while the quiet read was out: the read leaves it alone.
  const late = session.loadHistory({ quiet: true });
  session.chat.messages = [...session.chat.messages, userMessage("Typed meanwhile")];
  replies[3]({ data: [stored("new", "user", "Newer read")], readThrough: position(4) });
  await late;
  assert.equal(texts(session).at(-1), "Typed meanwhile");
  assert.deepEqual(session.getSnapshot().readThrough, position(3), "a discarded page cannot move the read receipt");
});

async function cachedHistory() {
  const pages: Array<(page: Awaited<ReturnType<HistorySource>>) => void> = [];
  const session = new ConversationSession("paged", service(answer("unused")).transport, {
    readHistory: () => new Promise(resolve => pages.push(resolve)),
  });
  const prompt = stored("prompt", "user", "Draw a tree");
  const cached = {
    data: [stored("u", "user", "Earlier"), stored("a", "assistant", "Earlier answer"), prompt],
    pageInfo: { nextCursor: "before-u" }, readThrough: { lastMessageAt: "2026-10-03T00:01:00Z", messageCount: 5 },
  };
  const latest = {
    data: [prompt, stored("task", "user", "Scheduled"), stored("reply", "assistant", "Finished")],
    pageInfo: { nextCursor: "before-prompt" }, readThrough: { lastMessageAt: "2026-10-03T00:02:00Z", messageCount: 7 },
  };
  const first = session.loadHistory();
  pages.shift()!(cached);
  await first;
  return { session, pages, cached, latest };
}

test("a quiet refresh joins a page prepended while it was pending and keeps the matching local preview", async () => {
  const { session, pages, cached, latest } = await cachedHistory();
  const preview: UIMessage = { id: "preview", role: "assistant", metadata: { unconfirmedResultFor: "prompt" }, parts: [] };
  session.chat.messages = [...session.chat.messages, preview];
  session.setImage("preview", "/api/media/local");
  const refresh = session.loadHistory({ quiet: true });
  const older = session.loadOlder();
  const assetId = crypto.randomUUID();
  pages[1]({
    data: [stored("video", "assistant", encodeMediaMessage({ type: "video-result", assetId, modelId: "test", text: "Movie" }))],
    pageInfo: { nextCursor: "before-video" },
  });
  await older;
  assert.deepEqual(session.getSnapshot().readThrough, cached.readThrough);
  pages[0](latest);
  await refresh;
  assert.deepEqual(session.chat.messages.map(row => row.id), ["video", "u", "a", "prompt", "preview", "task", "reply"]);
  assert.deepEqual(session.getSnapshot().readThrough, latest.readThrough);
  assert.equal(session.getSnapshot().olderCursor, "before-video");
  assert.equal(session.getSnapshot().videos.video, `/api/media/${assetId}`);
  assert.equal(session.getSnapshot().images.preview, "/api/media/local");
});

test("a late earlier page cannot restore a branch replaced by a quiet refresh", async () => {
  const { session, pages, latest } = await cachedHistory();
  const refresh = session.loadHistory({ quiet: true });
  const older = session.loadOlder();
  pages[0]({ data: latest.data.slice(1), readThrough: latest.readThrough, pageInfo: { nextCursor: "new-branch" } });
  await refresh;
  pages[1]({ data: [stored("old", "user", "Obsolete branch")] });
  await older;
  assert.deepEqual(texts(session), ["Scheduled", "Finished"]);
  assert.deepEqual(session.getSnapshot().readThrough, latest.readThrough);
  assert.equal(session.getSnapshot().olderCursor, "new-branch");
  assert.equal(session.getSnapshot().loadingOlder, false);
});

test("a turn refresh supersedes an in-flight quiet page even when that page arrives first", async () => {
  const { session, pages, cached, latest } = await cachedHistory();
  const refresh = session.loadHistory({ quiet: true });
  const finished = session.addNewTurns();
  pages[0]({
    data: [...cached.data.slice(1), latest.data[1]],
    pageInfo: { nextCursor: "before-a" }, readThrough: { lastMessageAt: "2026-10-03T00:01:30Z", messageCount: 6 },
  });
  await refresh;
  pages[1](latest);
  await finished;
  assert.deepEqual(texts(session), ["Earlier", "Earlier answer", "Draw a tree", "Scheduled", "Finished"]);
  assert.deepEqual(session.getSnapshot().readThrough, latest.readThrough);
});

for (const change of ["edit", "dispose"] as const) test(`a quiet page after a prepend cannot overwrite a session after ${change}`, async () => {
  const { session, pages, cached, latest } = await cachedHistory();
  const refresh = session.loadHistory({ quiet: true });
  const older = session.loadOlder();
  pages[1]({ data: [stored("old", "user", "Oldest")] });
  await older;
  if (change === "edit") {
    session.chat.messages = session.chat.messages.map(row => row.id === "u" ? { ...userMessage("Edited"), id: row.id } : row);
  } else session.dispose();
  const before = session.chat.messages;
  pages[0](latest);
  await refresh;
  assert.equal(session.chat.messages, before);
  assert.deepEqual(session.getSnapshot().readThrough, cached.readThrough);
});

test("a late quiet read preserves the newer transcript's generated assets and pagination cursor", async () => {
  const recent = stored("recent", "user", "Question");
  const earlier = stored("earlier", "user", "Earlier");
  const assetId = crypto.randomUUID();
  const video = stored("video", "assistant", encodeMediaMessage({ type: "video-result", assetId, modelId: "test", text: "Movie" }));
  let release!: () => void, reads = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const session = new ConversationSession("quiet-media", service(answer("unused")).transport, {
    async readHistory(_id, cursor) {
      if (cursor) return { data: [earlier, video], pageInfo: { nextCursor: "before-earlier" } };
      if (reads++) await gate;
      return { data: [recent], pageInfo: { nextCursor: "before-recent" } };
    },
  });
  await session.loadHistory();
  await session.loadOlder();
  const stale = session.loadHistory({ quiet: true });
  assert.equal(session.getSnapshot().olderCursor, "before-earlier");
  const finish = session.holdDirectOperation("image");
  session.chat.messages = [...session.chat.messages, { id: "image", role: "assistant", parts: [] }];
  session.setImage("image", "/api/media/new-image");
  finish();
  release();
  assert.deepEqual(await stale, {});
  const state = session.getSnapshot();
  assert.deepEqual(session.chat.messages.map(row => row.id), ["earlier", "video", "recent", "image"]);
  assert.deepEqual(state.images, { image: "/api/media/new-image" });
  assert.deepEqual(state.videos, { video: `/api/media/${assetId}` });
  assert.equal(state.olderCursor, "before-earlier");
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

test("a reconnected replacement starts cleanly and restores the saved answer on cancellation", async () => {
  const question = stored("question", "user", "Question");
  const old = stored("old", "assistant", "Original");
  let close!: () => void;
  const replay = service((push, end) => {
    close = end;
    push({ type: "data-turn-replacement", data: question.id, transient: true });
    push({ type: "data-turn-identity", data: "replacement-turn", transient: true });
    push({ type: "start", messageId: "replacement" });
    push({ type: "text-start", id: "t" });
    push({ type: "text-delta", id: "t", delta: "New" });
  });
  const session = new ConversationSession("regenerating", {
    ...replay.transport,
    async reconnectToStream() {
      return replay.transport.sendMessages({ chatId: "regenerating", messageId: question.id, messages: [], abortSignal: undefined, trigger: "submit-message" });
    },
  }, { readHistory: async () => ({ data: [question, old] }) });
  await session.loadHistory();
  session.follow(true);
  await settle();
  assert.equal(session.getSnapshot().regenerating, true);
  assert.deepEqual(texts(session), ["Question", "New"]);
  close();
  await settle();
  assert.equal(session.getSnapshot().regenerating, false);
  assert.deepEqual(texts(session), ["Question", "Original"]);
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

test("a stop names the turn it was pressed for, and a late one leaves the next turn reading", async t => {
  const { chatApi } = await import("@/features/chat/api-client");
  const stop = t.mock.method(chatApi, "stopTurn", async () => true);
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
  assert.equal(await session.requestStop(pressed), false, "the stop meant for the first turn");
  assert.equal(stop.mock.callCount(), 0);
  assert.equal(held.turns[1].aborted(), false);
  assert.equal(await session.requestStop(session.turnBinding()), true);
  assert.deepEqual(stop.mock.calls.map(call => call.arguments), [["bound-stop", session.turnBinding()]]);
  held.turns[1].push({ type: "abort" });
  held.turns[1].end();
  await second;
  assert.equal(session.chat.status, "ready");
});

test("external turns completed during a direct operation reconcile once after its placeholder settles", async () => {
  let reads = 0;
  const session = new ConversationSession("busy", service(answer("unused")).transport, {
    history: "ready",
    readHistory: async () => {
      reads++;
      return { data: [stored("prompt", "user", "Scheduled"), stored("reply", "assistant", "Finished elsewhere")] };
    },
  });
  const release = session.holdDirectOperation("compaction");
  await session.addNewTurns();
  await session.addNewTurns();
  assert.equal(reads, 0);
  release();
  await settle();
  assert.equal(reads, 1);
  assert.deepEqual(texts(session), ["Scheduled", "Finished elsewhere"]);
  session.holdDirectOperation("compaction")();
  assert.equal(reads, 1);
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

/** A renderer stand-in with the same all-or-nothing checked write contract as IPC. */
function atomicComposerStore(initial = new Map<string, string>()) {
  const entries = initial;
  let beforeCompare: (() => void) | undefined;
  let unavailable = false;
  const native = {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => { entries.set(key, value); },
    removeItem: (key: string) => { entries.delete(key); },
    keys: (prefix: string) => [...entries.keys()].filter(key => key.startsWith(prefix)),
    compareAndSet(changes: { key: string; expected: string | null; value: string | null }[]) {
      const callback = beforeCompare;
      beforeCompare = undefined;
      callback?.();
      if (changes.some(change => (entries.get(change.key) ?? null) !== change.expected)) return false;
      if (unavailable) throw new Error("storage full or unavailable");
      for (const { key, value } of changes) {
        if (value === null) entries.delete(key); else entries.set(key, value);
      }
      return true;
    },
  };
  const originalWindow = window;
  (globalThis as { window?: unknown }).window = { riaDesktop: { chatStorage: native } };
  return { entries, failWrites(value: boolean) { unavailable = value; }, interleave(callback: () => void) { beforeCompare = callback; },
    restore() { (globalThis as { window?: unknown }).window = originalWindow; } };
}

test("a rejected recovery retains the durable pending message until its destination can commit", async () => {
  const store = atomicComposerStore();
  const id = "failed-recovery", messageId = "old-pending";
  const item = { id: messageId, held: "unconfirmed", text: "Do not lose this message", attachments: [] };
  const key = `ria.chat.submission.${id}/${messageId}`;
  const transport = service(answer("unused")).transport;
  try {
    store.entries.set(key, JSON.stringify(item));
    const open = () => {
      const session = new ConversationSession(id, transport, { isSaved: async () => false, readHistory: async () => ({ data: [] }) });
      session.hydrate();
      return session;
    };
    store.failWrites(true);
    const failed = open();
    await failed.loadHistory();
    assert.deepEqual(failed.getSnapshot().queue, [item]);
    assert.equal(failed.hasDraft, false);
    assert.equal(store.entries.get(key), JSON.stringify(item));
    store.failWrites(false);
    const recovered = open();
    await recovered.loadHistory();
    assert.equal(recovered.getSnapshot().draft.text, item.text);
    assert.equal(store.entries.has(key), false);
    assert.equal(open().getSnapshot().draft.text, item.text);
  } finally { store.restore(); }
});

test("an unavailable store cannot retire a queued message before its edit is durable", async () => {
  const store = atomicComposerStore();
  const transport = service(answer("unused")).transport;
  const id = "failed-queue-edit", item = { id: "queued", text: "Important text", attachments: [] };
  try {
    const open = () => { const session = new ConversationSession(id, transport); session.hydrate(); return session; };
    const first = open();
    assert.equal(first.setQueue(() => [item]), true);
    store.failWrites(true);
    await first.editQueued(item.id);
    assert.deepEqual(open().getSnapshot().queue, [item]);
    assert.equal(first.hasDraft, false);
    store.failWrites(false);
    await first.editQueued(item.id);
    const reopened = open();
    assert.deepEqual(reopened.getSnapshot().queue, []);
    assert.equal(reopened.getSnapshot().draft.text, item.text);
  } finally { store.restore(); }
});

test("a concurrent queue write and a concurrent draft replacement survive another window's mutations", () => {
  const store = atomicComposerStore();
  const transport = service(answer("unused")).transport;
  try {
    const a = new ConversationSession("chat-A", transport), b = new ConversationSession("chat-B", transport);
    const first = { id: "first", text: "First", attachments: [] }, second = { id: "second", text: "Second", attachments: [] };
    store.interleave(() => { assert.equal(b.setQueue(() => [second]), true); });
    assert.equal(a.setQueue(() => [first]), true);
    const reopenedA = new ConversationSession(a.id, transport), reopenedB = new ConversationSession(b.id, transport);
    reopenedA.hydrate(); reopenedB.hydrate();
    assert.deepEqual(reopenedA.getSnapshot().queue, [first]);
    assert.deepEqual(reopenedB.getSnapshot().queue, [second]);

    a.setDraft({ text: "Going out", attachments: [] });
    const { release } = a.takeDraftForSubmission();
    const other = new ConversationSession(a.id, transport);
    store.interleave(() => other.setDraft({ text: "A newer draft", attachments: [] }));
    release?.();
    const reopenedDraft = new ConversationSession(a.id, transport);
    reopenedDraft.hydrate();
    assert.equal(reopenedDraft.getSnapshot().draft.text, "A newer draft");
  } finally { store.restore(); }
});

test("a refused composer submission moves back to its draft before leaving the pending state", async () => {
  const store = atomicComposerStore();
  const transport = service(() => "refuse").transport;
  try {
    const session = new ConversationSession("composer-refusal", transport, { history: "ready" });
    session.setDraft({ text: "Please retain this", attachments: [] });
    const { draft, release } = session.takeDraftForSubmission();
    assert.equal(await session.send(userMessage(draft.text), {}, { draft, sourceDraft: release, recoverRefused: true,
      onStarted: persisted => { assert.equal(persisted, true); assert.equal(store.entries.has("ria.chat.draft.composer-refusal"), false); } }), "refused");
    const reopened = new ConversationSession(session.id, transport);
    reopened.hydrate();
    assert.equal(reopened.getSnapshot().draft.text, draft.text);
    assert.deepEqual(reopened.getSnapshot().queue, []);
  } finally { store.restore(); }
});

test("moving a new draft keeps a distinct existing draft and guards a newly written destination", () => {
  const store = atomicComposerStore();
  const transport = service(answer("unused")).transport;
  try {
    const source = new ConversationSession(DRAFT_CHAT, transport);
    source.setDraft({ text: "Typed before opening", attachments: [] });
    const target = new ConversationSession("existing-chat", transport);
    target.setDraft({ text: "Already in this conversation", attachments: [] });
    assert.equal(source.moveDraftTo(target), true);
    const reopened = new ConversationSession(target.id, transport);
    reopened.hydrate();
    assert.equal(reopened.getSnapshot().draft.text, "Typed before opening");
    assert.equal(reopened.getSnapshot().queue[0]?.text, "Already in this conversation");
    assert.equal(reopened.getSnapshot().queue[0]?.held, "failed");

    source.setDraft({ text: "Still here", attachments: [] });
    const empty = new ConversationSession("empty-chat", transport);
    const other = new ConversationSession(empty.id, transport);
    store.interleave(() => other.setDraft({ text: "Written in another window", attachments: [] }));
    assert.equal(source.moveDraftTo(empty), false);
    const reopenSource = new ConversationSession(DRAFT_CHAT, transport), reopenTarget = new ConversationSession(empty.id, transport);
    reopenSource.hydrate(); reopenTarget.hydrate();
    assert.equal(reopenSource.getSnapshot().draft.text, "Still here");
    assert.equal(reopenTarget.getSnapshot().draft.text, "Written in another window");
  } finally { store.restore(); }
});

test("an unsaved new draft retains its source and every input across a failed transfer and retry", () => {
  const store = atomicComposerStore();
  const transport = service(answer("unused")).transport;
  try {
    const source = new ConversationSession(DRAFT_CHAT, transport);
    const target = new ConversationSession("move-retry", transport);
    const previous = { text: "Previously saved", attachments: [] };
    const latest = {
      text: 'Please review @"notes.md"',
      attachments: [{ type: "file" as const, mediaType: "image/png", url: "/api/media/preview" }],
      workspaceReferences: [{ path: "notes.md", kind: "file" as const, grantId: "work", revision: "2026-11-01T00:00:00Z" }],
    };
    source.setDraft(previous);
    target.setDraft({ text: "Existing text", attachments: [] });
    store.failWrites(true);
    source.setDraft(latest);
    assert.equal(source.moveDraftTo(target), false);
    assert.deepEqual(source.getSnapshot().draft, latest);
    assert.equal(JSON.parse(store.entries.get("ria.chat.draft.:new")!).text, previous.text);
    assert.equal(target.getSnapshot().draft.text, "Existing text");
    store.failWrites(false);
    assert.equal(source.moveDraftTo(target, true), true);
    assert.equal(store.entries.has("ria.chat.draft.:new"), false);
    const reopened = new ConversationSession(target.id, transport);
    reopened.hydrate();
    assert.deepEqual(reopened.getSnapshot().draft, latest);
    assert.equal(reopened.getSnapshot().queue.length, 1);
    assert.equal(reopened.getSnapshot().queue[0].text, "Existing text");
    assert.equal(reopened.getSnapshot().queue[0].held, "failed");
  } finally { store.restore(); }
});

test("a concurrent source update stops a transfer and survives explicit recovery of the other edit", () => {
  const store = atomicComposerStore();
  const transport = service(answer("unused")).transport;
  try {
    const source = new ConversationSession(DRAFT_CHAT, transport);
    const other = new ConversationSession(DRAFT_CHAT, transport);
    const target = new ConversationSession("move-conflict", transport);
    source.setDraft({ text: "Local text", attachments: [] });
    store.interleave(() => other.setDraft({ text: "Remote text", attachments: [] }));
    assert.equal(source.moveDraftTo(target), false);
    assert.equal(target.hasDraft, false);
    assert.equal(store.entries.has("ria.chat.draft.move-conflict"), false);
    assert.equal(source.moveDraftTo(target), false);
    assert.equal(source.moveDraftTo(target, true), true);
    assert.equal(JSON.parse(store.entries.get("ria.chat.draft.:new")!).text, "Remote text");
    assert.equal(JSON.parse(store.entries.get("ria.chat.draft.move-conflict")!).text, "Local text");
  } finally { store.restore(); }
});

test("an editable recovered new-conversation message survives opening the draft anew", async () => {
  const store = atomicComposerStore();
  const transport = service(answer("unused")).transport;
  try {
    const recovered = { id: "older-draft", text: "Recovered draft", attachments: [], held: "failed" as const };
    store.entries.set("ria.chat.queue", JSON.stringify({ [DRAFT_CHAT]: [recovered] }));
    const session = new ConversationSession(DRAFT_CHAT, transport);
    session.hydrate();
    assert.deepEqual(session.getSnapshot().queue, [recovered]);
    await session.editQueued(recovered.id);
    const reopened = new ConversationSession(DRAFT_CHAT, transport);
    reopened.hydrate();
    assert.deepEqual(reopened.getSnapshot().queue, []);
    assert.equal(reopened.getSnapshot().draft.text, recovered.text);
  } finally { store.restore(); }
});

test("the conversation waiting for a submission lock keeps its identity while another sends", async () => {
  const { holdSubmissionLock } = await import("@/features/chat/submission-lock");
  const message = userMessage("Only for the original");
  const a = service(answer("Original reply")), b = service(answer("Other reply"));
  const first = sessionFor("waiting-owner", () => new ConversationSession("waiting-owner", a.transport, { history: "ready" })).session;
  const other = new ConversationSession("other-owner", b.transport, { history: "ready" });
  const release = await holdSubmissionLock(first.id, message.id);
  const pending = first.send(message, {});
  try {
    await settle();
    assert.equal(first.getSnapshot().startingSend, true);
    await assert.rejects(first.send(userMessage("Double submit"), {}), HistoryUnavailableError);
    assert.equal(await other.send(userMessage("Other question"), {}), "saved");
    for (let i = 0; i < 8; i++) {
      const id = "while-waiting-" + i;
      sessionFor(id, () => new ConversationSession(id, b.transport));
      openSession(id);
    }
    assert.equal(first.isDisposed, false);
    assert.equal(first.getSnapshot().startingSend, true);
    assert.deepEqual(a.requests, []);
  } finally { release(); }
  assert.equal(await pending, "saved");
  assert.equal(first.getSnapshot().startingSend, false);
  assert.deepEqual(a.requests, [[{ ...message, metadata: undefined }]]);
  assert.equal(b.requests.length, 1);
  for (let i = 0; i < 8; i++) forgetSession("while-waiting-" + i);
  forgetSession(first.id);
  openSession(null);
});

test("an archived session cannot submit, resume reading or recover into the reopened draft", async () => {
  const id = "archived-draft";
  const server = service(answer("Unexpected"));
  const original = new ConversationSession(id, server.transport, { history: "ready" });
  original.setDraft({ text: "Keep this", attachments: [] });
  original.dispose();
  const reopened = new ConversationSession(id, server.transport, { history: "ready" });
  reopened.hydrate();
  assert.equal(reopened.getSnapshot().draft.text, "Keep this");
  reopened.setDraft({ text: "Edited after reopening", attachments: [] });
  const late = { text: "Earlier input", attachments: [] };
  assert.throws(() => original.takeDraftForSubmission(), HistoryUnavailableError);
  await assert.rejects(original.send(userMessage("Late"), {}), HistoryUnavailableError);
  assert.equal(original.recoverDraft("late", late), false);
  assert.equal(original.recoverDraftToQueue("late", late), false);
  original.follow(true);
  await settle();
  assert.equal(server.reconnects(), 0);
  assert.deepEqual(server.requests, []);
  const after = new ConversationSession(id, server.transport);
  after.hydrate();
  assert.equal(after.getSnapshot().draft.text, "Edited after reopening");
  assert.deepEqual(after.getSnapshot().queue, []);
});

test("a send waiting for its submission lock rechecks whether the session is answering", async () => {
  const { holdSubmissionLock } = await import("@/features/chat/submission-lock");
  const id = "lock-then-answer", message = userMessage("Waiting for the lock");
  let finish!: () => void, begin!: () => void;
  const entered = new Promise<void>(resolve => { begin = resolve; });
  const server = service((_push, end) => { finish = end; begin(); });
  const session = new ConversationSession(id, server.transport, { history: "ready" });
  const unlock = await holdSubmissionLock(id, message.id);
  const waiting = session.send(message, {});
  await settle();
  const answering = session.chat.sendMessage(userMessage("Another turn"));
  await entered;
  unlock();
  try {
    await assert.rejects(waiting, HistoryUnavailableError);
    assert.equal(server.requests.length, 1);
  } finally { finish(); await answering; }
});

test("a queued send cannot resurrect an item deleted by another window during its transfer", async () => {
  const store = atomicComposerStore();
  const server = service(answer("unused"));
  const item = { id: "removed", text: "Do not send", attachments: [] };
  try {
    const sender = new ConversationSession("queue-deletion", server.transport, { history: "ready" });
    sender.setQueue(() => [item]);
    const editor = new ConversationSession(sender.id, server.transport);
    editor.hydrate();
    store.interleave(() => { assert.ok(editor.setQueue(() => [])); });
    assert.equal(await sender.send({ ...userMessage(item.text), id: item.id }, {}, { queued: item }), "conflict");
    const reopened = new ConversationSession(sender.id, server.transport);
    reopened.hydrate();
    assert.deepEqual(sender.getSnapshot().queue, []);
    assert.deepEqual(reopened.getSnapshot().queue, []);
    assert.equal(server.requests.length, 0);
  } finally { store.restore(); }
});

test("a stale queue observer cannot edit, replace or discard a newer version of the same message", async () => {
  const store = atomicComposerStore();
  const server = service(answer("unused"));
  const item = { id: "editable", text: "Original failed question", attachments: [], held: "failed" as const };
  try {
    const open = () => {
      const session = new ConversationSession("queue-edit-version", server.transport, { history: "ready" });
      session.hydrate();
      return session;
    };
    const writer = open();
    assert.ok(writer.setQueue(() => [item]));
    const staleEdit = open(), staleWrite = open(), staleDelete = open(), staleSend = open();
    const latest = { ...item, text: "Latest edit" };
    assert.ok(writer.setQueue(queue => queue.map(entry => entry === item ? latest : entry), undefined, item));
    const obsolete = staleWrite.getSnapshot().queue[0];
    assert.equal(staleWrite.setQueue(queue => queue.map(entry => ({ ...entry, text: "Another stale edit" })), undefined, obsolete), false);
    assert.ok(await staleEdit.editQueued(item.id));
    assert.equal(staleEdit.hasDraft, false);
    assert.ok(staleDelete.setQueue(() => []));
    assert.equal(await staleSend.send({ ...userMessage(item.text), id: item.id }, {}, { queued: staleSend.getSnapshot().queue[0] }), "conflict");
    assert.deepEqual(open().getSnapshot().queue, [latest]);
    assert.equal(server.requests.length, 0);
  } finally { store.restore(); }
});

test("a concurrent queue text update wins over a stale send's transfer", async () => {
  const store = atomicComposerStore();
  const server = service(answer("unused"));
  const item = { id: "queued", text: "Original", attachments: [], held: "failed" as const };
  try {
    const sender = new ConversationSession("queue-update-interleave", server.transport, { history: "ready" });
    sender.setQueue(() => [item]);
    const editor = new ConversationSession(sender.id, server.transport);
    editor.hydrate();
    const old = editor.getSnapshot().queue[0];
    const latest = { ...item, text: "Preserve this edit" };
    store.interleave(() => { assert.ok(editor.setQueue(() => [latest], undefined, old)); });
    assert.equal(await sender.send({ ...userMessage(item.text), id: item.id }, {}, { queued: item }), "conflict");
    const reopened = new ConversationSession(sender.id, server.transport);
    reopened.hydrate();
    assert.deepEqual(reopened.getSnapshot().queue, [latest]);
    assert.deepEqual(sender.getSnapshot().queue, []);
    assert.equal(server.requests.length, 0);
  } finally { store.restore(); }
});

test("a failed pre-request persistence keeps the outgoing draft available without contacting the model", async () => {
  const store = atomicComposerStore();
  const server = service(answer("unused"));
  try {
    const session = new ConversationSession("store-offline-send", server.transport, { history: "ready" });
    session.setDraft({ text: "Original draft", attachments: [] });
    const { draft, release } = session.takeDraftForSubmission();
    const message = userMessage(draft.text);
    store.failWrites(true);
    await assert.rejects(session.send(message, {}, { draft, sourceDraft: release, recoverRefused: true }));
    session.recoverDraft(message.id, draft, release);
    assert.equal(session.getSnapshot().draft.text, draft.text);
    assert.equal(server.requests.length, 0);
    store.failWrites(false);
    const reopened = new ConversationSession(session.id, server.transport);
    reopened.hydrate();
    assert.equal(reopened.getSnapshot().draft.text, draft.text);
    assert.deepEqual(reopened.getSnapshot().queue, []);
  } finally { store.restore(); }
});

test("edited resend refusal stays in its dedicated held queue, including after an unsettled restart", async () => {
  const store = atomicComposerStore();
  try {
    const refused = service(() => "refuse").transport;
    const session = new ConversationSession("edited-refusal", refused, { history: "ready" });
    session.setDraft({ text: "Other composer text", attachments: [] });
    const draft = { text: "Edited question", attachments: [] };
    const message = userMessage(draft.text);
    assert.equal(await session.send(message, {}, { draft, recoverRefused: "queue" }), "refused");
    const reopened = new ConversationSession(session.id, refused);
    reopened.hydrate();
    assert.equal(reopened.getSnapshot().draft.text, "Other composer text");
    const queued = reopened.getSnapshot().queue[0];
    assert.equal(queued.id, message.id);
    assert.equal(queued.held, "failed");
    assert.equal(queued.text, draft.text);

    const offline = async (): Promise<never> => { throw new TypeError("Offline"); };
    const unsettled = new ConversationSession("edited-offline", { ...refused, sendMessages: offline }, { history: "ready", isSaved: offline });
    const interrupted = userMessage(draft.text);
    await unsettled.send(interrupted, {}, { draft, recoverRefused: "queue" });
    const recovering = new ConversationSession(unsettled.id, refused, { isSaved: async () => false, readHistory: async () => ({ data: [] }) });
    recovering.hydrate();
    await recovering.loadHistory();
    assert.equal(recovering.hasDraft, false);
    assert.equal(recovering.getSnapshot().queue[0]?.id, interrupted.id);
    assert.equal(recovering.getSnapshot().queue[0]?.held, "failed");
  } finally { store.restore(); }
});
test("a damaged shared queue preserves evidence while other conversations send and queue", async () => {
  const store = atomicComposerStore(new Map([["ria.chat.queue", "{bad"]]));
  try {
    const server = service(answer("ok"));
    for (const id of ["healthy-one", "healthy-two"]) {
      const session = new ConversationSession(id, server.transport, { history: "ready" });
      session.hydrate();
      await session.send(userMessage("independent"), {});
      assert.ok(session.setQueue(() => [{ id: "later", text: "later", attachments: [] }]));
      const reopened = new ConversationSession(id, server.transport);
      reopened.hydrate();
      assert.equal(reopened.getSnapshot().queue[0]?.text, "later");
    }
    assert.equal(server.requests.length, 2);
    assert.equal(store.entries.get("ria.chat.damaged-queue"), "{bad");
  } finally { store.restore(); }
});

test("rejected long submissions keep every code unit, attachment and reference after reload", async () => {
  const store = atomicComposerStore();
  try {
    for (const size of [60_000, 100_000, 100_001]) {
      const id = "long-" + size;
      const server = service(() => "refuse");
      const session = new ConversationSession(id, server.transport, { history: "ready" });
      const draft = { text: '@"a.txt"' + "文".repeat(size - 10) + "🙂",
        attachments: Array.from({ length: 6 }, (_, i) => ({ type: "file" as const, mediaType: "image/png", url: "/api/media/sample-" + i })),
        workspaceReferences: [{ kind: "file" as const, path: "a.txt", grantId: "g", revision: new Date().toISOString() }] };
      const message = userMessage(draft.text);
      await session.send(message, {}, { draft, recoverRefused: true });
      assert.equal(server.requests[0].at(-1)?.id, message.id);
      const reopened = new ConversationSession(id, server.transport);
      reopened.hydrate();
      assert.equal(reopened.getSnapshot().draft.text.length, size);
      assert.deepEqual(reopened.getSnapshot().draft, draft);
      assert.deepEqual(reopened.getSnapshot().queue, []);
    }
  } finally { store.restore(); }
});

test("a browser queue edit interrupted after the draft write cannot auto-send after reload", async () => {
  const id = "browser-interrupted-edit";
  const item = { id: "edit-me", text: "edit once", attachments: [] };
  const server = service(answer("unused"));
  const open = () => {
    const session = new ConversationSession(id, server.transport, { history: "ready" });
    session.hydrate();
    return session;
  };
  const session = open();
  assert.ok(session.setQueue(() => [item]));
  beforeStorageWrite = key => {
    if (key === "ria.chat.queue" && storage.has("ria.chat.draft." + id)) throw new Error("interrupted");
  };
  try {
    assert.equal(await session.editQueued(item.id), false);
    assert.equal(session.hasDraft, false);
    assert.equal(open().getSnapshot().queue.some(entry => !entry.held), false);
    assert.equal(open().hasDraft, false);
  } finally { beforeStorageWrite = undefined; }
  const reopened = open();
  assert.equal(reopened.getSnapshot().draft.text, item.text);
  assert.deepEqual(reopened.getSnapshot().queue, []);
  assert.equal(server.requests.length, 0);
});

test("a browser draft can be queued once after its removal failed", () => {
  const id = "browser-queue-retry";
  const server = service(answer("unused"));
  const session = new ConversationSession(id, server.transport);
  session.setDraft({ text: "preserve once", attachments: [] });
  const remove = window.localStorage.removeItem;
  window.localStorage.removeItem = key => {
    if (key === "ria.chat.draft." + id) throw new Error("interrupted");
    remove(key);
  };
  try {
    assert.equal(session.queueDraft(), false);
    assert.equal(session.getSnapshot().draft.text, "preserve once");
    const interrupted = new ConversationSession(id, server.transport);
    interrupted.hydrate();
    assert.deepEqual(interrupted.getSnapshot().queue, []);
  } finally { window.localStorage.removeItem = remove; }
  assert.equal(session.queueDraft(), true);
  const reopened = new ConversationSession(id, server.transport);
  reopened.hydrate();
  assert.equal(reopened.hasDraft, false);
  assert.deepEqual(reopened.getSnapshot().queue.map(item => [item.text, item.held]), [["preserve once", undefined]]);
  assert.equal(reopened.getSnapshot().queue[0].queuedMode, "chat");
});

test("malformed attachments are retained for recovery without entering the send queue", () => {
  const id = "broken-attachment";
  const bad = { id: "invalid", text: "bad", attachments: [null] };
  const good = { id: "valid", text: "good", attachments: [] };
  const store = atomicComposerStore(new Map([
    ["ria.chat.queue", JSON.stringify({ [id]: [bad, good] })],
    ["ria.chat.submission." + id + "/invalid", JSON.stringify({ ...bad, held: "unconfirmed" })],
  ]));
  try {
    const session = new ConversationSession(id, service(answer("unused")).transport);
    session.hydrate();
    assert.equal(session.getSnapshot().damagedQueue, true);
    assert.deepEqual(session.getSnapshot().queue, [good]);
    assert.ok(session.setQueue(() => []));
    assert.deepEqual(JSON.parse(store.entries.get("ria.chat.queue")!)[id], [bad]);
    assert.ok(store.entries.has("ria.chat.submission." + id + "/invalid"));
  } finally { store.restore(); }
});

for (const stage of ["hold", "draft", "retire"]) test(`browser queue editing remains recoverable if the ${stage} write fails`, async () => {
  const id = "interrupted-edit-" + stage;
  const item = { id: "queued", text: "keep this once", attachments: [] };
  const server = service(answer("unused"));
  const session = new ConversationSession(id, server.transport);
  assert.ok(session.setQueue(() => [item]));
  let writes = 0;
  beforeStorageWrite = key => {
    if (key === "ria.chat.queue") writes++;
    if ((stage === "hold" && writes === 1) || (stage === "draft" && key === "ria.chat.draft." + id)
      || (stage === "retire" && writes === 2)) throw new Error("write failed");
  };
  try {
    assert.equal(await session.editQueued(item.id), false);
    assert.equal(session.hasDraft, false);
    assert.equal(session.getSnapshot().queue.length, 1);
  } finally { beforeStorageWrite = undefined; }
  assert.ok(await session.editQueued(item.id));
  session.setDraft({ text: "edited after retry", attachments: [] });
  const reopened = new ConversationSession(id, server.transport);
  reopened.hydrate();
  assert.deepEqual(reopened.getSnapshot().queue, []);
  assert.equal(reopened.getSnapshot().draft.text, "edited after retry");
  assert.equal(server.requests.length, 0);
});

test("a damaged browser queue cannot block an independent receipt, even when its backup is occupied", async () => {
  const previous = storage.get("ria.chat.queue");
  storage.set("ria.chat.queue", "[");
  storage.set("ria.chat.damaged-queue", "older");
  const id = "damaged-browser-queue";
  try {
    const message = userMessage("independent");
    const server = service((push, end) => {
      push({ type: "data-submission-saved", data: message.id, transient: true });
      end();
    });
    const session = new ConversationSession(id, server.transport, { history: "ready" });
    session.hydrate();
    assert.equal(session.getSnapshot().damagedQueue, true);
    assert.equal(await session.send(message, {}), "saved");
    assert.equal(storage.has("ria.chat.submission." + id + "/" + message.id), false);
    assert.equal(storage.get("ria.chat.damaged-queue"), "older");
    assert.equal(storage.get("ria.chat.queue"), "[");
    assert.equal(server.requests.length, 1);
  } finally {
    storage.delete("ria.chat.damaged-queue");
    if (previous === undefined) storage.delete("ria.chat.queue");
    else storage.set("ria.chat.queue", previous);
  }
});

for (const action of ["send", "queue"]) test(`a recovered store retires only the saved predecessor of an unsaved draft on ${action}`, async () => {
  const store = atomicComposerStore();
  const server = service(answer("ok"));
  try {
    for (const concurrent of [false, true]) {
      const id = "unsaved-" + action + "-" + concurrent;
      const session = new ConversationSession(id, server.transport, { history: "ready" });
      session.setDraft({ text: "old", attachments: [] });
      store.failWrites(true);
      session.setDraft({ text: "latest", attachments: [] });
      store.failWrites(false);
      if (concurrent) new ConversationSession(id, server.transport).setDraft({ text: "other", attachments: [] });
      if (action === "send") {
        const { draft, release } = session.takeDraftForSubmission();
        await session.send(userMessage(draft.text), {}, { draft, sourceDraft: release });
        assert.deepEqual(server.requests.at(-1)?.at(-1)?.parts, [{ type: "text", text: "latest" }]);
      } else assert.ok(session.queueDraft());
      const reopened = new ConversationSession(id, server.transport);
      reopened.hydrate();
      assert.equal(reopened.getSnapshot().draft.text, concurrent ? "other" : "");
      assert.deepEqual(reopened.getSnapshot().queue.map(item => item.text), action === "queue" ? ["latest"] : []);
    }
  } finally { store.restore(); }
});

for (const replace of [false, true]) test(`discarding an unfinished queue edit retires only its own draft (replaced=${replace})`, async () => {
  const id = "discard-transfer-" + replace;
  const item = { id: "queued", text: "discard", attachments: [] };
  const server = service(answer("unused"));
  const owner = new ConversationSession(id, server.transport);
  assert.ok(owner.setQueue(() => [item]));
  beforeStorageWrite = key => {
    if (key === "ria.chat.queue" && storage.has("ria.chat.draft." + id)) throw new Error("interrupted");
  };
  try { assert.equal(await owner.editQueued(item.id), false); }
  finally { beforeStorageWrite = undefined; }
  if (replace) new ConversationSession(id, server.transport).setDraft({ text: "replacement", attachments: [] });
  assert.ok(owner.setQueue(current => current.filter(entry => entry.id !== item.id)));
  const reopened = new ConversationSession(id, server.transport);
  reopened.hydrate();
  assert.deepEqual(reopened.getSnapshot().queue, []);
  assert.equal(reopened.getSnapshot().draft.text, replace ? "replacement" : "");
});

test("a desktop draft can transfer directly to a receipt alongside a damaged queue", async t => {
  const { open, store } = desktopComposer(t);
  const broken = JSON.stringify({ malformed: { id: "bad", text: "preserve" } });
  store.setItem("ria.chat.queue", broken);
  const session = open("malformed");
  session.setDraft({ text: "send", attachments: [] });
  const { draft, release } = session.takeDraftForSubmission();
  assert.equal(JSON.parse(store.getItem("ria.chat.draft.malformed")!).text, "send");
  assert.equal(await session.send(userMessage(draft.text), {}, { draft, sourceDraft: release }), "saved");
  assert.equal(store.getItem("ria.chat.queue"), broken);
  assert.equal(store.getItem("ria.chat.draft.malformed"), null);
});

test("retiring a new-chat reservation preserves the destination's unreadable queue", async t => {
  const { open, store } = desktopComposer(t);
  const broken = JSON.stringify({ malformed: { id: "bad", text: "preserve" } });
  store.setItem("ria.chat.queue", broken);
  const source = open(DRAFT_CHAT), target = open("malformed");
  source.setDraft({ text: "send", attachments: [] });
  const { draft, release } = source.takeDraftForSubmission();
  assert.equal(await target.send(userMessage(draft.text), {}, { draft, sourceDraft: release }), "saved");
  assert.equal(store.getItem("ria.chat.queue"), broken);
});

test("an unreadable conversation queue is not overwritten when another message is queued", async () => {
  const broken = { id: "bad", text: "preserve" };
  const store = atomicComposerStore(new Map([["ria.chat.queue", JSON.stringify({ malformed: broken })]]));
  try {
    const server = service(answer("ok"));
    const session = new ConversationSession("malformed", server.transport, { history: "ready" });
    session.hydrate();
    assert.equal(session.getSnapshot().damagedQueue, true);
    session.setDraft({ text: "unsent", attachments: [] });
    assert.equal(session.queueDraft(), false);
    assert.equal(session.getSnapshot().draft.text, "unsent");
    const other = new ConversationSession("healthy", server.transport);
    assert.ok(other.setQueue(() => [{ id: "ok", text: "next", attachments: [] }]));
    assert.deepEqual(JSON.parse(store.entries.get("ria.chat.queue")!).malformed, broken);
    const { draft, release } = session.takeDraftForSubmission();
    assert.equal(await session.send(userMessage(draft.text), {}, { draft, sourceDraft: release }), "saved");
    assert.deepEqual(JSON.parse(store.entries.get("ria.chat.queue")!).malformed, broken);
  } finally { store.restore(); }
});

test("a conversation named draft can submit without claiming the legacy new-chat queue", async t => {
  const { open, store, server } = desktopComposer(t);
  const legacy = { id: "recovery", text: "Unbound", attachments: [], held: "failed" as const };
  store.setItem("ria.chat.queue", JSON.stringify({ draft: [legacy] }));
  const source = open(DRAFT_CHAT);
  const named = sessionFor("draft", () => open("draft")).session;
  t.after(() => forgetSession("draft"));
  assert.equal(sessionFor("draft", () => open("draft")).session, named);
  assert.deepEqual(named.getSnapshot().queue, []);
  assert.deepEqual(source.getSnapshot().queue, [legacy]);
  source.setDraft({ text: "New input", attachments: [] });
  named.setDraft({ text: "Named input", attachments: [] });
  const { draft, release } = named.takeDraftForSubmission();
  const reserved = open("draft").getSnapshot();
  assert.equal(reserved.draft.text, "");
  assert.deepEqual(reserved.queue.map(item => item.text), ["Named input"]);
  const message = userMessage(draft.text);
  assert.equal(await named.send(message, {}, { draft, sourceDraft: release, onStarted: () => {
    assert.ok(store.getItem("ria.chat.submission.draft/" + message.id));
    assert.deepEqual(open("draft").getSnapshot().queue.map(item => item.id), [message.id]);
    assert.deepEqual(open(DRAFT_CHAT).getSnapshot().queue, [legacy]);
  } }), "saved");
  assert.equal(server.requests.length, 1);
  assert.equal(store.getItem("ria.chat.submission.draft/" + message.id), null);
  assert.deepEqual(open("draft").getSnapshot().queue, []);
  assert.equal(open(DRAFT_CHAT).getSnapshot().draft.text, "New input");
  source.setDraft({ text: "", attachments: [] });
  source.flushEdits();
  assert.equal(await source.editQueued(legacy.id), true);
  assert.equal(open(DRAFT_CHAT).getSnapshot().draft.text, legacy.text);
  assert.equal(open("draft").hasDraft, false);
});

test("desktop retry edits and imported draft conflicts stay with their own composer", t => {
  const { open, store } = desktopComposer(t);
  const source = open(DRAFT_CHAT), named = open("draft");
  for (const session of [source, named]) {
    session.setDraft({ text: "Current " + session.id, attachments: [] });
    session.flushEdits();
    assert.ok(session.recoverDraftToQueue("same", { text: "Before " + session.id, attachments: [] }));
  }
  const draft = (text: string) => JSON.stringify({ text, attachments: [], updatedAt: Date.now() });
  assert.ok(store.importLegacy("legacy", [
    { key: "ria.chat.draft.:new", value: draft("Earlier unbound") },
    { key: "ria.chat.draft.draft", value: draft("Earlier named") },
  ]));
  for (const session of [source, named]) {
    const item = session.getSnapshot().queue[0];
    session.updateFailedEdit(item, { ...item, text: "After " + session.id }, () => assert.fail("unexpected edit conflict"));
    session.flushEdits();
    assert.deepEqual(open(session.id).getSnapshot().queue.map(entry => entry.text),
      ["After " + session.id, session === source ? "Earlier unbound" : "Earlier named"]);
  }
  assert.ok(named.discardFailedEdit("same"));
  assert.deepEqual(open(named.id).getSnapshot().queue.map(entry => entry.text), ["Earlier named"]);
  assert.deepEqual(open(source.id).getSnapshot().queue.map(entry => entry.text), ["After " + source.id, "Earlier unbound"]);
});

test("a new-chat reservation transfers atomically into a real conversation named draft", async t => {
  const { open, store, server } = desktopComposer(t);
  const source = open(DRAFT_CHAT), named = open("draft");
  named.setDraft({ text: "Keep queued", attachments: [] });
  assert.ok(named.queueDraft());
  source.setDraft({ text: "First question", attachments: [] });
  const { draft, release } = source.takeDraftForSubmission();
  const message = userMessage(draft.text);
  const pending = "ria.chat.submission.draft/" + message.id;
  const before = store.getItem("ria.chat.queue");
  const failed = t.mock.method(store, "compareAndSet", () => false);
  try {
    await assert.rejects(named.send(message, {}, { draft, sourceDraft: release }));
  } finally { failed.mock.restore(); }
  assert.equal(store.getItem("ria.chat.queue"), before);
  assert.equal(store.getItem(pending), null);
  assert.equal(server.requests.length, 0);
  assert.deepEqual(open(DRAFT_CHAT).getSnapshot().queue.map(item => item.text), [draft.text]);
  const writes = t.mock.method(store, "compareAndSet");
  assert.equal(await named.send(message, {}, { draft, sourceDraft: release }), "saved");
  const changes = writes.mock.calls[0].arguments[0] as { key: string }[];
  assert.deepEqual(changes.map(change => change.key).sort(), ["ria.chat.queue", pending]);
  assert.deepEqual(open(DRAFT_CHAT).getSnapshot().queue, []);
  assert.deepEqual(open("draft").getSnapshot().queue.map(item => item.text), ["Keep queued"]);
});
