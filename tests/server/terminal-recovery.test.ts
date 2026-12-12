import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { link, mkdtemp, open, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, beforeEach, test, type TestContext } from "node:test";
import { NextRequest } from "next/server";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";
import type { TerminalRecoveryResult } from "@/lib/project-files/terminal-recovery";

const cleanup = createTestDatabase();
process.env.APP_RUNTIME = "test";
const { db } = await import("@/db");
const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
const { prepareEditCheckpoint } = await import("@/lib/checkpoints/record");
const { commitFile } = await import("@/lib/checkpoints/commit");
const { CHECKPOINT_LIMITS, sha256, putBlob } = await import("@/lib/checkpoints/store");
const { pruneCheckpoints } = await import("@/lib/checkpoints/prune");
const { fileVersionIdentity } = await import("@/lib/local-files/safe-path");
const { previewUndo, previewRedo, applyUndo, applyRedo, undoStates } = await import("@/lib/checkpoints/undo");
const { encodePersistedAssistantToolMessage, decodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
const { POST } = await import("@/app/api/conversations/[id]/terminal-recovery/route");
beforeEach(() => { globalThis.__riaRateLimitStore?.clear(); });
after(async () => { await db.$disconnect(); cleanup(); });

async function fixture(t: TestContext, checkpoint?: Buffer, kind: "modified" | "deleted" = "modified") {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "ria-recovery-")));
  const grant = await createGrant({ path: root });
  t.after(async () => {
    await revokeGrant(grant.id);
    if (path.dirname(root) !== await realpath(tmpdir()) || !path.basename(root).startsWith("ria-recovery-")) throw Error("Unexpected test directory");
    await rm(root, { recursive: true, force: true });
  });
  const name = "示例 code.ts", file = path.join(root, name);
  const chat = await db.chat.create({ data: { title: "Recovery", workspaceGrantId: grant.id } });
  const run = await db.agentRun.create({ data: { chatId: chat.id, goal: "Generate files" } });
  if (checkpoint) {
    const record = await prepareEditCheckpoint({ chatId: chat.id, grantId: grant.id, root },
      { path: name, before: checkpoint, after: Buffer.from("tool version") });
    assert.equal(await record.record(), "tracked");
  }
  const message = await db.message.create({ data: { chatId: chat.id, role: "assistant",
    content: encodePersistedAssistantToolMessage({ type: "assistant-tool-message", runIds: [run.id], text: "",
      tools: [{ toolName: "runTerminalCommand", toolCallId: "call", state: "output-available", output: {
        grantId: grant.id, workspaceRoot: root, cwd: path.join(root, "subdir"),
        fileChanges: { complete: false, files: [name, ".env"].map(path => ({
          path, kind, before: { bytes: 12 }, after: kind === "deleted" ? null : { bytes: 20 },
        })) },
      } }] }),
  } });
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "core.autocrlf=false", ...args],
    { windowsHide: true, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" } });
  const post = (body: object, id = chat.id) => POST(new NextRequest("http://localhost/api/conversations/" + id + "/terminal-recovery", {
    method: "POST", headers: { host: "localhost", cookie: localAccessCookie(), "content-type": "application/json" },
    body: JSON.stringify({ runIds: [run.id], grantId: grant.id, path: name, action: "preview", ...body }),
  }), { params: Promise.resolve({ id }) });
  async function request(body: object = {}) {
    const response = await post(body);
    assert.equal(response.status, 200);
    return (await response.json()).data as TerminalRecoveryResult;
  }
  const apply = (version?: string, hunkIds = [0]) => request({ action: "apply", version, hunkIds });
  return { root, grant, chat, run, message, name, file, git, post, request, apply };
}

function historyRequest(result: TerminalRecoveryResult, action: "undo" | "redo", recreate = false) {
  assert.ok(result.history);
  assert.equal(result.history.action, action);
  assert.equal(result.history.recreate, recreate);
  assert.ok(result.history.token);
  return { action, token: result.history.token };
}

