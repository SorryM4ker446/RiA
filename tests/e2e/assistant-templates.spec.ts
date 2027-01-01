import { openExecutionDetails } from "../helpers/execution-records";
import { useLightTheme } from "../helpers/theme";
import { test as base, expect, type Page } from "@playwright/test";
import { chatTitle, openChatMenu, closeChatMenu, chooseTemplate } from "../helpers/chat-header";
import { openRecentConversations } from "../helpers/conversations";
import { openDocumentImport, previewImportButton } from "../helpers/knowledge";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startStandaloneServer } from "../helpers/standalone-server";
import { openWorkspace } from "../helpers/workspace-entry";
import { configureOfflineModels } from "../helpers/model-fixture";
import { browserApi, browserData } from "../helpers/browser-api";
import { acceptConfirm } from "../helpers/confirm";
import { chooseRowAction } from "../helpers/row-menu";
import { toasts } from "../helpers/toast";

const test = base.extend<{ app: Awaited<ReturnType<typeof startStandaloneServer>> }>({
  app: async ({}, runTest) => { const app = await startStandaloneServer({ modelFixture: true }); try { await runTest(app); } finally { await app.close(); } },
});

async function expectSnapshotDetails(page: Page, revision: number, toolCount: number) {
  await expect(page.locator(".chat-header").getByText(/快照|个工具/)).toHaveCount(0);
  const trigger = page.locator(".chat-title");
  await (await openChatMenu(page)).getByRole("menuitem", { name: "模板详情", exact: true }).click();
  const details = page.getByRole("dialog", { name: /^模板详情/ });
  await expect(details.locator("dl > div").filter({ has: page.getByText("快照版本", { exact: true }) })).toContainText(`v${revision}`);
  await expect(details.getByText(`${toolCount} 个工具`, { exact: true })).toBeVisible();
  await details.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(details).toBeHidden();
  await expect(trigger).toBeFocused();
}

test("topics set without the tool that reads them say so, and the tool can be turned on from there", async ({ page, app }) => {
  await openWorkspace(page, app.origin); await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  await page.goto(`${app.origin}/assistants`);
  await page.getByRole("button", { name: "新建模板", exact: true }).click();
  const hint = page.getByText("这个模板没有启用“知识检索”，模型用不到这些主题。");
  await expect(hint, "nothing to say before a topic is named").toHaveCount(0);
  await page.getByLabel("主题（每行一个，留空为全部）").fill("财务");
  await expect(hint).toBeVisible();
  await page.getByRole("button", { name: "启用知识检索", exact: true }).click();
  await expect(hint).toHaveCount(0);
  await expect(page.getByRole("button", { name: "启用知识检索", exact: true })).toHaveCount(0);
  await page.getByLabel("模板名称", { exact: true }).fill("财务检索助理");
  await page.getByLabel("助理指令").fill("回答财务问题。");
  const saved = page.waitForResponse(response => new URL(response.url()).pathname === "/api/assistants" && response.request().method() === "POST");
  await page.getByRole("button", { name: "保存模板", exact: true }).click();
  const body = await (await saved).json();
  expect(body.data.config.tools).toContain("searchKnowledge");
});

test("a template can save workspace reading without enabling terminal commands or edits", async ({ page, app }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await openWorkspace(page, app.origin);
  await page.goto(`${app.origin}/assistants`);
  await page.getByRole("button", { name: "新建模板", exact: true }).click();
  await page.getByLabel("模板名称", { exact: true }).fill("工作区只读助理");
  await page.getByLabel("助理指令", { exact: true }).fill("浏览和读取已授权目录中的文件。");
  const read = page.getByRole("checkbox", { name: "读取项目文件", exact: true });
  const edit = page.getByRole("checkbox", { name: "编辑项目文件", exact: true });
  const terminal = page.getByRole("checkbox", { name: "执行终端命令", exact: true });
  await read.check();
  await expect(edit).not.toBeChecked();
  await expect(terminal).not.toBeChecked();
  const saved = page.waitForResponse(response => new URL(response.url()).pathname === "/api/assistants" && response.request().method() === "POST");
  await page.getByRole("button", { name: "保存模板", exact: true }).click();
  const { data } = await (await saved).json();
  expect(data.config.tools).toEqual(["readProjectFile"]);
  await page.reload();
  await page.getByTestId(`assistant-template-${data.id}`).getByRole("button", { name: /更多操作/ }).click();
  await page.getByRole("menuitem", { name: "编辑", exact: true }).click();
  await expect(read).toBeChecked();
  await expect(edit).not.toBeChecked();
  await expect(terminal).not.toBeChecked();
  expect(errors).toEqual([]);
  await read.focus();
  await page.screenshot({ path: test.info().outputPath("workspace-read-template.png"), animations: "disabled" });
});

