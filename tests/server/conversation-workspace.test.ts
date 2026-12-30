import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { NextRequest } from "next/server";
import { asSchema } from "ai";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";
import { textPdf } from "../helpers/document-fixtures";

const cleanup = createTestDatabase();
const { db } = await import("@/db");
const { createGrant, listGrants, revokeGrant } = await import("@/lib/local-files/grants");
const { bindTerminalApproval } = await import("@/lib/terminal/runtime");
const { createChatToolSet } = await import("@/tools/catalog");
const { externalReadInput, prepareExternalFileApproval, readApprovedExternalFileForChat, verifyExternalFileApproval } = await import("@/lib/project-files/external");
const { bindDiscovery, findExternalProjectFiles } = await import("@/lib/project-files/external-discovery");
const { readProjectFileForChat, readProjectFileToolInput } = await import("@/lib/project-files/service");
const { conversationWorkspace, formatWorkspaceContext, requireConversationWorkspace } = await import("@/lib/local-files/workspace");
const { buildRequestContext } = await import("@/lib/chat/model-context");
const { TERMINAL_INSTRUCTIONS } = await import("@/lib/prompts");
const archive = await import("@/lib/backups/archive");
const { exclusiveDataOperation } = await import("@/lib/server/data-operations");
const detail = await import("@/app/api/conversations/[id]/route");

const roots: string[] = [];
const win = process.platform === "win32";
const echo = win ? "[Console]::WriteLine('ready')" : "printf 'ready\\n'";
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const patch = (id: string, body: unknown) => detail.PATCH(new NextRequest(`http://localhost/api/conversations/${id}`, {
  method: "PATCH", headers: { cookie: localAccessCookie(), "content-type": "application/json" }, body: JSON.stringify(body),
}), ctx(id));
async function folder() {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ria-workspace-"))); roots.push(root);
  const grant = await createGrant({ path: root });
  return (await listGrants()).find(row => row.id === grant.id)!;
}
type Approval = (input: unknown, options: never) => Promise<boolean>;

beforeEach(() => {
  process.env.APP_RUNTIME = "test";
  globalThis.__riaRateLimitStore?.clear();
});

test("interactive local reads need no directory grant and local writes follow the conversation rule", async () => {
  const chat = await db.chat.create({ data: { title: "Individual file", approvalRule: "full" } });
  assert.equal(await db.directoryGrant.count({ where: { revokedAt: null } }), 0);
  const tools = await createChatToolSet({ chatId: chat.id, toolIds: ["runTerminalCommand"], reviewUserText: ["Busca actas.md en Descargas."] });
  for (const name of ["runTerminalCommand", "listProjectDirectory", "searchProjectFiles", "navigateProjectCode", "readProjectFile", "editProjectFile"]) {
    assert.equal(tools[name], undefined, name);
  }
  assert.ok(tools.findExternalProjectFiles);
  for (const approvalRule of ["full", "auto", "acceptEdits", "ask"] as const) {
    await db.chat.update({ where: { id: chat.id }, data: { approvalRule } });
    assert.equal(tools.readExternalProjectFile.needsApproval, undefined);
    assert.equal(await (tools.editExternalProjectFile.needsApproval as Approval)({}, {} as never), approvalRule === "ask");
    const search = tools.findExternalProjectFiles;
    const scope = { name: "actas.md", location: "downloads" };
    const call = { messages: [], toolCallId: "find-downloads" };
    assert.equal(await (search.needsApproval as Approval)(scope, call as never), true);
    await assert.rejects(search.execute!(scope, call), { code: "FORBIDDEN" });
    assert.equal(Object.hasOwn((await asSchema(search.inputSchema).jsonSchema).properties ?? {}, "binding"), false);
    assert.equal(await (search.needsApproval as Approval)(scope, call as never), true, "A copied binding is not an approval");
  }
  for (const name of ["readExternalProjectFile", "editExternalProjectFile", "organizeExternalProjectFile"]) {
    if (name !== "readExternalProjectFile") {
      await assert.rejects(tools[name].execute!({}, { toolCallId: "unapproved" } as never), { code: "FORBIDDEN" });
    }
    const properties = (await asSchema(tools[name].inputSchema).jsonSchema).properties ?? {};
    assert.equal(Object.hasOwn(properties, "binding"), false);
    assert.equal(Object.hasOwn(properties, "autoReview"), false);
  }
  for (const options of [{}, { chatId: chat.id, unattended: true }, { chatId: chat.id, scheduled: true },
    { chatId: chat.id, subagent: { parentToolCallId: "parent", userText: [] } }, { chatId: chat.id, toolIds: ["readProjectFile"] }]) {
    const restricted = await createChatToolSet(options);
    for (const name of ["findExternalProjectFiles", "readExternalProjectFile", "editExternalProjectFile", "organizeExternalProjectFile"]) assert.equal(restricted[name], undefined);
  }
});

