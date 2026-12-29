import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, test } from "node:test";
import { link, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";

const cleanup = createTestDatabase();
const { db } = await import("@/db");
const { createGrant, listGrants, revokeGrant } = await import("@/lib/local-files/grants");
const { bindTerminalApproval, runTerminalCommand, getTerminalSession } = await import("@/lib/terminal/runtime");
const { captureFileSnapshot, compareFileSnapshots, FILE_SNAPSHOT_LIMITS } = await import("@/lib/terminal/file-changes");
const { collectEditedFiles } = await import("@/lib/terminal/file-change-summary");

test("moving a local file keeps each directory and recovery reference even with identical names", () => {
  const source = { grantId: "source", cwd: "/a", workspaceId: null, path: "notes.md", before: { bytes: 3 }, after: null, kind: "deleted" };
  const target = { grantId: "target", cwd: "/b", workspaceId: null, path: "notes.md", before: null, after: { bytes: 3 }, kind: "created" };
  const collect = (files: unknown[], complete: boolean) => collectEditedFiles([{ type: "tool-organizeExternalProjectFile", state: "output-available",
    output: { workspaceId: null, fileChanges: { files, complete } } }]);
  assert.deepEqual(collect([target, source], true).files.map(file => [file.grantId, file.cwd, file.kind, file.standalone]),
    [["source", "/a", "deleted", true], ["target", "/b", "created", true]]);
  const partial = collect([target], false);
  assert.equal(partial.complete, false);
  assert.equal(partial.files[0]?.grantId, "target");
});
const resolveRoute = await import("@/app/api/terminal/files/resolve/route");
const roots: string[] = [];
const win = process.platform === "win32";

async function folder() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "ria-file-changes-"))); roots.push(root);
  const grant = await createGrant({ path: root });
  return (await listGrants()).find(value => value.id === grant.id)!;
}
const run = async (grantId: string, command: string, signal?: AbortSignal) => runTerminalCommand(await bindTerminalApproval({ grantId, command }), signal);
after(async () => {
  await db.$disconnect();
  for (const root of roots) {
    if (path.dirname(root) !== await realpath(tmpdir()) || !path.basename(root).startsWith("ria-file-changes-")) throw new Error("Unexpected file-change test directory");
    await rm(root, { recursive: true, force: true });
  }
  cleanup();
});

test("a local creation opens only its recorded file and refuses hard links", async () => {
  const { prepareExternalOrganizeApproval, applyExternalOrganize } = await import("@/lib/project-files/external-organize");
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "ria-file-changes-")));
  roots.push(root);
  const { id: chatId } = await db.chat.create({ data: { title: "Create notes" } });
  const { id: runId } = await db.agentRun.create({ data: { chatId, goal: "Create notes" } });
  const absolutePath = path.join(root, "notes.txt");
  const input = await prepareExternalOrganizeApproval({ operation: "create", path: absolutePath, content: "", reason: "Create notes" }, chatId);
  const result = await applyExternalOrganize(input, { chatId, runId, recordProgress: async () => {} });
  assert.equal(result.status, "done");
  const { grantId } = result.fileChanges.files[0];
  const resolve = (name: string) => resolveRoute.POST(new NextRequest("http://localhost/api/terminal/files/resolve", {
    method: "POST", headers: { cookie: localAccessCookie(), "content-type": "application/json" }, body: JSON.stringify({ grantId, path: name }),
  }));
  assert.equal((await (await resolve("notes.txt")).json()).data.absolutePath, absolutePath);
  await link(absolutePath, path.join(root, "alias.txt"));
  assert.equal((await resolve("alias.txt")).status, 404);
  assert.equal((await resolve("notes.txt")).status, 403);
});

