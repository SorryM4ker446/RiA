import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { createTestDatabase } from "../helpers/database";

const cleanup = createTestDatabase();
process.env.APP_RUNTIME = "test";
const { db } = await import("@/db");
const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
const { bindBatchEdit, applyBatchEdit } = await import("@/lib/project-files/batch-edit");
const { bindOrganize, applyOrganize, organizeInput } = await import("@/lib/project-files/organize");
const { readProjectDiff, projectDiffInput } = await import("@/lib/project-files/project-diff");
const { contentHash } = await import("@/lib/project-files/text");
const { applyUndo, applyRedo, previewUndo } = await import("@/lib/checkpoints/undo");
const { createChatToolSet } = await import("@/tools/execution");
const { readFileRecoveryMetadata } = await import("@/lib/checkpoints/file-metadata");
type Result = import("@/lib/project-files/changes").ProjectChangeResult;

const roots: string[] = [];
async function fixture() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "ria-workspace-changes-")));
  roots.push(root);
  const grant = await createGrant({ path: root });
  const chat = await db.chat.create({ data: { title: "Review project files", workspaceGrantId: grant.id } });
  const run = await db.agentRun.create({ data: { chatId: chat.id, goal: "Review and edit files" } });
  return { root, grant, chatId: chat.id, runId: run.id, recordProgress: async (_: unknown) => {},
    file: (name: string) => path.join(root, name), review: (input: Partial<Parameters<typeof readProjectDiff>[0]>) =>
      readProjectDiff(projectDiffInput.parse({ ...input, grantId: grant.id }), { chatId: chat.id, runId: run.id }) };
}
after(async () => {
  for (const grant of await db.directoryGrant.findMany()) await revokeGrant(grant.id);
  await db.$disconnect();
  for (const root of roots) {
    if (path.dirname(root) !== await realpath(tmpdir()) || !path.basename(root).startsWith("ria-workspace-changes-")) throw new Error("Unexpected test directory");
    await rm(root, { recursive: true, force: true });
  }
  cleanup();
});

const edit = (path: string, before = "before\n", after = "after\n") => ({
  path, expectedHash: contentHash(Buffer.from(before)), edits: [{ oldText: before, newText: after }],
});

test("a contextual edit and managed formatting form a single reversible change without losing BOM or CRLF", async () => {
  const ws = await fixture();
  const { bindProjectEdit, applyProjectEdit } = await import("@/lib/project-files/service");
  const name = "app.ts", target = ws.file(name);
  const before = Buffer.from("\uFEFFconst a=1;\r\nconst b=1;\r\n", "utf16le");
  await writeFile(target, before);
  const request = { grantId: ws.grant.id, path: name, expectedHash: contentHash(before) };
  const patch = await bindProjectEdit({ ...request, edits: [
    { contextBefore: "const b=", oldText: "1", newText: "2", contextAfter: ";\n" },
    { contextAfter: "const a=", oldText: "", newText: "// totals\n" },
  ] });
  const saved = await applyProjectEdit(patch, undefined, ws);
  const next = { ...request, expectedHash: saved.hash, format: "typescript" };
  const preview = await bindProjectEdit({ ...next });
  assert.match(preview.binding.diff, /\+const b = 2;/);
  const formatted = await applyProjectEdit(JSON.parse(JSON.stringify(preview)), undefined, ws);
  const expected = Buffer.from("\uFEFF// totals\r\nconst a = 1;\r\nconst b = 2;\r\n", "utf16le");
  assert.deepEqual(await readFile(target), expected);
  assert.equal(formatted.recovery, "tracked");
  await assert.rejects(bindProjectEdit({ ...next, expectedHash: formatted.hash }), { code: "VALIDATION_ERROR" });
  assert.equal((await applyUndo(ws.chatId, [ws.runId]))[0]?.status, "undone");
  assert.deepEqual(await readFile(target), before);
  assert.equal((await applyRedo(ws.chatId, [ws.runId]))[0]?.status, "redone");
  assert.deepEqual(await readFile(target), expected);
});

