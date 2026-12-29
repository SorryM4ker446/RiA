import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { browserApi, browserData } from "../helpers/browser-api";
import { startDesktopWindow } from "../helpers/desktop-window";
import { seedHistoricalVideo } from "../helpers/historical-video";
import { configureOfflineModels } from "../helpers/model-fixture";
import { decodeMediaMessage } from "../../src/lib/media/message-codec";

test("inherited video mode keeps old messages paused across an Electron restart and confirms only the first @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { server } = session;
    await configureOfflineModels(session.page, { chat: "anthropic/claude-opus-4.6" }, ["chat"]);
    const chat = (await browserApi(session.page, "/api/conversations", "POST", { title: "待确认的消息" })).body.data;
    const settings = await browserData(session.page, "/api/models");
    await session.page.evaluate(id => {
      window.riaDesktop!.chatStorage!.setItem("ria.chat.queue", JSON.stringify({ [id]: [
        { id: "first", text: "第一条旧消息", attachments: [] },
        { id: "second", text: "第二条旧消息", attachments: [] },
      ] }));
    }, chat.id);
    await session.restart(() => {
      const database = new DatabaseSync(join(server.root, "app.db"));
      try {
        database.prepare("UPDATE account_preferences SET settings = ? WHERE id = 'local'").run(
          JSON.stringify({ ...settings, version: 3, defaultMode: "video", video: { model: null, fallback: null } }));
      } finally { database.close(); }
    });
    const { page } = session;
    await page.goto(server.origin + "/chat?conversationId=" + chat.id);
    const first = page.getByRole("button", { name: "发送第一条", exact: true });
    await expect(first).toBeEnabled();
    await page.reload();
    await expect(first).toBeEnabled();
    await expect(page.locator(".composer-queue-text")).toHaveText(["第一条旧消息", "第二条旧消息"]);
    expect(server.providerCalls).toHaveLength(0);
    await first.click();
    await expect(page.getByText("离线回答：第一条旧消息", { exact: true })).toBeVisible();
    await expect(first).toBeEnabled();
    await expect(page.locator(".composer-queue-text")).toHaveText(["第二条旧消息"]);
    expect((await browserData(page, "/api/conversations/" + chat.id + "/messages")).map(row => row.role)).toEqual(["user", "assistant"]);
  } finally { await session.close(); }
});

test("a saved video plays in Electron after a restart without a generation model @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { server } = session;
    const chat = (await browserApi(session.page, "/api/conversations", "POST", { title: "旧视频会话" })).body.data;
    let id: string;
    await session.restart(() => { id = seedHistoricalVideo(server.root, chat.id); });
    const { page } = session;
    await page.goto(server.origin + "/chat?conversationId=" + chat.id);
    expect((await browserData(page, "/api/conversations/" + chat.id)).queueNeedsReview).toBe(true);
    const video = page.locator("video");
    await expect(video).toHaveAttribute("src", "/api/media/" + id);
    await expect(page.getByPlaceholder(/输入你的问题/)).toBeVisible();
    await expect(page.getByRole("button", { name: "重新生成", exact: true })).toHaveCount(0);
    await video.evaluate(async (player: HTMLVideoElement) => { player.muted = true; await player.play(); });
    await expect.poll(() => video.evaluate((player: HTMLVideoElement) => player.currentTime)).toBeGreaterThan(0);
    const exported = await browserApi(page, "/api/conversations/" + chat.id + "/export?format=json");
    expect(exported.status).toBe(200);
    expect(exported.body.messages).toMatchObject([{ role: "user", text: "旧版视频提示词" }, {
      text: "离线视频", modelId: "retired/clip",
      attachments: [{ assetId: id, mediaType: "video/webm", url: "/api/media/" + id }],
    }]);
    await page.goto(server.origin + "/media?asset=" + id);
    const detail = page.getByRole("region", { name: "媒体详情" });
    await expect(detail).toContainText("无法重新生成此视频");
    await expect(detail.locator("video")).toHaveAttribute("src", "/api/media/" + id);
    expect((await browserData(page, "/api/media/" + id + "/details")).messageReferenceCount).toBe(1);
    const located = await browserApi(page, "/api/media/" + id + "/locate", "POST");
    expect(located.body.data.absolutePath).toMatch(new RegExp(id + "\\.webm$"));
    expect(server.providerCalls).toHaveLength(0);

    // Only an explicit resend starts a new chat turn. The old exchange remains intact.
    await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" }, ["chat"]);
    await page.goto(server.origin + "/chat?conversationId=" + chat.id);
    const prompt = page.locator("article").filter({ has: page.getByText("旧版视频提示词", { exact: true }) });
    await prompt.hover();
    await prompt.getByRole("button", { name: "编辑消息" }).click();
    const editor = page.locator("article").filter({ has: page.locator("textarea") });
    await editor.locator("textarea").fill("请帮我修改文案");
    await editor.getByRole("button", { name: "重新发送", exact: true }).click();
    await expect(page.getByText("离线回答：请帮我修改文案", { exact: true })).toBeVisible();
    await expect(prompt).toBeVisible();
    await expect(video).toHaveAttribute("src", "/api/media/" + id);
    const transcript = await browserApi(page, "/api/conversations/" + chat.id + "/export?format=json");
    expect(transcript.body.messages.slice(0, 2)).toEqual(exported.body.messages);
    expect(transcript.body.messages[2]).toMatchObject({ role: "user", text: "请帮我修改文案" });
  } finally { await session.close(); }
});

