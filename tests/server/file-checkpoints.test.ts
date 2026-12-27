import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, beforeEach, test, type TestContext } from "node:test";
import { NextRequest } from "next/server";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";

const cleanup = createTestDatabase();
const { db } = await import("@/db");
const { createGrant, listGrants, revokeGrant } = await import("@/lib/local-files/grants");
const { bindTerminalApproval, runTerminalCommand, checkTerminalCommand, stopTerminalCommand } = await import("@/lib/terminal/runtime");
const { captureFileSnapshot, compareFileSnapshots, FILE_SNAPSHOT_LIMITS } = await import("@/lib/terminal/file-changes");
const { applyProjectEdit, bindProjectEdit } = await import("@/lib/project-files/service");
const { contentHash } = await import("@/lib/project-files/text");
const { editApprovedExternalFile, externalEditInput, externalReadInput, prepareExternalFileApproval, readApprovedExternalFile } = await import("@/lib/project-files/external");
const { applyRedo, applyUndo, editHunks, previewRedo, previewUndo, takeUndoContext, undoStates } = await import("@/lib/checkpoints/undo");
const { pruneCheckpoints } = await import("@/lib/checkpoints/prune");
const { prepareEditCheckpoint } = await import("@/lib/checkpoints/record");
const { commitFile } = await import("@/lib/checkpoints/commit");
const { readFileRecoveryMetadata } = await import("@/lib/checkpoints/file-metadata");
const { createPrivateWindowsDirectory, readWindowsFileMetadata } = await import("@/lib/local-files/windows-file-security");
const { withFileWriteLock } = await import("@/lib/local-files/file-writes");
const { fileVersionIdentity } = await import("@/lib/local-files/safe-path");
const { hasBlob, putBlob, readBlob, sha256, checkpointRoot } = await import("@/lib/checkpoints/store");
const preferencesRoute = await import("@/app/api/checkpoint-preferences/route");
const undoRoute = await import("@/app/api/conversations/[id]/undo/route");

const roots: string[] = [];
const win = process.platform === "win32";

async function workspace() {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ria-checkpoints-"))); roots.push(root);
  const grant = await createGrant({ path: root });
  const chat = await db.chat.create({ data: { title: "Undo", workspaceGrantId: grant.id } });
  const run = await db.agentRun.create({ data: { chatId: chat.id, status: "running", goal: "Undo test" } });
  return { root, grantId: grant.id, chatId: chat.id, runId: run.id };
}
const command = async (where: { grantId: string; chatId: string; runId: string }, text: string) =>
  runTerminalCommand(await bindTerminalApproval({ grantId: where.grantId, command: text }), undefined, where.runId, { chatId: where.chatId });
async function editWithTool(where: Awaited<ReturnType<typeof workspace>>, relative: string, content: string) {
  const target = path.join(where.root, relative);
  const old = existsSync(target) ? readFileSync(target, "utf8") : undefined;
  const edit = old === undefined ? { content }
    : { expectedHash: contentHash(Buffer.from(old)), edits: [{ oldText: old, newText: content }] };
  await applyProjectEdit(await bindProjectEdit({ grantId: where.grantId, path: relative, ...edit }), undefined, where);
}
const undoRequest = (chatId: string, body: unknown) => undoRoute.POST(new NextRequest(`http://localhost/api/conversations/${chatId}/undo`, {
  method: "POST", headers: { host: "localhost", cookie: localAccessCookie(), "content-type": "application/json" }, body: JSON.stringify(body),
}), { params: Promise.resolve({ id: chatId }) });

beforeEach((t: TestContext) => {
  process.env.APP_RUNTIME = "test";
  globalThis.__riaRateLimitStore?.clear();
  t.mock.method(console, "error", () => {});
});
after(async () => {
  for (const grant of await listGrants()) await revokeGrant(grant.id);
  await db.$disconnect();
  for (const root of roots) {
    if (path.dirname(root) !== realpathSync.native(tmpdir()) || !path.basename(root).startsWith("ria-checkpoints-")) throw new Error("Unexpected checkpoint test directory");
    rmSync(root, { recursive: true, force: true });
  }
  cleanup();
});

async function hunkFixture() {
  const where = await workspace();
  const file = path.join(where.root, "file.txt");
  const before = "one\r\nseparator\r\ntwo\r\n", after = "ONE\r\nseparator\r\nTWO\r\n";
  writeFileSync(file, before);
  await editWithTool(where, "file.txt", "ONE\r\nseparator\r\ntwo\r\n");
  await editWithTool(where, "file.txt", after);
  const { chatId, grantId, runId } = where;
  const target = { grantId, runIds: [runId], path: "file.txt" };
  const preview = () => editHunks(chatId, { ...target, action: "hunk-preview" });
  const apply = (version: string, ids: number[], redo = false) => editHunks(chatId, {
    ...target, action: redo ? "hunk-redo" : "hunk-undo", ids, version,
  });
  return { ...where, before, after, target, file, preview, apply, read: () => readFileSync(file, "utf8") };
}

test("hunk undo spans several edits, rejects stale selections and composes with whole undo and redo", async () => {
  const f = await hunkFixture();
  const { chatId, target } = f;
  const preview = await f.preview();
  assert.equal(preview.status, "ready");
  assert.equal(preview.hunks?.length, 2);
  assert.equal((await undoRequest(chatId, { ...target, action: "hunk-undo", version: preview.version, ids: [0, 0] })).status, 400);
  assert.equal((await f.apply(preview.version!, [8])).status, "changed");
  const request = await undoRequest(chatId, { ...target, action: "hunk-undo", version: preview.version, ids: [0] });
  assert.equal((await request.json()).data.status, "applied");
  assert.equal(f.read(), "one\r\nseparator\r\nTWO\r\n");
  assert.equal((await f.apply(preview.version!, [0])).status, "changed");
  assert.equal((await undoStates(chatId, target.runIds))[0].partial, true);
  assert.match(takeUndoContext(chatId), /selected changes undone/);
  const partial = await f.preview();
  assert.deepEqual(partial.hunks?.map(h => h.undone), [true, false]);
  assert.equal((await f.apply(partial.version!, [0], true)).status, "applied");
  assert.equal(f.read(), f.after);
  assert.equal((await f.apply((await f.preview()).version!, [1])).status, "applied");
  assert.equal((await applyUndo(chatId, target.runIds))[0].status, "undone");
  assert.equal(f.read(), f.before);
  assert.equal((await applyRedo(chatId, target.runIds))[0].status, "redone");
  assert.equal(f.read(), f.after);
  assert.equal((await f.apply((await f.preview()).version!, [0, 1])).status, "applied");
  assert.equal(f.read(), f.before);
  assert.equal((await applyRedo(chatId, target.runIds))[0].status, "redone");
  assert.equal(f.read(), f.after);
});

test("hunk undo remains available after redo even if pruning discarded the original while undone", async () => {
  const f = await hunkFixture();
  const original = sha256(Buffer.from(f.before));
  assert.equal((await f.apply((await f.preview()).version!, [0, 1])).status, "applied");
  const { removeBlob } = await import("@/lib/checkpoints/store");
  await removeBlob(original);
  assert.equal(await hasBlob(original), false);
  assert.equal((await applyRedo(f.chatId, f.target.runIds))[0].status, "redone");
  assert.equal((await f.preview()).hunks?.length, 2);
  assert.equal(await hasBlob(original), true);
});

test("a partial undo reports an expired redo endpoint even when another path retains the first version", async () => {
  const f = await hunkFixture();
  const { pinBlobs, saveStoreLimit } = await import("@/lib/checkpoints/store");
  assert.equal((await f.apply((await f.preview()).version!, [0])).status, "applied");
  const partial = readFileSync(f.file);
  try {
    using _otherWriter = await pinBlobs([sha256(Buffer.from(f.before))]);
    await saveStoreLimit(0);
    await pruneCheckpoints();
  } finally { await saveStoreLimit(2048); }
  assert.deepEqual(await readBlob(sha256(Buffer.from(f.before))), Buffer.from(f.before));
  assert.equal(await hasBlob(sha256(Buffer.from(f.after))), false);
  for (const state of [undoStates, previewUndo, applyUndo]) {
    const [result] = await state(f.chatId, f.target.runIds);
    assert.equal(result.status, "not-kept");
    assert.equal(result.reason, "expired");
    assert.ok(!result.selectableHunks);
  }
  assert.deepEqual(readFileSync(f.file), partial);
});

test("hunk undo protects adjacent manual changes, omits overlapping edits and rejects changed previews", async () => {
  const f = await hunkFixture();
  const pending = await f.preview();
  writeFileSync(f.file, "mine\r\nseparator\r\nTWO\r\nextra\r\n");
  assert.equal((await f.apply(pending.version!, [1])).status, "changed");
  const partial = await f.preview();
  assert.equal(partial.skipped, 1);
  assert.deepEqual(partial.hunks?.map(h => h.id), [1]);
  assert.equal((await f.apply(partial.version!, [0])).status, "changed");
  assert.equal((await f.apply(partial.version!, [1])).status, "applied");
  assert.equal(f.read(), "mine\r\nseparator\r\ntwo\r\nextra\r\n");
  assert.equal((await applyUndo(f.chatId, f.target.runIds))[0].status, "changed");
  assert.equal((await f.apply((await f.preview()).version!, [1], true)).status, "applied");
  assert.equal(f.read(), "mine\r\nseparator\r\nTWO\r\nextra\r\n");
});

test("hunk undo checks the selected workspace, checkpoint ownership, file identity and recording failures", async () => {
  const f = await hunkFixture();
  const p = await f.preview();
  const other = await workspace();
  assert.equal((await editHunks(other.chatId, { ...f.target, action: "hunk-preview" })).status, "unavailable");
  await db.chat.update({ where: { id: f.chatId }, data: { workspaceGrantId: other.grantId } });
  await assert.rejects(f.apply(p.version!, [1]), { code: "FORBIDDEN" });
  await db.chat.update({ where: { id: f.chatId }, data: { workspaceGrantId: f.grantId } });
  await db.$executeRawUnsafe(`CREATE TRIGGER "refuse_hunks" BEFORE UPDATE OF "fileMetadata" ON "file_checkpoints" BEGIN SELECT RAISE(ABORT, 'cannot save undo'); END`);
  try {
    assert.equal((await f.apply(p.version!, [0])).status, "not-kept");
    assert.equal(f.read(), f.after);
  } finally { await db.$executeRawUnsafe(`DROP TRIGGER "refuse_hunks"`); }
  const prior = await f.preview();
  assert.equal(prior.status, "ready");
  renameSync(f.file, f.file + ".old");
  writeFileSync(f.file, f.after);
  assert.equal((await f.apply(prior.version!, [0])).status, "changed");
  assert.equal((await f.preview()).status, "unavailable");
  assert.equal(f.read(), f.after);
  await revokeGrant(f.grantId);
  assert.equal((await f.preview()).status, "unavailable");
});