test("a fresh preview retrieves independent undo and redo, even after pruning unused snapshots", async t => {
  const f = await fixture(t, Buffer.from("old\n"));
  await writeFile(f.file, "generated\n");
  const applied = await f.apply((await f.request()).version);
  assert.equal(applied.status, "applied");
  const undo = historyRequest(applied, "undo");
  const restored = await f.request();
  assert.equal(restored.status, "unchanged");
  assert.deepEqual(historyRequest(restored, "undo"), undo);
  const ids = [f.run.id];
  assert.deepEqual(await previewUndo(f.chat.id, ids), []);
  assert.deepEqual(await applyUndo(f.chat.id, ids), []);
  assert.equal(await readFile(f.file, "utf8"), "old\n");
  const results = await Promise.all([f.request(undo), f.request(undo)]);
  assert.deepEqual(results.map(r => r.status).sort(), ["changed", "undone"]);
  const redo = historyRequest(results.find(r => r.status === "undone")!, "redo");
  assert.deepEqual(await undoStates(f.chat.id, ids), []);
  assert.deepEqual(await previewRedo(f.chat.id, ids), []);
  assert.deepEqual(await applyRedo(f.chat.id, ids), []);
  assert.equal(await readFile(f.file, "utf8"), "generated\n");
  await pruneCheckpoints(Date.now() + 15 * 60_000);
  assert.deepEqual(historyRequest(await f.request(), "redo"), redo);
  const redone = await f.request(redo);
  assert.equal(redone.status, "redone");
  assert.equal(await readFile(f.file, "utf8"), "old\n");
  assert.equal((await f.request(redo)).status, "changed");
  assert.equal((await f.request(historyRequest(redone, "undo"))).status, "undone");
  assert.equal(await readFile(f.file, "utf8"), "generated\n");
});

test("line selections retain manual content across several undos, redos and a new branch", async t => {
  const f = await fixture(t, Buffer.from("old\nsecond\nthird\n"));
  await writeFile(f.file, "generated\r\nmanual\r\nother\r\n");
  const p = await f.request();
  const part = p.hunks![0].lines![0];
  assert.equal(part.diff, "-generated\n+old");
  assert.equal((await f.apply(p.version, [0, part.id])).status, "changed");
  const first = await f.apply(p.version, [part.id]);
  assert.equal(first.status, "applied");
  assert.equal(await readFile(f.file, "utf8"), "old\r\nmanual\r\nother\r\n");
  const q = await f.request();
  const second = await f.apply(q.version, [q.hunks![0].lines![1].id]);
  assert.equal(await readFile(f.file, "utf8"), "old\r\nmanual\r\nthird\r\n");
  const undone = await f.request(historyRequest(second, "undo"));
  assert.equal(undone.history?.other?.action, "undo");
  const prev = await f.request();
  assert.equal(prev.history?.other?.action, "undo");
  const original = await f.request({ action: "undo", token: prev.history!.token });
  assert.equal(await readFile(f.file, "utf8"), "generated\r\nmanual\r\nother\r\n");
  assert.equal((await f.request(historyRequest(first, "undo"))).status, "changed");
  await pruneCheckpoints(Date.now() + 15 * 60_000);
  const once = await f.request(historyRequest(original, "redo"));
  assert.equal(once.history?.other?.action, "redo");
  assert.equal(await readFile(f.file, "utf8"), "old\r\nmanual\r\nother\r\n");
  const twice = await f.request({ action: "redo", token: once.history!.token });
  assert.equal(await readFile(f.file, "utf8"), "old\r\nmanual\r\nthird\r\n");
  await f.request(historyRequest(twice, "undo"));
  const changed = await f.request();
  const branched = await f.apply(changed.version, [changed.hunks![0].lines![0].id]);
  assert.equal(await readFile(f.file, "utf8"), "old\r\nsecond\r\nother\r\n");
  assert.equal(branched.history?.other, undefined);
  assert.equal((await f.request({ action: "redo", token: changed.history!.token })).status, "changed");
});

test("history rejects a replacement file even when it has the expected bytes", async t => {
  const f = await fixture(t, Buffer.from("old"));
  await writeFile(f.file, "generated");
  const undo = historyRequest(await f.apply((await f.request()).version), "undo");
  await rename(f.file, f.file + ".original");
  await writeFile(f.file, "old");
  assert.equal((await f.request(undo)).status, "changed");
  assert.equal(await readFile(f.file, "utf8"), "old");
});