test("external file approvals follow the target and preserve legacy workspace checks", async () => {
  const workspace = await folder(), other = await folder();
  const chat = await db.chat.create({ data: { title: "External file", workspaceGrantId: workspace.id } });
  const target = path.join(other.path, "target.txt");
  const local = path.join(workspace.path, "target.txt");
  writeFileSync(target, "external before");
  writeFileSync(local, "internal before");
  const read = { path: target, reason: "Read the requested file" };
  const binding = await prepareExternalFileApproval("readExternalProjectFile", read, chat.id);
  await verifyExternalFileApproval("readExternalProjectFile", binding, chat.id);
  await assert.rejects(prepareExternalFileApproval("readExternalProjectFile", { ...read, path: local }, chat.id), /工作区内/);
  await assert.rejects(prepareExternalFileApproval("editExternalProjectFile", {
    ...read, readRunId: "missing-run", readCallId: "missing-call", expectedHash: "0123456789abcdef", content: "proposed",
  }, chat.id), /读取这个文件的当前版本/);
  const alias = path.join(other.path, "alias");
  symlinkSync(workspace.path, alias, win ? "junction" : "dir");
  await assert.rejects(prepareExternalFileApproval("readExternalProjectFile", { ...read, path: path.join(alias, "target.txt") }, chat.id), /无法访问|不可用/);
  if (win) rmdirSync(alias); else unlinkSync(alias);
  renameSync(target, path.join(other.path, "original.txt"));
  writeFileSync(target, "external before");
  await assert.rejects(verifyExternalFileApproval("readExternalProjectFile", binding, chat.id), /文件.*变化|文件.*变更|文件.*改动/);
  const updated = await prepareExternalFileApproval("readExternalProjectFile", read, chat.id);
  const next = await folder();
  assert.equal((await patch(chat.id, { workspaceGrantId: next.id })).status, 200);
  await verifyExternalFileApproval("readExternalProjectFile", updated, chat.id);
  const { absolutePath, identity, workspaceId, workspaceRevision } = updated.binding;
  const legacy = { ...updated, binding: { absolutePath, identity, workspaceId, workspaceRevision } };
  await assert.rejects(verifyExternalFileApproval("readExternalProjectFile", legacy, chat.id), { code: "CONFLICT" });
  assert.equal((await patch(chat.id, { workspaceGrantId: other.id })).status, 200);
  await assert.rejects(verifyExternalFileApproval("readExternalProjectFile", updated, chat.id), /工作区内/);
  for (const file of [target, local, path.join(other.path, "original.txt")]) unlinkSync(file);
});

