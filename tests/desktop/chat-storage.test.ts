import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createTempDirectory } from "../helpers/temp-directory";

const require = createRequire(import.meta.url);
const { DesktopChatStorage } = require("../../electron-dist/chat-storage.js");
const { importLegacyChatStorage, legacyChatOrigins } = require("../../electron-dist/legacy-chat-storage.js");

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

test("a concurrent desktop queue edit or newer draft cannot be overwritten by a stale mutation", t => {
  const { file, store } = fixture(t);
  store.setItem(QUEUE, "first queue");
  store.setItem(DRAFT, "first draft");
  const other = new DesktopChatStorage(file);
  try {
    other.setItem(QUEUE, "second queue");
    other.setItem(DRAFT, "second draft");
    assert.equal(store.compareAndSet([
      { key: QUEUE, expected: "first queue", value: "stale queue" },
      { key: DRAFT, expected: "first draft", value: null },
    ]), false);
    assert.equal(store.getItem(QUEUE), "second queue");
    assert.equal(store.getItem(DRAFT), "second draft");
  } finally { other.close(); }
});

test("a desktop transfer at quota uses the final footprint and preserves the source on failure", t => {
  const { store } = fixture(t);
  const pendingKey = `${SUBMISSIONS}pending`;
  const pending = "message 📝".repeat(30);
  const filler = "q".repeat(5 * 1024 * 1024 / 2 - QUEUE.length - pendingKey.length - pending.length - 4);
  store.setItem(QUEUE, filler);
  store.setItem(pendingKey, pending);
  assert.throws(() => store.compareAndSet([
    { key: pendingKey, expected: pending, value: null },
    { key: DRAFT, expected: null, value: pending.repeat(10) },
  ]), /storage is full/);
  assert.equal(store.getItem(pendingKey), pending);
  assert.equal(store.getItem(DRAFT), null);
  assert.equal(store.compareAndSet([
    { key: pendingKey, expected: pending, value: null },
    { key: DRAFT, expected: null, value: pending },
  ]), true);
  assert.equal(store.getItem(pendingKey), null);
  assert.equal(store.getItem(DRAFT), pending);
  assert.equal(store.getItem(QUEUE), filler);
});

test("desktop legacy import merges distinct queued messages and remembers completed identities across runs", t => {
  const { file, store } = fixture(t);
  const origin = "http://127.0.0.1:40000";
  const draft = JSON.stringify({ text: "Existing draft", attachments: [], updatedAt: Date.now() });
  const olderDraft = JSON.stringify({ text: "Unsent older draft", attachments: [], updatedAt: Date.now() });
  const chatDraft = "ria.chat.draft.chat-1";
  const pendingKey = `${SUBMISSIONS}pending`;
  store.setItem(chatDraft, draft);
  store.setItem(QUEUE, JSON.stringify({ "chat-1": [{ id: "saved", text: "Native", attachments: [] }] }));
  const legacy = [
    { key: LEGACY_DRAFT, value: olderDraft },
    { key: QUEUE, value: JSON.stringify({ "chat-1": [{ id: "saved", text: "Stale", attachments: [] }, { id: "queued", text: "Legacy", attachments: [] }] }) },
    { key: pendingKey, value: JSON.stringify({ id: "pending", text: "Awaiting confirmation", attachments: [], held: "unconfirmed" }) },
  ];
  assert.equal(store.importLegacy(origin, legacy), true);
  assert.equal(store.getItem(chatDraft), draft);
  const queue = JSON.parse(store.getItem(QUEUE))["chat-1"];
  assert.deepEqual(queue.map((item: { text: string }) => item.text), ["Native", "Legacy", "Unsent older draft"]);
  assert.equal(queue[2].held, "failed");
  assert.equal(store.getItem(pendingKey), legacy[2].value);
  store.removeItem(QUEUE);
  store.removeItem(pendingKey);
  store.close();
  const reopened = new DesktopChatStorage(file);
  try {
    assert.equal(reopened.importLegacy(origin, legacy), true);
    assert.equal(reopened.getItem(QUEUE), null);
    assert.equal(reopened.getItem(pendingKey), null);
    const changedQueue = { key: QUEUE, value: JSON.stringify({ "chat-1": [{ id: "queued", text: "Old", attachments: [] }, { id: "new", text: "Another unsent", attachments: [] }] }) };
    assert.equal(reopened.importLegacy(origin, [changedQueue]), true);
    assert.deepEqual(JSON.parse(reopened.getItem(QUEUE))["chat-1"].map((item: { id: string }) => item.id), ["new"]);
  } finally { reopened.close(); }
});

