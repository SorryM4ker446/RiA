import assert from "node:assert/strict";
import { test } from "node:test";
import { runMediaGeneration } from "@/features/chat/use-media-generation";
import { canRegenerateInChat, editRequiresResend, unconfirmedResultFor } from "@/features/chat/page-utils";
import { ConversationSession, DRAFT_CHAT, type HistorySource } from "@/features/chat/conversation-session";
import { encodePersistedAssistantToolMessage } from "@/lib/ai/ui-message";
import type { ChatTransport, UIMessage } from "ai";

function deferred<T = any>() {
  let resolve, reject;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const message = (id, text = id): UIMessage => ({ id, role: "user", parts: [{ type: "text", text }] });
function textOf(message: UIMessage) {
  const part = message.parts[0];
  assert.equal(part.type, "text");
  return part.text;
}
const json = (body) => Response.json(body);

type EnsureActiveChatId = (title: string, shouldActivate?: () => boolean) => Promise<string>;

function setup(t, { initialChatId = "A", ensure, loseReceipts, loseResultLookup, rejectWrite, transport, readHistory }: {
  initialChatId?: string | null; ensure?: EnsureActiveChatId; loseReceipts?: boolean; loseResultLookup?: boolean; rejectWrite?: "user" | "assistant";
  transport?: ChatTransport<UIMessage>; readHistory?: HistorySource;
} = {}) {
  const persisted = [];
  const reloaded = [];
  const initialHistory = deferred();
  function make(id: string) {
    return new ConversationSession(id, transport ?? {} as ChatTransport<UIMessage>, {
      history: id === "A" && !initialChatId ? "idle" : "ready",
      readHistory: async chatId => {
        reloaded.push(chatId);
        return readHistory ? readHistory(chatId) : initialHistory.promise;
      },
    });
  }
  const target = make("A");
  const origin = initialChatId ? target : make(DRAFT_CHAT);
  let active = origin;
  let error: string | null = null;
  const state = {
    get messages() { return active.chat.messages; },
    get assets() { return active.getSnapshot().images; },
    get attachments() { return active.getSnapshot().draft.attachments.map(item => item.filename); },
    get error() { return error; },
    get generating() { return active.getSnapshot().directOperation === "image"; },
  };
  function switchView(chatId, messages) {
    active = !chatId ? origin : chatId === "A" ? target : make(chatId);
    active.chat.messages = messages;
    active.setDraft({ text: "", attachments: [{ type: "file", url: "/api/media/reference", mediaType: "image/png", filename: chatId + "-reference" }] }, { persist: false });
    error = `${chatId}-error`;
  }
  switchView(initialChatId, initialChatId ? [message("A-history")] : []);
  const mediaStarted = deferred();
  const mediaResult = deferred();
  const refreshStarted = deferred();
  let refreshResult = null;
  const refreshOptions = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (String(url) === `/api/image`) {
      mediaStarted.resolve(JSON.parse(options.body));
      return await mediaResult.promise;
    }
    if (loseReceipts && !options.method) {
      const row = persisted.find(entry => url === "/api/conversations/A/messages/" + entry.clientMessageId);
      assert.ok(row);
      if (loseResultLookup && row.role === "assistant") throw new TypeError("Lookup unavailable");
      return json({ data: row });
    }
    assert.match(String(url), /^\/api\/conversations\/A\/messages$/);
    persisted.push({ ...JSON.parse(options.body), chatId: "A" });
    if (rejectWrite === persisted.at(-1).role) return Response.json({ error: { message: "Write refused" } }, { status: 400 });
    if (loseReceipts) throw new TypeError("Receipt lost");
    return json({ data: persisted.at(-1) });
  });
  const options = {
    content: "draw the sea", model: { providerId: "openrouter" as const, modelId: "test-model" },
    uploadParts: origin.getSnapshot().draft.attachments,
    session: origin,
    isVisible: owner => active === owner,
    beginDirect: (operation, title) => origin.beginDirect(operation, async () => {
      if (ensure) assert.equal(await ensure(title, () => active === origin), "A");
      return target;
    }),
    async loadChats(options) {
      refreshOptions.push(options);
      refreshStarted.resolve();
      if (refreshResult) await refreshResult.promise;
    },
    setPageError(change) { error = typeof change === "function" ? change(error) : change; },
  };
  return {
    state, options, target, persisted, reloaded, initialHistory, switchView, mediaStarted, mediaResult, refreshStarted, refreshOptions,
    holdRefresh() { refreshResult = deferred(); return refreshResult; },
    succeed() { mediaResult.resolve(json({ asset: { assetId: "asset-A", relativePath: "A/result.png", mediaType: "image/png", url: "/api/media/asset-A" }, modelId: "test-model" })); },
    fail() { mediaResult.reject(new Error("provider A failed")); },
  };
}

