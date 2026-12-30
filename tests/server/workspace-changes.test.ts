import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import type { Prisma } from "@prisma/client";
import { asSchema } from "ai";
import { createTestDatabase } from "../helpers/database";

const cleanup = createTestDatabase();
process.env.APP_RUNTIME = "test";
const { db } = await import("@/db");
const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
const { bindBatchEdit, applyBatchEdit } = await import("@/lib/project-files/batch-edit");
const { bindOrganize, applyOrganize, organizeInput, verifyOrganize } = await import("@/lib/project-files/organize");
const { readProjectDiff, projectDiffInput } = await import("@/lib/project-files/project-diff");
const { contentHash } = await import("@/lib/project-files/text");
const { applyUndo, applyRedo, previewUndo, previewRedo } = await import("@/lib/checkpoints/undo");
const { createChatToolSet, createModelTools } = await import("@/tools/execution");
const { readFileRecoveryMetadata } = await import("@/lib/checkpoints/file-metadata");
const { createPrivateWindowsDirectory } = await import("@/lib/local-files/windows-file-security");
const { withFileWriteLock, withFileWriteLocks } = await import("@/lib/local-files/file-writes");
const { readScopedProjectInstructions } = await import("@/lib/local-files/project-instructions");
type Result = import("@/lib/project-files/changes").ProjectChangeResult;

const roots: string[] = [];
async function fixture({ privateDirectory = false } = {}) {
  const temp = await realpath(await mkdtemp(path.join(tmpdir(), "ria-workspace-changes-")));
  roots.push(temp);
  const root = privateDirectory ? path.join(temp, "private") : temp;
  if (privateDirectory) await createPrivateWindowsDirectory(root);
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
    { path: "./a.ts", expectedHash, format: "typescript" },
    { path: ".\\b.ts", expectedHash, edits: [{ oldText: "1", contextBefore: "n=", newText: "3" }] },
  ] });
  assert.deepEqual(request.binding.files.map(file => file.path), ["a.ts", "b.ts"]);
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
  await assert.rejects(make("copy", "./original.bin", ".\\taken.bin"), { code: "CONFLICT" });
  assert.equal((await applyOrganize(await make("mkdir", "整理"), ws)).status, "done");
  assert.equal((await applyOrganize(organizeInput.parse(await make("copy", "./original.bin", ".\\copy.bin")), ws)).status, "done");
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

test("organizing a nested instruction file accounts for its own changes at both endpoints", async () => {
  const ws = await fixture();
  const folder = "project/sub";
  const rules = folder + "/AGENTS.md";
  await mkdir(ws.file(folder), { recursive: true });
  await writeFile(ws.file("project/AGENTS.md"), "Parent instructions");
  await writeFile(ws.file(folder + "/notes.md"), "First version");
  await writeFile(ws.file(folder + "/new.md"), "Second version");
  const apply = async (operation: string, path: string, destination?: string, overwrite = false) => {
    const instructionsVersion = (await readScopedProjectInstructions(ws.grant, folder))!.instructionsVersion;
    const input = await bindOrganize({ grantId: ws.grant.id, operation, path, destination, instructionsVersion, overwrite });
    const result = await applyOrganize(input, ws);
    assert.equal(result.status, "done", JSON.stringify(result.items));
  };
  await apply("copy", folder + "/notes.md", rules);
  assert.equal(await readFile(ws.file(rules), "utf8"), "First version");
  await apply("move", folder + "/new.md", rules, true);
  assert.equal(await readFile(ws.file(rules), "utf8"), "Second version");
  await assert.rejects(readFile(ws.file(folder + "/new.md")), { code: "ENOENT" });
  await apply("rename", rules, folder + "/saved.md");
  assert.equal(await readFile(ws.file(folder + "/saved.md"), "utf8"), "Second version");
  await assert.rejects(readFile(ws.file(rules)), { code: "ENOENT" });
  await apply("rename", folder + "/saved.md", rules);
  await apply("delete", rules);
  await assert.rejects(readFile(ws.file(rules)), { code: "ENOENT" });
});

test("removing a nested instruction file still detects a parent instruction change during publication", async () => {
  const ws = await fixture();
  const parent = ws.file("project/AGENTS.md");
  const source = ws.file("project/sub/AGENTS.md");
  await mkdir(ws.file("project/sub"), { recursive: true });
  await writeFile(parent, "Original parent");
  await writeFile(source, "Original child");
  const instructionsVersion = (await readScopedProjectInstructions(ws.grant, "project/sub"))!.instructionsVersion;
  const input = await bindOrganize({ grantId: ws.grant.id, operation: "delete", path: "project/sub/AGENTS.md", instructionsVersion });
  const move = fs.rename;
  try {
    fs.rename = async (from, to) => {
      await move(from, to);
      if (from === source) await writeFile(parent, "Changed parent");
    };
    syncBuiltinESMExports();
    const result = await applyOrganize(input, ws);
    assert.equal(result.status, "partial");
    assert.equal(await readFile(source, "utf8"), "Original child");
    assert.equal(await readFile(parent, "utf8"), "Changed parent");
    assert.deepEqual(await previewUndo(ws.chatId, [ws.runId]), []);
  } finally {
    fs.rename = move;
    syncBuiltinESMExports();
  }
});

test("a reverse move from another chat waits for both endpoints and refuses a stale replacement", async () => {
  const ws = await fixture();
  const grantId = ws.grant.id;
  const chat = await db.chat.create({ data: { title: "Second conversation", workspaceGrantId: grantId } });
  const run = await db.agentRun.create({ data: { chatId: chat.id, goal: "Reverse move" } });
  const other = { chatId: chat.id, runId: run.id, recordProgress: async () => {} };
  const bytes = Buffer.from([0, 5, 255]);
  const source = ws.file("a.bin"), target = ws.file("b.bin");
  await writeFile(source, bytes);
  const metadata = await readFileRecoveryMetadata(source);
  const bound = await bindOrganize({ grantId, operation: "move", path: "a.bin", destination: "b.bin" });
  let reverse: Promise<PromiseSettledResult<Result>[]> | undefined;
  let observation: Promise<boolean> | undefined;
  const result = await applyOrganize(bound, { ...ws, recordProgress: async output => {
    if (reverse || (output as Result).items[0].outcome !== "written") return;
    const back = await bindOrganize({ grantId, operation: "move", path: "b.bin", destination: "a.bin", overwrite: true });
    observation = withFileWriteLock(target, async () => fs.access(source).then(() => true, () => false));
    reverse = Promise.allSettled([applyOrganize(back, other)]);
    await withFileWriteLock(ws.file("independent.txt"), () => writeFile(ws.file("independent.txt"), "ok"));
  } });
  assert.equal(result.status, "done");
  assert.equal(await observation, false, "a competing writer sees the completed move");
  assert.ok(reverse);
  const [outcome] = await reverse;
  if (outcome.status === "fulfilled") assert.equal(outcome.value.status, "partial");
  else assert.equal(outcome.reason.code, "CONFLICT");
  assert.equal(await db.fileCheckpoint.count({ where: { chatId: chat.id } }), 0);
  await assert.rejects(readFile(source), { code: "ENOENT" });
  assert.deepEqual(await readFile(target), bytes);
  assert.deepEqual(await readFileRecoveryMetadata(target), metadata);
});

