import { expect, test } from "@playwright/test";
import { startDesktopWindow } from "../helpers/desktop-window";
import { configureOfflineModels } from "../helpers/model-fixture";

test("memory survives restart before the first topic visit and is sorted just once @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page, server } = session;
    const attempts = () => server.readRows("SELECT source FROM model_requests WHERE source LIKE 'memory-%' ORDER BY rowid");
    await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" }, ["chat"]);
    await page.goto(server.origin + "/chat");
    await page.locator("textarea[data-chat-draft]").fill("OFFLINE_MEMORY_NOTE 请记住我偏好用表格比较方案。");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await expect.poll(() => server.readRows("SELECT revision, topics FROM memory_documents")).toEqual([{ revision: 1, topics: "[]" }]);
    await expect.poll(() => server.readRows("SELECT id FROM agent_runs WHERE status='running'")).toEqual([]);
    await session.restart();
    const reopened = session.page;
    await reopened.goto(server.origin + "/chat");
    await reopened.locator("textarea[data-chat-draft]").fill("OFFLINE_READ_MEMORY");
    await reopened.getByRole("button", { name: "发送", exact: true }).click();
    await expect(reopened.getByText("偏好用表格比较方案。", { exact: true })).toBeVisible();
    await expect.poll(() => server.readRows("SELECT id FROM agent_runs WHERE status='running'")).toEqual([]);
    expect(attempts()).toEqual([{ source: "memory-extraction" }]);
    await reopened.goto(server.origin + "/chat?settings=ria");
    const dialog = reopened.getByRole("dialog");
    await expect(dialog).toContainText("1 条内容 · 主题待整理");
    await dialog.getByRole("button", { name: "查看" }).click();
    await expect(dialog.locator(".memory-source")).toContainText("偏好用表格比较方案。");
    expect(attempts()).toEqual([{ source: "memory-extraction" }]);
    await dialog.getByRole("button", { name: "你的 RiA" }).click();
    await dialog.getByRole("button", { name: "管理" }).click();
    const results = dialog.getByRole("button", { name: "查看整理结果" });
    await expect(results).toBeVisible();
    await expect(dialog.getByText("未归类")).toBeVisible();
    await results.press("Enter");
    await expect(dialog.getByText("表达偏好")).toBeVisible();
    await expect(dialog.getByRole("button", { name: /表达偏好/ }).first()).toBeFocused();
    await reopened.reload();
    await expect(dialog).toContainText("1 个主题 · 1 条内容");
    await dialog.getByRole("button", { name: "管理" }).click();
    await expect(dialog.getByText("表达偏好")).toBeVisible();
    await expect(results).toHaveCount(0);
    expect(attempts()).toEqual([{ source: "memory-extraction" }, { source: "memory-topics" }]);
  } finally { await session.close(); }
});
