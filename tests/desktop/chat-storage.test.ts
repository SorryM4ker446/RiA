import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createTempDirectory } from "../helpers/temp-directory";

const require = createRequire(import.meta.url);
const { DesktopChatStorage } = require("../../electron-dist/chat-storage.js");

const DRAFT = "ria.chat.draft.:new";
const LEGACY_DRAFT = "private-ai.chat.draft.chat-1";
const QUEUE = "ria.chat.queue";
const SUBMISSIONS = "ria.chat.submission.chat-1/";
const OTHER_SUBMISSIONS = "ria.chat.submission.chat-10/";

function fixture(t: TestContext) {
  const { root, remove } = createTempDirectory("ria-chat-storage-");
  const file = join(root, "chat-storage.db");
  const store = new DesktopChatStorage(file);
  t.after(() => { store.close(); remove(); });
  return { file, store };
}

test("desktop chat storage commits each edit and reopens across application runs", t => {
  const { file, store } = fixture(t);
  const draft = 'A draft 📝 with all JavaScript code units\0\uD800';
  store.setItem(DRAFT, draft);
  store.setItem(LEGACY_DRAFT, '{"text":"Old draft"}');
  store.setItem(QUEUE, '{"chat-1":[{"id":"queued"}]}');
  store.setItem(`${SUBMISSIONS}pending`, '{"id":"pending","held":"unconfirmed"}');
  store.setItem(`${OTHER_SUBMISSIONS}other`, '{"id":"other","held":"unconfirmed"}');

  const reopened = new DesktopChatStorage(file);
  try {
    assert.equal(reopened.getItem(DRAFT), draft, "an acknowledged write is already visible before the writer closes");
    store.close();
    assert.equal(reopened.getItem(LEGACY_DRAFT), '{"text":"Old draft"}');
    assert.equal(reopened.getItem(QUEUE), '{"chat-1":[{"id":"queued"}]}');
    assert.deepEqual(reopened.keys(SUBMISSIONS), [`${SUBMISSIONS}pending`]);
    assert.deepEqual(reopened.keys(OTHER_SUBMISSIONS), [`${OTHER_SUBMISSIONS}other`]);
    reopened.removeItem(`${SUBMISSIONS}pending`);
    assert.equal(reopened.getItem(`${SUBMISSIONS}pending`), null);
    assert.deepEqual(reopened.keys(SUBMISSIONS), []);
    assert.deepEqual(reopened.keys(OTHER_SUBMISSIONS), [`${OTHER_SUBMISSIONS}other`]);
  } finally { reopened.close(); }
});

test("desktop chat storage accepts only composer keys and a single conversation's pending prefix", t => {
  const { file, store } = fixture(t);
  for (const key of ["ui:theme", "ria.chat.queue.other", "ria.chat.draft./file", "ria.chat.draft.chat\n", `${SUBMISSIONS}../other`, null]) {
    assert.throws(() => store.getItem(key), /Invalid desktop chat storage key/);
    assert.throws(() => store.setItem(key, "value"), /Invalid desktop chat storage key/);
    assert.throws(() => store.removeItem(key), /Invalid desktop chat storage key/);
  }
  for (const prefix of ["ria.chat.submission.", `${SUBMISSIONS}*`, "ria.chat.draft.", null]) {
    assert.throws(() => store.keys(prefix), /Invalid desktop submission prefix/);
  }
  assert.throws(() => store.setItem(DRAFT, { text: "invalid" }), /size limit or is invalid/);
  assert.equal(existsSync(file), false);
});

test("desktop chat storage quota rejects oversized or over-budget changes atomically", t => {
  const { store } = fixture(t);
  const nearQuota = "q".repeat(5 * 1024 * 1024 / 2 - 128);
  store.setItem(QUEUE, nearQuota);
  store.setItem(DRAFT, "Original draft");
  assert.throws(() => store.setItem(DRAFT, "e".repeat(1024)), /storage is full/);
  assert.equal(store.getItem(DRAFT), "Original draft");
  assert.equal(store.getItem(QUEUE), nearQuota);
  store.setItem(QUEUE, "{}");
  const pending = "猫".repeat(512 * 1024);
  store.setItem(`${SUBMISSIONS}large`, pending);
  assert.equal(store.getItem(`${SUBMISSIONS}large`), pending);
  assert.throws(() => store.setItem(DRAFT, "e".repeat(5 * 1024 * 1024 / 2 + 1)), /size limit/);
});

test("an unreadable desktop chat store refuses writes without replacing the file", t => {
  const { file, store } = fixture(t);
  writeFileSync(file, "unexpected data");
  assert.throws(() => store.getItem(DRAFT));
  assert.throws(() => store.setItem(DRAFT, "new draft"));
  assert.equal(readFileSync(file, "utf8"), "unexpected data");
});