test("context patches bind unchanged neighbors and reject ambiguous, overlapping or unanchored edits", async () => {
  const { applyEdits } = await import("@/lib/project-files/edits");
  const { editProjectFileInputSchema } = await import("@/lib/project-files/service");
  const source = { path: "doc", readTool: "readProjectFile" as const };
  const insert = { oldText: "", newText: "B", contextBefore: "A", contextAfter: "C" };
  assert.equal(applyEdits("AC", [insert], source).text, "ABC");
  assert.equal(applyEdits("AC", [{ ...insert, contextBefore: "AC", contextAfter: undefined }], source).text, "ACB");
  assert.throws(() => applyEdits("ACAC", [insert], source), { code: "VALIDATION_ERROR",
    details: { ...source, reason: "multiple-matches", ranges: [{ startLine: 1, lineCount: 1 }] } });
  assert.throws(() => applyEdits("AD", [insert], source), { code: "VALIDATION_ERROR",
    details: { ...source, reason: "text-not-found", ranges: [] } });
  assert.throws(() => applyEdits("AC", [insert, insert], source), { code: "VALIDATION_ERROR",
    details: { ...source, reason: "overlapping-edits", ranges: [{ startLine: 1, lineCount: 1 }] } });
  assert.throws(() => applyEdits("AC", [insert, { oldText: "AC", newText: "D" }], source), { code: "VALIDATION_ERROR",
    details: { ...source, reason: "overlapping-edits", ranges: [{ startLine: 1, lineCount: 1 }] } });
  for (const edits of [[{ oldText: "", newText: "B" }], [{ ...insert, replaceAll: true }]]) {
    assert.equal(editProjectFileInputSchema.safeParse({ grantId: "g", path: "doc", edits }).success, false);
  }
});

test("format previews fail closed on stale, mixed, invalid or unsupported input and require recovery", async () => {
  const ws = await fixture();
  const { bindProjectEdit, applyProjectEdit } = await import("@/lib/project-files/service");
  const name = "main.js", file = ws.file(name), text = "const a=42;\n";
  const input = { grantId: ws.grant.id, path: name, format: "typescript", expectedHash: contentHash(Buffer.from(text)) };
  await writeFile(file, text);
  await assert.rejects(bindProjectEdit({ ...input, content: "other" }));
  const bound = await bindProjectEdit({ ...input });
  await assert.rejects(applyProjectEdit(bound), { code: "SERVICE_UNAVAILABLE" });
  assert.equal(await readFile(file, "utf8"), text);
  await writeFile(file, "user save");
  await assert.rejects(applyProjectEdit(bound, undefined, ws), { code: "CONFLICT" });
  assert.equal(await readFile(file, "utf8"), "user save");
  for (const [path, content] of [["file.md", text], [name, "const a = ;"], [name, "const a=1;\nconst b=2;\r\n"]]) {
    await writeFile(ws.file(path), content);
    await assert.rejects(bindProjectEdit({ ...input, path, expectedHash: contentHash(Buffer.from(content)) }), { code: "VALIDATION_ERROR" });
    assert.equal(await readFile(ws.file(path), "utf8"), content);
  }
});

test("batch edits support separate contextual and formatting requests under one preview", async () => {
  const ws = await fixture();
  const before = "const n=1;\n";
  for (const name of ["a.ts", "b.ts"]) await writeFile(ws.file(name), before);
  const expectedHash = contentHash(Buffer.from(before));
  const request = await bindBatchEdit({ grantId: ws.grant.id, changes: [
    { path: "a.ts", expectedHash, format: "typescript" },
    { path: "b.ts", expectedHash, edits: [{ oldText: "1", contextBefore: "n=", newText: "3" }] },
  ] });
  assert.equal((await applyBatchEdit(request, ws)).status, "done");
  assert.equal(await readFile(ws.file("a.ts"), "utf8"), "const n = 1;\n");
  assert.equal(await readFile(ws.file("b.ts"), "utf8"), "const n=3;\n");
});