test("a replacement that disappears during metadata capture conflicts without publishing a file", async () => {
  const ws = await fixture();
  const source = ws.file("input.bin"), target = ws.file("output.bin"), moved = ws.file("elsewhere.bin");
  await writeFile(source, "new");
  await writeFile(target, "prior");
  const bound = await bindOrganize({ grantId: ws.grant.id, operation: "move", path: "input.bin", destination: "output.bin", overwrite: true });
  const stat = fs.lstat;
  let displace = false;
  let displaced = false;
  try {
    fs.lstat = (async (file, options) => {
      const info = await stat(file, options);
      if (file === target && !options && !displaced) {
        if (!displace) throw Object.assign(new Error("Metadata access denied"), { code: "EACCES" });
        displaced = true;
        await rename(target, moved);
      }
      return info;
    }) as typeof stat;
    syncBuiltinESMExports();
    await assert.rejects(applyOrganize(bound, ws), { code: "FORBIDDEN" });
    assert.equal(await readFile(target, "utf8"), "prior");
    displace = true;
    await assert.rejects(applyOrganize(bound, ws), { code: "CONFLICT" });
  } finally {
    fs.lstat = stat;
    syncBuiltinESMExports();
  }
  assert.ok(displaced);
  assert.equal(await readFile(source, "utf8"), "new");
  assert.equal(await readFile(moved, "utf8"), "prior");
  await assert.rejects(readFile(target), { code: "ENOENT" });
  assert.equal(await db.fileCheckpoint.count({ where: { chatId: ws.chatId } }), 0);
});

test("cancelling a queued move never starts it or releases the previous writer's path", async () => {
  const ws = await fixture();
  const a = ws.file("a"), b = ws.file("b");
  let release!: () => void;
  const done = new Promise<void>(resolve => { release = resolve; });
  const owner = withFileWriteLock(a, () => done);
  let ran = false;
  const controller = new AbortController();
  const waiting = withFileWriteLocks([b, a, b], async () => { ran = true; }, controller.signal);
  controller.abort();
  let acquired = false;
  const next = withFileWriteLock(a, async () => { acquired = true; });
  try {
    await assert.rejects(waiting, { name: "AbortError" });
    await withFileWriteLock(b, () => writeFile(b, "free"));
    assert.equal(acquired, false);
  } finally { release(); }
  await Promise.all([owner, next]);
  assert.equal(acquired, true);
  assert.equal(ran, false);
  await withFileWriteLocks([a, b], () => writeFile(b, "released"));
});

test("cancelling after the first copy preserves the source and a reversible destination checkpoint", async () => {
  const ws = await fixture();
  const source = ws.file("source"), target = ws.file("destination");
  const bytes = Buffer.from([11, 0, 255, 31]);
  await writeFile(source, bytes);
  const metadata = await readFileRecoveryMetadata(source);
  const controller = new AbortController();
  const approved = await bindOrganize({ grantId: ws.grant.id, operation: "move", path: "source", destination: "destination" });
  const result = await applyOrganize(approved, { ...ws, recordProgress: async output => {
    if ((output as Result).items[0].outcome === "written") controller.abort();
  } }, controller.signal);
  assert.equal(result.status, "cancelled");
  assert.deepEqual(result.items.map(item => item.outcome), ["written", "not-run"]);
  assert.deepEqual(await readFile(source), bytes);
  assert.deepEqual(await readFile(target), bytes);
  assert.deepEqual((await applyUndo(ws.chatId, [ws.runId])).map(item => [item.path, item.status]), [["destination", "undone"]]);
  await assert.rejects(readFile(target), { code: "ENOENT" });
  assert.deepEqual(await readFile(source), bytes);
  assert.deepEqual(await readFileRecoveryMetadata(source), metadata);
});

test("workspace moves keep the only copy when either endpoint blocks undo or redo", async () => {
  const ws = await fixture();
  const grantId = ws.grant.id;
  const source = ws.file("source"), target = ws.file("target");
  await writeFile(source, "original");
  const bound = await bindOrganize({ grantId, operation: "move", path: "source", destination: "target" });
  assert.equal((await applyOrganize(bound, ws)).status, "done");
  const selected = [{ grantId, path: "target" }];
  await writeFile(source, "new source");
  const preview = await previewUndo(ws.chatId, [ws.runId], selected);
  assert.deepEqual(preview.map(item => [item.path, item.pairedWith, item.status]).sort(),
    [["source", "target", "changed"], ["target", "source", "changed"]]);
  assert.deepEqual((await applyUndo(ws.chatId, [ws.runId])).map(item => item.status), ["changed", "changed"]);
  assert.equal(await readFile(source, "utf8"), "new source");
  assert.equal(await readFile(target, "utf8"), "original");
  await fs.unlink(source);
  assert.deepEqual((await applyUndo(ws.chatId, [ws.runId], selected)).map(item => item.status), ["undone", "undone"]);
  await writeFile(target, "new target");
  assert.deepEqual((await applyRedo(ws.chatId, [ws.runId], selected)).map(item => item.status), ["changed", "changed"]);
  assert.equal(await readFile(source, "utf8"), "original");
  assert.equal(await readFile(target, "utf8"), "new target");
  await fs.unlink(target);
  assert.deepEqual((await applyRedo(ws.chatId, [ws.runId], selected)).map(item => item.status), ["redone", "redone"]);
  await assert.rejects(readFile(source), { code: "ENOENT" });
  assert.equal(await readFile(target, "utf8"), "original");
});

