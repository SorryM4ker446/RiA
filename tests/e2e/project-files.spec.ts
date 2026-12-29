import { expect, test as base, type Page } from "@playwright/test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { openExecutionDetails } from "../helpers/execution-records";
import { readChatError, trackChatStreams, waitForChatStream } from "../helpers/chat-stream";
import { startStandaloneServer } from "../helpers/standalone-server";
import { openWorkspace, openWorkspaceForSeeding } from "../helpers/workspace-entry";
import { configureOfflineModels } from "../helpers/model-fixture";
import { browserApi, browserData } from "../helpers/browser-api";
import { scannedPdf } from "../helpers/document-fixtures";
import { decodePersistedAssistantToolMessage } from "../../src/lib/ai/ui-message";

type App = Awaited<ReturnType<typeof startStandaloneServer>> & { folder: string };
const test = base.extend<{ app: App }>({ app: async ({}, provide) => {
  const runtime = await startStandaloneServer({ modelFixture: true, serverEntry: process.env.RIA_PROJECT_FILES_SERVER_ENTRY });
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-project-edit-browser-")));
  try { await provide({ ...runtime, folder }); } finally {
    await runtime.close();
    if (dirname(folder) !== realpathSync.native(tmpdir()) || !basename(folder).startsWith("ria-project-edit-browser-")) throw new Error("Unexpected test directory");
    rmSync(folder, { recursive: true, force: true });
  }
} });

async function propose(page: Page, app: App, browse = false) {
  writeFileSync(join(app.folder, "README.md"), "# 旧标题\n\n正文保持不变。\n");
  if (browse) {
    mkdirSync(join(app.folder, "docs"));
    writeFileSync(join(app.folder, "docs", "README.md"), "# 旧标题\n文档副本。\n");
    mkdirSync(join(app.folder, "archive"));
    writeFileSync(join(app.folder, "archive", "README.md"), "# 旧标题\n归档副本。\n");
  }
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  const grant = (await browserApi(page, "/api/directory-grants", "POST", { path: app.folder })).body.data;
  const assistantTemplateId = browse ? (await browserApi(page, "/api/assistants", "POST", {
    name: "文件助理", instructions: "只使用已启用的文件工具。", tools: ["readProjectFile", "editProjectFile"], workspaceFileToolsExplicit: true,
  })).body.data?.id : undefined;
  if (browse) expect(assistantTemplateId).toBeTruthy();
  const chat = (await browserApi(page, "/api/conversations", "POST", { title: "文件编辑", assistantTemplateId })).body.data;
  // A new conversation asks before each edit, so the edit waits for approval.
  expect(chat.approvalRule).toBe("ask");
  // File edits act only in the folder chosen as this conversation's workspace.
  expect((await browserApi(page, `/api/conversations/${chat.id}`, "PATCH", { workspaceGrantId: grant.id })).status).toBe(200);
  await page.evaluate(id => localStorage.setItem("chat:last-active-id", id), chat.id);
  await page.goto(`${app.origin}/chat?conversationId=${chat.id}`);
  await page.getByPlaceholder(/输入你的问题/).fill(`${browse ? "OFFLINE_PROJECT_BROWSE" : "OFFLINE_PROJECT_EDIT"} GRANT_ID=${grant.id}`);
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const card = page.getByRole("region", { name: "操作审批", exact: true });
  await expect(card.getByRole("button", { name: "批准", exact: true })).toBeEnabled();
  await expect(card.getByText("编辑项目文件", { exact: true })).toBeVisible();
  await expect(card.getByText("文件：README.md （+1 −1）", { exact: true })).toBeVisible();
  await card.getByRole("button", { name: "查看详情", exact: true }).click();
  const diff = page.getByLabel("待批准的文件修改", { exact: true });
  await expect(diff.locator('[data-diff-line="removed"]')).toHaveText("-# 旧标题");
  await expect(diff.locator('[data-diff-line="added"]')).toHaveText("+# 新标题");
  await expect(diff.locator('[data-diff-line="context"]').first()).toHaveText(" ");
  expect(readFileSync(join(app.folder, "README.md"), "utf8")).toBe("# 旧标题\n\n正文保持不变。\n");
  // Tracks the approval continuation this page is about to send.
  await trackChatStreams(page);
  return { chat, card };
}