test("terminal results report actual created, modified and deleted files, including same-size edits, without reporting reads", async () => {
  const grant = await folder();
  await writeFile(path.join(grant.realPath, "source.ts"), "export const value = 1;\n");
  await writeFile(path.join(grant.realPath, "obsolete.txt"), "old\n");
  const command = win ? "[IO.File]::WriteAllText('source.ts', \"export const value = 2;`n\"); [IO.File]::WriteAllText('新增.md', \"# Done`n\"); Remove-Item -LiteralPath 'obsolete.txt'"
    : "printf 'export const value = 2;\\n' > source.ts; printf '# Done\\n' > 新增.md; rm obsolete.txt";
  const result = await run(grant.id, command);
  assert.equal(result.status, "completed", result.stderr);
  assert.equal(result.fileChanges?.complete, true);
  assert.deepEqual(Object.fromEntries(result.fileChanges!.files.map(file => [file.path, file.kind])), { "source.ts": "modified", "obsolete.txt": "deleted", "新增.md": "created" });
  const hash = createHash("sha256").update("export const value = 2;\n").digest("hex").slice(0, 16);
  assert.deepEqual(result.fileChanges!.files.find(file => file.path === "source.ts")!.after, { bytes: 24, lines: 1, hash });
  assert.equal(result.fileChanges!.files.find(file => file.path === "obsolete.txt")!.after, null);
  assert.equal((await run(grant.id, win ? "Get-Content -LiteralPath 'source.ts'" : "cat source.ts")).fileChanges!.files.length, 0);
  assert.equal((await readFile(path.join(grant.realPath, "新增.md"), "utf8")), "# Done\n");
});

test("copying over a terminal artifact requires a read or validation of the replacement bytes", async () => {
  const { bindOrganize, applyOrganize } = await import("@/lib/project-files/organize");
  const { readProjectFile } = await import("@/lib/project-files/service");
  const { deliveryEvidence } = await import("@/lib/chat/finish-reason");
  const grant = await folder();
  const grantId = grant.id, target = "output.txt";
  const { id: chatId } = await db.chat.create({ data: { title: "Replace output", workspaceGrantId: grantId } });
  const { id: runId } = await db.agentRun.create({ data: { chatId, goal: "Replace output" } });
  await writeFile(path.join(grant.realPath, "replacement.txt"), "new");
  const terminal = async (command: string, verifyFile?: string) => {
    const input = await bindTerminalApproval({ grantId, command, verifyFile });
    const output = await runTerminalCommand(input);
    assert.equal(output.status, "completed", output.stderr);
    return { toolName: "runTerminalCommand", state: "output-available", input, output };
  };
  const read = async () => {
    const input = { grantId, path: target, startLine: 1, lineCount: 10 };
    return { toolName: "readProjectFile", state: "output-available", input, output: await readProjectFile(input) };
  };
  const built = await terminal(win ? "[IO.File]::WriteAllText('output.txt', 'old')" : "printf old > output.txt");
  const original = await read();
  assert.equal(deliveryEvidence([built, original]).delivery, "reported");
  const input = await bindOrganize({ grantId, operation: "copy", path: "replacement.txt", destination: target, overwrite: true });
  const output = await applyOrganize(input, { chatId, runId, recordProgress: async () => {} });
  assert.equal(output.status, "done", JSON.stringify(output.items));
  assert.ok(Number.isFinite(Date.parse(output.startedAt)));
  const copied = { toolName: "organizeProjectFile", state: "output-available", input, output };
  const steps = [built, original, copied];
  assert.equal(deliveryEvidence(steps).delivery, "unverified");
  assert.equal(deliveryEvidence([...steps, original]).delivery, "unverified");
  assert.equal(deliveryEvidence([...steps, await read()]).delivery, "reported");
  const checked = await terminal(win ? "(Get-FileHash -LiteralPath 'output.txt' -Algorithm SHA256).Hash"
    : "sha256sum output.txt | cut -d ' ' -f 1", target);
  assert.equal(checked.output.fileCheck?.status, "matched");
  assert.equal(deliveryEvidence([...steps, checked]).delivery, "reported");
});