test("Git review uses separate HEAD, index and worktree evidence without changing the index", async () => {
  const ws = await fixture();
  const git = (args: string[], input?: string) => execFileSync("git", ["-C", ws.root, ...args], {
    encoding: "utf8", windowsHide: true, input, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "test@example.invalid" },
  }).trim();
  git(["init", "--quiet"]);
  await mkdir(ws.file("lost"));
  await writeFile(ws.file("code.txt"), "committed line\n");
  await writeFile(ws.file("lost/deleted.txt"), "tracked before deletion\n");
  git(["-c", "core.autocrlf=false", "add", "--", "code.txt", "lost/deleted.txt"]);
  const tree = git(["write-tree"]);
  const commit = git(["commit-tree", tree], "Fixture baseline\n");
  git(["update-ref", "HEAD", commit]);
  await writeFile(ws.file("code.txt"), "staged line\n");
  git(["-c", "core.autocrlf=false", "add", "--", "code.txt"]);
  await writeFile(ws.file("code.txt"), "working line\n");
  await rm(ws.file("lost/deleted.txt"));
  await writeFile(ws.file("extra.txt"), "untracked content");
  await writeFile(ws.file("image.bin"), Buffer.from([0, 255, 0, 6]));
  await writeFile(ws.file("many-lines.txt"), "\n".repeat(150_000));
  await writeFile(ws.file(".env"), "protected content");
  const index = await readFile(ws.file(".git/index"));
  const overview = await ws.review({ scope: "workspace" });
  assert.equal(overview.status, "ok");
  assert.ok("files" in overview);
  assert.deepEqual(overview.files.map(file => file.path), ["code.txt", "extra.txt", "image.bin", "lost/deleted.txt", "many-lines.txt"]);
  const report = JSON.stringify(await ws.review({ path: "code.txt" }));
  assert.match(report, /-committed line/);
  assert.match(report, /\+staged line/);
  assert.match(report, /-staged line/);
  assert.match(report, /\+working line/);
  assert.match(JSON.stringify(await ws.review({ path: "lost/deleted.txt" })), /\+\+\+ \/dev\/null/);
  assert.match(JSON.stringify(await ws.review({ path: "image.bin" })), /binary-or-unsupported/);
  assert.match(JSON.stringify(await ws.review({ path: "many-lines.txt" })), /diff truncated/);
  assert.deepEqual(await readFile(ws.file(".git/index")), index);
  await assert.rejects(ws.review({ path: ".env" }), { reason: "sensitive" });
  await mkdir(ws.file("sub"));
  const child = await createGrant({ path: ws.file("sub") });
  assert.equal((await readProjectDiff(projectDiffInput.parse({ grantId: child.id }))).status, "outside-workspace");
  const linked = await fixture();
  await writeFile(linked.file(".git"), `gitdir: ${ws.file(".git")}\n`);
  assert.equal((await linked.review({ scope: "workspace" })).status, "outside-workspace");
});

test("Git review honors per-file line-ending rules and leaves filter-dependent files unchecked", async () => {
  const ws = await fixture();
  const git = (args: string[], input?: string) => execFileSync("git", ["-C", ws.root, ...args], { encoding: "utf8", windowsHide: true, input,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
      GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "test@example.invalid" },
  }).trim();
  git(["init", "--quiet"]);
  git(["config", "core.autocrlf", "true"]);
  const empty = await ws.review({});
  assert.ok("files" in empty);
  assert.deepEqual(empty.files, []);
  await writeFile(ws.file(".gitattributes"), "raw.txt -text\nnormalized.txt text eol=lf\n");
  for (const file of ["raw.txt", "normalized.txt", "inferred.txt", "filtered.txt"]) await writeFile(ws.file(file), "line\n");
  git(["add", "--", "."]);
  const tree = git(["write-tree"]);
  git(["update-ref", "HEAD", git(["commit-tree", tree], "Fixture baseline\n")]);
  for (const file of ["raw.txt", "normalized.txt", "inferred.txt"]) await writeFile(ws.file(file), "line\r\n");
  assert.equal(git(["diff", "--name-only", "--", "*.txt"]), "raw.txt");
  await writeFile(ws.file(".gitattributes"), "raw.txt -text\nnormalized.txt text eol=lf\nfiltered.txt filter=external\n");
  const index = await readFile(ws.file(".git/index"));
  const report = await ws.review({});
  assert.ok("files" in report);
  assert.deepEqual(report.files.flatMap(file => "unstaged" in file && file.path.endsWith(".txt") ? [[file.path, file.unstaged]] : []),
    [["filtered.txt", "unchecked"], ["raw.txt", "modified"]]);
  const selected = await ws.review({ path: "raw.txt" });
  assert.match(JSON.stringify(selected), /metadata-or-line-endings/);
  assert.deepEqual(await readFile(ws.file(".git/index")), index);
  assert.equal(await readFile(ws.file("raw.txt"), "utf8"), "line\r\n");
});

