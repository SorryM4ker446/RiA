import { expect, test, type Page } from "@playwright/test";
import { browserApi, browserData } from "../helpers/browser-api";
import { startDesktopWindow } from "../helpers/desktop-window";
import { configureOfflineModels } from "../helpers/model-fixture";
import { wordTableDocument } from "../helpers/document-fixtures";
import { chooseFromSlashMenu, chosenWords, composerInput, slashOption } from "../helpers/slash-menu";

async function chooseLanguage(page: Page, locale: "en-US" | "zh-CN") {
  await page.goto(new URL("/chat?settings=application", page.url()).href);
  await page.locator("#interface-language").click();
  await page.getByRole("option", { name: locale === "zh-CN" ? "简体中文" : "English", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", locale);
  expect((await page.evaluate(() => window.riaDesktop!.getSettings())).locale).toBe(locale);
}

async function importMarkdown(page: Page, filename: string, content: string) {
  return page.evaluate(async ({ filename, content }) => {
    const form = new FormData();
    form.set("file", new File([content], filename));
    const response = await fetch("/api/documents", { method: "POST", body: form });
    if (!response.ok) throw new Error("Import failed: " + response.status);
    return (await response.json()).data.document.id;
  }, { filename, content });
}

test("desktop localizes the saved assistant snapshot separately from a renamed template @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page, server } = session;
    const created = await browserApi(page, "/api/conversations", "POST", { assistantTemplateId: "builtin_writing", title: "我的标题" });
    expect(created.status).toBe(201);
    const chat = created.body.data;
    await chooseLanguage(page, "en-US");
    await page.goto(server.origin + "/assistants");
    const card = page.getByTestId("assistant-template-builtin_writing");
    await card.getByRole("button", { name: "More actions for Writing assistant" }).click();
    await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
    await expect(page.locator("#template-name")).toHaveValue("Writing assistant");
    await expect(page.locator("#template-description")).toHaveValue(/^Draft, revise/);
    await expect(page.getByRole("dialog").getByText("Run terminal command", { exact: true })).toBeVisible();
    // A customized name can be another template's untranslated name.
    await page.locator("#template-name").fill("代码助理");
    const saved = page.waitForResponse(response => response.url().endsWith("/api/assistants/builtin_writing") && response.request().method() === "PATCH");
    await page.getByRole("button", { name: "Save template", exact: true }).click();
    expect((await saved).request().postDataJSON().config.description).toBe(chat.assistantConfig.description);
    await expect(card.getByRole("heading")).toHaveText("代码助理");
    await page.goto(server.origin + "/chat?conversationId=" + chat.id);
    await expect(page.locator(".chat-title-text")).toHaveText("我的标题");
    await expect(page.locator(".chat-header-meta").filter({ hasText: "Writing assistant" })).toBeVisible();
    await page.locator(".chat-title").click();
    await page.getByRole("menuitem", { name: "Template details", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Template details · Writing assistant" })).toContainText("Draft, revise");
  } finally { await session.close(); }
});

test("desktop relabels a bundled skill and skipped tool after restart without changing the submitted message @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page, server } = session;
    await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
    const { catalog } = await browserData(page, "/api/plugins");
    const pack = catalog.find(item => item.manifest.id === "ria.writing");
    const installed = await browserApi(page, "/api/plugins", "POST", pack);
    expect(installed.status).toBe(201);
    const { id, revision } = installed.body.data;
    expect((await browserApi(page, "/api/plugins/" + id, "PATCH", { revision, enabled: true })).status).toBe(200);
    const chat = (await browserApi(page, "/api/conversations", "POST", { title: "语言切换" })).body.data;
    await chooseLanguage(page, "en-US");
    await page.goto(server.origin + "/chat?conversationId=" + chat.id);
    await composerInput(page).fill("/writing");
    const option = slashOption(page, "Writing & editing");
    await expect(option).toContainText("Use for drafting");
    await option.click();
    await expect(chosenWords(page)).toHaveText(["Writing & editing"]);
    await composerInput(page).fill("/knowledge");
    await slashOption(page, "Knowledge search").click();
    await composerInput(page).fill("请保留“写作与润色”原文");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.locator(".message-choices .composer-choice")).toHaveText(["Knowledge search", "Writing & editing"]);
    await expect(page.locator(".answer-skipped-tool")).toContainText("without calling “Knowledge search”");
    await expect(page.getByRole("button", { name: "Send", exact: true })).toBeVisible();
    await chooseLanguage(page, "zh-CN");
    await session.restart();
    await session.page.goto(session.server.origin + "/chat?conversationId=" + chat.id);
    await expect(session.page.locator(".message-choices .composer-choice")).toHaveText(["知识检索", "写作与润色"]);
    await expect(session.page.locator(".answer-skipped-tool")).toContainText("没有调用你选择的“知识检索”");
    await expect(session.page.getByText("请保留“写作与润色”原文", { exact: true })).toBeVisible();
  } finally { await session.close(); }
});

