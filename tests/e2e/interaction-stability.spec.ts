import { test as base, expect, type Page } from "@playwright/test";
import { chatTitle } from "../helpers/chat-header";
import { startStandaloneServer } from "../helpers/standalone-server";
import { openWorkspace } from "../helpers/workspace-entry";
import { configureOfflineModels } from "../helpers/model-fixture";
import { browserApi } from "../helpers/browser-api";
import { conversationList, openRecentConversations } from "../helpers/conversations";
import { settingsDialog } from "../helpers/settings";
import { chooseRowAction, openMenu } from "../helpers/row-menu";
import { chooseOption } from "../helpers/select";
import { expectNoUnexpectedShift, expectSteady, waitForLayoutAnimations, watchLayout } from "../helpers/layout-watch";

/**
 * The interaction inventory: each everyday interaction, watched frame by frame
 * for anything already on screen that moves, flashes or jumps. Only the
 * interaction's own target may change; everything around it stays put.
 */
const test = base.extend<{ app: Awaited<ReturnType<typeof startStandaloneServer>> }>({
  app: async ({}, runTest) => { const app = await startStandaloneServer({ modelFixture: true }); try { await runTest(app); } finally { await app.close(); } },
});

const navigation = (page: Page) => page.getByRole("navigation", { name: "工作区导航" });
// The management page is reached from the sidebar's conversations, below the navigation.
const pageLink = (page: Page, name: string) => name === "管理全部会话"
  ? conversationList(page).getByRole("link", { name, exact: true })
  : navigation(page).getByRole("link", { name, exact: true });

async function conversationWithMessages(page: Page, title: string, count: number) {
  const chat = (await browserApi(page, "/api/conversations", "POST", { title })).body.data;
  for (let index = 0; index < count; index++) {
    await browserApi(page, `/api/conversations/${chat.id}/messages`, "POST", { role: index % 2 ? "assistant" : "user", content: `${title} 的第 ${index + 1} 条消息。`.repeat(6), status: "success" });
  }
  return chat.id as string;
}