test("a restored background snapshot stays behind a later checked edit in the saved reply", async () => {
  const { bindProjectEdit, applyProjectEdit, readProjectFile } = await import("@/lib/project-files/service");
  const { checkTerminalCommand } = await import("@/lib/terminal/runtime");
  const { sessions } = await import("@/lib/terminal/live-sessions");
  const { deliveryEvidence } = await import("@/lib/chat/finish-reason");
  const { encodePersistedAssistantToolMessage, decodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
  const grant = await folder();
  const grantId = grant.id, filename = "output.txt";
  const { id: chatId } = await db.chat.create({ data: { title: "Edit after exit", workspaceGrantId: grantId } });
  const { id: runId } = await db.agentRun.create({ data: { chatId, goal: "Write output" } });
  const launch = await bindTerminalApproval({ grantId, runInBackground: true,
    command: win ? "[IO.File]::WriteAllText('output.txt', 'old')" : "printf old > output.txt" });
  const { id } = await runTerminalCommand(launch, undefined, runId, { chatId });
  await sessions().get(id)!.done;
  sessions().delete(id);
  const read = { grantId, path: filename, startLine: 1, lineCount: 10 };
  const before = await readProjectFile(read);
  const edit = await bindProjectEdit({ grantId, path: filename, expectedHash: before.hash, content: "verified" });
  const saved = await applyProjectEdit(edit, undefined, { chatId, runId });
  const current = await readProjectFile(read);
  const exit = await checkTerminalCommand(id, chatId);
  assert.equal(exit.status, "completed");
  assert.equal(exit.historical, true);
  assert.ok(Date.parse(exit.finishedAt!) < Date.parse(saved.startedAt));
  const result = decodePersistedAssistantToolMessage(encodePersistedAssistantToolMessage({
    type: "assistant-tool-message", text: "Done", tools: [
      { toolCallId: "edit", toolName: "editProjectFile", state: "output-available", input: edit, output: saved },
      { toolCallId: "read", toolName: "readProjectFile", state: "output-available", input: read, output: current },
      { toolCallId: "late", toolName: "checkTerminalCommand", state: "output-available", input: { id }, output: exit },
    ],
  }))!;
  assert.equal(deliveryEvidence(result.tools).delivery, "reported");
  assert.equal(deliveryEvidence([result.tools[0], result.tools[2]]).delivery, "unverified");
  const summary = collectEditedFiles(result.tools.map(tool => ({ ...tool, type: "tool-" + tool.toolName })));
  assert.deepEqual(summary.files, [{ ...saved.fileChanges.files[0], kind: "created", before: null,
    grantId, cwd: grant.realPath, observed: true }]);
});

test("a newly observed file without a digest keeps the change list partial even on subsequent walks", async t => {
  const grant = await folder();
  const { readBytes } = FILE_SNAPSHOT_LIMITS;
  t.after(() => { Object.assign(FILE_SNAPSHOT_LIMITS, { readBytes }); });
  Object.assign(FILE_SNAPSHOT_LIMITS, { readBytes: 4 });
  const before = await captureFileSnapshot(grant.realPath);
  await writeFile(path.join(grant.realPath, "large.bin"), "large");
  const after = await captureFileSnapshot(grant.realPath);
  const changes = compareFileSnapshots(before, after);
  assert.deepEqual(changes, { complete: false, files: [{ path: "large.bin", kind: "created", before: null, after: { bytes: 5 } }] });
  const untouched = await captureFileSnapshot(grant.realPath);
  assert.deepEqual(compareFileSnapshots(after, untouched), { complete: false, files: [] });
  Object.assign(FILE_SNAPSHOT_LIMITS, { readBytes });
  const hashed = await captureFileSnapshot(grant.realPath);
  assert.deepEqual(compareFileSnapshots(untouched, hashed), { complete: false, files: [] });
  const cached = await captureFileSnapshot(grant.realPath);
  assert.deepEqual(compareFileSnapshots(hashed, cached), { complete: true, files: [] });
});

test("failed and stopped commands retain the file changes actually written before exit", async () => {
  const grant = await folder();
  const failed = await run(grant.id, win ? "[IO.File]::WriteAllText('partial.txt','saved'); exit 7" : "printf saved > partial.txt; exit 7");
  assert.equal(failed.status, "failed");
  assert.equal(failed.fileChanges?.files[0].path, "partial.txt");
  const input = await bindTerminalApproval({ grantId: grant.id, command: win ? "[IO.File]::WriteAllText('stopped.txt','saved'); [Console]::WriteLine('ready'); Start-Sleep -Seconds 30" : "printf saved > stopped.txt; printf ready; sleep 30" });
  const controller = new AbortController();
  const pending = runTerminalCommand(input, controller.signal);
  try {
    const deadline = Date.now() + 10_000;
    while (!getTerminalSession(input.binding.sessionId).stdout.includes("ready")) {
      if (Date.now() > deadline) assert.fail("Command never became ready");
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    controller.abort();
    const stopped = await pending;
    assert.equal(stopped.status, "stopped");
    assert.equal(stopped.fileChanges?.files[0].path, "stopped.txt");
  } finally { controller.abort(); await pending.catch(() => {}); }
});

test("snapshots skip dependencies and junctions, and partial observations do not invent additions or deletions", async () => {
  const grant = await folder();
  const outside = await folder();
  await mkdir(path.join(grant.realPath, "node_modules"));
  await writeFile(path.join(grant.realPath, "node_modules", "ignored.ts"), "dependency");
  await writeFile(path.join(outside.realPath, "outside.txt"), "outside");
  await symlink(outside.realPath, path.join(grant.realPath, "linked"), win ? "junction" : "dir");
  const before = await captureFileSnapshot(grant.realPath);
  assert.deepEqual([...before.files.keys()], []);
  await writeFile(path.join(grant.realPath, "inside.ts"), "const value = 1;\n");
  const after = await captureFileSnapshot(grant.realPath);
  assert.deepEqual(compareFileSnapshots(before, after).files.map(file => file.path), ["inside.ts"]);
  assert.deepEqual(compareFileSnapshots({ ...before, complete: false }, after), { files: [], complete: false });
  assert.deepEqual(compareFileSnapshots(after, { ...before, complete: false }), { files: [], complete: false });
});

test("opening a reported file rechecks authentication, containment, current permission and existence without format restrictions", async () => {
  const grant = await folder();
  const outside = await folder();
  await writeFile(path.join(grant.realPath, "file.tsx"), "export default function Page() {}\n");
  await writeFile(path.join(outside.realPath, "outside.txt"), "outside");
  await symlink(outside.realPath, path.join(grant.realPath, "linked"), win ? "junction" : "dir");
  const request = (name: string, cookie = localAccessCookie()) => new NextRequest("http://localhost/api/terminal/files/resolve", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ grantId: grant.id, path: name }) });
  assert.equal((await resolveRoute.POST(request("file.tsx", ""))).status, 401);
  const response = await resolveRoute.POST(request("file.tsx"));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).data.absolutePath, await realpath(path.join(grant.realPath, "file.tsx")));
  for (const name of ["../outside.txt", "C:/outside.txt", "file.tsx:stream", "file\0.tsx", "/absolute.txt"]) assert.equal((await resolveRoute.POST(request(name))).status, 400);
  assert.equal((await resolveRoute.POST(request("linked/outside.txt"))).status, 403);
  assert.equal((await resolveRoute.POST(request("deleted.ts"))).status, 404);
  // A withdrawn folder resolves nothing.
  await revokeGrant(grant.id);
  assert.equal((await resolveRoute.POST(request("file.tsx"))).status, 403);
});