test("desktop export labels follow the document choice independently of the interface @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page, server } = session;
    const id = await importMarkdown(page, "报告.md", "# 预算 Budget\n\n![用户 alt](chart.png)\n\n正文[^a]\n\n[^a]: 用户备注 Note");
    for (const ui of ["en-US", "zh-CN"] as const) {
      const englishUI = ui === "en-US";
      await chooseLanguage(page, ui);
      await page.goto(server.origin + "/knowledge/documents/" + id);
      await page.getByRole("button", { name: englishUI ? "Edit content" : "编辑内容", exact: true }).click();
      const language = page.getByLabel(englishUI ? "Export label language" : "导出标注语言", { exact: true });
      await language.click();
      await page.getByRole("option", { name: englishUI ? "简体中文" : "English", exact: true }).click();
      await page.getByRole("tab", { name: englishUI ? "Layout preview" : "版式预览", exact: true }).click();
      const preview = page.frameLocator("iframe[srcdoc]");
      await expect(preview.locator("html")).toHaveAttribute("lang", englishUI ? "zh-CN" : "en-US");
      await expect(preview.locator("body")).toContainText(englishUI ? "[图片：用户 alt]" : "[Image: 用户 alt]");
      await expect(preview.locator("body")).toContainText(englishUI ? "注释 a：" : "Footnote a:");
      await expect(preview.locator("body")).toContainText("用户备注 Note");
      await expect(preview.getByRole("heading")).toHaveText("预算 Budget");
      if (!englishUI) {
        await language.click();
        await page.getByRole("option", { name: "默认", exact: true }).click();
        await expect(preview.locator("html")).toHaveAttribute("lang", "zh-CN");
        await expect(preview.locator("body")).toContainText("[图片：用户 alt]");
      }
    }
  } finally { await session.close(); }
});

test("desktop attachment conversion keeps the chosen label language in the saved download @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page } = session;
    await importMarkdown(page, "旧文档.md", "# 旧文档\n\n不应转换此文档。");
    await chooseFromSlashMenu(page, "转换并导出文档");
    const picker = page.getByRole("combobox", { name: "知识库文档", exact: true });
    await picker.click();
    await page.getByRole("option", { name: "旧文档.md", exact: true }).click();
    await expect(picker).toContainText("旧文档.md");
    await page.getByLabel("选择要上传的附件", { exact: true }).setInputFiles({
      name: "报表.docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      buffer: await wordTableDocument([["原始项目", "500 元"]], false),
    });
    await expect(picker).toHaveCount(0);
    await expect(page.getByRole("combobox", { name: "输出格式", exact: true })).toContainText("Markdown");
    await page.getByLabel("导出标注语言", { exact: true }).click();
    await page.getByRole("option", { name: "English", exact: true }).click();
    const conversion = page.waitForResponse(response => response.url().endsWith("/api/tools/run"));
    await page.getByRole("button", { name: "转换", exact: true }).click();
    const { data } = await (await conversion).json();
    expect(data.targetLocale).toBe("en-US");
    expect(data.downloadUrl).toContain("targetLocale=en-US");
    const download = page.getByRole("button", { name: "下载 Markdown · 报表.md", exact: true });
    await expect(download).toBeVisible();
    await expect(page.locator(".message-choices")).not.toContainText("旧文档.md");
    await page.reload();
    await expect(download).toBeVisible();
    await expect(page.locator(".message-choices")).not.toContainText("旧文档.md");
    const text = await page.evaluate(async url => (await fetch(url)).text(), data.downloadUrl);
    expect(text).toContain("| Column 1 | Column 2 |");
    expect(text).toContain("| 原始项目 | 500 元 |");
    expect(session.server.providerCalls).toHaveLength(0);
  } finally { await session.close(); }
});

