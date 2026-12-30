import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test, type TestContext } from "node:test";
import { asSchema } from "ai";
import { createTestDatabase } from "../helpers/database";

const cleanup = createTestDatabase();
process.env.APP_RUNTIME = "test";
const { db } = await import("@/db");
const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
const { conversationWorkspace } = await import("@/lib/local-files/workspace");
const { contentHash } = await import("@/lib/project-files/text");
const { PROJECT_FILE_LIMITS } = await import("@/lib/project-files/service");
const { bindDiscovery, findExternalProjectFiles } = await import("@/lib/project-files/external-discovery");
const { editApprovedExternalFile, externalEditInput, externalReadInput, prepareExternalFileApproval,
  readApprovedExternalFileForChat, verifyExternalFileApproval } = await import("@/lib/project-files/external");
const readTool = "readExternalProjectFile", editTool = "editExternalProjectFile";

after(async () => { await db.$disconnect(); cleanup(); });

async function fixture(t: TestContext, initial = "\uFEFF记录\r\n状态：待办\r\n", name = "工作 纪要.md") {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "ria-local-text-")));
  const grants: string[] = [];
  t.after(async () => {
    for (const id of grants) await revokeGrant(id);
    if (path.dirname(root) !== await realpath(tmpdir()) || !path.basename(root).startsWith("ria-local-text-")) throw Error("Unexpected test directory");
    await rm(root, { recursive: true, force: true });
  });
  const file = path.join(root, name);
  await writeFile(file, initial);
  const { id: chatId } = await db.chat.create({ data: { title: "Check the notes" } });
  const run = await db.agentRun.create({ data: { chatId, goal: "Update one file" } });
  const owner = { chatId, runId: run.id, toolCallId: "read-notes" };
  const request = { path: file, reason: "Check the status" };
  const choose = async (directory: string | null) => {
    const workspaceGrantId = directory ? (await createGrant({ path: directory })).id : null;
    if (workspaceGrantId) grants.push(workspaceGrantId);
    await db.chat.update({ where: { id: chatId }, data: { workspaceGrantId } });
    return workspaceGrantId;
  };
  const read = async (range: object = {}) =>
    externalReadInput.parse(await prepareExternalFileApproval(readTool, { ...request, ...range }, chatId));
  const readForEdit = async (range: object = {}) => {
    const output = await readApprovedExternalFileForChat(await read(range), owner);
    assert.ok("fileProof" in output);
    await db.agentStep.create({ data: { runId: run.id, position: 1, kind: "tool", toolName: readTool,
      state: "done", toolCallId: owner.toolCallId, output } });
    return { path: file, reason: "Mark done", readRunId: output.readRunId, readCallId: output.readCallId,
      expectedHash: output.hash, edits: [{ oldText: "待办", newText: "已完成" }] };
  };
  return { root, file, initial, chatId, owner, choose, read, readForEdit };
}

test("an external read binds after a same-step edit while an earlier proof remains stale", async t => {
  const { createChatToolSet } = await import("@/tools/catalog");
  const f = await fixture(t);
  await db.chat.update({ where: { id: f.chatId }, data: { approvalRule: "full" } });
  const tools = await createChatToolSet({ chatId: f.chatId, runId: f.owner.runId });
  const call = { messages: [], toolCallId: "publish" };
  const edit = await prepareExternalFileApproval(editTool, await f.readForEdit(), f.chatId);
  const old = await f.read();
  const gate = tools[editTool].needsApproval;
  assert.equal(typeof gate === "function" && await gate(edit, call), false);
  const write = tools[editTool].execute!(edit, call);
  const schema = asSchema(tools[readTool].inputSchema);
  const [result, fresh] = await Promise.all([write, schema.validate!({ path: f.file, reason: "Verify change" })]);
  assert.ok(result);
  assert.ok(fresh.success);
  const output = await tools[readTool].execute!(fresh.value, { ...call, toolCallId: "inspect" }) as { lines: { text: string }[] };
  assert.equal(output.lines[1].text, "状态：已完成");
  assert.equal((await schema.validate!(old)).success, false);
});

