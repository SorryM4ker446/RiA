import { test as base, expect, type Page } from "@playwright/test";
import { phonePhoto } from "../helpers/photo-fixture";
import { useLightTheme } from "../helpers/theme";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startStandaloneServer } from "../helpers/standalone-server";
import { browserApi, browserData } from "../helpers/browser-api";
import { configureOfflineModels } from "../helpers/model-fixture";
import { textPdf, wordDocument } from "../helpers/document-fixtures";
import { openRecentConversations } from "../helpers/conversations";
import { trackChatStreams, waitForChatStream } from "../helpers/chat-stream";
import { openWorkspaceForSeeding } from "../helpers/workspace-entry";

const test = base.extend<{ app: Awaited<ReturnType<typeof startStandaloneServer>> }>({ app: async ({}, provide) => {
  const app = await startStandaloneServer({ modelFixture: true });
  try { await provide(app); } finally { await app.close(); }
} });
const screenshots = join(tmpdir(), "ria-chat-documents-qa");
const docxMime = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8XcAAAAASUVORK5CYII=", "base64");

async function openChat(page: Page, origin: string) {
  await openWorkspaceForSeeding(page, origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6", image: "google/gemini-3.1-flash-image-preview" }, ["chat", "image"]);
  const created = await browserApi(page, "/api/conversations", "POST", { title: "文档附件分析" });
  expect(created.status).toBe(201);
  const chat = created.body.data;
  await page.goto(`${origin}/chat?conversationId=${chat.id}`);
  await expect(page.locator(".composer-input")).toBeVisible();
  await expect(page.getByLabel("选择要上传的附件", { exact: true })).toBeEnabled();
  return chat;
}

test("a phone photo reaches the vision model unchanged and stays out of stored chat text", async ({ page, app }) => {
  const chat = await openChat(page, app.origin);
  const photo = await phonePhoto();
  await page.getByLabel("选择要上传的附件", { exact: true }).setInputFiles({
    name: "教材照片.jpg", mimeType: "image/jpeg", buffer: photo,
  });
  await expect(page.getByRole("list", { name: "已添加的附件" }).getByRole("img", { name: "教材照片.jpg" })).toBeVisible();
  await page.locator(".composer-input").fill("请整理这页教材的目录");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect.poll(() => app.providerCalls.filter(call => call.stream).length).toBe(1);
  const messages = app.providerCalls.find(call => call.stream)!.messages;
  expect(JSON.stringify(messages).includes("data:image/jpeg;base64," + photo.toString("base64"))).toBe(true);
  await expect(page.getByRole("button", { name: "停止", exact: true })).toBeHidden();
  const history = await browserData(page, "/api/conversations/" + chat.id + "/messages");
  const stored = history.find(message => message.role === "user").content;
  expect(stored).toContain("教材照片.jpg");
  expect(stored).not.toContain("base64");
  expect(history.some(message => message.role === "assistant" && message.content.includes("离线回答"))).toBe(true);
});

test("restoring a conversation blocks file selection, paste and drop until attachments have a stable owner", async ({ page, app }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const chat = await openChat(page, app.origin);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let markRestoring!: () => void;
  const restoring = new Promise<void>(resolve => { markRestoring = resolve; });
  let uploadCount = 0;
  page.on("request", request => { if (request.url().endsWith("/api/media/upload")) uploadCount += 1; });
  await page.route("**/api/conversations", async route => {
    if (route.request().method() === "GET") { markRestoring(); await gate; }
    await route.continue();
  });
  const input = page.getByLabel("选择要上传的附件", { exact: true });
  const pdf = { name: "恢复后的附件.pdf", mimeType: "application/pdf", buffer: textPdf("A restored conversation owns this attachment.") };
  try {
    await page.goto(`${app.origin}/chat?conversationId=${chat.id}`);
    await restoring;
    await expect(input).toBeDisabled();
    // setInputFiles can dispatch a change even on a disabled native input.
    // The operation guard must also cover that path, paste and drag/drop.
    await input.setInputFiles(pdf);
    await page.locator(".composer-input").evaluate(element => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(["image"], "early.png", { type: "image/png" }));
      element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }));
      element.closest("form")!.dispatchEvent(new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true }));
    });
    expect(uploadCount).toBe(0);
    await expect(page.getByRole("list", { name: "已添加的附件", exact: true })).toBeHidden();
    release();
    await expect(page.getByRole("heading", { name: chat.title, exact: true })).toBeVisible();
    await expect(input).toBeEnabled();
    const uploaded = page.waitForResponse(response => response.url().endsWith("/api/media/upload") && response.request().method() === "POST");
    await input.setInputFiles(pdf);
    expect((await uploaded).status()).toBe(201);
    const attachment = page.getByRole("list", { name: "已添加的附件", exact: true }).getByText(pdf.name, { exact: true });
    await expect(attachment).toBeVisible();
    expect(uploadCount).toBe(1);
    await page.reload();
    await expect(attachment).toBeVisible();
    await expect(page.getByRole("heading", { name: chat.title, exact: true })).toBeVisible();
    expect(app.readRows('SELECT id FROM "knowledge_documents"')).toHaveLength(0);
    expect(errors).toEqual([]);
  } finally { release(); }
});