async function storedEdits(page: Page, chatId: string) {
  const rows = await browserData(page, `/api/conversations/${chatId}/messages`);
  return rows.filter(row => row.role === "assistant")
    .flatMap(row => decodePersistedAssistantToolMessage(row.content)?.tools ?? [])
    .filter(tool => tool.toolName === "editProjectFile");
}

async function proposeBatch(page: Page, app: App, managed = false) {
  if (managed) {
    writeFileSync(join(app.folder, "source.ts"), "const sum=1;\n");
    writeFileSync(join(app.folder, "test.txt"), "left=1\nright=1\n");
  } else for (const file of ["source.txt", "test.txt", "unrelated.txt"]) writeFileSync(join(app.folder, file), "before\n");
  await openWorkspaceForSeeding(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" }, ["chat"]);
  const grant = (await browserApi(page, "/api/directory-grants", "POST", { path: app.folder })).body.data;
  const chat = (await browserApi(page, "/api/conversations", "POST", { title: "审阅相关文件" })).body.data;
  expect((await browserApi(page, `/api/conversations/${chat.id}`, "PATCH", { workspaceGrantId: grant.id })).status).toBe(200);
  await page.goto(`${app.origin}/chat?conversationId=${chat.id}`);
  await trackChatStreams(page);
  await page.getByPlaceholder(/输入你的问题/).fill(`OFFLINE_REVIEW_WORKSPACE_WRITES ${managed ? "MANAGED_FORMAT_PATCH" : ""} GRANT_ID=${grant.id}`);
  await page.getByRole("button", { name: "发送", exact: true }).click();
  // The stream publishes the approval only after preparing and saving the entire batch.
  expect(await waitForChatStream(page)).toBeUndefined();
  const card = page.getByRole("region", { name: "操作审批", exact: true });
  const diff = card.getByLabel("待批准的文件修改", { exact: true });
  await expect(diff).toContainText("b/test.txt");
  return { card, chat, diff, grant };
}

async function undoOneFile(page: Page, chatId: string, path: string) {
  const done = page.waitForResponse(response => new URL(response.url()).pathname === `/api/conversations/${chatId}/undo`
    && response.request().method() === "POST" && response.request().postDataJSON()?.action === "undo");
  await page.getByRole("menuitem", { name: "撤销此文件", exact: true }).click();
  const response = await done;
  expect(response.status()).toBe(200);
  expect((await response.json()).data.files).toEqual([expect.objectContaining({ path, status: "undone" })]);
}

test("managed formatting and contextual patching use the same approval and survive a restart", async ({ page, app }) => {
  const { card, diff } = await proposeBatch(page, app, true);
  await expect(diff).toContainText("const sum = 1;");
  await expect(diff).toContainText("right=2");
  expect(readFileSync(join(app.folder, "source.ts"), "utf8")).toBe("const sum=1;\n");
  expect(readFileSync(join(app.folder, "test.txt"), "utf8")).toBe("left=1\nright=1\n");
  await app.restart();
  await page.reload();
  await expect(diff).toContainText("right=2");
  await trackChatStreams(page);
  await card.getByRole("button", { name: "批准", exact: true }).click();
  await waitForChatStream(page);
  await expect(page.getByText("已核对两个文件的写入。", { exact: true })).toBeVisible();
  expect(readFileSync(join(app.folder, "source.ts"), "utf8")).toBe("const sum = 1;\n");
  expect(readFileSync(join(app.folder, "test.txt"), "utf8")).toBe("left=1\nright=2\n");
});

test("a multi-file preview survives restart and its two writes can be reviewed and undone", async ({ page, app }, testInfo) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const read = (file: string) => readFileSync(join(app.folder, file), "utf8");
  await page.setViewportSize({ width: 1366, height: 900 });
  const { card, chat, diff } = await proposeBatch(page, app);
  await expect(diff).toContainText("b/source.txt");
  await expect(diff).toContainText("b/test.txt");
  await expect(diff.locator('[data-diff-line="added"]')).toHaveCount(2);
  await page.screenshot({ path: testInfo.outputPath("workspace-approval-desktop.png") });
  expect(read("source.txt")).toBe("before\n");
  expect(read("test.txt")).toBe("before\n");
  await expect.poll(async () => JSON.stringify(await browserData(page, `/api/conversations/${chat.id}/messages`))).toContain("approval-requested");
  await app.restart();
  await page.reload();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(diff).toContainText("b/test.txt");
  await page.screenshot({ path: testInfo.outputPath("workspace-approval-mobile.png") });
  await trackChatStreams(page);
  await card.getByRole("button", { name: "批准", exact: true }).click();
  await waitForChatStream(page);
  await expect(page.getByText("已核对两个文件的写入。", { exact: true })).toBeVisible();
  expect(read("source.txt")).toBe("after\n");
  expect(read("test.txt")).toBe("after\n");
  expect(read("unrelated.txt")).toBe("before\n");
  await app.restart();
  await page.reload();
  await expect(page.getByText("已核对两个文件的写入。", { exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "文件变更结果" })).toHaveCount(0);
  const record = await openExecutionDetails(page);
  await record.locator('details[data-call-id="workspace-write-0"] > summary').click();
  const result = record.getByRole("region", { name: "文件变更结果" });
  await expect(result.getByText("已执行", { exact: true })).toHaveCount(2);
  await expect(result.getByText("写入文件", { exact: true })).toHaveCount(2);
  await record.getByRole("button", { name: "关闭", exact: true }).click();
  const edited = page.getByRole("region", { name: "最近编辑的文件", exact: true });
  for (const file of ["source.txt", "test.txt"]) {
    await edited.getByRole("button", { name: `${file} 的更多操作`, exact: true }).click();
    await undoOneFile(page, chat.id, file);
    expect(read(file)).toBe("before\n");
  }
  expect(read("unrelated.txt")).toBe("before\n");
  expect(errors).toEqual([]);
});

