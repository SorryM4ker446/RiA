import { expect, test } from "@playwright/test";
import { startDesktopWindow } from "../helpers/desktop-window";
import { waitForLayoutAnimations } from "../helpers/layout-watch";
import { settingsDialog } from "../helpers/settings";
import { browserApi } from "../helpers/browser-api";

test("keyboard shortcuts return through help and the palette or go directly to the composer @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page } = session;
    const search = page.getByRole("button", { name: /搜索会话、页面和操作/ });
    const palette = page.getByRole("combobox", { name: "命令面板" });
    const help = page.getByRole("dialog", { name: "键盘快捷键", exact: true });
    const composer = page.locator("textarea[data-chat-draft]");
    await search.click();
    await expect(palette).toBeFocused();
    await page.keyboard.press("Control+/");
    await expect(help).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(help).toHaveCount(0);
    await expect(palette).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(palette).toHaveCount(0);
    await expect(search).toBeFocused();

    await page.keyboard.press("Control+K");
    await expect(palette).toBeFocused();
    await page.keyboard.press("Shift+Escape");
    await expect(palette).toHaveCount(0);
    await expect(composer).toBeFocused();
    await page.keyboard.type("draft");
    await expect(composer).toHaveValue("draft");
  } finally { await session.close(); }
});

test("settings suspend a pinned palette and restore its original focus path @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page } = session;
    const composer = page.locator("textarea[data-chat-draft]");
    const palette = page.getByRole("combobox", { name: "命令面板" });
    const pin = page.getByRole("button", { name: "固定命令面板", exact: true });
    const settings = settingsDialog(page);
    await composer.click();
    await page.keyboard.press("Control+K");
    await pin.click();
    await palette.fill("API 密钥");
    await page.keyboard.press("Enter");
    await expect(settings).toBeFocused();
    await expect(page.locator(".command-palette")).toHaveCSS("visibility", "hidden");
    await page.keyboard.press("Control+K");
    await expect(settings).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(settings).toBeHidden();
    await expect(palette).toBeFocused();
    await expect(pin).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("Escape");
    await expect(composer).toBeFocused();
  } finally { await session.close(); }
});

test("composer shortcuts above settings never type into the covered draft @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page, server } = session;
    await page.goto(server.origin + "/chat?settings=application");
    const settings = settingsDialog(page);
    const palette = page.getByRole("combobox", { name: "命令面板" });
    const composer = page.locator("textarea[data-chat-draft]");
    await expect(settings).toBeFocused();
    for (const key of ["Shift+Escape", "Enter"]) {
      await page.keyboard.press("Control+K");
      await expect(palette).toBeFocused();
      if (key === "Enter") await palette.fill("聚焦输入框");
      await page.keyboard.press(key);
      await expect(palette).toHaveCount(0);
      await page.keyboard.type("draft");
      await expect(composer).toHaveValue("");
      await expect(settings).toBeFocused();
    }
  } finally { await session.close(); }
});

test("Escape closes the focused palette without canceling the message confirmation beneath it @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page, server } = session;
    const chat = (await browserApi(page, "/api/conversations", "POST", { title: "删除确认" })).body.data;
    await browserApi(page, `/api/conversations/${chat.id}/messages`, "POST", { role: "user", content: "保留这条消息" });
    await page.goto(`${server.origin}/chat?conversationId=${chat.id}`);
    await page.getByText("保留这条消息", { exact: true }).hover();
    await page.getByRole("button", { name: "删除消息", exact: true }).click();
    const confirm = page.getByRole("button", { name: "确认删除" });
    await expect(confirm).toBeVisible();
    await page.keyboard.press("Control+K");
    const palette = page.getByRole("combobox", { name: "命令面板" });
    await expect(palette).toBeFocused();
    await palette.dispatchEvent("compositionstart");
    await page.keyboard.press("Shift+Escape");
    await palette.dispatchEvent("compositionend");
    await expect(palette).toBeFocused();
    await expect(confirm).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(palette).toHaveCount(0);
    await expect(confirm).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(confirm).toHaveCount(0);
    await expect(page.getByText("保留这条消息", { exact: true })).toBeVisible();
  } finally { await session.close(); }
});

