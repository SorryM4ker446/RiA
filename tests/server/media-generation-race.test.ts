import assert from "node:assert/strict";
import { test } from "node:test";
import { runMediaGeneration } from "@/features/chat/use-media-generation";
import { ConversationSession, DRAFT_CHAT } from "@/features/chat/conversation-session";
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

function setup(t, kind: "image" | "video", { initialChatId = "A", ensure, loseReceipts }: {
  initialChatId?: string | null; ensure?: EnsureActiveChatId; loseReceipts?: boolean;
} = {}) {
  const persisted = [];
  const reloaded = [];
  const initialHistory = deferred();
  function make(id: string) {
    return new ConversationSession(id, {} as ChatTransport<UIMessage>, {
      history: id === "A" && !initialChatId ? "idle" : "ready",
      readHistory: async chatId => {
        reloaded.push(chatId);
        return initialHistory.promise;
      },
    });
  }
  const target = make("A");
  const origin = initialChatId ? target : make(DRAFT_CHAT);
  let active = origin;
  let error: string | null = null;
  const state = {
    get messages() { return active.chat.messages; },
    get assets() { return kind === "image" ? active.getSnapshot().images : active.getSnapshot().videos; },
    get attachments() { return active.getSnapshot().draft.attachments.map(item => item.filename); },
    get error() { return error; },
    get generating() { return active.getSnapshot().directOperation === kind; },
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
    if (String(url) === `/api/${kind}`) {
      mediaStarted.resolve(JSON.parse(options.body));
      return await mediaResult.promise;
    }
    if (loseReceipts && !options.method) {
      const row = persisted.find(entry => url === "/api/conversations/A/messages/" + entry.clientMessageId);
      assert.ok(row);
      return json({ data: row });
    }
    assert.match(String(url), /^\/api\/conversations\/A\/messages$/);
    persisted.push({ ...JSON.parse(options.body), chatId: "A" });
    if (loseReceipts) throw new TypeError("Receipt lost");
    return json({ data: {} });
  });
  const options = {
    kind, content: "draw the sea", model: { providerId: "openrouter" as const, modelId: "test-model" },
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
    succeed() { mediaResult.resolve(json({ asset: { assetId: "asset-A", relativePath: "A/result.png", mediaType: kind === "image" ? "image/png" : "video/mp4", url: "/api/media/asset-A" }, modelId: "test-model" })); },
    fail() { mediaResult.reject(new Error("provider A failed")); },
  };
}

for (const kind of ["image", "video"] as const) {
  test(`${kind} checks committed prompt and result after lost POST receipts without repeating writes`, async t => {
    const run = setup(t, kind, { loseReceipts: true });
    run.succeed();
    await runMediaGeneration(run.options);
    assert.deepEqual(run.persisted.map(row => [row.role, row.status]), [["user", "success"], ["assistant", "success"]]);
    assert.equal(run.state.assets[run.persisted[1].clientMessageId], "/api/media/asset-A");
    assert.deepEqual(run.state.attachments, []);
  });

  test(`${kind} survives a quiet history request that started before generation`, async t => {
    const run = setup(t, kind);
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

  test(`${kind} loses permission to save a late result when its owner is removed`, async t => {
    const run = setup(t, kind);
    const pending = runMediaGeneration(run.options);
    await run.mediaStarted.promise;
    run.target.dispose();
    run.succeed();
    await pending;
    assert.deepEqual(run.persisted.map(item => item.role), ["user"]);
    assert.deepEqual(run.state.assets, {});
  });

  for (const outcome of ["success", "failure"]) {
    test(`${kind} ${outcome} persists to A without modifying B's messages, assets, attachments or error`, async (t) => {
      const run = setup(t, kind);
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

    test(`${kind} ${outcome} merges the result after A history reload removed the placeholder`, async (t) => {
      const run = setup(t, kind);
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

  test(`${kind} completion preserves messages added after submission and replaces only its placeholder`, async (t) => {
    const run = setup(t, kind);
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

  test(`${kind} cannot clear B attachments after a deferred conversation-list refresh`, async (t) => {
    const run = setup(t, kind);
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

  test(`${kind} waits for ensureActiveChatId without using the old draft setter`, async (t) => {
    const ensured = deferred();
    let shouldActivate;
    const run = setup(t, kind, { initialChatId: null, ensure: async (_title, guard) => { shouldActivate = guard; return await ensured.promise; } });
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

  test(`${kind} waits for initial history before publishing a new-chat result`, async (t) => {
    const ensured = deferred();
    const run = setup(t, kind, { initialChatId: null, ensure: async () => await ensured.promise });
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
}

test("ensureActiveChatId failure after switching does not overwrite B's error", async (t) => {
  const ensured = deferred();
  const run = setup(t, "image", { initialChatId: null, ensure: () => ensured.promise });
  const pending = runMediaGeneration(run.options);
  run.switchView("B", [message("B-history")]);
  ensured.reject(new Error("create A failed"));
  await pending;
  assert.equal(run.state.error, "B-error");
  assert.equal(run.state.generating, false);
  assert.deepEqual(run.persisted, []);
});