test("mixed chat attachments survive draft reload and restart, send document text and download originals without knowledge ingestion", async ({ page, app }) => {
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  const chat = await openChat(page, app.origin);
  const input = page.getByLabel("选择要上传的附件", { exact: true });
  expect(await input.getAttribute("accept")).toContain(".docx");
  const hours = "Attachment support hours are 09:00 to 18:00.";
  const rollback = "附件发布的回滚窗口为三十分钟。";
  const pdf = textPdf(hours);
  const files = [
    { name: "支持时间.pdf", mimeType: "application/pdf", buffer: pdf },
    { name: "发布说明.docx", mimeType: docxMime, buffer: await wordDocument(rollback) },
    { name: "参考图.png", mimeType: "image/png", buffer: png },
  ];
  await input.setInputFiles(files);
  const attachments = page.getByRole("list", { name: "已添加的附件", exact: true });
  await expect(attachments.getByText("支持时间.pdf", { exact: true })).toBeVisible();
  await expect(attachments.getByText("发布说明.docx", { exact: true })).toBeVisible();
  await expect(attachments.getByRole("img", { name: "参考图.png" })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "正在上传并处理附件" })).toBeHidden();
  // The thumbnails name and remove themselves; the controls below stay one row, without the file names repeated.
  const imagePreview = attachments.getByRole("button", { name: "查看大图 · 参考图.png", exact: true });
  await expect(imagePreview).toHaveAttribute("title", "参考图.png");
  // Nothing beside the tiles: each one's remove shows in its corner when it is pointed at.
  await expect(attachments.getByRole("listitem")).toHaveCount(3);
  const remove = attachments.getByRole("button", { name: "移除附件 支持时间.pdf", exact: true });
  await expect(remove).toHaveCSS("opacity", "0");
  await attachments.getByRole("listitem").filter({ hasText: "支持时间.pdf" }).hover();
  await expect(remove).toHaveCSS("opacity", "1");
  const controls = page.locator(".composer-controls");
  // Only the hidden announcement for screen readers still names them there.
  expect(await controls.evaluate(node => {
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    let shown = "";
    for (let text = walker.nextNode(); text; text = walker.nextNode()) if (!text.parentElement?.closest(".sr-only")) shown += text.nodeValue;
    return shown;
  })).not.toContain("参考图.png");
  expect((await controls.boundingBox())!.height).toBeLessThan(44);
  await page.locator(".composer-surface").screenshot({ path: test.info().outputPath("composer-attachments.png"), animations: "disabled" });
  // An echoed answer would let the follow-up recover the text even if the attachments were lost.
  const question = "OFFLINE_ACKNOWLEDGE 分析这两个文档并比较说明。";
  await page.locator(".composer-input").fill(question);
  await page.reload();
  await expect(page.locator(".composer-input")).toHaveValue(question);
  await expect(attachments.getByText("支持时间.pdf", { exact: true })).toBeVisible();
  expect(app.readRows('SELECT id FROM "knowledge_documents"')).toHaveLength(0);
  expect(app.readRows('SELECT id FROM "document_chunks"')).toHaveLength(0);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect(attachments.locator(".composer-attachment").first()).toHaveCSS("animation-name", "dialog-panel-in");
  await page.setViewportSize({ width: 390, height: 844 });
  await mkdir(screenshots, { recursive: true });
  await page.getByRole("button", { name: "发送", exact: true }).scrollIntoViewIfNeeded();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: join(screenshots, "mobile-draft-dark.png"), animations: "disabled" });
  await page.setViewportSize({ width: 1440, height: 960 });
  await trackChatStreams(page);
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const download = page.getByRole("link", { name: "下载附件 支持时间.pdf", exact: true });
  await expect(download).toBeVisible();
  expect(await waitForChatStream(page)).toBeUndefined();
  await expect.poll(() => app.providerCalls.filter(call => call.stream).length).toBe(1);
  const firstTurn = app.providerCalls.find(call => call.stream)!.messages;
  const firstInput = JSON.stringify(firstTurn.find(message => message.role === "user")?.content);
  expect(firstInput).toContain(hours);
  expect(firstInput).toContain(rollback);
  expect(firstInput).toContain("image_url");
  expect(JSON.stringify(firstTurn)).not.toContain("/api/media/");
  await expect(page.getByRole("button", { name: "停止", exact: true })).toBeHidden();
  const acknowledgement = page.getByText("离线回答：已收到。", { exact: true });
  await expect(acknowledgement).toBeVisible();
  await download.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(screenshots, "desktop-attachments-dark.png"), animations: "disabled" });
  const history = await browserData(page, `/api/conversations/${chat.id}/messages`);
  const stored = history.find(message => message.role === "user").content;
  for (const { name } of files) expect(stored).toContain(name);
  expect(stored).not.toContain("base64");
  expect(stored).not.toContain("09:00");
  expect(stored).not.toContain("三十分钟");
  const href = await download.getAttribute("href");
  const file = await page.request.get(`${app.origin}${href}`);
  expect(file.headers()["content-type"]).toBe("application/pdf");
  expect(file.headers()["content-disposition"]).toContain("attachment;");
  expect(await file.body()).toEqual(pdf);
  expect(app.readRows('SELECT id FROM "knowledge_documents"')).toHaveLength(0);
  const conversation = page.url();
  await page.goto("about:blank");
  await app.restart();
  await page.goto(conversation);
  await expect(download).toBeVisible();
  await expect(acknowledgement).toBeVisible();
  await trackChatStreams(page);
  const followUp = "OFFLINE_ACKNOWLEDGE 继续分析之前附件中的回滚窗口。";
  await page.locator(".composer-input").fill(followUp);
  await page.getByRole("button", { name: "发送", exact: true }).click();
  expect(await waitForChatStream(page)).toBeUndefined();
  await expect.poll(() => app.providerCalls.filter(call => call.stream).length).toBe(2);
  const inputs = app.providerCalls.filter(call => call.stream).at(-1)!.messages
    .filter(message => message.role === "user").map(message => JSON.stringify(message.content));
  expect(inputs).toHaveLength(2);
  expect(inputs[0]).toContain(question);
  expect(inputs[0]).toContain(hours);
  expect(inputs[0]).toContain(rollback);
  expect(inputs[1]).toContain(followUp);
  expect(inputs[1]).not.toContain(hours);
  expect(inputs[1]).not.toContain(rollback);
  expect(inputs[1]).not.toContain("image_url");
  await expect(acknowledgement).toHaveCount(2);
  await expect(page.getByRole("button", { name: "停止", exact: true })).toBeHidden();
  await useLightTheme(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(page.locator(".chat-document-attachment").first()).toHaveCSS("animation-name", "none");
  await page.screenshot({ path: join(screenshots, "desktop-history-light.png"), animations: "disabled" });
  expect(errors).toEqual([]);
});