test("a late same-name model keeps the palette's keyboard, pointer and accessible target aligned @desktop", async () => {
  const session = await startDesktopWindow();
  let showModels!: () => void, removeModels!: () => void;
  const models = new Promise<void>(resolve => { showModels = resolve; });
  const refresh = new Promise<void>(resolve => { removeModels = resolve; });
  try {
    const { page, server } = session;
    await page.goto(server.origin + "/tasks");
    await expect(page.getByRole("button", { name: "新建任务" })).toBeVisible();
    await page.route("**/api/models", async route => {
      await models;
      await route.fulfill({ json: { data: { library: [{ providerId: "openrouter", modelId: "duplicate", name: "API 密钥", modes: ["chat"] }] } } });
    }, { times: 1 });
    const box = page.getByRole("combobox", { name: "命令面板" });
    const matches = page.getByRole("option", { name: "API 密钥", exact: true });
    const active = page.locator(".command-palette-item.is-active[aria-selected=true]");
    await page.keyboard.press("Control+K");
    await box.fill("API");
    await box.press("ArrowDown");
    await expect(matches).toHaveCount(1);
    const settingsId = (await matches.getAttribute("id"))!;
    showModels();
    await expect(matches).toHaveCount(2);
    await expect(active).toHaveId(settingsId);
    await expect(active).toHaveAccessibleDescription("设置");
    await expect(box).toHaveAttribute("aria-activedescendant", settingsId);
    await matches.first().hover();
    await expect(matches.first()).toHaveAttribute("aria-selected", "true");
    await expect(active).toHaveAccessibleDescription("切换聊天模型");
    await box.press("ArrowDown");
    await expect(active).toHaveId(settingsId);
    for (const key of ["ArrowUp", "Enter"]) await box.dispatchEvent("keydown", { key, isComposing: true });
    await box.dispatchEvent("compositionstart");
    await box.press("Enter");
    await box.dispatchEvent("compositionend");
    await expect(active).toHaveId(settingsId);
    await box.press("Enter");
    const settings = settingsDialog(page);
    await expect(settings.getByRole("tab", { name: "API 密钥", exact: true })).toHaveAttribute("aria-selected", "true");
    await settings.getByRole("button", { name: "关闭设置" }).click();
    await expect(settings).toBeHidden();
    // On reopening, the cached model is selected before this refresh removes it.
    await page.route("**/api/models", async route => {
      await refresh;
      await route.fulfill({ json: { data: { library: [] } } });
    }, { times: 1 });
    await page.keyboard.press("Control+K");
    await box.fill("API");
    await expect(matches.first()).toHaveAttribute("aria-selected", "true");
    removeModels();
    await expect(matches).toHaveCount(1);
    await expect(active).toHaveCount(0);
    await expect(box).not.toHaveAttribute("aria-activedescendant");
    await box.press("Enter");
    await expect(box).toBeFocused();
    await box.press("ArrowUp");
    await expect(active).toHaveText("API 密钥");
  } finally {
    showModels();
    removeModels();
    await session.close();
  }
});

test("a dragged palette stays in view as its results grow and keeps keyboard focus @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page, server } = session;
    await page.goto(server.origin + "/tasks");
    await expect(page.getByRole("button", { name: "新建任务" })).toBeVisible();
    await page.keyboard.press("Control+K");
    const search = page.getByRole("combobox", { name: "命令面板" });
    await search.fill("empty-search-c8a29e");
    await expect(page.getByRole("option")).toHaveCount(0);
    await waitForLayoutAnimations(page.locator(".command-palette"));
    const footer = page.locator(".command-palette-footer");
    const handle = (await footer.boundingBox())!;
    const height = await page.evaluate(() => window.innerHeight);
    await page.mouse.move(handle.x + 40, handle.y + handle.height / 2);
    await page.mouse.down();
    await page.mouse.move(handle.x + 60, height - 2, { steps: 5 });
    await page.mouse.up();
    await expect(footer).toContainText("已固定");
    expect(await footer.evaluate(node => node.getBoundingClientRect().bottom)).toBeGreaterThan(height - 32);
    await search.fill("");
    await expect(page.getByRole("option").first()).toBeVisible();
    await expect.poll(() => footer.evaluate(node => node.getBoundingClientRect().bottom)).toBeLessThanOrEqual(height - 7);
    await search.press("ArrowUp");
    await expect(page.getByRole("option").last()).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("option").last()).toBeInViewport({ ratio: 0.95 });
    await expect(search).toBeFocused();
  } finally { await session.close(); }
});