test("a read-only template follows TypeScript aliases and checks diagnostics without approval", async ({ page, app }) => {
  mkdirSync(join(app.folder, "lib"));
  writeFileSync(join(app.folder, "tsconfig.json"), JSON.stringify({ compilerOptions: {
    paths: { "@lib/*": ["./lib/*"] }, moduleResolution: "bundler", module: "esnext", strict: true,
  } }));
  writeFileSync(join(app.folder, "lib/price.ts"), "export const price = 42;");
  writeFileSync(join(app.folder, "other.ts"), "export const price = 'unrelated';");
  writeFileSync(join(app.folder, "app.ts"), "import { price } from '@lib/price';\nconst display: string = price;");
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  const grant = (await browserApi(page, "/api/directory-grants", "POST", { path: app.folder })).body.data;
  const assistant = (await browserApi(page, "/api/assistants", "POST", {
    name: "代码审阅", instructions: "只读分析。", tools: ["readProjectFile"], workspaceFileToolsExplicit: true,
  })).body.data;
  const chat = (await browserApi(page, "/api/conversations", "POST", { title: "代码导航", assistantTemplateId: assistant.id })).body.data;
  expect(chat.approvalRule).toBe("ask");
  expect((await browserApi(page, `/api/conversations/${chat.id}`, "PATCH", { workspaceGrantId: grant.id })).status).toBe(200);
  await page.goto(`${app.origin}/chat?conversationId=${chat.id}`);
  await trackChatStreams(page);
  await page.getByPlaceholder(/输入你的问题/).fill(`OFFLINE_TYPESCRIPT_NAVIGATION GRANT_ID=${grant.id}`);
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await waitForChatStream(page);
  await expect(page.getByText("价格定义在 lib/price.ts，app.ts 第 2 行存在 TS2322。", { exact: true })).toBeVisible();
});