test("retrying approval history keeps an earlier local image while resetting older pages", async t => {
  const page = { data: [] as unknown[], pageInfo: { nextCursor: "older" } };
  let offline = false;
  const run = setup(t, {
    rejectWrite: "assistant",
    transport: {
      async sendMessages() { throw new Error(JSON.stringify({ error: { code: "CONFLICT", details: { approvalRetained: true } } })); },
      async reconnectToStream() { return null; },
    },
    async readHistory() {
      if (offline) throw new TypeError("History unavailable");
      return page;
    },
  });
  run.succeed();
  await runMediaGeneration(run.options);
  const [prompt, result] = run.persisted.map(row => ({ ...row, id: row.clientMessageId }));
  page.data.push(prompt, { id: "edit", role: "user", content: "Edit" }, {
    id: "answer", role: "assistant", content: encodePersistedAssistantToolMessage({
      type: "assistant-tool-message", text: "Review changes", tools: [{
        toolCallId: "change", toolName: "editProjectFile", input: {}, state: "approval-requested", approval: { id: "review" },
      }],
    }),
  });
  await run.target.addNewTurns();
  assert.deepEqual(run.state.messages.map(row => row.id), ["A-history", prompt.id, result.id, "edit", "answer"]);
  offline = true;
  const failed = new Promise<void>(resolve => {
    const off = run.target.subscribe(() => { if (run.target.getSnapshot().history === "error") { off(); resolve(); } });
  });
  await run.target.chat.addToolApprovalResponse({ id: "review", approved: true });
  await failed;
  assert.equal(run.target.getSnapshot().recoveringApprovalId, "answer");
  offline = false;
  run.target.chat.clearError();
  await run.target.loadHistory();
  assert.equal(run.target.getSnapshot().recoveringApprovalId, undefined);
  assert.equal(run.target.getSnapshot().olderCursor, "older");
  assert.deepEqual(run.state.messages.map(row => row.id), [prompt.id, result.id, "edit", "answer"]);
  assert.equal(unconfirmedResultFor(run.state.messages[1]), prompt.id);
  assert.equal(run.state.assets[result.id], "/api/media/asset-A");
  assert.equal(run.persisted.length, 2);
});

for (const change of ["edited", "deleted"]) test(`reloading history drops a local image when its prompt was ${change}`, async t => {
  const run = setup(t, { rejectWrite: "assistant" });
  run.succeed();
  await runMediaGeneration(run.options);
  const [prompt, result] = run.persisted;
  assert.equal(run.state.assets[result.clientMessageId], "/api/media/asset-A");
  const data = change === "edited" ? [{ ...prompt, content: "Revised request" }] : [];
  run.initialHistory.resolve({ data });
  await run.target.loadHistory();
  assert.deepEqual(run.state.messages.map(textOf), data.map(row => row.content));
  assert.deepEqual(run.state.assets, {});
});

