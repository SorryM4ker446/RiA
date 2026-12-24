import { MAX_CONTINUATIONS } from "../../src/lib/models/continuation";
import { expect, test } from "@playwright/test";
import { browserApi } from "../helpers/browser-api";
import { startDesktopWindow } from "../helpers/desktop-window";
import { configureOfflineModels } from "../helpers/model-fixture";

test("desktop reload and tray keep one live answer, and stopping a later answer survives restart @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page, desktop, server } = session;
    await expect(page.locator(".desktop-startup")).toHaveCount(0);
    await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" }, ["chat"]);
    const chat = (await browserApi(page, "/api/conversations", "POST", { title: "后台检查" })).body.data;
    const url = server.origin + "/chat?conversationId=" + chat.id;
    const runs = () => server.readRows("SELECT status FROM agent_runs WHERE chatId=? ORDER BY rowid", chat.id).map(row => row.status);
    const replies = () => server.readRows("SELECT status FROM messages WHERE chatId=? AND role='assistant' ORDER BY rowid", chat.id).map(row => row.status);
    await page.goto(url);
    await page.evaluate(() => window.riaDesktop!.saveSettings({ closeBehaviour: "tray" }));
    const draft = page.locator("textarea[data-chat-draft]");
    const stop = page.getByRole("button", { name: "停止", exact: true });
    const send = async (prefix: string) => {
      await draft.fill("OFFLINE_STREAM_GATE_" + prefix);
      await draft.press("Enter");
      await expect(page.locator('[data-message-role="assistant"]').last()).toContainText(prefix + "Start");
      await expect(stop).toBeVisible();
    };
    await send("first");
    await page.reload();
    await expect(stop).toBeVisible();
    expect(runs()).toEqual(["running"]);
    await page.locator('button.desktop-titlebar-interactive[aria-label="关闭"]').click();
    await expect.poll(() => desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible())).toBe(false);
    server.releaseProvider("first");
    await expect.poll(runs).toEqual(["succeeded"]);
    expect(replies()).toEqual(["success"]);
    await desktop.evaluate(({ app }) => { app.emit("activate"); });
    await expect(page.locator('[data-message-role="assistant"]').last()).toContainText("firstEnd");
    await send("second");
    const stopping = page.waitForResponse(response => response.request().method() === "DELETE" && response.url().includes("/stream"));
    await stop.click();
    expect((await (await stopping).json()).data.stopped).toBe(true);
    await expect.poll(runs).toEqual(["succeeded", "cancelled"]);
    expect(replies()).toEqual(["success", "error"]);
    await session.restart();
    await session.page.goto(url);
    const answers = session.page.locator('[data-message-role="assistant"]');
    await expect(answers).toHaveCount(2);
    await expect(answers.last()).toContainText("secondStart");
    await expect(answers.last()).not.toContainText("secondEnd");
    expect(runs()).toEqual(["succeeded", "cancelled"]);
    expect(server.providerCalls.filter(call => call.stream)).toHaveLength(2);
  } finally { await session.close(); }
});

test("desktop keeps a truncated reply and its warning across reload without starting a second run @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page, server } = session;
    await expect(page.locator(".desktop-startup")).toHaveCount(0);
    await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" }, ["chat"]);
    const chat = (await browserApi(page, "/api/conversations", "POST", { title: "部分报告" })).body.data;
    await page.goto(server.origin + "/chat?conversationId=" + chat.id);
    const draft = page.locator("textarea[data-chat-draft]");
    await draft.fill("OFFLINE_OUTPUT_LIMIT");
    await draft.press("Enter");
    const answer = page.locator('[data-message-role="assistant"]');
    const verify = async () => {
      await expect(answer).toHaveCount(1);
      await expect(answer).toContainText("离线回答：OFFLINE_OUTPUT_LIMIT");
      await expect(answer).toContainText("已达到输出上限，报告不完整。");
      await expect(answer).toContainText("（续写片段）".repeat(MAX_CONTINUATIONS));
      expect(server.readRows("SELECT status, stopReason FROM agent_runs WHERE chatId=?", chat.id))
        .toEqual([{ status: "failed", stopReason: "output-limit" }]);
      expect(server.readRows("SELECT status FROM messages WHERE chatId=? AND role='assistant'", chat.id))
        .toEqual([{ status: "error" }]);
    };
    await verify();
    await page.reload();
    await verify();
    expect(server.providerCalls.filter(call => call.stream)).toHaveLength(1 + MAX_CONTINUATIONS);
  } finally { await session.close(); }
});

test("desktop shows the outcome of a background report once after leaving chat @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page, server } = session;
    await expect(page.locator(".desktop-startup")).toHaveCount(0);
    await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" }, ["chat"]);
    const chat = (await browserApi(page, "/api/conversations", "POST", { title: "后台报告" })).body.data;
    const url = server.origin + "/chat?conversationId=" + chat.id;
    await page.goto(url);
    const draft = page.locator("textarea[data-chat-draft]");
    await draft.fill("OFFLINE_SUBAGENT_BG 整理差旅资料");
    await draft.press("Enter");
    await expect.poll(() => server.readRows("SELECT id FROM subagent_runs WHERE chatId=?", chat.id).length).toBe(1);
    await page.goto(server.origin + "/tasks");
    const result = () => server.readRows("SELECT status, delivered FROM subagent_runs WHERE chatId=?", chat.id);
    await expect.poll(result).toEqual([{ status: "done", delivered: 1 }]);
    await page.goto(url);
    await expect(page.getByText("离线回答：后台子代理的报告到了。", { exact: true })).toBeVisible();
    await expect(page.locator(".subagent-card")).toHaveCount(1);
    await expect(page.locator(".subagent-card")).toContainText("待核实");
    expect(result()).toEqual([{ status: "done", delivered: 1 }]);
  } finally { await session.close(); }
});