test("recovery history cannot be used by another conversation, detached workspace or revoked grant", async t => {
  const f = await fixture(t, Buffer.from("old"));
  await writeFile(f.file, "generated");
  const undo = historyRequest(await f.apply((await f.request()).version), "undo");
  const other = await db.chat.create({ data: { title: "Other", workspaceGrantId: f.grant.id } });
  const otherRun = await db.agentRun.create({ data: { chatId: other.id, goal: "Other command" } });
  const observed = decodePersistedAssistantToolMessage(f.message.content)!;
  observed.runIds = [otherRun.id];
  await db.message.create({ data: { chatId: other.id, role: "assistant", content: encodePersistedAssistantToolMessage(observed) } });
  const foreign = await f.post({ ...undo, runIds: [otherRun.id] }, other.id);
  assert.equal(foreign.status, 200);
  assert.equal((await foreign.json()).data.status, "changed");
  assert.equal((await f.request({ ...undo, runIds: [otherRun.id] })).status, "unavailable");
  assert.equal(await readFile(f.file, "utf8"), "old");
  const redo = historyRequest(await f.request(undo), "redo");
  await db.chat.update({ where: { id: f.chat.id }, data: { workspaceGrantId: null } });
  assert.equal((await f.request(redo)).status, "unavailable");
  await revokeGrant(f.grant.id);
  assert.equal((await f.post(redo)).status, 403);
  assert.equal(await readFile(f.file, "utf8"), "generated");
});

test("expired history cannot be replayed even when the index and file still match", async t => {
  const f = await fixture(t);
  f.git("init", "-q");
  await writeFile(f.file, "staged");
  f.git("add", "--", f.name);
  await writeFile(f.file, "modified");
  const undo = historyRequest(await f.apply((await f.request()).version), "undo");
  await db.fileCheckpoint.updateMany({ where: { chatId: f.chat.id },
    data: { createdAt: new Date(Date.now() - CHECKPOINT_LIMITS.retentionMs - 1000) } });
  await pruneCheckpoints();
  assert.equal((await f.request()).history, undefined);
  assert.equal((await f.request(undo)).status, "changed");
  assert.equal(await readFile(f.file, "utf8"), "staged");
});

test("a recorded deletion can be recreated from the Git index, undone and redone without changing the index", async t => {
  const f = await fixture(t, undefined, "deleted");
  const staged = Buffer.from("\uFEFFstaged\r\nlast");
  f.git("init", "-q");
  await writeFile(f.file, staged);
  f.git("add", "--", f.name);
  const index = await readFile(path.join(f.root, ".git/index"));
  await rm(f.file);
  const preview = await f.request();
  assert.equal(preview.status, "ready");
  assert.equal(preview.baseline, "index");
  assert.equal(preview.recreate, true);
  assert.deepEqual(preview.hunks?.map(h => h.id), [0]);
  assert.match(preview.hunks![0].diff, /\+staged/);
  assert.equal((await f.apply(preview.version, [1])).status, "changed");
  await assert.rejects(readFile(f.file), { code: "ENOENT" });
  const applied = await f.apply(preview.version);
  assert.equal(applied.status, "applied");
  assert.deepEqual(await readFile(f.file), staged);
  const undone = await f.request(historyRequest(applied, "undo", true));
  assert.equal(undone.status, "undone");
  await assert.rejects(readFile(f.file), { code: "ENOENT" });
  const redo = historyRequest(undone, "redo", true);
  assert.deepEqual(historyRequest(await f.request(), "redo", true), redo);
  const redone = await f.request(redo);
  assert.equal(redone.status, "redone");
  assert.deepEqual(await readFile(f.file), staged);
  await rename(f.file, f.file + ".old");
  await writeFile(f.file, staged);
  assert.equal((await f.request(historyRequest(redone, "undo", true))).status, "changed");
  assert.deepEqual(await readFile(f.file), staged);
  assert.deepEqual(await readFile(path.join(f.root, ".git/index")), index);
});

test("checkpoint recreation requires an observed deletion and never overwrites a newly occupied path", async t => {
  const bytes = Buffer.from("\uFEFF旧版\r\n", "utf16le");
  const modified = await fixture(t, bytes);
  assert.equal((await modified.request()).status, "deleted");
  const f = await fixture(t, bytes, "deleted");
  const p = await f.request();
  assert.equal(p.status, "ready");
  assert.equal(p.baseline, "checkpoint");
  assert.equal(p.recreate, true);
  await writeFile(f.file, "user copy");
  assert.equal((await f.apply(p.version)).status, "changed");
  assert.equal(await readFile(f.file, "utf8"), "user copy");
  await rm(f.file);
  const applied = await f.apply((await f.request()).version);
  assert.equal(applied.status, "applied");
  assert.deepEqual(await readFile(f.file), bytes);
  const undone = await f.request(historyRequest(applied, "undo", true));
  assert.equal(undone.status, "undone");
  await writeFile(f.file, "new user copy", { flag: "wx" });
  assert.equal((await f.request(historyRequest(undone, "redo", true))).status, "changed");
  assert.equal(await readFile(f.file, "utf8"), "new user copy");
});