test("hunk undo declines ambiguous repeats, altered insertion gaps and unterminated lines before later additions", async () => {
  const { planEditHunks } = await import("@/lib/project-files/restore-hunks");
  const plan = (before: string, after: string, current: string) =>
    planEditHunks(Buffer.from(before), Buffer.from(after), Buffer.from(current), []);
  assert.equal(plan("old", "new\n", "new\nmanual\n").hunks.length, 0);
  assert.equal(plan("a\nb\nc\n", "a\nc\n", "a\nmanual\nc\n").hunks.length, 0);
  const repeated = "a\nb\nc\nnew\nd\ne\nf\n";
  assert.equal(plan(repeated.replace("new", "old"), repeated, repeated.repeat(2)).hunks.length, 0);
  const mixed = (s: string) => Buffer.from("\uFEFF" + s, "utf16le");
  const original = mixed("old\r\nmiddle\nend\r\n"), edited = mixed("new\r\nmiddle\nEND\r\n");
  const subset = planEditHunks(original, edited, edited, []).apply([0]);
  assert.deepEqual(subset, mixed("old\r\nmiddle\nEND\r\n"));
  assert.deepEqual(planEditHunks(original, edited, subset, [0]).apply([0]), edited);
});

test("hunk undo without a workspace preserves the one-file binding and supports linked whole redo", async () => {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ria-checkpoints-"))); roots.push(root);
  const { id: chatId } = await db.chat.create({ data: { title: "One file" } });
  const { id: runId } = await db.agentRun.create({ data: { chatId, goal: "Two edits" } });
  const file = path.join(root, "notes.txt");
  writeFileSync(file, "one\nseparator\ntwo\n");
  const { grantId, path: name } = await editOneFile(chatId, runId, file, "ONE\nseparator\nTWO\n");
  const target = { grantId, runIds: [runId], path: name };
  const preview = await editHunks(chatId, { ...target, action: "hunk-preview" });
  assert.equal(preview.hunks?.length, 2);
  const result = await editHunks(chatId, { ...target, action: "hunk-undo", version: preview.version!, ids: [0] });
  assert.equal(result.status, "applied");
  assert.equal(readFileSync(file, "utf8"), "one\nseparator\nTWO\n");
  assert.equal((await applyUndo(chatId, [runId]))[0].status, "undone");
  assert.equal(readFileSync(file, "utf8"), "one\nseparator\ntwo\n");
  assert.equal((await applyRedo(chatId, [runId]))[0].status, "redone");
  assert.equal(readFileSync(file, "utf8"), "ONE\nseparator\nTWO\n");
});