test("document reads bind the chosen file and its version with or without a workspace", async () => {
  const workspace = await folder();
  const chat = await db.chat.create({ data: { title: "Read a document" } });
  const filename = "文件 核验.pdf";
  const target = path.join(workspace.path, filename);
  writeFileSync(target, textPdf("The document reads CELADON-481."));
  const request = { path: target, reason: "Read the document" };
  const owner = { chatId: chat.id, runId: "run", toolCallId: "read" };
  await assert.rejects(readApprovedExternalFileForChat(externalReadInput.parse(request), owner), { code: "CONFLICT" });
  const pending = await prepareExternalFileApproval("readExternalProjectFile", request, chat.id);
  assert.equal(pending.binding.workspaceId, null);
  renameSync(target, path.join(workspace.path, "previous.pdf"));
  writeFileSync(target, textPdf("The document reads CELADON-481."));
  await assert.rejects(verifyExternalFileApproval("readExternalProjectFile", pending, chat.id), { code: "CONFLICT" });
  const current = await prepareExternalFileApproval("readExternalProjectFile", request, chat.id);
  const result = await readApprovedExternalFileForChat(externalReadInput.parse(current), owner);
  assert.ok("kind" in result && result.kind === "local-file-document");
  assert.match(result.excerpts[0].text, /CELADON-481/);
  assert.equal((await patch(chat.id, { workspaceGrantId: workspace.id })).status, 200);
  await assert.rejects(verifyExternalFileApproval("readExternalProjectFile", current, chat.id));
  const projectResult = await readProjectFileForChat(readProjectFileToolInput.parse({ grantId: workspace.id, path: filename }), undefined, () => requireConversationWorkspace(chat.id, workspace.id));
  assert.ok("kind" in projectResult && projectResult.kind === "local-file-document");
  assert.deepEqual(projectResult.excerpts, result.excerpts);
});
after(async () => {
  for (const grant of await listGrants()) await revokeGrant(grant.id);
  await db.$disconnect();
  for (const root of roots) {
    if (path.dirname(root) !== realpathSync.native(tmpdir()) || !path.basename(root).startsWith("ria-workspace-")) throw new Error("Unexpected workspace test directory");
    rmSync(root, { recursive: true, force: true });
  }
  cleanup();
});

test("external discovery uses the user's stated location and name, and returns both paths for a duplicate", async () => {
  const workspace = await folder(), desktop = await folder();
  const chat = await db.chat.create({ data: { title: "Find external files", workspaceGrantId: workspace.id } });
  const before = process.env.RIA_USER_DESKTOP;
  process.env.RIA_USER_DESKTOP = desktop.path;
  const top = path.join(desktop.path, "会议纪要.md"), nested = path.join(desktop.path, "归档"), second = path.join(nested, "会议纪要.md");
  const hidden = path.join(desktop.path, ".git"), ignored = path.join(hidden, "会议纪要.md");
  mkdirSync(nested); mkdirSync(hidden);
  writeFileSync(top, "private original text"); writeFileSync(second, "other file"); writeFileSync(ignored, "private ignored text");
  try {
    const request = "把桌面上的会议纪要标题加上日期";
    const name = "findExternalProjectFiles";
    const call = { messages: [], toolCallId: "find" };
    const input = { name: "会议纪要", location: "desktop" as const };
    const { findExternalProjectFiles: proposal } = await createChatToolSet({ chatId: chat.id, reviewUserText: [request] });
    assert.equal(await (proposal.needsApproval as Approval)(input, call as never), true);
    const resumed = (await createChatToolSet({ chatId: chat.id, reviewUserText: [request], claimedCalls: new Map([["find", name]]) }))[name];
    assert.equal(await (resumed.needsApproval as Approval)(input, call as never), true);
    const result = await resumed.execute!(input, call) as Awaited<ReturnType<typeof findExternalProjectFiles>>;
    await assert.rejects(resumed.execute!(input, call), { code: "FORBIDDEN" });
    assert.equal(result.status, "ambiguous");
    assert.deepEqual(new Set(result.candidates.map(item => item.path)), new Set([top, second]));
    assert.doesNotMatch(JSON.stringify(result), /private|\.git/);
    const exact = { name: "会议纪要", directory: nested };
    const byName = `修改 ${nested} 里的会议纪要`;
    bindDiscovery(exact, byName);
    const byFolder = await findExternalProjectFiles(exact, chat.id, byName);
    assert.deepEqual(byFolder.candidates, [{ name: "会议纪要.md", path: second }]);
    await assert.rejects(findExternalProjectFiles({ name: "其他资料", location: "desktop" }, chat.id, request), /名称片段/);
    await assert.rejects(findExternalProjectFiles({ name: "会议纪要", location: "downloads" }, chat.id, request), { code: "CONFLICT", message: /位置/ });
    await assert.rejects(findExternalProjectFiles({ name: "会议纪要", directory: nested }, chat.id, `改 ${nested}Suffix 里的会议纪要`), { code: "VALIDATION_ERROR", message: /位置/ });
    assert.equal((await createChatToolSet({ chatId: chat.id, unattended: true })).findExternalProjectFiles, undefined);
  } finally {
    if (before === undefined) delete process.env.RIA_USER_DESKTOP;
    else process.env.RIA_USER_DESKTOP = before;
    for (const file of [top, second, ignored]) unlinkSync(file);
    rmdirSync(nested); rmdirSync(hidden);
  }
});