test(`image checks committed prompt and result after lost POST receipts without repeating writes`, async t => {
  const run = setup(t, { loseReceipts: true });
  run.succeed();
  await runMediaGeneration(run.options);
  assert.deepEqual(run.persisted.map(row => [row.role, row.status]), [["user", "success"], ["assistant", "success"]]);
  assert.equal(run.state.assets[run.persisted[1].clientMessageId], "/api/media/asset-A");
  assert.equal(unconfirmedResultFor(run.state.messages.at(-1)!), undefined);
  assert.deepEqual(run.state.attachments, []);
});

test(`image keeps its output when both the receipt and lookup fail, then reconciles a late history row`, async t => {
  const run = setup(t, { loseReceipts: true, loseResultLookup: true });
  run.succeed();
  await runMediaGeneration(run.options);
  assert.deepEqual(run.persisted.map(row => [row.role, row.status]), [["user", "success"], ["assistant", "success"]]);
  const [prompt, result] = run.persisted.map(row => ({ ...row, id: row.clientMessageId }));
  assert.match(textOf(run.state.messages.at(-1)!), /生成完成/);
  assert.deepEqual(run.state.attachments, []);
  const history = [prompt];
  run.initialHistory.resolve({ data: history });
  await run.target.addNewTurns();
  assert.equal(unconfirmedResultFor(run.state.messages.at(-1)!), prompt.id);
  assert.equal(run.state.assets[result.id], "/api/media/asset-A");
  history.push(result);
  await run.target.loadHistory({ quiet: true });
  assert.deepEqual(run.state.messages.map(row => row.id), [prompt.id, result.id]);
  assert.equal(unconfirmedResultFor(run.state.messages.at(-1)!), undefined);
  assert.equal(run.state.assets[result.id], "/api/media/asset-A");
  assert.equal(run.persisted.length, 2);
});

test(`image shows a real provider failure even when its error receipt cannot be verified`, async t => {
  const run = setup(t, { loseReceipts: true, loseResultLookup: true });
  run.options.setPageError(null);
  const pending = runMediaGeneration(run.options);
  await run.mediaStarted.promise;
  run.fail();
  await pending;
  assert.deepEqual(run.persisted.map(row => [row.role, row.status]), [["user", "success"], ["assistant", "error"]]);
  assert.match(textOf(run.state.messages.at(-1)!), /生成失败/);
  assert.equal(unconfirmedResultFor(run.state.messages.at(-1)!), run.persisted[0].clientMessageId);
  assert.equal(run.state.error, "provider A failed");
  assert.deepEqual(run.state.assets, {});
  assert.deepEqual(run.state.attachments, ["A-reference"]);
});

for (const changed of [false, true]) test(`failed image generation preserves the ${changed ? "newer" : "original"} draft with its references`, async t => {
  const run = setup(t);
  const draft = { text: "draw the sea", attachments: run.options.uploadParts };
  run.target.setDraft(draft, { persist: false });
  const pending = runMediaGeneration({ ...run.options, draft });
  await run.mediaStarted.promise;
  assert.equal(run.target.getSnapshot().draft.text, "");
  if (changed) run.target.setDraft({ ...draft, text: "next draft" }, { persist: false });
  run.fail();
  assert.equal(await pending, true);
  assert.equal(canRegenerateInChat(run.state.messages.at(-1)!, "chat", run.target.getSnapshot()), false);
  assert.equal(editRequiresResend(run.state.messages, run.persisted[0].clientMessageId, "chat", run.target.getSnapshot()), true);
  assert.deepEqual(run.target.getSnapshot().draft, { ...draft, text: changed ? "next draft" : draft.text });
  assert.deepEqual(run.persisted.map(item => item.role), ["user", "assistant"]);
});

test(`image retains a refused result locally only while the original prompt still owns that turn`, async t => {
  const run = setup(t, { rejectWrite: "assistant" });
  run.succeed();
  await runMediaGeneration(run.options);
  const [prompt, result] = run.persisted;
  assert.equal(unconfirmedResultFor(run.state.messages.at(-1)!), prompt.clientMessageId);
  assert.equal(run.state.assets[result.clientMessageId], "/api/media/asset-A");
  run.initialHistory.resolve({ data: [prompt, { ...result, clientMessageId: "replacement", content: "New answer" }] });
  await run.target.addNewTurns();
  assert.deepEqual(run.state.messages.map(row => row.id), [prompt.clientMessageId, "replacement"]);
  assert.deepEqual(run.state.assets, {});
  assert.equal(run.persisted.length, 2);
});

