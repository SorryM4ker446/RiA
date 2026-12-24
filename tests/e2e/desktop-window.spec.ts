import { expect, test } from "@playwright/test";
import { existsSync } from "node:fs";
import { controlledChatStream, type StreamWindow } from "../helpers/chat-stream";
import { startDesktopWindow } from "../helpers/desktop-window";
import { configureOfflineModels } from "../helpers/model-fixture";

test("desktop caption, shortcuts, tray and quit preserve the draft @desktop", async () => {
  test.skip(process.platform !== "win32", "The custom caption is specific to Windows.");
  const session = await startDesktopWindow();
  try {
    const { desktop, page } = session;
    expect(await desktop.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      return [window.webContents.getBackgroundThrottling(), Reflect.has(globalThis, "measureChat")];
    })).toEqual([true, false]);
    expect(await page.evaluate(() => window.riaDesktop!.startup!.claim())).toBeTruthy();
    await expect(page.locator(".desktop-startup")).toHaveCount(0);
    const caption = page.locator('button.desktop-titlebar-interactive[aria-label="关闭"]');
    await expect(caption).toBeVisible();
    const draft = page.locator("textarea[data-chat-draft]");
    await draft.fill("重开后保留");
    await page.keyboard.press("Control+K");
    const palette = page.getByRole("combobox", { name: "命令面板", exact: true });
    await expect(palette).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(palette).toHaveCount(0);
    await page.evaluate(() => window.riaDesktop!.saveSettings({ closeBehaviour: "tray" }));
    await caption.click();
    await expect.poll(() => desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible())).toBe(false);
    await desktop.evaluate(({ app }) => { app.emit("activate"); });
    await expect.poll(() => desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isFocused())).toBe(true);
    await expect(draft).toHaveValue("重开后保留");
    await page.evaluate(() => window.riaDesktop!.saveSettings({ closeBehaviour: "quit" }));
    const closed = desktop.waitForEvent("close");
    await caption.click();
    await closed;
    await session.restart();
    await expect(session.page.locator("textarea[data-chat-draft]")).toHaveValue("重开后保留");
  } finally {
    await session.close();
  }
  expect(existsSync(session.server.root)).toBe(false);
});

for (const reduced of [false, true]) test(`desktop streamed replies preserve typing and reading position (reduced=${reduced}) @desktop`, async () => {
  const session = await startDesktopWindow();
  try {
    const { page } = session;
    await expect(page.locator(".desktop-startup")).toHaveCount(0);
    await page.emulateMedia({ reducedMotion: reduced ? "reduce" : "no-preference" });
    await controlledChatStream(page);
    await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" }, ["chat"]);
    const draft = page.locator("textarea[data-chat-draft]");
    await draft.fill("检查文档");
    await draft.press("Enter");
    await expect.poll(() => page.evaluate(() => (window as unknown as StreamWindow).approvalStream.requests.length)).toBe(1);
    const emit = (chunks: object[], finish = false) => page.evaluate(({ chunks, finish }) =>
      (window as unknown as StreamWindow).approvalStream.emit(0, chunks, finish), { chunks, finish });
    await emit([
      { type: "start", messageId: "answer" }, { type: "start-step" },
      { type: "reasoning-start", id: "r" }, { type: "reasoning-delta", id: "r", delta: "Check notes.\n".repeat(15) },
      { type: "reasoning-end", id: "r" },
      { type: "tool-input-available", toolCallId: "read", toolName: "readProjectFile", input: { path: "notes.md" } },
    ]);
    const row = page.locator('[data-message-id="answer"]');
    const summary = row.locator(".message-reasoning");
    const tools = row.locator(".tool-activity");
    await expect(summary).toHaveAttribute("open", "");
    await expect(tools).toContainText("notes.md");
    await expect(tools.locator("[data-active] span")).toHaveCSS("animation-name", reduced ? "none" : "thinking-light");
    await row.evaluate(node => {
      const observer = new MutationObserver(() => {
        const exiting = node.querySelector(".tool-activity[data-closing]");
        if (!exiting) return;
        node.setAttribute("data-exit", getComputedStyle(exiting).animationName);
        node.setAttribute("data-overlap", getComputedStyle(exiting).animationPlayState);
        observer.disconnect();
      });
      observer.observe(node, { subtree: true, attributes: true, attributeFilter: ["data-closing"] });
    });
    await draft.fill("下一条草稿");
    await emit([
      { type: "tool-output-available", toolCallId: "read", output: {} }, { type: "finish-step" }, { type: "start-step" },
      { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "Reading paragraph.\n\n".repeat(80) },
    ]);
    await expect(summary).not.toHaveAttribute("open", "");
    await expect(tools).toHaveCount(0);
    if (reduced) {
      await expect(row).toHaveAttribute("data-exit", "none");
    } else {
      await expect(row).toHaveAttribute("data-exit", "tool-activity-out");
      await expect(row).toHaveAttribute("data-overlap", "paused");
    }
    const panel = page.getByTestId("message-list");
    const bottom = () => panel.evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight);
    await expect(row.locator(".markdown-message p")).toHaveCount(80);
    await expect.poll(bottom).toBeLessThanOrEqual(2);
    await panel.hover();
    await page.mouse.wheel(0, -500);
    await expect.poll(bottom).toBeGreaterThan(400);
    const position = await panel.evaluate(node => node.scrollTop);
    await emit([
      { type: "text-delta", id: "t", delta: "Final paragraph." }, { type: "text-end", id: "t" },
      { type: "finish-step" }, { type: "finish", finishReason: "stop" },
    ], true);
    await expect(row).toContainText("Final paragraph.");
    await expect(row.getByRole("button", { name: "删除消息" })).toHaveCount(1);
    await expect(page.getByRole("button", { name: "回到最新", exact: true })).toBeVisible();
    expect(Math.abs(await panel.evaluate(node => node.scrollTop) - position)).toBeLessThanOrEqual(2);
    await expect(draft).toHaveValue("下一条草稿");
  } finally {
    await session.close();
  }
});
