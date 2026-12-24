import { expect, test } from "@playwright/test";
import { browserApi, browserData } from "../helpers/browser-api";
import { startDesktopWindow } from "../helpers/desktop-window";

function gate() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}

test("a pending creation locks the draft and its late receipt leaves another task open @desktop", async () => {
  const session = await startDesktopWindow();
  const stored = gate(), receipt = gate();
  try {
    const { page, server } = session;
    const seed = await browserApi(page, "/api/tasks", "POST", { title: "另一项", prompt: "原始指令", timeZone: "UTC" });
    expect(seed.status).toBe(201);
    await page.goto(server.origin + "/tasks");
    const create = page.getByRole("button", { name: "新建任务", exact: true });
    await create.click();
    const editor = page.getByRole("dialog", { name: "新建任务", exact: true });
    const title = editor.getByLabel("名称", { exact: true });
    const prompt = editor.getByLabel("要做什么", { exact: true });
    await title.fill("保存中的任务");
    await prompt.fill("提交的指令");
    let writes = 0;
    await page.route("**/api/tasks", async route => {
      if (route.request().method() !== "POST") return route.continue();
      writes++;
      const response = await route.fetch();
      stored.release();
      await receipt.ready;
      await route.fulfill({ response });
    });
    await editor.getByRole("button", { name: "创建", exact: true }).click();
    await stored.ready;
    await expect(title).toBeDisabled();
    await expect(prompt).toBeDisabled();
    const repeat = editor.getByRole("combobox", { name: "什么时候运行" });
    await expect(repeat).toBeDisabled();
    // A disabled fieldset does not stop a pointer event on a custom trigger's child.
    await repeat.scrollIntoViewIfNeeded();
    const box = await repeat.locator("span").first().boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await expect(repeat).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByRole("listbox")).toHaveCount(0);
    await editor.locator("form").evaluate(form => (form as HTMLFormElement).requestSubmit());
    await page.keyboard.press("Escape");
    const warning = page.getByRole("alertdialog", { name: "保存仍在进行，关闭编辑器？" });
    await warning.getByRole("button", { name: "取消" }).click();
    await expect(warning).toBeHidden();
    await expect(prompt).toHaveValue("提交的指令");
    await editor.getByRole("button", { name: "关闭", exact: true }).click();
    await warning.getByRole("button", { name: "关闭", exact: true }).click();
    await expect(editor).toBeHidden();
    await expect(create).toBeDisabled();
    await page.getByRole("button", { name: "另一项", exact: true }).click();
    const draft = page.getByRole("dialog", { name: "编辑任务" }).getByLabel("名称", { exact: true });
    await draft.fill("另一项的新输入");
    receipt.release();
    await expect(page.getByText("任务已创建", { exact: true })).toBeVisible();
    await expect(draft).toHaveValue("另一项的新输入");
    expect(writes).toBe(1);
    expect(await browserData(page, "/api/tasks")).toHaveLength(2);
  } finally {
    receipt.release();
    await session.close();
  }
});

test("a refused task update dismisses the pending close question and keeps the draft editable for retry @desktop", async () => {
  const session = await startDesktopWindow();
  const refusal = gate();
  try {
    const { page, server } = session;
    const seed = await browserApi(page, "/api/tasks", "POST", { title: "更新任务", prompt: "原始指令", timeZone: "UTC" });
    expect(seed.status).toBe(201);
    await page.goto(server.origin + "/tasks");
    await page.getByRole("button", { name: "更新任务", exact: true }).click();
    const editor = page.getByRole("dialog", { name: "编辑任务" });
    const prompt = editor.getByLabel("要做什么", { exact: true });
    await prompt.fill("暂存的指令");
    await page.route("**/api/tasks/" + seed.body.data.id, async route => {
      await refusal.ready;
      await route.fulfill({ status: 503, json: { error: { message: "更新暂不可用" } } });
    }, { times: 1 });
    const save = editor.getByRole("button", { name: "保存", exact: true });
    await save.click();
    await expect(prompt).toBeDisabled();
    await page.keyboard.press("Escape");
    const warning = page.getByRole("alertdialog", { name: "保存仍在进行，关闭编辑器？" });
    await expect(warning).toBeVisible();
    refusal.release();
    await expect(warning).toBeHidden();
    await expect(editor.getByRole("alert")).toContainText("更新暂不可用");
    await expect(prompt).toHaveValue("暂存的指令");
    await prompt.fill("重试的指令");
    await save.click();
    await expect(editor).toBeHidden();
    expect(await browserData(page, "/api/tasks")).toMatchObject([{ id: seed.body.data.id, prompt: "重试的指令" }]);
  } finally {
    refusal.release();
    await session.close();
  }
});