test("workspace tool visibility and file-organization approval follow the conversation", async () => {
  const ws = await fixture();
  const review = { grantId: ws.grant.id };
  const edits = { ...review, changes: [edit("code.txt"), edit("test.txt")] };
  const organize = { ...review, operation: "mkdir", path: "new-folder" };
  const read = await createChatToolSet({ chatId: ws.chatId, toolIds: ["readProjectFile"] });
  assert.ok(read.readProjectDiff);
  assert.equal(read.editProjectFiles, undefined);
  assert.equal(read.organizeProjectFile, undefined);
  const write = await createChatToolSet({ chatId: ws.chatId, toolIds: ["editProjectFile", "organizeProjectFile"] });
  assert.ok(write.editProjectFiles);
  assert.ok(typeof write.organizeProjectFile.needsApproval === "function");
  for (const approvalRule of ["ask", "acceptEdits", "full"]) {
    await db.chat.update({ where: { id: ws.chatId }, data: { approvalRule } });
    assert.equal(await write.organizeProjectFile.needsApproval({ ...organize }, { toolCallId: "organize", messages: [] }), approvalRule !== "full", approvalRule);
  }
  await db.chat.update({ where: { id: ws.chatId }, data: { workspaceGrantId: null } });
  const noWorkspace = await createChatToolSet({ chatId: ws.chatId, toolIds: ["readProjectFile", "editProjectFile", "organizeProjectFile"] });
  for (const [id, input] of [["readProjectDiff", review], ["editProjectFiles", edits], ["organizeProjectFile", organize]] as const) {
    assert.ok(String(noWorkspace[id].description).endsWith("[]"));
    await assert.rejects(noWorkspace[id].execute!(input, {} as never), { code: "FORBIDDEN" });
  }
});

test("cancelling between file writes keeps the first checkpoint and skips all later files", async () => {
  const ws = await fixture();
  for (const name of ["code.txt", "test.txt"]) await writeFile(ws.file(name), "before\n");
  const controller = new AbortController();
  const bound = await bindBatchEdit({ grantId: ws.grant.id, changes: [edit("code.txt"), edit("test.txt")] });
  const result = await applyBatchEdit(bound, { ...ws, recordProgress: async output => {
    if ((output as Result).items[0].outcome === "written") controller.abort();
  } }, controller.signal);
  assert.equal(result.status, "cancelled");
  assert.deepEqual(result.items.map(item => item.outcome), ["written", "not-run"]);
  assert.equal(await readFile(ws.file("code.txt"), "utf8"), "after\n");
  assert.equal(await readFile(ws.file("test.txt"), "utf8"), "before\n");
  assert.deepEqual((await previewUndo(ws.chatId, [ws.runId])).map(item => item.path), ["code.txt"]);
});

test("a batch rejects replacements and repeated targets before publishing any file", async () => {
  const ws = await fixture();
  await writeFile(ws.file("code.txt"), "before\n");
  await writeFile(ws.file("test.txt"), "before\n");
  const input = { grantId: ws.grant.id, changes: [edit("code.txt"), edit("test.txt")] };
  await assert.rejects(bindBatchEdit({ ...input, changes: [edit("code.txt"), edit(ws.file("code.txt"))] }), { code: "VALIDATION_ERROR" });
  const bound = await bindBatchEdit(input);
  assert.match(bound.binding.diff, /b\/code.txt/);
  assert.match(bound.binding.diff, /b\/test.txt/);
  await rename(ws.file("test.txt"), ws.file("other.txt"));
  await writeFile(ws.file("test.txt"), "before\n");
  await assert.rejects(applyBatchEdit(bound, ws), { code: "CONFLICT" });
  assert.equal(await readFile(ws.file("code.txt"), "utf8"), "before\n");
  assert.equal(await db.fileCheckpoint.count({ where: { runId: ws.runId } }), 0);
});