test("redo keeps the source when an identical move destination disappears or changes", async () => {
  const ws = await fixture();
  const grantId = ws.grant.id;
  const source = ws.file("a"), target = ws.file("b");
  await writeFile(source, "same");
  await writeFile(target, "same");
  const bound = await bindOrganize({ grantId, operation: "move", path: "a", destination: "b", overwrite: true });
  assert.equal((await applyOrganize(bound, ws)).status, "done");
  const selected = [{ grantId, path: "a" }];
  const identity = async () => {
    const info = await fs.stat(target, { bigint: true });
    return [info.ino, info.mtimeNs];
  };
  const original = await identity();
  assert.deepEqual((await applyUndo(ws.chatId, [ws.runId], selected)).map(item => [item.path, item.status]), [["a", "undone"]]);
  assert.deepEqual(await identity(), original);
  await fs.unlink(target);
  const redo = await applyRedo(ws.chatId, [ws.runId], selected);
  assert.equal(await readFile(source, "utf8"), "same");
  assert.deepEqual(redo.map(item => [item.status, item.redoable]), [["changed", false]]);
  await writeFile(target, "other");
  assert.deepEqual((await previewRedo(ws.chatId, [ws.runId])).map(item => item.status), ["changed"]);
  assert.deepEqual((await applyRedo(ws.chatId, [ws.runId])).map(item => item.status), ["changed"]);
  assert.equal(await readFile(source, "utf8"), "same");
  assert.equal(await readFile(target, "utf8"), "other");
  await writeFile(target, "same");
  const replacement = await identity();
  assert.deepEqual((await applyRedo(ws.chatId, [ws.runId], selected)).map(item => item.status), ["redone"]);
  await assert.rejects(readFile(source), { code: "ENOENT" });
  assert.deepEqual(await identity(), replacement);
});

test("a multi-hop move rolls back a selected redo if its unchanged destination vanishes during removal", async () => {
  const ws = await fixture();
  const grantId = ws.grant.id;
  const source = ws.file("a"), target = ws.file("c");
  await writeFile(source, "same");
  await writeFile(target, "same");
  await writeFile(ws.file("other"), "unrelated");
  for (const [path, destination] of [["a", "b"], ["b", "c"], ["other", "separate"]]) {
    const bound = await bindOrganize({ grantId, operation: "move", path, destination, overwrite: destination === "c" });
    assert.equal((await applyOrganize(bound, ws)).status, "done");
  }
  const selected = [{ grantId, path: "a" }];
  await writeFile(ws.file("b"), "new file");
  assert.deepEqual((await applyUndo(ws.chatId, [ws.runId], selected)).map(item => [item.path, item.status]), [["a", "undone"]]);
  const move = fs.rename;
  try {
    fs.rename = async (from, to) => {
      await move(from, to);
      if (from === source) await fs.unlink(target);
    };
    syncBuiltinESMExports();
    assert.deepEqual((await applyRedo(ws.chatId, [ws.runId], selected)).map(item => item.status), ["failed"]);
  } finally {
    fs.rename = move;
    syncBuiltinESMExports();
  }
  assert.equal(await readFile(source, "utf8"), "same");
  await assert.rejects(readFile(target), { code: "ENOENT" });
  assert.deepEqual((await previewRedo(ws.chatId, [ws.runId])).map(item => [item.path, item.status]), [["a", "changed"]]);
  await writeFile(target, "same");
  assert.deepEqual((await applyRedo(ws.chatId, [ws.runId], selected)).map(item => [item.path, item.status]), [["a", "redone"]]);
  assert.equal(await readFile(ws.file("b"), "utf8"), "new file");
  assert.equal(await readFile(ws.file("separate"), "utf8"), "unrelated");
});

