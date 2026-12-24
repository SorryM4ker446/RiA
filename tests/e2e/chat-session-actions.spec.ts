import { createHash } from "node:crypto";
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

for (const entry of ["notification", "palette"]) test(`a ${entry} outside the sidebar page cannot drain its queue before the target is confirmed`, async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("ria.chat.queue", JSON.stringify({
    outside: [{ id: "wait-for-settings", text: "Only after confirmation", attachments: [] }],
  })));
  await open(page);
  let reads = 0, sends = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/conversations/outside", async route => {
    if (++reads === 1) {
      await gate;
      return route.fulfill({ status: 503, json: { error: { message: "Cannot read target" } } });
    }
    return route.fulfill({ json: { data: { ...chats[0], id: "outside", title: "Outside" } } });
  });
  await page.route("**/api/chat", route => {
    sends++;
    return route.fulfill({ status: 400, json: { error: { code: "VALIDATION_ERROR", message: "Refused" } } });
  });
  const picker = page.getByLabel("选择要上传的附件", { exact: true });
  try {
    await page.evaluate(source => window.dispatchEvent(source === "notification"
      ? new CustomEvent("ria:open-conversation", { detail: "outside" })
      : new CustomEvent("ria:chat-command", { detail: { type: "open-conversation", id: "outside" } })), entry);
    await expect.poll(() => reads).toBe(1);
    await expect(page.getByText("Question outside", { exact: true })).toBeVisible();
    await expect(picker).toBeDisabled();
  } finally { release(); }
  const retry = page.getByRole("button", { name: "重新加载会话" });
  await expect(retry).toBeVisible();
  expect(sends).toBe(0);
  const posted = page.waitForRequest("**/api/chat");
  await retry.click();
  expect((await posted).postDataJSON()).toMatchObject({ chatId: "outside", id: "outside" });
  await expect.poll(() => sends).toBe(1);
});

test("a late first page cannot strand a conversation selected outside that page", async ({ page }) => {
  const draft = await open(page);
  const created = { ...chats[0], title: "New destination", id: "created" };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/conversations/session-8", route => route.fulfill({ json: { data: chats[8] } }));
  await page.route("**/api/conversations", async route => {
    if (route.request().method() === "POST") return route.fulfill({ status: 201, json: { data: created } });
    await gate;
    return route.fulfill({ json: { data: [created, ...chats.slice(0, 4)], pageInfo: { nextCursor: "older" } } });
  });
  await page.route("**/api/chat", route => route.fulfill({ status: 400, json: { error: { code: "VALIDATION_ERROR", message: "Refused" } } }));
  const firstPage = page.waitForRequest(request => request.url().endsWith("/api/conversations") && request.method() === "GET");
  try {
    await page.getByRole("button", { name: "新会话", exact: true }).click();
    await firstPage;
    await expect(page.getByText("Question created", { exact: true })).toBeVisible();
    await switchTo(page, 8);
  } finally { release(); }
  await expect(page.locator('.sidebar-chat-open').filter({ hasText: "Session 7" })).toHaveCount(0);
  await expect(page.locator('.sidebar-chat-open[aria-current="true"]')).toContainText("Session 8");
  await draft.fill("Still available");
  const post = page.waitForRequest("**/api/chat");
  await draft.press("Enter");
  expect((await post).postDataJSON()).toMatchObject({ id: chats[8].id, chatId: chats[8].id });
});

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

test("a pending New chat cannot take an existing conversation's workspace references", async ({ page }) => {
  const reference = { path: "notes.md", kind: "file", grantId: "original-folder", revision: now };
  const text = 'Explain @"notes.md"';
  await page.addInitScript(({ text, reference }) => {
    localStorage.setItem("ria.chat.draft.session-0", JSON.stringify({ text, workspaceReferences: [reference], attachments: [], updatedAt: Date.now() }));
  }, { text, reference });
  const draft = await open(page);
  await expect(draft).toHaveValue(text);
  const created = { ...chats[0], id: "other-folder", title: "Other folder" };
  let creates = 0, sends = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/conversations", async route => {
    if (route.request().method() !== "POST") return route.fulfill({ json: { data: [created, ...chats] } });
    creates++;
    await gate;
    await route.fulfill({ status: 201, json: { data: created } });
  });
  await page.route("**/api/chat", route => {
    sends++;
    return route.fulfill({ status: 400, json: { error: { code: "VALIDATION_ERROR", message: "Refused" } } });
  });
  const creating = page.waitForRequest(request => request.url().endsWith("/api/conversations") && request.method() === "POST");
  await page.getByRole("button", { name: "新会话", exact: true }).click();
  await creating;
  const post = page.waitForRequest("**/api/chat");
  try {
    await expect(page.getByRole("button", { name: "新会话", exact: true })).toBeDisabled();
    await draft.press("Enter");
  } finally { release(); }
  const body = (await post).postDataJSON();
  expect(body).toMatchObject({ id: "session-0", chatId: "session-0", model: { modelId: "anthropic/claude-opus-4.6" } });
  expect(body.messages.at(-1)).toMatchObject({ metadata: { workspaceReferences: [reference] }, parts: [{ type: "text", text }] });
  await expect(page.getByText("Question other-folder", { exact: true })).toBeVisible();
  await expect(draft).toHaveValue("");
  await switchTo(page, 0);
  await expect(draft).toHaveValue(text);
  expect([creates, sends]).toEqual([1, 1]);
});