test("a failed history insert or update rolls back the corresponding file write", async t => {
  const f = await fixture(t, Buffer.from("old"));
  await writeFile(f.file, "generated");
  const p = await f.request();
  await db.$executeRawUnsafe("CREATE TRIGGER reject_recovery BEFORE INSERT ON file_checkpoints BEGIN SELECT RAISE(ABORT, 'test insert failure'); END");
  try {
    assert.equal((await f.apply(p.version)).status, "not-kept");
  } finally { await db.$executeRawUnsafe("DROP TRIGGER reject_recovery"); }
  assert.equal(await readFile(f.file, "utf8"), "generated");
  const fresh = await f.request();
  assert.equal(fresh.history, undefined);
  const undo = historyRequest(await f.apply(fresh.version), "undo");
  await db.$executeRawUnsafe("CREATE TRIGGER reject_history BEFORE UPDATE OF undoneAt ON file_checkpoints BEGIN SELECT RAISE(ABORT, 'test update failure'); END");
  try {
    assert.equal((await f.request(undo)).status, "not-kept");
  } finally { await db.$executeRawUnsafe("DROP TRIGGER reject_history"); }
  assert.equal(await readFile(f.file, "utf8"), "old");
  assert.equal(await db.fileCheckpoint.count({ where: { chatId: f.chat.id, undoneAt: { not: null } } }), 0);
});

test("recovery preserves the index, other worktree changes and BOM/CRLF across concurrent confirmations", async t => {
  const f = await fixture(t);
  f.git("init", "-q");
  await writeFile(f.file, "index\nsame\noriginal\n");
  f.git("add", "--", f.name);
  const index = await readFile(path.join(f.root, ".git/index"));
  await writeFile(f.file, "\uFEFFgenerated\r\nsame\r\nmanual\r\n");
  const preview = await f.request();
  assert.equal(preview.status, "ready");
  assert.equal(preview.baseline, "index");
  assert.equal(preview.staged, true);
  assert.equal(preview.hunks?.length, 2);
  assert.match(preview.hunks[0].diff, /-generated\n\+index/);
  assert.equal((await f.apply(preview.version, [2])).status, "changed");
  const results = await Promise.all([f.apply(preview.version), f.apply(preview.version)]);
  assert.deepEqual(results.map(r => r.status).sort(), ["applied", "changed"]);
  assert.equal(await readFile(f.file, "utf8"), "\uFEFFindex\r\nsame\r\nmanual\r\n");
  assert.deepEqual(await readFile(path.join(f.root, ".git/index")), index);
  assert.deepEqual(await previewUndo(f.chat.id, [f.run.id]), []);
});

test("a new index or replacement at the same path invalidates the preview", async t => {
  const f = await fixture(t);
  f.git("init", "-q");
  await writeFile(f.file, "index\n");
  f.git("add", "--", f.name);
  await writeFile(f.file, "working\n");
  const first = await f.request();
  assert.equal(first.status, "ready");
  f.git("add", "--", f.name);
  assert.equal((await f.apply(first.version)).status, "changed");
  assert.equal((await f.request()).status, "unchanged");
  await writeFile(f.file, "later");
  const second = await f.request();
  await rename(f.file, f.file + ".old");
  await writeFile(f.file, "later");
  assert.equal((await f.apply(second.version)).status, "changed");
  assert.equal(await readFile(f.file, "utf8"), "later");
  await writeFile(path.join(f.root, ".gitattributes"), "*.ts filter=custom\n");
  assert.equal((await f.request()).status, "unsupported");
});

