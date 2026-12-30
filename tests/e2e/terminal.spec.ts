import { openExecutionDetails } from "../helpers/execution-records";
import { priorNodeInspection } from "../fixtures/terminal-inspection";
import { trackChatStreams, waitForChatStream, isContinuationHeld, releaseContinuation } from "../helpers/chat-stream";
import { expect, test as base, type Page } from "@playwright/test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, mkdirSync, writeFileSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { startStandaloneServer } from "../helpers/standalone-server";
import { openWorkspace } from "../helpers/workspace-entry";
import { configureOfflineModels } from "../helpers/model-fixture";
import { browserApi, browserData } from "../helpers/browser-api";
import { decodePersistedAssistantToolMessage, encodePersistedAssistantToolMessage } from "../../src/lib/ai/ui-message";
import { resolveTerminalShell } from "../../src/lib/terminal/shell";

async function storedTerminalTools(page: Page, chatId: string) {
  const rows = await browserData(page, `/api/conversations/${chatId}/messages`);
  return rows.filter(row => row.role === "assistant")
    .flatMap(row => decodePersistedAssistantToolMessage(row.content)?.tools ?? [])
    .filter(tool => tool.toolName === "runTerminalCommand");
}
async function storedTerminalStates(page: Page, chatId: string) {
  return (await storedTerminalTools(page, chatId)).map(tool => tool.state);
}

async function expectTerminalApproval(page: Page, chatId: string, directory: string, background = false) {
  const shell = process.platform === "win32" ? await resolveTerminalShell() : undefined;
  const binding = { cwd: directory, ...(shell && { shell: { id: shell.id, label: shell.label } }) };
  expect((await storedTerminalTools(page, chatId)).at(-1)).toMatchObject({
    state: "approval-requested", input: { binding, ...(background && { runInBackground: true }) },
  });
  const approval = page.getByRole("region", { name: "操作审批", exact: true });
  const location = approval.getByTitle(directory, { exact: true });
  await expect(location).toBeVisible();
  await expect(location).toHaveText([shell?.label, `工作目录：${directory}`, background && "后台运行"].filter(Boolean).join(" · "));
  return location;
}

type App = Awaited<ReturnType<typeof startStandaloneServer>> & { folder: string; desktop: string };
const test = base.extend<{ app: App }>({ app: async ({}, provide, testInfo) => {
  // Multi-megabyte approval transport is exercised with a synthetic model large enough to accept it.
  const desktop = testInfo.outputPath("desktop");
  mkdirSync(desktop, { recursive: true });
  const runtime = await startStandaloneServer({ modelFixture: true, modelContextLength: 16_000_000, externalDesktop: desktop });
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-terminal-browser-")));
  try { await provide({ ...runtime, folder, desktop: realpathSync.native(desktop) }); } finally {
    await runtime.close();
    if (dirname(folder) !== realpathSync.native(tmpdir()) || !basename(folder).startsWith("ria-terminal-browser-")) throw new Error("Unexpected terminal test directory");
    rmSync(folder, { recursive: true, force: true });
  }
} });
/**
 * Grants the test folder, which is all a folder needs for commands. `mode`
 * is the approval rule conversations started afterwards begin with: "full"
 * runs commands without asking, "ask" waits for each one.
 */
async function setup(page: Page, app: App, ui = false, mode: "ask" | "full" = "ask") {
  if (ui) await page.addInitScript(() => {
    Object.defineProperty(window, "riaDesktop", { value: {
      getSettings: async () => ({ hasOpenrouterApiKey: true, hasDeepseekApiKey: false, encryptionAvailable: true, outboundProxyUrl: "", openrouterSiteName: "RiA", openrouterHttpReferer: "", closeBehaviour: "quit", globalHotkey: "Control+Shift+Space", windowBounds: null }),
      getRuntimeInfo: async () => ({ appVersion: "0.1.3", packaged: false, dataDirectory: "fixture/data", mediaDirectory: "fixture/media", logFile: "fixture/log" }),
      openFile: async (target: string) => {
        const state = window as Window & { openedFiles?: string[]; failFileOpen?: boolean };
        (state.openedFiles ??= []).push(target);
        return { opened: !state.failFileOpen };
      },
    } });
  });
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" }, ["chat"]);
  const response = await browserApi(page, "/api/directory-grants", "POST", { path: app.folder });
  expect(response.status).toBe(201);
  const grant = response.body.data;
  expect(Object.hasOwn(grant, "terminalEnabled")).toBe(false);
  if (ui) {
    await page.goto(`${app.origin}/settings`);
    await page.getByRole("tab", { name: "工作区权限", exact: true }).click();
    // Where the folder is added, the page says commands there run as the Windows user.
    await expect(page.getByText(/工作目录不是文件访问沙箱/)).toBeVisible();
    const rule = page.getByRole("combobox", { name: "新对话的审批规则", exact: true });
    await expect(rule).toContainText("询问");
    if (mode === "full") {
      await rule.click();
      await page.getByRole("option", { name: /^完全访问/ }).click();
      await expect(rule).toContainText("完全访问");
    }
  } else if (mode === "full") {
    expect((await browserApi(page, "/api/approval-preferences", "PUT", { defaultRule: "full" })).status).toBe(200);
  }
  return grant;
}
async function ask(page: Page, app: App, grantId: string, stop = false) {
  const chat = (await browserApi(page, "/api/conversations", "POST", { title: "终端验证" })).body.data;
  await page.evaluate(id => localStorage.setItem("chat:last-active-id", id), chat.id);
  await page.goto(`${app.origin}/chat?conversationId=${chat.id}`);
  // The conversation works only in the folder chosen for it.
  await page.getByRole("button", { name: "工作区：选择工作区", exact: true }).click();
  await page.getByRole("menuitemradio").filter({ hasText: app.folder }).click();
  await expect(page.getByRole("button", { name: `工作区：${basename(app.folder)}`, exact: true })).toBeVisible();
  await trackChatStreams(page);
  await page.getByPlaceholder(/输入你的问题/).fill(`OFFLINE_TERMINAL_COMMAND GRANT_ID=${grantId}${stop ? " TERMINAL_STOP" : ""}`);
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await waitForChatStream(page);
  await expect(page.getByRole("button", { name: "批准", exact: true })).toBeEnabled();
  await expect(page.getByRole("dialog", { name: "执行记录", exact: true })).toBeHidden();
  await expect(page.getByLabel("PowerShell 命令", { exact: true })).toBeVisible();
  await expect(page.getByLabel("PowerShell 命令", { exact: true })).toContainText("terminal-proof.txt");
  await expectTerminalApproval(page, chat.id, app.folder);
  return chat;
}

// A stopped call folds once it settles; its summary says it was stopped, and expanding it shows the badge.
async function expectStopped(page: Page) {
  const call = page.locator("details.execution-disclosure").filter({ has: page.getByLabel("终端输出", { exact: true }) });
  await expect(call.locator("summary")).toContainText("已停止");
  await expect(call).not.toHaveAttribute("open");
  await call.locator("summary").click();
  await expect(call.getByText("已停止", { exact: true })).toBeVisible();
}

function trackChatRequestBytes(page: Page) {
  const sizes: number[] = [];
  page.on("request", request => {
    if (new URL(request.url()).pathname === "/api/chat" && request.method() === "POST") sizes.push(request.postDataBuffer()?.byteLength ?? 0);
  });
  return sizes;
}

async function approveAndFinish(page: Page, request: number) {
  const continuation = page.waitForResponse(response => new URL(response.url()).pathname === "/api/chat" && response.request().method() === "POST");
  await page.getByRole("button", { name: "批准", exact: true }).click();
  const response = await continuation;
  expect(response.status()).toBe(200);
  // A command's file write precedes the next model step and message commit.
  // Wait for this stream's completion before asserting the next ready state.
  await waitForChatStream(page, request);
}

