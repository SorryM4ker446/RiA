import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { createTestDatabase } from "../helpers/database";

const cleanup = createTestDatabase();
const { db } = await import("@/db");
const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
const { conversationWorkspace, requireConversationWorkspace } = await import("@/lib/local-files/workspace");
const { resolveDelegatedDirectory, verifyDelegatedDirectory } = await import("@/lib/local-files/delegated-directory");
const { readProjectInstructions } = await import("@/lib/local-files/project-instructions");
const { listProjectDirectoryTool: list, searchProjectFilesTool: search, readProjectFileTool: read } = await import("@/tools/project-files");
after(async () => { await db.$disconnect(); cleanup(); });

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ria-delegated-")));
  const { id: grantId } = await createGrant({ path: root });
  t.after(async () => {
    await revokeGrant(grantId);
    if (dirname(root) !== await realpath(tmpdir()) || !basename(root).startsWith("ria-delegated-")) throw new Error("Unexpected test directory");
    await rm(root, { recursive: true, force: true });
  });
  const { id: chatId } = await db.chat.create({ data: { title: "Review", workspaceGrantId: grantId } });
  const workspace = (await conversationWorkspace(chatId))!;
  const folder = join(root, "docs"), sibling = join(root, "docs-old");
  await mkdir(join(folder, "nested"), { recursive: true });
  await mkdir(sibling);
  const directoryScope = await resolveDelegatedDirectory(workspace, "docs");
  const context = { workspaceId: "local", trigger: "auto" as const, chatId, directoryScope,
    verifyWorkspaceTarget: () => requireConversationWorkspace(chatId, grantId) };
  return { root, folder, sibling, workspace, context, grantId };
}

test("a delegated folder supplies its own root, instructions, nested rules and file formats without creating a grant", async t => {
  const { root, folder, workspace, grantId, context } = await fixture(t);
  await writeFile(join(root, "AGENTS.md"), "Parent instructions");
  await writeFile(join(root, "notes.txt"), "Parent notes");
  await writeFile(join(folder, "AGENTS.md"), "Review instructions");
  await writeFile(join(folder, "notes.txt"), "Review notes");
  await writeFile(join(folder, "nested", "AGENTS.md"), "Nested instructions");
  await writeFile(join(folder, "nested", "notes.txt"), "Nested notes");
  await writeFile(join(folder, "report.csv"), "name\nreview\n");
  const view = await verifyDelegatedDirectory(context.directoryScope);
  assert.equal(view.realPath, folder);
  const rules = await readProjectInstructions({ ...workspace, path: view.realPath });
  assert.ok(rules?.status === "loaded");
  assert.match(rules.prompt, /Review instructions/);
  assert.doesNotMatch(rules.prompt, /Parent instructions/);
  const page = await list.execute({ ...context, input: list.inputSchema.parse({ grantId }) });
  assert.deepEqual(page.entries.map(entry => entry.path), ["AGENTS.md", "nested", "notes.txt", "report.csv"]);
  const notes = await read.execute({ ...context, input: read.inputSchema.parse({ grantId, path: "notes.txt" }) });
  assert.ok("lines" in notes && notes.lines[0].text === "Review notes");
  const nested = await read.execute({ ...context, input: read.inputSchema.parse({ grantId, path: join(folder, "nested", "notes.txt") }) });
  assert.equal(nested.path, "nested/notes.txt");
  assert.deepEqual(nested.instructions?.files.map(file => [file.path, file.instructions]), [["nested/AGENTS.md", "Nested instructions"]]);
  const table = await read.execute({ ...context, input: read.inputSchema.parse({ grantId, path: "report.csv", table: {} }) });
  assert.ok("kind" in table && table.kind === "local-file-table" && table.cells[1].value === "review");
  assert.equal((await conversationWorkspace(context.chatId))?.path, root);
  assert.equal(await db.directoryGrant.count(), 1);
});

test("delegated instructions wait for an earlier write and file reads reserve the target within the view", async t => {
  const { context, folder, grantId } = await fixture(t);
  const { prepareDelegation } = await import("@/lib/agents/task-runtime");
  const { ToolSchedule } = await import("@/lib/agent/tool-schedule");
  const { projectAccess } = await import("@/tools/file-access");
  const { createModelSchedule } = await import("@/tools/model-schedule");
  const { filePathKey } = await import("@/lib/project-files/external-target");
  const delegation = await prepareDelegation({ chatId: context.chatId, directory: "docs" });
  const instructionFile = join(folder, "AGENTS.md");
  await writeFile(instructionFile, "Before");
  const writer = new ToolSchedule();
  const operation = writer.plan(undefined, projectAccess(folder, true, ["AGENTS.md"]));
  let pending!: ReturnType<typeof delegation.readInstructions>;
  await writer.run(operation, undefined, async () => {
    const stop = new AbortController();
    const cancelled = delegation.readInstructions(stop.signal);
    stop.abort();
    await assert.rejects(cancelled, { name: "AbortError" });
    pending = delegation.readInstructions();
    await writeFile(instructionFile, "After");
  }, () => true);
  const current = await pending;
  assert.ok(current?.status === "loaded" && current.prompt.includes("After"));

  const path = "notes.txt";
  await writeFile(join(folder, path), "Evidence");
  const dispatch = createModelSchedule([read], folder, context.chatId, delegation.directoryScope);
  const { access } = dispatch.operation(read, { grantId, path });
  assert.ok(typeof access === "object" && "paths" in access && access.resolvePaths);
  assert.deepEqual(await access.resolvePaths(), [filePathKey(join(folder, path))]);
});

