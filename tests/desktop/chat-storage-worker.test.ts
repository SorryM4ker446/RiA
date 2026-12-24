import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Worker } from "node:worker_threads";
import { createTempDirectory } from "../helpers/temp-directory";

const require = createRequire(import.meta.url);
const { DesktopChatStorage, createChatStorageWorker } = require("../../electron-dist/chat-storage.js") as typeof import("../../electron/chat-storage");
const draft = "ria.chat.draft.room";
const edit = (ticket: string, expected: string | null, value: string | null, after?: string) =>
  ({ kind: "draft", chatId: "room", ticket, expected, value, after });

function fixture(t: TestContext, spawn = createChatStorageWorker) {
  const { root, remove } = createTempDirectory("ria-chat-storage-worker-");
  const file = join(root, "storage.db");
  const store = new DesktopChatStorage(file, spawn);
  const reader = new DesktopChatStorage(file);
  t.after(() => { store.close(); reader.close(); remove(); });
  return { store, reader };
}

test("desktop edits dispatch immediately, coalesce only queued versions and reuse the writer", async t => {
  const spawn = t.mock.fn(createChatStorageWorker);
  const { store, reader } = fixture(t, spawn);
  const first = store.edit(1, edit("one", null, "1"));
  const second = store.edit(1, edit("two", "1", "2", "one"));
  const last = store.edit(1, edit("three", "2", "3", "two"));
  assert.deepEqual(await first, { status: "saved", saved: "one" });
  assert.deepEqual(await second, { status: "saved", saved: "three" });
  assert.deepEqual(await last, { status: "saved", saved: "three" });
  assert.equal(reader.getItem(draft), "3");
  assert.equal((await store.edit(1, edit("four", "3", "4"))).status, "saved");
  assert.equal(spawn.mock.callCount(), 1);
});

test("an immediate transfer observes the final commit even while message callbacks cannot run", async t => {
  const { store, reader } = fixture(t);
  const first = store.edit(1, edit("one", null, "hello"));
  const second = store.edit(1, edit("two", "hello", "hello!", "one"));
  assert.ok(store.compareAndSet([
    { key: draft, expected: "hello!", value: null },
    { key: "ria.chat.submission.room/name", expected: null, value: "sent" },
  ]));
  assert.equal(store.flushEdits(1, "two").status, "saved");
  assert.equal((await first).status, "saved");
  assert.equal((await second).status, "saved");
  const next = store.edit(1, edit("next", null, "typing"));
  assert.equal((await next).status, "saved");
  assert.equal(reader.getItem(draft), "typing");
  assert.equal(reader.getItem("ria.chat.submission.room/name"), "sent");
});

test("a different writer invalidates a stale chain and shutdown drains every accepted version", async t => {
  const { store, reader } = fixture(t);
  const first = store.edit(1, edit("one", null, "1"));
  const other = store.edit(2, edit("remote", "1", "2"));
  const stale = store.edit(1, edit("clear", "1", null, "one"));
  const following = store.edit(1, edit("stale", null, "3", "clear"));
  store.close();
  assert.equal(reader.getItem(draft), "2");
  const receipts = await Promise.all([first, other, stale, following]);
  assert.deepEqual(receipts.map(receipt => receipt.status), ["saved", "saved", "conflict", "conflict"]);
  assert.equal(receipts[3].saved, "one");
});

test("a failed edit does not authorize its successor or poison subsequent transactions", async t => {
  const { store, reader } = fixture(t);
  const tooLong = "a".repeat(2621441);
  const first = store.edit(1, edit("one", null, tooLong));
  const second = store.edit(1, edit("two", tooLong, "short", "one"));
  assert.equal((await first).status, "failed");
  assert.equal((await second).status, "failed");
  assert.equal(reader.getItem(draft), null);
  assert.equal((await store.edit(1, edit("three", null, "valid"))).status, "saved");
  assert.equal(reader.getItem(draft), "valid");
});

test("a writer that exits before acknowledging fails outstanding edits and lets a fresh edit restart it", async t => {
  let failed: Worker | undefined;
  const { store, reader } = fixture(t, file => {
    if (failed) return createChatStorageWorker(file);
    failed = new Worker("throw new Error('startup failure')", { eval: true });
    return failed;
  });
  const first = store.edit(1, edit("one", null, "1"));
  const second = store.edit(1, edit("two", "1", "2", "one"));
  await new Promise(resolve => failed!.once("exit", resolve));
  assert.equal((await first).status, "failed");
  assert.equal((await second).status, "failed");
  assert.equal(reader.getItem(draft), null);
  assert.equal((await store.edit(1, edit("three", null, "3"))).status, "saved");
});