test("a reply merges repeated edits and drops files created then deleted within that reply", () => {
  const part = (files: unknown[], complete = true) => ({ type: "tool-runTerminalCommand", state: "output-available", output: { grantId: "folder", cwd: "fixture", fileChanges: { files, complete } } });
  const first = { path: "created.ts", kind: "created", before: null, after: { bytes: 12, lines: 1 } };
  const second = { ...first, kind: "modified", before: first.after, after: { bytes: 24, lines: 2 } };
  const result = collectEditedFiles([part([first]), part([second])]);
  assert.equal(result.files.length, 1);
  assert.equal(result.files[0].kind, "created");
  assert.equal(result.files[0].after?.lines, 2);
  assert.deepEqual(collectEditedFiles([part([first]), part([{ ...second, kind: "deleted", after: null }])]).files, []);
  assert.equal(collectEditedFiles([part([], false)]).complete, false);
  for (const type of ["tool-checkTerminalCommand", "tool-stopTerminalCommand"]) {
    const { output, state } = part([second]);
    const result = collectEditedFiles([{ type, state, output: { ...output, workspaceRoot: "parent" } }]);
    assert.deepEqual(result.files, [{ ...second, grantId: "folder", cwd: "parent", observed: true }]);
  }
  assert.deepEqual(collectEditedFiles([{ type: "tool-runTerminalCommand", state: "output-available", output: {} }]), { files: [], complete: true });
});