test("workspace PDF, SVG and CSV evidence reaches the model and remains previewable after reload", async ({ page, app }, testInfo) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  writeFileSync(join(app.folder, "signal.svg"), `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="96">
    <style>.panel { fill: #224488 } text { font: bold 28px sans-serif; fill: white; text-anchor: middle }</style>
    <rect class="panel" width="360" height="96"/>
    <circle cx="36" cy="48" r="12" style="fill: #f6c542"/>
    <text x="194" y="58">DISPATCH HOLD</text>
  </svg>`);
  writeFileSync(join(app.folder, "report.csv"), 'id,region\r\n1,"区域, A"\r\n');
  writeFileSync(join(app.folder, "stock.pdf"), await scannedPdf([{ text: "Printed cover page" }, ["WAREHOUSE CHECKLIST", "COUNT 742"]]));
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  const grant = (await browserApi(page, "/api/directory-grants", "POST", { path: app.folder })).body.data;
  const chat = (await browserApi(page, "/api/conversations", "POST", { title: "工作区图像和表格" })).body.data;
  expect((await browserApi(page, `/api/conversations/${chat.id}`, "PATCH", { workspaceGrantId: grant.id })).status).toBe(200);
  await page.goto(`${app.origin}/chat?conversationId=${chat.id}`);
  await trackChatStreams(page);
  await page.getByPlaceholder(/输入你的问题/).fill(`OFFLINE_WORKSPACE_FORMATS GRANT_ID=${grant.id}`);
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await waitForChatStream(page);
  await expect(page.getByText("已核对图像、表格 B2 和 PDF 第 2 页。", { exact: true })).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: "预览图像", exact: true }).click();
  const image = page.getByRole("img", { name: "signal.svg", exact: true });
  await expect.poll(async () => image.evaluate(node => [(node as HTMLImageElement).naturalWidth, (node as HTMLImageElement).naturalHeight])).toEqual([360, 96]);
  const preview = await image.evaluate(node => {
    const canvas = document.createElement("canvas");
    canvas.width = 360;
    canvas.height = 96;
    const context = canvas.getContext("2d")!;
    context.drawImage(node as HTMLImageElement, 0, 0);
    const pixel = (x: number, y: number) => [...context.getImageData(x, y, 1, 1).data];
    return { panel: pixel(3, 3), light: pixel(36, 48), text: context.getImageData(60, 20, 290, 52).data.some((n, i) => i % 4 === 0 && n === 255) };
  });
  expect(preview).toEqual({ panel: [34, 68, 136, 255], light: [246, 197, 66, 255], text: true });
  await page.screenshot({ path: testInfo.outputPath("workspace-svg-preview.png") });
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "预览此页", exact: true }).click();
  const pdf = page.getByRole("img", { name: /stock\.pdf/ });
  await expect.poll(async () => pdf.evaluate(node => (node as HTMLImageElement).naturalWidth)).toBe(1250);
  await page.screenshot({ path: testInfo.outputPath("workspace-pdf-preview.png") });
  expect(errors).toEqual([]);
});

test("selected edit hunks preserve manual saves and can be reapplied after reload", async ({ page, app }) => {
  const { card } = await propose(page, app);
  await card.getByRole("button", { name: "批准", exact: true }).click();
  await waitForChatStream(page);
  const open = page.getByRole("button", { name: "按块撤销或重做 README.md", exact: true });
  const dialog = page.getByRole("alertdialog", { name: "按块撤销或重做" });
  const apply = dialog.getByRole("button", { name: "应用选中的 1 个变更块" });
  const file = join(app.folder, "README.md");
  const manual = readFileSync(file, "utf8") + "手动保留。\n";
  await open.click();
  await dialog.getByText("撤销第 1 块").click();
  writeFileSync(file, manual);
  await apply.click();
  await dialog.getByRole("button", { name: "重新预览" }).click();
  await dialog.getByText("撤销第 1 块").click();
  await apply.click();
  await expect(dialog.getByRole("status")).toHaveText("已恢复选中的差异块。");
  expect(readFileSync(file, "utf8")).toBe(manual.replace("# 新标题", "# 旧标题"));
  await page.reload();
  await open.click();
  await dialog.getByText("重做第 1 块").click();
  await apply.click();
  await expect(dialog.getByRole("status")).toHaveText("已恢复选中的差异块。");
  expect(readFileSync(file, "utf8")).toBe(manual);
});

