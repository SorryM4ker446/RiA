import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test, type TestContext } from "node:test";
import { createTestDatabase } from "../helpers/database";

const cleanup = createTestDatabase();
process.env.APP_RUNTIME = "test";
const { db } = await import("@/db");
const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
const { readScopedProjectInstructions } = await import("@/lib/local-files/project-instructions");
const { contentHash } = await import("@/lib/project-files/text");
const { prepareExternalOrganizeApproval: prepare, applyExternalOrganize: apply } = await import("@/lib/project-files/external-organize");
const { applyUndo, applyRedo } = await import("@/lib/checkpoints/undo");
const reason = "File the annual report";
const bytes = Buffer.from("unpublished report\0\xff", "latin1");
after(async () => { await db.$disconnect(); cleanup(); });

async function temporary(t: TestContext, directory = tmpdir()) {
  const root = await realpath(await mkdtemp(path.join(directory, "ria-organize-")));
  t.after(async () => {
    if (path.dirname(root) !== await realpath(directory) || !path.basename(root).startsWith("ria-organize-")) throw Error("Unexpected test directory");
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

async function fixture(t: TestContext) {
  const root = await temporary(t), file = path.join(root, "报告.bin"), destination = path.join(root, "archive.bin");
  await writeFile(file, bytes);
  const { id: chatId } = await db.chat.create({ data: { title: "File report" } });
  const { id: runId } = await db.agentRun.create({ data: { chatId, goal: reason } });
  const owner = { chatId, runId, toolCallId: "file-report", recordProgress: async () => {} };
  const choose = async (directory: string | null) => {
    const workspaceGrantId = directory ? (await createGrant({ path: directory })).id : null;
    if (workspaceGrantId) t.after(async () => { await revokeGrant(workspaceGrantId); });
    await db.chat.update({ where: { id: chatId }, data: { workspaceGrantId } });
    return workspaceGrantId;
  };
  const move = { operation: "move", path: file, destination, reason };
  const checkpoints = () => db.fileCheckpoint.findMany({ where: { chatId, runId, source: "external-organize" } });
  return { root, file, destination, owner, chatId, runId, choose, move, checkpoints };
}

test("creation binds the full UTF-8 preview, reason and conversation and publishes once", async t => {
  const f = await fixture(t);
  const content = "\uFEFF记录 🌍\r\n", request = { operation: "create", path: f.destination, content, reason };
  const pending = await prepare(request, f.chatId);
  assert.match(pending.binding.diff!, /记录 🌍/);
  assert.equal(pending.binding.bytes, Buffer.byteLength(content));
  const other = await db.chat.create({ data: { title: "Another" } });
  await assert.rejects(prepare(pending, other.id), { code: "CONFLICT" });
  await assert.rejects(apply({ ...pending, binding: undefined }, f.owner));
  await assert.rejects(apply({ ...pending, reason: "different purpose" }, f.owner));
  await assert.rejects(apply({ ...pending, content: content.replace("\r", "") }, f.owner));
  await assert.rejects(prepare({ ...request, content: "a".repeat(60_000) }, f.chatId), { code: "PAYLOAD_TOO_LARGE" });
  for (const invalid of ["\0", "\uD800", "\uDFFF"]) await assert.rejects(prepare({ ...request, content: invalid }, f.chatId));
  const attempts = await Promise.allSettled([apply(JSON.parse(JSON.stringify(pending)), f.owner), apply(pending, f.owner)]);
  assert.equal(attempts.filter(r => r.status === "fulfilled" && r.value.status === "done").length, 1);
  assert.equal(await readFile(f.destination, "utf8"), content);
  assert.equal((await f.checkpoints()).length, 1);
});

test("undo and redo preserve a copy's original read-only permissions", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t);
  await chmod(f.file, 0o444);
  const pending = await prepare({ ...f.move, operation: "copy" }, f.chatId);
  assert.equal((await apply(pending, f.owner)).status, "done");
  assert.equal((await lstat(f.destination)).mode & 0o777, 0o444);
  assert.equal((await applyUndo(f.chatId, [f.runId]))[0].status, "undone");
  await assert.rejects(readFile(f.destination), { code: "ENOENT" });
  assert.deepEqual(await readFile(f.file), bytes);
  assert.equal((await applyRedo(f.chatId, [f.runId]))[0].status, "redone");
  assert.equal((await lstat(f.destination)).mode & 0o777, 0o444);
  await chmod(f.destination, 0o400);
  assert.equal((await applyUndo(f.chatId, [f.runId]))[0].status, "changed");
  assert.deepEqual(await readFile(f.destination), bytes);
});

test("copy and rename reject stale source identity, replaced parent, occupied destination and unsafe aliases", async t => {
  const f = await fixture(t);
  const folder = path.join(f.root, "out");
  await mkdir(folder);
  const copy = { ...f.move, operation: "copy", destination: path.join(folder, "report.bin") };
  const pending = await prepare(copy, f.chatId);
  assert.doesNotMatch(JSON.stringify(pending), /unpublished report/);
  await assert.rejects(prepare({ ...copy, operation: "rename" }, f.chatId));
  await assert.rejects(prepare({ ...pending, operation: "move" }, f.chatId));
  await assert.rejects(prepare({ ...pending, destination: f.destination }, f.chatId));
  await assert.rejects(prepare({ ...pending, binding: { ...pending.binding, bytes: 0 } }, f.chatId));
  await rename(folder, folder + "-old");
  await mkdir(folder);
  await assert.rejects(apply(pending, f.owner));
  const fresh = await prepare(copy, f.chatId);
  await rename(f.file, f.file + ".old");
  await writeFile(f.file, bytes);
  await assert.rejects(apply(fresh, f.owner));
  const current = await prepare(copy, f.chatId);
  await writeFile(copy.destination, "mine");
  await assert.rejects(apply(current, f.owner));
  assert.equal(await readFile(copy.destination, "utf8"), "mine");
  const alias = path.join(f.root, "alias");
  await symlink(folder, alias, "junction");
  for (const name of ["alias/new.bin", "missing/new.bin", ".env", "report.txt:ads", ...(process.platform === "win32"
    ? ["CON.txt", "aux", "LPT¹.csv", "name.", "conout$", "report?.txt"] : [])]) {
    await assert.rejects(prepare({ ...copy, destination: path.join(f.root, name) }, f.chatId), { code: "FORBIDDEN" });
  }
  await link(f.file, f.file + "-alias");
  await assert.rejects(prepare(f.move, f.chatId));
  assert.deepEqual(await f.checkpoints(), []);
});

for (const operation of ["rename", "delete", "move", "copy"]) {
  test(operation + " preserves binary contents across approval, undo and redo", async t => {
    const f = await fixture(t);
    const destination = operation === "delete" ? undefined : operation === "move"
      ? path.join(await temporary(t, process.cwd()), "文件.bin") : f.destination;
    if (operation === "move" && process.platform === "win32") {
      // A protected DACL can be preserved even when the volumes have different inherited permissions.
      execFileSync(path.join(process.env.SystemRoot || "C:/Windows", "System32", "icacls.exe"), [f.file, "/inheritance:d"]);
    }
    const pending = await prepare({ ...f.move, operation, destination }, f.chatId);
    const result = await apply(JSON.parse(JSON.stringify(pending)), f.owner);
    assert.equal(result.status, "done", JSON.stringify(result.items));
    const count = operation === "move" || operation === "rename" ? 2 : 1;
    assert.equal(result.fileChanges.files.length, count);
    assert.equal((await f.checkpoints()).filter(row => row.restorable).length, count);
    const check = async () => {
      if (operation === "copy") assert.deepEqual(await readFile(f.file), bytes);
      else await assert.rejects(readFile(f.file), { code: "ENOENT" });
      if (destination) assert.deepEqual(await readFile(destination), bytes);
    };
    await check();
    assert.deepEqual((await applyUndo(f.chatId, [f.runId])).map(item => item.status), Array(count).fill("undone"));
    assert.deepEqual(await readFile(f.file), bytes);
    if (destination) await assert.rejects(readFile(destination), { code: "ENOENT" });
    assert.deepEqual((await applyRedo(f.chatId, [f.runId])).map(item => item.status), Array(count).fill("redone"));
    await check();
  });
}

test("movement keeps both files when the destination changes or cancellation arrives before deletion", async t => {
  for (const cancel of [true, false]) {
    const f = await fixture(t);
    const pending = await prepare(f.move, f.chatId);
    const controller = new AbortController();
    let interrupted = false;
    const result = await apply(pending, { ...f.owner, recordProgress: async output => {
      if (interrupted || !(output as { fileChanges: { files: unknown[] } }).fileChanges.files.length) return;
      interrupted = true;
      if (cancel) controller.abort();
      else await writeFile(f.destination, "new work");
    } }, controller.signal);
    assert.equal(result.status, cancel ? "cancelled" : "partial");
    assert.equal(result.items[0].outcome, "written");
    assert.deepEqual(await readFile(f.file), bytes);
    assert.deepEqual(await readFile(f.destination), cancel ? bytes : Buffer.from("new work"));
    assert.equal((await f.checkpoints()).length, 1);
    if (cancel) {
      assert.deepEqual((await applyUndo(f.chatId, [f.runId])).map(item => item.status), ["undone"]);
      await assert.rejects(readFile(f.destination), { code: "ENOENT" });
    }
  }
});

test("crossing the workspace boundary binds the selected grant and the relevant nested AGENTS.md", async t => {
  const f = await fixture(t);
  const root = path.join(f.root, "project"), nested = path.join(root, "child");
  await mkdir(nested, { recursive: true });
  const instructions = path.join(nested, "AGENTS.md"), destination = path.join(nested, "report.bin");
  await writeFile(instructions, "Review reports.");
  const copy = { ...f.move, operation: "copy", destination };
  const pending = await prepare(copy, f.chatId);
  const id = await f.choose(root);
  assert.ok(id);
  await assert.rejects(apply(pending, f.owner));
  const version = async () => (await readScopedProjectInstructions({ id, realPath: root }, "child"))!.instructionsVersion;
  const bound = await prepare({ ...copy, destinationInstructionsVersion: await version() }, f.chatId);
  assert.equal(bound.binding.destinationWorkspace, true);
  assert.equal(bound.binding.sourceWorkspace, false);
  await writeFile(instructions, "Reports are read-only.");
  await assert.rejects(apply(bound, f.owner), { code: "CONFLICT" });
  const updated = await prepare({ ...copy, destinationInstructionsVersion: await version() }, f.chatId);
  const result = await apply(updated, f.owner);
  assert.equal(result.status, "done", JSON.stringify(result.items));
  assert.equal(result.fileChanges.files[0].workspaceId, id);
  assert.deepEqual(result.fileChanges.files[0].after, { bytes: bytes.length, hash: contentHash(bytes) });
  const out = { ...copy, path: destination, destination: f.destination, instructionsVersion: await version() };
  await assert.rejects(prepare({ ...out, destination: path.join(root, "copy.bin") }, f.chatId), { code: "VALIDATION_ERROR" });
  const outbound = await prepare(out, f.chatId);
  assert.equal(outbound.binding.sourceWorkspace, true);
  await f.choose(null);
  await assert.rejects(apply(outbound, f.owner));
  await assert.rejects(readFile(f.destination), { code: "ENOENT" });
});

test("an external move can publish and remove nested workspace instructions", async t => {
  const f = await fixture(t);
  const root = path.join(f.root, "project"), nested = path.join(root, "team/child");
  await mkdir(nested, { recursive: true });
  await writeFile(path.join(root, "team/AGENTS.md"), "Parent instructions");
  const id = await f.choose(root);
  assert.ok(id);
  const instructions = path.join(nested, "AGENTS.md");
  const version = async () => (await readScopedProjectInstructions({ id, realPath: root }, "team/child"))!.instructionsVersion;
  await writeFile(f.file, "Child instructions");
  const inbound = await prepare({ ...f.move, destination: instructions, destinationInstructionsVersion: await version() }, f.chatId);
  assert.equal((await apply(inbound, f.owner)).status, "done");
  assert.equal(await readFile(instructions, "utf8"), "Child instructions");
  const outbound = await prepare({ ...f.move, path: instructions, instructionsVersion: await version() }, f.chatId);
  assert.equal((await apply(outbound, f.owner)).status, "done");
  assert.equal(await readFile(f.destination, "utf8"), "Child instructions");
  await assert.rejects(readFile(instructions), { code: "ENOENT" });
});

for (const conflict of ["source replaced", "parent rules changed"]) {
  test(`an external move reports a conflict after claiming the original when ${conflict}`, async t => {
    const f = await fixture(t);
    const root = path.join(f.root, "project"), nested = path.join(root, "team/child");
    await mkdir(nested, { recursive: true });
    const instructions = path.join(nested, "AGENTS.md"), parent = path.join(root, "team/AGENTS.md");
    await writeFile(parent, "Parent instructions");
    await writeFile(instructions, "Child instructions");
    const id = await f.choose(root);
    assert.ok(id);
    const instructionsVersion = (await readScopedProjectInstructions({ id, realPath: root }, "team/child"))!.instructionsVersion;
    const pending = await prepare({ ...f.move, path: instructions, instructionsVersion }, f.chatId);
    const move = fs.rename;
    let retained = "";
    try {
      fs.rename = async (from, to) => {
        await move(from, to);
        if (from !== instructions) return;
        retained = String(to);
        if (conflict === "source replaced") await writeFile(instructions, "Replacement", { flag: "wx" });
        else await writeFile(parent, "Changed parent");
      };
      syncBuiltinESMExports();
      const result = await apply(pending, f.owner);
      assert.ok(retained);
      assert.equal(result.status, "partial");
      assert.deepEqual(result.items.map(item => item.outcome), ["written", "needs-check"]);
      assert.deepEqual((await f.checkpoints()).map(row => row.kind), ["created"]);
      assert.equal(await readFile(f.destination, "utf8"), "Child instructions");
      if (conflict === "source replaced") {
        assert.equal(await readFile(instructions, "utf8"), "Replacement");
        assert.equal(await readFile(retained, "utf8"), "Child instructions");
      } else {
        assert.equal(await readFile(parent, "utf8"), "Changed parent");
        assert.equal(await readFile(instructions, "utf8"), "Child instructions");
      }
    } finally {
      fs.rename = move;
      syncBuiltinESMExports();
    }
  });
}

test("a failed deletion checkpoint restores the original and only leaves the approved copy to undo", async t => {
  const f = await fixture(t);
  const pending = await prepare(f.move, f.chatId);
  await db.$executeRawUnsafe(`CREATE TRIGGER refuse_deletion BEFORE INSERT ON file_checkpoints WHEN NEW.kind = 'deleted'
    BEGIN SELECT RAISE(ABORT, 'checkpoint unavailable'); END`);
  try {
    const result = await apply(pending, f.owner);
    assert.equal(result.status, "partial");
    assert.deepEqual(result.items.map(item => item.outcome), ["written", "needs-check"]);
  } finally { await db.$executeRawUnsafe("DROP TRIGGER refuse_deletion"); }
  assert.deepEqual(await readFile(f.file), bytes);
  assert.deepEqual(await readFile(f.destination), bytes);
  assert.deepEqual((await f.checkpoints()).map(row => row.kind), ["created"]);
  assert.deepEqual((await applyUndo(f.chatId, [f.runId])).map(item => item.status), ["undone"]);
  await assert.rejects(readFile(f.destination), { code: "ENOENT" });
});

test("Windows refuses a move when the target would inherit different permissions", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t);
  const target = await temporary(t, process.cwd()), destination = path.join(target, "report.bin");
  const icacls = path.join(process.env.SystemRoot || "C:/Windows", "System32", "icacls.exe");
  execFileSync(icacls, [target, "/deny", "*S-1-5-32-546:(OI)(IO)(WD)"]);
  const result = await apply(await prepare({ ...f.move, destination }, f.chatId), f.owner);
  assert.equal(result.status, "partial");
  assert.equal(result.items[1].outcome, "not-run");
  assert.deepEqual(await readFile(f.file), bytes);
  await assert.rejects(readFile(destination), { code: "ENOENT" });
  assert.deepEqual(await f.checkpoints(), []);
});