// Each check runs as the app usually looks, and again in the light theme with
// reduced motion: things must stay put whether or not they are animated.
const variants = [{ theme: "dark", reducedMotion: "no-preference" }, { theme: "light", reducedMotion: "reduce" }] as const;
for (const variant of variants) test.describe(`${variant.theme} theme, ${variant.reducedMotion === "reduce" ? "reduced motion" : "full motion"}`, () => {
  test.beforeEach(async ({ page }) => {
    await page.emulateMedia({ colorScheme: variant.theme, reducedMotion: variant.reducedMotion });
    await page.addInitScript(theme => localStorage.setItem("ui:theme", theme), variant.theme);
  });

  test("moving between pages keeps the navigation and the content frame still, and each page keeps its scroll", async ({ page, app }) => {
    await openWorkspace(page, app.origin);
    for (let index = 0; index < 30; index++) await browserApi(page, "/api/conversations", "POST", { title: `滚动会话 ${String(index).padStart(2, "0")}` });
    await page.goto(`${app.origin}/`);
    const layout = await watchLayout(page, { navigation: navigation(page), content: ".workspace-content" });
    for (const link of ["聊天", "任务", "管理全部会话", "知识库", "媒体资源库", "助理模板", "首页"]) {
      await pageLink(page, link).click();
      await expect(pageLink(page, link)).toHaveAttribute("aria-current", "page");
    }
    const record = await layout.read();
    expectSteady(record, "navigation");
    expectSteady(record, "content");

    // A long list scrolled part way down is where it was after a trip to chat.
    await pageLink(page, "管理全部会话").click();
    await expect(page.getByRole("article")).toHaveCount(30);
    const content = page.locator(".workspace-content");
    await content.evaluate(node => node.scrollTo({ top: 600, behavior: "instant" }));
    await expect.poll(() => content.evaluate(node => Math.round(node.scrollTop))).toBe(600);
    await navigation(page).getByRole("link", { name: "聊天", exact: true }).click();
    await expect(page.getByPlaceholder(/输入你的问题/)).toBeVisible();
    await pageLink(page, "管理全部会话").click();
    await expect.poll(() => content.evaluate(node => Math.round(node.scrollTop))).toBe(600);
    // Another page starts at its own top rather than inheriting that position.
    await navigation(page).getByRole("link", { name: "任务", exact: true }).click();
    await expect.poll(() => content.evaluate(node => Math.round(node.scrollTop))).toBe(0);
  });

  for (const cpuRate of variant.reducedMotion === "reduce" ? [1] : [1, 6]) test(`switching conversations replaces the transcript without moving the composer or the toolbar${cpuRate > 1 ? " with CPU throttling" : ""}`, async ({ page, app }) => {
    await openWorkspace(page, app.origin);
    await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
    // Off the chat page while the conversations are made: a chat page still reading
    // its list could open, and remember, the first one before the second exists.
    await page.goto(`${app.origin}/`);
    await conversationWithMessages(page, "第一段对话", 4);
    await conversationWithMessages(page, "第二段对话", 6);
    if (cpuRate > 1) {
      const session = await page.context().newCDPSession(page);
      await session.send("Emulation.setCPUThrottlingRate", { rate: cpuRate });
    }
    await page.goto(`${app.origin}/chat`);
    const title = chatTitle(page);
    await expect(title).toHaveText("第二段对话");
    await expect(page.getByText("第二段对话 的第 6 条消息。", { exact: false }).first()).toBeVisible();
    const model = page.getByRole("combobox", { name: "选择模型", exact: true });
    await expect(model).toContainText("Claude Opus Offline");
    // History can arrive before the saved model's width has finished easing.
    // Let ResizeObserver process the label, then wait for the actual transition
    // and its temporary width to clear before watching conversation switching.
    await model.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve, 0))));
    await expect.poll(() => model.evaluate(node => node.style.width === "" && node.getAnimations().length === 0)).toBe(true);
    await page.evaluate(() => {
      const seen = { welcome: false };
      (window as unknown as { switchSeen: typeof seen }).switchSeen = seen;
      new MutationObserver(() => { if (document.querySelector(".chat-welcome")) seen.welcome = true; }).observe(document.body, { childList: true, subtree: true });
    });
    const layout = await watchLayout(page, {
      composer: ".chat-workspace textarea",
      transcript: "[data-testid=message-list]",
      workspace: page.getByRole("button", { name: /选择工作区|工作区：/ }).first(),
      model: '.chat-workspace [aria-label="选择模型"]',
    }, { allowShiftsIn: ["[data-testid=message-list]", ".chat-title-text"] });
    const row = (await openRecentConversations(page)).getByRole("button", { name: /^第一段对话/ });
    await row.click();
    await expect(title).toHaveText("第一段对话");
    await expect(page.getByText("第一段对话 的第 4 条消息。", { exact: false }).first()).toBeVisible();
    // The sidebar stays where it is and marks the conversation now open.
    await expect(row).toHaveAttribute("aria-current", "true");
    const record = await layout.read();
    // The old conversation gives way to the new one directly: no welcome page in between.
    expect(await page.evaluate(() => (window as unknown as { switchSeen: { welcome: boolean } }).switchSeen.welcome)).toBe(false);
    expectSteady(record, "composer");
    expectSteady(record, "transcript");
    expectSteady(record, "workspace", "left");
    expectSteady(record, "model", "left");
    expectNoUnexpectedShift(record);
  });

  test("the settings window keeps its size and its categories still while sections change", async ({ page, app }) => {
    // Reads are counted from the page's first request on. The chat page behind
    // the window loads its own data, which a cold service can take seconds to
    // answer; it must have arrived before anything is watched.
    await page.addInitScript(() => {
      const state = window as unknown as { pendingReads: number; readDelay: number };
      const original = window.fetch.bind(window);
      state.pendingReads = 0;
      state.readDelay = 0;
      window.fetch = async (...args) => {
        state.pendingReads++;
        try { if (state.readDelay) await new Promise(resolve => setTimeout(resolve, state.readDelay)); return await original(...args); }
        finally { state.pendingReads--; }
      };
    });
    await openWorkspace(page, app.origin);
    await page.goto(`${app.origin}/chat`);
    await expect(page.getByText("还没有可用的模型，添加一个就可以开始对话")).toBeVisible();
    await page.waitForFunction(() => (window as unknown as { pendingReads: number }).pendingReads === 0);
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const dialog = settingsDialog(page);
    await expect(dialog).toBeVisible();
    await waitForLayoutAnimations(dialog);
    // Every read now answers late, as on a busy machine, so each section paints
    // its loading state first; each section is then left only after its reads end.
    await page.evaluate(() => { (window as unknown as { readDelay: number }).readDelay = 300; });
    const layout = await watchLayout(page, { window: ".settings-window", categories: dialog.getByRole("tablist"), bar: ".workspace-topbar" });
    for (const section of ["应用偏好", "自动化与通知", "工作区权限", "模型", "用量", "扩展", "备份与恢复", "API 密钥"]) {
      await dialog.getByRole("tab", { name: section, exact: true }).click();
      await expect(dialog.getByRole("tab", { name: section, exact: true })).toHaveAttribute("aria-selected", "true");
      // Two painted frames let the section's effects start its reads; then wait for them to end.
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 0)))));
      await page.waitForFunction(() => (window as unknown as { pendingReads: number }).pendingReads === 0);
    }
    const record = await layout.read();
    expectSteady(record, "window");
    expectSteady(record, "categories");
    expectSteady(record, "bar");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "设置", exact: true })).toBeFocused();
    expectNoUnexpectedShift(record);
  });

  test("a menu opened while another is still shrinking away stays open and keeps focus", async ({ page, app }) => {
    await openWorkspace(page, app.origin);
    for (const title of ["甲会话", "乙会话"]) await browserApi(page, "/api/conversations", "POST", { title });
    await page.goto(`${app.origin}/conversations`);
    const first = page.getByRole("button", { name: "更多操作 甲会话", exact: true });
    const second = page.getByRole("button", { name: "更多操作 乙会话", exact: true });
    await first.click();
    await expect(openMenu(page)).toBeVisible();
    // Closing hands focus back to the trigger only once the menu has gone; the next menu opens before that.
    await page.keyboard.press("Escape");
    await second.click();
    await page.waitForTimeout(400);
    await expect(openMenu(page)).toBeVisible();
    await expect(second).toHaveAttribute("aria-expanded", "true");
    await expect(first).toHaveAttribute("aria-expanded", "false");
    await expect(page.locator(".ui-dropdown-content")).toHaveCount(1);
    expect(await page.evaluate(() => Boolean(document.activeElement?.closest('[role="menu"]')))).toBe(true);
    // Its own trigger pressed again while it shrinks away opens it again.
    await page.keyboard.press("Escape");
    await second.click();
    await page.waitForTimeout(400);
    await expect(openMenu(page)).toBeVisible();
    await expect(page.locator(".ui-dropdown-content")).toHaveCount(1);
    // Leaving it with nowhere else to go, focus returns to its own trigger.
    await page.keyboard.press("Escape");
    await expect(openMenu(page)).toHaveCount(0);
    await expect(second).toBeFocused();
  });

  test("a field focused while a list of options shrinks away keeps the focus and the keys typed into it", async ({ page, app }) => {
    await openWorkspace(page, app.origin);
    await page.goto(`${app.origin}/conversations`);
    const status = page.getByLabel("会话状态");
    const search = page.getByLabel("搜索标题和消息正文");
    // Chosen with nothing else to go to, focus returns to the select.
    await chooseOption(status, "全部");
    await expect(page.getByRole("listbox")).toHaveCount(0);
    await expect(status).toBeFocused();
    // Chosen and straight on to the search field: the list hands focus back only once it has shrunk away, and by
    // then focus is in the field, where it stays.
    await chooseOption(status, "已归档");
    await search.focus();
    await expect(page.getByRole("listbox")).toHaveCount(0);
    await page.waitForTimeout(300);
    await expect(search).toBeFocused();
    await page.keyboard.type("批量");
    await expect(search).toHaveValue("批量");
  });

  test("menus open and close without moving their trigger, and give focus back to it", async ({ page, app }) => {
    await openWorkspace(page, app.origin);
    await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
    await conversationWithMessages(page, "菜单测试", 2);
    await page.goto(`${app.origin}/chat`);
    await expect(chatTitle(page)).toHaveText("菜单测试");
    // The title's menu: it opens below the title without moving it, and gives focus back on Escape.
    const title = page.locator(".chat-title");
    const titleLayout = await watchLayout(page, { title, composer: ".chat-workspace textarea" });
    await title.click();
    await expect(page.getByRole("menu")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(title).toBeFocused();
    const titleRecord = await titleLayout.read();
    expectSteady(titleRecord, "title");
    expectSteady(titleRecord, "composer");
    for (const name of ["选择模型", "聊天模式"]) {
      const trigger = page.getByRole("combobox", { name, exact: true });
      await expect(trigger).toBeEnabled();
      const layout = await watchLayout(page, { trigger, composer: ".chat-workspace textarea" });
      await trigger.click();
      await expect(page.getByRole("listbox")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("listbox")).toHaveCount(0);
      await expect(trigger).toBeFocused();
      const record = await layout.read();
      expectSteady(record, "trigger");
      expectSteady(record, "composer");
    }
  });

  test("switching the interface language keeps the navigation and window frame in place", async ({ page, app }) => {
    await openWorkspace(page, app.origin);
    await page.goto(`${app.origin}/settings`);
    // Measured once the window has finished opening.
    await expect(settingsDialog(page)).toBeVisible();
    await page.waitForFunction(() => document.getAnimations().every(animation => animation.playState !== "running"));
    // The open settings window hides the page from role queries, so the rail is found by its class.
    const layout = await watchLayout(page, { navigation: ".workspace-navigation", window: ".settings-window" });
    await page.getByRole("tab", { name: "应用偏好", exact: true }).click();
    await page.getByRole("combobox", { name: "界面语言", exact: true }).click();
    await page.getByRole("option", { name: "English", exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute("lang", "en-US");
    await page.waitForTimeout(300);
    const record = await layout.read();
    expectSteady(record, "navigation");
    expectSteady(record, "window");
  });

  test("switching the theme repaints without moving anything", async ({ page, app }) => {
    await openWorkspace(page, app.origin);
    await page.goto(`${app.origin}/tasks`);
    await expect(page.getByRole("heading", { name: "任务", exact: true })).toBeVisible();
    // The theme is chosen in the settings, which open over the page; the page underneath is what must hold still.
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("tab", { name: "应用偏好", exact: true }).click();
    const themes = page.getByRole("radiogroup", { name: "主题", exact: true });
    const [current, other] = variant.theme === "dark" ? ["深色", "浅色"] : ["浅色", "深色"];
    await expect(themes.getByRole("radio", { name: current, exact: true })).toBeChecked();
    // Behind the open settings the page is out of reach by role, so its parts are named by selector.
    const layout = await watchLayout(page, { navigation: "nav.workspace-navigation", content: ".workspace-content", title: ".workspace-content h1" });
    const before = await page.locator("html").getAttribute("class");
    await themes.getByRole("radio", { name: other, exact: true }).click();
    await expect.poll(() => page.locator("html").getAttribute("class")).not.toBe(before);
    await themes.getByRole("radio", { name: current, exact: true }).click();
    await expect.poll(() => page.locator("html").getAttribute("class")).toBe(before);
    const record = await layout.read();
    expectSteady(record, "navigation");
    expectSteady(record, "content");
    expectSteady(record, "title");
    expectNoUnexpectedShift(record);
  });

  test("removing a model folds its row away and the next one eases up into its place", async ({ page, app }) => {
    await openWorkspace(page, app.origin);
    await configureOfflineModels(page);
    await page.goto(`${app.origin}/chat?settings=models`);
    const library = page.locator('section[aria-label="我的模型"]');
    const rows = library.locator("li");
    await expect(rows.first()).toBeVisible();
    const count = await rows.count();
    expect(count).toBeGreaterThan(2);
    // A model no mode uses as its default, so removing it needs no other change.
    const target = rows.filter({ hasText: "google/gemini-3-flash-preview" });
    const index = await rows.evaluateAll((items, id) => items.findIndex(item => item.textContent?.includes(id as string)), "google/gemini-3-flash-preview");
    expect(index).toBeLessThan(count - 1);
    const removed = (await target.boundingBox())!;
    const reduced = variant.reducedMotion === "reduce";
    const layout = reduced ? await watchLayout(page, { following: rows.nth(index + 1) }) : null;
    if (!reduced) {
      // Drive the actual removal animation at known times. A slow browser can
      // skip painted frames even when the interpolation itself is continuous.
      await target.evaluate(row => {
        const animate = row.animate.bind(row);
        row.animate = (...args) => {
          const animation = animate(...args);
          animation.pause();
          return animation;
        };
      });
    }
    await chooseRowAction(page, target, "移除");
    let sampled: { slotStart: number; positions: number[] } | null = null;
    if (!reduced) {
      await expect.poll(() => target.evaluate(row => row.getAnimations().some(animation => animation.playState === "paused"))).toBe(true);
      sampled = await target.evaluate(row => {
        const animation = row.getAnimations().find(item => item.playState === "paused")!;
        const duration = Number(animation.effect!.getComputedTiming().duration);
        const following = row.nextElementSibling!;
        const list = row.parentElement!;
        // Measure within the list so scroll anchoring in the settings panel
        // cannot add to or subtract from the row's movement.
        const topInList = (item: Element) => Math.round(item.getBoundingClientRect().top - list.getBoundingClientRect().top);
        animation.currentTime = 0;
        const slotStart = topInList(row);
        const positions = [0, 0.2, 0.4, 0.6, 0.8, 1].map(progress => {
          animation.currentTime = progress * duration;
          return topInList(following);
        });
        animation.finish();
        return { slotStart, positions };
      });
    }
    await expect(rows).toHaveCount(count - 1);
    const tops = sampled ? [...sampled.positions, await rows.nth(index).evaluate(row =>
      Math.round(row.getBoundingClientRect().top - row.parentElement!.getBoundingClientRect().top))]
      : (await layout!.read()).frames.following.map(box => box.top);
    const steps = tops.slice(1).map((top, index) => Math.abs(top - tops[index])).filter(step => step > 0);
    const travel = sampled ? tops[0] - sampled.slotStart : removed.height;
    expect(Math.abs(tops.at(-1)! - tops[0]), tops.join(",")).toBeGreaterThan(travel * 0.9);
    // With reduced motion the row takes its place in one step; otherwise it eases there.
    if (sampled) {
      expect(Math.max(...steps), tops.join(",")).toBeLessThan(travel * 0.6);
      expect(Math.abs(tops.at(-1)! - sampled.positions.at(-1)!)).toBeLessThanOrEqual(1);
      expect(Math.abs(tops.at(-1)! - sampled.slotStart)).toBeLessThanOrEqual(1);
    } else {
      expect(steps, tops.join(",")).toHaveLength(1);
    }
  });
});