test("external formatting and contextual edits require their own approved read proof and reject substitutions", async t => {
  for (const format of [true, false]) {
    const f = await fixture(t, "const a=1;\nconst b=1;\n", "demo.ts");
    const { edits: _edits, ...proof } = await f.readForEdit();
    const action = format ? { format: "typescript" } : { edits: [{ contextBefore: "b=", oldText: "1", newText: "2" }] };
    const bound = externalEditInput.parse(await prepareExternalFileApproval(editTool, { ...proof, ...action }, f.chatId));
    await assert.rejects(verifyExternalFileApproval(editTool, { ...proof, content: "unrelated", binding: bound.binding }, f.chatId));
    const result = await editApprovedExternalFile(bound, f.owner);
    assert.equal(result.recovery, "tracked");
    assert.equal(await readFile(f.file, "utf8"), format ? "const a = 1;\nconst b = 1;\n" : "const a=1;\nconst b=2;\n");
  }
});

test("named text discovery without a workspace returns only bounded candidate metadata and rejects unrelated scopes", async t => {
  const f = await fixture(t);
  const nested = path.join(f.root, "备份");
  await mkdir(nested);
  const other = path.join(nested, path.basename(f.file));
  await writeFile(other, "private");
  const query = { name: "工作 纪要", directory: f.root };
  const words = `修改 ${f.root} 下的工作 纪要`;
  bindDiscovery(query, words);
  const result = await findExternalProjectFiles(query, f.chatId, words);
  assert.equal(result.status, "ambiguous");
  assert.deepEqual(result.candidates, [f.file, other].sort((a, b) => a.localeCompare(b)).map(file => ({ name: path.basename(file), path: file })));
  for (const suffix of ["资料", "é", "\u0301", "１"]) {
    await assert.rejects(findExternalProjectFiles(query, f.chatId, words.replace(f.root, f.root + suffix)), { code: "VALIDATION_ERROR" });
  }
  const deeper = path.join(nested, "a", "b", "c");
  await mkdir(deeper, { recursive: true });
  assert.equal((await findExternalProjectFiles(query, f.chatId, words)).status, "incomplete");
  await assert.rejects(findExternalProjectFiles({ ...query, directory: nested }, f.chatId, words), { code: "VALIDATION_ERROR" });
  await assert.rejects(findExternalProjectFiles({ ...query, name: "secret" }, f.chatId, words), { code: "VALIDATION_ERROR" });
  await assert.rejects(findExternalProjectFiles(query, "no-such-conversation", words), { code: "FORBIDDEN" });
  assert.equal(await conversationWorkspace(f.chatId), null);
});

test("external discovery keeps the whole quoted path and treats trailing separators consistently", async t => {
  const { createChatToolSet } = await import("@/tools/catalog");
  const name = "budget.csv";
  const f = await fixture(t, "private", name);
  const shorter = path.join(f.root, "Sales"), directory = shorter + " Q4";
  await mkdir(shorter);
  await mkdir(directory);
  await writeFile(path.join(shorter, name), "different file");
  const expected = path.join(directory, name);
  await writeFile(expected, "intended file");
  await writeFile(path.join(directory, "budget-csv.md"), "not a literal filename match");
  assert.throws(() => bindDiscovery({ name: "budget-csv", directory }, "Find budget.csv in " + directory), { code: "VALIDATION_ERROR" });
  for (const quoted of ['"' + directory + '"', "“" + directory + "”", "`" + directory + "`"]) {
    const request = `在${quoted}里找 ${name}`;
    assert.throws(() => bindDiscovery({ name, directory: shorter }, request), { code: "VALIDATION_ERROR" });
    bindDiscovery({ name, directory }, request);
  }
  assert.throws(() => bindDiscovery({ name, directory }, `在${directory}里找 ${name}`), { code: "VALIDATION_ERROR" });

  const input = { name, directory: directory + path.sep };
  const request = `Find ${name} in "${input.directory}"`;
  const tool = "findExternalProjectFiles";
  const options = { chatId: f.chatId, runId: f.owner.runId, reviewUserText: [request] };
  const call = { toolCallId: "find", messages: [] };
  const pending = (await createChatToolSet(options))[tool];
  assert.equal(typeof pending.needsApproval === "function" && await pending.needsApproval(input, call), true);
  await assert.rejects(pending.execute!(input, call), { code: "FORBIDDEN" });
  const resumed = (await createChatToolSet({ ...options, claimedCalls: new Map([[call.toolCallId, tool]]) }))[tool];
  assert.equal(typeof resumed.needsApproval === "function" && await resumed.needsApproval(input, call), true);
  const result = await resumed.execute!(input, call);
  assert.deepEqual(result, { status: "found", locations: [directory], candidates: [{ name, path: expected }] });
});