test("search pagination belongs to the original delegation and cannot consume the parent or another child's cursor", async t => {
  const { root, folder, sibling, workspace, grantId, context } = await fixture(t);
  for (const file of [join(root, "root.txt"), join(folder, "one.txt"), join(folder, "nested", "two.txt"), join(sibling, "other.txt")]) {
    await writeFile(file, "search marker");
  }
  const query = (directoryScope: typeof context.directoryScope | undefined, cursor?: string) =>
    search.execute({ ...context, directoryScope, input: search.inputSchema.parse({ grantId, ...(cursor ? { cursor } : { literal: "search marker", limit: 1 }) }) });
  const parent = await query(undefined), child = await query(context.directoryScope);
  assert.ok(parent.nextCursor && child.nextCursor);
  await assert.rejects(query(context.directoryScope, parent.nextCursor), { code: "CONFLICT" });
  await assert.rejects(query(undefined, child.nextCursor), { code: "CONFLICT" });
  await assert.rejects(query(await resolveDelegatedDirectory(workspace, "docs"), child.nextCursor), { code: "CONFLICT" });
  await assert.rejects(query(await resolveDelegatedDirectory(workspace, "docs-old"), child.nextCursor), { code: "CONFLICT" });
  const rest = await query(context.directoryScope, child.nextCursor);
  assert.deepEqual([...child.matches, ...rest.matches].map(hit => hit.path).sort(), ["nested/two.txt", "one.txt"]);
  assert.equal(rest.nextCursor, null);
  assert.equal((await query(undefined, parent.nextCursor)).matches.length, 3);
});

test("a delegated root rejects redirects, parent paths and sibling links but allows links inside the selected tree", async t => {
  const { root, folder, sibling, workspace, context, grantId } = await fixture(t);
  const link = (target: string, name: string) => symlink(target, name, process.platform === "win32" ? "junction" : "dir");
  await link(sibling, join(root, "redirect"));
  await link(sibling, join(folder, "outside"));
  await link(join(folder, "nested"), join(folder, "inside"));
  await writeFile(join(sibling, "note.txt"), "Sibling text");
  await writeFile(join(folder, "nested", "note.txt"), "Visible text");
  for (const name of [".", root, folder, "redirect", "../docs", "missing"]) {
    await assert.rejects(resolveDelegatedDirectory(workspace, name), { code: "FORBIDDEN" });
  }
  const inspect = (path: string, id = grantId) => read.execute({ ...context, input: read.inputSchema.parse({ grantId: id, path }) });
  await assert.rejects(inspect(join(sibling, "note.txt")), { reason: "outside-grant" });
  await assert.rejects(inspect("../docs-old/note.txt"), { reason: "traversal" });
  await assert.rejects(inspect("outside/note.txt"), { reason: "symlink-escape" });
  await assert.rejects(inspect("nested/note.txt", "different-grant"), { code: "FORBIDDEN" });
  const local = await inspect("inside/note.txt");
  assert.ok("lines" in local && local.lines[0].text === "Visible text");
  await assert.rejects(list.execute({ ...context, input: list.inputSchema.parse({ grantId, directory: "outside" }) }), { reason: "symlink-escape" });
  await assert.rejects(search.execute({ ...context, input: search.inputSchema.parse({ grantId, literal: "text", directory: "outside" }) }), { reason: "symlink-escape" });
  const page = await search.execute({ ...context, input: search.inputSchema.parse({ grantId, literal: "text" }) });
  assert.deepEqual(page.matches.map(hit => hit.path), ["nested/note.txt"]);
});

test("directory replacement, grant updates and revocation invalidate a live view", async t => {
  const { root, folder, workspace, context, grantId } = await fixture(t);
  await writeFile(join(folder, "notes.txt"), "Old notes");
  const input = read.inputSchema.parse({ grantId, path: "notes.txt" });
  await assert.rejects(read.execute({ ...context, input, verifyWorkspaceTarget: async () => {
    await rename(folder, join(root, "original"));
    await mkdir(folder);
    await writeFile(join(folder, "notes.txt"), "Replacement notes");
  } }), { code: "FORBIDDEN" });
  await assert.rejects(read.execute({ ...context, input }), { code: "FORBIDDEN" });
  const fresh = await resolveDelegatedDirectory(workspace, "docs");
  assert.notEqual(fresh.identity, context.directoryScope.identity);
  await db.directoryGrant.update({ where: { id: grantId }, data: { updatedAt: new Date(Date.parse(fresh.grantRevision) + 1000) } });
  await assert.rejects(verifyDelegatedDirectory(fresh), { code: "FORBIDDEN" });
  const renewed = await resolveDelegatedDirectory(workspace, "docs");
  await revokeGrant(grantId);
  await assert.rejects(verifyDelegatedDirectory(renewed), { code: "FORBIDDEN" });
});
