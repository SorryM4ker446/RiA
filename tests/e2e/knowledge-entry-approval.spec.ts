import { expect, test as base, type Page } from "@playwright/test";
import { trackChatStreams, waitForChatStream } from "../helpers/chat-stream";
import { startStandaloneServer } from "../helpers/standalone-server";
import { openWorkspace } from "../helpers/workspace-entry";
import { configureOfflineModels } from "../helpers/model-fixture";
import { browserApi, browserData } from "../helpers/browser-api";

type App = Awaited<ReturnType<typeof startStandaloneServer>>;
const test = base.extend<{ app: App }>({ app: async ({}, provide) => {
  const runtime = await startStandaloneServer({ modelFixture: true });
  try { await provide(runtime); } finally { await runtime.close(); }
} });

async function propose(page: Page, app: App, key: string, value: string) {
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  const chat = (await browserApi(page, "/api/conversations", "POST", { title: "知识条目" })).body.data;
  await page.evaluate(id => localStorage.setItem("chat:last-active-id", id), chat.id);
  await page.goto(`${app.origin}/chat?conversationId=${chat.id}`);
  await page.getByPlaceholder(/输入你的问题/).fill(`OFFLINE_SAVE_ENTRY KEY=${key} VALUE=${value}`);
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const card = page.getByRole("region", { name: "操作审批", exact: true });
  await expect(card.getByRole("button", { name: "批准", exact: true })).toBeEnabled();
  await trackChatStreams(page);
  return card;
}
const entries = async (page: Page) => (await browserData(page, "/api/knowledge")) as { key: string; value: string }[];

test("saving under an existing key shows the text it replaces, and approving replaces that entry", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  expect((await browserApi(page, "/api/knowledge", "POST", { key: "投影仪遥控器", value: "放在前台抽屉。" })).status).toBe(201);
  const card = await propose(page, app, "投影仪遥控器", "现在放在行政室。");
  await expect(card.getByText("保存知识条目", { exact: true })).toBeVisible();
  await expect(card.getByText("替换条目：投影仪遥控器", { exact: true })).toBeVisible();
  // What is being replaced is shown without opening the details.
  const text = page.getByLabel("待保存的条目内容", { exact: true });
  await expect(text.locator('[data-diff-line="removed"]')).toHaveText("- 放在前台抽屉。");
  await expect(text.locator('[data-diff-line="added"]')).toHaveText("+ 现在放在行政室。");
  expect((await entries(page)).filter(entry => entry.key.startsWith("投影仪遥控器")).map(entry => entry.value)).toEqual(["放在前台抽屉。"]);

  await card.getByRole("button", { name: "批准", exact: true }).click();
  await waitForChatStream(page);
  await expect(card).toBeHidden();
  await expect.poll(async () => (await entries(page)).filter(entry => entry.key.startsWith("投影仪遥控器")).map(entry => [entry.key, entry.value]))
    .toEqual([["投影仪遥控器", "现在放在行政室。"]]);
});

test("a new key is shown as a new entry and adds one", async ({ page, app }) => {
  const card = await propose(page, app, "咖啡机", "每周五清洗。");
  await expect(card.getByText("新增条目：咖啡机", { exact: true })).toBeVisible();
  await card.getByRole("button", { name: "批准", exact: true }).click();
  await waitForChatStream(page);
  await expect.poll(async () => (await entries(page)).map(entry => [entry.key, entry.value])).toContainEqual(["咖啡机", "每周五清洗。"]);
});

test("a user can reject a pending write and send revised instructions without granting permission", async ({ page, app }) => {
  const card = await propose(page, app, "保留原件", "不能保存");
  const draft = page.locator("textarea[data-chat-draft]");
  await draft.fill("稍后再问");
  await draft.press("Enter");
  const queue = page.getByRole("list", { name: "排队中的消息" });
  await expect(queue).toContainText("稍后再问");
  await expect(draft).toHaveValue("");
  await expect(card).toBeVisible();
  await queue.getByRole("button", { name: "移除这条排队的消息" }).click();
  await expect(queue).toHaveCount(0);
  await draft.fill("不保存，只解释。");
  await draft.press("Control+Enter");
  await expect(card).toBeVisible();
  await expect(draft).toHaveValue("不保存，只解释。");
  await expect(page.locator('[data-message-role="user"]')).toHaveCount(1);
  const decline = page.getByRole("button", { name: "拒绝待批操作并发送新的引导" });
  await expect(decline).toHaveText("拒绝并引导");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/messages/*/decline", async route => { await gate; await route.continue(); });
  try {
    const pending = page.waitForRequest("**/messages/*/decline");
    await decline.click();
    await pending;
    await expect(decline).toBeDisabled();
    await expect(draft).not.toBeEditable();
    await expect(page.getByRole("button", { name: "排队发送" })).toBeDisabled();
    await draft.press("x");
    await draft.press("Enter");
    await expect(draft).toHaveValue("不保存，只解释。");
    await expect(queue).toHaveCount(0);
    await expect(page.locator('[data-message-role="user"]')).toHaveCount(1);
  } finally { release(); }
  await waitForChatStream(page);
  await expect(card).toBeHidden();
  await expect(draft).toBeEditable();
  await expect(draft).toHaveValue("");
  await expect(page.locator('[data-message-role="user"]')).toHaveCount(2);
  await expect(page.locator('[data-message-role="user"]').last()).toContainText("不保存，只解释。");
  const declined = page.locator('[data-message-role="assistant"]').first();
  await expect(declined).toContainText("有操作未获批准");
  await expect(declined).not.toContainText("未收到最终答复");
  expect((await entries(page)).some(entry => entry.key === "保留原件")).toBe(false);
  await page.reload();
  await expect(page.locator('[data-message-role="assistant"]')).toHaveCount(2);
  await expect(declined).toContainText("有操作未获批准");
  await expect(declined).not.toContainText("未收到最终答复");
  await expect(card).toBeHidden();
});

test("a delayed decline only reserves the draft of its original conversation", async ({ page, app }) => {
  const card = await propose(page, app, "保留原件", "不能保存");
  const [original] = await browserData(page, "/api/conversations");
  const other = (await browserApi(page, "/api/conversations", "POST", { title: "另一会话" })).body.data;
  const open = (id: string) => page.evaluate(detail => window.dispatchEvent(new CustomEvent("ria:open-conversation", { detail })), id);
  const draft = page.locator("textarea[data-chat-draft]");
  await draft.fill("原会话的引导");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/messages/*/decline", async route => { await gate; await route.continue(); });
  const pending = page.waitForRequest("**/messages/*/decline");
  const completed = page.waitForResponse("**/messages/*/decline");
  try {
    await page.getByRole("button", { name: "拒绝待批操作并发送新的引导" }).click();
    await pending;
    await expect(draft).not.toBeEditable();
    await open(other.id);
    await expect(draft).toHaveValue("");
    await expect(draft).toBeEditable();
    await draft.fill("另一会话的草稿");
  } finally { release(); }
  expect((await completed).ok()).toBe(true);
  await expect(draft).toHaveValue("另一会话的草稿");
  await open(original.id);
  await expect(draft).toHaveValue("原会话的引导");
  await expect(draft).toBeEditable();
  await expect(card).toBeHidden();
  await expect(page.locator('[data-message-role="user"]')).toHaveCount(1);
  expect(app.readRows("SELECT id FROM messages WHERE chatId = ?", other.id)).toHaveLength(0);
});