test("saving a template preserves a newer model refusal received while refreshing the list", async ({ page, app }) => {
  const modelId = "anthropic/claude-opus-4.6";
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: modelId }, ["chat"]);
  await page.goto(`${app.origin}/assistants`);
  await page.getByRole("button", { name: "新建模板", exact: true }).click();
  await page.getByLabel("模板名称", { exact: true }).fill("整理会议记录");
  await page.getByLabel("助理指令", { exact: true }).fill("汇总会议结论。");
  const selection = page.getByLabel("绑定聊天模型");
  await selection.click();
  await page.getByRole("option", { name: "Claude Opus Offline · openrouter", exact: true }).click();

  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let listReady = false, denied = false;
  await page.route("**/api/assistants", async route => {
    if (route.request().method() !== "GET" || listReady) return route.continue();
    const response = await route.fetch();
    listReady = true;
    await gate;
    await route.fulfill({ response });
  });
  await page.route("**/api/models", async route => {
    const rejected = denied;
    const response = await route.fetch();
    const json = await response.json();
    if (rejected) json.data.library.find((row: { modelId: string }) => row.modelId === modelId).accessDenied = { chat: "model" };
    await route.fulfill({ response, json });
  });
  const refreshModels = () => page.evaluate(() => window.dispatchEvent(new Event("ria:model-preferences-changed")));
  const saved = page.waitForResponse(response => response.url().endsWith("/api/assistants") && response.request().method() === "POST");
  try {
    await page.getByRole("button", { name: "保存模板", exact: true }).click();
    await expect.poll(() => listReady).toBe(true);
    denied = true;
    await refreshModels();
    await expect(selection).toContainText("当前密钥无权使用");
  } finally { release(); }
  const { data } = await (await saved).json();
  const card = page.getByTestId(`assistant-template-${data.id}`);
  await expect(card).toContainText("整理会议记录");
  await chooseRowAction(page, card, "编辑");
  await expect(selection).toContainText("当前密钥无权使用");
  await selection.click();
  await expect(page.getByRole("option", { name: /Claude Opus Offline.*当前密钥无权使用/ })).toBeDisabled();
  await page.keyboard.press("Escape");
  denied = false;
  await refreshModels();
  await expect(selection).toHaveText("Claude Opus Offline · openrouter");
});

