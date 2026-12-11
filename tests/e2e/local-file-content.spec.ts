import { expect, test } from "@playwright/test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import sharp from "sharp";
import { browserApi } from "../helpers/browser-api";
import { textPdf, wordDocument } from "../helpers/document-fixtures";
import { configureOfflineModels } from "../helpers/model-fixture";
import { startStandaloneServer } from "../helpers/standalone-server";
import { openWorkspace } from "../helpers/workspace-entry";

test("a chat without a workspace can approve a PNG and document excerpts and deny another read", async ({ page }) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ria-read-content-")));
  const app = await startStandaloneServer({ modelFixture: true });
  try {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.addInitScript(() => {
      Object.defineProperty(window, "riaDesktop", { value: {
        getSettings: async () => ({ locale: "zh-CN" }),
        chooseLocalFile: async () => ({ canceled: false, path: "D:\\资料\\本地样例.png" }),
      } });
      document.addEventListener("transitionrun", event => {
        const element = event.target;
        if (event.propertyName === "grid-template-rows" && element instanceof HTMLElement && element.matches(".reveal") && element.querySelector("#chat-approval-card")) {
          document.documentElement.dataset.approvalTransition = element.dataset.state;
        }
      });
    });
    const png = await sharp({ create: { width: 24, height: 20, channels: 3, background: "#3863b8" } }).png().toBuffer();
    const picture = join(root, "样例 图.png"), pdf = join(root, "交付记录.pdf"), word = join(root, "排班.docx");
    await Promise.all([writeFile(picture, png), writeFile(pdf, textPdf("The handover code is ORCHID-7824.")), writeFile(word, await wordDocument("The shift identifier is CEDAR-2241."))]);
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await openWorkspace(page, app.origin);
    await configureOfflineModels(page, { chat: "google/gemini-3-flash-preview" }, ["chat"]);
    const chat = (await browserApi(page, "/api/conversations", "POST", { title: "读取本地资料" })).body.data;
    await page.goto(`${app.origin}/chat?conversationId=${chat.id}`);
    const composer = page.getByPlaceholder(/输入你的问题/);
    const card = page.getByRole("region", { name: "操作审批", exact: true });
    const approve = card.getByRole("button", { name: "批准", exact: true });
    const tooltip = page.getByRole("tooltip");
    const attach = page.getByRole("button", { name: "选择文件", exact: true });
    await expect(attach).toBeEnabled();
    await attach.focus();
    await expect(tooltip).toHaveText("添加图片、PDF 或 Word 附件");
    await attach.press("Escape");
    await expect(tooltip).toBeHidden();
    const fileChooser = page.waitForEvent("filechooser");
    await attach.click();
    await (await fileChooser).setFiles([]);
    const choosePath = page.getByRole("button", { name: "选择本地文件路径", exact: true });
    await choosePath.hover();
    await expect(tooltip).toHaveText("把本地文件路径插入消息");
    await choosePath.click();
    await expect(composer).toHaveValue(/D:\\资料\\本地样例\.png/);
    await composer.clear();
    await page.getByRole("combobox", { name: "聊天模式" }).hover();
    await expect(tooltip).toHaveText("切换聊天、文生图或视频生成模式");
    await page.getByRole("combobox", { name: "选择模型" }).hover();
    await expect(tooltip).toHaveText(/切换模型 · 当前为 .*Gemini Flash Offline/);
    await page.locator(".approval-rule-picker").hover();
    await expect(tooltip).toHaveText("会改变东西的操作都先问你。");
    const send = async (filename: string) => {
      await composer.fill(`请读取本地文件「${filename}」。`);
      await page.getByRole("button", { name: "发送", exact: true }).click();
      await expect(card.getByText(filename, { exact: true })).toBeVisible();
      await expect(approve).toBeEnabled();
    };
    await send(picture);
    await expect(card.getByText("批准后，当前模型将收到图片内容。")).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-approval-transition", "open");
    expect(JSON.stringify(app.providerCalls)).not.toContain(png.toString("base64"));
    await expect.poll(() => app.readRows("select content from messages where chatId = ? and role = 'assistant'", chat.id)
      .some(row => String(row.content).includes('"state":"approval-requested"'))).toBe(true);
    await app.restart();
    await page.reload();
    await expect(card.getByText(picture, { exact: true })).toBeVisible();
    await approve.click();
    await expect(page.locator("html")).toHaveAttribute("data-approval-transition", "closed");
    await expect(page.getByText("已查看图片。", { exact: true })).toBeVisible();
    expect(JSON.stringify(app.providerCalls)).toContain(png.toString("base64"));
    const reads = () => app.readRows("select output from agent_steps where toolName = 'readExternalProjectFile' and state = 'done'");
    await expect.poll(() => reads().length).toBe(1);
    expect(JSON.stringify(reads())).toContain("local-file-image");
    expect(JSON.stringify(reads())).not.toContain(png.toString("base64"));
    await page.getByLabel(/上下文已用约 .*%/).hover();
    await expect(tooltip).toContainText("上下文");

    await send(pdf);
    await expect(card.getByText("批准后，当前模型将收到文档的文本摘录。")).toBeVisible();
    expect(JSON.stringify(app.providerCalls)).not.toContain("ORCHID-7824");
    await approve.click();
    await expect(page.getByText("第 1 页写的是 ORCHID-7824。", { exact: true })).toBeVisible();

    await page.emulateMedia({ reducedMotion: "reduce" });
    await send(word);
    await expect(card).toHaveCSS("animation-name", "none");
    await expect(page.locator(".reveal").filter({ has: page.locator("#chat-approval-card") })).toHaveCSS("transition-duration", "0s");
    await card.getByRole("button", { name: "拒绝", exact: true }).click();
    await expect(page.getByText("未获得文件内容。", { exact: true })).toBeVisible();
    expect(JSON.stringify(app.providerCalls)).not.toContain("CEDAR-2241");

    await send(word);
    await approve.click();
    await expect(page.getByText("文档写的是 CEDAR-2241。", { exact: true })).toBeVisible();
    const animated = join(root, "动画.gif");
    const rgba = Buffer.from([255, 0, 0, 255, 0, 0, 255, 255]);
    const gif = await sharp(rgba, { raw: { width: 1, height: 2, channels: 4, pageHeight: 1 } }).gif().toBuffer();
    await writeFile(animated, gif);
    await send(animated);
    await expect(card.getByText("批准后，当前模型将收到图片内容。")).toBeVisible();
    await approve.click();
    await expect(page.getByText("已查看图片。", { exact: true })).toHaveCount(2);
    await expect(page.getByText(/动画.gif.*模型查看了动画首帧/)).toBeVisible();
    const firstFrame = await sharp(gif, { pages: 1 }).png().toBuffer();
    expect(JSON.stringify(app.providerCalls)).toContain(firstFrame.toString("base64"));
    expect(errors).toEqual([]);
  } finally {
    await app.close();
    if (dirname(root) !== await realpath(tmpdir()) || !basename(root).startsWith("ria-read-content-")) throw new Error("Unexpected test directory");
    await rm(root, { recursive: true, force: true });
  }
});