const externalEditCases = [
  ...(["approve", "reject", "changed", "natural language", "duplicate names"] as const).map(decision => ({ decision, workspace: true, rule: "ask" as const })),
  { decision: "file picker", workspace: false, rule: "ask" },
  { decision: "duplicate names", workspace: false, rule: "ask" },
  { decision: "direct", workspace: false, rule: "acceptEdits" },
  { decision: "direct", workspace: false, rule: "auto" },
  { decision: "direct", workspace: false, rule: "full" },
  { decision: "direct", workspace: true, rule: "full" },
] as const;
for (const { decision, workspace, rule } of externalEditCases) test(`external file edit handles ${decision}${workspace ? "" : " without a workspace"} under ${rule}`, async ({ page, app }, testInfo) => {
  const duplicate = decision === "duplicate names";
  const natural = decision === "natural language" || duplicate;
  const targetDir = testInfo.outputPath("external target");
  mkdirSync(targetDir, { recursive: true });
  const target = natural ? join(app.desktop, ...(duplicate ? ["current"] : []), "会议纪要.txt")
    : join(realpathSync.native(targetDir), workspace ? "notes.txt" : "交接 记录.txt");
  const before = workspace ? "external before\n" : "\uFEFF核对码 JUNIPER-7812\r\nexternal before\r\n";
  const after = before.replace("external before", "external after");
  const archived = "external before\nARCHIVE-UNSELECTED-4481\n";
  const other = join(app.desktop, "archive", "会议纪要.txt");
  if (duplicate) {
    mkdirSync(dirname(target), { recursive: true });
    mkdirSync(dirname(other), { recursive: true });
    writeFileSync(other, archived);
  }
  writeFileSync(target, before);
  const stream = process.platform === "win32" && decision === "approve" ? `${target}:ria-test-metadata` : null;
  if (stream) writeFileSync(stream, "original metadata");
  writeFileSync(join(app.folder, "notes.txt"), "workspace original\n");
  if (decision === "approve" || decision === "reject") {
    await page.emulateMedia({ reducedMotion: decision === "approve" ? "no-preference" : "reduce" });
    await page.addInitScript(() => document.addEventListener("transitionrun", event => {
      const element = event.target;
      if (event.propertyName === "grid-template-rows" && element instanceof HTMLElement && element.matches(".reveal") && element.querySelector("#chat-approval-card")) {
        document.documentElement.dataset.approvalTransition = element.dataset.state;
      }
    }));
  }
  if (workspace) await setup(page, app, false, rule);
  else {
    if (decision === "file picker") await page.addInitScript(path => {
      Object.defineProperty(window, "riaDesktop", { value: {
        getSettings: async () => ({ locale: "zh-CN" }),
        chooseLocalFile: async () => ({ canceled: false, path }),
      } });
    }, target);
    await openWorkspace(page, app.origin);
    await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" }, ["chat"]);
    expect((await browserApi(page, "/api/approval-preferences", "PUT", { defaultRule: rule })).status).toBe(200);
  }
  const chat = (await browserApi(page, "/api/conversations", "POST", { title: workspace ? "工作区外编辑验证" : "本地文件编辑验证" })).body.data;
  expect(chat.approvalRule).toBe(rule);
  await page.evaluate(id => localStorage.setItem("chat:last-active-id", id), chat.id);
  await page.goto(`${app.origin}/chat?conversationId=${chat.id}`);
  await trackChatStreams(page);
  const chooseWorkspace = page.getByRole("button", { name: "工作区：选择工作区", exact: true });
  const expectUnassigned = async () => {
    await expect(chooseWorkspace).toBeVisible();
    expect((await browserData(page, `/api/conversations/${chat.id}`)).workspaceGrantId).toBeNull();
    expect(await browserData(page, "/api/directory-grants?includeRevoked=true")).toEqual([]);
  };
  if (workspace) {
    await chooseWorkspace.click();
    await page.getByRole("menuitemradio").filter({ hasText: app.folder }).click();
  } else await expectUnassigned();
  const composer = page.getByPlaceholder(/输入你的问题/);
  if (decision === "file picker") {
    const request = "把这个文件中的 external before 改成 external after";
    await composer.fill(request);
    await page.getByRole("button", { name: "选择本地文件路径", exact: true }).click();
    await expect(composer).toHaveValue(request + "\n" + target);
  } else await composer.fill(natural ? "把桌面上的会议纪要中的 external before 改成 external after" : `OFFLINE_EXTERNAL_EDIT\nEXTERNAL_PATH=${target}`);
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const approval = page.locator("#chat-approval-card");
  if (natural) {
    await waitForChatStream(page, 1);
    await expect(approval).toContainText("定位本地文件");
    await expect(approval).toContainText("桌面");
    await expect(approval).toContainText("会议纪要");
    expect(app.readRows("SELECT id FROM agent_steps WHERE toolName IN ('findExternalProjectFiles', 'readExternalProjectFile') AND state = 'done'")).toHaveLength(0);
    await approval.getByRole("button", { name: "批准", exact: true }).click();
  }
  const firstReadRequest = duplicate ? 3 : natural ? 2 : 1;
  if (duplicate) {
    const choices = page.getByRole("region", { name: "需要你回答的问题", exact: true });
    await expect(choices).toContainText(other.slice(-199));
    await expect(choices).toContainText(target.slice(-199));
    await expect(approval.getByRole("button", { name: "批准", exact: true })).toHaveCount(0);
    await waitForChatStream(page, 2);
    await choices.getByRole("radio", { name: /候选 2/ }).click();
  }
  await waitForChatStream(page, firstReadRequest);
  expect(app.readRows("SELECT id FROM agent_steps WHERE toolName = 'readExternalProjectFile' AND state = 'done'")).toHaveLength(1);
  if (!workspace) {
    await expectUnassigned();
    expect(JSON.stringify(app.providerCalls)).toContain("JUNIPER-7812");
  }
  if (rule === "ask") {
    const writeTitle = workspace ? "编辑工作区外文件" : "编辑本地文件";
    await expect(approval).toContainText(writeTitle);
    await expect(approval).toContainText("external after");
    if (decision === "approve") await expect(page.locator("html")).toHaveAttribute("data-approval-transition", "open");
    if (decision === "reject") {
      await expect(approval).toHaveCSS("animation-name", "none");
      await expect(page.locator(".reveal").filter({ has: approval })).toHaveCSS("transition-duration", "0s");
    }
    expect(readFileSync(target, "utf8")).toBe(before);
    if (decision === "approve" || decision === "file picker") await app.restart();
    await page.reload();
    await trackChatStreams(page);
    await expect(approval).toContainText(writeTitle);
    await expect(approval).toContainText(target);
    await expect(approval).toContainText("external before");
    await expect(approval).toContainText("external after");
    if (decision === "changed") {
      writeFileSync(target, "newer user edit\n");
      const refused = page.waitForResponse(response => new URL(response.url()).pathname === "/api/chat" && response.request().method() === "POST");
      await approval.getByRole("button", { name: "批准", exact: true }).click();
      expect((await refused).status()).toBe(409);
      await expect(approval.getByRole("button", { name: "拒绝", exact: true })).toBeEnabled();
    }
    if (decision === "reject" || decision === "changed") {
      await approval.getByRole("button", { name: "拒绝", exact: true }).click();
      await expect(approval).toBeHidden();
      expect(readFileSync(target, "utf8")).toBe(decision === "changed" ? "newer user edit\n" : before);
      return;
    }
    await approveAndFinish(page, 1);
    if (decision === "approve") await expect(page.locator("html")).toHaveAttribute("data-approval-transition", "closed");
  } else {
    await expect(page.getByText("External file updated.", { exact: true })).toBeVisible();
    expect(app.providerCalls.filter(call => !call.stream && JSON.stringify(call.messages).includes("You review actions"))).toHaveLength(0);
  }
  await expect(approval).toBeHidden();
  expect(readFileSync(target, "utf8")).toBe(after);
  if (stream) expect(readFileSync(stream, "utf8")).toBe("original metadata");
  if (duplicate) {
    expect(readFileSync(other, "utf8")).toBe(archived);
    expect(JSON.stringify(app.providerCalls)).not.toContain("ARCHIVE-UNSELECTED-4481");
  }
  expect(readFileSync(join(app.folder, "notes.txt"), "utf8")).toBe("workspace original\n");
  const files = page.getByRole("region", { name: "最近编辑的文件", exact: true });
  await expect(files.getByText(workspace ? "工作区外" : "本地文件", { exact: true })).toBeVisible();
  await expect(files.getByText(dirname(target), { exact: false })).toBeVisible();
  const more = files.getByRole("button", { name: `${basename(target)} 的更多操作`, exact: true });
  for (const [action, label, status, text] of [
    ["undo", "撤销此文件", "undone", before],
    ["redo", "重做此文件", "redone", after],
  ]) {
    if (decision === "file picker" && action === "redo") {
      await expect(more).toBeEnabled();
      await app.restart();
      await page.reload();
    }
    await more.click();
    const done = page.waitForResponse(response => new URL(response.url()).pathname === `/api/conversations/${chat.id}/undo`
      && response.request().method() === "POST" && response.request().postDataJSON()?.action === action);
    await page.getByRole("menuitem", { name: label, exact: true }).click();
    const response = await done;
    expect(response.status()).toBe(200);
    expect((await response.json()).data.files).toEqual([expect.objectContaining({ path: basename(target), status })]);
    expect(readFileSync(target, "utf8")).toBe(text);
    if (duplicate) expect(readFileSync(other, "utf8")).toBe(archived);
    if (stream) expect(readFileSync(stream, "utf8")).toBe("original metadata");
  }
  if (!workspace) await expectUnassigned();
});