test("a batch reports partial writes and undo restores only attributed files", async () => {
  const ws = await fixture();
  for (const name of ["code.txt", "test.txt", "later.txt"]) await writeFile(ws.file(name), "before\n");
  const bound = await bindBatchEdit({ grantId: ws.grant.id, changes: ["code.txt", "test.txt", "later.txt"].map(name => edit(name)) });
  let changed = false;
  const result = await applyBatchEdit(bound, { ...ws, recordProgress: async output => {
    if (!changed && (output as Result).items[0].outcome === "written") {
      changed = true;
      await writeFile(ws.file("test.txt"), "user saved this\n");
    }
  } });
  assert.equal(result.status, "partial");
  assert.deepEqual(result.items.map(item => item.outcome), ["written", "needs-check", "not-run"]);
  assert.equal(await readFile(ws.file("test.txt"), "utf8"), "user saved this\n");
  assert.equal(await readFile(ws.file("later.txt"), "utf8"), "before\n");
  const run = await ws.review({ scope: "run", path: "code.txt" });
  assert.match(JSON.stringify(run), /\+after/);
  const other = await fixture();
  assert.equal((await readProjectDiff(projectDiffInput.parse({ grantId: ws.grant.id, scope: "run", runId: ws.runId }), { chatId: other.chatId })).status, "run-unavailable");
  assert.deepEqual((await previewUndo(ws.chatId, [ws.runId])).map(item => item.path), ["code.txt"]);
  assert.deepEqual((await applyUndo(ws.chatId, [ws.runId])).map(item => item.status), ["undone"]);
  assert.equal(await readFile(ws.file("code.txt"), "utf8"), "before\n");
  assert.equal(await readFile(ws.file("test.txt"), "utf8"), "user saved this\n");
});

test("a batch rolls back the current write when its checkpoint cannot be saved", async () => {
  const ws = await fixture();
  for (const name of ["code.txt", "test.txt"]) await writeFile(ws.file(name), "before\n");
  const bound = await bindBatchEdit({ grantId: ws.grant.id, changes: [edit("code.txt"), edit("test.txt")] });
  await db.$executeRawUnsafe(`CREATE TRIGGER test_refuse_batch_checkpoint BEFORE INSERT ON file_checkpoints WHEN NEW.path = 'test.txt'
    BEGIN SELECT RAISE(ABORT, 'test checkpoint failure'); END`);
  try {
    const result = await applyBatchEdit(bound, ws);
    assert.equal(result.status, "partial");
    assert.deepEqual(result.fileChanges.files.map(file => file.path), ["code.txt"]);
    assert.equal(await readFile(ws.file("code.txt"), "utf8"), "after\n");
    assert.equal(await readFile(ws.file("test.txt"), "utf8"), "before\n");
    assert.deepEqual((await previewUndo(ws.chatId, [ws.runId])).map(item => item.path), ["code.txt"]);
  } finally { await db.$executeRawUnsafe("DROP TRIGGER test_refuse_batch_checkpoint"); }
});