test("workspace references select exact paths and a saved WebP preview needs current workspace access", async ({ page }, testInfo) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ria-read-content-")));
  const app = await startStandaloneServer({ modelFixture: true });
  try {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    const original = await sharp({ create: { width: 24, height: 20, channels: 3, background: "#26b348" } }).webp({ lossless: true }).toBuffer();
    await mkdir(join(root, "甲 目录"));
    await mkdir(join(root, "乙 目录"));
    await Promise.all([
      writeFile(join(root, "截图.webp"), original),
      writeFile(join(root, "甲 目录", "同名.txt"), "ALPHA-BOUND-CONTENT"),
      writeFile(join(root, "乙 目录", "同名.txt"), "BRAVO-UNSELECTED-CONTENT"),
      writeFile(join(root, "甲 目录", "AGENTS.md"), "ALPHA-DIRECTORY-RULE"),
      writeFile(join(root, "乙 目录", "AGENTS.md"), "BRAVO-DIRECTORY-RULE"),
    ]);
    await openWorkspace(page, app.origin);
    await configureOfflineModels(page, { chat: "google/gemini-3-flash-preview" }, ["chat"]);
    const grant = (await browserApi(page, "/api/directory-grants", "POST", { path: root })).body.data;
    const template = (await browserApi(page, "/api/assistants", "POST", {
      name: "截图助理", instructions: "核对选中的资料。", tools: ["readProjectFile"], workspaceFileToolsExplicit: true,
    })).body.data;
    const chat = (await browserApi(page, "/api/conversations", "POST", { title: "有工作区的图像", assistantTemplateId: template.id })).body.data;
    expect((await browserApi(page, `/api/conversations/${chat.id}`, "PATCH", { workspaceGrantId: grant.id })).status).toBe(200);
    await page.setViewportSize({ width: 1366, height: 900 });
    await page.goto(`${app.origin}/chat?conversationId=${chat.id}`);
    const composer = page.getByPlaceholder(/输入你的问题/);
    const send = page.getByRole("button", { name: "发送", exact: true });
    await composer.fill("OFFLINE_WORKSPACE_REFERENCE @同名");
    const choices = page.getByRole("listbox", { name: "工作区文件和目录" });
    await expect(choices.getByRole("option", { name: /甲 目录\/同名/ })).toBeVisible();
    await expect(choices.getByRole("option", { name: /乙 目录\/同名/ })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("workspace-reference-desktop.png") });
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(choices).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("workspace-reference-mobile.png") });
    await choices.getByRole("option", { name: /甲 目录\/同名/ }).click();
    await expect(composer).toHaveValue('OFFLINE_WORKSPACE_REFERENCE @"甲 目录/同名.txt" ');
    await send.click();
    await expect(page.getByText("已核对选择的工作区引用。", { exact: true })).toBeVisible();
    const captured = JSON.stringify(app.providerCalls);
    expect(captured).toContain("ALPHA-BOUND-CONTENT");
    expect(captured).toContain("ALPHA-DIRECTORY-RULE");
    expect(captured).not.toContain("BRAVO-UNSELECTED-CONTENT");
    expect(captured).not.toContain("BRAVO-DIRECTORY-RULE");
    await page.reload();
    const fileMessage = page.locator('[data-message-role="user"]').first();
    await fileMessage.hover();
    await fileMessage.getByRole("button", { name: "编辑消息", exact: true }).click();
    await fileMessage.locator("textarea").fill('OFFLINE_WORKSPACE_REFERENCE 重新核对 @"甲 目录/同名.txt"');
    const beforeEdit = app.providerCalls.length;
    await fileMessage.getByRole("button", { name: "保存", exact: true }).click();
    await expect.poll(() => JSON.stringify(app.providerCalls.slice(beforeEdit))).toContain("ALPHA-BOUND-CONTENT");
    await expect(page.getByText("已核对选择的工作区引用。", { exact: true })).toBeVisible();

    await composer.fill("OFFLINE_WORKSPACE_REFERENCE @甲");
    await expect(choices.getByRole("option", { name: /甲 目录/ })).toBeVisible();
    await composer.press("Enter");
    await expect(composer).toHaveValue('OFFLINE_WORKSPACE_REFERENCE @"甲 目录" ');
    await send.click();
    await expect(page.getByText("已核对选择的工作区引用。", { exact: true })).toHaveCount(2);
    const directoryPrompt = JSON.stringify(app.providerCalls.at(-1));
    expect(directoryPrompt).toContain("甲 目录/同名.txt");

    await composer.fill(`OFFLINE_WORKSPACE_IMAGE GRANT_ID=${grant.id}`);
    await send.click();
    await expect(page.getByText("已查看工作区截图。", { exact: true })).toBeVisible();
    const view = page.getByRole("button", { name: "预览原件", exact: true });
    const expected = await sharp(original).png().toBuffer();
    expect(JSON.stringify(app.providerCalls)).toContain(expected.toString("base64"));
    await app.restart();
    await page.reload();
    await expect(view).toBeVisible();
    const previewResponse = page.waitForResponse(response => /\/local-images\/local-/.test(response.url()));
    await view.click();
    const viewer = page.getByRole("dialog", { name: "截图.webp", exact: true });
    await expect(viewer.getByRole("img", { name: "截图.webp", exact: true })).toBeVisible();
    const preview = await previewResponse;
    expect(preview.headers()["content-type"]).toBe("image/png");
    expect(await preview.body()).toEqual(expected);
    expect(page.context().pages()).toHaveLength(1);
    await page.keyboard.press("Escape");
    await expect(viewer).toBeHidden();
    await expect(view).toBeFocused();
    expect((await browserApi(page, `/api/conversations/${chat.id}`, "PATCH", { workspaceGrantId: null })).status).toBe(200);
    expect((await page.request.get(preview.url())).ok()).toBe(false);
    expect(errors).toEqual([]);
  } finally {
    await app.close();
    if (dirname(root) !== await realpath(tmpdir()) || !basename(root).startsWith("ria-read-content-")) throw new Error("Unexpected test directory");
    await rm(root, { recursive: true, force: true });
  }
});