const localFileCases = [
  { operation: "create", decision: "approve", rule: "ask" },
  { operation: "move", decision: "approve", rule: "acceptEdits" },
  { operation: "move", decision: "permissions", rule: "ask" },
  { operation: "delete", decision: "approve", rule: "auto" },
  { operation: "rename", decision: "reject", rule: "acceptEdits" },
  { operation: "copy", decision: "occupied", rule: "ask" },
  { operation: "copy", decision: "direct", rule: "auto" },
  { operation: "copy", decision: "direct", rule: "full" },
  { operation: "delete", decision: "direct", rule: "full" },
] as const;
for (const { operation, decision, rule } of localFileCases) test(`external file organization handles ${operation} with ${decision} under ${rule}`, async ({ page, app }) => {
  test.skip(decision === "permissions" && process.platform !== "win32", "Windows access control");
  // Two independent temp roots also exercise different drives when the repo
  // and the system temp directory live on different volumes.
  const fromProject = operation === "copy" && rule === "full";
  const source = join(app.folder, "会议 纪要.txt");
  const destination = operation === "create" || operation === "delete" ? undefined
    : join(operation === "rename" ? app.folder : app.desktop, "归档 记录.txt");
  const created = "会议主题：恢复流程\r\n待确认。\r\n";
  const original = "原件内容 PRIVATE-8359\r\n";
  if (operation !== "create") writeFileSync(source, original);
  if (process.platform === "win32" && (decision === "approve" || decision === "direct") && destination) {
    // Keep the test file's current access rules explicit so they can travel
    // between volumes whose parent folders have different inheritance rules.
    execFileSync(join(process.env.SystemRoot ?? "C:/Windows", "System32", "icacls.exe"), [source, "/inheritance:d"]);
  }

  if (decision === "permissions") {
    execFileSync(join(process.env.SystemRoot ?? "C:/Windows", "System32", "icacls.exe"), [app.desktop, "/deny", "*S-1-5-32-546:(OI)(IO)(WD)"]);
  }
  const grant = fromProject ? await setup(page, app, false, "full") : null;
  if (!fromProject) {
    await openWorkspace(page, app.origin);
    await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" }, ["chat"]);
    expect((await browserApi(page, "/api/approval-preferences", "PUT", { defaultRule: rule })).status).toBe(200);
  }
  const chat = (await browserApi(page, "/api/conversations", "POST", { title: "本地文件整理" })).body.data;
  if (grant) expect((await browserApi(page, `/api/conversations/${chat.id}`, "PATCH", { workspaceGrantId: grant.id })).status).toBe(200);
  const checkScope = async () => {
    const current = await browserData(page, `/api/conversations/${chat.id}`);
    expect(current.workspaceGrantId).toBe(grant?.id ?? null);
    expect(current.approvalRule).toBe(rule);
    expect(await browserData(page, "/api/directory-grants?includeRevoked=true")).toHaveLength(grant ? 1 : 0);
  };
  await page.goto(`${app.origin}/chat?conversationId=${chat.id}`);
  await trackChatStreams(page);
  const args = { operation, path: source, destination, content: operation === "create" ? created : undefined };
  await page.getByPlaceholder(/输入你的问题/).fill("OFFLINE_ORGANIZE_LOCAL_FILE\n" + JSON.stringify(args));
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const approval = page.locator("#chat-approval-card");
  const checkCard = async () => {
    await expect(approval).toContainText("整理本地文件");
    await expect(approval).toContainText(source);
    if (destination) await expect(approval).toContainText(destination);
    if (operation === "create") await expect(approval).toContainText("会议主题：恢复流程");
    await expect(approval).not.toContainText("PRIVATE-8359");
  };
  const checkFiles = (applied: boolean) => {
    if (operation === "create") {
      if (applied) expect(readFileSync(source, "utf8")).toBe(created);
      else expect(existsSync(source)).toBe(false);
    } else if (applied && operation !== "copy") expect(existsSync(source)).toBe(false);
    else expect(readFileSync(source, "utf8")).toBe(original);
    if (destination) {
      if (applied) expect(readFileSync(destination, "utf8")).toBe(original);
      else expect(existsSync(destination)).toBe(false);
    }
  };
  await waitForChatStream(page);
  await checkScope();
  const reviews = app.providerCalls.filter(call => !call.stream && call.messages.some(message =>
    message.role === "system" && JSON.stringify(message.content).includes("You review actions")));
  expect(reviews).toHaveLength(rule === "auto" ? 1 : 0);
  if (decision === "direct") {
    await expect(approval).toBeHidden();
    checkFiles(true);
  } else {
    await checkCard();
    if (rule === "auto") await expect(approval).toContainText("请确认删除指定文件。");
    checkFiles(false);
  }
  if (operation === "move") {
    await app.restart();
    await page.reload();
    await trackChatStreams(page);
    await checkCard();
    checkFiles(false);
  }
  if (decision === "permissions") {
    await approveAndFinish(page, 1);
    await expect(page.getByText("未完成文件整理。", { exact: true })).toBeVisible();
    checkFiles(false);
    expect(app.readRows("SELECT id FROM file_checkpoints WHERE chatId = ?", chat.id)).toHaveLength(0);
    await checkScope();
    return;
  }
  if (decision === "occupied") {
    writeFileSync(destination!, "new user file");
    const refused = page.waitForResponse(response => new URL(response.url()).pathname === "/api/chat" && response.request().method() === "POST");
    await approval.getByRole("button", { name: "批准", exact: true }).click();
    expect((await refused).status()).toBe(409);
    await expect(approval.getByRole("button", { name: "拒绝", exact: true })).toBeEnabled();
  }
  if (decision === "reject" || decision === "occupied") {
    await approval.getByRole("button", { name: "拒绝", exact: true }).click();
    await expect(approval).toBeHidden();
    if (decision === "occupied") {
      expect(readFileSync(source, "utf8")).toBe(original);
      expect(readFileSync(destination!, "utf8")).toBe("new user file");
    } else checkFiles(false);
    expect(app.readRows("SELECT id FROM file_checkpoints WHERE chatId = ?", chat.id)).toHaveLength(0);
    await checkScope();
    return;
  }
  if (decision === "approve") await approveAndFinish(page, operation === "move" ? 1 : 2);
  await expect(approval).toBeHidden();
  await expect(page.getByText("已整理指定文件。", { exact: true })).toBeVisible();
  checkFiles(true);
  expect(JSON.stringify(app.providerCalls)).not.toContain("PRIVATE-8359");
  const files = page.getByRole("region", { name: "最近编辑的文件", exact: true });
  await expect(files).toContainText(fromProject ? "工作区外" : "本地文件");
  const target = destination ?? source;
  await expect(files).toContainText(dirname(target));
  if (operation === "move") await expect(files).toContainText(dirname(source));
  const more = files.getByRole("button", { name: `${basename(target)} 的更多操作`, exact: true });
  for (const action of ["undo", "redo"]) {
    if (operation === "move" && action === "redo") {
      await expect(more).toBeEnabled();
      await app.restart();
      await page.reload();
    }
    await more.click();
    const done = page.waitForResponse(response => new URL(response.url()).pathname === `/api/conversations/${chat.id}/undo`
      && response.request().method() === "POST" && response.request().postDataJSON()?.action === action);
    await page.getByRole("menuitem", { name: action === "undo" ? "撤销此文件" : "重做此文件", exact: true }).click();
    const response = await done;
    expect(response.status()).toBe(200);
    const statuses = (await response.json()).data.files;
    expect(statuses).toHaveLength(operation === "move" ? 2 : 1);
    for (const item of statuses) expect(item.status).toBe(action === "undo" ? "undone" : "redone");
    checkFiles(action === "redo");
  }
  await checkScope();
  if (operation === "create") {
    // Simulate interruption after the checkpoint but before the answer was saved.
    await app.restart(() => {
      const database = new DatabaseSync(String(app.readRows("PRAGMA database_list")[0].file));
      try {
        const step = database.prepare("SELECT id, runId FROM agent_steps WHERE toolName = 'organizeExternalProjectFile' AND state = 'done'").get();
        expect(step?.id).toBeTruthy();
        database.prepare("UPDATE agent_steps SET state = 'running', finishedAt = NULL, output = ? WHERE id = ?").run(JSON.stringify({
          status: "partial", items: [{ path: source, outcome: "needs-check" }], fileChanges: { complete: false, files: [] },
        }), String(step?.id));
        database.prepare("UPDATE agent_runs SET status = 'running', finishedAt = NULL WHERE id = ?").run(String(step?.runId));
        database.prepare("DELETE FROM messages WHERE chatId = ? AND role = 'assistant'").run(chat.id);
      } finally { database.close(); }
    });
    await page.reload();
    const detail = await openExecutionDetails(page);
    const recovered = detail.getByRole("region", { name: "最近编辑的文件", exact: true });
    await expect(recovered.getByText("本地文件", { exact: true })).toBeVisible();
    await expect(recovered).toContainText(dirname(source));
    await recovered.getByRole("button", { name: `${basename(source)} 的更多操作`, exact: true }).click();
    const undo = page.waitForResponse(response => new URL(response.url()).pathname === `/api/conversations/${chat.id}/undo`
      && response.request().method() === "POST" && response.request().postDataJSON()?.action === "undo");
    await page.getByRole("menuitem", { name: "撤销此文件", exact: true }).click();
    expect((await (await undo).json()).data.files[0].status).toBe("undone");
    checkFiles(false);
  }
});