test("managed file operations check collisions and keep bytes for undo and redo", async () => {
  const ws = await fixture();
  const make = (operation: "mkdir" | "copy" | "rename" | "move" | "delete", path: string, destination?: string) =>
    bindOrganize({ grantId: ws.grant.id, operation, path, ...(destination ? { destination } : {}) });
  await writeFile(ws.file("original.bin"), Buffer.from([0, 42, 255]));
  await writeFile(ws.file("taken.bin"), "existing");
  await assert.rejects(make("copy", "original.bin", "taken.bin"), { code: "CONFLICT" });
  assert.equal((await applyOrganize(await make("mkdir", "整理"), ws)).status, "done");
  assert.equal((await applyOrganize(organizeInput.parse(await make("copy", "original.bin", "copy.bin")), ws)).status, "done");
  assert.deepEqual(await readFile(ws.file("copy.bin")), Buffer.from([0, 42, 255]));
  assert.equal((await applyOrganize(await make("rename", "copy.bin", "renamed.bin"), ws)).status, "done");
  assert.equal((await applyOrganize(await make("move", "renamed.bin", "整理/moved.bin"), ws)).status, "done");
  const remove = await make("delete", "original.bin");
  const aborted = AbortSignal.abort();
  await assert.rejects(applyOrganize(remove, ws, aborted));
  assert.deepEqual(await readFile(ws.file("original.bin")), Buffer.from([0, 42, 255]));
  assert.equal((await applyOrganize(remove, ws)).status, "done");
  await assert.rejects(readFile(ws.file("original.bin")), { code: "ENOENT" });
  const changes = await ws.review({ scope: "run" });
  assert.ok("files" in changes);
  assert.deepEqual(changes.files.map(file => file.path).sort(), ["original.bin", "整理/moved.bin"]);
  assert.ok((await previewUndo(ws.chatId, [ws.runId])).every(item => !item.pairedWith));
  const undo = await applyUndo(ws.chatId, [ws.runId]);
  assert.deepEqual(undo.map(item => item.status), ["undone", "undone"]);
  assert.deepEqual(await readFile(ws.file("original.bin")), Buffer.from([0, 42, 255]));
  await assert.rejects(readFile(ws.file("整理/moved.bin")), { code: "ENOENT" });
  const redo = await applyRedo(ws.chatId, [ws.runId]);
  assert.deepEqual(redo.map(item => item.status), ["redone", "redone"]);
  assert.deepEqual(await readFile(ws.file("整理/moved.bin")), Buffer.from([0, 42, 255]));
  assert.equal(await readFile(ws.file("taken.bin"), "utf8"), "existing");
});

test("moving a file checks the destination parent and preserves a later save of the source", async () => {
  const ws = await fixture();
  await mkdir(ws.file("target"));
  await writeFile(ws.file("source.txt"), "approved\n");
  const input = { grantId: ws.grant.id, operation: "move", path: "source.txt", destination: "target/moved.txt" };
  const bound = await bindOrganize(input);
  await rename(ws.file("target"), ws.file("previous-target"));
  await mkdir(ws.file("target"));
  await assert.rejects(applyOrganize(bound, ws), { code: "CONFLICT" });
  const current = await bindOrganize(input);
  const result = await applyOrganize(current, { ...ws, recordProgress: async output => {
    if ((output as Result).items[0].outcome === "written") await writeFile(ws.file("source.txt"), "saved by user\n");
  } });
  assert.equal(result.status, "partial");
  assert.deepEqual(result.items.map(item => item.outcome), ["written", "needs-check"]);
  assert.equal(await readFile(ws.file("source.txt"), "utf8"), "saved by user\n");
  assert.equal(await readFile(ws.file("target/moved.txt"), "utf8"), "approved\n");
  await assert.rejects(bindOrganize(input), { code: "CONFLICT" });
  assert.deepEqual((await previewUndo(ws.chatId, [ws.runId])).map(item => item.path), ["target/moved.txt"]);
});

