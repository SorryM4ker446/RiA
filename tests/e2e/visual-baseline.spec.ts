import { test as base, expect, type Page } from "@playwright/test";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startStandaloneServer } from "../helpers/standalone-server";
import { openWorkspaceForSeeding } from "../helpers/workspace-entry";
import { configureOfflineModels } from "../helpers/model-fixture";
import { browserApi } from "../helpers/browser-api";

/**
 * The screenshot baseline: the main pages as the desktop app shows them, in
 * both themes and both languages. Run on demand with `npm run test:visual`
 * (compare) or `npm run test:visual:update` (record after an intended change);
 * a failure leaves expected, actual and diff images in the report.
 */
const test = base.extend<{ app: Awaited<ReturnType<typeof startStandaloneServer>> }>({
  app: async ({}, runTest) => { const app = await startStandaloneServer({ modelFixture: true }); try { await runTest(app); } finally { await app.close(); } },
});
test.describe.configure({ mode: "serial" });
test.use({ timezoneId: "UTC" });
const visualNow = Date.parse("2026-11-14T15:00:00Z");

async function desktopBridge(page: Page, locale: string) {
  // On the desktop the interface language is a desktop setting, read from here.
  await page.addInitScript(locale => {
    const settings = { locale, hasOpenrouterApiKey: true, hasDeepseekApiKey: false, encryptionAvailable: true, outboundProxyUrl: "", openrouterSiteName: "RiA", openrouterHttpReferer: "", closeBehaviour: "quit", globalHotkey: "Control+Shift+Space", windowBounds: null };
    Object.defineProperty(window, "riaDesktop", { value: {
      getSettings: async () => settings,
      getRuntimeInfo: async () => ({ appVersion: "0.0.0", packaged: true, dataDirectory: "C:/RiA/data", mediaDirectory: "C:/RiA/media", logFile: "C:/RiA/logs/main.log" }),
      saveSettings: async () => ({ settings, restarting: true }),
    } });
  }, locale);
}

/** The same content every run, so only a change to the interface shows up. */
async function seed(page: Page, root: string) {
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  const chatIds: string[] = [];
  for (const title of ["旅行行李清单", "读书笔记：设计心理学", "季度复盘提纲"]) {
    chatIds.push((await browserApi(page, "/api/conversations", "POST", { title })).body.data.id);
  }
  const chatId = chatIds.at(-1)!;
  const lines = ["帮我整理本季度的复盘提纲。", "## 复盘提纲\n\n1. **目标回顾**：对照季度目标逐项核对。\n2. **关键数据**：收入、留存与成本三项。\n3. **问题与改进**：每个问题对应一个负责人。\n\n> 先给结论，再展开细节。"];
  for (const [index, content] of lines.entries()) await browserApi(page, `/api/conversations/${chatId}/messages`, "POST", { role: index ? "assistant" : "user", content, status: "success" });
  // The browser clock cannot fix server timestamps. A time mask follows the
  // width of its label, which changes across days, months and years.
  const db = new DatabaseSync(join(root, "app.db"));
  try {
    const setChatTime = db.prepare("UPDATE chats SET createdAt = ?, updatedAt = ?, lastMessageAt = ? WHERE id = ?");
    for (const [index, id] of chatIds.entries()) {
      const last = visualNow - (chatIds.length - 1 - index) * 10_000;
      expect(setChatTime.run(last - 2_000, last, last, id).changes).toBe(1);
    }
    const messages = db.prepare("UPDATE messages SET createdAt = CASE role WHEN 'user' THEN ? ELSE ? END WHERE chatId = ?")
      .run(visualNow - 1_000, visualNow, chatId);
    expect(messages.changes).toBe(lines.length);
  } finally { db.close(); }
  for (const title of ["复习泛型笔记", "整理周报"]) await browserApi(page, "/api/tasks", "POST", { kind: "prompt", title, prompt: `${title}。`, cron: "0 9 * * *", timeZone: "UTC" });
  await browserApi(page, "/api/knowledge", "POST", { key: "回答风格", value: "先给结论，再列三点理由。" });
  return chatId;
}

const pages: { name: string; path: string; ready: (page: Page) => Promise<void> }[] = [
  { name: "home", path: "/", ready: async page => { await expect(page.locator("main .home-recent").getByText("季度复盘提纲")).toBeVisible(); } },
  { name: "chat", path: "/chat", ready: async page => { await expect(page.getByText("先给结论，再展开细节。")).toBeVisible(); } },
  { name: "tasks", path: "/tasks", ready: async page => { await expect(page.getByTestId("task-item").first()).toBeVisible(); } },
  { name: "conversations", path: "/conversations", ready: async page => { await expect(page.getByRole("article").first()).toBeVisible(); } },
  { name: "knowledge", path: "/knowledge", ready: async page => { await expect(page.getByText("回答风格").first()).toBeVisible(); } },
  { name: "media", path: "/media", ready: async page => { await expect(page.locator("main .empty-state")).toBeVisible(); } },
  { name: "assistants", path: "/assistants", ready: async page => { await expect(page.getByRole("article").first()).toBeVisible(); } },
  { name: "settings-keys", path: "/chat?settings=services", ready: async page => { await expect(page.getByRole("dialog").locator("#service-keys")).toBeVisible(); } },
  { name: "settings-models", path: "/chat?settings=models", ready: async page => { await expect(page.getByRole("dialog").locator("#model-library")).toBeVisible(); } },
];

// A roomy window and one close to the desktop app's minimum width (900px).
const windows = [{ width: 1280, height: 800 }, { width: 960, height: 720 }] as const;
for (const size of windows) for (const locale of ["zh-CN", "en-US"] as const) {
  for (const theme of ["dark", "light"] as const) {
    test(`main pages at ${size.width}px in ${locale} ${theme} @visual`, async ({ page, app }) => {
      test.setTimeout(180_000);
      await page.setViewportSize(size);
      await desktopBridge(page, locale);
      await page.addInitScript(([locale, theme]) => { localStorage.setItem("ui:locale", locale); localStorage.setItem("ui:theme", theme); }, [locale, theme] as const);
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      // A fixed afternoon, so what follows the clock (the home page greets by the hour) is the same in every run.
      await page.clock.setFixedTime(visualNow);
      await openWorkspaceForSeeding(page, app.origin);
      const conversationId = await seed(page, app.root);
      for (const entry of pages) {
        const url = new URL(entry.path, app.origin);
        // The active conversation can differ from the most recently created one.
        if (url.pathname === "/chat") url.searchParams.set("conversationId", conversationId);
        await page.goto(url.href);
        await entry.ready(page);
        await expect(page.locator(".sidebar-chat-title")).toHaveCount(3);
        if (entry.name === "home") await expect(page.locator(".sidebar-chat-row[data-active]")).toHaveCount(0);
        await page.waitForFunction(() => document.fonts.status === "loaded");
        await expect(page).toHaveScreenshot(`${entry.name}-${size.width}-${locale}-${theme}.png`, {
          // Times and dates move with the clock, not with the interface.
          mask: [page.locator("time"), page.locator(".conversation-metadata"), page.locator(".col-meta"), page.locator("[data-relative-time]")],
        });
      }
    });
  }
}