test("a legacy composer without a conversation stays editable in the new-chat queue", t => {
  const { store } = fixture(t);
  const origin = "http://127.0.0.1:40001";
  const draft = (text: string) => JSON.stringify({ text, attachments: [], updatedAt: Date.now() });
  store.setItem(DRAFT, draft("Newer"));
  const older = { key: DRAFT, value: draft("Older unsent") };
  assert.equal(store.importLegacy(origin, [older]), true);
  assert.equal(JSON.parse(store.getItem(DRAFT)).text, "Newer");
  const queue = JSON.parse(store.getItem(QUEUE)).draft;
  assert.equal(queue[0].text, "Older unsent");
  assert.equal(queue[0].held, "failed");
  store.removeItem(DRAFT);
  store.removeItem(QUEUE);
  assert.equal(store.importLegacy(origin, [older]), true);
  assert.equal(store.getItem(DRAFT), null);
  assert.equal(store.getItem(QUEUE), null);
});

test("desktop legacy import failure does not record completion or discard source values", t => {
  const { store } = fixture(t);
  const origin = "http://127.0.0.1:40001";
  const key = `${SUBMISSIONS}pending`;
  store.setItem(DRAFT, "q".repeat(5 * 1024 * 1024 / 2 - DRAFT.length - 8));
  const entry = { key, value: JSON.stringify({ id: "pending", text: "Pending message", attachments: [], held: "unconfirmed" }) };
  assert.equal(store.importLegacy(origin, [entry]), false);
  assert.equal(store.getItem(key), null);
  store.removeItem(DRAFT);
  assert.equal(store.importLegacy(origin, [entry]), true);
  assert.equal(store.getItem(key), entry.value);
});

test("a damaged legacy record does not prevent importing other messages or resurrect resolved ones", t => {
  const { store } = fixture(t);
  const origin = "http://127.0.0.1:40001";
  const pending = `${SUBMISSIONS}pending`;
  const entries = [
    { key: QUEUE, value: "{" },
    { key: DRAFT, value: JSON.stringify({ text: "Valid draft", attachments: [], updatedAt: Date.now() }) },
    { key: pending, value: JSON.stringify({ id: "pending", text: "Valid pending", attachments: [], held: "unconfirmed" }) },
  ];
  assert.equal(store.importLegacy(origin, entries), false);
  assert.equal(store.getItem(QUEUE), null);
  assert.equal(store.getItem(DRAFT), entries[1].value);
  assert.equal(store.getItem(pending), entries[2].value);
  store.removeItem(DRAFT);
  store.removeItem(pending);
  assert.equal(store.importLegacy(origin, entries), false);
  assert.equal(store.getItem(DRAFT), null);
  assert.equal(store.getItem(pending), null);
});

test("a draft alias from the same origin stays superseded across partial source cleanup", t => {
  const { store } = fixture(t);
  const current = { key: "ria.chat.draft.chat-1", value: JSON.stringify({ text: "Current", attachments: [], updatedAt: Date.now() }) };
  const old = { key: LEGACY_DRAFT, value: JSON.stringify({ text: "Old", attachments: [], updatedAt: Date.now() }) };
  assert.equal(store.importLegacy("first", [old, current]), true);
  assert.equal(store.getItem(current.key), current.value);
  assert.equal(store.getItem(QUEUE), null);
  store.removeItem(current.key);
  store.close();
  assert.equal(store.importLegacy("first", [old]), true);
  assert.equal(store.getItem(current.key), null);
  assert.equal(store.importLegacy("second", [old]), true);
  assert.equal(store.getItem(current.key), old.value);
  assert.equal(store.importLegacy("third", [current, old]), true);
  assert.deepEqual(JSON.parse(store.getItem(QUEUE))["chat-1"].map((entry: { text: string }) => entry.text), ["Current"]);
});

