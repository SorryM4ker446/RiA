import { expect, test } from "@playwright/test";
import { startDesktopWindow } from "../helpers/desktop-window";
import { settingsDialog } from "../helpers/settings";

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
