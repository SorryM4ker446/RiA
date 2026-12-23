import { expect, test, type Page } from "@playwright/test";
import { fixtureLibraryItem, modelsRouteFixture } from "../helpers/model-fixture";
import { testPng } from "../helpers/model-provider";

const now = "2026-10-03T00:00:00Z";
const chats = Array.from({ length: 9 }, (_, index) => ({
  id: "session-" + index, title: "Session " + index, lastMessageAt: now, messageCount: 1,
}));
async function open(page: Page) {
  const model = "anthropic/claude-opus-4.6";
  await page.route("**/api/models", route => route.fulfill({ json: modelsRouteFixture([fixtureLibraryItem(model, ["chat"])], { chat: model }) }));
  await page.route("**/api/conversations", route => route.fulfill({ json: { data: chats } }));
  await page.route("**/api/conversations/*/messages", route => {
    const id = new URL(route.request().url()).pathname.split("/").at(-2);
    return route.fulfill({ json: { data: [{
      id: "row-" + id, clientMessageId: "user-" + id, role: "user", content: "Question " + id, createdAt: now,
    }] } });
  });
  await page.goto("/chat?conversationId=session-0");
  await expect(page.getByText("Question session-0", { exact: true })).toBeVisible();
  return page.locator("textarea[data-chat-draft]");
}

async function switchTo(page: Page, index: number) {
  await page.evaluate(detail => window.dispatchEvent(new CustomEvent("ria:open-conversation", { detail })), chats[index].id);
  await expect(page.getByText("Question " + chats[index].id, { exact: true })).toBeVisible();
}

test("a slow sidebar refresh cannot redirect a draft sent after switching back", async ({ page }) => {
  const draft = await open(page);
  const created = { ...chats[0], title: "New destination", id: "created" };
  let release!: () => void;
  const refresh = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/conversations", async route => {
    if (route.request().method() === "POST") return route.fulfill({ status: 201, json: { data: created } });
    await refresh;
    return route.fulfill({ json: { data: [created, ...chats] } });
  });
  await page.route("**/api/chat", route => route.fulfill({ status: 400, json: { error: { code: "VALIDATION_ERROR", message: "Refused" } } }));
  try {
    await page.getByRole("button", { name: "新会话", exact: true }).click();
    await expect(page.getByText("Question created", { exact: true })).toBeVisible();
    await switchTo(page, 0);
    await draft.fill("Only for session zero");
    const post = page.waitForRequest("**/api/chat");
    await draft.press("Enter");
    expect((await post).postDataJSON()).toMatchObject({ id: chats[0].id, chatId: chats[0].id });
    await expect(draft).toHaveValue("Only for session zero");
  } finally { release(); }
});

test("a late creation response cannot undo an explicit switch or take the destination draft", async ({ page }) => {
  const draft = await open(page);
  const created = { ...chats[0], title: "New destination", id: "created" };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/conversations", async route => {
    if (route.request().method() !== "POST") return route.fulfill({ json: { data: [created, ...chats] } });
    await gate;
    await route.fulfill({ status: 201, json: { data: created } });
  });
  const creating = page.waitForRequest(request => request.url().endsWith("/api/conversations") && request.method() === "POST");
  await page.getByRole("button", { name: "新会话", exact: true }).click();
  await creating;
  const refreshed = page.waitForResponse(response => response.url().endsWith("/api/conversations") && response.request().method() === "GET");
  try {
    await switchTo(page, 1);
    await draft.fill("For session one");
  } finally { release(); }
  await (await refreshed).finished();
  await expect(page.getByTestId("message-list")).toContainText("Question session-1");
  await expect(draft).toHaveValue("For session one");
});