test(`image removes both placeholders when the prompt is rejected and never starts generation`, async t => {
  const run = setup(t, { rejectWrite: "user" });
  run.succeed();
  assert.equal(await runMediaGeneration(run.options), false);
  assert.deepEqual(run.persisted.map(row => row.role), ["user"]);
  assert.deepEqual(run.state.messages, [message("A-history")]);
  assert.deepEqual(run.state.attachments, ["A-reference"]);
  assert.deepEqual(run.state.assets, {});
});

test("deleting unavailable media clears its empty URL marker and preserves other results", async t => {
  const run = setup(t);
  run.initialHistory.resolve({ data: [
    { id: "picture", role: "assistant", content: "__IMAGE_RESULT__:{broken" },
    { id: "clip", role: "assistant", content: "__VIDEO_RESULT__:{broken" },
  ] });
  await run.target.loadHistory();
  assert.deepEqual(run.state.assets, { picture: "" });
  run.target.removeDeletedMessage("picture");
  assert.deepEqual(run.state.assets, {});
  assert.deepEqual(run.target.getSnapshot().videos, { clip: "" });
  run.target.removeDeletedMessage("clip");
  assert.deepEqual(run.target.getSnapshot().videos, {});
});

test(`image survives a quiet history request that started before generation`, async t => {
  const run = setup(t);
  const stale = run.target.loadHistory({ quiet: true });
  const pending = runMediaGeneration(run.options);
  await run.mediaStarted.promise;
  run.succeed();
  await pending;
  run.initialHistory.resolve({ data: [] });
  await stale;
  const id = run.persisted[1].clientMessageId;
  assert.equal(run.state.messages.at(-1)?.id, id);
  assert.equal(run.state.assets[id], "/api/media/asset-A");
});

test(`image loses permission to save a late result when its owner is removed`, async t => {
  const run = setup(t);
  const pending = runMediaGeneration(run.options);
  await run.mediaStarted.promise;
  run.target.dispose();
  run.succeed();
  await pending;
  assert.deepEqual(run.persisted.map(item => item.role), ["user"]);
  assert.deepEqual(run.state.assets, {});
});

for (const outcome of ["success", "failure"]) {
  test(`image ${outcome} persists to A without modifying B's messages, assets, attachments or error`, async (t) => {
    const run = setup(t);
    const pending = runMediaGeneration(run.options);
    assert.equal(run.state.generating, true);
    assert.equal((await run.mediaStarted.promise).chatId, "A");
    run.switchView("B", [message("B-history"), message("B-draft")]);
    const before = structuredClone(run.state);
    assert.equal(before.generating, false);
    if (outcome === "success") run.succeed(); else run.fail();
    await pending;
    assert.deepEqual(run.state, { ...before, generating: false });
    assert.equal(run.persisted.length, 2);
    assert.ok(run.persisted.every((row) => row.chatId === "A"));
    assert.equal(run.persisted[1].status, outcome === "success" ? "success" : "error");
    assert.deepEqual(run.refreshOptions, [{ silent: true }]);
  });

  test(`image ${outcome} merges the result after A history reload removed the placeholder`, async (t) => {
    const run = setup(t);
    const pending = runMediaGeneration(run.options);
    await run.mediaStarted.promise;
    const user = structuredClone(run.state.messages[1]);
    run.switchView("B", [message("B-history")]);
    run.switchView("A", [message("newly-loaded-history"), user, message("new-message")]);
    if (outcome === "success") run.succeed(); else run.fail();
    await pending;
    assert.deepEqual(run.state.messages.slice(0, 3).map(({ id }) => id), ["newly-loaded-history", user.id, "new-message"]);
    assert.equal(run.state.messages.length, 4);
    assert.equal(run.state.messages[3].id, run.persisted[1].clientMessageId);
    assert.match(textOf(run.state.messages[3]), outcome === "success" ? /生成完成/ : /生成失败/);
    assert.deepEqual(run.state.attachments, ["A-reference"]);
    assert.equal(run.state.error, "A-error");
    assert.equal(Object.keys(run.state.assets).length, outcome === "success" ? 1 : 0);
  });
}

