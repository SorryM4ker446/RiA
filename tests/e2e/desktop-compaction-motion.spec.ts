import { expect, test } from "@playwright/test";
import { browserApi, browserData } from "../helpers/browser-api";
import { trackChatStreams, waitForChatStream } from "../helpers/chat-stream";
import { openRecentConversations } from "../helpers/conversations";
import { startDesktopWindow } from "../helpers/desktop-window";
import { configureOfflineModels } from "../helpers/model-fixture";
import { chooseFromSlashMenu, composerInput } from "../helpers/slash-menu";

for (const reducedMotion of ["no-preference", "reduce"] as const) test(`manual compaction leaves the last exchange and input stationary with ${reducedMotion} motion @desktop`, async () => {
  const session = await startDesktopWindow();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const { page, server } = session;
    await page.emulateMedia({ reducedMotion });
    await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
    const chat = await browserApi(page, "/api/conversations", "POST", { title: "整理对话" });
    const id = chat.body.data.id;
    const data = Array.from({ length: 30 }, (_, i) => ({
      id: "turn-" + i, clientMessageId: "turn-" + i, role: i % 2 ? "assistant" : "user",
      content: "第 " + (i + 1) + " 条消息。" + "保留段落的阅读位置，继续查看对话记录。".repeat(5),
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
    }));
    await page.route(`**/api/conversations/${id}/messages`, route => route.fulfill({ json: { data } }));
    await page.route("**/api/tools/run", async route => {
      await gate;
      await route.fulfill({ json: { data: { status: "nothing", freedTokens: 0 } } });
    });
    await page.goto(server.origin + "/chat?conversationId=" + id);
    const list = page.getByTestId("message-list");
    await expect(list.locator("[data-message-id]").last()).toBeInViewport();
    await chooseFromSlashMenu(page, "压缩上下文");
    const frames = await list.evaluateHandle(panel => {
      const row = panel.querySelector('[data-message-id="turn-29"]')!;
      const input = document.querySelector(".chat-dock form")!;
      const samples: number[][] = [];
      let frame: number;
      const sample = () => {
        samples.push([row.getBoundingClientRect().top, input.getBoundingClientRect().top, panel.scrollHeight - panel.scrollTop - panel.clientHeight]);
        frame = requestAnimationFrame(sample);
      };
      sample();
      return () => { cancelAnimationFrame(frame); return samples; };
    });
    await page.getByRole("button", { name: "开始整理", exact: true }).click();
    await expect(list.locator(".reply-pending")).toHaveText("正在整理上下文…");
    await expect(list.locator(".reply-pending")).toBeInViewport();
    release();
    await expect(list.getByRole("status").filter({ hasText: "暂时无需压缩" })).toBeInViewport();
    await expect(list.locator(".compaction-feedback")).toHaveCount(0);
    const samples = await frames.evaluate(stop => stop());
    expect(samples.length).toBeGreaterThan(2);
    for (const index of [0, 1, 2]) {
      const values = samples.map(sample => sample[index]);
      expect(Math.max(...values) - Math.min(...values)).toBeLessThanOrEqual(1);
    }
    expect(Math.abs(samples.at(-1)![2])).toBeLessThanOrEqual(1);
  } finally { release(); await session.close(); }
});

