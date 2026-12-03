import { test as base, expect } from "@playwright/test";
import { openDocumentImport } from "../helpers/knowledge";
import { startStandaloneServer } from "../helpers/standalone-server";
import { openWorkspace } from "../helpers/workspace-entry";
import { browserData } from "../helpers/browser-api";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { useDarkTheme, useLightTheme } from "../helpers/theme";

const test = base.extend<{ app: Awaited<ReturnType<typeof startStandaloneServer>> }>({
  app: async ({}, runTest) => {
    const app = await startStandaloneServer();
    try { await runTest(app); } finally { await app.close(); }
  },
});

const text = (name: string, body: string) => ({ name, mimeType: "text/plain", buffer: Buffer.from(body) });

test("several documents import as a batch: each shows how it went, an unreadable one is skipped, and a rate limit is waited out", async ({ page, app }) => {
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  await openWorkspace(page, app.origin);
  await page.goto(`${app.origin}/knowledge?view=documents`);
  const form = await openDocumentImport(page);
  // The service is busy once, as it says with Retry-After; the batch waits and goes on rather than failing.
  let refused = false;
  await page.route("**/api/documents", async route => {
    if (route.request().method() === "POST" && !refused) { refused = true; await route.fulfill({ status: 429, headers: { "Retry-After": "1" }, json: { error: { code: "RATE_LIMITED", message: "请求过于频繁", details: { retryAfterSeconds: 1 } } } }); return; }
    await route.fallback();
  });
  await page.getByLabel("所属主题（可选）").fill("制度");
  await page.getByLabel("选择知识文档").setInputFiles([
    text("考勤.txt", "每天九点前打卡，迟到需在当天说明原因。"),
    text("报销.md", "# 报销\n\n回程后十个工作日内提交费用核销申请。"),
    { name: "照片.png", mimeType: "image/png", buffer: Buffer.from([137, 80, 78, 71]) },
  ]);
  await expect(page.getByRole("status").filter({ hasText: "已选择 3 个文件" })).toContainText("其中 2 个可以导入");
  await form.getByRole("button", { name: "导入 2 个文档", exact: true }).click();

  const list = page.getByRole("region", { name: "批量导入", exact: true });
  await expect(list.locator('li[data-status="retrying"]')).toHaveCount(1);
  await expect(list.getByRole("status")).toHaveText("批量导入：3/3", { timeout: 15_000 });
  await expect(list.locator('li[data-status="added"]')).toHaveCount(2);
  await expect(list.locator("li").filter({ hasText: "照片.png" })).toContainText("不支持的文件类型");
  await expect(list.locator("li").filter({ hasText: "照片.png" })).toContainText("已跳过");
  await expect(page.getByRole("region", { name: "通知", exact: true })).toContainText("批量导入完成新增 2，更新 0，未变化 0，失败 0，跳过 1");
  const documents = (await browserData(page, `${app.origin}/api/documents`)) as { filename: string; collection: string | null }[];
  expect(documents.map(document => [document.filename, document.collection]).sort()).toEqual([["考勤.txt", "制度"], ["报销.md", "制度"]].sort());

  // Importing the same files again says they are unchanged, not new.
  await list.getByRole("button", { name: "完成", exact: true }).click();
  await page.getByLabel("选择知识文档").setInputFiles([text("考勤.txt", "每天九点前打卡，迟到需在当天说明原因。"), text("报销.md", "# 报销\n\n回程后十个工作日内提交费用核销申请。")]);
  await form.getByRole("button", { name: "导入 2 个文档", exact: true }).click();
  await expect(list.locator('li[data-status="unchanged"]')).toHaveCount(2, { timeout: 15_000 });
  expect(errors).toEqual([]);
});

test("one chosen document still goes through the preview before it is saved", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  await page.goto(`${app.origin}/knowledge?view=documents`);
  const form = await openDocumentImport(page);
  await page.getByLabel("选择知识文档").setInputFiles(text("单个.txt", "只有一个文档时先预览。"));
  await form.getByRole("button", { name: "预览导入", exact: true }).click();
  await expect(page.getByRole("button", { name: "确认保存文档", exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "批量导入", exact: true })).toHaveCount(0);
});