test("a historical local video URL survives backup and becomes a durable library reference @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { server } = session;
    const chat = (await browserApi(session.page, "/api/conversations", "POST", { title: "历史链接" })).body.data;
    const current = (await browserApi(session.page, "/api/conversations", "POST", { title: "当前会话" })).body.data;
    await session.page.goto(server.origin + "/chat?conversationId=" + current.id);
    const draft = () => session.page.locator("textarea[data-chat-draft]");
    await draft().fill("当前会话的草稿");
    let id: string;
    // Let the desktop restore another conversation. Opening the target here
    // would migrate its link and bypass the unopened-history case.
    await session.restart(() => { id = seedHistoricalVideo(server.root, chat.id, "videoUrl"); });
    await expect(draft()).toHaveValue("当前会话的草稿");
    await expect(session.page.locator(".desktop-startup")).toHaveCount(0);
    expect(server.readRows("SELECT messageId FROM message_media WHERE assetId = ?", id)).toEqual([]);
    const backup = await browserApi(session.page, "/api/backups", "POST");
    expect(backup.status, JSON.stringify(backup.body.error)).toBe(201);
    expect((await browserData(session.page, "/api/media/" + id + "/details")).messageReferenceCount).toBe(1);
    expect(await browserData(session.page, "/api/media/library?usage=unused")).toEqual([]);
    expect((await browserApi(session.page, "/api/media/" + id, "DELETE")).status).toBe(409);
    for (const restart of [false, true]) {
      if (restart) await session.restart();
      const { page } = session;
      await page.goto(server.origin + "/chat?conversationId=" + chat.id);
      await expect(page.locator("video")).toHaveAttribute("src", "/api/media/" + id);
      const messages = await browserData(page, "/api/conversations/" + chat.id + "/messages");
      const media = decodeMediaMessage(messages[1].content);
      expect(media?.assetId).toBe(id);
      expect(media?.videoUrl).toBeUndefined();
      expect((await browserData(page, "/api/media/" + id + "/details")).messageReferenceCount).toBe(1);
    }
    expect(server.providerCalls).toHaveLength(0);
  } finally { await session.close(); }
});

test("old video failures offer a new message instead of retrying the original in chat @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page, server } = session;
    await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" }, ["chat"]);
    for (const failure of ["视频生成失败，请稍后重试。", "VideoGeneration failed. Please try again later."]) {
      const chat = (await browserApi(page, "/api/conversations", "POST", { title: "失败记录" })).body.data;
      const messages = "/api/conversations/" + chat.id + "/messages";
      const prompt = { role: "user", content: "旧版请求" };
      const reply = { role: "assistant", content: failure, status: "error" };
      for (const row of [prompt, reply]) expect((await browserApi(page, messages, "POST", row)).status).toBe(201);
      await page.goto(server.origin + "/chat?conversationId=" + chat.id);
      await expect(page.getByText(failure, { exact: true })).toBeVisible();
      await expect(page.locator("video")).toHaveCount(0);
      await expect(page.getByText(/无法播放此视频/)).toHaveCount(0);
      await expect(page.getByRole("button", { name: "重新生成", exact: true })).toHaveCount(0);
      const article = page.locator("article").filter({ has: page.getByText(prompt.content, { exact: true }) });
      await article.hover();
      await article.getByRole("button", { name: "编辑消息" }).click();
      await expect(page.getByRole("button", { name: "重新发送", exact: true })).toBeVisible();
      expect(await browserData(page, messages)).toMatchObject([prompt, reply]);
    }
    expect(server.providerCalls).toHaveLength(0);
  } finally { await session.close(); }
});