test("a retained checkpoint outside Git is scoped to the chat and becomes stale on expiry", async t => {
  const f = await fixture(t, Buffer.from("original\n"));
  await writeFile(f.file, Buffer.from("\uFEFF工具\r\n", "utf16le"));
  const p = await f.request();
  assert.equal(p.baseline, "checkpoint");
  assert.ok(p.checkpointAt);
  assert.equal((await f.apply(p.version)).status, "applied");
  assert.deepEqual(await readFile(f.file), Buffer.from("\uFEFForiginal\r\n", "utf16le"));
  await writeFile(f.file, "later");
  const next = await f.request();
  await db.fileCheckpoint.updateMany({ where: { chatId: f.chat.id }, data: { restorable: false } });
  assert.equal((await f.apply(next.version)).status, "changed");
  assert.equal(await readFile(f.file, "utf8"), "later");
});

test("an open writer saving during the final preview check keeps its updated content", async t => {
  const f = await fixture(t);
  await writeFile(f.file, "original");
  const editor = await open(f.file, "r+");
  try {
    const result = await commitFile(f.file, sha256(Buffer.from("original")), {
      hash: sha256(Buffer.from("restored")),
      write: async temporary => { await writeFile(temporary, "restored", { flag: "wx" }); return true; },
    }, { fileVersion: fileVersionIdentity(await editor.stat({ bigint: true })),
      verifyBeforePublish: async () => { await editor.write("userEdit", 0); await editor.sync(); } });
    assert.equal(result.status, "changed");
    assert.equal(await readFile(f.file, "utf8"), "userEdit");
  } finally { await editor.close(); }
});

test("resumed commands use the latest available checkpoint before launch even without Git installed", async t => {
  const f = await fixture(t, Buffer.from("before command\n"));
  const time = Date.now() - 5000;
  await db.fileCheckpoint.updateMany({ where: { chatId: f.chat.id }, data: { createdAt: new Date(time) } });
  const observed = decodePersistedAssistantToolMessage(f.message.content)!;
  observed.tools[0].toolName = "checkTerminalCommand";
  observed.tools[0].output = { ...observed.tools[0].output as object, startedAt: new Date(time + 3000).toISOString() };
  await db.message.update({ where: { id: f.message.id }, data: {
    content: encodePersistedAssistantToolMessage(observed), createdAt: new Date(time - 1000),
  } });
  for (const offset of [1000, 2000, 4000]) {
    await db.fileCheckpoint.create({ data: { chatId: f.chat.id, grantId: f.grant.id, root: f.root,
      path: f.name, kind: "modified", source: "edit", createdAt: new Date(time + offset),
      undoneAt: offset === 2000 ? new Date(time + offset + 1) : null,
      beforeHash: offset === 1000 ? "a".repeat(64) : await putBlob(Buffer.from("other")),
      beforeBytes: 5 } });
  }
  await writeFile(f.file, "working\n");
  const oldPath = process.env.PATH;
  try {
    process.env.PATH = "";
    const p = await f.request();
    assert.equal(p.baseline, "checkpoint");
    assert.equal(p.checkpointAt, new Date(time).toISOString());
    assert.match(p.hunks![0].diff, /\+before command/);
  } finally { process.env.PATH = oldPath; }
});

test("the server checks the observed path, current workspace, permissions, run and selected IDs", async t => {
  const f = await fixture(t, Buffer.from("original\n"));
  await writeFile(f.file, "user\n");
  await writeFile(path.join(f.root, ".env"), "private");
  const p = await f.request();
  assert.equal(p.status, "ready");
  const anonymous = new NextRequest("http://localhost/api/conversations/" + f.chat.id + "/terminal-recovery", {
    method: "POST", headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify({ action: "apply", grantId: f.grant.id, runIds: [f.run.id], path: f.name, version: p.version, hunkIds: [0] }),
  });
  assert.equal((await POST(anonymous, { params: Promise.resolve({ id: f.chat.id }) })).status, 401);
  for (const extra of [{ path: ".env" }, { path: "other.ts" }, { path: "../escape" }, { runIds: ["other"] }]) {
    assert.equal((await f.request(extra)).status, "unavailable");
  }
  for (const hunkIds of [[], [0, 0], [-1], ["0"]]) {
    assert.equal((await f.post({ action: "apply", version: p.version, hunkIds })).status, 400);
  }
  assert.equal((await f.post({ action: "apply", version: p.version, hunkIds: [0], text: "injected" })).status, 400);
  const other = await db.chat.create({ data: { title: "Other", workspaceGrantId: f.grant.id } });
  assert.equal((await (await f.post({}, other.id)).json()).data.status, "unavailable");
  await db.chat.update({ where: { id: f.chat.id }, data: { workspaceGrantId: null } });
  assert.equal((await f.apply(p.version)).status, "unavailable");
  await revokeGrant(f.grant.id);
  assert.equal((await f.post({ action: "apply", version: p.version, hunkIds: [0] })).status, 403);
  assert.equal(await readFile(f.file, "utf8"), "user\n");
});