test("a first send owns its creation while the user moves to a different conversation", async ({ page }) => {
  const model = "anthropic/claude-opus-4.6";
  const first = { ...chats[0], id: "first", title: "First" };
  let creates = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/models", route => route.fulfill({ json: modelsRouteFixture([fixtureLibraryItem(model, ["chat"])], { chat: model }) }));
  await page.route("**/api/conversations", async route => {
    if (route.request().method() !== "POST") return route.fulfill({ json: { data: creates ? chats : [] } });
    creates++;
    await gate;
    return route.fulfill({ status: 201, json: { data: first } });
  });
  await page.route("**/api/conversations/*/messages", route => route.fulfill({ json: { data: [
    { id: "row", role: "user", content: "Question session-1", createdAt: now },
  ] } }));
  const posts: string[] = [];
  await page.route("**/api/chat", route => {
    const { chatId } = route.request().postDataJSON();
    posts.push(chatId);
    return route.fulfill({ status: 400, json: { error: { code: "VALIDATION_ERROR", message: "Refused" } } });
  });
  await page.goto("/chat");
  const draft = page.locator("textarea[data-chat-draft]");
  await draft.fill("First question");
  const creating = page.waitForRequest(request => request.url().endsWith("/api/conversations") && request.method() === "POST");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await creating;
  try {
    await expect(page.getByRole("button", { name: "新会话", exact: true })).toBeDisabled();
    await switchTo(page, 1);
    await draft.fill("Other question");
    const send = page.getByRole("button", { name: "发送", exact: true });
    await expect(send).toBeEnabled();
    await send.click();
    await expect.poll(() => posts).toEqual(["session-1"]);
    await expect(draft).toHaveValue("Other question");
  } finally { release(); }
  await expect.poll(() => posts).toEqual(["session-1", "first"]);
  await expect(page.getByText("Question session-1", { exact: true })).toBeVisible();
  await expect(draft).toHaveValue("Other question");
  expect(creates).toBe(1);
});