test("obsolete local tool approvals are refused without consuming the pending action", async ({ page, app }) => {
  const main = await setup(page, app);
  const otherPath = join(app.folder, "other");
  mkdirSync(otherPath);
  const other = (await browserApi(page, "/api/directory-grants", "POST", { path: otherPath })).body.data;
  const chat = (await browserApi(page, "/api/conversations", "POST", { title: "历史终端审批" })).body.data;
  expect((await browserApi(page, `/api/conversations/${chat.id}`, "PATCH", { workspaceGrantId: main.id })).status).toBe(200);
  await page.goto(`${app.origin}/chat?conversationId=${chat.id}`);
  const workspace = page.getByRole("button", { name: `工作区：${basename(app.folder)}`, exact: true });
  await workspace.click();
  await expect(page.getByRole("menuitem", { name: "管理文件夹…", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "本机会话访问", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");

  const user = { id: "legacy-user", role: "user", parts: [{ type: "text", text: "Continue the command." }] };
  const removedSelection = await browserApi(page, "/api/chat", "POST", {
    id: chat.id, messages: [user], workspaceAccess: { primaryGrantId: main.id, additionalGrantIds: [other.id], environmentNames: [] },
  });
  expect(removedSelection.status).toBe(400);

  const command = "[Console]::WriteLine('obsolete command')";
  const history = [];
  for (const [caseId, input, refusal] of [
    ["folder", { grantId: other.id, command }, 403],
    ["environment", { grantId: main.id, command, environmentNames: ["BUILD_PROFILE"] }, 409],
    ["inspection", { grantId: main.id, inspectTool: "node", command: priorNodeInspection }, 409],
  ] as const) {
    const callId = `legacy-${caseId}`;
    const part = { type: "tool-runTerminalCommand", toolCallId: callId, state: "approval-requested", input, approval: { id: callId } };
    const stored = await browserApi(page, `/api/conversations/${chat.id}/messages`, "POST", {
      role: "assistant", clientMessageId: callId,
      content: encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: "", tools: [{ ...part, toolName: "runTerminalCommand" }] }),
    });
    expect(stored.status).toBe(201);
    const result = await browserApi(page, "/api/chat", "POST", {
      id: chat.id, messages: [user, { id: callId, role: "assistant", parts: [{ ...part,
        state: "approval-responded", approval: { id: callId, approved: true },
      }] }],
    });
    expect(result.status).toBe(refusal);
    expect((await storedTerminalTools(page, chat.id)).find(tool => tool.toolCallId === callId)?.state).toBe("approval-requested");
    const rejected = await browserApi(page, `/api/conversations/${chat.id}/messages/${callId}/decline`, "POST");
    expect(rejected.status).toBe(200);
    expect((await storedTerminalTools(page, chat.id)).find(tool => tool.toolCallId === callId)?.state).toBe("output-denied");
    history.push({ id: callId, role: "assistant", parts: [{ ...part, state: "output-denied", approval: { id: callId, approved: false } }] });
  }
  const followUp = { id: "next-message", role: "user", parts: [{ type: "text", text: "Reply without running a command." }] };
  const followed = await page.evaluate(async body => {
    const response = await fetch("/api/chat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    await response.text();
    return response.status;
  }, { id: chat.id, messages: [user, ...history, followUp] });
  expect(followed).toBe(200);
  expect((await browserData(page, `/api/conversations/${chat.id}/messages`)).some(message => message.clientMessageId === followUp.id)).toBe(true);
});

test("desktop folder permission, exact command approval and persisted output survive reload without re-execution", async ({ page, app }) => {
  writeFileSync(join(app.folder, ".env.example"), "OS=\n");
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 1440, height: 960 });
  const grant = await setup(page, app, true);
  const chat = await ask(page, app, grant.id);
  expect(existsSync(join(app.folder, "terminal-proof.txt"))).toBe(false);
  await page.screenshot({ path: join(tmpdir(), "ria-inline-approval-desktop.png"), animations: "disabled" });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("region", { name: "操作审批", exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: join(tmpdir(), "ria-inline-approval-mobile.png"), animations: "disabled" });
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.reload();
  await expect(page.getByRole("button", { name: "批准", exact: true })).toBeEnabled();
  expect(existsSync(join(app.folder, "terminal-proof.txt"))).toBe(false);
  await trackChatStreams(page);
  const decision = page.waitForRequest(request => new URL(request.url()).pathname === "/api/chat" && request.method() === "POST");
  await page.getByRole("button", { name: "批准", exact: true }).click();
  const approvedRequest = (await decision).postDataJSON();
  await openExecutionDetails(page);
  await expect(page.locator(".run-record-trigger")).toHaveCount(1);
  // The approval POST opens its stream before the terminal starts. Wait for
  // the result before checking the transcript and restarting the service.
  await waitForChatStream(page);
  await expect(page.getByLabel("终端输出", { exact: true })).toContainText("terminal-ready-你好");
  // A finished call folds whether or not it was opened while running; reading it is an explicit choice.
  const call = page.locator("details.execution-disclosure").filter({ has: page.getByLabel("终端输出", { exact: true }) });
  await expect(call).not.toHaveAttribute("open");
  await call.locator("summary").click();
  await expect(page.getByText("退出码：0", { exact: true })).toBeVisible();
  await expect(call.getByText("终端环境", { exact: true })).toHaveCount(0);
  await expect.poll(async () => (await browserData(page, `/api/conversations/${chat.id}/messages`)).some(message => message.content.includes('"state":"output-available"'))).toBe(true);
  expect(readFileSync(join(app.folder, "terminal-proof.txt"), "utf8")).toBe("once");
  await app.restart(); await page.reload();
  const callsAfterRestart = app.providerCalls.length;
  expect((await browserApi(page, "/api/chat", "POST", approvedRequest)).status).toBe(409);
  expect(app.providerCalls).toHaveLength(callsAfterRestart);
  await openExecutionDetails(page);
  await expect(page.getByLabel("终端输出", { exact: true })).toContainText("terminal-ready-你好");
  expect(readFileSync(join(app.folder, "terminal-proof.txt"), "utf8")).toBe("once");
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: join(tmpdir(), "ria-terminal-mobile.png"), animations: "disabled" });
  expect(errors).toEqual([]);
});

test("a saved copy read before a call finished does not outlast it in the execution record", async ({ page, app }) => {
  const grant = await setup(page, app);
  const chat = await ask(page, app, grant.id);
  const runsPath = `/api/conversations/${chat.id}/runs`;
  const [run] = await browserData(page, `${runsPath}?limit=10`) as unknown as { id: string }[];
  // What the record held while the call waited for approval, and a list that reads the
  // request as over while the conversation has yet to hear how the call ended: the moment
  // between a run closing on the server and its stream reaching the page.
  const saved = (await browserApi(page, `${runsPath}?runId=${run.id}`, "GET")).body;
  let readsAsOver = true;
  await page.route(url => url.pathname === runsPath && url.searchParams.has("runId"), route => route.fulfill({ json: saved }));
  await page.route(url => url.pathname === runsPath && url.searchParams.has("limit"), async route => {
    if (!readsAsOver) return route.continue();
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({ response, json: { ...body, data: body.data.map((item: object) => ({ ...item, status: "succeeded" })) } });
  });
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/chat", async route => { await held; await route.continue(); });

  await page.getByRole("button", { name: "批准", exact: true }).click();
  const dialog = await openExecutionDetails(page);
  const call = dialog.locator("details.execution-disclosure[data-call-id]");
  await expect(call).toHaveCount(1);
  await expect(dialog.locator(".run-record-trigger"), "the saved copy fills in while the call is unsettled").toContainText("等待批准");

  readsAsOver = false;
  release();
  await waitForChatStream(page, 2);
  await expect(page.getByLabel("终端输出", { exact: true })).toContainText("terminal-ready-你好");
  // The command completed, but the turn never read back the file it wrote.
  await expect(call.locator("summary")).toContainText("执行完成");
  await expect(dialog.locator(".run-record-trigger")).toContainText("待核实");
  await expect(call, "the settled call folds, as it does when no saved copy was read").not.toHaveAttribute("open");
  await call.locator("summary").click();
  await expect(page.getByText("退出码：0", { exact: true })).toBeVisible();
});

