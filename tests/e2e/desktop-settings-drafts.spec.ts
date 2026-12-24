import { expect, test, type Page } from "@playwright/test";
import { browserApi, browserData } from "../helpers/browser-api";
import { startDesktopWindow } from "../helpers/desktop-window";

async function refocus(page: Page) {
  await page.evaluate(() => {
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new Event("focus"));
  });
}

test("desktop keeps retention edits started while a focus refresh is still reading the backup list @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page, server } = session;
    await page.goto(server.origin + "/chat?settings=backups");
    const days = page.getByLabel("保留天数", { exact: true });
    await expect(days).toBeEnabled();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/api/backups", async route => {
      await gate;
      await route.fulfill({ json: { data: [{ id: "focus-refresh", createdAt: new Date().toISOString(), bytes: 100 }] } });
    }, { times: 1 });
    const reading = page.waitForRequest("**/api/backups");
    await refocus(page);
    await reading;
    try { await days.fill("47"); } finally { release(); }
    await expect(page.getByRole("article", { name: "备份 focus-refresh" })).toBeVisible();
    expect(await days.inputValue()).toBe("47");
    await page.getByRole("tab", { name: "自动化与通知" }).click();
    await page.getByRole("button", { name: "关闭设置", exact: true }).click();
    await page.getByRole("alertdialog", { name: "放弃未保存的更改？" }).getByRole("button", { name: "取消" }).click();
    await page.getByRole("tab", { name: "备份与恢复" }).click();
    await expect(days).toHaveValue("47");
  } finally { await session.close(); }
});

test("desktop waits for a retention save and ignores an older failed focus refresh @desktop", async () => {
  const session = await startDesktopWindow();
  let releaseRead!: () => void, releaseWrite!: () => void;
  const read = new Promise<void>(resolve => { releaseRead = resolve; });
  const write = new Promise<void>(resolve => { releaseWrite = resolve; });
  try {
    const { page, server } = session;
    await page.goto(server.origin + "/chat?settings=backups");
    const days = page.getByLabel("保留天数", { exact: true });
    await expect(days).toBeEnabled();
    await page.route("**/api/backups", async route => {
      await read;
      await route.fulfill({ status: 503, json: { error: { message: "旧的列表读取失败" } } });
    }, { times: 1 });
    const reading = page.waitForRequest("**/api/backups");
    await refocus(page);
    await reading;
    await days.fill("47");
    await page.route("**/api/models", async route => {
      if (route.request().method() === "PATCH") await write;
      await route.continue();
    });
    const saving = page.waitForRequest(request => request.url().endsWith("/api/models") && request.method() === "PATCH");
    await page.getByRole("button", { name: "保存保留策略" }).click();
    expect((await saving).postDataJSON()).toEqual({ changes: [{ path: ["backupRetentionDays"], before: 30, after: 47 }] });
    const close = page.getByRole("button", { name: "关闭设置", exact: true });
    await expect(close).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    releaseWrite();
    await expect(close).toBeEnabled();
    const late = page.waitForResponse("**/api/backups");
    releaseRead();
    await (await late).finished();
    expect((await browserData(page, "/api/models")).backupRetentionDays).toBe(47);
    await expect(page.getByText("旧的列表读取失败")).toHaveCount(0);
    await close.click();
    await expect(days).toBeHidden();
  } finally {
    releaseRead();
    releaseWrite();
    await session.close();
  }
});

test("desktop keeps task limits through a help link and asks before discarding the draft @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page, server } = session;
    await page.goto(server.origin + "/chat?settings=automation");
    const runs = page.getByLabel("每日自动运行次数", { exact: true });
    await expect(runs).toHaveValue("1000");
    await runs.fill("17");
    await refocus(page);
    await page.getByText("这些规则怎么算", { exact: true }).click();
    await page.getByRole("link", { name: "在模型设置里修改。" }).click();
    await expect(page).toHaveURL(/settings=models/);
    await page.getByRole("tab", { name: "自动化与通知" }).click();
    await expect(runs).toBeEnabled();
    expect(await runs.inputValue()).toBe("17");
    await page.keyboard.press("Escape");
    const discard = page.getByRole("alertdialog", { name: "放弃未保存的更改？" });
    await discard.getByRole("button", { name: "取消", exact: true }).click();
    await expect(runs).toHaveValue("17");
    await page.getByRole("button", { name: "关闭设置", exact: true }).click();
    await discard.getByRole("button", { name: "放弃更改", exact: true }).click();
    await expect(runs).toBeHidden();
    expect((await browserData(page, "/api/models")).callLimits.backgroundDailyCalls).toBe(1000);
  } finally { await session.close(); }
});

for (const section of ["backups", "automation"] as const) {
  test(`desktop ${section} retains failed edits, retries and rejects stale saves @desktop`, async () => {
    const session = await startDesktopWindow();
    try {
      const { page, server } = session;
      await page.goto(server.origin + "/chat?settings=" + section);
      const backups = section === "backups";
      const region = page.getByRole("region", { name: backups ? "备份保留策略" : "后台任务规则" });
      const input = region.getByLabel(backups ? "保留天数" : "每日自动运行次数", { exact: true });
      const save = region.getByRole("button", { name: backups ? "保存保留策略" : "保存", exact: true });
      const submit = async (status: number) => {
        const [response] = await Promise.all([
          page.waitForResponse(result => result.url() === server.origin + "/api/models" && result.request().method() === "PATCH"),
          save.click(),
        ]);
        expect(response.status()).toBe(status);
        expect(response.request().postDataJSON()).not.toHaveProperty("library");
      };
      await input.fill("32");
      await page.route("**/api/models", route => route.request().method() === "PATCH"
        ? route.fulfill({ status: 503, json: { error: { message: "暂时无法保存策略" } } })
        : route.continue());
      await submit(503);
      await expect(page.getByRole("alert").filter({ hasText: "暂时无法保存策略" })).toBeVisible();
      await expect(input).toHaveValue("32");
      await page.unroute("**/api/models");

      // A second writer uses the legacy endpoint. An unrelated edit must
      // survive our retry, but a change to our own field must be reported.
      const other = await browserData(page, "/api/models");
      if (backups) other.callLimits.backgroundDailyCalls = 21;
      else other.backupRetentionDays = 21;
      expect((await browserApi(page, "/api/models", "PUT", other)).status).toBe(200);
      await submit(200);
      await expect(page.getByRole("alert").filter({ hasText: "暂时无法保存策略" })).toBeHidden();
      await expect(input).toBeEnabled();
      const current = await browserData(page, "/api/models");
      expect(current.backupRetentionDays).toBe(backups ? 32 : 21);
      expect(current.callLimits.backgroundDailyCalls).toBe(backups ? 21 : 32);
      await input.fill("34");
      if (backups) current.backupRetentionDays = 39;
      else current.callLimits.backgroundDailyCalls = 39;
      expect((await browserApi(page, "/api/models", "PUT", current)).status).toBe(200);
      await submit(409);
      const alert = page.getByRole("dialog").getByRole("alert");
      await expect(alert).toContainText("当前输入已保留");
      await expect(alert).not.toContainText("重新加载会话");
      await expect(input).toBeEnabled();
      await expect(input).toHaveValue("34");
      const stored = await browserData(page, "/api/models");
      expect(backups ? stored.backupRetentionDays : stored.callLimits.backgroundDailyCalls).toBe(39);
      await page.keyboard.press("Escape");
      await expect(page.getByRole("alertdialog", { name: "放弃未保存的更改？" })).toBeVisible();
    } finally { await session.close(); }
  });
}