test("small changes at the 2 MiB limit restore from the index and larger inputs are refused", async t => {
  const f = await fixture(t);
  const tail = ("x".repeat(63) + "\n").repeat(32767);
  const baseline = "a".repeat(63) + "\n" + tail;
  const working = "b".repeat(63) + "\n" + tail;
  f.git("init", "-q");
  await writeFile(f.file, baseline);
  f.git("add", "--", f.name);
  await writeFile(f.file, working + "!");
  assert.equal((await f.request()).status, "unsupported");
  await writeFile(f.file, working);
  const preview = await f.request();
  assert.equal(preview.status, "ready");
  assert.equal(preview.hunks?.length, 1);
  const result = await f.apply(preview.version);
  assert.equal(result.status, "applied");
  assert.equal(sha256(await readFile(f.file)), sha256(Buffer.from(baseline)));
  assert.equal((await f.request(historyRequest(result, "undo"))).status, "undone");
  assert.equal(sha256(await readFile(f.file)), sha256(Buffer.from(working)));
  await writeFile(f.file, baseline + "!");
  f.git("add", "--", f.name);
  await writeFile(f.file, working);
  assert.equal((await f.request()).status, "unsupported");
});

test("partial recovery preserves mixed line endings and unselected changes byte for byte", async t => {
  const f = await fixture(t, Buffer.from("old\nsame\r\noriginal\n"));
  const working = Buffer.from("\uFEFFfirst\r\nsame\nmanual\r\n");
  await writeFile(f.file, working);
  const p = await f.request();
  assert.equal(p.status, "ready");
  assert.equal(p.hunks?.length, 2);
  const result = await f.apply(p.version);
  assert.equal(result.status, "applied");
  assert.deepEqual(await readFile(f.file), Buffer.from("\uFEFFold\r\nsame\nmanual\r\n"));
  assert.equal((await f.request(historyRequest(result, "undo"))).status, "undone");
  assert.deepEqual(await readFile(f.file), working);
});

test("replacing a terminal result in the same reply invalidates its preview even for the same path", async t => {
  const f = await fixture(t, Buffer.from("old\n"));
  await writeFile(f.file, "user\n");
  const preview = await f.request();
  assert.equal(preview.status, "ready");
  const replacement = decodePersistedAssistantToolMessage(f.message.content)!;
  replacement.tools[0].toolCallId = "another-call";
  await db.message.update({ where: { id: f.message.id }, data: { content: encodePersistedAssistantToolMessage(replacement) } });
  assert.equal((await f.apply(preview.version)).status, "changed");
  assert.equal(await readFile(f.file, "utf8"), "user\n");
  const fresh = await f.request();
  assert.equal(fresh.status, "ready");
  assert.equal((await f.apply(fresh.version)).status, "applied");
  assert.equal(await readFile(f.file, "utf8"), "old\n");
});

test("a discarded terminal result never authorizes a write", async t => {
  const f = await fixture(t, Buffer.from("old\n"));
  await writeFile(f.file, "user\n");
  const p = await f.request();
  assert.equal(p.status, "ready");
  await db.message.delete({ where: { id: f.message.id } });
  assert.equal((await f.apply(p.version)).status, "unavailable");
  assert.equal(await readFile(f.file, "utf8"), "user\n");
});

test("missing content, intent to add, binary files and hard links provide no writable preview", async t => {
  const f = await fixture(t);
  assert.equal((await f.request()).status, "deleted");
  await writeFile(f.file, "only copy");
  assert.equal((await f.request()).status, "no-git");
  f.git("init", "-q");
  assert.equal((await f.request()).status, "untracked");
  f.git("add", "-N", "--", f.name);
  assert.equal((await f.request()).status, "unsupported");
  f.git("add", "--", f.name);
  await writeFile(f.file, Buffer.from([0, 1]));
  assert.equal((await f.request()).status, "unsupported");
  await link(f.file, f.file + ".linked");
  assert.equal((await f.request()).status, "unavailable");
});