test("unrelated workspace selection keeps a single-file decision valid until either endpoint enters scope", async t => {
  const f = await fixture(t);
  const unrelated = path.join(f.root, "unrelated");
  await mkdir(unrelated);
  const pending = await prepare({ ...f.move, operation: "copy" }, f.chatId);
  await f.choose(unrelated);
  const resumed = await prepare(JSON.parse(JSON.stringify(pending)), f.chatId);
  assert.deepEqual(resumed.binding, pending.binding);
  const result = await apply(resumed, f.owner);
  assert.equal(result.status, "done");
  assert.equal(result.fileChanges.files[0].workspaceId, null);
  assert.deepEqual(result.fileChanges.files[0].after, { bytes: bytes.length });
  const deletion = await prepare({ operation: "delete", path: f.destination, reason }, f.chatId);
  await f.choose(f.root);
  await assert.rejects(apply(deletion, f.owner), { code: "VALIDATION_ERROR" });
  assert.deepEqual(await readFile(f.destination), bytes);
});

test("an occupied destination found after approval is kept even during execution", async t => {
  const f = await fixture(t);
  const pending = await prepare(f.move, f.chatId);
  let first = true;
  const result = await apply(pending, { ...f.owner, recordProgress: async () => {
    if (!first) return;
    first = false;
    await writeFile(f.destination, "existing", { flag: "wx" });
  } });
  assert.equal(result.status, "partial");
  assert.deepEqual(await readFile(f.file), bytes);
  assert.equal(await readFile(f.destination, "utf8"), "existing");
  assert.deepEqual(await f.checkpoints(), []);
});
