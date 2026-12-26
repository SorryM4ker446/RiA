import { expect, test, type Locator, type Page } from "@playwright/test";
import { DEFAULT_MODEL } from "../../src/config/model";
import { openRecentConversations } from "../helpers/conversations";
import { fixtureLibraryItem, modelsRouteFixture } from "../helpers/model-fixture";

const longTitle = "一个足够长的会话标题，确保侧边栏需要展示被截断的部分";
const longName = "测试模型：用于长上下文和工作区检索的超长模型名称 123456789";

async function openChat(page: Page, name: string) {
  await page.route("**/api/models", route => route.fulfill({ json: modelsRouteFixture(
    [fixtureLibraryItem(DEFAULT_MODEL, ["chat"], { name })], { chat: DEFAULT_MODEL },
  ) }));
  await page.route("**/api/conversations", route => route.fulfill({ json: { data: [{
    id: "sample", title: longTitle, messageCount: 1, lastMessageAt: "2026-10-16T18:00:00Z", approvalRule: "ask",
  }] } }));
  await page.route("**/api/conversations/*/messages", route => route.fulfill({ json: { data: [] } }));
  await page.goto("/chat");
  const model = page.getByRole("combobox", { name: "选择模型" });
  await expect(model).toContainText(name);
  await expect(model).toBeEnabled();
  return model;
}

async function expectDescription(page: Page, trigger: Locator, description: string) {
  const tip = page.getByRole("tooltip");
  await expect(tip).toHaveText([description]);
  await expect(trigger).toHaveAttribute("aria-describedby", (await tip.getAttribute("id"))!);
  await expect(trigger).not.toHaveAttribute("title", /.+/);
}

test("clipped model names and ordinary sidebar text hand off the tooltip without duplicating it", async ({ page }) => {
  const model = await openChat(page, longName);
  const label = model.locator(".truncate");
  await expect.poll(() => label.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true);
  const sidebar = await openRecentConversations(page);
  const title = sidebar.locator(".sidebar-chat-open").getByText(longTitle, { exact: true });
  await title.hover();
  await expect(page.getByRole("tooltip")).toHaveText(longTitle);
  await label.hover();
  await expectDescription(page, model, `切换模型 · 当前为 ${longName}`);
  await expect(page.locator(".app-tooltip")).toHaveCount(0);
  await title.hover();
  await label.hover();
  await expectDescription(page, model, `切换模型 · 当前为 ${longName}`);
  await page.mouse.move(0, 0);
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  await expect(model).not.toHaveAttribute("aria-describedby", /.+/);
});

test("a background tooltip cannot take Escape away from the focused command palette", async ({ page }) => {
  const model = await openChat(page, "Mini");
  const draft = page.locator("textarea[data-chat-draft]");
  await draft.click();
  await page.keyboard.press("Control+K");
  const palette = page.getByRole("combobox", { name: "命令面板" });
  await expect(palette).toBeFocused();
  await palette.dispatchEvent("compositionstart");
  await page.keyboard.press("Escape");
  await palette.dispatchEvent("compositionend");
  await expect(palette).toBeFocused();
  // The palette is non-modal. The pointer can still inspect the page behind it.
  await model.hover();
  await expectDescription(page, model, "切换模型 · 当前为 Mini");
  await expect(palette).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(palette).toHaveCount(0);
  await expect(draft).toBeFocused();
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  await expect(model).not.toHaveAttribute("aria-describedby", /.+/);
});

test("Escape closes shortcut help over an existing tooltip and leaves later hints usable", async ({ page }) => {
  const model = await openChat(page, "Mini");
  const draft = page.locator("textarea[data-chat-draft]");
  await draft.click();
  await model.hover();
  await expectDescription(page, model, "切换模型 · 当前为 Mini");
  await page.keyboard.press("Control+/");
  const help = page.getByRole("dialog", { name: "键盘快捷键", exact: true });
  await expect(help).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(help).toHaveCount(0);
  await expect(draft).toBeFocused();
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  await expect(model).not.toHaveAttribute("aria-describedby", /.+/);
  const mode = page.getByRole("combobox", { name: "聊天模式" });
  await mode.hover();
  await expectDescription(page, mode, "切换聊天、文生图或视频生成模式");
});

test("an unbroken model identifier wraps inside a narrow viewport", async ({ page }) => {
  await page.setViewportSize({ width: 540, height: 600 });
  const name = "model-" + "longname".repeat(15);
  const model = await openChat(page, name);
  await model.hover();
  await expectDescription(page, model, `切换模型 · 当前为 ${name}`);
  await expect.poll(() => page.locator("[data-tooltip-content]").evaluate(element => {
    const box = element.getBoundingClientRect();
    return box.left >= 0 && box.right <= innerWidth && element.scrollWidth <= element.clientWidth;
  })).toBe(true);
});

test("short names, keyboard focus and returning from the model menu keep a single description", async ({ page }) => {
  const model = await openChat(page, "Mini");
  const mode = page.getByRole("combobox", { name: "聊天模式" });
  await mode.hover();
  await expectDescription(page, mode, "切换聊天、文生图或视频生成模式");
  await model.hover();
  await expectDescription(page, model, "切换模型 · 当前为 Mini");
  const approval = page.locator(".approval-rule-picker");
  await approval.hover();
  await expectDescription(page, approval, "直接读取文件，编辑或整理文件前先问你。");
  await expect(page.locator('[data-tooltip-content]:not([data-state="closed"])')).toHaveCSS("max-width", "256px");
  await page.mouse.move(0, 0);
  await mode.focus();
  await page.keyboard.press("Tab");
  await expect(model).toBeFocused();
  await expectDescription(page, model, "切换模型 · 当前为 Mini");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("listbox")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(model).toBeFocused();
  await expectDescription(page, model, "切换模型 · 当前为 Mini");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("tooltip")).toHaveCount(0);
});

test("the disabled model picker describes its remembered name until preferences load", async ({ page }) => {
  await page.addInitScript(name => localStorage.setItem("chat:model-label:chat", name), longName);
  let release!: () => void;
  const settings = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/models", async route => {
    await settings;
    await route.fulfill({ json: modelsRouteFixture([]) });
  });
  await page.route("**/api/conversations", route => route.fulfill({ json: { data: [] } }));
  try {
    await page.goto("/chat");
    const model = page.getByRole("combobox", { name: "选择模型" });
    await expect(model).toBeDisabled();
    await expect(model).toContainText(longName);
    await model.locator(".truncate").hover();
    await expectDescription(page, model, `切换模型 · 当前为 ${longName}`);
    release();
    await expect(model).toBeEnabled();
    await model.hover();
    await expectDescription(page, model, "选择模型");
  } finally {
    release();
  }
});