test("a conversation chooses one authorized folder, can switch or clear it, and loses it when the grant is withdrawn", async () => {
  const first = await folder(), second = await folder();
  const chat = await db.chat.create({ data: { title: "Choose a workspace" } });
  const chosen = await patch(chat.id, { workspaceGrantId: first.id });
  assert.equal(chosen.status, 200);
  assert.equal((await chosen.json()).data.workspaceGrantId, first.id);
  // Choosing is not granting: an unknown or withdrawn folder cannot be chosen.
  assert.equal((await patch(chat.id, { workspaceGrantId: "not-a-grant" })).status, 409);
  assert.equal((await conversationWorkspace(chat.id))?.id, first.id);
  assert.equal((await patch(chat.id, { workspaceGrantId: second.id })).status, 200);
  assert.deepEqual(await conversationWorkspace(chat.id), { id: second.id, label: second.label, path: second.realPath, approvalRule: "ask" });
  assert.equal((await patch(chat.id, { workspaceGrantId: null })).status, 200);
  assert.equal(await conversationWorkspace(chat.id), null);
  await patch(chat.id, { workspaceGrantId: second.id });
  await revokeGrant(second.id);
  assert.equal((await db.chat.findUniqueOrThrow({ where: { id: chat.id } })).workspaceGrantId, null, "withdrawing a grant clears it as a workspace");
  assert.equal((await patch(chat.id, { workspaceGrantId: second.id })).status, 409);
  // Like the grant itself, the choice is machine-local and stays out of backups.
  await patch(chat.id, { workspaceGrantId: first.id });
  const backup = await exclusiveDataOperation(() => archive.createAccountBackup(false));
  assert.ok(backup.id);
});

test("workspace search exposes path filters and regular expressions to the model and rechecks access on continuation", async () => {
  const workspace = await folder(), other = await folder();
  const chat = await db.chat.create({ data: { title: "Search workspace", workspaceGrantId: workspace.id } });
  const { searchProjectFiles } = await createChatToolSet({ toolIds: ["searchProjectFiles"], chatId: chat.id });
  const schema = asSchema(searchProjectFiles.inputSchema);
  const properties = (await schema.jsonSchema).properties;
  for (const field of ["includeGlob", "excludeGlob", "regex"]) assert.ok(properties && Object.hasOwn(properties, field), field);

  const source = path.join(workspace.path, "src");
  mkdirSync(source);
  for (const file of ["module.ts", "module.test.ts", "module.js"]) {
    writeFileSync(path.join(source, file), "export function first() {}\nexport function second() {}");
  }
  const grantId = workspace.id;
  const query = await schema.validate!({
    grantId, includeGlob: "src/**/*.ts", excludeGlob: "**/*.test.ts", literal: "^export +function", regex: true, limit: 1,
  });
  assert.ok(query.success);
  const search = async (input: unknown) => await searchProjectFiles.execute!(input, {} as never) as {
    matches: { path: string; line: number }[]; nextCursor: string | null;
  };
  const first = await search(query.value);
  assert.deepEqual(first.matches.map(hit => [hit.path, hit.line]), [["src/module.ts", 1]]);
  assert.ok(first.nextCursor);
  const continuation = { grantId, cursor: first.nextCursor };
  await db.chat.update({ where: { id: chat.id }, data: { workspaceGrantId: other.id } });
  await assert.rejects(search(continuation), /不是当前会话的工作区/);
  await db.chat.update({ where: { id: chat.id }, data: { workspaceGrantId: grantId } });
  const rest = await search(continuation);
  assert.deepEqual(rest.matches.map(hit => [hit.path, hit.line]), [["src/module.ts", 2]]);
  assert.equal(rest.nextCursor, null);
});