test("a pending attachment follows its draft across idle session eviction and reload", async ({ page }) => {
  const draft = await open(page);
  let release!: () => void;
  const upload = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/media/upload", async route => {
    await upload;
    await route.fulfill({ json: { data: [{ url: "/api/media/11111111-1111-4111-8111-111111111111", mediaType: "image/png", filename: "keep.png" }] } });
  });
  await draft.fill("first version");
  const request = page.waitForRequest("**/api/media/upload");
  try {
    await page.getByLabel("选择要上传的附件", { exact: true }).setInputFiles({ name: "keep.png", mimeType: "image/png", buffer: testPng });
    await request;
    for (let index = 1; index < chats.length; index++) await switchTo(page, index);
    await draft.fill("other session");
    await switchTo(page, 0);
    await draft.fill("new version");
  } finally { release(); }
  const attachment = page.locator('.composer-attachments-reveal[data-state="open"] .composer-attachment-remove');
  await expect(attachment).toHaveCount(1);
  await page.reload();
  await expect(draft).toHaveValue("new version");
  await expect(attachment).toHaveCount(1);
  await switchTo(page, 8);
  await expect(draft).toHaveValue("other session");
  await expect(attachment).toHaveCount(0);
});

test("a pending edit cannot be edited again or used by another send until it settles", async ({ page }) => {
  const draft = await open(page);
  const url = "**/api/conversations/session-0/messages/user-session-0";
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route(url, async route => {
    await gate;
    await route.fulfill({ status: 409, json: { error: { message: "Edit refused" } } });
  });
  const patch = page.waitForRequest(url);
  const row = page.locator('[data-message-id="user-session-0"]');
  await row.hover();
  await row.getByRole("button", { name: "编辑消息" }).click();
  await row.locator("textarea").fill("First edit");
  await row.getByRole("button", { name: "保存", exact: true }).click();
  try {
    await patch;
    await expect(row).toContainText("First edit");
    await expect(row.locator('[aria-label="编辑消息"], [aria-label="删除消息"]')).toHaveCount(0);
    await draft.fill("A later message");
    await expect(page.getByRole("button", { name: "发送", exact: true })).toBeDisabled();
    await switchTo(page, 1);
    await expect(page.getByRole("button", { name: "编辑消息" })).toHaveCount(1);
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("ria:open-conversation", { detail: "session-0" })));
    await expect(row).toContainText("First edit");
    await expect(row.locator('[aria-label="编辑消息"], [aria-label="删除消息"]')).toHaveCount(0);
  } finally { release(); }
  await expect(row).toContainText("Question session-0");
  await expect(draft).toHaveValue("A later message");
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeEnabled();
});

test("a delayed edit refusal only rolls back the edited conversation", async ({ page }) => {
  const draft = await open(page);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const url = "**/api/conversations/session-0/messages/user-session-0";
  await page.route(url, async route => {
    await gate;
    await route.fulfill({ status: 409, json: { error: { message: "Original has changed" } } });
  });
  const patch = page.waitForRequest(url);
  const response = page.waitForResponse(url);
  try {
    await page.getByText("Question session-0").hover();
    await page.getByRole("button", { name: "编辑消息" }).click();
    await page.locator("article textarea").fill("Changing zero");
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await patch;
    await switchTo(page, 1);
    await draft.fill("Keep this");
  } finally { release(); }
  await (await response).finished();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(page.getByTestId("message-list")).toContainText("Question session-1");
  await expect(page.getByTestId("message-list")).not.toContainText("Question session-0");
  await expect(page.getByText("Original has changed")).toHaveCount(0);
  await expect(draft).toHaveValue("Keep this");
  await switchTo(page, 0);
  await expect(page.getByText("Changing zero")).toHaveCount(0);
});

test("a delayed deletion failure leaves the selected conversation and the original row intact", async ({ page }) => {
  const draft = await open(page);
  const url = "**/api/conversations/session-0/messages/user-session-0";
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route(url, async route => {
    await gate;
    await route.fulfill({ status: 409, json: { error: { message: "Deletion refused" } } });
  });
  const removing = page.waitForRequest(url);
  await page.getByText("Question session-0").hover();
  await page.getByRole("button", { name: "删除消息", exact: true }).click();
  try {
    await page.getByRole("button", { name: "确认删除", exact: true }).click();
    expect((await removing).method()).toBe("DELETE");
    await switchTo(page, 1);
  } finally { release(); }
  await expect(page.getByText("Deletion refused")).toHaveCount(0);
  await draft.fill("Still in the second conversation");
  await expect(page.getByTestId("message-list")).toContainText("Question session-1");
  await switchTo(page, 0);
  await expect(page.getByText("Question session-0", { exact: true })).toBeVisible();
});