test("an omitted, ambiguous or refused directory never triggers a fallback search", async t => {
  const { default: fs } = await import("node:fs/promises");
  const { syncBuiltinESMExports } = await import("node:module");
  const { createChatToolSet } = await import("@/tools/catalog");
  const f = await fixture(t, "private", "budget.csv");
  for (const key of ["RIA_USER_DESKTOP", "RIA_USER_DOCUMENTS", "RIA_USER_DOWNLOADS"]) {
    const before = process.env[key];
    process.env[key] = f.root;
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
  }
  const walk = t.mock.method(fs, "opendir");
  syncBuiltinESMExports();
  t.after(() => { walk.mock.restore(); syncBuiltinESMExports(); });
  for (const request of ["Find budget.csv", "在下载的文件中找 budget.csv", "Find budget.csv on Desktop or in Documents", "No busques budget.csv en Descargas"]) {
    const search = (await createChatToolSet({ chatId: f.chatId, reviewUserText: [request] })).findExternalProjectFiles;
    const call = { toolCallId: "search", messages: [] };
    for (const input of [{ name: "budget.csv", directory: f.root }, { name: "budget.csv" }]) {
      assert.equal(typeof search.needsApproval === "function" && await search.needsApproval(input, call), false);
      await assert.rejects(search.execute!(input, call), { code: "VALIDATION_ERROR" });
    }
  }
  const name = "budget.csv", directory = f.root;
  await assert.rejects(findExternalProjectFiles({ name, directory, location: "downloads" }, f.chatId,
    `Search Downloads ${directory} for ${name}`), { code: "VALIDATION_ERROR" });
  for (const candidate of [`${directory}/../${path.basename(directory)}`, "//server/share", "relative"]) {
    await assert.rejects(findExternalProjectFiles({ name, directory: candidate }, f.chatId, `Search ${candidate} for ${name}`), { code: "VALIDATION_ERROR" });
  }
  const request = `Find ${name} only in Downloads, never search ${directory}`;
  const excluded = { name, directory };
  const search = (await createChatToolSet({ chatId: f.chatId, reviewUserText: [request] })).findExternalProjectFiles;
  const call = { toolCallId: "excluded", messages: [] };
  assert.equal(typeof search.needsApproval === "function" && await search.needsApproval(excluded, call), true);
  await assert.rejects(search.execute!(excluded, call), { code: "FORBIDDEN" });
  await f.choose(directory);
  const query = { name, directory }, words = `Search ${directory} for ${name}`;
  bindDiscovery(query, words);
  assert.equal((await findExternalProjectFiles(query, f.chatId, words)).status, "unavailable");
  assert.equal(walk.mock.callCount(), 0);
});

test("approved text ranges are bound to the conversation and resume long Unicode lines without splitting characters", async t => {
  const line = "a".repeat(1999) + "🌍末尾";
  const f = await fixture(t, `private\n${line}\nother`);
  const pending = await f.read({ startLine: 2, lineCount: 1 });
  assert.equal(pending.binding?.workspaceId, null);
  assert.equal(pending.binding?.scope, "single-file");
  assert.doesNotMatch(JSON.stringify(pending), /private|末尾/);
  await assert.rejects(readApprovedExternalFileForChat({ ...pending, binding: undefined }, f.owner), { code: "CONFLICT" });
  await assert.rejects(verifyExternalFileApproval(readTool, { ...pending, lineCount: 2 }, f.chatId), { code: "CONFLICT" });
  await assert.rejects(verifyExternalFileApproval(readTool, { ...pending, binding: { ...pending.binding, contentKind: "png" } }, f.chatId), { code: "CONFLICT" });
  const another = await db.chat.create({ data: { title: "Unrelated" } });
  await assert.rejects(verifyExternalFileApproval(readTool, pending, another.id), { code: "CONFLICT" });
  const first = await readApprovedExternalFileForChat(externalReadInput.parse(JSON.parse(JSON.stringify(pending))), f.owner);
  assert.ok("lines" in first);
  assert.equal(first.lines.length, 1);
  assert.equal(first.nextLine, 3);
  assert.equal(first.lines[0].nextColumn, 2000);
  const continuation = await f.read({ startLine: 2, startColumn: first.lines[0].nextColumn, expectedHash: first.hash });
  const next = await readApprovedExternalFileForChat(continuation, f.owner);
  assert.ok("lines" in next);
  assert.equal(next.lines.length, 1);
  assert.equal(first.lines[0].text + next.lines[0].text, line);
  await writeFile(f.file, "changed");
  await assert.rejects(readApprovedExternalFileForChat(await f.read({ expectedHash: first.hash }), f.owner), { code: "CONFLICT" });
});