test("template editing, copying and deletion preserve conversation snapshots across service restart", { tag: "@integration" }, async ({ page, app }) => {
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  const consoleErrors: string[] = []; page.on("console", message => { if (message.type() === "error") consoleErrors.push(message.text()); });
  await openWorkspace(page, app.origin); await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  await page.goto(`${app.origin}/assistants`);
  await expect(page.getByTestId("assistant-template-builtin_writing")).toBeVisible();
  await expect(page.getByLabel("模板名称", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "新建模板", exact: true }).click();
  await page.getByLabel("模板名称", { exact: true }).fill("财务测试助理");
  await page.getByLabel("助理指令", { exact: true }).fill("Keep original financial evidence. ASSISTANT_SNAPSHOT_V1");
  await page.getByLabel("主题（每行一个，留空为全部）").fill("财务");
  await expect(page.getByText("这个模板没有启用“知识检索”，模型用不到这些主题。"), "topics do nothing without the tool that reads them").toBeVisible();
  await page.getByLabel("使用长期记忆").uncheck();
  await page.getByLabel("绑定聊天模型").click(); await page.getByRole("option", { name: "Claude Opus Offline · openrouter", exact: true }).click();
  await page.getByRole("button", { name: "保存模板", exact: true }).click();
  await expect(toasts(page)).toContainText("模板已保存");
  const saved = (await browserData(page, "/api/assistants")).find(item => item.config.name === "财务测试助理");
  const card = page.getByTestId(`assistant-template-${saved.id}`);
  await card.getByRole("button", { name: "使用模板新建会话" }).click();
  await expect(page.locator(".chat-header-meta")).toHaveText("财务测试助理");
  await expectSnapshotDetails(page, 1, 0);
  await expect(page.getByLabel("选择模型")).toBeDisabled();
  const chat = (await browserData(page, "/api/conversations"))[0]; expect(chat.ephemeral).toBe(true); expect(chat.documentScope).toBe("财务");
  await page.getByPlaceholder(/输入你的问题/).fill("Explain the working rules"); await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.locator("article").last()).not.toContainText("检索诊断");
  const executionDetails = await openExecutionDetails(page);
  await executionDetails.getByRole("button", { name: "关闭", exact: true }).click();
  await expect.poll(() => JSON.stringify(app.providerCalls.filter(call => call.stream).at(-1)?.messages) ?? "").toContain("ASSISTANT_SNAPSHOT_V1");
  await page.goto(`${app.origin}/assistants`); await card.getByRole("button", { name: /更多操作/ }).click(); await page.getByRole("menuitem", { name: "编辑", exact: true }).click();
  await page.getByLabel("助理指令", { exact: true }).fill("ASSISTANT_SNAPSHOT_V2");
  await page.getByRole("button", { name: "保存模板", exact: true }).click(); await expect(toasts(page)).toContainText("模板已保存");
  await page.goto(`${app.origin}/chat`); await expectSnapshotDetails(page, 1, 0);
  await expect(page.getByRole("button", { name: "更新为最新模板", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "更新为最新模板" }).click(); await expectSnapshotDetails(page, 2, 0);
  // Off the app while the service restarts: the page keeps a connection open to it, and a reset one logs an error.
  { const here = page.url(); await page.goto("about:blank"); await app.restart(); await page.goto(here); } await expectSnapshotDetails(page, 2, 0);
  await page.goto(`${app.origin}/assistants`); await card.getByRole("button", { name: /更多操作/ }).click(); await page.getByRole("menuitem", { name: "创建副本", exact: true }).click();
  await expect(page.getByLabel("模板名称", { exact: true })).toHaveValue("财务测试助理 副本");
  await page.getByRole("button", { name: "保存模板", exact: true }).click(); await expect(toasts(page)).toContainText("模板已保存");
  const dir = join(tmpdir(), "ria-assistant-qa"); await mkdir(dir, { recursive: true });
  await page.locator(".workspace-content").evaluate(node => node.scrollTo(0, 0));
  await page.screenshot({ path: join(dir, "desktop.png"), fullPage: true, animations: "disabled" });
  await page.setViewportSize({ width: 390, height: 844 }); expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: join(dir, "mobile.png"), fullPage: true, animations: "disabled" }); await page.setViewportSize({ width: 1280, height: 900 });
  await card.getByRole("button", { name: /更多操作/ }).click();
  await page.getByRole("menuitem", { name: "删除", exact: true }).click(); await acceptConfirm(page);
  await expect(toasts(page)).toContainText("模板已删除"); await page.goto(`${app.origin}/chat`);
  await expect(page.locator(".chat-header-meta")).toHaveText("财务测试助理"); await expectSnapshotDetails(page, 2, 0);
  const restored = (await browserApi(page, `/api/conversations/${chat.id}`)).body.data; expect(restored.assistantConfig.instructions).toBe("ASSISTANT_SNAPSHOT_V2");
  expect(consoleErrors).toEqual([]);
  const denied = await browserApi(page, "/api/tools/run", "POST", { chatId: chat.id, tool: "createTask", input: { title: "Denied by template", prompt: "x", cron: "0 9 * * *", timeZone: "UTC" } }); expect(denied.status).toBe(400);
  await chooseTemplate(page, "通用助理"); await expect(page.getByLabel("选择模型")).toBeEnabled();
  await expect((await openChatMenu(page)).getByRole("menuitem", { name: "模板详情", exact: true })).toHaveCount(0);
  await closeChatMenu(page);
  expect(errors).toEqual([]);
});