test("concurrent terminal observations cannot undo a manual edit or another tool's write", async () => {
  const where = await workspace();
  const sibling = await db.agentRun.create({ data: { chatId: where.chatId, status: "running", goal: "Another terminal command" } });
  const editing = await db.agentRun.create({ data: { chatId: where.chatId, status: "running", goal: "Edit an attributed file" } });
  const syncDir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ria-checkpoints-"))); roots.push(syncDir);
  const resume = path.join(syncDir, "resume");
  const quoted = "'" + resume.replaceAll("'", win ? "''" : "'\\''") + "'";
  const text = win
    ? "[Console]::WriteLine('ready'); while (-not [IO.File]::Exists(" + quoted + ")) { Start-Sleep -Milliseconds 20 }"
    : "printf 'ready\\n'; while [ ! -f " + quoted + " ]; do sleep 0.02; done";
  writeFileSync(path.join(where.root, "manual.txt"), "before");
  const ids: string[] = [];
  try {
    for (const runId of [where.runId, sibling.id]) {
      const bound = await bindTerminalApproval({ grantId: where.grantId, command: text, runInBackground: true, timeoutSeconds: 15 });
      const command = await runTerminalCommand(bound, undefined, runId, { chatId: where.chatId });
      ids.push(command.id);
    }
    for (const id of ids) {
      const deadline = Date.now() + 5_000;
      while (!(await checkTerminalCommand(id, where.chatId)).newStdout.includes("ready")) {
        assert.ok(Date.now() < deadline, "command started after its first snapshot");
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }
    writeFileSync(path.join(where.root, "manual.txt"), "my changes");
    await editWithTool({ ...where, runId: editing.id }, "tool.txt", "tool output");
    writeFileSync(resume, "finish");
    for (const id of ids) {
      const ended = await checkTerminalCommand(id, where.chatId, 10);
      assert.equal(ended.status, "completed", ended.newStderr);
      assert.deepEqual(ended.fileChanges?.files.map(file => file.path).sort(), ["manual.txt", "tool.txt"]);
    }
    const toolOnly = [where.runId, sibling.id];
    assert.deepEqual(await undoStates(where.chatId, toolOnly), []);
    assert.deepEqual(await previewUndo(where.chatId, toolOnly), []);
    assert.deepEqual(await applyUndo(where.chatId, toolOnly), []);
    const all = [...toolOnly, editing.id];
    assert.deepEqual((await previewUndo(where.chatId, all)).map(item => item.path), ["tool.txt"]);
    assert.deepEqual((await applyUndo(where.chatId, all)).map(item => [item.path, item.status]), [["tool.txt", "undone"]]);
    assert.equal(readFileSync(path.join(where.root, "manual.txt"), "utf8"), "my changes");
    assert.equal(existsSync(path.join(where.root, "tool.txt")), false);
    assert.match(takeUndoContext(where.chatId), /tool\.txt/);
    assert.equal(takeUndoContext(where.chatId), "");
  } finally {
    for (const id of ids) await stopTerminalCommand(id, where.chatId);
  }
});

test("a file changed after the turn is left alone and reported, while the others are undone", async () => {
  const where = await workspace();
  writeFileSync(path.join(where.root, "a.txt"), "a1");
  writeFileSync(path.join(where.root, "b.txt"), "b1");
  await editWithTool(where, "a.txt", "a2");
  await editWithTool(where, "b.txt", "b2");
  writeFileSync(path.join(where.root, "b.txt"), "edited by the user");
  const results = await applyUndo(where.chatId, [where.runId]);
  assert.deepEqual(Object.fromEntries(results.map(item => [item.path, item.status])), { "a.txt": "undone", "b.txt": "changed" });
  assert.equal(readFileSync(path.join(where.root, "a.txt"), "utf8"), "a1");
  assert.equal(readFileSync(path.join(where.root, "b.txt"), "utf8"), "edited by the user");
  // The file that was left keeps its row, so it is still reported, not silently dropped.
  assert.deepEqual((await previewUndo(where.chatId, [where.runId])).map(item => [item.path, item.status]), [["b.txt", "changed"]]);
});

test("UTF-16 workspace edits preserve the original encoding and can be undone and redone byte for byte", async () => {
  const { readProjectFile } = await import("@/lib/project-files/service");
  const { readProjectDiff, projectDiffInput } = await import("@/lib/project-files/project-diff");
  const { searchProjectFiles, searchProjectFilesInput } = await import("@/lib/project-files/discovery");
  for (const encoding of ["utf-16le", "utf-16be"] as const) {
    const where = await workspace();
    const filename = "windows.txt";
    const target = path.join(where.root, filename);
    const encode = (text: string) => {
      const bytes = Buffer.from(`\uFEFF${text}`, "utf16le");
      return encoding === "utf-16be" ? bytes.swap16() : bytes;
    };
    const text = encoding === "utf-16le" ? "🌻 before\r\nsecond\r\n" : "🌻 before\r\nsecond\n";
    const original = encode(text);
    const edited = encode(text.replace("before", "已更新"));
    writeFileSync(target, original);
    const args = { grantId: where.grantId, path: filename };
    const source = await readProjectFile({ ...args, startLine: 1, lineCount: 2 });
    assert.equal(source.encoding, encoding);
    assert.equal(source.bom, true);
    const found = await searchProjectFiles(searchProjectFilesInput.parse({ grantId: where.grantId, literal: "before" }));
    assert.deepEqual(found.matches.map(hit => [hit.path, hit.line, hit.column, hit.hash]), [[filename, 1, 4, source.hash]]);
    for (const newText of ["invalid\0text", "\uD800"]) {
      await assert.rejects(bindProjectEdit({ ...args, expectedHash: source.hash, edits: [{ oldText: "before", newText }] }), { code: "VALIDATION_ERROR" });
      assert.deepEqual(readFileSync(target), original);
    }
    const bound = await bindProjectEdit({ ...args, expectedHash: source.hash, edits: [{ oldText: "before", newText: "已更新" }] });
    assert.match(bound.binding!.diff, /已更新/);
    await applyProjectEdit(bound, undefined, where);
    assert.deepEqual(readFileSync(target), edited);
    const diff = await readProjectDiff(projectDiffInput.parse({ ...args, scope: "run", runId: where.runId }), where);
    assert.ok("files" in diff && JSON.stringify(diff.files).includes("已更新"));
    assert.equal((await applyUndo(where.chatId, [where.runId]))[0]?.status, "undone");
    assert.deepEqual(readFileSync(target), original);
    assert.equal((await applyRedo(where.chatId, [where.runId]))[0]?.status, "redone");
    assert.deepEqual(readFileSync(target), edited);
    writeFileSync(target, encode("before\r\n").subarray(2));
    const unmarked = await readProjectFile({ ...args, startLine: 1, lineCount: 2 });
    assert.equal(unmarked.bom, false);
    assert.equal(unmarked.encoding, encoding);
    assert.equal(unmarked.lines[0].text, "before");
    writeFileSync(target, Buffer.from([0, 1, 2, 3, 4]));
    await assert.rejects(readProjectFile({ ...args, startLine: 1, lineCount: 2 }), { reason: "not-text" });
  }
});

test("undo combines attributed writes across runs and refuses a later untracked version", async () => {
  const where = await workspace();
  const file = path.join(where.root, "math.ts");
  writeFileSync(file, "v1");
  await editWithTool(where, "math.ts", "v2");
  const second = await db.agentRun.create({ data: { chatId: where.chatId, status: "running", goal: "Finish the edit" } });
  await editWithTool({ ...where, runId: second.id }, "math.ts", "v3");
  await editWithTool(where, "fresh.md", "# New\n");
  const runs = [where.runId, second.id];
  writeFileSync(file, "manual update");
  assert.deepEqual((await previewUndo(where.chatId, runs)).find(item => item.path === "math.ts")?.status, "changed");
  writeFileSync(file, "v3");
  const results = await applyUndo(where.chatId, runs);
  assert.deepEqual(Object.fromEntries(results.map(item => [item.path, [item.action, item.status]])), { "math.ts": ["restore", "undone"], "fresh.md": ["delete", "undone"] });
  assert.equal(readFileSync(file, "utf8"), "v1");
  assert.equal(existsSync(path.join(where.root, "fresh.md")), false);
});

async function editOneFile(chatId: string, runId: string, target: string, content: string, position = 1) {
  const owner = { chatId, runId, toolCallId: "read-" + position };
  const fields = { path: target, reason: "Update the approved text" };
  const read = await readApprovedExternalFile(externalReadInput.parse(await prepareExternalFileApproval("readExternalProjectFile", fields, chatId)), owner);
  await db.agentStep.create({ data: { runId, position, kind: "tool", toolName: "readExternalProjectFile",
    toolCallId: owner.toolCallId, state: "done", output: read } });
  const edit = { ...fields, content, expectedHash: read.hash, readRunId: runId, readCallId: owner.toolCallId };
  return editApprovedExternalFile(externalEditInput.parse(await prepareExternalFileApproval("editExternalProjectFile", edit, chatId)), owner);
}

test("a chat without a workspace can undo and redo one approved file independently of a namesake", async () => {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ria-checkpoints-"))); roots.push(root);
  const chat = await db.chat.create({ data: { title: "One file" } });
  const other = await db.chat.create({ data: { title: "Unrelated" } });
  const run = await db.agentRun.create({ data: { chatId: chat.id, goal: "Update the two texts" } });
  const paths = ["A", "B"].map(folder => {
    mkdirSync(path.join(root, folder));
    const target = path.join(root, folder, "项目 notes.txt");
    writeFileSync(target, "原文\n");
    return target;
  });
  const first = await editOneFile(chat.id, run.id, paths[0], "草稿\n");
  await editOneFile(chat.id, run.id, paths[0], "新内容\n", 2);
  const second = await editOneFile(chat.id, run.id, paths[1], "新内容\n", 3);
  assert.notEqual(first.grantId, second.grantId);
  const request = async (action: string, id = chat.id) => {
    const response = await undoRequest(id, { action, runIds: [run.id], files: [{ grantId: first.grantId, path: first.path }] });
    assert.equal(response.status, 200);
    return (await response.json()).data.files.map((item: { status: string }) => item.status);
  };
  assert.deepEqual(await request("undo", other.id), []);
  assert.deepEqual(await request("preview"), ["ready"]);
  assert.deepEqual(await request("undo"), ["undone"]);
  assert.deepEqual(await request("undo"), []);
  assert.deepEqual(paths.map(file => readFileSync(file, "utf8")), ["原文\n", "新内容\n"]);
  assert.deepEqual(await request("redo-preview"), ["ready"]);
  assert.deepEqual(await request("redo"), ["redone"]);
  assert.deepEqual(await request("redo"), []);
  assert.deepEqual(paths.map(file => readFileSync(file, "utf8")), ["新内容\n", "新内容\n"]);
  assert.equal((await db.chat.findUniqueOrThrow({ where: { id: chat.id } })).workspaceGrantId, null);
});

test("external undo and redo reject another file at the same path even with identical text", async () => {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ria-checkpoints-"))); roots.push(root);
  const chat = await db.chat.create({ data: { title: "Removed target" } });
  const run = await db.agentRun.create({ data: { chatId: chat.id, goal: "Edit" } });
  for (const redo of [false, true]) {
    const target = path.join(root, redo ? "redo.txt" : "undo.txt");
    writeFileSync(target, "original");
    const { grantId, path: name } = await editOneFile(chat.id, run.id, target, "updated", redo ? 2 : 1);
    const selection = [{ grantId, path: name }];
    if (redo) assert.equal((await applyUndo(chat.id, [run.id], selection))[0].status, "undone");
    const preview = redo ? previewRedo : previewUndo;
    assert.equal((await preview(chat.id, [run.id], selection))[0].status, "ready");
    const text = readFileSync(target, "utf8");
    renameSync(target, target + ".saved");
    writeFileSync(target, text);
    assert.equal((await preview(chat.id, [run.id], selection))[0].status, "changed");
    assert.equal((await (redo ? applyRedo : applyUndo)(chat.id, [run.id], selection))[0].status, "changed");
    assert.equal(readFileSync(target, "utf8"), text);
  }
});

for (const scope of ["external", "workspace"]) for (const redo of [false, true]) test(`an open editor saving after the original is checked prevents ${scope} ${redo ? "redo" : "undo"}`, async () => {
  const where = await workspace();
  const { root, chatId, runId } = where;
  const file = path.join(root, "note.txt");
  writeFileSync(file, "initial");
  if (scope === "external") {
    await db.chat.update({ where: { id: chatId }, data: { workspaceGrantId: null } });
    await editOneFile(chatId, runId, file, "updated");
  } else await editWithTool(where, "note.txt", "updated");
  if (redo) assert.equal((await applyUndo(chatId, [runId]))[0].status, "undone");
  const editor = await fs.open(file, "r+");
  const { stat, readFile } = fs;
  let saved = false;
  async function save() {
    if (saved) return;
    saved = true;
    await editor.write("newsave", 0);
    await editor.sync();
  }
  try {
    // Exercise both the initial read and the subsequent snapshot storage.
    if (redo) {
      fs.readFile = (async (...args: Parameters<typeof readFile>) => {
        const data = await readFile(...args);
        if (String(args[0]).endsWith(".aside")) await save();
        return data;
      }) as typeof readFile;
    } else {
      const hash = sha256(Buffer.from("updated"));
      fs.stat = (async (...args: Parameters<typeof stat>) => {
        if (String(args[0]).includes(hash)) await save();
        return stat(...args);
      }) as typeof stat;
    }
    syncBuiltinESMExports();
    const [result] = await (redo ? applyRedo : applyUndo)(chatId, [runId]);
    assert.ok(saved);
    assert.equal(result.status, "changed");
    assert.equal(readFileSync(file, "utf8"), "newsave");
    assert.deepEqual(readdirSync(root), ["note.txt"]);
    assert.equal(!!(await db.fileCheckpoint.findFirstOrThrow({ where: { runId } })).undoneAt, redo);
  } finally {
    fs.stat = stat;
    fs.readFile = readFile;
    syncBuiltinESMExports();
    await editor.close();
  }
});

test("a rolled-back single-file undo leaves the original edit recoverable", async () => {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ria-checkpoints-"))); roots.push(root);
  const chat = await db.chat.create({ data: { title: "Retry undo" } });
  const run = await db.agentRun.create({ data: { chatId: chat.id, goal: "Update notes" } });
  const file = path.join(root, "private.txt");
  writeFileSync(file, "original", { mode: 0o600 });
  await editOneFile(chat.id, run.id, file, "edited");
  await db.$executeRawUnsafe(`CREATE TRIGGER "refuse_version" BEFORE UPDATE OF "fileMetadata" ON "file_checkpoints" BEGIN SELECT RAISE(ABORT, 'cannot save version'); END`);
  try {
    assert.equal((await applyUndo(chat.id, [run.id]))[0].status, "failed");
  } finally { await db.$executeRawUnsafe(`DROP TRIGGER "refuse_version"`); }
  assert.equal(readFileSync(file, "utf8"), "edited");
  assert.equal((await applyUndo(chat.id, [run.id]))[0].status, "undone");
  assert.equal(readFileSync(file, "utf8"), "original");
  if (!win) assert.equal(statSync(file).mode & 0o777, 0o600);
});

test("adjacent external and workspace edits can be undone and redone separately or together", async () => {
  const where = await workspace();
  const { root, chatId, grantId } = where;
  const target = path.join(root, "notes.txt");
  writeFileSync(target, "one");
  const choose = (workspaceGrantId: string | null) => db.chat.update({ where: { id: chatId }, data: { workspaceGrantId } });
  const second = await db.agentRun.create({ data: { chatId, goal: "Workspace edit" } });
  const third = await db.agentRun.create({ data: { chatId, goal: "External edit" } });
  await choose(null);
  await editOneFile(chatId, where.runId, target, "two");
  await choose(grantId);
  await editWithTool({ ...where, runId: second.id }, "notes.txt", "three");
  await choose(null);
  await editOneFile(chatId, third.id, target, "four");
  const ids = [where.runId, second.id, third.id];
  for (const id of [...ids].reverse()) assert.equal((await applyUndo(chatId, [id]))[0].status, "undone");
  assert.equal(readFileSync(target, "utf8"), "one");
  for (const id of ids) assert.equal((await applyRedo(chatId, [id]))[0].status, "redone");
  assert.equal(readFileSync(target, "utf8"), "four");
  assert.equal((await applyUndo(chatId, ids))[0].status, "undone");
  assert.equal(readFileSync(target, "utf8"), "one");
  assert.equal((await applyRedo(chatId, ids))[0].status, "redone");
  assert.equal(readFileSync(target, "utf8"), "four");
});

test("workspace and external edits of the same file share one undo and redo chain", async () => {
  const first = await workspace(), other = await workspace();
  const name = "shared.txt", target = path.join(first.root, name);
  await applyProjectEdit(await bindProjectEdit({ grantId: first.grantId, path: name, content: "initial\n" }), undefined, first);
  await db.chat.update({ where: { id: first.chatId }, data: { workspaceGrantId: other.grantId } });
  const second = await db.agentRun.create({ data: { chatId: first.chatId, status: "running", goal: "Finish the shared file" } });
  const owner = { chatId: first.chatId, runId: second.id, toolCallId: "approved-external-read" };
  const read = { path: target, reason: "Use the current version before writing" };
  const readInput = await prepareExternalFileApproval("readExternalProjectFile", read, first.chatId);
  const result = await readApprovedExternalFile(externalReadInput.parse(readInput), owner);
  await db.agentStep.create({ data: { runId: owner.runId, position: 1, kind: "tool", toolName: "readExternalProjectFile",
    toolCallId: owner.toolCallId, state: "done", output: result } });
  const edit = { ...read, content: "updated\n", expectedHash: result.hash, readRunId: result.readRunId, readCallId: result.readCallId };
  const editInput = await prepareExternalFileApproval("editExternalProjectFile", edit, first.chatId);
  await editApprovedExternalFile(externalEditInput.parse(editInput), owner);
  const runIds = [first.runId, second.id];
  assert.deepEqual((await applyUndo(first.chatId, runIds, [{ path: name, grantId: first.grantId }])).map(item => [item.status, item.action]), [["undone", "delete"]]);
  assert.equal(existsSync(target), false);
  assert.deepEqual((await applyRedo(first.chatId, runIds)).map(item => item.status), ["redone"]);
  assert.equal(readFileSync(target, "utf8"), "updated\n");
  chmodSync(target, 0o444);
  try {
    const readOnlyInput = await prepareExternalFileApproval("readExternalProjectFile", read, first.chatId);
    const readOnlyOwner = { ...owner, toolCallId: "read-only-external-file" };
    const readOnly = await readApprovedExternalFile(externalReadInput.parse(readOnlyInput), readOnlyOwner);
    await db.agentStep.create({ data: { runId: owner.runId, position: 2, kind: "tool", toolName: "readExternalProjectFile",
      toolCallId: readOnlyOwner.toolCallId, state: "done", output: readOnly } });
    await assert.rejects(prepareExternalFileApproval("editExternalProjectFile", { ...edit, expectedHash: readOnly.hash, readCallId: readOnly.readCallId }, first.chatId), /只读/);
    const denied = await applyUndo(first.chatId, runIds);
    assert.deepEqual(denied.map(item => [item.status, item.reason]), [["failed", "locked"]]);
    assert.equal(readFileSync(target, "utf8"), "updated\n");
    assert.equal(statSync(target).mode & 0o222, 0);
  } finally { chmodSync(target, 0o644); }
});

test("Windows external edits, undo and redo keep access rules, integrity labels and data streams", { skip: !win }, async () => {
  const where = await workspace();
  const outside = await workspace();
  // The target is short enough for ordinary file tools, but the protected staging directory's
  // random suffix makes it longer than the legacy Windows directory limit.
  const directory = path.join(outside.root, "nested-" + "x".repeat(Math.max(1, 215 - outside.root.length - 8)));
  // A custom TEMP may allow ordinary writes but not setting integrity labels.
  await createPrivateWindowsDirectory(directory);
  const file = path.join(directory, "外部 notes.txt");
  const stream = `${file}:ria-属性`;
  const original = "original content\n", edited = "edited\n", metadata = "stream contents";
  writeFileSync(file, original);
  writeFileSync(stream, metadata);

  const shell = path.join(process.env.SystemRoot || "C:/Windows", "System32/WindowsPowerShell/v1.0/powershell.exe");
  const security = (rules = "") => execFileSync(shell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(`
    $ErrorActionPreference = 'Stop'
    $sections = [Security.AccessControl.AccessControlSections]'Access,Owner,Group'
    $file = $env:RIA_CHECKPOINT_TEST_FILE
    $acl = [IO.File]::GetAccessControl($file, $sections)
    ${rules}
    [IO.File]::GetAccessControl($file, $sections).GetSecurityDescriptorSddlForm($sections)
  `, "utf16le").toString("base64")], { encoding: "utf8", env: { ...process.env, RIA_CHECKPOINT_TEST_FILE: file } }).trim();
  const inherited = security();
  const explicit = security(`
    $guest = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-546')
    $acl.SetAccessRuleProtection($true, $true)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($guest, 'WriteData', 'Deny'))
    [IO.File]::SetAccessControl($file, $acl)
  `);
  assert.notEqual(explicit, inherited);
  const icacls = path.join(process.env.SystemRoot || "C:/Windows", "System32", "icacls.exe");
  const beforeLabel = (await readWindowsFileMetadata(file)).label;
  execFileSync(icacls, [file, "/setintegritylevel", "L"]);
  const { label } = await readWindowsFileMetadata(file);
  assert.ok(label);
  assert.notEqual(label, beforeLabel);
  const verify = async (body: string) => {
    assert.equal(readFileSync(file, "utf8"), body);
    assert.equal(readFileSync(stream, "utf8"), metadata);
    assert.equal(security(), explicit);
    assert.equal((await readWindowsFileMetadata(file)).label, label);
  };

  const owner = { ...where, toolCallId: "external-acl-read" };
  const fields = { path: file, reason: "Update the approved text" };
  const read = await readApprovedExternalFile(externalReadInput.parse(await prepareExternalFileApproval("readExternalProjectFile", fields, where.chatId)), owner);
  await db.agentStep.create({ data: { runId: owner.runId, position: 1, kind: "tool", toolName: "readExternalProjectFile",
    toolCallId: owner.toolCallId, state: "done", output: read } });
  const edit = { ...fields, content: edited, expectedHash: read.hash, readRunId: read.readRunId, readCallId: read.readCallId };
  await editApprovedExternalFile(externalEditInput.parse(await prepareExternalFileApproval("editExternalProjectFile", edit, where.chatId)), owner);
  await verify(edited);
  assert.deepEqual((await applyUndo(where.chatId, [where.runId])).map(item => item.status), ["undone"]);
  await verify(original);
  assert.deepEqual((await applyRedo(where.chatId, [where.runId])).map(item => item.status), ["redone"]);
  await verify(edited);
  assert.deepEqual(readdirSync(directory), ["外部 notes.txt"]);
});