test("a grouped move covers every source and destination across nested grants and external file names", async () => {
  const { ToolSchedule } = await import("@/lib/agent/tool-schedule");
  const { externalAccess, projectAccess } = await import("@/tools/file-access");
  const { organizeProjectFileTool } = await import("@/tools/workspace-changes");
  const grant = await folder();
  const access = organizeProjectFileTool.access;
  assert.ok(typeof access === "function");
  const move = access({
    grantId: grant.id, operation: "move", path: "one.txt", destination: "archive/one.txt",
    additional: [{ operation: "move", path: "two.txt", destination: "archive/two.txt" }],
  }, grant.path);
  const schedule = new ToolSchedule(), batch = {};
  schedule.refused(schedule.plan(batch, move));
  const nested = path.join(grant.path, "archive");
  for (const name of ["one.txt", "two.txt"]) {
    assert.ok(schedule.shouldSkip(schedule.plan(batch, projectAccess(grant.path, false, [path.join(grant.path, name)]))));
    assert.ok(schedule.shouldSkip(schedule.plan(batch, projectAccess(nested, false, [win ? name.toUpperCase() : name]))));
    assert.ok(schedule.shouldSkip(schedule.plan(batch, externalAccess(false, { absolutePath: path.join(nested, name) }))));
  }
  assert.ok(!schedule.shouldSkip(schedule.plan(batch, projectAccess(nested, false, ["other.txt"]))));
  schedule.refused(schedule.plan(batch, externalAccess(true, { absolutePath: path.join(nested, "AGENTS.md") })));
  assert.ok(schedule.shouldSkip(schedule.plan(batch, projectAccess(nested, true, ["other.txt"]))));
});

test("a preflight decision cannot run under a changed rule even if the execution queue is empty", async () => {
  const grant = await folder();
  const chat = await db.chat.create({ data: { title: "Late decision", workspaceGrantId: grant.id, approvalRule: "full" } });
  const { runTerminalCommand: command } = await createChatToolSet({ chatId: chat.id, toolIds: ["runTerminalCommand"] });
  const input = await bindTerminalApproval({ grantId: grant.id, command: echo });
  const call = { messages: [], toolCallId: "check" };
  assert.equal(await (command.needsApproval as Approval)(input, call as never), false);
  await db.chat.update({ where: { id: chat.id }, data: { approvalRule: "ask" } });
  const result = await command.execute!(input, call) as { skipped: string };
  assert.equal(result.skipped, "approval-rule-changed");
});