test("template details keep snapshot metadata out of the chat header and use accessible responsive sheet transitions", async ({ page, app }) => {
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  await page.goto(`${app.origin}/assistants`);
  const created = await browserApi(page, "/api/conversations", "POST", { title: "模板详情样式", assistantTemplateId: "builtin_research" });
  expect(created.status).toBe(201);
  await page.goto(`${app.origin}/chat?conversationId=${created.body.data.id}`);
  await expect(page.locator(".chat-header").getByText(/快照|个工具/)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "更新为最新模板", exact: true })).toHaveCount(0);
  const menu = await openChatMenu(page);
  await expect(menu.getByRole("menuitem", { name: "管理模板", exact: true })).toHaveAttribute("href", "/assistants");
  const trigger = page.locator(".chat-title");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await menu.getByRole("menuitem", { name: "模板详情", exact: true }).click();
  const details = page.getByRole("dialog", { name: "模板详情 · 资料研究助理", exact: true });
  await expect(details).toBeVisible();
  await expect(details.getByText("6 个工具", { exact: true })).toBeVisible();
  await expect(details).toHaveCSS("animation-name", "sheet-in");
  await expect(details.getByRole("textbox")).toHaveCount(0);
  const dir = join(tmpdir(), "ria-template-details-qa"); await mkdir(dir, { recursive: true });
  await page.screenshot({ path: join(dir, "desktop-dark.png"), animations: "disabled" });
  await page.keyboard.press("Escape"); await expect(details).toBeHidden(); await expect(trigger).toBeFocused();
  await useLightTheme(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await (await openChatMenu(page)).getByRole("menuitem", { name: "模板详情", exact: true }).click();
  await expect(details).toBeVisible(); await expect(details).toHaveCSS("animation-name", "none");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: join(dir, "mobile-light.png"), animations: "disabled" });
  await details.getByRole("button", { name: "关闭", exact: true }).click(); await expect(trigger).toBeFocused();
  expect(errors).toEqual([]);
});