test("a long-reasoning terminal turn can be approved and followed up before and after reloading without re-execution", async ({ page, app }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const grant = await setup(page, app);
  const chat = (await browserApi(page, "/api/conversations", "POST", { title: "长终端调用后继续会话" })).body.data;
  await browserApi(page, `/api/conversations/${chat.id}`, "PATCH", { workspaceGrantId: grant.id });
  await page.goto(`${app.origin}/chat?conversationId=${chat.id}`);
  const input = page.getByPlaceholder(/输入你的问题/);
  await input.fill(`OFFLINE_TERMINAL_COMMAND TERMINAL_REASONING_LARGE GRANT_ID=${grant.id}`);
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await page.getByRole("button", { name: "批准", exact: true }).click();
  await expect.poll(async () => (await browserData(page, `/api/conversations/${chat.id}/messages`))
    .filter(message => message.role === "assistant")
    .some(message => {
      const payload = decodePersistedAssistantToolMessage(message.content);
      return (payload?.reasoning?.length ?? 0) > 100_000 && payload?.tools.some(tool => tool.state === "output-available");
    })).toBe(true);
  for (const reload of [false, true]) {
    if (reload) await page.reload();
    const question = reload ? "重新加载后继续检查" : "终端完成后继续检查";
    await input.fill(question);
    const accepted = page.waitForResponse(response => response.url().endsWith("/api/chat") && response.request().method() === "POST");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    expect((await accepted).status()).toBe(200);
    await expect(page.locator("article").last()).toContainText(`离线回答：${question}`);
    await expect.poll(async () => (await browserData(page, `/api/conversations/${chat.id}/messages`)).some(message => message.role === "assistant" && message.content.includes(`离线回答：${question}`))).toBe(true);
  }
  expect(readFileSync(join(app.folder, "terminal-proof.txt"), "utf8")).toBe("once");
  await expect(page.getByRole("alert").filter({ hasText: "请求失败" })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("full access executes without approval, keeps live output and stop controls, persists and can switch back to approval", async ({ page, app }) => {
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  const requestBytes = trackChatRequestBytes(page);
  await page.setViewportSize({ width: 1440, height: 960 });
  const grant = await setup(page, app, true, "full");
  const chat = (await browserApi(page, "/api/conversations", "POST", { title: "自动终端" })).body.data;
  expect(chat.approvalRule).toBe("full");
  await browserApi(page, `/api/conversations/${chat.id}`, "PATCH", { workspaceGrantId: grant.id });
  await page.goto(`${app.origin}/chat?conversationId=${chat.id}`);
  await page.getByPlaceholder(/输入你的问题/).fill(`OFFLINE_TERMINAL_COMMAND GRANT_ID=${grant.id} TERMINAL_STOP TERMINAL_LONG`);
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await openExecutionDetails(page);
  await expect(page.getByLabel("终端输出", { exact: true })).toContainText("terminal-ready-你好");
  await expect(page.getByRole("region", { name: "操作审批", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "停止命令", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "停止命令", exact: true }).click();
  await expectStopped(page);
  expect(readFileSync(join(app.folder, "terminal-proof.txt"), "utf8")).toBe("once");
  await page.getByRole("dialog", { name: "执行记录", exact: true }).getByRole("button", { name: "关闭", exact: true }).click();
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeVisible();
  await expect(page.getByRole("alert").filter({ hasText: "请求失败" })).toHaveCount(0);
  expect(await storedTerminalStates(page, chat.id)).toEqual(["output-available"]);
  await page.reload();
  await page.getByPlaceholder(/输入你的问题/).fill("继续解释刚才的结果");
  const followup = page.waitForResponse(response => new URL(response.url()).pathname === "/api/chat" && response.request().method() === "POST");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  expect((await followup).status()).toBe(200);
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeVisible();
  expect(requestBytes.some(bytes => bytes > 2 * 1024 * 1024)).toBe(true);
  expect(readFileSync(join(app.folder, "terminal-proof.txt"), "utf8")).toBe("once");
  await app.restart();
  await page.goto(`${app.origin}/settings`);
  await page.getByRole("tab", { name: "工作区权限", exact: true }).click();
  // The default rule survives a restart; changing it back makes the next conversation ask again.
  const rule = page.getByRole("combobox", { name: "新对话的审批规则", exact: true });
  await expect(rule).toContainText("完全访问");
  await page.screenshot({ path: join(tmpdir(), "ria-terminal-mode-desktop.png"), animations: "disabled" });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: join(tmpdir(), "ria-terminal-mode-mobile.png"), animations: "disabled" });
  await rule.click();
  await page.getByRole("option", { name: /^询问/ }).click();
  await expect(rule).toContainText("询问");
  await ask(page, app, grant.id);
  expect(readFileSync(join(app.folder, "terminal-proof.txt"), "utf8")).toBe("once");
  await page.getByRole("button", { name: "拒绝", exact: true }).click();
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeVisible();
  expect(readFileSync(join(app.folder, "terminal-proof.txt"), "utf8")).toBe("once");
  expect(errors).toEqual([]);
});

// One approval of a multi-megabyte script carries every integrity check: exact
// transport, persistence, reload, display and a follow-up that resends it as
// history. Approving a second long script in the same turn only doubled the
// continuation to 6 MB, which consumed most of the hosted runner's time budget
// without exercising another contract. Per-call approval of successive tool
// calls is covered by the continuation-boundary test below.
test("approval mode resumes a long script without truncation through persistence, reload and follow-up", async ({ page, app }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  const requestBytes = trackChatRequestBytes(page);
  const grant = await setup(page, app);
  const chat = (await browserApi(page, "/api/conversations", "POST", { title: "长脚本审批" })).body.data;
  await browserApi(page, `/api/conversations/${chat.id}`, "PATCH", { workspaceGrantId: grant.id });
  // Intermediate persistence checks read the isolated authoritative database.
  // Reload below still exercises the complete HTTP history and renderer path.
  const storedTools = () => app.readRows('SELECT content FROM messages WHERE "chatId" = ? AND role = ? ORDER BY "createdAt", id', chat.id, "assistant")
    .flatMap(row => decodePersistedAssistantToolMessage(String(row.content))?.tools ?? [])
    .filter(tool => tool.toolName === "runTerminalCommand");
  await page.goto(`${app.origin}/chat?conversationId=${chat.id}`);
  await trackChatStreams(page);
  await page.getByPlaceholder(/输入你的问题/).fill(`OFFLINE_TERMINAL_COMMAND GRANT_ID=${grant.id} TERMINAL_LONG`);
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByRole("button", { name: "批准", exact: true })).toBeEnabled();
  expect(existsSync(join(app.folder, "terminal-proof.txt"))).toBe(false);
  const initial = storedTools();
  expect(initial.map(tool => tool.state)).toEqual(["approval-requested"]);
  const command = (initial[0].input as { command: string }).command;
  expect(Buffer.byteLength(command)).toBeGreaterThan(2 * 1024 * 1024);
  const digest = (value: string) => createHash("sha256").update(value).digest("hex");
  const commandHash = digest(command);
  await approveAndFinish(page, 2);
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeVisible();
  await expect(page.getByRole("alert").filter({ hasText: "请求失败" })).toHaveCount(0);
  expect(readFileSync(join(app.folder, "terminal-proof.txt"), "utf8")).toBe("once");
  const completed = storedTools();
  expect(completed.map(tool => tool.state)).toEqual(["output-available"]);
  expect(digest((completed[0].input as { command: string }).command)).toBe(commandHash);
  expect(Object.hasOwn(completed[0].output as object, "command")).toBe(false);
  await page.reload();
  await expect(page.locator('[data-message-role="assistant"]')).toHaveCount(1);
  await openExecutionDetails(page);
  await expect(page.getByLabel("终端输出", { exact: true })).toHaveCount(1);
  const scripts = page.getByLabel("PowerShell 命令", { exact: true });
  // Keep transport and persisted-history integrity in the real execution flow.
  // Native selection and responsive rendering have independent browser cases.
  const displayedHashes = await scripts.evaluateAll(async nodes => Promise.all(nodes.map(async node =>
    Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(node.textContent ?? ""))))
      .map(byte => byte.toString(16).padStart(2, "0")).join(""))));
  expect(displayedHashes).toEqual([commandHash]);
  await page.keyboard.press("Escape");
  await page.getByPlaceholder(/输入你的问题/).fill("Explain the previous terminal results");
  const accepted = page.waitForResponse(response => response.url().endsWith("/api/chat") && response.request().method() === "POST");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  expect((await accepted).status()).toBe(200);
  await expect(page.locator("article").last()).toContainText("离线回答：Explain the previous terminal results");
  // The approval continuation and the reloaded follow-up both carry the complete script.
  expect(requestBytes.filter(bytes => bytes > 2 * 1024 * 1024)).toHaveLength(2);
  const followUpPrompt = () => JSON.stringify(app.providerCalls.filter(call => call.stream && JSON.stringify(call.messages.at(-1)).includes("Explain the previous terminal results")).at(-1)?.messages ?? []);
  await expect.poll(followUpPrompt).toContain("Explain the previous terminal results");
  const prompt = followUpPrompt();
  expect(prompt).toContain("terminal-ready-你好");
  expect(prompt).toContain('\\"exitCode\\":0');
  expect(prompt).toContain("terminal-proof.txt");
  expect(readFileSync(join(app.folder, "terminal-proof.txt"), "utf8")).toBe("once");
  expect(errors).toEqual([]);
});

test("the next approval stays disabled until the preceding continuation stream is consumed", async ({ page, app }) => {
  const grant = await setup(page, app);
  const chat = (await browserApi(page, "/api/conversations", "POST", { title: "审批流边界" })).body.data;
  await browserApi(page, `/api/conversations/${chat.id}`, "PATCH", { workspaceGrantId: grant.id });
  await page.goto(`${app.origin}/chat?conversationId=${chat.id}`);
  await trackChatStreams(page, true);
  await page.getByPlaceholder(/输入你的问题/).fill(`OFFLINE_TERMINAL_COMMAND GRANT_ID=${grant.id} TERMINAL_TWICE`);
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByRole("button", { name: "批准", exact: true })).toBeEnabled();
  try {
    await page.getByRole("button", { name: "批准", exact: true }).click();
    await expect.poll(() => isContinuationHeld(page)).toBe(true);
    expect(await storedTerminalStates(page, chat.id)).toEqual(["output-available", "approval-requested"]);
    await expect(page.getByRole("button", { name: "批准", exact: true })).toBeDisabled();
    await expect(page.getByRole("button", { name: "拒绝", exact: true })).toBeDisabled();
    expect(readFileSync(join(app.folder, "terminal-proof.txt"), "utf8")).toBe("once");
  } finally {
    await releaseContinuation(page);
  }
  await expect(page.getByRole("button", { name: "批准", exact: true })).toBeEnabled();
  await approveAndFinish(page, 3);
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeVisible();
  expect(await storedTerminalStates(page, chat.id)).toEqual(["output-available", "output-available"]);
  expect(readFileSync(join(app.folder, "terminal-proof.txt"), "utf8")).toBe("onceonce");
});