test("checking a terminal exit again cannot undo a later edit or bring back a deleted file in the reply", () => {
  const target = { grantId: "folder", cwd: "fixture" };
  const part = (type: string, output: object) => ({ type, state: "output-available", output: { ...target, ...output } });
  const created = { path: "result.txt", kind: "created", before: null, after: { bytes: 11 } };
  const first = { id: "first", status: "completed", fileChanges: { complete: true, files: [created] } };
  const observed = [
    part("tool-runTerminalCommand", { id: first.id, status: "running", finishedAt: null }),
    part("tool-checkTerminalCommand", { id: first.id, status: "completed", finishedAt: null }),
    part("tool-checkTerminalCommand", first),
  ];
  const edited = part("tool-editProjectFile", { fileChanges: { complete: true, files: [
    { ...created, kind: "modified", before: created.after, after: { bytes: 22 } },
  ] } });
  const deleted = part("tool-runTerminalCommand", { id: "second", status: "completed", fileChanges: { complete: true, files: [
    { ...created, kind: "deleted", before: created.after, after: null },
  ] } });
  for (const replay of [part("tool-stopTerminalCommand", first), part("tool-checkTerminalCommand", { ...first, historical: true })]) {
    assert.deepEqual(collectEditedFiles([...observed, edited, replay]).files,
      [{ ...created, ...target, after: { bytes: 22 }, observed: true }]);
    assert.deepEqual(collectEditedFiles([...observed, deleted, replay]).files, []);
  }
  const another = part("tool-runTerminalCommand", { ...first, id: "third" });
  assert.deepEqual(collectEditedFiles([...observed, deleted, another]).files, [{ ...created, ...target, observed: true }]);
});

test("the file summary uses exit order even when the first check of a command comes late", () => {
  const target = { grantId: "folder", cwd: "D:\\project" };
  const part = (second: number, files: object[]) => ({
    type: "tool-checkTerminalCommand", state: "output-available", output: { ...target,
      id: String(second), status: "completed", finishedAt: new Date(1000 * second).toISOString(), fileChanges: { complete: true, files },
    },
  });
  const first = { path: "result.txt", kind: "created", before: null, after: { bytes: 11 } };
  const second = { ...first, kind: "modified", before: first.after, after: { bytes: 22 } };
  const third = { ...first, kind: "deleted", before: second.after, after: null };
  assert.deepEqual(collectEditedFiles([part(2, [second]), part(1, [first])]).files,
    [{ ...first, ...target, after: { bytes: 22 }, observed: true }]);
  assert.deepEqual(collectEditedFiles([part(2, [second]), part(3, [third]), part(1, [first])]).files, []);
  assert.equal(collectEditedFiles([part(1, [first, { ...first, path: "RESULT.txt" }])]).files.length, 2);
  const recreated = { ...part(4, [first]), type: "tool-editProjectFile" };
  assert.deepEqual(collectEditedFiles([part(1, [first]), part(3, [third]), recreated, part(2, [second])]).files,
    [{ ...first, ...target }]);
});
