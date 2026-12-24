import { expect, test } from "@playwright/test";
import { browserApi } from "../helpers/browser-api";
import { startDesktopWindow } from "../helpers/desktop-window";
import { settingsDialog } from "../helpers/settings";

test("home follows the first model and only reloads the list changed by the service @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page, server } = session;
    const chat = await browserApi(page, "/api/conversations", "POST", { title: "旧标题" });
    expect(chat.status).toBe(201);
    const reads: string[] = [];
    page.on("request", request => {
      if (request.method() !== "GET") return;
      const url = new URL(request.url());
      if (["/api/tasks", "/api/models", "/api/notices"].includes(url.pathname)) reads.push(url.pathname + url.search);
    });
    await page.goto(server.origin + "/");
    await expect(page.locator(".home-setup")).toBeVisible();
    await expect(page.locator(".home-pill")).toContainText("旧标题");
    expect(reads.splice(0).sort()).toEqual(["/api/models?view=chat-default", "/api/notices", "/api/tasks"]);
    expect((await browserApi(page, "/api/conversations/" + chat.body.data.id, "PATCH", { title: "新标题" })).status).toBe(200);
    await expect(page.locator(".home-pill")).toContainText("新标题");
    expect(reads).toEqual([]);
    const updated = page.waitForResponse(response => response.request().method() === "GET" && response.url().endsWith("/api/tasks"));
    expect((await browserApi(page, "/api/tasks", "POST", { title: "手动任务", prompt: "记录", timeZone: "UTC" })).status).toBe(201);
    expect((await updated).ok()).toBe(true);
    expect(reads.splice(0)).toEqual(["/api/tasks"]);

    await page.locator(".home-setup button").click();
    const dialog = settingsDialog(page);
    const row = dialog.locator("li").filter({ hasText: "anthropic/claude-opus-4.6" });
    await row.getByRole("button", { name: "添加", exact: true }).click();
    await expect(page.locator(".home-ask")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await page.locator(".home-ask input").fill("新问题");
    await expect(page.locator(".home-ask button")).toBeEnabled();
    expect(reads.filter(path => path === "/api/models?view=chat-default")).toHaveLength(1);
  } finally { await session.close(); }
});

test("home catches up after midnight and a reconnect without losing a question @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page, server } = session;
    await page.addInitScript(() => {
      window.EventSource = class extends EventSource {
        constructor(url: string | URL, options?: EventSourceInit) {
          super(url, options);
          this.addEventListener("ready", () => {
            document.documentElement.dataset.streamReady = "true";
            window.addEventListener("simulateReconnect", () => {
              this.dispatchEvent(new Event("error"));
              this.dispatchEvent(new MessageEvent("ready"));
            }, { once: true });
          }, { once: true });
        }
      };
    });
    await page.clock.setFixedTime(new Date(2040, 0, 1, 23, 50));
    await page.route("**/api/models?view=chat-default", route => route.fulfill({ json: { data: { hasModel: true } } }));
    let count = 0;
    await page.route("**/api/tasks", route => route.fulfill({ json: { data: [{
      id: "one", title: ++count === 3 ? "已重连" : "跨日任务", enabled: true, nextRunAt: new Date(2040, 0, 2, 12).toISOString(),
    }] } }));
    await page.goto(server.origin + "/");
    await expect(page.getByRole("heading", { name: "晚上好" })).toBeVisible();
    const question = page.locator(".home-ask input");
    await question.fill("继续编辑");
    await expect(page.locator(".home-ask button")).toBeEnabled();
    await expect.poll(() => count).toBe(1);
    await expect(page.locator(".home-day")).toHaveCount(0);
    await page.clock.setFixedTime(new Date(2040, 0, 2, 8));
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.getByRole("heading", { name: "早上好" })).toBeVisible();
    await expect(page.locator(".home-day")).toContainText("跨日任务");
    await expect.poll(() => count).toBe(2);
    await expect(page.locator("html")).toHaveAttribute("data-stream-ready", "true");
    await page.evaluate(() => window.dispatchEvent(new Event("simulateReconnect")));
    await expect(page.locator(".home-day")).toContainText("已重连");
    await expect(question).toHaveValue("继续编辑");
    expect(count).toBe(3);
  } finally { await session.close(); }
});

test("home catches task changes between its first read and event subscription @desktop", async () => {
  const session = await startDesktopWindow();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const { page, server } = session;
    await page.route("**/api/conversations/events", async route => { await gate; await route.continue(); });
    const read = () => page.waitForResponse(response => response.request().method() === "GET" && response.url().endsWith("/api/tasks"));
    const initial = read();
    await page.goto(server.origin + "/");
    expect((await (await initial).json()).data).toEqual([]);
    const created = await browserApi(page, "/api/tasks", "POST", { title: "新任务", prompt: "记录", timeZone: "UTC" });
    expect(created.status).toBe(201);
    const fresh = read();
    release();
    expect((await (await fresh).json()).data).toMatchObject([{ id: created.body.data.id }]);
  } finally { release(); await session.close(); }
});
