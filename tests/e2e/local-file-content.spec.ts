import { expect, test } from "@playwright/test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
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
    expect(errors).toEqual([]);
  } finally {
    await app.close();
    if (dirname(root) !== await realpath(tmpdir()) || !basename(root).startsWith("ria-read-content-")) throw new Error("Unexpected test directory");
    await rm(root, { recursive: true, force: true });
  }
});