test("Windows file organization and recovery preserve access rules and the integrity label", { skip: process.platform !== "win32" }, async () => {
  const ws = await fixture();
  const source = ws.file("source.txt"), renamed = ws.file("renamed.txt"), moved = ws.file("nested/moved.txt");
  const copy = ws.file("copy.txt");
  const icacls = path.join(process.env.SystemRoot || "C:/Windows", "System32", "icacls.exe");
  await mkdir(ws.file("nested"));
  await writeFile(source, "original\n");
  execFileSync(icacls, [source, "/deny", "*S-1-5-32-546:(WD)"], { windowsHide: true });
  execFileSync(icacls, [source, "/setintegritylevel", "L"], { windowsHide: true });
  const metadata = await readFileRecoveryMetadata(source);
  assert.equal(metadata.kind, "windows");
  assert.match(metadata.rules, /;;;BG\)/);
  assert.ok(metadata.label);

  const organize = async (operation: "rename" | "move" | "copy" | "delete", path: string, destination?: string) => {
    const approved = await bindOrganize({ grantId: ws.grant.id, operation, path, destination });
    const result = await applyOrganize(approved, ws);
    assert.equal(result.status, "done", JSON.stringify(result.items));
  };
  await organize("copy", "source.txt", "copy.txt");
  assert.deepEqual(await readFileRecoveryMetadata(copy), metadata);
  await organize("rename", "source.txt", "renamed.txt");
  assert.deepEqual(await readFileRecoveryMetadata(renamed), metadata);
  await organize("move", "renamed.txt", "nested/moved.txt");
  assert.deepEqual(await readFileRecoveryMetadata(moved), metadata);
  await organize("delete", "copy.txt");
  assert.deepEqual((await applyUndo(ws.chatId, [ws.runId])).map(item => item.status), ["undone", "undone"]);
  assert.deepEqual(await readFileRecoveryMetadata(source), metadata);
  await assert.rejects(readFile(moved), { code: "ENOENT" });
  assert.deepEqual((await applyRedo(ws.chatId, [ws.runId])).map(item => item.status), ["redone", "redone"]);
  assert.deepEqual(await readFileRecoveryMetadata(moved), metadata);
  assert.equal(await readFile(moved, "utf8"), "original\n");

  // A permission-only change still invalidates a pending proposal or undo.
  const remove = await bindOrganize({ grantId: ws.grant.id, operation: "delete", path: "nested/moved.txt" });
  execFileSync(icacls, [moved, "/remove:d", "*S-1-5-32-546"], { windowsHide: true });
  await assert.rejects(applyOrganize(remove, ws), { code: "CONFLICT" });
  const selected = [{ grantId: ws.grant.id, path: "nested/moved.txt" }];
  assert.equal((await previewUndo(ws.chatId, [ws.runId], selected))[0].status, "changed");
  assert.equal((await applyUndo(ws.chatId, [ws.runId], selected))[0].status, "changed");
  assert.equal(await readFile(moved, "utf8"), "original\n");
});

test("Windows recovery keeps the permissions of an organized file through a later edit and a failed delete", { skip: process.platform !== "win32" }, async () => {
  const ws = await fixture();
  const file = ws.file("editable.txt");
  const icacls = path.join(process.env.SystemRoot || "C:/Windows", "System32", "icacls.exe");
  await writeFile(ws.file("source.txt"), "before\n");
  execFileSync(icacls, [ws.file("source.txt"), "/deny", "*S-1-5-32-546:(WD)"], { windowsHide: true });
  const original = await readFileRecoveryMetadata(ws.file("source.txt"));
  const copy = await bindOrganize({ grantId: ws.grant.id, operation: "copy", path: "source.txt", destination: "editable.txt" });
  assert.equal((await applyOrganize(copy, ws)).status, "done");
  await writeFile(ws.file("test.txt"), "before\n");
  const batch = await bindBatchEdit({ grantId: ws.grant.id, changes: [edit("editable.txt"), edit("test.txt")] });
  assert.equal((await applyBatchEdit(batch, ws)).status, "done");
  assert.deepEqual(await readFileRecoveryMetadata(file), original);

  const remove = await bindOrganize({ grantId: ws.grant.id, operation: "delete", path: "editable.txt" });
  await db.$executeRawUnsafe(`CREATE TRIGGER test_refuse_delete_checkpoint BEFORE INSERT ON file_checkpoints WHEN NEW.kind = 'deleted'
    BEGIN SELECT RAISE(ABORT, 'test checkpoint failure'); END`);
  try {
    assert.equal((await applyOrganize(remove, ws)).status, "partial");
    assert.equal(await readFile(file, "utf8"), "after\n");
    assert.deepEqual(await readFileRecoveryMetadata(file), original);
  } finally { await db.$executeRawUnsafe("DROP TRIGGER test_refuse_delete_checkpoint"); }
  const onlyCopy = [{ grantId: ws.grant.id, path: "editable.txt" }];
  assert.equal((await applyUndo(ws.chatId, [ws.runId], onlyCopy))[0].status, "undone");
  await assert.rejects(readFile(file), { code: "ENOENT" });
  assert.equal((await applyRedo(ws.chatId, [ws.runId], onlyCopy))[0].status, "redone");
  assert.deepEqual(await readFileRecoveryMetadata(file), original);
  assert.equal(await readFile(file, "utf8"), "after\n");
});