test("a recovered queue drains into its owner during a concurrent New chat", async ({ page }) => {
  const draft = await open(page);
  const created = { ...chats[0], id: "new-target", title: "New chat" };
  let releaseCreation!: () => void, releaseHistory!: () => void;
  const creation = new Promise<void>(resolve => { releaseCreation = resolve; });
  const history = new Promise<void>(resolve => { releaseHistory = resolve; });
  await page.route("**/api/conversations/session-1/messages", async route => {
    await history;
    await route.fallback();
  });
  await page.route("**/api/conversations", async route => {
    if (route.request().method() !== "POST") return route.fulfill({ json: { data: [created, ...chats] } });
    await creation;
    await route.fulfill({ status: 201, json: { data: created } });
  });
  await page.route("**/api/chat", route => route.fulfill({ status: 400, json: { error: { code: "VALIDATION_ERROR", message: "Refused" } } }));
  const read = page.waitForRequest("**/api/conversations/session-1/messages");
  await page.evaluate(() => {
    localStorage.setItem("ria.chat.queue", JSON.stringify({ "session-1": [{ id: "first-in-line", text: "Queued in session one", attachments: [] }] }));
    window.dispatchEvent(new CustomEvent("ria:open-conversation", { detail: "session-1" }));
  });
  await read;
  const creating = page.waitForRequest(request => request.url().endsWith("/api/conversations") && request.method() === "POST");
  await page.getByRole("button", { name: "新会话", exact: true }).click();
  await creating;
  try {
    const post = page.waitForRequest("**/api/chat");
    releaseHistory();
    const body = (await post).postDataJSON();
    expect(body).toMatchObject({ id: "session-1", chatId: "session-1" });
    expect(body.messages.at(-1)).toMatchObject({ id: "first-in-line", parts: [{ type: "text", text: "Queued in session one" }] });
    await expect(draft).toHaveValue("Queued in session one");
  } finally { releaseCreation(); }
  await expect(page.getByText("Question new-target", { exact: true })).toBeVisible();
  await expect(draft).toHaveValue("");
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

for (const archived of [true, false]) test(`a refresh revokes the selected conversation only after confirming its removal elsewhere (archived=${archived})`, async ({ page }) => {
  const draft = await open(page);
  await draft.fill("Private draft");
  const url = "**/api/conversations/session-0";
  let removed = false;
  await page.route("**/api/conversations", route => route.fulfill({ json: { data: chats.slice(1) } }));
  await page.route(url, route => {
    if (!removed) return route.fulfill({ json: { data: chats[0] } });
    return archived ? route.fulfill({ json: { data: { ...chats[0], archived: true } } })
      : route.fulfill({ status: 404, json: { error: { code: "NOT_FOUND" } } });
  });
  const refresh = async () => {
    const detail = page.waitForResponse(url);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await (await detail).finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  };
  await refresh();
  await expect(draft).toHaveValue("Private draft");
  await expect(page.getByText("Question session-0", { exact: true })).toBeVisible();
  removed = true;
  await refresh();
  await expect(page.getByText("Question session-1", { exact: true })).toBeVisible();
  await expect(draft).toHaveValue("");
  if (archived) expect(await page.evaluate(() => JSON.parse(localStorage.getItem("ria.chat.draft.session-0")!).text)).toBe("Private draft");
});

test("an open editor keeps its original question and tail when a refresh replaces the branch", async ({ page }) => {
  await open(page);
  const row = page.locator('[data-message-id="user-session-0"]');
  await row.hover();
  await row.getByRole("button", { name: "编辑消息" }).click();
  await row.locator("textarea").fill("My draft");
  await page.route("**/api/conversations/session-0/messages", route => route.fulfill({ json: { data: [
    { id: "row-session-0", clientMessageId: "user-session-0", role: "user", content: "New question", createdAt: now },
    { id: "new-reply", role: "assistant", content: "New answer", createdAt: now },
  ] } }));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByText("New answer", { exact: true })).toBeVisible();
  await expect(row.locator("textarea")).toHaveValue("My draft");
  const url = "**/api/conversations/session-0/messages/user-session-0";
  await page.route(url, route => route.fulfill({ status: 409, json: { error: { message: "Edit refused" } } }));
  const request = page.waitForRequest(url);
  await row.getByRole("button", { name: "保存", exact: true }).click();
  expect((await request).postDataJSON()).toMatchObject({
    content: "My draft", expectedTailId: "user-session-0",
    expectedTextHash: createHash("sha256").update("Question session-0").digest("hex"),
  });
  await expect(row).toContainText("New question");
  await expect(page.locator(".composer-queue-text")).toHaveText("My draft");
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
  await expect(page.locator(".composer-queue-text")).toHaveText("First edit");
  await expect(draft).toHaveValue("A later message");
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeEnabled();
});

test("a delayed edit refusal only rolls back the edited conversation", async ({ page }) => {
  const draft = await open(page);
  let sends = 0;
  await page.route("**/api/chat", route => { sends++; return route.abort(); });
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
    await page.locator("article textarea").fill("Changing zero  ");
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
  await expect(page.locator(".composer-queue-text")).toHaveCount(0);
  await switchTo(page, 0);
  await expect(page.getByTestId("message-list")).not.toContainText("Changing zero");
  await expect(page.locator(".composer-queue-text")).toHaveText("Changing zero");
  await page.reload();
  await expect(page.getByTestId("message-list")).toContainText("Question session-0");
  await page.getByRole("button", { name: "改这条排队的消息" }).click();
  await expect(draft).toHaveValue("Changing zero  ");
  expect(sends).toBe(0);
});

for (const leave of ["switch", "unmount"]) test(`an edit saved after a view change cannot start a regeneration with stale options (${leave})`, async ({ page }) => {
  const draft = await open(page);
  const url = "**/api/conversations/session-0/messages/user-session-0";
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const posted: string[] = [];
  await page.route("**/api/chat", route => {
    posted.push(route.request().postDataJSON().trigger);
    return route.fulfill({ status: 400, json: { error: { code: "VALIDATION_ERROR", message: "Refused" } } });
  });
  let content = "Question session-0";
  await page.route("**/api/conversations/session-0/messages", route => route.fulfill({ json: { data: [
    { id: "row-session-0", clientMessageId: "user-session-0", role: "user", content, createdAt: now },
  ] } }));
  await page.route(url, async route => {
    await gate;
    content = route.request().postDataJSON().content;
    await route.fulfill({ json: { data: { content } } });
  });
  const patch = page.waitForRequest(url);
  const saved = page.waitForResponse(url);
  await page.getByText("Question session-0").hover();
  await page.getByRole("button", { name: "编辑消息" }).click();
  await page.locator("article textarea").fill("Edited in the original view");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  try {
    await patch;
    if (leave === "switch") {
      await switchTo(page, 1);
      await page.evaluate(() => window.dispatchEvent(new CustomEvent("ria:open-conversation", { detail: "session-0" })));
      await expect(page.getByText("Edited in the original view", { exact: true })).toBeVisible();
    } else {
      await page.getByRole("link", { name: "首页", exact: true }).click();
      await expect(draft).toHaveCount(0);
    }
  } finally { release(); }
  await (await saved).finished();
  if (leave === "unmount") await page.goBack();
  await expect(page.getByText("Edited in the original view", { exact: true })).toBeVisible();
  await draft.fill("Explicit follow-up");
  const post = page.waitForRequest("**/api/chat");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const body = (await post).postDataJSON();
  expect(body.chatId).toBe("session-0");
  expect(body.messages.map((message: { parts: { text: string }[] }) => message.parts[0].text)).toEqual(["Edited in the original view", "Explicit follow-up"]);
  await expect.poll(() => posted).toEqual(["submit-message"]);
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