test("a checkpoint saved just before interruption can be undone from the execution record", async ({ page, app }) => {
  const { card, chat, grant } = await proposeBatch(page, app);
  await card.getByRole("button", { name: "批准", exact: true }).click();
  await waitForChatStream(page, 2);
  await expect(page.getByText("已核对两个文件的写入。", { exact: true })).toBeVisible();

  // Recreate the persisted boundary immediately after the first checkpoint,
  // before the progress update or assistant reply could reach storage.
  await app.restart(() => {
    const database = new DatabaseSync(String(app.readRows("PRAGMA database_list")[0].file));
    try {
      const row = database.prepare("SELECT id FROM agent_steps WHERE toolName = 'editProjectFiles' AND state = 'done'").get();
      expect(row?.id).toBeTruthy();
      database.prepare("UPDATE agent_steps SET state = 'running', errorCode = NULL, finishedAt = NULL, output = ? WHERE id = ?").run(JSON.stringify({
        grantId: grant.id, cwd: app.folder, status: "partial", fileChanges: { complete: false, files: [] },
        items: [{ path: "source.txt", outcome: "needs-check" }, { path: "test.txt", outcome: "not-run" }],
      }), String(row?.id));
      database.prepare("UPDATE agent_runs SET status = 'running', finishedAt = NULL WHERE id IN (SELECT runId FROM agent_steps WHERE id = ?)").run(String(row?.id));
      database.prepare("DELETE FROM file_checkpoints WHERE chatId = ? AND path = 'test.txt'").run(chat.id);
      database.prepare("DELETE FROM messages WHERE chatId = ? AND role = 'assistant'").run(chat.id);
      writeFileSync(join(app.folder, "test.txt"), "before\n");
    } finally { database.close(); }
  });
  await page.reload();
  const detail = await openExecutionDetails(page);
  const edited = detail.getByRole("region", { name: "最近编辑的文件", exact: true });
  await expect(edited.getByText("source.txt", { exact: true })).toBeVisible();
  await expect(edited.getByText("test.txt", { exact: true })).toHaveCount(0);
  await edited.getByRole("button", { name: "source.txt 的更多操作", exact: true }).click();
  await undoOneFile(page, chat.id, "source.txt");
  expect(readFileSync(join(app.folder, "source.txt"), "utf8")).toBe("before\n");
  expect(readFileSync(join(app.folder, "test.txt"), "utf8")).toBe("before\n");
});

test("workspace diff status offers guidance in Chinese and English for a folder without Git", async ({ page, app }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  const grant = (await browserApi(page, "/api/directory-grants", "POST", { path: app.folder })).body.data;
  const chat = (await browserApi(page, "/api/conversations", "POST", { title: "审阅普通目录" })).body.data;
  expect((await browserApi(page, `/api/conversations/${chat.id}`, "PATCH", { workspaceGrantId: grant.id })).status).toBe(200);
  await page.goto(`${app.origin}/chat?conversationId=${chat.id}`);
  await page.getByPlaceholder(/输入你的问题/).fill(`OFFLINE_WORKSPACE_DIFF_STATUS GRANT_ID=${grant.id}`);
  await trackChatStreams(page);
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await waitForChatStream(page);

  const detail = await openExecutionDetails(page);
  const details = detail.locator('details[data-call-id="workspace-diff-status"]');
  await details.locator(":scope > summary").click();
  await expect(details.getByRole("status")).toHaveText("当前目录没有 Git 仓库。可查看本次执行的写入。");

  await page.evaluate(() => localStorage.setItem("ui:locale", "en-US"));
  await page.reload();
  await page.getByRole("button", { name: "Execution records", exact: true }).click();
  const english = page.getByRole("dialog", { name: "Execution records", exact: true });
  const entry = english.locator(".run-record-trigger").first();
  if (await entry.getAttribute("aria-expanded") !== "true") await entry.click();
  const englishDetails = english.locator('details[data-call-id="workspace-diff-status"]');
  await englishDetails.locator(":scope > summary").click();
  await expect(englishDetails.getByRole("status")).toHaveText("No Git repository found here. You can review this run's writes.");
  expect(errors).toEqual([]);
});