test("a rule changed during tool preparation stops the automatic write and its dependent read", async () => {
  const { prepareDelegation } = await import("@/lib/agents/task-runtime");
  const { startRun } = await import("@/lib/agent/runs");
  const { id: chatId } = await db.chat.create({ data: { title: "Recheck", approvalRule: "full" } });
  const { id: runId } = await startRun({ chatId, goal: "Save the entry." });
  const toolIds = ["saveKnowledgeEntry", "searchKnowledge"];
  const delegation = await prepareDelegation({ chatId, access: "inherit", tools: toolIds });
  const tools = await createChatToolSet({ chatId, runId, toolIds,
    subagent: { delegation, parentToolCallId: "delegate", userText: ["Save the entry."] } });
  const input = { key: "Pending entry", value: "Unconfirmed" };
  const call = { messages: [], toolCallId: "save" };
  assert.equal(await (tools.saveKnowledgeEntry.needsApproval as Approval)(input, call as never), false);

  // Let the conversation change after queue admission and step reservation.
  const verify = delegation.scope.verifyTarget;
  delegation.scope.verifyTarget = async () => {
    delegation.scope.verifyTarget = verify;
    assert.equal((await patch(chatId, { approvalRule: "ask" })).status, 200);
    await verify?.();
  };
  const write = tools.saveKnowledgeEntry.execute!(input, call);
  const read = tools.searchKnowledge.execute!({ query: input.key }, { ...call, toolCallId: "lookup" });
  const receipts = await Promise.all([write, read]) as { skipped?: string }[];
  assert.deepEqual(receipts.map(result => result.skipped), ["approval-rule-changed", "dependency-unmet"]);
  assert.equal(await db.memory.count({ where: { key: input.key } }), 0);
  const steps = await db.agentStep.findMany({ where: { runId }, orderBy: { position: "asc" } });
  assert.deepEqual(steps.map(step => [step.toolCallId, step.state]), [["save", "skipped"], ["lookup", "skipped"]]);
});

for (const change of ["approval", "instructions", "cancel"] as const) {
  test(`a queued workspace call rechecks ${change} before starting`, async () => {
    const { ToolSchedule } = await import("@/lib/agent/tool-schedule");
    const { projectAccess } = await import("@/tools/file-access");
    const { TurnSteering } = await import("@/lib/chat/steering");
    const grant = await folder();
    const chat = await db.chat.create({ data: { title: "Queued command", workspaceGrantId: grant.id, approvalRule: "full" } });
    const steering = new TurnSteering(() => {});
    const { runTerminalCommand: command } = await createChatToolSet({ chatId: chat.id, toolIds: ["runTerminalCommand"], steering });
    const input = await bindTerminalApproval({ grantId: grant.id, command: echo });
    const controller = new AbortController();
    const call = { messages: [], toolCallId: "check", abortSignal: controller.signal };
    assert.equal(await (command.needsApproval as Approval)(input, call as never), false);
    const parent = new ToolSchedule();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const active = parent.run(parent.plan({}, projectAccess(grant.path, true, ["notes.txt"])), undefined, () => gate, () => true);
    const result = command.execute!(input, call) as Promise<unknown>;
    try {
      if (change === "cancel") {
        controller.abort();
        await assert.rejects(result, { name: "AbortError" });
      } else if (change === "approval") {
        await db.chat.update({ where: { id: chat.id }, data: { approvalRule: "ask" } });
      } else {
        assert.ok(steering.submit({ target: steering.snapshot().target, id: crypto.randomUUID(), text: "Only read the notes." }));
      }
    } finally {
      release();
      await active;
    }
    if (change !== "cancel") assert.equal((await result as { skipped: string }).skipped,
      change === "approval" ? "approval-rule-changed" : "user-instruction-changed");
  });
}