test("import topics use a themed suggestion list and still accept a new topic", async ({ page, app }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 1280, height: 900 });
  await openWorkspace(page, app.origin);
  await page.goto(`${app.origin}/knowledge?view=documents`);
  await useDarkTheme(page);
  const form = await openDocumentImport(page);
  const topic = form.getByRole("combobox", { name: "所属主题（可选）" });
  const list = page.getByRole("listbox", { name: "主题选项" });
  const file = page.getByLabel("选择知识文档");
  const preview = form.getByRole("button", { name: "预览导入", exact: true });
  const confirm = page.getByRole("button", { name: "确认保存文档", exact: true });
  await topic.fill("发布流程");
  await file.setInputFiles(text("主题示例.txt", "所有发布先按流程核验。"));
  await preview.click();
  await confirm.click();
  await expect(form).toBeHidden();

  await openDocumentImport(page);
  await file.setInputFiles(text("补充流程.txt", "未完成的发布应回滚。"));
  await topic.fill("发布");
  await expect(list.getByRole("option", { name: "发布流程" })).toBeVisible();
  await expect(list.locator("..")).toHaveCSS("backdrop-filter", /blur/);
  const screenshots = join(tmpdir(), "ria-document-processor-qa");
  await mkdir(screenshots, { recursive: true });
  await page.screenshot({ path: join(screenshots, "topic-dropdown-dark.png"), animations: "disabled" });
  await topic.press("ArrowDown");
  await expect(topic).toHaveAttribute("aria-activedescendant", /.+/);
  await topic.press("Enter");
  await expect(topic).toHaveValue("发布流程");
  await expect(list).toBeHidden();
  await expect(confirm).toBeHidden();
  await page.setViewportSize({ width: 390, height: 844 });
  await useLightTheme(page);
  await form.getByRole("button", { name: "主题选项" }).click();
  await expect(list).toBeVisible();
  const box = await list.boundingBox();
  expect(box && box.x >= 0 && box.x + box.width <= 390).toBe(true);
  await page.screenshot({ path: join(screenshots, "topic-dropdown-light-narrow.png"), animations: "disabled" });
  await list.getByRole("option", { name: "发布流程" }).click();
  await expect(topic).toBeFocused();
  await preview.click();
  await confirm.click();
  await expect(form).toBeHidden();
  const documents = await browserData(page, "/api/documents");
  expect(documents.map((document: { collection: string }) => document.collection)).toEqual(["发布流程", "发布流程"]);

  await page.route("**/api/documents", async route => {
    const response = await route.fetch();
    const body = await response.json();
    const extra = Array.from({ length: 16 }, (_, index) => ({ ...body.data[0], id: `topic-${index}`, collection: `其他主题 ${index}` }));
    await route.fulfill({ response, json: { ...body, data: [...body.data, ...extra] } });
  });
  await page.reload();
  await openDocumentImport(page);
  await expect(form.getByRole("button", { name: "主题选项" })).toBeVisible();
  await topic.press("ArrowUp");
  const last = list.getByRole("option", { name: "其他主题 15", exact: true });
  await expect(last).toBeInViewport();
  await expect(topic).toHaveAttribute("aria-activedescendant", (await last.getAttribute("id"))!);
  await topic.press("Enter");
  await expect(topic).toHaveValue("其他主题 15");
  expect(errors).toEqual([]);
});

test("files of a folder that share a name are kept apart by their path in it, and stay apart when the folder is imported again", async ({ page, app }) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ria-batch-folder-")));
  try {
    const folder = join(root, "制度");
    for (const [path, body] of [["finance/readme.md", "财务：发票三十天内付款。"], ["hr/readme.md", "人事：年假需提前一周申请。"], ["考勤.txt", "每天九点前打卡。"]]) {
      mkdirSync(dirname(join(folder, path)), { recursive: true });
      writeFileSync(join(folder, path), body);
    }
    await openWorkspace(page, app.origin);
    await page.goto(`${app.origin}/knowledge?view=documents`);
    const form = await openDocumentImport(page);
    for (let round = 0; round < 2; round++) {
      await page.getByLabel("导入文件夹里所有可读取的文档，只导入一次").setInputFiles(folder);
      await form.getByRole("button", { name: "导入 3 个文档", exact: true }).click();
      const list = page.getByRole("region", { name: "批量导入", exact: true });
      await expect(list.getByRole("status")).toHaveText("批量导入：3/3", { timeout: 15_000 });
      await expect(list.locator(`li[data-status="${round ? "unchanged" : "added"}"]`)).toHaveCount(3);
      await list.getByRole("button", { name: "完成", exact: true }).click();
    }
    const documents = (await browserData(page, `${app.origin}/api/documents`)) as { filename: string }[];
    expect(documents.map(document => document.filename).sort()).toEqual(["finance › readme.md", "hr › readme.md", "考勤.txt"].sort());
  } finally { rmSync(root, { recursive: true, force: true }); }
});