for (const outcome of ["success", "degraded", "stop"] as const) test(`automatic compaction hands off the live status on ${outcome} @desktop`, async () => {
  const session = await startDesktopWindow();
  try {
    const { page, server } = session;
    await page.emulateMedia({ reducedMotion: outcome === "degraded" ? "reduce" : "no-preference" });
    const model = "anthropic/claude-opus-4.6";
    await configureOfflineModels(page, { chat: model });
    const preferences = await browserData(page, "/api/models");
    preferences.contextLimits["openrouter:" + model] = { contextLength: 32_000, maxOutputTokens: 2048 };
    expect((await browserApi(page, "/api/models", "PUT", preferences)).status).toBe(200);
    if (outcome === "stop") await browserApi(page, "/api/conversations", "POST", { title: "其他对话" });
    const chat = await browserApi(page, "/api/conversations", "POST", { title: "接着上一次讨论" });
    const id = chat.body.data.id;
    const notes = "Routine staging notes record packing supplies and cart positions without changing the release checklist. ".repeat(160);
    // The first batch waits for release. In the degraded case the offline
    // provider echoes the next batch, exceeding the allowed summary size.
    const later = outcome === "degraded" ? "" : "OFFLINE_SHORT_HANDOFF ";
    for (let i = 0; i < 18; i++) {
      const saved = await browserApi(page, "/api/conversations/" + id + "/messages", "POST", {
        clientMessageId: "turn-" + i, role: i % 2 ? "assistant" : "user", content: i % 2 ? "Recorded." : (i === 0 ? "OFFLINE_SUMMARY_GATE_packing " : i + " " + later) + notes,
      });
      expect(saved.status).toBe(201);
    }
    await page.goto(server.origin + "/chat?conversationId=" + id);
    const list = page.getByTestId("message-list");
    await expect(list.locator("article")).toHaveCount(18);
    if (outcome !== "stop") await trackChatStreams(page);
    await composerInput(page).fill("继续讨论");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    const status = list.locator(".reply-pending");
    await expect(status).toHaveText("正在整理上下文…");
    await expect(status).toBeInViewport();
    await expect(page.getByRole("button", { name: "停止", exact: true })).toBeEnabled();
    await expect.poll(() => server.providerCalls.some(call => !call.stream && JSON.stringify(call.messages).includes("OFFLINE_SUMMARY_GATE_packing"))).toBe(true);
    if (outcome === "stop") {
      const chats = await openRecentConversations(page);
      await chats.getByRole("button", { name: /^其他对话/ }).click();
      await expect(list.locator(".chat-welcome")).toBeVisible();
      await expect(list.locator(".run-status")).toHaveCount(0);
      await chats.getByRole("button", { name: /^接着上一次讨论/ }).click();
      await expect(status).toHaveText("正在整理上下文…");
      const stopped = page.waitForResponse(response => response.request().method() === "DELETE"
        && new URL(response.url()).pathname === "/api/chat/" + id + "/stream");
      await page.getByRole("button", { name: "停止", exact: true }).click();
      expect((await (await stopped).json()).data.stopped).toBe(true);
      await expect(status).toHaveCount(0);
      await expect(page.getByRole("button", { name: "发送", exact: true })).toBeVisible();
    }
    server.releaseProvider("packing");
    if (outcome === "stop") {
      // The canceled reader need not flush. The summary job may still finish
      // for the next turn, without bringing back the canceled answer.
      await expect.poll(async () => (await browserData(page, "/api/conversations/" + id + "/summary"))?.summary)
        .toContain("Saved earlier packing notes.");
      await expect(list.locator(".run-status")).toHaveCount(0);
      await expect(page.locator(".toast")).toHaveCount(0);
      await expect(list.getByText("离线回答：继续讨论")).toHaveCount(0);
      return;
    }
    await waitForChatStream(page);
    await expect.poll(() => server.providerCalls.some(call => call.stream)).toBe(true);
    await expect(list.getByText("离线回答：继续讨论", { exact: true })).toBeVisible();
    await expect(list.locator(".run-status")).toHaveCount(0);
    await expect(page.locator(".toast")).toHaveCount(0);
    const stored = await browserData(page, "/api/conversations/" + id + "/summary");
    if (outcome === "degraded") {
      expect(stored).toBeNull();
      await expect(list.locator("[data-compaction-marker]")).toHaveCount(0);
      return;
    }
    expect(stored?.summary).toContain("Saved earlier packing notes.");
    await expect(list.locator("[data-compaction-marker]").first()).toBeAttached();
    await page.reload();
    await expect(list.locator("article")).toHaveCount(20);
    const marker = list.locator("[data-compaction-marker]").first();
    await marker.locator("summary").press("Enter");
    await expect(marker.locator(".message-reasoning-body")).toContainText("Saved earlier packing notes.");
    await expect(list.locator(".run-status")).toHaveCount(0);
  } finally { await session.close(); }
});
