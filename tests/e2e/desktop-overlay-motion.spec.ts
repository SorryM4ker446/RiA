import { expect, test, type Page } from "@playwright/test";
import { startDesktopWindow } from "../helpers/desktop-window";
import { settingsDialog } from "../helpers/settings";

async function settle(page: Page, selector: string) {
  await page.waitForFunction(target => {
    const node = document.querySelector(target);
    return node && !node.getAnimations().some(animation => animation.playState === "running");
  }, selector);
}

for (const reducedMotion of ["no-preference", "reduce"] as const) {
  test(`settings returns keyboard focus and respects a new destination with ${reducedMotion} motion @desktop`, async () => {
    const session = await startDesktopWindow();
    try {
      const { page, server } = session;
      await page.emulateMedia({ reducedMotion });
      await page.goto(server.origin + "/tasks");
      const trigger = page.getByRole("button", { name: "设置", exact: true });
      const dialog = settingsDialog(page);
      await trigger.press("Enter");
      await expect(dialog).toBeFocused();
      await settle(page, ".settings-window");
      const before = await dialog.boundingBox();
      await dialog.getByRole("tab", { name: "备份与恢复" }).click();
      await dialog.getByRole("tab", { name: "自动化与通知" }).click();
      expect(await dialog.boundingBox()).toEqual(before);
      if (reducedMotion === "reduce") expect(await dialog.evaluate(node => node.getAnimations({ subtree: true }).length)).toBe(0);
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(trigger).toBeFocused();
      await trigger.press("Enter");
      await expect(dialog).toBeFocused();
      await page.keyboard.press("Escape");
      await page.waitForURL(server.origin + "/tasks");
      const create = page.getByRole("button", { name: "新建任务", exact: true, includeHidden: true });
      await create.focus();
      await expect(page.locator(".settings-scrim")).toHaveCount(0);
      await expect(dialog).toBeHidden();
      await expect(create).toBeFocused();
    } finally { await session.close(); }
  });

  test(`canceling a nested confirmation returns to the task draft with ${reducedMotion} motion @desktop`, async () => {
    const session = await startDesktopWindow();
    try {
      const { page, server } = session;
      await page.emulateMedia({ reducedMotion });
      await page.goto(server.origin + "/tasks");
      const create = page.getByRole("button", { name: "新建任务", exact: true });
      await create.press("Enter");
      const editor = page.getByRole("dialog", { name: "新建任务", exact: true });
      const field = editor.getByLabel("要做什么", { exact: true });
      await field.fill("原始输入");
      await field.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(1, 3));
      const warning = page.getByRole("alertdialog", { name: "放弃未保存的更改？" });
      for (const how of ["escape", "cancel", "quick", "palette", "on focus"]) await test.step(how, async () => {
        if (how === "on focus") {
          // The first key after focus enters a new layer belongs to that
          // layer, even before its passive effects have been installed.
          await page.evaluate(() => {
            document.addEventListener("focusin", function cancel(event) {
              if (!(event.target instanceof HTMLElement) || !event.target.closest('[role="alertdialog"]')) return;
              document.removeEventListener("focusin", cancel);
              document.body.dataset.dismissedOnFocus = "true";
              event.target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
            });
          });
        }
        await page.keyboard.press("Escape");
        if (how === "on focus") {
          await expect(page.locator("body")).toHaveAttribute("data-dismissed-on-focus", "true");
        } else {
          await expect(warning).toBeVisible();
          if (how !== "quick") await settle(page, ".alert-dialog-content");
          if (how === "palette") {
            await page.keyboard.press("Control+K");
            const palette = page.getByRole("combobox", { name: "命令面板" });
            await expect(palette).toBeFocused();
            await page.keyboard.press("Escape");
            await expect(palette).toBeHidden();
            await expect(warning).toBeVisible();
          }
          if (how === "cancel") await warning.getByRole("button", { name: "取消" }).click();
          else await page.keyboard.press("Escape");
        }
        await expect(warning).toBeHidden();
        await expect(field).toBeFocused();
        expect(await field.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd])).toEqual([1, 3]);
      });
      await page.keyboard.press("Escape");
      await warning.getByRole("button", { name: "放弃更改" }).click();
      await expect(editor).toBeHidden();
      await expect(create).toBeFocused();
    } finally { await session.close(); }
  });
}

test("reopening during exit retains the settings window but starts a clean form after confirmed discard @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page, server } = session;
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.goto(server.origin + "/tasks");
    const trigger = page.getByRole("button", { name: "设置", exact: true });
    await trigger.press("Enter");
    const dialog = settingsDialog(page);
    await expect(dialog).toBeFocused();
    await settle(page, ".settings-window");
    await dialog.getByRole("tab", { name: "备份与恢复" }).click();
    const days = dialog.getByLabel("保留天数", { exact: true });
    await expect(days).toBeEnabled();
    const baseline = await days.inputValue();
    await days.fill("49");
    const question = page.getByRole("alertdialog", { name: "放弃未保存的更改？" });
    await page.keyboard.press("Escape");
    await question.getByRole("button", { name: "取消" }).click();
    await expect(days).toBeFocused();
    await expect(days).toHaveValue("49");
    await dialog.getByRole("tab", { name: "自动化与通知" }).click();
    await dialog.getByRole("tab", { name: "备份与恢复" }).click();
    await expect(days).toHaveValue("49");
    // Back removes the query before the user decides. Keeping the draft in
    // that case must not look like an actual close followed by a new opening.
    await days.focus();
    await page.evaluate(() => history.back());
    await question.getByRole("button", { name: "取消" }).click();
    await expect(page).toHaveURL(/settings=backups/);
    await expect(days).toBeFocused();
    await expect(days).toHaveValue("49");
    await dialog.evaluate(node => {
      node.addEventListener("animationstart", function reverse(event) {
        if (event.target !== node || node.getAttribute("data-state") !== "closed") return;
        node.removeEventListener("animationstart", reverse);
        node.setAttribute("data-reopening", "true");
        history.forward();
      });
    });
    await page.keyboard.press("Escape");
    await question.getByRole("button", { name: "放弃更改" }).click();
    await expect(page.locator('.settings-window[data-reopening=true][data-state=open]')).toBeVisible();
    await settle(page, ".settings-window");
    await expect(days).toHaveValue(baseline);
    await expect(dialog).toBeFocused();
    await expect(page.locator(".settings-scrim")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(question).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await expect(page.locator(".settings-scrim")).toHaveCount(0);
  } finally { await session.close(); }
});

test("a reduced-motion sidebar dismisses without animation events and hands focus back when its settings trigger disappears @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page, server } = session;
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(server.origin + "/tasks");
    const expand = page.getByRole("button", { name: "展开侧边栏" });
    await page.locator(".workspace-rail-docked .rail-header-button").press("Enter");
    await expect(expand).toBeFocused();
    const overlay = page.locator(".rail-peek");
    await expand.hover();
    await expect(overlay).toBeVisible();
    await overlay.getByRole("link", { name: "知识库", exact: true }).hover();
    await page.keyboard.press("Escape");
    await expect(overlay).toHaveCount(0);
    await expand.hover();
    await overlay.getByRole("button", { name: "设置", exact: true }).press("Enter");
    await expect(settingsDialog(page)).toBeFocused();
    await expect(overlay).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(expand).toBeFocused();
    await page.mouse.move(480, 320);
    await expand.hover();
    await overlay.getByRole("button", { name: "固定侧边栏" }).click();
    await expect(overlay).toHaveCount(0);
    await expect(page.locator(".workspace-rail-docked .rail-header-button")).toBeFocused();
  } finally { await session.close(); }
});