test("Windows checkpoint rollback preserves later access rules and same-length stream changes", { skip: !win }, async () => {
  for (const changed of ["none", "access", "stream"] as const) {
    const where = await workspace();
    const file = path.join(where.root, "notes.txt");
    const stream = `${file}:ria-checkpoint-test`;
    writeFileSync(file, "original");
    writeFileSync(stream, "old");
    const originalAccess = (await readWindowsFileMetadata(file)).access;
    const commit = await commitFile(file, sha256(Buffer.from("original")), {
      hash: sha256(Buffer.from("edited")),
      write: async temporary => { writeFileSync(temporary, "edited", { flag: "wx" }); return true; },
    }, { preserveWindowsMetadata: true });
    assert.equal(commit.status, "done");
    const icacls = path.join(process.env.SystemRoot || "C:/Windows", "System32", "icacls.exe");
    if (changed === "access") execFileSync(icacls, [file, "/deny", "*S-1-5-32-546:(WD)"]);
    if (changed === "stream") writeFileSync(stream, "new");
    const { access } = await readWindowsFileMetadata(file);
    assert.equal(await commit.revert(), changed === "none");
    assert.equal((await readWindowsFileMetadata(file)).access, changed === "none" ? originalAccess : access);
    assert.equal(readFileSync(file, "utf8"), changed === "none" ? "original" : "edited");
    assert.equal(readFileSync(stream, "utf8"), changed === "stream" ? "new" : "old");
    const kept = leftovers(where.root);
    if (changed === "none") assert.deepEqual(kept, []);
    else {
      assert.equal(kept.length, 1);
      assert.equal(readFileSync(path.join(where.root, kept[0]), "utf8"), "original");
    }
  }
});

test("a terminal walk reports changes without storing old or new file contents", async () => {
  const where = await workspace();
  const previous = "before-a-terminal-command";
  const next = "after-a-terminal-command";
  writeFileSync(path.join(where.root, "one.txt"), previous);
  const result = await command(where, win ? "[IO.File]::WriteAllText('one.txt', '" + next + "')" : "printf %s '" + next + "' > one.txt");
  assert.equal(result.status, "completed", result.stderr);
  assert.deepEqual(result.fileChanges?.files.map(file => [file.path, file.kind]), [["one.txt", "modified"]]);
  assert.equal(await db.fileCheckpoint.count({ where: { grantId: where.grantId } }), 0);
  assert.equal(await hasBlob(sha256(Buffer.from(previous))), false);
  assert.equal(await hasBlob(sha256(Buffer.from(next))), false);
  const before = await captureFileSnapshot(where.root);
  const again = await captureFileSnapshot(where.root);
  assert.equal(again.files.get("one.txt"), before.files.get("one.txt"), "unchanged metadata reuses the hash");
});

test("a terminal snapshot that reaches its content budget reports partial observations", async t => {
  const where = await workspace();
  const { readBytes } = FILE_SNAPSHOT_LIMITS;
  t.after(() => { Object.assign(FILE_SNAPSHOT_LIMITS, { readBytes }); });
  Object.assign(FILE_SNAPSHOT_LIMITS, { readBytes: 4 });
  const file = path.join(where.root, "large.txt");
  writeFileSync(file, "before");
  const before = await captureFileSnapshot(where.root);
  writeFileSync(file, "different size");
  writeFileSync(path.join(where.root, "new.txt"), "new");
  const after = await captureFileSnapshot(where.root);
  const changes = compareFileSnapshots(before, after);
  assert.equal(changes.complete, false);
  assert.deepEqual(changes.files.map(entry => [entry.path, entry.kind]), [["large.txt", "modified"], ["new.txt", "created"]]);
});

test("pruning cannot discard reused content between preparation and publication across paths", async () => {
  const where = await workspace();
  const before = Buffer.from("old bytes\r\n".repeat(1024)), after = Buffer.from("recorded bytes\r\n");
  for (const bytes of [before, after]) await putBlob(bytes);
  const first = await prepareEditCheckpoint(where, { path: "first.txt", before, after });
  const second = await prepareEditCheckpoint({ ...where, chatId: "missing" }, { path: "second.txt", before, after });
  assert.equal(await second.record(), "record-failed");
  const file = path.join(where.root, "first.txt");
  writeFileSync(file, after);
  const metadata = await readFileRecoveryMetadata(file);
  await pruneCheckpoints(Date.now() + 15 * 60_000);
  assert.equal(await first.record(), "tracked");
  assert.equal((await applyUndo(where.chatId, [where.runId]))[0].status, "undone");
  assert.deepEqual(readFileSync(file), before);
  assert.deepEqual(await readFileRecoveryMetadata(file), metadata);
  assert.equal((await applyRedo(where.chatId, [where.runId]))[0].status, "redone");
  assert.deepEqual(readFileSync(file), after);
  assert.deepEqual(await readFileRecoveryMetadata(file), metadata);
});

test("enumeration leaves a temporary snapshot intact until publication", async () => {
  const bytes = Buffer.from("active snapshot");
  const { listBlobs } = await import("@/lib/checkpoints/store");
  const rename = fs.rename;
  let observed = false;
  try {
    fs.rename = async (from, to) => {
      if (String(from).endsWith(".tmp")) {
        observed = true;
        await listBlobs();
        await pruneCheckpoints(Date.now() + 15 * 60_000);
      }
      return rename(from, to);
    };
    syncBuiltinESMExports();
    assert.deepEqual(await readBlob(await putBlob(bytes)), bytes);
    assert.ok(observed);
  } finally {
    fs.rename = rename;
    syncBuiltinESMExports();
  }
});

test("pruning rechecks references published while the cache was being scanned", async () => {
  const where = await workspace();
  const before = Buffer.from("recorded during enumeration");
  const prepared = await prepareEditCheckpoint(where, { path: "removed.txt", before, after: null });
  const readdir = fs.readdir;
  let recorded = false;
  try {
    fs.readdir = (async (...args: Parameters<typeof readdir>) => {
      if (!recorded && args[0] === path.join(checkpointRoot(), "blobs")) {
        recorded = true;
        assert.equal(await prepared.record(), "tracked");
      }
      return readdir(...args);
    }) as typeof readdir;
    syncBuiltinESMExports();
    await pruneCheckpoints(Date.now() + 15 * 60_000);
    assert.equal(recorded, true);
  } finally {
    fs.readdir = readdir;
    syncBuiltinESMExports();
  }
  assert.equal((await applyUndo(where.chatId, [where.runId]))[0].status, "undone");
  assert.deepEqual(readFileSync(path.join(where.root, "removed.txt")), before);
});