test(`image completion preserves messages added after submission and replaces only its placeholder`, async (t) => {
  const run = setup(t);
  const pending = runMediaGeneration(run.options);
  await run.mediaStarted.promise;
  const assistantId = run.state.messages[2].id;
  run.state.messages.push(message("later-message"));
  run.succeed();
  await pending;
  assert.deepEqual(run.state.messages.map(({ id }) => id), ["A-history", run.persisted[0].clientMessageId, assistantId, "later-message"]);
  assert.equal(run.state.assets[assistantId], "/api/media/asset-A");
  assert.deepEqual(run.state.attachments, []);
});

test(`image cannot clear B attachments after a deferred conversation-list refresh`, async (t) => {
  const run = setup(t);
  const refresh = run.holdRefresh();
  const pending = runMediaGeneration(run.options);
  await run.mediaStarted.promise;
  run.succeed();
  await run.refreshStarted.promise;
  run.switchView("B", [message("B-history")]);
  refresh.resolve();
  await pending;
  assert.deepEqual(run.state.attachments, ["B-reference"]);
  assert.equal(run.state.error, "B-error");
  assert.deepEqual(run.state.messages, [message("B-history")]);
});

test(`image waits for ensureActiveChatId without using the old draft setter`, async (t) => {
  const ensured = deferred();
  let shouldActivate;
  const run = setup(t, { initialChatId: null, ensure: async (_title, guard) => { shouldActivate = guard; return await ensured.promise; } });
  const pending = runMediaGeneration(run.options);
  assert.equal(run.state.generating, true);
  assert.equal(shouldActivate(), true);
  run.switchView("B", [message("B-history")]);
  assert.equal(shouldActivate(), false);
  ensured.resolve("A");
  run.initialHistory.resolve({ data: [] });
  await run.mediaStarted.promise;
  run.succeed();
  await pending;
  assert.deepEqual(run.state.messages, [message("B-history")]);
  assert.equal(run.persisted.length, 2);
  assert.ok(run.persisted.every(({ chatId }) => chatId === "A"));
});

test(`image waits for initial history before publishing a new-chat result`, async (t) => {
  const ensured = deferred();
  const run = setup(t, { initialChatId: null, ensure: async () => await ensured.promise });
  const pending = runMediaGeneration(run.options);
  run.switchView("A", []);
  ensured.resolve("A");
  assert.deepEqual(run.state.messages, []);
  assert.deepEqual(run.persisted, []);
  run.initialHistory.resolve({ data: [] });
  await run.mediaStarted.promise;
  run.succeed();
  await pending;
  assert.deepEqual(run.reloaded, ["A"]);
  assert.equal(run.options.session.hasDraft, false, "the sent reference leaves its source after first-send creation");
  assert.deepEqual(run.state.attachments, ["A-reference"], "a reference chosen in the new session survives");
  assert.equal(run.state.messages.length, 2);
  assert.match(textOf(run.state.messages[1]), /生成完成/);
});

test("ensureActiveChatId failure after switching does not overwrite B's error", async (t) => {
  const ensured = deferred();
  const run = setup(t, { initialChatId: null, ensure: () => ensured.promise });
  const pending = runMediaGeneration(run.options);
  run.switchView("B", [message("B-history")]);
  ensured.reject(new Error("create A failed"));
  await pending;
  assert.equal(run.state.error, "B-error");
  assert.equal(run.state.generating, false);
  assert.deepEqual(run.persisted, []);
});