test("a local text edit needs its own matching read, preserves UTF-8 BOM and CRLF, and only writes once", async t => {
  const f = await fixture(t);
  const edit = await f.readForEdit();
  const another = await db.chat.create({ data: { title: "Unrelated" } });
  await assert.rejects(prepareExternalFileApproval(editTool, edit, another.id), { code: "FORBIDDEN" });
  await assert.rejects(prepareExternalFileApproval(editTool, { ...edit, readCallId: "different" }, f.chatId), { code: "FORBIDDEN" });
  const second = path.join(f.root, "other.md");
  await writeFile(second, f.initial);
  await assert.rejects(prepareExternalFileApproval(editTool, { ...edit, path: second }, f.chatId), { code: "CONFLICT" });
  const pending = externalEditInput.parse(await prepareExternalFileApproval(editTool, edit, f.chatId));
  assert.equal(pending.binding?.workspaceId, null);
  assert.match(pending.binding!.diff, /-状态：待办\n\+状态：已完成/);
  await assert.rejects(verifyExternalFileApproval(editTool, { ...pending, binding: { ...pending.binding, diff: "forged" } }, f.chatId), { code: "CONFLICT" });
  await assert.rejects(verifyExternalFileApproval(editTool, { ...pending, edits: [{ oldText: "记录", newText: "other" }] }, f.chatId), { code: "CONFLICT" });
  assert.equal(await readFile(f.file, "utf8"), f.initial);
  const saved = externalEditInput.parse(JSON.parse(JSON.stringify(pending)));
  await verifyExternalFileApproval(editTool, saved, f.chatId);
  const attempts = await Promise.allSettled([editApprovedExternalFile(saved, f.owner), editApprovedExternalFile(saved, f.owner)]);
  const successful = attempts.filter(result => result.status === "fulfilled");
  assert.equal(successful.length, 1);
  assert.equal(successful[0].value.workspaceId, null);
  assert.equal(successful[0].value.recovery, "tracked");
  assert.equal(await readFile(f.file, "utf8"), f.initial.replace("待办", "已完成"));
  assert.equal(await db.fileCheckpoint.count({ where: { chatId: f.chatId, source: "external-edit" } }), 1);
  assert.equal(await conversationWorkspace(f.chatId), null);
});

test("a truncated single-file diff cannot be offered, resumed from an older approval or applied", async t => {
  const f = await fixture(t, "a".repeat(65_000) + "待办");
  const edit = await f.readForEdit();
  const tooLarge = { code: "PAYLOAD_TOO_LARGE" };
  await assert.rejects(prepareExternalFileApproval(editTool, edit, f.chatId), tooLarge);

  const unrelated = path.join(f.root, "other");
  await mkdir(unrelated);
  await f.choose(unrelated);
  const { absolutePath, identity, workspaceId, workspaceRevision } = (await f.read()).binding!;
  const name = path.basename(f.file);
  const legacy = externalEditInput.parse({ ...edit, binding: {
    absolutePath, identity, workspaceId, workspaceRevision, added: 1, removed: 1,
    afterHash: contentHash(Buffer.from(f.initial.replace("待办", "已完成"))),
    diff: `--- a/${name}\n+++ b/${name}\n@@ -1,1 +1,1 @@\n… [diff truncated: 2 more lines]`,
  } });
  await assert.rejects(verifyExternalFileApproval(editTool, legacy, f.chatId), tooLarge);
  await assert.rejects(editApprovedExternalFile(legacy, f.owner), tooLarge);
  assert.equal(await readFile(f.file, "utf8"), f.initial);
  assert.equal(await db.fileCheckpoint.count({ where: { chatId: f.chatId } }), 0);
});