test("a publisher arriving after deletion starts keeps a fresh copy before recording", async () => {
  const where = await workspace();
  const before = Buffer.from("publish after prune claims the file");
  const hash = await putBlob(before);
  const target = path.join(checkpointRoot(), "blobs", hash.slice(0, 2), hash);
  const remove = fs.rm;
  let pending: ReturnType<typeof prepareEditCheckpoint> | undefined;
  try {
    fs.rm = async (name, options) => {
      if (name === target) pending = prepareEditCheckpoint(where, { path: "removed.txt", before, after: null });
      return remove(name, options);
    };
    syncBuiltinESMExports();
    await pruneCheckpoints(Date.now() + 15 * 60_000);
    assert.ok(pending);
    assert.equal(await (await pending).record(), "tracked");
  } finally {
    fs.rm = remove;
    syncBuiltinESMExports();
  }
  assert.equal((await applyUndo(where.chatId, [where.runId]))[0].status, "undone");
  assert.deepEqual(readFileSync(path.join(where.root, "removed.txt")), before);
});

test("capacity eviction skips pending writes and undo or redo publication, then expires released versions", async () => {
  const where = await workspace();
  const { saveStoreLimit } = await import("@/lib/checkpoints/store");
  const file = path.join(where.root, "quota.bin");
  const before = Buffer.from([0, 250, 19]), after = Buffer.from([8, 90, 33]);
  writeFileSync(file, after);
  const metadata = await readFileRecoveryMetadata(file);
  const prepared = await prepareEditCheckpoint(where, { path: "quota.bin", before, after });
  const rename = fs.rename;
  let pruned = 0;
  try {
    await saveStoreLimit(0);
    await pruneCheckpoints();
    assert.deepEqual(await readBlob(sha256(before)), before);
    assert.deepEqual(await readBlob(sha256(after)), after);
    assert.equal(await prepared.record(), "tracked");
    fs.rename = async (from, to) => {
      await rename(from, to);
      if (from === file) { await pruneCheckpoints(); pruned++; }
    };
    syncBuiltinESMExports();
    assert.equal((await applyUndo(where.chatId, [where.runId]))[0].status, "undone");
    assert.deepEqual(readFileSync(file), before);
    assert.deepEqual(await readFileRecoveryMetadata(file), metadata);
    assert.equal((await applyRedo(where.chatId, [where.runId]))[0].status, "redone");
    assert.deepEqual(readFileSync(file), after);
    assert.deepEqual(await readFileRecoveryMetadata(file), metadata);
    assert.equal(pruned, 2);
    await pruneCheckpoints();
    assert.equal(await hasBlob(sha256(before)), false);
    assert.equal((await previewUndo(where.chatId, [where.runId]))[0].status, "not-kept");
  } finally {
    fs.rename = rename;
    syncBuiltinESMExports();
    await saveStoreLimit(2048);
  }
});

test("an abandoned write and a failed recording both release their reservations", async () => {
  const where = await workspace();
  const before = Buffer.from("abandoned write"), after = Buffer.from("abandoned endpoint");
  {
    using prepared = await prepareEditCheckpoint(where, { path: "cancelled.txt", before, after });
    assert.equal(prepared.snapshotFailure, null);
  }
  const failed = await prepareEditCheckpoint({ ...where, chatId: "missing" }, { path: "failed.txt", before, after });
  assert.equal(await failed.record(), "record-failed");
  await pruneCheckpoints(Date.now() + 15 * 60_000);
  assert.equal(await hasBlob(sha256(before)), false);
  assert.equal(await hasBlob(sha256(after)), false);
});

test("checkpoint cleanup requested during a backup waits for exclusive access to end", async () => {
  const { exclusiveDataOperation } = await import("@/lib/server/data-operations");
  const orphan = await putBlob(Buffer.from("a retired version awaiting cleanup"));
  const file = path.join(checkpointRoot(), "blobs", orphan.slice(0, 2), orphan);
  utimesSync(file, new Date(0), new Date(0));
  await exclusiveDataOperation(async () => {
    await pruneCheckpoints();
    await pruneCheckpoints();
    assert.equal(await hasBlob(orphan), true);
  });
  // Releasing exclusivity starts the deferred pass. It owns the workspace
  // through its last filesystem write, just like an ordinary pruning pass.
  await assert.rejects(exclusiveDataOperation(async () => {}), { code: "CONFLICT" });
  await pruneCheckpoints();
  assert.equal(await hasBlob(orphan), false);
  await exclusiveDataOperation(async () => {});
});

test("pruning drops expired rows and content nothing needs, and revoking a folder drops its checkpoints", async () => {
  const where = await workspace();
  writeFileSync(path.join(where.root, "p.txt"), "first");
  await editWithTool(where, "p.txt", "second");
  const orphan = await putBlob(Buffer.from(`orphan ${Date.now()}`));
  const blobFile = path.join(checkpointRoot(), "blobs", orphan.slice(0, 2), orphan);
  const old = new Date(Date.now() - 60 * 60_000);
  utimesSync(blobFile, old, old);
  await db.fileCheckpoint.updateMany({ where: { chatId: where.chatId }, data: { createdAt: new Date(Date.now() - 15 * 24 * 60 * 60_000) } });
  await pruneCheckpoints();
  assert.equal(await db.fileCheckpoint.count({ where: { chatId: where.chatId } }), 0, "rows past the retention go");
  assert.equal(await hasBlob(orphan), false, "content nothing refers to goes");

  await editWithTool(where, "p.txt", "third");
  assert.equal(await db.fileCheckpoint.count({ where: { grantId: where.grantId } }), 1);
  await revokeGrant(where.grantId);
  assert.equal(await db.fileCheckpoint.count({ where: { grantId: where.grantId } }), 0);
});

test("the undo route previews without changing anything, applies on request and validates its input", async () => {
  const where = await workspace();
  writeFileSync(path.join(where.root, "r.txt"), "one");
  await editWithTool(where, "r.txt", "two");
  assert.equal((await undoRequest(where.chatId, { runIds: [] , action: "preview" })).status, 400);
  assert.equal((await undoRequest(where.chatId, { runIds: ["../x"], action: "preview" })).status, 400);
  assert.equal((await undoRequest("missing-chat", { runIds: [where.runId], action: "preview" })).status, 404);
  const preview = await undoRequest(where.chatId, { runIds: [where.runId], action: "preview" });
  assert.equal(preview.status, 200);
  assert.deepEqual((await preview.json()).data.files.map((item: { status: string }) => item.status), ["ready"]);
  assert.equal(readFileSync(path.join(where.root, "r.txt"), "utf8"), "two");
  const applied = await undoRequest(where.chatId, { runIds: [where.runId], action: "undo" });
  assert.deepEqual((await applied.json()).data.files.map((item: { status: string }) => item.status), ["undone"]);
  assert.equal(readFileSync(path.join(where.root, "r.txt"), "utf8"), "one");
  // Another conversation's runs are not this conversation's to undo.
  const other = await db.chat.create({ data: { title: "Other" } });
  assert.deepEqual((await (await undoRequest(other.id, { runIds: [where.runId], action: "undo" })).json()).data.files, []);
});

test("legacy terminal observations are excluded from new undo, with redo available for existing undos", async () => {
  const where = await workspace();
  const owner = { chatId: where.chatId, runId: where.runId, grantId: where.grantId, root: where.root, source: "terminal" };
  const beforeHash = await putBlob(Buffer.from("old content"));
  const afterHash = await putBlob(Buffer.from("current content"));
  for (const [name, undone] of [["active.txt", false], ["previously-undone.txt", true]] as const) {
    writeFileSync(path.join(where.root, name), undone ? "old content" : "current content");
    await db.fileCheckpoint.create({ data: { ...owner, path: name, kind: "modified", restorable: true, beforeHash, afterHash,
      undoneAt: undone ? new Date() : null } });
  }
  assert.deepEqual((await undoStates(where.chatId, [where.runId])).map(item => [item.path, item.status]), [["previously-undone.txt", "undone"]]);
  assert.deepEqual(await previewUndo(where.chatId, [where.runId]), []);
  assert.deepEqual(await applyUndo(where.chatId, [where.runId], [{ grantId: where.grantId, path: "active.txt" }]), []);
  assert.equal(readFileSync(path.join(where.root, "active.txt"), "utf8"), "current content");

  assert.deepEqual((await previewRedo(where.chatId, [where.runId])).map(item => [item.path, item.status]), [["previously-undone.txt", "ready"]]);
  assert.deepEqual((await applyRedo(where.chatId, [where.runId])).map(item => item.status), ["redone"]);
  assert.equal(readFileSync(path.join(where.root, "previously-undone.txt"), "utf8"), "current content");
  assert.deepEqual(await previewUndo(where.chatId, [where.runId]), []);
});

test("the checkpoint store compresses content when it reduces storage", async () => {
  const text = Buffer.from("const repeated = 1;\n".repeat(5000));
  const hash = await putBlob(text);
  const shard = path.join(checkpointRoot(), "blobs", hash.slice(0, 2));
  assert.ok(readdirSync(shard).includes(hash + ".gz"));
  assert.deepEqual(await readBlob(hash), text);
});