test("completed replies show real file changes, persist them and open validated files through the desktop bridge", async ({ page, app }) => {
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 1440, height: 1000 });
  const grant = await setup(page, app, true, "full");
  mkdirSync(join(app.folder, "src"));
  writeFileSync(join(app.folder, "src", "theme.ts"), "export const theme = { radius: 4 };\n");
  writeFileSync(join(app.folder, "old-draft.txt"), "旧草稿\n");
  const chat = (await browserApi(page, "/api/conversations", "POST", { title: "个人资料卡片" })).body.data;
  await browserApi(page, `/api/conversations/${chat.id}`, "PATCH", { workspaceGrantId: grant.id });
  await page.goto(`${app.origin}/chat?conversationId=${chat.id}`);
  await trackChatStreams(page);
  await page.getByPlaceholder(/输入你的问题/).fill("请整理个人资料卡片：统一配色，新增资料卡组件和使用说明，并移除旧草稿。");
  const reply = page.waitForResponse(response => new URL(response.url()).pathname === "/api/chat" && response.request().method() === "POST");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  expect((await reply).status()).toBe(200);
  // The summary is rendered only after the tool and the reply finish. Terminal
  // work can outlast a UI assertion without the turn being stuck.
  await waitForChatStream(page);
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeVisible();
  const files = page.getByRole("region", { name: "文件改动", exact: true });
  await expect(files).toBeVisible();
  await expect(files.getByText(/终端运行期间观察到的差异/)).toBeVisible();
  await expect(files.getByRole("button", { name: "撤销修改", exact: true })).toHaveCount(0);
  await expect(files.getByText("新增 2 个 · 修改 1 个 · 删除 1 个", { exact: true })).toHaveCount(1);
  await expect(files.getByRole("button", { name: "打开文件 old-draft.txt", exact: true })).toHaveCount(0);
  await files.getByRole("button", { name: "展开其余 1 个文件", exact: true }).click();
  await expect(files.getByRole("button", { name: "打开文件 old-draft.txt", exact: true })).toBeDisabled();
  await expect(files.getByText("src · 1 → 5 行", { exact: true })).toBeVisible();
  await files.getByRole("button", { name: "收起", exact: true }).click();
  const component = files.getByRole("button", { name: "打开文件 src/components/profile-card.tsx", exact: true });
  await component.click();
  await expect.poll(() => page.evaluate(() => (window as Window & { openedFiles?: string[] }).openedFiles)).toEqual([realpathSync.native(join(app.folder, "src", "components", "profile-card.tsx"))]);
  await expect(component).toBeEnabled();
  await page.getByTestId("message-list").evaluate(element => { element.scrollTop = element.scrollHeight; });
  await page.screenshot({ path: join(tmpdir(), "ria-edited-files-desktop.png"), animations: "disabled" });
  await page.setViewportSize({ width: 390, height: 844 });
  await files.scrollIntoViewIfNeeded();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: join(tmpdir(), "ria-edited-files-mobile.png"), animations: "disabled" });
  await app.restart(); await page.reload();
  await expect(files).toBeVisible();
  await expect(files.getByText("新增 2 个 · 修改 1 个 · 删除 1 个", { exact: true })).toHaveCount(1);
  await files.getByRole("button", { name: "查看差异并恢复 src/theme.ts" }).click();
  const recovery = page.getByRole("alertdialog");
  await expect(recovery).toContainText("没有可用的 Git 基线或文件检查点");
  await expect(recovery.getByRole("checkbox")).toHaveCount(0);
  await recovery.getByRole("button", { name: "关闭", exact: true }).click();
  await page.evaluate(() => { (window as Window & { failFileOpen?: boolean }).failFileOpen = true; });
  await component.click();
  await expect(files.getByRole("alert")).toContainText("系统未能打开此文件");
  await page.evaluate(() => { (window as Window & { failFileOpen?: boolean }).failFileOpen = false; });
  await component.click();
  await expect(files.getByRole("alert")).toHaveCount(0);
  unlinkSync(join(app.folder, "src", "components", "profile-card.tsx"));
  await component.click();
  await expect(files.getByRole("alert")).toContainText("文件已移动或删除");
  // A withdrawn folder opens nothing.
  expect((await browserApi(page, `/api/directory-grants/${grant.id}`, "DELETE")).status).toBe(200);
  await files.getByRole("button", { name: "打开文件 README.md", exact: true }).click();
  await expect(files.getByRole("alert")).toContainText("授权已撤销");
  expect(errors).toEqual([]);
});

test("terminal recovery refreshes a stale preview and restores only selected worktree changes", async ({ page, app }) => {
  const grant = await setup(page, app, true, "full");
  const git = (...args: string[]) => execFileSync("git", ["-C", app.folder, "-c", "core.autocrlf=false", ...args], {
    windowsHide: true, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
  });
  const file = join(app.folder, "src", "theme.ts");
  mkdirSync(join(app.folder, "src"));
  const staged = "export const theme = {\n  radius: 8,\n  spacing: 16,\n  accent: 'slate',\n};\n";
  writeFileSync(file, staged);
  writeFileSync(join(app.folder, "old-draft.txt"), "旧草稿\n");
  git("init", "--quiet");
  git("add", "--", "src/theme.ts");
  const chat = (await browserApi(page, "/api/conversations", "POST", { title: "恢复工作区差异" })).body.data;
  await browserApi(page, `/api/conversations/${chat.id}`, "PATCH", { workspaceGrantId: grant.id });
  await page.goto(`${app.origin}/chat?conversationId=${chat.id}`);
  await trackChatStreams(page);
  await page.getByPlaceholder(/输入你的问题/).fill("请整理个人资料卡片：统一配色，新增资料卡组件和使用说明，并移除旧草稿。");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await waitForChatStream(page);
  const files = page.getByRole("region", { name: "文件改动", exact: true });
  await expect(files).toBeVisible();
  await expect(files.getByRole("button", { name: "撤销修改" })).toHaveCount(0);
  await files.getByRole("button", { name: "展开其余 1 个文件", exact: true }).click();
  const dialog = page.getByRole("alertdialog");
  await files.getByRole("button", { name: "查看差异并恢复 old-draft.txt" }).click();
  await expect(dialog).toContainText("文件已删除，无法按差异块恢复");
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await files.getByRole("button", { name: "查看差异并恢复 README.md" }).click();
  await expect(dialog).toContainText("Git 未跟踪此文件");
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();

  const written = readFileSync(file, "utf8");
  expect(written).toBe(staged.replace("radius: 8", "radius: 12"));
  writeFileSync(file, written + "// manual\n");
  await page.setViewportSize({ width: 390, height: 844 });
  await files.getByRole("button", { name: "查看差异并恢复 src/theme.ts" }).click();
  await expect(dialog).toContainText("git diff --cached");
  const changes = dialog.getByRole("checkbox");
  await expect(changes).toHaveCount(2);
  await expect(dialog.locator('[data-diff-line="added"]').first()).toContainText("radius: 8");
  await expect(dialog).toContainText("// manual");
  expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  const apply = dialog.getByRole("button", { name: /恢复选中的/ });
  await expect(apply).toBeDisabled();
  await changes.first().click();
  await expect(apply).toBeEnabled();
  const newer = written + "// newer manual edit\n// keep this line\n";
  writeFileSync(file, newer);
  await apply.click();
  await expect(dialog).toContainText("文件或恢复基线已变化");
  expect(readFileSync(file, "utf8")).toBe(newer);
  await dialog.getByRole("button", { name: "重新预览" }).click();
  await expect(dialog).toContainText("// newer manual edit");
  await expect(apply).toBeDisabled();
  await changes.first().click();
  await apply.click();
  await expect(dialog).toContainText("已恢复选中的差异块");
  expect(readFileSync(file, "utf8")).toBe(staged + "// newer manual edit\n// keep this line\n");
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await page.reload();
  await files.getByRole("button", { name: "查看差异并恢复 src/theme.ts" }).click();
  await dialog.getByRole("button", { name: "撤销此次恢复" }).click();
  await expect(dialog).toContainText("已撤销此次恢复");
  expect(readFileSync(file, "utf8")).toBe(newer);
  await dialog.getByRole("button", { name: "重做此次恢复" }).click();
  await expect(dialog).toContainText("已重做此次恢复");
  expect(readFileSync(file, "utf8")).toBe(staged + "// newer manual edit\n// keep this line\n");
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await files.getByRole("button", { name: "查看差异并恢复 src/theme.ts" }).click();
  await dialog.getByRole("button", { name: /按行选择/ }).click();
  await dialog.getByRole("checkbox", { name: "第 1 行变更" }).click();
  await apply.click();
  await expect(dialog).toContainText("已恢复选中的差异块");
  expect(readFileSync(file, "utf8")).toBe(staged + "// keep this line\n");
  await dialog.getByRole("button", { name: "撤销此次恢复" }).click();
  await expect(dialog.getByRole("button", { name: "重做此次恢复" })).toBeVisible();
  expect(readFileSync(file, "utf8")).toBe(staged + "// newer manual edit\n// keep this line\n");
  await dialog.getByRole("button", { name: "撤销此次恢复" }).click();
  await expect(dialog.getByRole("button", { name: "撤销此次恢复" })).toHaveCount(0);
  expect(readFileSync(file, "utf8")).toBe(newer);
  expect(git("show", ":src/theme.ts")).toBe(staged);
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(files.getByRole("button", { name: "撤销修改" })).toHaveCount(0);
});