test("desktop retries failed exports in the new conversation with the original format and label language @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page } = session;
    const requests: Array<{ chatId: string; input: { attachmentId: string; targetLocale: string; format: string } }> = [];
    await page.route("**/api/tools/run", async route => {
      requests.push(route.request().postDataJSON());
      // Fail the first batch, then one file in the second batch.
      if (requests.length <= 3) return route.fulfill({ status: 503, json: { error: { message: "Temporary failure" } } });
      await route.continue();
    });
    await chooseFromSlashMenu(page, "转换并导出文档");
    const input = page.getByLabel("选择要上传的附件", { exact: true });
    await input.setInputFiles(await Promise.all(["one", "two"].map(async name => ({
      name: name + ".docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      buffer: await wordTableDocument([[name, "500"]], false),
    }))));
    const attached = page.locator('.composer-attachments-reveal[data-state="open"] .composer-attachment-remove');
    await expect(attached).toHaveCount(2);
    const language = page.getByLabel("导出标注语言", { exact: true });
    await language.click();
    await page.getByRole("option", { name: "English", exact: true }).click();
    const convert = page.getByRole("button", { name: "转换", exact: true });
    for (const left of [2, 1]) {
      await convert.click();
      await expect(page.getByTestId("message-list")).toContainText(left === 2 ? "转换失败" : "1 个文件已转换，1 个失败");
      await expect(chosenWords(page)).toHaveText(["转换并导出文档"]);
      await expect(page.getByRole("combobox", { name: "输出格式", exact: true })).toContainText("Markdown");
      await expect(language).toContainText("English");
      await expect(attached).toHaveCount(left);
    }
    await convert.click();
    await expect(page.getByRole("button", { name: /^下载 Markdown · (one|two)\.md$/ })).toHaveCount(2);
    await expect(attached).toHaveCount(0);
    await expect(chosenWords(page)).toHaveCount(0);
    expect(requests).toHaveLength(5);
    expect(new Set(requests.map(call => call.chatId)).size).toBe(1);
    expect(requests.every(call => call.input.format === "md" && call.input.targetLocale === "en-US")).toBe(true);
    expect(requests.slice(2, 4)).toEqual(expect.arrayContaining(requests.slice(0, 2)));
    expect(requests[4]).toEqual(requests[2]);
    expect(session.server.providerCalls).toHaveLength(0);
  } finally { await session.close(); }
});

test("desktop template titles follow template changes while typing preserves the user's text @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page, server } = session;
    await chooseLanguage(page, "en-US");
    await page.goto(server.origin + "/assistants");
    const card = page.getByTestId("assistant-template-builtin_writing");
    await card.getByRole("button", { name: "New conversation from template" }).click();
    await expect(page.locator(".chat-title-text")).toHaveText("Writing assistant");
    await page.locator(".chat-title").click();
    await page.getByRole("menuitemradio", { name: "Coding assistant", exact: true }).click();
    await expect(page.locator(".chat-title-text")).toHaveText("Coding assistant");
    await page.goto(server.origin + "/assistants");
    await card.getByRole("button", { name: "More actions for Writing assistant" }).click();
    await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
    const name = page.locator("#template-name");
    await name.fill("写作助理");
    await expect(name).toHaveValue("写作助理");
    await page.keyboard.insertText("（个人）");
    await expect(name).toHaveValue("写作助理（个人）");
    await page.getByRole("button", { name: "Save template", exact: true }).click();
    await expect(card.getByRole("heading")).toHaveText("写作助理（个人）");
  } finally { await session.close(); }
});

test("desktop keeps the bundled credential guidance in the interface language when editing a connection @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page, server } = session;
    const { catalog } = await browserData(page, "/api/plugins");
    const pack = catalog.find(item => item.manifest.id === "ria.context7");
    expect((await browserApi(page, "/api/plugins", "POST", pack)).status).toBe(201);
    await chooseLanguage(page, "en-US");
    await page.goto(server.origin + "/extensions");
    await page.getByRole("button", { name: "Developer documentation assistant", exact: true }).click();
    const text = "Optional: enter Bearer followed by your Context7 API key for higher limits.";
    await expect(page.getByText(text, { exact: false })).toBeVisible();
    await page.getByRole("button", { name: "Configure connection", exact: true }).click();
    const editor = page.getByRole("dialog").filter({ has: page.getByText("Credential headers", { exact: true }) });
    await expect(editor).toContainText(text);
    expect(session.server.providerCalls).toHaveLength(0);
  } finally { await session.close(); }
});