test("parse errors preserve the draft and document attachments cannot be sent to image mode; failed chat sends can be retried", async ({ page, app }) => {
  await openChat(page, app.origin);
  const input = page.getByLabel("选择要上传的附件", { exact: true });
  const text = page.locator(".composer-input");
  await text.fill("请分析这个附件。");
  const failedParse = page.waitForResponse(response => response.url().endsWith("/api/media/upload") && response.status() === 400);
  await input.setInputFiles({ name: "损坏.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.7\nbroken") });
  await failedParse;
  await expect(text).toHaveValue("请分析这个附件。");
  expect(app.readRows('SELECT id FROM "media_assets"')).toHaveLength(0);
  await expect(input).toBeEnabled();
  await input.setInputFiles({ name: "有效.docx", mimeType: docxMime, buffer: await wordDocument("上传失败重试后也保留的内容。") });
  const attached = page.getByRole("list", { name: "已添加的附件", exact: true });
  await expect(attached.getByText("有效.docx", { exact: true })).toBeVisible();
  const mode = page.getByRole("combobox", { name: "聊天模式", exact: true });
  await mode.click(); await page.getByRole("option", { name: "文生图模式", exact: true }).click();
  expect(await input.getAttribute("accept")).not.toContain("application/pdf");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByText("PDF 和 Word 附件仅支持聊天模式，请移除文档或切回聊天模式。", { exact: true })).toBeVisible();
  await expect(text).toHaveValue("请分析这个附件。");
  await page.getByRole("combobox", { name: "文生图模式", exact: true }).click();
  await page.getByRole("option", { name: "聊天模式", exact: true }).click();
  await page.route("**/api/chat", route => route.fulfill({ status: 503, json: { error: { code: "SERVICE_UNAVAILABLE", message: "Synthetic send unavailable" } } }), { times: 1 });
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(text).toHaveValue("请分析这个附件。");
  await expect(attached.getByText("有效.docx", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect.poll(() => app.providerCalls.filter(call => call.stream).length).toBe(1);
  expect(JSON.stringify(app.providerCalls.find(call => call.stream)!.messages)).toContain("上传失败重试后也保留的内容。");
  await expect(attached).toBeHidden();
  expect(app.readRows('SELECT id FROM "knowledge_documents"')).toHaveLength(0);
});