test("single-file previews accept the exact diff limit and reject the first omitted character", async t => {
  const f = await fixture(t, "待办");
  const edit = await f.readForEdit();
  const preview = await prepareExternalFileApproval(editTool, edit, f.chatId);
  assert.ok("diff" in preview.binding);
  const padding = "x".repeat(PROJECT_FILE_LIMITS.diffCharacters - preview.binding.diff.length);
  const propose = (extra: string) => prepareExternalFileApproval(editTool, {
    ...edit, edits: undefined, content: "已完成" + padding + extra,
  }, f.chatId);
  const exact = await propose("");
  assert.ok("diff" in exact.binding);
  assert.equal(exact.binding.diff.length, PROJECT_FILE_LIMITS.diffCharacters);
  await assert.rejects(propose("x"), { code: "PAYLOAD_TOO_LARGE" });
  assert.equal(await readFile(f.file, "utf8"), f.initial);
});

test("single-file decisions survive unrelated workspace changes, but reject workspace targets and replacement files", async t => {
  const f = await fixture(t);
  const independent = await f.read();
  const unrelated = path.join(f.root, "other");
  await mkdir(unrelated);
  await f.choose(unrelated);
  await verifyExternalFileApproval(readTool, independent, f.chatId);
  const pending = externalEditInput.parse(await prepareExternalFileApproval(editTool, await f.readForEdit(), f.chatId));
  const legacy = { ...pending, binding: { ...pending.binding, scope: undefined, requestHash: undefined } };
  await verifyExternalFileApproval(editTool, legacy, f.chatId);
  await f.choose(null);
  await assert.rejects(verifyExternalFileApproval(editTool, legacy, f.chatId), { code: "CONFLICT" });
  assert.deepEqual(await prepareExternalFileApproval(editTool, pending, f.chatId), pending);
  await f.choose(f.root);
  await assert.rejects(verifyExternalFileApproval(readTool, independent, f.chatId), { code: "VALIDATION_ERROR" });
  await assert.rejects(editApprovedExternalFile(pending, f.owner), { code: "VALIDATION_ERROR" });
  await f.choose(null);
  await rename(f.file, path.join(f.root, "previous.md"));
  await writeFile(f.file, f.initial);
  await assert.rejects(editApprovedExternalFile(pending, f.owner), { code: "CONFLICT" });
  assert.equal(await readFile(f.file, "utf8"), f.initial);
});

test("local text requests reject missing files, sensitive paths, hard links and binary contents", async t => {
  const f = await fixture(t);
  await assert.rejects(f.read({ path: path.join(f.root, "absent.txt") }), { code: "NOT_FOUND" });
  await assert.rejects(f.read({ path: path.join(f.root, ".env") }), { code: "FORBIDDEN" });
  await writeFile(f.file, Buffer.from([0, 1, 2]));
  await assert.rejects(readApprovedExternalFileForChat(await f.read(), f.owner), { reason: "not-text" });
  await link(f.file, path.join(f.root, "alias.md"));
  await assert.rejects(f.read(), { code: "FORBIDDEN" });
});

test("a legacy-encoded external read cannot authorize an implicit UTF-8 rewrite", async t => {
  const f = await fixture(t, "abc");
  const proof = await f.readForEdit({encoding:"windows-1252"});
  const edit = { ...proof, edits:[{oldText:"abc",newText:"café"}] };
  await assert.rejects(prepareExternalFileApproval(editTool,edit,f.chatId),{code:"FORBIDDEN"});
  const bound = externalEditInput.parse(await prepareExternalFileApproval(editTool,{ ...edit,encoding:"windows-1252" },f.chatId));
  await editApprovedExternalFile(bound,f.owner);
  assert.deepEqual(await readFile(f.file),Buffer.from("636166e9","hex"));
});

test("the execution record retains an explicit read encoding beyond the generic summary limit", async t => {
  const f = await fixture(t,"abc");
  const { createChatToolSet } = await import("@/tools/execution");
  const tools = await createChatToolSet({chatId:f.chatId,runId:f.owner.runId,toolIds:[readTool,editTool]});
  const input = await f.read({encoding:"windows-1252"});
  await tools[readTool].execute!(input,{toolCallId:f.owner.toolCallId,messages:[]});
  const step = await db.agentStep.findFirstOrThrow({where:{runId:f.owner.runId,toolCallId:f.owner.toolCallId}});
  assert.equal((step.output as {encoding?:string}).encoding,"windows-1252");
});