test("a scoped command verifies searched and edited files, with reviewable log lines, run diff and undo", async ({ page, app }, testInfo) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const grant = await setup(page, app, true);
  const directory = join(app.folder, "packages", "app one");
  const other = join(app.folder, "packages", "app two");
  const files = ["source.txt", "test.txt"];
  for (const dir of [directory, other]) {
    mkdirSync(dir, { recursive: true });
    for (const file of files) writeFileSync(join(dir, file), "before\n");
  }
  writeFileSync(join(directory, "AGENTS.md"), "Run the tests in this folder with node --test ./verify.cjs.");
  writeFileSync(join(directory, "verify.cjs"), `const { readFileSync } = require('node:fs');
const assert = require('node:assert/strict');
require('node:test')('app one config and files', () => {
  assert.equal(readFileSync('source.txt', 'utf8'), 'after\\n');
  assert.equal(readFileSync('test.txt', 'utf8'), 'after\\n');
  console.log('x'.repeat(2500) + 'APP-ONE-CONFIG');
});`);
  writeFileSync(join(other, "verify.cjs"), "throw new Error('wrong test package');");
  const chat = (await browserApi(page, "/api/conversations", "POST", { title: "子项目验证" })).body.data;
  expect((await browserApi(page, `/api/conversations/${chat.id}`, "PATCH", { workspaceGrantId: grant.id })).status).toBe(200);
  await page.goto(`${app.origin}/chat?conversationId=${chat.id}`);
  await trackChatStreams(page);
  await page.getByPlaceholder(/输入你的问题/).fill(`OFFLINE_VERIFY_SUBPROJECT GRANT_ID=${grant.id}`);
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const approval = page.getByRole("region", { name: "操作审批", exact: true });
  await expect(approval.getByLabel("待批准的文件修改")).toContainText("packages/app one/source.txt");
  expect(readFileSync(join(directory, files[0]), "utf8")).toBe("before\n");
  await approveAndFinish(page, 2);
  const shownDirectory = await expectTerminalApproval(page, chat.id, directory, true);
  expect(await shownDirectory.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("subproject-command-approval.png") });
  await approveAndFinish(page, 3);
  await expect(page.getByText("已验证 app one 的两个文件、定向测试和本次差异。", { exact: true })).toBeVisible();
  const run = (await storedTerminalTools(page, chat.id)).at(-1);
  expect(run?.output).toMatchObject({ cwd: directory, background: true });
  await page.reload();
  const execution = await openExecutionDetails(page);
  const match = execution.locator('details[data-call-id="subproject-4"]');
  await match.locator("summary").click();
  await expect(match.getByText(/命中 stdout 第 \d+ 行/)).toBeVisible();
  await expect(match.getByText(/检查时的进程状态/)).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("subproject-output-evidence.png") });
  await page.keyboard.press("Escape");
  const edited = page.getByRole("region", { name: "最近编辑的文件" });
  await edited.getByRole("button", { name: "撤销修改", exact: true }).click();
  const undo = page.getByRole("alertdialog");
  await undo.getByRole("button", { name: "撤销 2 个文件", exact: true }).click();
  // The original names can be briefly absent while undo publishes the replacements.
  await expect(edited.getByText("已撤销 2 个", { exact: true })).toBeVisible();
  for (const name of files) {
    expect(readFileSync(join(directory, name), "utf8")).toBe("before\n");
    expect(readFileSync(join(other, name), "utf8")).toBe("before\n");
  }
  expect(errors).toEqual([]);
});

test("undo and redo cover tool edits while terminal observations and later manual edits stay out", async ({ page, app }) => {
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 1440, height: 1000 });
  const grant = await setup(page, app, true, "full");
  mkdirSync(join(app.folder, "src"));
  writeFileSync(join(app.folder, "src", "theme.ts"), "export const theme = { radius: 4 };\n");
  writeFileSync(join(app.folder, "old-draft.txt"), "旧草稿\n");
  const chat = (await browserApi(page, "/api/conversations", "POST", { title: "撤销修改" })).body.data;
  await browserApi(page, `/api/conversations/${chat.id}`, "PATCH", { workspaceGrantId: grant.id });
  await page.goto(`${app.origin}/chat?conversationId=${chat.id}`);
  await trackChatStreams(page);
  await page.getByPlaceholder(/输入你的问题/).fill("用文件工具整理个人资料卡片，并通过终端移除旧草稿。");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await waitForChatStream(page);
  const files = page.getByRole("region", { name: "文件改动", exact: true });
  await expect(files.getByText("新增 2 个 · 修改 1 个 · 删除 1 个", { exact: true })).toHaveCount(1);
  const notices = page.getByRole("region", { name: "通知", exact: true });
  const themeAfter = readFileSync(join(app.folder, "src", "theme.ts"), "utf8");
  // The user edits one of the created files afterwards: undo must not discard that.
  writeFileSync(join(app.folder, "README.md"), "我自己改过的说明\n");

  // A response from a cancelled preview must not change a second
  // selection, close the new dialog or cause a write.
  const undoButton = files.getByRole("button", { name: "撤销修改", exact: true });
  const previewDialog = page.getByRole("alertdialog");
  for (const success of [true, false]) {
    let started!: () => void;
    const startedPromise = new Promise<void>(resolve => { started = resolve; });
    let release!: () => void;
    const releasePromise = new Promise<void>(resolve => { release = resolve; });
    let finish!: () => void;
    const finishPromise = new Promise<void>(resolve => { finish = resolve; });
    const url = "**/api/conversations/*/undo";
    await page.route(url, async route => {
      expect(route.request().postDataJSON().action).toBe("preview");
      started();
      await releasePromise;
      await route.fulfill(success ? { json: { data: { files: [] } } } : { status: 409, json: { error: { message: "obsolete preview" } } });
      finish();
    }, { times: 1 });
    await undoButton.click();
    await startedPromise;
    const cancel = previewDialog.getByRole("button", { name: "取消", exact: true });
    await expect(previewDialog.locator("li")).not.toHaveCount(0);
    const size = await previewDialog.locator("li").count();
    const exit = await cancel.evaluate(button => {
      const content = button.closest('[role="alertdialog"]')!;
      (button as HTMLButtonElement).click();
      return new Promise(resolve => requestAnimationFrame(() => resolve(content.isConnected
        ? { rows: content.querySelectorAll("li").length, disabled: content.querySelector("button:last-child:disabled") !== null }
        : null)));
    });
    if (exit) expect(exit).toEqual({ rows: size, disabled: true });
    await expect(previewDialog).toHaveCount(0);
    await undoButton.click();
    const theme = previewDialog.getByRole("checkbox", { name: "src/theme.ts", exact: true });
    await theme.click();
    release();
    await finishPromise;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(theme).not.toBeChecked();
    await expect(previewDialog.getByRole("button", { name: "撤销 1 个文件", exact: true })).toBeEnabled();
    await cancel.click();
    await expect(previewDialog).toHaveCount(0);
    await expect(files).not.toContainText("obsolete preview");
    expect(readFileSync(join(app.folder, "src", "theme.ts"), "utf8")).toBe(themeAfter);
  }

  // Several files: a list first, checked against the files as they are now.
  await files.getByRole("button", { name: "撤销修改", exact: true }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("撤销这次回答的文件修改");
  const confirm = dialog.getByRole("button", { name: "撤销 2 个文件", exact: true });
  await expect(confirm).toBeEnabled();
  await expect(dialog.getByText("old-draft.txt", { exact: true })).toHaveCount(0);
  await expect(dialog).toContainText("之后被改动过，不撤销");
  await expect(dialog.getByRole("checkbox", { name: "README.md", exact: true })).toBeDisabled();
  await dialog.getByRole("checkbox", { name: "src/theme.ts", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "撤销 1 个文件", exact: true })).toBeEnabled();
  await page.screenshot({ path: join(tmpdir(), "ria-undo-dialog.png"), animations: "disabled" });
  // Nothing changes until it is confirmed.
  expect(existsSync(join(app.folder, "old-draft.txt"))).toBe(false);
  await dialog.getByRole("button", { name: "撤销 1 个文件", exact: true }).click();
  await expect(notices).toContainText("已撤销 profile-card.tsx 的修改");
  expect(existsSync(join(app.folder, "old-draft.txt"))).toBe(false);
  expect(existsSync(join(app.folder, "src", "components", "profile-card.tsx"))).toBe(false);
  expect(readFileSync(join(app.folder, "README.md"), "utf8")).toBe("我自己改过的说明\n");
  expect(readFileSync(join(app.folder, "src", "theme.ts"), "utf8")).toBe(themeAfter);
  await expect(files.getByText("已撤销 1 个", { exact: true })).toBeVisible();
  await expect(files.getByRole("button", { name: "打开文件 src/components/profile-card.tsx", exact: true })).toContainText("已撤销");

  // The toast takes it back.
  await notices.getByRole("button", { name: "重做", exact: true }).click();
  await expect(notices).toContainText("已重做 profile-card.tsx 的修改");
  expect(existsSync(join(app.folder, "old-draft.txt"))).toBe(false);
  expect(existsSync(join(app.folder, "src", "components", "profile-card.tsx"))).toBe(true);
  await expect(files.getByText("已撤销 1 个", { exact: true })).toHaveCount(0);

  // One file at a time from its row, at once: it can be redone, so nothing is asked.
  await files.getByRole("button", { name: "src/theme.ts 的更多操作", exact: true }).click();
  await page.getByRole("menuitem", { name: "撤销此文件", exact: true }).click();
  await expect(notices).toContainText("已撤销 theme.ts 的修改");
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  expect(readFileSync(join(app.folder, "src", "theme.ts"), "utf8")).toBe("export const theme = { radius: 4 };\n");
  await expect(files.getByRole("button", { name: "打开文件 src/theme.ts", exact: true })).toContainText("已恢复到这次回答之前");
  await page.screenshot({ path: join(tmpdir(), "ria-undo-changes.png"), animations: "disabled" });
  // A file changed since is left as it is, and its row says why.
  await files.getByRole("button", { name: "README.md 的更多操作", exact: true }).click();
  await page.getByRole("menuitem", { name: "撤销此文件", exact: true }).click();
  await expect(files.getByText("之后被改动过，不撤销", { exact: true })).toBeVisible();
  expect(readFileSync(join(app.folder, "README.md"), "utf8")).toBe("我自己改过的说明\n");
  // Redo from the row brings the change back; the state survives a reload.
  await files.getByRole("button", { name: "src/theme.ts 的更多操作", exact: true }).click();
  await page.getByRole("menuitem", { name: "重做此文件", exact: true }).click();
  await expect(notices).toContainText("已重做 theme.ts 的修改");
  expect(readFileSync(join(app.folder, "src", "theme.ts"), "utf8")).toBe(themeAfter);
  await files.getByRole("button", { name: "src/theme.ts 的更多操作", exact: true }).click();
  await page.getByRole("menuitem", { name: "撤销此文件", exact: true }).click();
  // An earlier undo can still have a toast. Wait for this operation to change the row before reloading.
  const theme = files.getByRole("button", { name: "打开文件 src/theme.ts", exact: true });
  await expect(theme).toContainText("已撤销");
  await page.reload();
  await expect(theme).toContainText("已撤销");
  expect(readFileSync(join(app.folder, "src", "theme.ts"), "utf8")).toBe("export const theme = { radius: 4 };\n");
  expect(errors).toEqual([]);
});