test("a late failed document send preserves another conversation's attachments and the originating draft", async ({ page, app }) => {
  await openChat(page, app.origin);
  const second = (await browserApi(page, "/api/conversations", "POST", { title: "另一个附件会话" })).body.data;
  await page.reload();
  const input = page.getByLabel("选择要上传的附件", { exact: true });
  const text = page.locator(".composer-input");
  // setInputFiles dispatches change even on a disabled input. Wait for the
  // actual user entry point; restoration guards are exercised above.
  await expect(input).toBeEnabled();
  await input.setInputFiles({ name: "原会话.pdf", mimeType: "application/pdf", buffer: textPdf("Origin attachment only.") });
  await expect(page.getByRole("list", { name: "已添加的附件" }).getByText("原会话.pdf", { exact: true })).toBeVisible();
  await text.fill("分析原会话附件。");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  await page.route("**/api/chat", async route => {
    entered(); await gate;
    await route.fulfill({ status: 503, json: { error: { code: "SERVICE_UNAVAILABLE", message: "Late origin failure" } } });
  }, { times: 1 });
  try {
    await page.getByRole("button", { name: "发送", exact: true }).click(); await started;
    await openRecentConversations(page);
    await page.getByRole("button", { name: /^另一个附件会话/ }).click();
    await expect(text).toHaveValue("");
    await input.setInputFiles({ name: "新会话.docx", mimeType: docxMime, buffer: await wordDocument("Only the second conversation owns this document.") });
    await expect(page.getByRole("list", { name: "已添加的附件" }).getByText("新会话.docx", { exact: true })).toBeVisible();
    await text.fill("分析新会话附件。");
    const response = page.waitForResponse(result => result.url().endsWith("/api/chat") && result.status() === 503);
    release(); await response;
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await expect.poll(() => app.providerCalls.filter(call => call.stream).length).toBe(1);
    const sent = JSON.stringify(app.providerCalls.find(call => call.stream)!.messages);
    expect(sent).toContain("Only the second conversation owns this document.");
    expect(sent).not.toContain("Origin attachment only.");
    await expect(page.getByRole("button", { name: "停止", exact: true })).toBeHidden();
    const rows = await browserData(page, `/api/conversations/${second.id}/messages`);
    expect(rows.filter(row => row.role === "user")).toHaveLength(1);
    await openRecentConversations(page);
    await page.getByRole("button", { name: /^文档附件分析/ }).click();
    await expect(text).toHaveValue("分析原会话附件。");
    await expect(page.getByRole("list", { name: "已添加的附件" }).getByText("原会话.pdf", { exact: true })).toBeVisible();
  } finally { release(); }
});