test("legacy media with unreadable attachments stays at its source until a complete import", t => {
  const { store } = fixture(t);
  const origin = "legacy-media";
  const file = { type: "file", url: "/api/media/old-id", mediaType: "image/png" };
  const draft = (part: unknown) => ({ key: DRAFT, value: JSON.stringify({ text: "", attachments: [part], updatedAt: Date.now() }) });
  const queue = (part: unknown) => ({ key: QUEUE, value: JSON.stringify({ first: [{ id: "old", text: "Old", attachments: [part] }] }) });
  const pending = (part: unknown) => ({ key: SUBMISSIONS + "pending", value: JSON.stringify({
    id: "pending", text: "Waiting", held: "unconfirmed", attachments: [part],
  }) });
  for (const damaged of [null, { ...file, filename: 5 }]) {
    for (const entry of [draft(damaged), queue(damaged), pending(damaged)]) {
      assert.equal(store.importLegacy(origin, [entry]), false);
      assert.equal(store.getItem(entry.key), null);
    }
  }
  const valid = [draft(file), queue({ ...file, filename: "图片.png" }), pending(file)];
  assert.equal(store.importLegacy(origin, valid), true);
  for (const entry of valid) assert.equal(store.getItem(entry.key), entry.value);
});

test("legacy queue merges keep damaged native entries without blocking unrelated recoveries", t => {
  const { store } = fixture(t);
  const native = { broken: 42, usable: [null, { id: "bad", attachments: [] }] };
  const recovered = { id: "recovered", text: "Edit this", attachments: [] };
  const distinct = { id: "distinct", text: "Unrelated", attachments: [] };
  store.setItem(QUEUE, JSON.stringify(native));
  const entry = { key: QUEUE, value: JSON.stringify({ usable: [recovered], other: [distinct] }) };
  assert.equal(store.importLegacy("old", [entry]), true);
  const expected = { ...native, usable: [...native.usable, recovered], other: [distinct] };
  assert.deepEqual(JSON.parse(store.getItem(QUEUE)), expected);
  const colliding = { key: QUEUE, value: JSON.stringify({ broken: [distinct], usable: [{ ...recovered, id: "bad" }] }) };
  assert.equal(store.importLegacy("old", [colliding]), false);
  assert.deepEqual(JSON.parse(store.getItem(QUEUE)), expected);
  store.setItem(QUEUE, "{}");
  assert.equal(store.importLegacy("old", [entry]), true);
  assert.equal(store.getItem(QUEUE), "{}");
  assert.equal(store.importLegacy("old", [colliding]), true);
  assert.deepEqual(JSON.parse(store.getItem(QUEUE)), JSON.parse(colliding.value));
});

test("expired drafts do not claim the composer or revive as editable queue items", t => {
  const { store } = fixture(t);
  const expiredAt = Date.now() - 15 * 24 * 60 * 60_000;
  const draft = (text: string, updatedAt = Date.now()) => JSON.stringify({ text, attachments: [], updatedAt });
  const expired = { key: DRAFT, value: draft("Expired", expiredAt) };
  const current = { key: DRAFT, value: draft("Fresh") };
  assert.equal(store.importLegacy("first", [expired, { key: "private-ai.chat.draft.:new", value: draft("Shadowed") }]), true);
  assert.equal(store.getItem(DRAFT), null);
  store.setItem(DRAFT, expired.value);
  assert.equal(store.importLegacy("second", [current]), true);
  assert.equal(store.getItem(DRAFT), current.value);
  assert.equal(store.importLegacy("third", [expired]), true);
  assert.equal(store.getItem(QUEUE), null);
});