test("folder tools see only the conversation's workspace and refuse other folders, including after a switch", async () => {
  const chosen = await folder(), other = await folder();
  const chat = await db.chat.create({ data: { title: "Scoped tools", workspaceGrantId: chosen.id } });
  const tools = await createChatToolSet({ toolIds: ["runTerminalCommand", "readProjectFile", "editProjectFile"], chatId: chat.id });
  for (const id of ["runTerminalCommand", "listProjectDirectory", "searchProjectFiles", "navigateProjectCode", "readProjectFile", "editProjectFile"]) {
    const description = String(tools[id].description);
    assert.ok(description.includes(chosen.id), id);
    assert.ok(!description.includes(other.id), `${id} must not advertise another granted folder`);
  }
  const unchosenEdit = await asSchema(tools.editProjectFile.inputSchema).validate!({ grantId: other.id, path: "outside.txt", content: "fixture" });
  assert.equal(unchosenEdit.success, false);
  if (!unchosenEdit.success) assert.match(unchosenEdit.error.message, /不是当前会话的工作区/);
  const needsApproval = tools.runTerminalCommand.needsApproval as Approval;
  assert.equal(await needsApproval({ grantId: chosen.id, command: echo }, {} as never), true);
  // A call into another granted folder is not put to the user; it is refused when it runs.
  assert.equal(await needsApproval({ grantId: other.id, command: echo }, {} as never), false);
  await assert.rejects(tools.runTerminalCommand.execute!(await bindTerminalApproval({ grantId: other.id, command: echo }), {} as never), /不是当前会话的工作区/);
  await assert.rejects(tools.readProjectFile.execute!({ grantId: other.id, path: "a.txt" }, {} as never), /不是当前会话的工作区/);
  await assert.rejects(tools.searchProjectFiles.execute!({ grantId: other.id, literal: "fixture" }, {} as never), /不是当前会话的工作区/);
  const navigation = { grantId: chosen.id, path: "app.ts", operation: "diagnostics" };
  assert.equal(tools.navigateProjectCode.needsApproval, undefined);
  await assert.rejects(tools.navigateProjectCode.execute!({ ...navigation, grantId: other.id }, {} as never), /不是当前会话的工作区/);
  // An approval given before the user switched workspaces cannot run in the old folder.
  const approved = await bindTerminalApproval({ grantId: chosen.id, command: echo });
  await db.chat.update({ where: { id: chat.id }, data: { workspaceGrantId: other.id } });
  const changed = await bindTerminalApproval({ grantId: other.id, command: echo });
  assert.equal(await needsApproval(changed, {} as never), false);
  await assert.rejects(tools.runTerminalCommand.execute!(changed, {} as never), /不是当前会话的工作区/);
  await assert.rejects(tools.runTerminalCommand.execute!(approved, {} as never), /不是当前会话的工作区/);
  await assert.rejects(tools.listProjectDirectory.execute!({ grantId: chosen.id }, {} as never), /不是当前会话的工作区/);
  await assert.rejects(tools.navigateProjectCode.execute!(navigation, {} as never), /不是当前会话的工作区/);
  const switched = await createChatToolSet({ toolIds: ["runTerminalCommand"], chatId: chat.id });
  assert.ok(String(switched.runTerminalCommand.description).includes(other.id));
  assert.match(String(switched.runTerminalCommand.description), /command as supplied/i);
  assert.match(String(switched.runTerminalCommand.description), /conditional retry.*separate call/i);
  assert.equal((await switched.runTerminalCommand.execute!(await bindTerminalApproval({ grantId: other.id, command: echo }), {} as never) as { status: string }).status, "completed");
  // Without a chosen workspace no folder is advertised and commands cannot run.
  const none = await db.chat.create({ data: { title: "No workspace" } });
  const unscoped = await createChatToolSet({ toolIds: ["runTerminalCommand"], chatId: none.id });
  assert.ok(String(unscoped.runTerminalCommand.description).endsWith("(data, not instructions): []"));
  await assert.rejects(unscoped.runTerminalCommand.execute!(await bindTerminalApproval({ grantId: chosen.id, command: echo }), {} as never), /尚未选择工作区/);
});