test("template instructions copy to the clipboard while creating a copy opens an independent editor", async ({ page, app }) => {
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  await openWorkspace(page, app.origin);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: app.origin });
  await page.goto(`${app.origin}/assistants`);
  const card = page.getByTestId("assistant-template-builtin_coding");
  const templates = await browserData(page, "/api/assistants");
  const original = templates.find(item => item.id === "builtin_coding");
  await chooseRowAction(page, card, "复制助理指令");
  await expect(toasts(page)).toContainText("已复制");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(original.config.instructions);
  await expect(page.getByRole("dialog", { name: "新建自定义模板" })).toHaveCount(0);
  expect((await browserData(page, "/api/assistants")).length).toBe(templates.length);
  await page.evaluate(() => { navigator.clipboard.writeText = async () => { throw new DOMException("Denied", "NotAllowedError"); }; });
  await chooseRowAction(page, card, "复制助理指令");
  await expect(page.locator("main").getByRole("alert")).toContainText("无法写入剪贴板");
  const more = card.getByRole("button", { name: /更多操作/ });
  await more.click(); await page.getByRole("menuitem", { name: "创建副本" }).click();
  const drawer = page.getByRole("dialog", { name: "新建自定义模板" });
  await expect(drawer).toBeVisible();
  await expect(drawer.getByLabel("模板名称", { exact: true })).toHaveValue("代码助理 副本");
  await expect(drawer.getByLabel("助理指令", { exact: true })).toHaveValue(original.config.instructions);
  // The form is taller than the window: it scrolls inside the dialog, and the actions stay under it rather than over it.
  expect(await drawer.evaluate(dialog => {
    const body = dialog.querySelector(".dialog-body")!.getBoundingClientRect(), footer = dialog.querySelector(".dialog-footer")!.getBoundingClientRect();
    const scroller = dialog.querySelector(".dialog-body")!;
    return { scrolls: scroller.scrollHeight > scroller.clientHeight, clear: body.bottom <= footer.top, inside: footer.bottom <= dialog.getBoundingClientRect().bottom };
  })).toEqual({ scrolls: true, clear: true, inside: true });
  // Every search uses one default; a template has no retrieval settings of its own.
  await expect(drawer.getByText("检索策略", { exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape"); await expect(drawer).toBeHidden(); await expect(more).toBeFocused();
  const desktopDir = join(tmpdir(), "ria-template-management-qa"); await mkdir(desktopDir, { recursive: true });
  await page.screenshot({ path: join(desktopDir, "templates-dark.png"), animations: "disabled" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "新建模板", exact: true }).click();
  await expect(drawer).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await drawer.getByLabel("助理指令", { exact: true }).fill("移动窗口中保留的指令");
  const dir = join(tmpdir(), "ria-assistant-qa"); await mkdir(dir, { recursive: true });
  await page.screenshot({ path: join(dir, "editor-mobile.png"), animations: "disabled" });
  // Once something was written, closing asks first; keeping the form keeps what was written.
  await page.keyboard.press("Escape");
  const discard = page.getByRole("alertdialog", { name: "放弃未保存的更改？", exact: true });
  await discard.getByRole("button", { name: "取消", exact: true }).click();
  await expect(drawer.getByLabel("助理指令", { exact: true })).toHaveValue("移动窗口中保留的指令");
  await drawer.getByRole("button", { name: "取消", exact: true }).click();
  await discard.getByRole("button", { name: "放弃更改", exact: true }).click();
  await expect(drawer).toBeHidden();
  await expect(page.getByRole("button", { name: "新建模板", exact: true })).toBeFocused();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.getByRole("button", { name: "新建模板", exact: true }).click();
  await expect(drawer).toHaveCSS("animation-name", "none");
  expect(errors).toEqual([]);
});

test("a delayed template creation keeps later chat selections after returning to templates", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  await browserApi(page, "/api/conversations", "POST", { title: "第一次选择" });
  const chosen = (await browserApi(page, "/api/conversations", "POST", { title: "最终选择" })).body.data;
  await page.goto(`${app.origin}/assistants`);
  const sidebar = await openRecentConversations(page);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/conversations", async route => {
    if (route.request().method() === "POST") await gate;
    await route.continue();
  });
  const created = page.waitForResponse(response => response.url().endsWith("/api/conversations") && response.request().method() === "POST");
  const card = page.getByTestId("assistant-template-builtin_knowledge");
  try {
    const create = card.getByRole("button", { name: "使用模板新建会话" });
    await create.click();
    await expect(create).toBeDisabled();
    for (const title of ["第一次选择", "最终选择"]) {
      await sidebar.getByRole("button", { name: title, exact: true }).click();
      await expect(chatTitle(page)).toHaveText(title);
    }
    await page.getByRole("link", { name: "助理模板", exact: true }).click();
    await expect(card).toBeVisible();
  } finally { release(); }
  expect((await created).status()).toBe(201);
  await expect(sidebar.locator(".sidebar-chat-open").filter({ hasText: "知识问答助理" })).toBeVisible();
  await expect(page).toHaveURL(`${app.origin}/assistants`);
  expect(await page.evaluate(() => localStorage.getItem("chat:last-active-id"))).toBe(chosen.id);
});

test("switching templates refreshes the default title immediately and persists independently named titles", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  await page.goto(`${app.origin}/assistants`);
  await page.getByTestId("assistant-template-builtin_knowledge").getByRole("button", { name: "使用模板新建会话" }).click();
  const title = chatTitle(page);
  await expect(title).toHaveText("知识问答助理");
  await chooseTemplate(page, "写作助理");
  await expect(title).toHaveText("写作助理");
  await page.reload(); await expect(title).toHaveText("写作助理");
  const chat = (await browserData(page, "/api/conversations"))[0];
  await browserApi(page, `/api/conversations/${chat.id}`, "PATCH", { title: "自定义工作记录" });
  await page.reload(); await expect(title).toHaveText("自定义工作记录");
  await chooseTemplate(page, "代码助理");
  await expect(page.locator(".chat-header-meta")).toHaveText("代码助理");
  await expect(title).toHaveText("自定义工作记录");
  { const here = page.url(); await page.goto("about:blank"); await app.restart(); await page.goto(here); } await expect(title).toHaveText("自定义工作记录");
  expect(app.providerCalls).toHaveLength(0);
});