for (const dependency of ["identical destination", "interrupted source", "restored source"] as const) {
  test(`a move rolls back if the ${dependency} changes while recording recovery`, async () => {
    const ws = await fixture();
    const source = ws.file("a"), target = ws.file("b");
    const redo = dependency === "identical destination";
    await writeFile(source, "moving");
    if (redo) await writeFile(target, "moving");
    if (dependency === "interrupted source") await interruptAfterCopy(ws, "a", "b");
    else {
      const bound = await bindOrganize({ grantId: ws.grant.id, operation: "move", path: "a", destination: "b", overwrite: redo });
      assert.equal((await applyOrganize(bound, ws)).status, "done");
    }
    if (redo) assert.deepEqual((await applyUndo(ws.chatId, [ws.runId])).map(item => item.status), ["undone"]);
    const prior = { runId: ws.runId, undoneAt: redo ? { not: null } : null };
    const count = await db.fileCheckpoint.count({ where: prior });
    let interrupted = false;
    const transaction = db.$transaction;
    try {
      // Interleave an external save after the final checkpoint update, while
      // the real SQLite transaction can still roll back all its changes.
      db.$transaction = (async (work: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
        transaction.call(db, async (tx: Prisma.TransactionClient) => {
          const checkpoints: { updateMany(args: Prisma.FileCheckpointUpdateManyArgs): Promise<Prisma.BatchPayload> } = tx.fileCheckpoint;
          const update = checkpoints.updateMany;
          checkpoints.updateMany = async args => {
            const result = await update(args);
            if (!interrupted && !await tx.fileCheckpoint.count({ where: prior })) {
              if (redo) await fs.unlink(target);
              else await writeFile(source, "external");
              interrupted = true;
            }
            return result;
          };
          return work(tx);
        })) as typeof db.$transaction;
      const result = await (redo ? applyRedo : applyUndo)(ws.chatId, [ws.runId]);
      assert.equal(interrupted, true);
      assert.ok(result.length && result.every(item => item.status === "failed"));
    } finally { db.$transaction = transaction; }
    assert.equal(await db.fileCheckpoint.count({ where: prior }), count);
    assert.equal(await readFile(redo ? source : target, "utf8"), "moving");
    if (redo) await assert.rejects(readFile(target), { code: "ENOENT" });
    else assert.equal(await readFile(source, "utf8"), "external");
  });
}

test("a workspace rename with replacement rolls back both files when undo cannot be recorded", async () => {
  const ws = await fixture();
  const grantId = ws.grant.id;
  const source = ws.file("a"), target = ws.file("b");
  await writeFile(source, "moving");
  await writeFile(target, "replaced");
  const bound = await bindOrganize({ grantId, operation: "rename", path: "a", destination: "b", overwrite: true });
  assert.equal((await applyOrganize(bound, ws)).status, "done");
  const selected = [{ grantId, path: "b" }];
  await db.$executeRawUnsafe("CREATE TRIGGER refuse_undo BEFORE UPDATE ON file_checkpoints WHEN OLD.path = 'b' BEGIN SELECT RAISE(ABORT, 'test failure'); END");
  try {
    assert.deepEqual((await applyUndo(ws.chatId, [ws.runId], selected)).map(item => item.status), ["failed", "failed"]);
    await assert.rejects(readFile(source), { code: "ENOENT" });
    assert.equal(await readFile(target, "utf8"), "moving");
  } finally { await db.$executeRawUnsafe("DROP TRIGGER refuse_undo"); }
  assert.deepEqual((await applyUndo(ws.chatId, [ws.runId], selected)).map(item => item.status), ["undone", "undone"]);
  assert.equal(await readFile(source, "utf8"), "moving");
  assert.equal(await readFile(target, "utf8"), "replaced");
  assert.deepEqual((await applyRedo(ws.chatId, [ws.runId], selected)).map(item => item.status), ["redone", "redone"]);
  await assert.rejects(readFile(source), { code: "ENOENT" });
  assert.equal(await readFile(target, "utf8"), "moving");
});

test("a recursive move links each file individually and legacy checkpoints stay independent", async () => {
  const ws = await fixture();
  const grantId = ws.grant.id;
  await mkdir(ws.file("src"));
  for (const name of ["src/a", "src/b", "old"]) await writeFile(ws.file(name), "same");
  const bound = await bindOrganize({ grantId, operation: "move", path: "src", destination: "dst", recursive: true,
    additional: [{ operation: "move", path: "old", destination: "new" }] });
  assert.equal((await applyOrganize(bound, ws)).status, "done");
  await db.$executeRawUnsafe("UPDATE file_checkpoints SET fileMetadata = json_remove(fileMetadata, '$.move') WHERE runId = ? AND path IN ('old', 'new')", ws.runId);
  const selection = [{ grantId, path: "dst/b" }];
  const files = await previewUndo(ws.chatId, [ws.runId]);
  assert.deepEqual(files.filter(item => item.pairedWith).map(item => [item.path, item.pairedWith]).sort(),
    [["dst/a", "src/a"], ["dst/b", "src/b"], ["src/a", "dst/a"], ["src/b", "dst/b"]]);
  assert.deepEqual((await applyUndo(ws.chatId, [ws.runId], selection)).map(item => item.status), ["undone", "undone"]);
  assert.equal(await readFile(ws.file("src/b"), "utf8"), "same");
  assert.equal(await readFile(ws.file("dst/a"), "utf8"), "same");
  await assert.rejects(readFile(ws.file("dst/b")), { code: "ENOENT" });
  assert.deepEqual((await applyRedo(ws.chatId, [ws.runId], selection)).map(item => item.status), ["redone", "redone"]);
  const legacy = await applyUndo(ws.chatId, [ws.runId], [{ grantId, path: "old" }]);
  assert.deepEqual(legacy.map(item => [item.path, item.status]), [["old", "undone"]]);
  for (const name of ["old", "new"]) assert.equal(await readFile(ws.file(name), "utf8"), "same");
});

async function interruptAfterCopy(ws: Awaited<ReturnType<typeof fixture>>, source: string, destination: string) {
  const controller = new AbortController();
  const bound = await bindOrganize({ grantId: ws.grant.id, operation: "move", path: source, destination, overwrite: true });
  const result = await applyOrganize(bound, { ...ws, recordProgress: async output => {
    if ((output as Result).items[0].outcome === "written") controller.abort();
  } }, controller.signal);
  assert.equal(result.status, "cancelled");
  assert.deepEqual(result.items.map(item => item.outcome), ["written", "not-run"]);
}

test("a completed retry restores the source for earlier interrupted moves, including after a further rename", async () => {
  const ws = await fixture();
  const grantId = ws.grant.id;
  await writeFile(ws.file("a"), "moving");
  await writeFile(ws.file("b"), "replaced");
  await interruptAfterCopy(ws, "a", "b");
  await interruptAfterCopy(ws, "a", "b");
  const retry = await bindOrganize({ grantId, operation: "move", path: "a", destination: "b", overwrite: true });
  assert.equal((await applyOrganize(retry, ws)).status, "done");
  const next = await bindOrganize({ grantId, operation: "rename", path: "b", destination: "c" });
  assert.equal((await applyOrganize(next, ws)).status, "done");
  const one = [{ grantId, path: "c" }];
  const all = ["a", "b", "c"].map(path => ({ grantId, path }));
  assert.deepEqual((await previewUndo(ws.chatId, [ws.runId], one)).map(item => item.status), Array(3).fill("ready"));
  await assert.rejects(applyUndo(ws.chatId, [ws.runId], one), { code: "CONFLICT" });
  assert.equal(await readFile(ws.file("c"), "utf8"), "moving");
  assert.deepEqual((await applyUndo(ws.chatId, [ws.runId], all)).map(item => item.status), Array(3).fill("undone"));
  assert.equal(await readFile(ws.file("a"), "utf8"), "moving");
  assert.equal(await readFile(ws.file("b"), "utf8"), "replaced");
  await assert.rejects(readFile(ws.file("c")), { code: "ENOENT" });
  assert.deepEqual((await applyRedo(ws.chatId, [ws.runId], all)).map(item => item.status), Array(3).fill("redone"));
  assert.equal(await readFile(ws.file("c"), "utf8"), "moving");
  await assert.rejects(readFile(ws.file("a")), { code: "ENOENT" });
  await assert.rejects(readFile(ws.file("b")), { code: "ENOENT" });
});

for (const linked of [false, true]) test(`a retry to a new name only covers a copy in its own move chain (linked ${linked})`, async () => {
  const ws = await fixture();
  const grantId = ws.grant.id;
  await writeFile(ws.file("a"), "moving");
  await interruptAfterCopy(ws, "a", "b");
  if (linked) {
    const renamed = await bindOrganize({ grantId, operation: "rename", path: "b", destination: "c" });
    assert.equal((await applyOrganize(renamed, ws)).status, "done");
  }
  const retry = await bindOrganize({ grantId, operation: "move", path: "a", destination: "c", overwrite: true });
  assert.equal((await applyOrganize(retry, ws)).status, "done");
  const copy = [{ grantId, path: "b" }], selected = [{ grantId, path: "c" }];
  if (!linked) {
    assert.deepEqual((await applyUndo(ws.chatId, [ws.runId], copy)).map(item => item.status), ["changed"]);
    assert.equal(await readFile(ws.file("b"), "utf8"), "moving");
  }
  assert.deepEqual((await applyUndo(ws.chatId, [ws.runId], selected)).map(item => item.status), ["undone", "undone"]);
  assert.equal(await readFile(ws.file("a"), "utf8"), "moving");
  if (!linked) assert.deepEqual((await applyUndo(ws.chatId, [ws.runId], copy)).map(item => item.status), ["undone"]);
  assert.deepEqual((await applyRedo(ws.chatId, [ws.runId], selected)).map(item => item.status), ["redone", "redone"]);
  assert.equal(await readFile(ws.file("c"), "utf8"), "moving");
});

test("a completed retry cannot stand in for a temporary source that undo will not recreate", async () => {
  const ws = await fixture();
  const grantId = ws.grant.id;
  await writeFile(ws.file("other"), "moving");
  const copy = await bindOrganize({ grantId, operation: "copy", path: "other", destination: "a" });
  assert.equal((await applyOrganize(copy, ws)).status, "done");
  await interruptAfterCopy(ws, "a", "b");
  const retry = await bindOrganize({ grantId, operation: "move", path: "a", destination: "b", overwrite: true });
  assert.equal((await applyOrganize(retry, ws)).status, "done");
  await fs.unlink(ws.file("other"));
  assert.deepEqual((await applyUndo(ws.chatId, [ws.runId])).map(item => item.status), ["changed"]);
  assert.equal(await readFile(ws.file("b"), "utf8"), "moving");
});

test("an unchanged source still requires its original parent after a completed retry", async () => {
  const ws = await fixture();
  const grantId = ws.grant.id;
  await mkdir(ws.file("dir"));
  for (const file of ["dir/a", "other"]) await writeFile(ws.file(file), "moving");
  await interruptAfterCopy(ws, "dir/a", "b");
  for (const [path, destination] of [["dir/a", "b"], ["other", "dir/a"]]) {
    const move = await bindOrganize({ grantId, operation: "move", path, destination, overwrite: destination === "b" });
    assert.equal((await applyOrganize(move, ws)).status, "done");
  }
  assert.deepEqual((await previewUndo(ws.chatId, [ws.runId])).map(item => item.path).sort(), ["b", "other"]);
  await rename(ws.file("dir"), ws.file("previous"));
  await mkdir(ws.file("dir"));
  await rename(ws.file("previous/a"), ws.file("dir/a"));
  assert.deepEqual((await applyUndo(ws.chatId, [ws.runId])).map(item => item.status), ["changed", "changed"]);
  assert.equal(await readFile(ws.file("b"), "utf8"), "moving");
  assert.equal(await readFile(ws.file("dir/a"), "utf8"), "moving");
});

for (const differentSource of [false, true]) test(`a retry must restore the interrupted move's original path and content (different source ${differentSource})`, async () => {
  const ws = await fixture();
  const grantId = ws.grant.id;
  await writeFile(ws.file("a"), differentSource ? "moving" : "before");
  if (!differentSource) {
    const { bindProjectEdit, applyProjectEdit } = await import("@/lib/project-files/service");
    const patch = await bindProjectEdit({ grantId, ...edit("a", "before", "moving") });
    await applyProjectEdit(patch, undefined, ws);
  }
  await interruptAfterCopy(ws, "a", "b");
  if (differentSource) {
    await fs.unlink(ws.file("a"));
    await writeFile(ws.file("other"), "moving");
  }
  const retry = await bindOrganize({ grantId, operation: "move", path: differentSource ? "other" : "a", destination: "b", overwrite: true });
  assert.equal((await applyOrganize(retry, ws)).status, "done");
  assert.deepEqual((await applyUndo(ws.chatId, [ws.runId], [{ grantId, path: "b" }])).map(item => item.status), ["changed", "changed"]);
  assert.equal(await readFile(ws.file("b"), "utf8"), "moving");
  await assert.rejects(readFile(ws.file("a")), { code: "ENOENT" });
});

for (const chained of [false, true]) test(`an interrupted workspace move cannot discard a copy after the source disappears${chained ? " and the copy moves again" : ""}`, async () => {
  const ws = await fixture();
  const source = ws.file("source"), target = ws.file("destination");
  await writeFile(source, "original");
  const approved = await bindOrganize({ grantId: ws.grant.id, operation: "move", path: "source", destination: "destination" });
  const result = await applyOrganize(approved, { ...ws, recordProgress: async output => {
    if ((output as Result).items[0].outcome === "written") await rm(source, { force: true });
  } });
  assert.equal(result.status, "partial");
  if (chained) {
    const next = await bindOrganize({ grantId: ws.grant.id, operation: "move", path: "destination", destination: "final" });
    assert.equal((await applyOrganize(next, ws)).status, "done");
  }
  assert.deepEqual((await applyUndo(ws.chatId, [ws.runId])).map(item => item.status), ["changed"]);
  assert.equal(await readFile(chained ? ws.file("final") : target, "utf8"), "original");
});

async function claimVacatedName<T>(target: string, apply: () => Promise<T>) {
  const move = fs.rename;
  let interrupted = false;
  try {
    fs.rename = async (from, to) => {
      await move(from, to);
      if (from === target && !interrupted) {
        interrupted = true;
        await writeFile(target, "external", { flag: "wx" });
      }
    };
    syncBuiltinESMExports();
    const result = await apply();
    assert.equal(interrupted, true);
    assert.equal(await readFile(target, "utf8"), "external");
    return result;
  } finally {
    fs.rename = move;
    syncBuiltinESMExports();
  }
}

test("undo keeps a restored source if another writer takes the overwritten destination", async () => {
  const ws = await fixture();
  const source = ws.file("a"), target = ws.file("b");
  await writeFile(source, "moving");
  await writeFile(target, "replaced");
  const bound = await bindOrganize({ grantId: ws.grant.id, operation: "move", path: "a", destination: "b", overwrite: true });
  assert.equal((await applyOrganize(bound, ws)).status, "done");
  const result = await claimVacatedName(target, () => applyUndo(ws.chatId, [ws.runId]));
  assert.equal(await readFile(source, "utf8"), "moving");
  assert.deepEqual(result.map(item => [item.status, item.reason]), [["failed", "incomplete"], ["failed", "incomplete"]]);
  assert.equal(await db.fileCheckpoint.count({ where: { runId: ws.runId, undoneAt: { not: null } } }), 0);
});

for (const redo of [false, true]) test(`${redo ? "redo" : "undo"} keeps each moved file visible when a name is claimed halfway through a chain of replacements`, async () => {
  const ws = await fixture();
  for (const name of ["a", "b", "c"]) await writeFile(ws.file(name), name);
  // On undo, restore c before a, then a before b. On redo, b needs the
  // current a before a can take c, and b must be saved in d first.
  const moves = redo
    ? [["a", "temp"], ["b", "a"], ["temp", "b"], ["a", "d"], ["c", "a"]]
    : [["a", "b"], ["c", "a"]];
  for (const [path, destination] of moves) {
    const bound = await bindOrganize({ grantId: ws.grant.id, operation: "move", path, destination, overwrite: !redo && destination === "b" });
    assert.equal((await applyOrganize(bound, ws)).status, "done");
  }
  if (redo) assert.deepEqual((await applyUndo(ws.chatId, [ws.runId])).map(item => item.status), Array(4).fill("undone"));
  const target = ws.file(redo ? "b" : "a");
  const result = await claimVacatedName(target, () => (redo ? applyRedo : applyUndo)(ws.chatId, [ws.runId]));
  assert.equal(await readFile(ws.file(redo ? "a" : "b"), "utf8"), "a");
  assert.equal(await readFile(ws.file("c"), "utf8"), "c");
  if (redo) assert.equal(await readFile(ws.file("d"), "utf8"), "b");
  assert.deepEqual(result.map(item => [item.status, item.reason]), Array(redo ? 4 : 3).fill(["failed", "incomplete"]));
  assert.equal(await db.fileCheckpoint.count({ where: { runId: ws.runId, undoneAt: redo ? null : { not: null } } }), 0);
});

test("a file swap can be undone and redone and keeps both originals recoverable when another writer claims a name", async () => {
  const ws = await fixture();
  for (const name of ["a", "b"]) await writeFile(ws.file(name), name);
  for (const [path, destination] of [["a", "temp"], ["b", "a"], ["temp", "b"]]) {
    const bound = await bindOrganize({ grantId: ws.grant.id, operation: "move", path, destination });
    assert.equal((await applyOrganize(bound, ws)).status, "done");
  }
  const contents = (paths: string[]) => Promise.all(paths.map(name => readFile(ws.file(name), "utf8")));
  assert.deepEqual((await applyUndo(ws.chatId, [ws.runId])).map(item => item.status), ["undone", "undone"]);
  assert.deepEqual(await contents(["a", "b"]), ["a", "b"]);
  assert.deepEqual((await applyRedo(ws.chatId, [ws.runId])).map(item => item.status), ["redone", "redone"]);
  assert.deepEqual(await contents(["a", "b"]), ["b", "a"]);
  assert.deepEqual((await fs.readdir(ws.root)).sort(), ["a", "b"]);
  const result = await claimVacatedName(ws.file("b"), () => applyUndo(ws.chatId, [ws.runId]));
  assert.deepEqual(result.map(item => [item.status, item.reason]), [["failed", "incomplete"], ["failed", "incomplete"]]);
  const saved = (await fs.readdir(ws.root)).filter(name => name.endsWith(".aside"));
  assert.deepEqual(new Set(await contents(["a", ...saved])), new Set(["a", "b"]));
  assert.equal(await db.fileCheckpoint.count({ where: { runId: ws.runId, undoneAt: { not: null } } }), 0);
});

test("a move restores the source when another program replaces the destination during removal", async () => {
  const ws = await fixture();
  const bytes = Buffer.from([0, 18, 76, 255]);
  const source = ws.file("from.bin"), target = ws.file("to.bin");
  await writeFile(source, bytes);
  const metadata = await readFileRecoveryMetadata(source);
  const bound = await bindOrganize({ grantId: ws.grant.id, operation: "move", path: "from.bin", destination: "to.bin" });
  const move = fs.rename;
  try {
    fs.rename = async (from, to) => {
      await move(from, to);
      if (from === source) {
        await move(target, ws.file("other.bin"));
        await writeFile(target, "external");
      }
    };
    syncBuiltinESMExports();
    const result = await applyOrganize(bound, ws);
    assert.equal(result.status, "partial");
    assert.deepEqual(result.items.map(item => item.outcome), ["written", "needs-check"]);
    assert.deepEqual(await readFile(source), bytes);
    assert.deepEqual(await readFileRecoveryMetadata(source), metadata);
    assert.equal(await readFile(target, "utf8"), "external");
    assert.deepEqual((await previewUndo(ws.chatId, [ws.runId])).map(item => item.path), ["to.bin"]);
  } finally {
    fs.rename = move;
    syncBuiltinESMExports();
  }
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
  // Setting an integrity label requires more than the Modify right on some TEMP roots.
  const ws = await fixture({ privateDirectory: true });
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

test("pending single-file organization approvals remain scoped to the same file after upgrading", async () => {
  const ws = await fixture();
  const request = { grantId: ws.grant.id, operation: "copy", path: "source", destination: "destination" };
  await writeFile(ws.file("source"), "contents");
  const { binding } = await bindOrganize(request);
  const entry = binding.entries[0];
  const legacy = { ...request, binding: { cwd: binding.cwd, revision: binding.revision, path: entry.path,
    destination: entry.destination, parent: entry.parent, destinationParent: entry.destinationParent, version: entry.version,
    bytes: entry.bytes, contentHash: entry.contentHash, metadataVersion: entry.metadataVersion,
    instructions: entry.instructions, destinationInstructions: entry.destinationInstructions } };
  await verifyOrganize(organizeInput.parse(legacy));
  await assert.rejects(verifyOrganize(organizeInput.parse(legacy), undefined, AbortSignal.abort()), { name: "AbortError" });
  await assert.rejects(verifyOrganize(organizeInput.parse({ ...legacy, overwrite: true })), { code: "CONFLICT" });
  await assert.rejects(verifyOrganize(organizeInput.parse({ ...legacy, additional: [{ operation: "mkdir", path: "other" }] })), { code: "CONFLICT" });
  assert.equal((await applyOrganize(organizeInput.parse(legacy), ws)).status, "done");
  assert.equal(await readFile(ws.file("destination"), "utf8"), "contents");
});

test("redo of a workspace deletion restores the checkpoint discarded while undone", async () => {
  const ws = await fixture();
  const { removeBlob, sha256 } = await import("@/lib/checkpoints/store");
  const bytes = Buffer.from("recover after pruning");
  const name = "document.txt";
  await writeFile(ws.file(name), bytes);
  const deletion = await bindOrganize({ grantId: ws.grant.id, operation: "delete", path: name });
  assert.equal((await applyOrganize(deletion, ws)).status, "done");
  for (const expired of [false, true]) {
    assert.equal((await applyUndo(ws.chatId, [ws.runId]))[0]?.status, "undone");
    assert.deepEqual(await readFile(ws.file(name)), bytes);
    await removeBlob(sha256(bytes));
    if (expired) await db.fileCheckpoint.updateMany({ where: { runId: ws.runId }, data: { restorable: false, reason: "expired" } });
    assert.equal((await applyRedo(ws.chatId, [ws.runId]))[0]?.status, "redone");
    await assert.rejects(readFile(ws.file(name)), { code: "ENOENT" });
  }
  assert.equal((await applyUndo(ws.chatId, [ws.runId]))[0]?.status, "undone");
  assert.deepEqual(await readFile(ws.file(name)), bytes);
});

test("a directory move and explicit replacement are approved together, tracked and reversible by file", async () => {
  const ws = await fixture();
  await mkdir(ws.file("src/sub"), { recursive: true });
  await mkdir(ws.file("src/empty"));
  await writeFile(ws.file("src/sub/data.bin"), Buffer.from([0, 42, 255]));
  await writeFile(ws.file("new.txt"), "new");
  await writeFile(ws.file("target.txt"), "previous");
  const request = { grantId: ws.grant.id, operation: "move", path: "src", destination: "dst", recursive: true,
    additional: [{ operation: "copy", path: "new.txt", destination: "target.txt", overwrite: true }] };
  const bound = await bindOrganize(request);
  assert.equal(bound.binding.entries.length, 5);
  assert.equal(bound.binding.entries.at(-1)?.replaces?.bytes, 8);
  const result = await applyOrganize(organizeInput.parse(JSON.parse(JSON.stringify(bound))), ws);
  assert.equal(result.status, "done", JSON.stringify(result.items));
  assert.deepEqual(result.fileChanges.files.find(file => file.path === "dst/sub/data.bin")?.after,
    { bytes: 3, hash: contentHash(Buffer.from([0, 42, 255])) });
  assert.deepEqual(result.fileChanges.files.find(file => file.path === "target.txt")?.after,
    { bytes: 3, hash: contentHash(Buffer.from("new")) });
  assert.equal(result.fileChanges.files.find(file => file.path === "src/sub/data.bin")?.after, null);
  assert.doesNotMatch(JSON.stringify(result.fileChanges), /[a-f0-9]{64}/);
  assert.deepEqual(await readFile(ws.file("dst/sub/data.bin")), Buffer.from([0, 42, 255]));
  await assert.rejects(readFile(ws.file("src")), { code: "ENOENT" });
  assert.equal(await readFile(ws.file("target.txt"), "utf8"), "new");
  assert.deepEqual((await applyUndo(ws.chatId, [ws.runId])).map(item => item.status), ["undone", "undone", "undone"]);
  assert.equal(await readFile(ws.file("target.txt"), "utf8"), "previous");
  assert.deepEqual(await readFile(ws.file("src/sub/data.bin")), Buffer.from([0, 42, 255]));
  assert.deepEqual((await applyRedo(ws.chatId, [ws.runId])).map(item => item.status), ["redone", "redone", "redone"]);
  assert.equal(await readFile(ws.file("target.txt"), "utf8"), "new");
});

test("recursive proposals reject collisions, descendants, rules and changed contents before any writes", async () => {
  const ws = await fixture();
  await mkdir(ws.file("tree"));
  await writeFile(ws.file("tree/file"), "old");
  const request = { grantId: ws.grant.id, operation: "copy", path: "tree", destination: "archive", recursive: true };
  await assert.rejects(bindOrganize({ ...request, destination: "tree/nested" }));
  await assert.rejects(bindOrganize({ ...request, overwrite: true }));
  await assert.rejects(bindOrganize({ ...request, additional: [{ operation: "delete", path: "tree/file" }] }));
  const stale = await bindOrganize(request);
  await writeFile(ws.file("tree/late"), "new");
  await assert.rejects(applyOrganize(stale, ws), { code: "CONFLICT" });
  await assert.rejects(readFile(ws.file("archive")), { code: "ENOENT" });
  assert.equal((await applyOrganize(await bindOrganize(request), ws)).status, "done");
  assert.equal(await readFile(ws.file("archive/late"), "utf8"), "new");
  await writeFile(ws.file("tree/AGENTS.md"), "regulations");
  await assert.rejects(bindOrganize({ ...request, destination: "other" }), { code: "VALIDATION_ERROR" });
});

test("late saves prevent overwrites and a new child is never swept up during recursive deletion", async () => {
  const ws = await fixture();
  await writeFile(ws.file("src"), "source");
  await writeFile(ws.file("dst"), "current");
  const request = { grantId: ws.grant.id, operation: "move", path: "src", destination: "dst", overwrite: true };
  const bound = await bindOrganize(request);
  await writeFile(ws.file("dst"), "saved");
  await assert.rejects(applyOrganize(bound, ws), { code: "CONFLICT" });
  const interrupted = await applyOrganize(await bindOrganize(request), { ...ws, recordProgress: async output => {
    if ((output as Result).items[0].outcome === "needs-check") await writeFile(ws.file("dst"), "newer");
  } });
  assert.equal(interrupted.status, "partial");
  assert.equal(await readFile(ws.file("dst"), "utf8"), "newer");
  assert.equal(await readFile(ws.file("src"), "utf8"), "source");
  await mkdir(ws.file("folder"));
  await writeFile(ws.file("folder/old"), "before");
  const remove = await bindOrganize({ grantId: ws.grant.id, operation: "delete", path: "folder", recursive: true });
  const partial = await applyOrganize(remove, { ...ws, recordProgress: async output => {
    if ((output as Result).items[0].outcome === "written") await writeFile(ws.file("folder/user"), "manual");
  } });
  assert.equal(partial.status, "partial");
  assert.equal(await readFile(ws.file("folder/user"), "utf8"), "manual");
  assert.equal((await applyUndo(ws.chatId, [ws.runId]))[0].status, "undone");
  assert.equal(await readFile(ws.file("folder/old"), "utf8"), "before");
});

test("notebook and legacy text edits bind the read hash, preserve outputs and undo the exact original bytes", async () => {
  const { readProjectFileForChat, readProjectFileToolInput, bindProjectEdit, applyProjectEdit } = await import("@/lib/project-files/service");
  const ws = await fixture();
  const original = Buffer.from('{"nbformat":4,"cells":[{"cell_type":"code","metadata":{},"source":"print(1)","outputs":[{"text":"1"}]}]}');
  const legacy = Buffer.from("636166e90d0a","hex");
  for (const [path, bytes] of [["a.ipynb",original],["b.txt",legacy]] as const) {
    const args = { path, grantId: ws.grant.id };
    await writeFile(ws.file(path),bytes);
    const result = await readProjectFileForChat(readProjectFileToolInput.parse({ ...args,
      ...(path === "a.ipynb" ? { notebook:{} } : { encoding:"windows-1252" }) }));
    assert.ok("hash" in result);
    if (path === "a.ipynb") {
      assert.ok("notebook" in result);
      assert.equal(result.notebook?.cells[0].source,"print(1)");
    }
    const change = path === "a.ipynb" ? {cells:[{cell:1,source:"print(2)"}]} :
      {encoding:"windows-1252",edits:[{oldText:"café",newText:"été"}]};
    const bound = await bindProjectEdit({ ...args, expectedHash:result.hash,...change });
    await applyProjectEdit(bound,undefined,ws);
    assert.deepEqual(await readFile(ws.file(path)),path === "a.ipynb" ?
      Buffer.from(original.toString().replace("print(1)","print(2)")) : Buffer.from("e974e90d0a","hex"));
    await assert.rejects(bindProjectEdit({ ...args,expectedHash:result.hash,...change }));
  }
  assert.equal((await applyUndo(ws.chatId,[ws.runId])).filter(row=>row.status === "undone").length,2);
  assert.deepEqual(await readFile(ws.file("a.ipynb")),original);
  assert.deepEqual(await readFile(ws.file("b.txt")),legacy);
});

test("the batch budget includes notebook sources across files", async () => {
  const { modelBatchEdit } = await import("@/lib/project-files/batch-edit");
  const cells = [{ cell:1,source:"a".repeat(500001) }];
  assert.equal(modelBatchEdit.safeParse({ grantId:"test",changes:["a.ipynb","b.ipynb"].map(path=>({path,cells})) }).success,false);
});

test("the single edit tool reports diagnostics for the saved version and never retries writes on analysis failure", async () => {
  const ws = await fixture();
  const { bindProjectEdit } = await import("@/lib/project-files/service");
  await db.chat.update({ where: {id:ws.chatId}, data: {approvalRule:"full"} });
  const tools = await createChatToolSet({ chatId:ws.chatId, runId:ws.runId, toolIds:["editProjectFile"] });
  for (const name of ["ok.ts","broken.ts"]) {
    if (name === "broken.ts") await writeFile(ws.file("tsconfig.json"), '{"extends":"./missing.json"}');
    const content = 'const n: number = "wrong";';
    const request = await bindProjectEdit({grantId:ws.grant.id,path:name,content});
    const output = await tools.editProjectFile.execute!(request,{toolCallId:name,messages:[]}) as {
      hash:string; diagnostics:{items:{code:number}[]; unavailable?:boolean} };
    assert.equal(output.hash,contentHash(Buffer.from(content)));
    assert.equal(await readFile(ws.file(name),"utf8"),content);
    if (name === "ok.ts") assert.ok(output.diagnostics.items.some(item=>item.code === 2322));
    else assert.equal(output.diagnostics.unavailable,true);
  }
  assert.equal(await db.fileCheckpoint.count({ where: { runId: ws.runId } }), 2);
});

test("a successful edit retry resolves the same write across diagnostic preferences", async () => {
  const { deliveryEvidence } = await import("@/lib/chat/finish-reason");
  const { bindProjectEdit } = await import("@/lib/project-files/service");
  const ws = await fixture();
  const toolName = "editProjectFile", path = "units.ts";
  const before = "export const units = 1;";
  await writeFile(ws.file(path), before);
  const edit = await bindProjectEdit({ grantId: ws.grant.id, path, expectedHash: contentHash(Buffer.from(before)),
    content: "export const units = 2;" });
  const retry = { ...edit, deferDiagnostics: true };
  await db.chat.update({ where: { id: ws.chatId }, data: { approvalRule: "full" } });
  const tools = await createChatToolSet({ chatId: ws.chatId, runId: ws.runId, toolIds: [toolName] });
  const output = await tools[toolName].execute!(retry, { toolCallId: "retry", messages: [] });
  const delivery = (input: unknown) => deliveryEvidence([
    { toolName, state: "output-error", input, errorText: "Write failed before publication" },
    { toolName, state: "output-available", input: retry, output },
  ]).delivery;
  assert.equal(delivery(edit), "reported");
  assert.equal(delivery({ ...edit, deferDiagnostics: false }), "reported");
  assert.equal(delivery({ ...retry, content: "export const units = 3;" }), "unverified");
  assert.equal(delivery({ ...retry, binding: { ...edit.binding, fileVersion: "another-version" } }), "unverified");
  assert.equal(delivery({ ...retry, path: "other.ts" }), "unverified");
  assert.equal(delivery({ ...retry, deferDiagnostics: "true" }), "unverified");
  assert.equal(retry.deferDiagnostics, true);
});

test("deferring a single edit's diagnostics survives approval and leaves a separately verifiable save", async () => {
  const ws = await fixture();
  const name = "editProjectFile";
  const options = { chatId: ws.chatId, runId: ws.runId, toolIds: [name] };
  const tools = await createChatToolSet(options);
  assert.equal(tools.navigateProjectCode, undefined);
  const schema = asSchema(tools[name].inputSchema);
  const fields = (await schema.jsonSchema).properties ?? {};
  assert.ok(Object.hasOwn(fields, "deferDiagnostics") && !Object.hasOwn(fields, "binding"));
  const target = { grantId: ws.grant.id, path: "amount.js" };
  const before = "/** @type {number} */\nexport const amount = 2;\n";
  await writeFile(ws.file(target.path), before);
  const change = { ...target, expectedHash: contentHash(Buffer.from(before)), edits: [{ oldText: "{number}", newText: "{string}" }] };
  const parsed = await schema.validate!({ ...change, deferDiagnostics: true });
  assert.ok(parsed.success);
  const call = { messages: [], toolCallId: "amount" };
  const proposal = tools[name];
  assert.ok(typeof proposal.needsApproval === "function");
  assert.equal(await proposal.needsApproval(parsed.value, call), true);
  assert.equal(await readFile(ws.file(target.path), "utf8"), before);
  const resumed = await createModelTools({ ...options, claimedCalls: new Map([[call.toolCallId, name]]) });
  const approved = structuredClone(parsed.value);
  await resumed.verifyApproval(name, approved);
  const editTool = resumed.sdk.tools[name];
  assert.ok(typeof editTool.needsApproval === "function");
  assert.equal(await editTool.needsApproval(approved, call), true);
  const saved = await editTool.execute!(approved, call) as {
    hash: string; beforeHash: string; diagnostics: unknown; recovery: string;
  };
  assert.deepEqual(saved.diagnostics, { deferred: true });
  assert.equal(saved.beforeHash, change.expectedHash);
  assert.equal(saved.hash, contentHash(Buffer.from(before.replace("{number}", "{string}"))));
  assert.equal(saved.recovery, "tracked");
  await assert.rejects(resumed.verifyApproval(name, approved), { code: "CONFLICT" });

  const { navigateProjectCode } = await createChatToolSet({ ...options, toolIds: ["readProjectFile"] });
  const check = async (expectedHash: string) => navigateProjectCode.execute!({ ...target, operation: "diagnostics", expectedHash },
    { toolCallId: expectedHash, messages: [] });
  await assert.rejects(check(change.expectedHash), { code: "CONFLICT" });
  const report = await check(saved.hash) as { hash: string; items: { code: number }[] };
  assert.equal(report.hash, saved.hash);
  assert.equal(report.items[0].code, 2322);
  assert.equal(await db.fileCheckpoint.count({ where: { runId: ws.runId } }), 1);
});
