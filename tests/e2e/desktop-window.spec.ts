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
    const target = crypto.randomUUID();
    const record = { id: crypto.randomUUID(), text: "只补充结论", started: [] };
    const snapshot = (state: "received" | "applied") => ({ type: "data-turn-steering", transient: true,
      data: { target, open: true, records: [{ ...record, state, textOffset: "Reading paragraph.\n\n".repeat(80).trim().length }] } });
    await emit([snapshot("received")]);
    await expect(page.getByText("等待引导生效")).toBeVisible();
    await page.evaluate(() => {
      const observer = new MutationObserver(() => {
        const leaving = document.querySelector(".steering-exit");
        if (!leaving) return;
        document.body.dataset.receiptExit = getComputedStyle(leaving).animationName;
        observer.disconnect();
      });
      observer.observe(document.body, { childList: true, subtree: true });
    });
    await emit([snapshot("applied")]);
    const bubble = row.locator("[data-steering-id]");
    await expect(bubble).toHaveText(record.text);
    await expect(page.locator("body")).toHaveAttribute("data-receipt-exit", reduced ? "none" : "steering-release");
    await expect(page.locator(".steering-exit, .steering-summary")).toHaveCount(0);
    await expect(bubble.locator(".chat-user-bubble")).toHaveCSS("animation-name", reduced ? "none" : "message-rise");
    expect(Math.abs(await panel.evaluate(node => node.scrollTop) - position)).toBeLessThanOrEqual(2);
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

for (const reduced of [false, true]) test(`desktop keeps reasoning and tools with each change of direction (reduced=${reduced}) @desktop`, async () => {
  const session = await startDesktopWindow();
  try {
    const { page } = session;
    await expect(page.locator(".desktop-startup")).toHaveCount(0);
    await page.emulateMedia({ reducedMotion: reduced ? "reduce" : "no-preference" });
    await controlledChatStream(page);
    await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" }, ["chat"]);
    const draft = page.locator("textarea[data-chat-draft]");
    await draft.fill("核对两份文档");
    await draft.press("Enter");
    await expect.poll(() => page.evaluate(() => (window as unknown as StreamWindow).approvalStream.requests.length)).toBe(1);
    const emit = (chunks: object[], finish = false) => page.evaluate(({ chunks, finish }) =>
      (window as unknown as StreamWindow).approvalStream.emit(0, chunks, finish), { chunks, finish });
    const target = crypto.randomUUID();
    const first = { id: crypto.randomUUID(), text: "只检查日期", started: [] };
    const second = { id: crypto.randomUUID(), text: "也检查地点", started: ["readProjectFile"] };
    const third = { id: crypto.randomUUID(), text: "请简短", started: [] };
    const signal = (...records: object[]) => ({ type: "data-turn-steering", transient: true, data: { target, open: true, records } });
    const think = (id: string, delta: string) => [{ type: "reasoning-start", id }, { type: "reasoning-delta", id, delta }];
    const read = (id: string) => ({ type: "tool-input-available", toolCallId: id, toolName: "readProjectFile", input: { path: id + ".md" } });
    const accept = (record: object, reasoningOffset: number, toolCount: number, thinkingMs: number) =>
      ({ ...record, state: "applied", textOffset: 0, reasoningOffset, toolCount, thinkingMs, thinkingKind: "summary" });
    const before = "先确认文档。";
    const middle = "核对时间。";
    const a = accept(first, before.length, 0, 2000);
    const b = accept(second, before.length + middle.length, 1, 5000);
    const c = accept(third, before.length + middle.length, 1, 5000);
    const row = page.locator('[data-message-id="stages"]');
    const thoughts = row.locator(".message-reasoning");
    const bubbles = row.locator("[data-steering-id]");
    const pending = page.locator(".steering-summary");
    await emit([{ type: "start", messageId: "stages" }, { type: "start-step" }, ...think("one", before),
      signal({ ...first, state: "received" })]);
    await expect(thoughts).toHaveAttribute("open", "");
    await expect(pending).toContainText(first.text);
    await expect(bubbles).toHaveCount(0);
    await emit([{ type: "reasoning-end", id: "one" }, { type: "finish-step" }, signal(a),
      { type: "start-step" }, ...think("two", middle), { type: "reasoning-end", id: "two" },
      { type: "message-metadata", messageMetadata: { reasoningElapsedMs: 5000 } }, read("calendar")]);
    await expect(thoughts.nth(0)).not.toHaveAttribute("open", "");
    await expect(thoughts.nth(1)).toHaveAttribute("open", "");
    await expect(thoughts.nth(1).locator("summary")).toContainText("3 秒");
    await expect(bubbles).toHaveText([first.text]);
    await emit([signal(a, { ...second, state: "received" }, { ...third, state: "received" })]);
    await expect(pending).toContainText(third.text);
    await expect(row.locator(".tool-activity")).toContainText("calendar.md");
    await row.evaluate(node => {
      const observer = new MutationObserver(() => {
        const closing = node.querySelector(".tool-activity[data-closing]");
        const list = node.querySelector(".stage-receipts");
        if (closing && list) {
          node.setAttribute("data-receipt-handoff", getComputedStyle(list).display);
          observer.disconnect();
        }
      });
      observer.observe(node, { subtree: true, attributes: true, childList: true });
    });
    await emit([{ type: "tool-output-available", toolCallId: "calendar", output: {} },
      { type: "finish-step" }, signal(a, b, c), { type: "start-step" }, ...think("three", "按新范围核对。")]);
    if (!reduced) await expect(row).toHaveAttribute("data-receipt-handoff", "none");
    await expect(pending).toHaveCount(0);
    await expect(row.locator(".tool-activity")).toHaveCount(0);
    await expect(thoughts).toHaveCount(3);
    await expect(thoughts.nth(1)).not.toHaveAttribute("open", "");
    await expect(thoughts.nth(2)).toHaveAttribute("open", "");
    await expect(row.locator(".message-reasoning-body, [data-steering-id]")).toHaveText([
      before, first.text, /核对时间。.*calendar\.md/, second.text, third.text, "按新范围核对。",
    ]);
    await thoughts.nth(1).locator("summary").press("Enter");
    await expect(thoughts.nth(1).locator(".stage-receipts li")).toBeVisible();
    await emit([{ type: "reasoning-end", id: "three" }, read("location")]);
    await expect(row.locator(".tool-activity")).toContainText("location.md");
    await expect(row.locator(".tool-activity")).not.toContainText("calendar.md");
    await emit([{ type: "tool-output-available", toolCallId: "location", output: {} },
      { type: "finish-step" }, { type: "start-step" }, { type: "text-start", id: "done" },
      { type: "text-delta", id: "done", delta: "周六在书店见。" }, { type: "text-end", id: "done" },
      { type: "finish-step" }, { type: "finish", finishReason: "stop", messageMetadata: {
        steering: [a, b, c], thinking: { kind: "summary", tailKind: "summary", durationMs: 9000 },
      } }], true);
    await expect(row.locator(".tool-activity")).toHaveCount(0);
    await expect(thoughts.nth(1)).toHaveAttribute("open", "");
    await expect(thoughts.nth(2)).not.toHaveAttribute("open", "");
    await expect(thoughts.locator("summary")).toHaveText([/2 秒/, /3 秒.*1 项工具记录/, /4 秒.*1 项工具记录/]);
    await expect(thoughts.nth(2).locator(".stage-receipts li")).toContainText("location.md");
    await expect(row.locator(".markdown-message")).toHaveText("周六在书店见。");
    await expect(bubbles).toHaveCount(3);
  } finally {
    await session.close();
  }
});