test("a failed log scan is retried after restart while absent backups count as empty", async t => {
  const { store, file } = fixture(t);
  const logFile = file + ".log";
  const warnings: string[] = [];
  const input = { store, logFile, logger: { warn: (message: string) => warnings.push(message) }, quitting: () => false };
  writeFileSync(logFile + ".1", "No older desktop service here");
  const read = t.mock.method(require("node:fs"), "readFileSync", (file: string, encoding: BufferEncoding) => {
    if (file === logFile + ".1") throw Object.assign(new Error("Read interrupted"), { code: "EIO" });
    return readFileSync(file, encoding);
  });
  await importLegacyChatStorage(input);
  read.mock.restore();
  assert.equal(store.legacyScanDone("*"), false);
  assert.equal(warnings.length, 1);
  store.close();
  await importLegacyChatStorage(input);
  assert.equal(store.legacyScanDone("*"), true);
});

test("legacy launch origins are limited to recorded service readiness and visited newest first", t => {
  const { root, remove } = createTempDirectory("ria-legacy-origin-");
  t.after(remove);
  const log = join(root, "desktop.log");
  const ready = (value: string) => `[2026-12-17T10:00:00.000Z] [INFO] Local Next.js service is ready { origin: '${value}' }\n`;
  writeFileSync(log, ready("http://127.0.0.1:40000") + ready("https://example.com") + ready("http://127.0.0.1:40100") + ready("http://127.0.0.1:99999"));
  writeFileSync(`${log}.1`, ready("http://127.0.0.1:39999") + ready("http://127.0.0.1:40100"));
  assert.deepEqual(legacyChatOrigins(log), {
    origins: ["http://127.0.0.1:40100", "http://127.0.0.1:40000", "http://127.0.0.1:39999"], complete: true,
  });
});

test("restore separates edit chains, retry records and submission transfers across versions", async t => {
  const { store } = fixture(t);
  const prefix = "d482ae48-e08f-47b6-b03d-4213e65f3321/";
  const pending = SUBMISSIONS + "pending";
  store.setItem(DRAFT, "original");
  store.setItem(QUEUE, JSON.stringify({ unrelated: [] }));
  store.setItem(pending, "before");
  const first = store.edit(1, { kind: "draft", ticket: "a", chatId: ":new", expected: "original", value: "late" });
  const conflict = store.edit(1, { kind: "draft", ticket: "b", after: "a", prefix, chatId: ":new", expected: "late", value: "wrong" });
  assert.equal((await first).status, "saved");
  assert.equal((await conflict).status, "conflict");
  assert.equal(store.getItem(DRAFT), "late");
  assert.equal(store.getItem(prefix + DRAFT), null);
  const retry = { id: "pending", text: "retry", attachments: [], held: "failed" };
  const next = await store.edit(1, { kind: "retry", ticket: "c", prefix, chatId: "chat-1", expected: null, value: JSON.stringify(retry) });
  assert.equal(next.status, "saved");
  assert.deepEqual(JSON.parse(store.getItem(prefix + QUEUE)), { "chat-1": [retry] });
  assert.deepEqual(JSON.parse(store.getItem(QUEUE)), { unrelated: [] });
  assert.deepEqual(store.keys(prefix + SUBMISSIONS), []);
  assert.equal(store.compareAndSet([{ key: prefix + pending, value: "after", expected: null }]), true);
  assert.deepEqual(store.keys(prefix + SUBMISSIONS), [prefix + pending]);
  assert.equal(store.getItem(pending), "before");
  assert.throws(() => store.getItem(prefix + prefix + QUEUE));
  assert.throws(() => store.edit(1, { kind: "draft", prefix: "../", ticket: "d", chatId: ":new", expected: null, value: "bad" }));
});