test("the undo storage limit is read and changed through its route, only to one of the offered sizes", async () => {
  const request = (method: string, body?: unknown) => new NextRequest("http://localhost/api/checkpoint-preferences", {
    method, headers: { host: "localhost", cookie: localAccessCookie(), "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const read = await (await preferencesRoute.GET(request("GET"))).json();
  assert.equal(read.data.limitMb, 2048);
  assert.equal(typeof read.data.usedBytes, "number");
  assert.equal((await preferencesRoute.PUT(request("PUT", { limitMb: 3000 }))).status, 400);
  const saved = await (await preferencesRoute.PUT(request("PUT", { limitMb: 5120 }))).json();
  assert.equal(saved.data.limitMb, 5120);
  assert.equal((await db.checkpointPreference.findUniqueOrThrow({ where: { id: "local" } })).limitMb, 5120);
  await preferencesRoute.PUT(request("PUT", { limitMb: 2048 }));
});

test("an undo can be redone while the file is as the undo left it, and the card's states come from the records alone", async () => {
  const where = await workspace();
  writeFileSync(path.join(where.root, "page.ts"), "v1");
  writeFileSync(path.join(where.root, "kept.txt"), "k1");
  await editWithTool(where, "page.ts", "v2");
  await editWithTool(where, "made.txt", "new");
  await editWithTool(where, "kept.txt", "k2");
  const before = await undoStates(where.chatId, [where.runId]);
  assert.deepEqual(before.map(item => [item.path, item.status, !!item.undone]).sort(), [
    ["kept.txt", "ready", false], ["made.txt", "ready", false], ["page.ts", "ready", false],
  ]);
  const files = ["page.ts", "made.txt"].map(file => ({ grantId: where.grantId, path: file }));
  await applyUndo(where.chatId, [where.runId], files);
  assert.equal(readFileSync(path.join(where.root, "page.ts"), "utf8"), "v1");
  assert.equal(existsSync(path.join(where.root, "made.txt")), false);
  const after = Object.fromEntries((await undoStates(where.chatId, [where.runId])).map(item => [item.path, [item.status, item.undone ?? false, item.redoable ?? false]]));
  assert.deepEqual(after, { "page.ts": ["undone", true, true], "made.txt": ["undone", true, true], "kept.txt": ["ready", false, false] });
  assert.deepEqual((await previewRedo(where.chatId, [where.runId])).map(item => item.status), ["ready", "ready"]);

  const redone = await applyRedo(where.chatId, [where.runId], files);
  assert.ok(redone.every(item => item.status === "redone"), JSON.stringify(redone));
  assert.equal(readFileSync(path.join(where.root, "page.ts"), "utf8"), "v2");
  assert.equal(readFileSync(path.join(where.root, "made.txt"), "utf8"), "new");
  assert.ok((await undoStates(where.chatId, [where.runId])).every(item => item.status === "ready" && !item.undone));
  assert.match(takeUndoContext(where.chatId), /redone/);

  // Undo again, then the user edits the file: redo leaves it alone.
  await applyUndo(where.chatId, [where.runId], [files[0]]);
  writeFileSync(path.join(where.root, "page.ts"), "edited after the undo");
  assert.deepEqual((await applyRedo(where.chatId, [where.runId], [files[0]])).map(item => [item.status, item.undone]), [["changed", true]]);
  assert.equal(readFileSync(path.join(where.root, "page.ts"), "utf8"), "edited after the undo");
  // The route reads states without the stricter limit and accepts the new actions only.
  const status = await undoRequest(where.chatId, { runIds: [where.runId], action: "status" });
  assert.equal(status.status, 200);
  assert.equal((await undoRequest(where.chatId, { runIds: [where.runId], action: "explode" })).status, 400);
  assert.equal((await undoRequest(where.chatId, { runIds: [where.runId], apply: true })).status, 400);
});

type WriteLocks = Map<string, Promise<unknown>>;
/**
 * Holds RiA's write lock on a file while `start` runs until it waits for that
 * lock (it has checked the file and is about to change it), then runs
 * `meanwhile` (another program writing the file) and lets it go on.
 */
async function whileWaitingToWrite<T>(absolute: string, start: () => Promise<T>, meanwhile: () => void): Promise<T> {
  let release!: () => void;
  const held = withFileWriteLock(absolute, () => new Promise<void>(resolve => { release = resolve; }));
  const locks = (globalThis as { __riaFileWriteLocks?: WriteLocks }).__riaFileWriteLocks!;
  const key = win ? absolute.toLowerCase() : absolute;
  const ours = locks.get(key);
  const pending = start();
  for (let turn = 0; locks.get(key) === ours; turn++) {
    if (turn > 100_000) throw new Error("the change never reached the file");
    await new Promise(resolve => setImmediate(resolve));
  }
  meanwhile();
  release();
  await held;
  return pending;
}
const leftovers = (root: string) => readdirSync(root, { recursive: true }).map(String).filter(name => name.includes(".ria-undo-") || name.includes(".ria-edit-"));

test("undo checks each file again as it changes it: a file rewritten or replaced meanwhile is kept, with its records", async () => {
  const where = await workspace();
  writeFileSync(path.join(where.root, "notes.txt"), "before");
  await editWithTool(where, "notes.txt", "after");
  await editWithTool(where, "old.txt", "created by the tool");
  const notes = path.join(where.root, "notes.txt"), old = path.join(where.root, "old.txt");
  const only = (file: string) => [{ grantId: where.grantId, path: file }];

  const rewritten = await whileWaitingToWrite(notes, () => applyUndo(where.chatId, [where.runId], only("notes.txt")), () => writeFileSync(notes, "the user's version"));
  assert.deepEqual(rewritten.map(item => item.status), ["changed"]);
  assert.equal(readFileSync(notes, "utf8"), "the user's version");
  const recreated = await whileWaitingToWrite(old, () => applyUndo(where.chatId, [where.runId], only("old.txt")), () => writeFileSync(old, "a new file with the same name"));
  assert.deepEqual(recreated.map(item => item.status), ["changed"]);
  assert.equal(readFileSync(old, "utf8"), "a new file with the same name");
  assert.ok((await db.fileCheckpoint.findMany({ where: { chatId: where.chatId } })).every(row => row.undoneAt === null), "nothing is marked undone");
  assert.deepEqual(leftovers(where.root), []);

  // Once the files are as the turn left them again, the same records undo them.
  writeFileSync(notes, "after");
  writeFileSync(old, "created by the tool");
  assert.ok((await applyUndo(where.chatId, [where.runId])).every(item => item.status === "undone"));
  assert.equal(readFileSync(notes, "utf8"), "before");
  assert.equal(existsSync(old), false);
  assert.deepEqual(leftovers(where.root), []);
});

test("redo checks the file again too, never writes over a file created meanwhile, and leaves exactly what the turn left", async () => {
  const where = await workspace();
  writeFileSync(path.join(where.root, "page.ts"), "line one\r\nline two\n");
  await editWithTool(where, "page.ts", "changed\r\nby the turn\n");
  await editWithTool(where, "made.txt", "created by the turn");
  const rows = await db.fileCheckpoint.findMany({ where: { chatId: where.chatId } });
  assert.ok((await applyUndo(where.chatId, [where.runId])).every(item => item.status === "undone"));
  const made = path.join(where.root, "made.txt");
  const redoMade = await whileWaitingToWrite(made, () => applyRedo(where.chatId, [where.runId], [{ grantId: where.grantId, path: "made.txt" }]), () => writeFileSync(made, "someone else's file"));
  assert.deepEqual(redoMade.map(item => [item.status, item.undone]), [["changed", true]]);
  assert.equal(readFileSync(made, "utf8"), "someone else's file");

  assert.deepEqual((await applyRedo(where.chatId, [where.runId], [{ grantId: where.grantId, path: "page.ts" }])).map(item => item.status), ["redone"]);
  assert.equal(sha256(readFileSync(path.join(where.root, "page.ts"))), rows.find(row => row.path === "page.ts")!.afterHash, "the same bytes the turn left");
  assert.deepEqual(leftovers(where.root), []);
});

test("RiA's own edit and an undo of the same file take turns, and the file and its records agree whichever goes first", async () => {
  const where = await workspace();
  const file = path.join(where.root, "math.ts");
  writeFileSync(file, "export const value = 1;\n");
  const first = await bindProjectEdit({ grantId: where.grantId, path: "math.ts", expectedHash: contentHash(readFileSync(file)), edits: [{ oldText: "1", newText: "2" }] });
  await applyProjectEdit(first, undefined, { chatId: where.chatId, runId: where.runId });
  const second = await bindProjectEdit({ grantId: where.grantId, path: "math.ts", expectedHash: contentHash(readFileSync(file)), edits: [{ oldText: "2", newText: "3" }] });
  const [undone, edited] = await Promise.allSettled([applyUndo(where.chatId, [where.runId]), applyProjectEdit(second)]);
  assert.equal(undone.status, "fulfilled");
  const status = undone.status === "fulfilled" ? undone.value[0]?.status : null;
  const marked = (await db.fileCheckpoint.findFirstOrThrow({ where: { chatId: where.chatId } })).undoneAt !== null;
  if (status === "undone") {
    assert.equal(edited.status, "rejected", "the edit was planned against content the undo replaced");
    assert.equal(readFileSync(file, "utf8"), "export const value = 1;\n");
    assert.equal(marked, true);
  } else {
    assert.equal(status, "changed");
    assert.equal(edited.status, "fulfilled");
    assert.equal(readFileSync(file, "utf8"), "export const value = 3;\n");
    assert.equal(marked, false);
  }
});

test("a file created by something else after the file tool planned a new file is not written over", async () => {
  const where = await workspace();
  const target = path.join(where.root, "fresh.md");
  const planned = await bindProjectEdit({ grantId: where.grantId, path: "fresh.md", content: "# From the model\n" });
  await assert.rejects(whileWaitingToWrite(target, () => applyProjectEdit(planned), () => writeFileSync(target, "the user's file")));
  assert.equal(readFileSync(target, "utf8"), "the user's file");
  assert.deepEqual(leftovers(where.root), []);
});

test("an outside save during a workspace edit's final checks is preserved", async () => {
  const where = await workspace();
  const target = path.join(where.root, "notes.txt");
  writeFileSync(target, "approved base\n");
  const planned = await bindProjectEdit({ grantId: where.grantId, path: "notes.txt", expectedHash: contentHash(readFileSync(target)), content: "approved change\n" });
  const verifyWorkspaceTarget = async () => { writeFileSync(target, "saved by the user\n"); };
  await assert.rejects(applyProjectEdit(planned, undefined, { ...where, verifyWorkspaceTarget }), { code: "CONFLICT" });
  assert.equal(readFileSync(target, "utf8"), "saved by the user\n");
  assert.equal(await db.fileCheckpoint.count({ where: { runId: where.runId } }), 0);
  assert.deepEqual(leftovers(where.root), []);
});

test("a save through the original handle during final authorization prevents publication", async () => {
  const { root } = await workspace();
  const target = path.join(root, "note.txt");
  writeFileSync(target, "updated");
  const editor = await fs.open(target, "r+");
  try {
    const result = await commitFile(target, sha256(Buffer.from("updated")), {
      hash: sha256(Buffer.from("initial")),
      write: async temporary => { await fs.writeFile(temporary, "initial", { flag: "wx" }); return true; },
    }, { fileVersion: fileVersionIdentity(await editor.stat({ bigint: true })),
      authorizePublish: async () => { await editor.write("newsave", 0); await editor.sync(); } });
    assert.equal(result.status, "changed");
    assert.equal(readFileSync(target, "utf8"), "newsave");
    assert.deepEqual(leftovers(root), []);
  } finally { await editor.close(); }
});

test("a save through the original handle after publication survives checkpoint cleanup", async () => {
  const { root } = await workspace();
  const target = path.join(root, "note.txt");
  writeFileSync(target, "updated");
  const editor = await fs.open(target, "r+");
  try {
    const result = await commitFile(target, sha256(Buffer.from("updated")), {
      hash: sha256(Buffer.from("initial")),
      write: async temporary => { await fs.writeFile(temporary, "initial", { flag: "wx" }); return true; },
    }, { fileVersion: fileVersionIdentity(await editor.stat({ bigint: true })), keep: true });
    assert.equal(result.status, "done");
    // The replacement is already visible, but the caller still has to record it.
    assert.equal(readFileSync(target, "utf8"), "initial");
    await editor.write("newsave", 0);
    await editor.sync();
    await result.finish();
    const kept = leftovers(root);
    assert.equal(kept.length, 1);
    assert.match(kept[0], /\.aside$/);
    assert.equal(readFileSync(path.join(root, kept[0]), "utf8"), "newsave");
    assert.equal(readFileSync(target, "utf8"), "initial");
  } finally { await editor.close(); }
});

test("when a newer file takes the target name, publication preserves it and identifies the retained original", async () => {
  const where = await workspace();
  const target = path.join(where.root, "notes.txt");
  writeFileSync(target, "base version");
  const planned = await bindProjectEdit({ grantId: where.grantId, path: "notes.txt", expectedHash: contentHash(readFileSync(target)), content: "approved edit" });
  let saves = 0;
  const verifyWorkspaceTarget = async () => {
    if (existsSync(target)) return;
    writeFileSync(target, "newer version", { flag: "wx" });
    saves++;
  };
  const owner = { ...where, verifyWorkspaceTarget };
  await assert.rejects(applyProjectEdit(planned, undefined, owner), error => {
    const [retained] = leftovers(where.root);
    assert.ok(retained);
    assert.ok(error instanceof Error && error.message.includes(retained));
    assert.equal(readFileSync(path.join(where.root, retained), "utf8"), "base version");
    return true;
  });
  assert.equal(saves, 1);
  assert.equal(readFileSync(target, "utf8"), "newer version");
  assert.equal(await db.fileCheckpoint.count({ where: { runId: where.runId } }), 0);
});

for (const conflict of [false, true]) test(`a failed read of a claimed file reports whether the original was put back (conflict ${conflict})`, async () => {
  const { root } = await workspace();
  const target = path.join(root, "notes.txt");
  writeFileSync(target, "original");
  const { readFile } = fs;
  const interrupted = new Error("read interrupted");
  try {
    fs.readFile = (async (...args: Parameters<typeof readFile>) => {
      if (String(args[0]).endsWith(".aside")) {
        if (conflict) writeFileSync(target, "outside save", { flag: "wx" });
        throw interrupted;
      }
      return readFile(...args);
    }) as typeof readFile;
    syncBuiltinESMExports();
    const pending = commitFile(target, sha256(Buffer.from("original")), null);
    if (!conflict) {
      await assert.rejects(pending, interrupted);
      assert.equal(readFileSync(target, "utf8"), "original");
      assert.deepEqual(leftovers(root), []);
    } else {
      const result = await pending;
      assert.equal(result.status, "changed");
      assert.ok(result.retainedOriginal);
      assert.equal(readFileSync(result.retainedOriginal, "utf8"), "original");
      assert.equal(readFileSync(target, "utf8"), "outside save");
    }
  } finally {
    fs.readFile = readFile;
    syncBuiltinESMExports();
  }
});

for (const preserve of [false, true]) test(`a concurrent same-content replacement never becomes the published version (metadata ${preserve})`, async () => {
  const { root } = await workspace();
  const target = path.join(root, "notes.txt");
  const newer = path.join(root, "editor-save.txt");
  writeFileSync(target, "original");
  writeFileSync(newer, "updated");
  const replacement = statSync(newer, { bigint: true });
  const metadata = preserve ? await readFileRecoveryMetadata(target) : undefined;
  const { link } = fs;
  try {
    fs.link = async (source, destination) => {
      await link(source, destination);
      if (destination === target && existsSync(newer)) renameSync(newer, target);
    };
    syncBuiltinESMExports();
    const result = await commitFile(target, sha256(Buffer.from("original")), {
      hash: sha256(Buffer.from("updated")), metadata,
      write: async temporary => { await fs.writeFile(temporary, "updated", { flag: "wx" }); return true; },
    });
    assert.equal(result.status, "changed");
    assert.ok(result.retainedOriginal);
    assert.equal(readFileSync(result.retainedOriginal, "utf8"), "original");
    assert.equal(statSync(target, { bigint: true }).ino, replacement.ino);
    assert.equal(readFileSync(target, "utf8"), "updated");
  } finally {
    fs.link = link;
    syncBuiltinESMExports();
  }
});

test("an exclusive copy replaced before publication keeps the other writer's version", async () => {
  const { root } = await workspace();
  const target = path.join(root, "notes.txt"), newer = path.join(root, "editor-save.txt");
  writeFileSync(newer, "same");
  const replacement = statSync(newer, { bigint: true });
  const { link, rm } = fs;
  let draft = "";
  try {
    fs.link = async () => { throw Object.assign(new Error("No hard links"), { code: "ENOTSUP" }); };
    fs.rm = async (name, options) => {
      if (name === draft && existsSync(target) && existsSync(newer)) renameSync(newer, target);
      await rm(name, options);
    };
    syncBuiltinESMExports();
    const result = await commitFile(target, null, {
      hash: sha256(Buffer.from("same")),
      write: async temporary => { draft = temporary; await fs.writeFile(temporary, "same", { flag: "wx" }); return true; },
    });
    assert.equal(result.status, "changed");
    assert.equal(statSync(target, { bigint: true }).ino, replacement.ino);
    assert.deepEqual(leftovers(root), []);
  } finally {
    fs.link = link;
    fs.rm = rm;
    syncBuiltinESMExports();
  }
});

test("exclusive copy fallback accepts a new identity when hard links are unavailable", async () => {
  const { root } = await workspace();
  const target = path.join(root, "notes.txt");
  const { link } = fs;
  try {
    fs.link = async () => { throw Object.assign(new Error("No hard links"), { code: "ENOTSUP" }); };
    syncBuiltinESMExports();
    const bytes = Buffer.from("multi-chunk 文件".repeat(16000));
    const result = await commitFile(target, null, {
      hash: sha256(bytes),
      write: async temporary => { await fs.writeFile(temporary, bytes, { flag: "wx" }); return true; },
    });
    assert.equal(result.status, "done");
    assert.equal(result.publishedVersion, fileVersionIdentity(statSync(target, { bigint: true })));
    assert.deepEqual(readFileSync(target), bytes);
    await result.finish();
    assert.deepEqual(leftovers(root), []);
  } finally {
    fs.link = link;
    syncBuiltinESMExports();
  }
});

test("a saved workspace edit reports whether its snapshot or undo record failed", async () => {
  const where = await workspace();
  const target = path.join(where.root, "notes.txt");
  const blobRoot = path.join(checkpointRoot(), "blobs");
  let before = "Original with a backup failure.";
  const shard = () => path.join(blobRoot, sha256(Buffer.from(before)).slice(0, 2));
  while (existsSync(shard())) before += " ";
  mkdirSync(blobRoot, { recursive: true });
  const blocker = shard();
  writeFileSync(blocker, "not a directory", { flag: "wx" });
  writeFileSync(target, before);
  const first = await bindProjectEdit({ grantId: where.grantId, path: "notes.txt", expectedHash: contentHash(Buffer.from(before)), content: "first saved edit" });
  try {
    const saved = await applyProjectEdit(first, undefined, where);
    assert.equal(saved.recovery, "snapshot-failed");
    assert.equal(readFileSync(target, "utf8"), "first saved edit");
    assert.deepEqual((await undoStates(where.chatId, [where.runId])).map(item => [item.status, item.reason]), [["not-kept", "snapshot-failed"]]);
  } finally { rmSync(blocker, { force: true }); }
  const second = await bindProjectEdit({ grantId: where.grantId, path: "notes.txt", expectedHash: contentHash(readFileSync(target)), content: "second saved edit" });
  await db.$executeRawUnsafe(`CREATE TRIGGER "test_refuse_edit_checkpoint" BEFORE INSERT ON "file_checkpoints" BEGIN SELECT RAISE(ABORT, 'test checkpoint failure'); END`);
  try {
    const saved = await applyProjectEdit(second, undefined, where);
    assert.equal(saved.recovery, "record-failed");
    assert.equal(readFileSync(target, "utf8"), "second saved edit");
    assert.equal(await db.fileCheckpoint.count({ where: { runId: where.runId } }), 1);
    assert.deepEqual(leftovers(where.root), []);
  } finally { await db.$executeRawUnsafe(`DROP TRIGGER "test_refuse_edit_checkpoint"`); }
});

test("a failed external edit checkpoint reports a successful rollback", async () => {
  const where = await workspace();
  const outside = await workspace();
  const target = path.join(outside.root, "notes.txt");
  writeFileSync(target, "original outside version");
  const owner = { chatId: where.chatId, runId: where.runId, toolCallId: "read-before-failed-edit" };
  const read = externalReadInput.parse(await prepareExternalFileApproval("readExternalProjectFile", { path: target, reason: "Read" }, where.chatId));
  const result = await readApprovedExternalFile(read, owner);
  await db.agentStep.create({ data: { runId: owner.runId, position: 0, kind: "tool", toolName: "readExternalProjectFile", toolCallId: owner.toolCallId, state: "done", output: result } });
  const edit = externalEditInput.parse(await prepareExternalFileApproval("editExternalProjectFile", {
    path: target, reason: "Edit", expectedHash: result.hash, readRunId: owner.runId, readCallId: owner.toolCallId, content: "proposed edit",
  }, where.chatId));
  await db.$executeRawUnsafe(`CREATE TRIGGER "test_refuse_external_checkpoint" BEFORE INSERT ON "file_checkpoints" BEGIN SELECT RAISE(ABORT, 'test checkpoint failure'); END`);
  try {
    await assert.rejects(editApprovedExternalFile(edit, owner), { code: "SERVICE_UNAVAILABLE", details: { path: target, recovery: "record-failed", restored: true } });
    assert.equal(readFileSync(target, "utf8"), "original outside version");
    assert.deepEqual(leftovers(outside.root), []);
  } finally { await db.$executeRawUnsafe(`DROP TRIGGER "test_refuse_external_checkpoint"`); }
});

test("an undo that cannot be recorded is taken back, so the file and its records still agree", async () => {
  const where = await workspace();
  const file = path.join(where.root, "notes.txt");
  writeFileSync(file, "before");
  await editWithTool(where, "notes.txt", "after");
  // The database refuses the record of the undo.
  await db.$executeRawUnsafe(`CREATE TRIGGER "test_refuse_undo" BEFORE UPDATE OF "undoneAt" ON "file_checkpoints" BEGIN SELECT RAISE(ABORT, 'refused for the test'); END`);
  let results;
  try { results = await applyUndo(where.chatId, [where.runId]); } finally { await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "test_refuse_undo"`); }
  assert.deepEqual(results.map(item => item.status), ["failed"]);
  assert.equal(readFileSync(file, "utf8"), "after", "the file is back as the turn left it");
  assert.equal((await db.fileCheckpoint.findFirstOrThrow({ where: { chatId: where.chatId } })).undoneAt, null);
  assert.deepEqual(leftovers(where.root), []);
  assert.deepEqual((await applyUndo(where.chatId, [where.runId])).map(item => item.status), ["undone"]);
  assert.equal(readFileSync(file, "utf8"), "before");
});

test("the commit step changes a file only while it is as expected, and can take its change back", async () => {
  const where = await workspace();
  const file = path.join(where.root, "a.txt");
  const content = (text: string) => ({ hash: sha256(Buffer.from(text)), write: async (temporary: string) => { writeFileSync(temporary, text, { flag: "wx" }); return true; } });
  writeFileSync(file, "mine");
  assert.equal((await commitFile(file, sha256(Buffer.from("expected")), content("new"))).status, "changed");
  assert.equal((await commitFile(file, null, content("new"))).status, "changed", "a file that should not exist is never written over");
  assert.equal((await commitFile(file, sha256(Buffer.from("mine")), { hash: "0".repeat(64), write: async () => false })).status, "missing-content");
  assert.equal(readFileSync(file, "utf8"), "mine");
  const done = await commitFile(file, sha256(Buffer.from("mine")), content("new"));
  assert.equal(done.status, "done");
  assert.equal(readFileSync(file, "utf8"), "new");
  assert.equal(done.status === "done" && await done.revert(), true);
  assert.equal(readFileSync(file, "utf8"), "mine");
  const removed = await commitFile(file, sha256(Buffer.from("mine")), null);
  assert.equal(removed.status, "done");
  if (removed.status === "done") await removed.finish();
  assert.equal(existsSync(file), false);
  assert.deepEqual(leftovers(where.root), []);
});

async function organizeFile(owner: { chatId: string; runId: string }, source: string, destination?: string) {
  const { applyExternalOrganize, prepareExternalOrganizeApproval } = await import("@/lib/project-files/external-organize");
  const approved = await prepareExternalOrganizeApproval({
    operation: destination ? "move" : "delete", path: source, destination, reason: "Organize a single file",
  }, owner.chatId);
  return applyExternalOrganize(approved, { ...owner, recordProgress: async () => {} });
}

test("a move between namesakes recovers both paths as one, including on conflicts and failed recording", async () => {
  const owner = await workspace();
  const { root } = await workspace();
  const source = path.join(root, "notes.txt"), destination = path.join(owner.root, "notes.txt");
  const { chatId, runId } = owner;
  writeFileSync(source, "original");
  await organizeFile(owner, source, destination);
  const states = await undoStates(chatId, [runId]);
  assert.equal(states.length, 2);
  assert.equal(states[0].pairedGrantId, states[1].grantId);
  assert.deepEqual(new Set(states.map(item => item.file?.cwd)), new Set([owner.root, root]));
  const selected = [states[0]];
  const preview = await previewUndo(chatId, [runId], selected);
  assert.equal(preview.length, 2);
  assert.ok(preview.every(item => item.status === "ready" && item.file?.external && item.file.cwd));
  writeFileSync(source, "unrelated");
  assert.deepEqual((await applyUndo(chatId, [runId], selected)).map(item => item.status), ["changed", "changed"]);
  assert.equal(readFileSync(destination, "utf8"), "original");
  assert.equal(readFileSync(source, "utf8"), "unrelated");
  await fs.unlink(source);
  await db.$executeRawUnsafe(`CREATE TRIGGER "test_refuse_move" BEFORE UPDATE ON "file_checkpoints" BEGIN SELECT RAISE(ABORT, 'test checkpoint failure'); END`);
  try {
    assert.deepEqual((await applyUndo(chatId, [runId])).map(item => item.status), ["failed", "failed"]);
    assert.equal(existsSync(source), false);
    assert.equal(readFileSync(destination, "utf8"), "original");
  } finally { await db.$executeRawUnsafe(`DROP TRIGGER "test_refuse_move"`); }
  assert.deepEqual((await applyUndo(chatId, [runId], selected)).map(item => item.status), ["undone", "undone"]);
  writeFileSync(destination, "unrelated");
  assert.deepEqual((await applyRedo(chatId, [runId], selected)).map(item => item.status), ["changed", "changed"]);
  assert.equal(readFileSync(source, "utf8"), "original");
  assert.equal(readFileSync(destination, "utf8"), "unrelated");
  await fs.unlink(destination);
  assert.deepEqual((await applyRedo(chatId, [runId], selected)).map(item => item.status), ["redone", "redone"]);
  await revokeGrant(owner.grantId);
  assert.deepEqual((await applyUndo(chatId, [runId])).map(item => item.status), ["folder-unavailable", "folder-unavailable"]);
  assert.equal(existsSync(source), false);
  assert.equal(readFileSync(destination, "utf8"), "original");
});

test("an approved deletion retains version links to an earlier edit and rejects a replaced parent", async () => {
  const owner = await workspace();
  const { root } = await workspace();
  const parent = path.join(root, "folder");
  mkdirSync(parent);
  const source = path.join(parent, "entry.txt");
  const { chatId, runId } = owner;
  writeFileSync(source, "initial");
  await editOneFile(chatId, runId, source, "edited");
  const deletion = await db.agentRun.create({ data: { chatId, goal: "Delete" } });
  await organizeFile({ chatId, runId: deletion.id }, source);
  assert.equal((await applyUndo(chatId, [deletion.id]))[0].status, "undone");
  assert.equal((await applyUndo(chatId, [runId]))[0].status, "undone");
  assert.equal(readFileSync(source, "utf8"), "initial");
  assert.equal((await applyRedo(chatId, [runId]))[0].status, "redone");
  assert.equal((await applyRedo(chatId, [deletion.id]))[0].status, "redone");
  renameSync(parent, parent + "-original");
  mkdirSync(parent);
  assert.equal((await applyUndo(chatId, [deletion.id]))[0].status, "folder-unavailable");
  assert.equal(existsSync(source), false);
});

test("an interrupted move never removes the last copy if the deletion checkpoint is absent", async () => {
  const owner = await workspace();
  const { root } = await workspace();
  const source = path.join(root, "source.txt"), destination = path.join(root, "destination.txt");
  writeFileSync(source, "remains");
  await organizeFile(owner, source, destination);
  await db.fileCheckpoint.deleteMany({ where: { runId: owner.runId, kind: "deleted" } });
  assert.equal((await applyUndo(owner.chatId, [owner.runId]))[0].status, "changed");
  assert.equal(readFileSync(destination, "utf8"), "remains");
  writeFileSync(source, "later edit");
  assert.equal((await applyUndo(owner.chatId, [owner.runId]))[0].status, "changed");
  assert.equal(readFileSync(destination, "utf8"), "remains");
  writeFileSync(source, "remains");
  assert.equal((await applyUndo(owner.chatId, [owner.runId]))[0].status, "undone");
  assert.equal(existsSync(destination), false);
  assert.equal(readFileSync(source, "utf8"), "remains");
  await fs.unlink(source);
  assert.equal((await applyRedo(owner.chatId, [owner.runId]))[0].status, "redone");
  assert.equal(readFileSync(destination, "utf8"), "remains");
});

test("consecutive moves keep their association through an invisible intermediate file on redo", async () => {
  const owner = await workspace();
  const { root } = await workspace();
  const [start, middle, end] = ["start", "middle", "end"].map(name => path.join(root, name + ".bin"));
  writeFileSync(start, "payload");
  await organizeFile(owner, start, middle);
  await organizeFile(owner, middle, end);
  const selection = (await undoStates(owner.chatId, [owner.runId])).slice(0, 1);
  assert.deepEqual((await applyUndo(owner.chatId, [owner.runId], selection)).map(item => item.status), ["undone", "undone"]);
  assert.deepEqual([start, middle, end].map(existsSync), [true, false, false]);
  assert.deepEqual((await applyRedo(owner.chatId, [owner.runId], selection)).map(item => item.status), ["redone", "redone"]);
  assert.deepEqual([start, middle, end].map(existsSync), [false, false, true]);
});

test("moves reusing a name require all visible files for undo and redo", async () => {
  const owner = await workspace();
  const { root } = await workspace();
  const { chatId, runId } = owner;
  const [a, b, c] = ["a", "b", "c"].map(name => path.join(root, name + ".txt"));
  writeFileSync(a, "first");
  writeFileSync(c, "second");
  await organizeFile(owner, a, b);
  await organizeFile(owner, c, a);
  const files = () => [a, b, c].map(file => existsSync(file) ? readFileSync(file, "utf8") : null);
  const states = await undoStates(chatId, [runId]);
  assert.equal(states.length, 3);
  assert.ok(states[0].moveGroup && states.every(item => item.moveGroup === states[0].moveGroup));
  const preview = await previewUndo(chatId, [runId], states.slice(0, 1));
  assert.equal(preview.length, 3);
  assert.ok(preview.every(item => item.moveGroup === states[0].moveGroup && item.status === "ready"));
  await assert.rejects(applyUndo(chatId, [runId], states.slice(0, 2)), { code: "CONFLICT" });
  assert.deepEqual(files(), ["second", "first", null]);
  assert.deepEqual((await applyUndo(chatId, [runId], preview)).map(item => item.status), Array(3).fill("undone"));
  assert.deepEqual(files(), ["first", null, "second"]);
  const undone = await undoStates(chatId, [runId]);
  assert.ok(undone.every(item => item.moveGroup === states[0].moveGroup && item.redoable));
  await assert.rejects(applyRedo(chatId, [runId], undone.slice(0, 1)), { code: "CONFLICT" });
  assert.deepEqual(files(), ["first", null, "second"]);
  assert.deepEqual((await applyRedo(chatId, [runId], undone)).map(item => item.status), Array(3).fill("redone"));
  assert.deepEqual(files(), ["second", "first", null]);
});

test("undo of a partial move respects the source parent and grant", async () => {
  const owner = await workspace();
  const { root } = await workspace();
  const parent = path.join(owner.root, "folder");
  mkdirSync(parent);
  const source = path.join(parent, "source.txt"), destination = path.join(root, "destination.txt");
  writeFileSync(source, "payload");
  await organizeFile(owner, source, destination);
  // Recreate the point when only the target's checkpoint exists.
  await db.fileCheckpoint.deleteMany({ where: { runId: owner.runId, kind: "deleted" } });
  writeFileSync(source, "payload");
  assert.equal((await previewUndo(owner.chatId, [owner.runId]))[0].status, "ready");
  renameSync(parent, parent + "-original");
  mkdirSync(parent);
  writeFileSync(source, "payload");
  assert.equal((await applyUndo(owner.chatId, [owner.runId]))[0].status, "changed");
  renameSync(parent, parent + "-replacement");
  renameSync(parent + "-original", parent);
  await revokeGrant(owner.grantId);
  assert.equal((await applyUndo(owner.chatId, [owner.runId]))[0].status, "changed");
  assert.equal(readFileSync(destination, "utf8"), "payload");
});