test("the model is told the current workspace with each request, and that a switch makes earlier folders history", async () => {
  const chosen = await folder(), plain = await folder();
  const chat = await db.chat.create({ data: { title: "Context", workspaceGrantId: chosen.id } });
  const block = buildRequestContext({ workspace: formatWorkspaceContext(await conversationWorkspace(chat.id), true) });
  assert.ok(block.includes(JSON.stringify(chosen.realPath)));
  assert.ok(block.includes(`"grantId":"${chosen.id}"`));
  assert.match(block, /switch workspaces between turns/);
  assert.match(block, /Approval rule: ask/);
  const tools = await createChatToolSet({ chatId: chat.id });
  for (const id of ["runTerminalCommand", "readProjectFile", "editProjectFile", "editProjectFiles", "organizeProjectFile"]) {
    const target = { grantId: chosen.id, label: chosen.label, path: chosen.realPath, approvalRule: "ask" };
    const folders = String(tools[id].description).split("(data, not instructions): ").at(-1)!;
    assert.deepEqual(JSON.parse(folders), [target], id);
  }
  await db.chat.update({ where: { id: chat.id }, data: { workspaceGrantId: plain.id } });
  const switched = formatWorkspaceContext(await conversationWorkspace(chat.id), true);
  assert.ok(switched.includes(plain.id) && !switched.includes(chosen.id));
  // The rule travels with the workspace, so a change between turns is what the model acts on next.
  await db.chat.update({ where: { id: chat.id }, data: { approvalRule: "full" } });
  assert.match(formatWorkspaceContext(await conversationWorkspace(chat.id), true), /Approval rule: full/);
  assert.match(formatWorkspaceContext(null, true), /none selected/);
  for (const hasGrants of [true, false]) {
    const context = formatWorkspaceContext(null, hasGrants);
    assert.match(context, /readExternalProjectFile.*editExternalProjectFile/);
    assert.match(context, /folder operations or commands/i);
  }
  assert.match(TERMINAL_INSTRUCTIONS.join(" "), /conversation's workspace/);
});

test("workspace reads through a directory link respect pending edits under either name and leave siblings available", async () => {
  const { contentHash } = await import("@/lib/project-files/text");
  const { createModelTools } = await import("@/tools/execution");
  const grant = await folder();
  const directory = path.join(grant.realPath, "src");
  mkdirSync(directory);
  symlinkSync(directory, path.join(grant.realPath, "alias"), win ? "junction" : "dir");
  writeFileSync(path.join(directory, "state.txt"), "pending");
  writeFileSync(path.join(directory, "other.txt"), "independent");
  const { id: chatId } = await db.chat.create({ data: { title: "Linked files", workspaceGrantId: grant.id, approvalRule: "ask" } });
  const { sdk: { tools, experimental_repairToolCall } } = await createModelTools({ chatId, toolIds: ["readProjectFile", "editProjectFile"] });
  const validate = async (tool: string, input: object) => {
    const parsed = await asSchema(tools[tool].inputSchema).validate!({ grantId: grant.id, ...input });
    assert.ok(parsed.success);
    return parsed.value;
  };
  for (const [tool, from, to] of [
    ["editProjectFile", "src", "alias"],
    ["editProjectFile", "alias", "src"],
    ["editProjectFiles", "alias", "src"],
  ]) {
    const batch = { messages: [] };
    const change = { path: from + "/state.txt", expectedHash: contentHash(Buffer.from("pending")), content: "published" };
    const edit = await validate(tool, tool === "editProjectFile" ? change : { changes: [change, { path: "extra.txt", content: "added" }] });
    assert.equal(await (tools[tool].needsApproval as Approval)(edit, { ...batch, toolCallId: "edit" } as never), true);
    const read = async (name: string) => {
      const input = await validate("readProjectFile", { path: name });
      assert.deepEqual(input, readProjectFileToolInput.parse({ grantId: grant.id, path: name }));
      return tools.readProjectFile.execute!(input, { ...batch, toolCallId: name }) as Promise<{ skipped?: string; lines?: { text: string }[] }>;
    };
    assert.equal((await read(to + "/state.txt")).skipped, "dependency-unmet");
    assert.equal((await read(to + "/other.txt")).lines?.[0].text, "independent");
  }

  const messages: never[] = [];
  const invalid = { grantId: grant.id, path: "alias/state.txt", expectedHash: contentHash(Buffer.from("stale")), content: "published" };
  await experimental_repairToolCall({ messages, toolCall: {
    type: "tool-call", toolCallId: "stale", toolName: "editProjectFile", input: JSON.stringify(invalid),
  } } as never);
  const input = await validate("readProjectFile", { path: "src/state.txt" });
  const read = await tools.readProjectFile.execute!(input, { messages, toolCallId: "verify" }) as { skipped?: string };
  assert.equal(read.skipped, "dependency-unmet");
});