for (const approvalRule of ["ask", "full"] as const) test(`a managed rename follows the ${approvalRule} approval rule and reports both paths`, async ({ page, app }) => {
  const source = join(app.folder, "source.txt"), destination = join(app.folder, "renamed.txt");
  writeFileSync(source, "bytes to retain\n");
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  const grant = (await browserApi(page, "/api/directory-grants", "POST", { path: app.folder })).body.data;
  const chat = (await browserApi(page, "/api/conversations", "POST", { title: "整理文件" })).body.data;
  expect((await browserApi(page, `/api/conversations/${chat.id}`, "PATCH", { workspaceGrantId: grant.id, approvalRule })).status).toBe(200);
  await page.goto(`${app.origin}/chat?conversationId=${chat.id}`);
  await page.getByPlaceholder(/输入你的问题/).fill(`OFFLINE_ORGANIZE_WORKSPACE_FILE GRANT_ID=${grant.id}`);
  if (approvalRule === "full") await trackChatStreams(page);
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const card = page.getByRole("region", { name: "操作审批", exact: true });
  if (approvalRule === "ask") {
    await expect(card.getByText("改名 · source.txt → renamed.txt", { exact: true })).toBeVisible();
    expect(readFileSync(source, "utf8")).toBe("bytes to retain\n");
    expect(existsSync(destination)).toBe(false);
    await trackChatStreams(page);
    await card.getByRole("button", { name: "批准", exact: true }).click();
  }
  await waitForChatStream(page);
  await expect(card).toBeHidden();
  await expect(page.getByText("已完成改名。", { exact: true })).toBeVisible();
  expect(existsSync(source)).toBe(false);
  expect(readFileSync(destination, "utf8")).toBe("bytes to retain\n");
  await expect(page.getByRole("region", { name: "文件变更结果" })).toHaveCount(0);
  const record = await openExecutionDetails(page);
  await record.locator('details[data-call-id="workspace-rename"] > summary').click();
  const result = record.getByRole("region", { name: "文件变更结果" });
  await expect(result.getByText("已执行", { exact: true })).toHaveCount(2);
  await expect(result.getByRole("listitem").filter({ hasText: "renamed.txt" })).toContainText("写入文件");
  await expect(result.getByRole("listitem").filter({ hasText: "source.txt" })).toContainText("移除文件");
});

test("workspace organization shows all recursive targets and explicit overwrites before approval after restart", async ({ page, app }) => {
  mkdirSync(join(app.folder, "docs", "drafts"), { recursive: true });
  writeFileSync(join(app.folder, "docs", "drafts", "sample.txt"), "content");
  writeFileSync(join(app.folder, "new.txt"), "new");
  const existing = join(app.folder, "existing.txt");
  writeFileSync(existing, "old");
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  const grant = (await browserApi(page, "/api/directory-grants", "POST", { path: app.folder })).body.data;
  const chat = (await browserApi(page, "/api/conversations", "POST", { title: "整理目录" })).body.data;
  expect((await browserApi(page, `/api/conversations/${chat.id}`, "PATCH", { workspaceGrantId: grant.id, approvalRule: "ask" })).status).toBe(200);
  await page.goto(`${app.origin}/chat?conversationId=${chat.id}`);
  await page.getByPlaceholder(/输入你的问题/).fill(`OFFLINE_ORGANIZE_WORKSPACE_FILE MOVE_TREE GRANT_ID=${grant.id}`);
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const card = page.getByRole("region", { name: "操作审批", exact: true });
  await expect(card.getByRole("listitem")).toHaveCount(4);
  await expect(card.getByText("archive/drafts/sample.txt", { exact: true })).toBeVisible();
  await expect(card.getByRole("listitem").filter({ hasText: "existing.txt" })).toContainText("覆盖现有文件");
  expect(readFileSync(existing, "utf8")).toBe("old");
  expect(existsSync(join(app.folder, "archive"))).toBe(false);
  await expect.poll(async () => JSON.stringify(await browserData(page, `/api/conversations/${chat.id}/messages`))).toContain("approval-requested");
  await app.restart();
  await page.reload();
  await expect(card.getByRole("listitem")).toHaveCount(4);
  await trackChatStreams(page);
  await card.getByRole("button", { name: "批准", exact: true }).click();
  await waitForChatStream(page);
  await expect(page.getByText("已移动文档并更新文件。", { exact: true })).toBeVisible();
  expect(readFileSync(existing, "utf8")).toBe("new");
  expect(existsSync(join(app.folder, "docs"))).toBe(false);
  expect(readFileSync(join(app.folder, "archive", "drafts", "sample.txt"), "utf8")).toBe("content");
});