test("rejection executes nothing and a long command exposes live output and can be stopped", async ({ page, app }) => {
  const grant = await setup(page, app);
  await ask(page, app, grant.id);
  await page.getByRole("button", { name: "拒绝", exact: true }).click();
  await expect(page.getByRole("button", { name: "批准", exact: true })).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "执行记录", exact: true })).toBeHidden();
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeVisible();
  expect(existsSync(join(app.folder, "terminal-proof.txt"))).toBe(false);
  const chat = await ask(page, app, grant.id, true);
  await page.getByRole("button", { name: "批准", exact: true }).click();
  await openExecutionDetails(page);
  await expect(page.getByLabel("终端输出", { exact: true })).toContainText("terminal-ready-你好");
  await expect(page.getByRole("button", { name: "停止命令", exact: true })).toBeVisible();
  await page.screenshot({ path: join(tmpdir(), "ria-terminal-running.png"), animations: "disabled" });
  await page.getByRole("button", { name: "停止命令", exact: true }).click();
  await expectStopped(page);
  await expect(page.getByRole("button", { name: "停止命令", exact: true })).toHaveCount(0);
  await expect.poll(async () => (await browserData(page, `/api/conversations/${chat.id}/messages`)).some(message => message.content.includes('"status":"stopped"'))).toBe(true);
  expect(readFileSync(join(app.folder, "terminal-proof.txt"), "utf8")).toBe("once");
});

test("interactive terminal input survives a page reload and closes with EOF", async ({ page, app }) => {
  const grant = await setup(page, app, false, "full");
  const chat = (await browserApi(page, "/api/conversations", "POST", { title: "交互终端" })).body.data;
  await browserApi(page, `/api/conversations/${chat.id}`, "PATCH", { workspaceGrantId: grant.id });
  await page.goto(`${app.origin}/chat?conversationId=${chat.id}`);
  await page.getByPlaceholder(/输入你的问题/).fill(`OFFLINE_TERMINAL_COMMAND GRANT_ID=${grant.id} TERMINAL_INTERACTIVE`);
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeVisible();
  const dialog = await openExecutionDetails(page);
  const output = dialog.getByLabel("终端输出", { exact: true });
  await expect(output).toContainText("terminal-ready-你好");
  await page.reload();
  await openExecutionDetails(page);
  const line = dialog.getByRole("textbox", { name: "终端输入" });
  await line.fill("local-only-answer");
  await line.press("Enter");
  await expect(output).toContainText("received");
  await dialog.getByRole("button", { name: "关闭输入" }).click();
  await expect(output).toContainText("finished");
  await expect(line).toHaveCount(0);
  expect(JSON.stringify(await storedTerminalTools(page, chat.id))).not.toContain("local-only-answer");
  expect(readFileSync(join(app.folder, "terminal-proof.txt"), "utf8")).toBe("once");
});

test("a background command keeps running after the answer, stays live in its card and can be stopped there", async ({ page, app }) => {
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  const grant = await setup(page, app, false, "full");
  const chat = (await browserApi(page, "/api/conversations", "POST", { title: "后台终端" })).body.data;
  await browserApi(page, `/api/conversations/${chat.id}`, "PATCH", { workspaceGrantId: grant.id });
  await page.goto(`${app.origin}/chat?conversationId=${chat.id}`);
  await page.getByPlaceholder(/输入你的问题/).fill(`OFFLINE_TERMINAL_COMMAND GRANT_ID=${grant.id} TERMINAL_STOP TERMINAL_BACKGROUND`);
  await page.getByRole("button", { name: "发送", exact: true }).click();
  // The answer ends while the 30-second command is still going.
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeVisible();
  const dialog = await openExecutionDetails(page);
  const terminal = dialog.getByRole("region", { name: "终端命令" }).or(dialog.locator("section[aria-label='终端命令']")).first();
  await expect(terminal).toContainText("后台运行");
  // The call returned while the command kept going, and says so rather than "finished".
  await expect(dialog.locator("details.execution-disclosure summary").first()).toContainText("已在后台启动");
  await expect(dialog.getByLabel("终端输出", { exact: true })).toContainText("terminal-ready-你好");
  await expect(dialog.getByRole("button", { name: "停止命令", exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "停止命令", exact: true }).click();
  await expect(terminal.getByText("已停止", { exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "停止命令", exact: true })).toHaveCount(0);
  expect(readFileSync(join(app.folder, "terminal-proof.txt"), "utf8")).toBe("once");
  expect(errors).toEqual([]);
});

test("a reply's file-change card says when its count is incomplete, and never reads as zero changes", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  const chat = (await browserApi(page, "/api/conversations", "POST", { title: "变更统计" })).body.data;
  const change = { path: "notes.txt", kind: "modified", before: { bytes: 4, lines: 1 }, after: { bytes: 9, lines: 2 } };
  const states = [
    { name: "complete-none", fileChanges: { complete: true, files: [] } },
    { name: "complete-some", fileChanges: { complete: true, files: [change] } },
    { name: "incomplete-none", fileChanges: { complete: false, files: [] } },
    { name: "incomplete-some", fileChanges: { complete: false, files: [{ ...change, path: "draft.md" }] } },
  ];
  for (const [index, state] of states.entries()) {
    await browserApi(page, `/api/conversations/${chat.id}/messages`, "POST", { role: "user", content: `统计 ${state.name}` });
    const output = { id: `session-${index}`, grantId: "grant-fixture", command: "echo", cwd: app.folder, shell: "powershell", status: "completed", stdout: "", stderr: "", exitCode: 0, truncated: false,
      startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), fileChanges: state.fileChanges };
    const content = encodePersistedAssistantToolMessage({ type: "assistant-tool-message", text: `完成 ${state.name}`, tools: [{ toolName: "runTerminalCommand", toolCallId: `call-${index}`, state: "output-available", input: { grantId: "grant-fixture", command: "echo" }, output }] });
    expect((await browserApi(page, `/api/conversations/${chat.id}/messages`, "POST", { role: "assistant", content })).status).toBe(201);
  }
  await page.goto(`${app.origin}/chat?conversationId=${chat.id}`);
  const answer = (name: string) => page.locator('[data-message-role="assistant"]').filter({ hasText: `完成 ${name}` });
  await expect(answer("incomplete-some")).toBeVisible();
  const card = (name: string) => answer(name).getByRole("region", { name: "文件改动", exact: true });
  // Complete, nothing changed: no card at all.
  await expect(card("complete-none")).toHaveCount(0);
  await expect(answer("complete-none")).not.toContainText("文件变更统计不完整");
  // Complete with a change: the file, and no note.
  await expect(card("complete-some")).toContainText("notes.txt");
  await expect(card("complete-some")).not.toContainText("文件变更统计不完整");
  // Incomplete, nothing confirmed: only the note, no list and no 0.
  await expect(card("incomplete-none")).toHaveCount(0);
  await expect(answer("incomplete-none").getByRole("status").filter({ hasText: "文件变更统计不完整" })).toBeVisible();
  // Incomplete, with a confirmed change: the change is listed, and the note says the count is incomplete.
  await expect(card("incomplete-some")).toContainText("draft.md");
  await expect(card("incomplete-some")).toContainText("文件变更统计不完整");
});