test("knowledge evaluation exposes real adapter results, citations and an exportable report", { tag: "@integration" }, async ({ page, app }) => {
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  const consoleErrors: string[] = []; page.on("console", message => { if (message.type() === "error") consoleErrors.push(message.text()); });
  await openWorkspace(page, app.origin); await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6", embedding: "openai/text-embedding-3-small" });
  await page.goto(`${app.origin}/knowledge?view=documents`);
  await openDocumentImport(page);
  await page.getByLabel("所属主题（可选）").fill("财务");
  await page.getByLabel("选择知识文档").setInputFiles({ name: "差旅规程.md", mimeType: "text/markdown", buffer: Buffer.from("# 差旅规程\n\n公务出行的开支需要保留税务票据，回程后的十个工作日内提交费用核销申请。\n\n超过期限需要主管提供书面说明。") });
  await previewImportButton(page).click(); await expect(page.getByRole("button", { name: "确认保存文档", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "确认保存文档", exact: true }).click();
  await expect.poll(async () => (await browserData(page, "/api/documents"))[0]?.semantic?.indexed).toBeGreaterThan(0);
  await page.getByTestId("index-maintenance").locator(":scope > summary").click();
  await page.getByText("检索质量评测", { exact: true }).click();
  await page.getByLabel("评测问题 JSON（最多 12 个）").fill(JSON.stringify([{ question: "出门办事的钱怎样领回来", collections: ["财务"], expectedFilenames: ["差旅规程.md"], requiredFacts: ["十个工作日", "书面说明"], expectations: [{ kind: "exception", statement: "逾期须主管提供书面说明。" }], answerable: true }, { question: "木星表面温度", answerable: false }]));
  await expect(page.getByLabel("模型语义评审（额外调用聊天模型）")).toBeDisabled();
  await page.getByLabel("同时生成回答（调用已配置聊天模型）").check();
  await page.getByLabel("模型语义评审（额外调用聊天模型）").check();
  await page.getByLabel("同时生成回答（调用已配置聊天模型）").uncheck();
  await expect(page.getByLabel("模型语义评审（额外调用聊天模型）")).not.toBeChecked();
  await page.getByLabel("同时生成回答（调用已配置聊天模型）").check();
  await page.getByLabel("模型语义评审（额外调用聊天模型）").check();
  const response = page.waitForResponse(response => response.url().endsWith("/api/documents/evaluate"));
  await page.getByRole("button", { name: "运行评测", exact: true }).click(); await acceptConfirm(page, "评审费用"); const result = await response; expect(result.ok(), await result.text()).toBe(true);
  const report = (await result.json()).data; expect(report.cases[0].documentRecall).toBe(1); expect(report.cases[0].evidenceFactCoverage).toBe(1); expect(report.cases[0].answerFactCoverage).toBe(1); expect(report.cases[0].citedSources).toBeGreaterThan(0);
  expect(report.cases[1].sources).toEqual([]); expect(report.cases[0].responseModelId).toBeTruthy();
  expect(report.judgedAnswers).toBe(true); expect(report.cases[0].quality.status).toBe("complete"); expect(report.cases[1].quality.checks.find(check => check.id === "answerability").verdict).toBe("pass");
  await expect(page.getByTestId("quality-assessment").first()).toContainText("事实：通过");
  await expect(page.getByTestId("quality-assessment").first()).toContainText("例外：通过");
  await expect(page.getByTestId("quality-assessment").first()).toContainText("证据摘录");
  await expect(page.getByText(/评测完成：2\/2/)).toBeVisible(); await expect(page.getByRole("link", { name: "下载评测报告" })).toBeVisible();
  const dir = join(tmpdir(), "ria-retrieval-evaluation-qa"); await mkdir(dir, { recursive: true }); await page.screenshot({ path: join(dir, "desktop.png"), fullPage: true, animations: "disabled" });
  await page.setViewportSize({ width: 390, height: 844 }); expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true); await page.screenshot({ path: join(dir, "mobile.png"), fullPage: true, animations: "disabled" });
  await page.getByTestId("quality-assessment").first().getByText("证据支持：通过", { exact: true }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(dir, "mobile-results.png"), fullPage: true, animations: "disabled" });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByTestId("quality-assessment").first().getByText("证据支持：通过", { exact: true }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(dir, "desktop-results.png"), fullPage: true, animations: "disabled" });
  await page.getByLabel("评测问题 JSON（最多 12 个）").fill(JSON.stringify([{ question: "出门办事的钱怎样领回来", requiredFacts: ["十个工作日"], expectations: [{ kind: "fact", statement: "OFFLINE_REVIEW_INVALID_JSON" }] }]));
  await page.getByRole("button", { name: "运行评测", exact: true }).click(); await acceptConfirm(page);
  await expect(page.getByTestId("quality-assessment")).toContainText("评审失败：UPSTREAM_FAILED");
  await expect(page.getByText(/语义评审完成 0\/1 · 失败 1/)).toBeVisible();
  await expect(page.getByText(/回答事实覆盖（字面）：100%/)).toBeVisible();
  expect(errors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test("evaluation template loading failures are visible and recover through explicit retry", { tag: "@integration" }, async ({ page, app }) => {
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  const consoleErrors: string[] = []; page.on("console", message => { if (message.type() === "error") consoleErrors.push(message.text()); });
  // Seed the document before mounting the page. Otherwise an initial template
  // request can still be pending and match the response waiter during reload.
  // The request context shares the access cookie from global setup.
  const upload = await page.request.post(`${app.origin}/api/documents`, {
    multipart: {
      collection: "评测",
      file: { name: "评测资料.md", mimeType: "text/markdown", buffer: Buffer.from("# 评测资料\n\n用于检索评测的内容。") },
    },
  });
  expect(upload.status()).toBe(201);
  await page.route("**/api/assistants", route => route.fulfill({ status: 200, contentType: "application/json", body: "null" }), { times: 1 });
  const failedTemplates = page.waitForResponse(response => response.url() === `${app.origin}/api/assistants`);
  await page.goto(`${app.origin}/knowledge?view=documents`); await page.getByTestId("index-maintenance").locator(":scope > summary").click(); await page.getByText("检索质量评测", { exact: true }).click();
  const failure = await failedTemplates;
  expect(failure.request().headers().referer).toBe(`${app.origin}/knowledge?view=documents`);
  expect(await failure.json()).toBeNull();
  await expect(page.getByRole("alert").filter({ hasText: "无法加载助理模板" })).toBeVisible();
  await page.getByRole("button", { name: "重试加载模板", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "无法加载助理模板" })).toHaveCount(0);
  await page.getByLabel("评测助理模板").click();
  await expect(page.getByRole("option")).toHaveCount(5);
  await page.keyboard.press("Escape");
  expect(errors).toEqual([]); expect(consoleErrors).toEqual([]);
});

test("default templates can be edited and deleted like any other, and deleted ones restored", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  await page.goto(`${app.origin}/assistants`);
  const writing = page.getByTestId("assistant-template-builtin_writing");
  await chooseRowAction(page, writing, "编辑");
  await page.getByLabel("模板名称", { exact: true }).fill("我的写作助理");
  await page.getByRole("button", { name: "保存模板", exact: true }).click();
  await expect(writing).toContainText("我的写作助理");

  const coding = page.getByTestId("assistant-template-builtin_coding");
  await expect(page.getByRole("button", { name: "恢复默认模板", exact: true })).toHaveCount(0);
  await chooseRowAction(page, coding, "删除"); await acceptConfirm(page);
  await expect(coding).toHaveCount(0);
  await page.getByRole("button", { name: "恢复默认模板", exact: true }).click();
  await expect(toasts(page)).toContainText("已恢复 1 个默认模板");
  await expect(coding).toContainText("代码助理");
  // The edited default stays as it was edited, and nothing is left to restore.
  await expect(writing).toContainText("我的写作助理");
  await expect(page.getByRole("button", { name: "恢复默认模板", exact: true })).toHaveCount(0);
});