test("workspace tools browse, search, read, approve and undo an edit without offering a terminal", async ({ page, app }) => {
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 1440, height: 960 });
  const { chat, card } = await propose(page, app, true);
  await expect.poll(async () => (await browserData(page, `/api/conversations/${chat.id}/messages`)).flatMap(row => row.role === "assistant"
    ? (decodePersistedAssistantToolMessage(row.content)?.tools ?? []).map(tool => tool.toolName) : []))
    .toEqual(["listProjectDirectory", "searchProjectFiles", "searchProjectFiles", "readProjectFile", "editProjectFile"]);
  await page.screenshot({ path: join(tmpdir(), "ria-edit-approval-desktop.png"), animations: "disabled" });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(card).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: join(tmpdir(), "ria-edit-approval-mobile.png"), animations: "disabled" });
  await page.setViewportSize({ width: 1440, height: 960 });

  const continuation = page.waitForResponse(response => new URL(response.url()).pathname === "/api/chat" && response.request().method() === "POST");
  await card.getByRole("button", { name: "批准", exact: true }).click();
  expect((await continuation).status()).toBe(200);
  await waitForChatStream(page);
  await expect(card).toBeHidden();
  await expect.poll(() => readFileSync(join(app.folder, "README.md"), "utf8")).toBe("# 新标题\n\n正文保持不变。\n");
  await expect.poll(async () => (await storedEdits(page, chat.id)).map(tool => tool.state)).toEqual(["output-available"]);
  await expect(page.getByRole("button", { name: /README\.md/ }).first()).toBeVisible();

  await page.reload();
  const saved = (await browserData(page, `/api/conversations/${chat.id}/messages`)).filter(row => row.role === "assistant").at(-1);
  const reply = decodePersistedAssistantToolMessage(saved.content);
  const pages = reply?.tools.filter(tool => tool.toolName === "searchProjectFiles");
  expect(pages?.map(tool => (tool.output as { status?: string })?.status)).toEqual(["truncated", "found"]);
  expect(reply?.completion?.delivery).toBe("reported");
  await openExecutionDetails(page);
  const record = page.getByRole("dialog", { name: "执行记录", exact: true });
  await record.getByText(/编辑项目文件/).first().click();
  await expect(record.locator('[data-diff-line="added"]').first()).toHaveText("+# 新标题");
  expect(readFileSync(join(app.folder, "README.md"), "utf8")).toBe("# 新标题\n\n正文保持不变。\n");
  await record.getByRole("button", { name: "关闭", exact: true }).click();
  const files = page.getByRole("region", { name: "最近编辑的文件", exact: true });
  await files.getByRole("button", { name: "README.md 的更多操作", exact: true }).click();
  await undoOneFile(page, chat.id, "README.md");
  expect(readFileSync(join(app.folder, "README.md"), "utf8")).toBe("# 旧标题\n\n正文保持不变。\n");
  expect(errors).toEqual([]);
});

test("rejecting an edit leaves the file untouched", async ({ page, app }) => {
  const { chat, card } = await propose(page, app);
  const continuation = page.waitForResponse(response => new URL(response.url()).pathname === "/api/chat" && response.request().method() === "POST");
  await card.getByRole("button", { name: "拒绝", exact: true }).click();
  expect((await continuation).status()).toBe(200);
  await waitForChatStream(page);
  await expect(card).toBeHidden();
  await expect.poll(async () => (await storedEdits(page, chat.id)).map(tool => tool.state)).not.toContain("output-available");
  expect(readFileSync(join(app.folder, "README.md"), "utf8")).toBe("# 旧标题\n\n正文保持不变。\n");
});

test("approving an outdated preview keeps the user's save and reports where to reread", async ({ page, app }) => {
  const { chat, card } = await propose(page, app);
  const target = join(app.folder, "README.md");
  const latest = "# 旧标题\n\n正文保持不变。\n\n用户的新修改。\n";
  writeFileSync(target, latest);
  const continuation = page.waitForResponse(response => new URL(response.url()).pathname === "/api/chat" && response.request().method() === "POST");
  await card.getByRole("button", { name: "批准", exact: true }).click();
  const refused = await continuation;
  expect(refused.status()).toBe(409);
  expect(await readChatError(page)).toMatchObject({ error: { code: "CONFLICT", details: {
    reason: "version-changed", path: "README.md", readTool: "readProjectFile", ranges: [{ startLine: 1, lineCount: 4 }], approvalRetained: true,
  } } });
  await expect(page.getByText(/README\.md：文件自上次读取后已变化.*重读.*1–4.*readProjectFile/)).toBeVisible();
  await expect.poll(async () => (await storedEdits(page, chat.id)).map(tool => tool.state)).toEqual(["approval-requested"]);
  await card.getByRole("button", { name: "拒绝", exact: true }).click();
  await waitForChatStream(page, 2);
  await expect(card).toBeHidden();
  expect(readFileSync(target, "utf8")).toBe(latest);
});

test("an edit saved without an undo record explains why it cannot be undone after reload", async ({ page, app }) => {
  const { chat, card } = await propose(page, app);
  const database = new DatabaseSync(String(app.readRows("PRAGMA database_list")[0].file));
  try {
    database.exec("PRAGMA busy_timeout=5000");
    database.exec("CREATE TRIGGER test_refuse_save_checkpoint BEFORE INSERT ON file_checkpoints BEGIN SELECT RAISE(ABORT, 'checkpoint unavailable in test'); END");
  } finally { database.close(); }
  await card.getByRole("button", { name: "批准", exact: true }).click();
  await waitForChatStream(page);
  await expect.poll(async () => (await storedEdits(page, chat.id)).map(tool => (tool.output as { recovery?: unknown } | undefined)?.recovery)).toEqual(["record-failed"]);
  expect(readFileSync(join(app.folder, "README.md"), "utf8")).toBe("# 新标题\n\n正文保持不变。\n");
  await page.reload();
  const warning = page.getByText("修改已写入。撤销记录保存失败，相关修改无法撤销。", { exact: true });
  await expect(warning).toBeVisible();
});

test("a preview whose target becomes binary can be declined without reloading", async ({ page, app }) => {
  const { chat, card } = await propose(page, app);
  const target = join(app.folder, "README.md");
  const replacement = Buffer.from([137, 80, 0, 1]);
  writeFileSync(target, replacement);
  const continuation = page.waitForResponse(response => new URL(response.url()).pathname === "/api/chat" && response.request().method() === "POST");
  await card.getByRole("button", { name: "批准", exact: true }).click();
  const refused = await continuation;
  expect(refused.status()).toBe(409);
  expect(await readChatError(page)).toMatchObject({ error: { code: "CONFLICT", details: { reason: "target-changed", path: "README.md", approvalRetained: true } } });
  await expect(page.getByText(/README\.md.*已不是支持的文本格式/)).toBeVisible();
  await expect.poll(async () => (await storedEdits(page, chat.id)).map(tool => tool.state)).toEqual(["approval-requested"]);
  const settings = await page.context().newPage();
  try {
    await settings.goto(`${app.origin}/settings`);
    await settings.getByRole("combobox", { name: "界面语言", exact: true }).click();
    await settings.getByRole("option", { name: "English", exact: true }).click();
    await expect(page.getByText(/README\.md: The target is no longer a supported text format/)).toBeVisible();
  } finally { await settings.close(); }
  const englishCard = page.getByRole("region", { name: "Action approval", exact: true });
  await englishCard.getByRole("button", { name: "Reject", exact: true }).click();
  await waitForChatStream(page, 2);
  await expect(englishCard).toBeHidden();
  expect(readFileSync(target)).toEqual(replacement);
});

test("approval continues on the model selected while the edit was waiting", async ({ page, app }) => {
  const { chat, card } = await propose(page, app);
  await page.getByRole("combobox").filter({ hasText: "Claude Opus Offline" }).click();
  await page.getByRole("option", { name: "Gemini Flash Offline", exact: true }).click();
  const continuation = page.waitForResponse(response => new URL(response.url()).pathname === "/api/chat" && response.request().method() === "POST");
  await card.getByRole("button", { name: "批准", exact: true }).click();
  const resumed = await continuation;
  expect(resumed.status()).toBe(200);
  expect(resumed.request().postDataJSON().model).toEqual({ providerId: "openrouter", modelId: "google/gemini-3-flash-preview" });
  await waitForChatStream(page);
  await expect.poll(async () => (await storedEdits(page, chat.id)).map(tool => tool.state)).toEqual(["output-available"]);
  expect(readFileSync(join(app.folder, "README.md"), "utf8")).toBe("# 新标题\n\n正文保持不变。\n");
});
