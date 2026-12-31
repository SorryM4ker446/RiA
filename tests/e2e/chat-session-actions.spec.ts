import { createHash } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { fixtureLibraryItem, modelsRouteFixture } from "../helpers/model-fixture";
import { testPng } from "../helpers/model-provider";
import { openRecentConversations } from "../helpers/conversations";

const now = "2026-10-03T00:00:00Z";
const chats = Array.from({ length: 9 }, (_, index) => ({
  id: "session-" + index, title: "Session " + index, lastMessageAt: now, messageCount: 1,
}));
async function open(page: Page, ...additionalModels: string[]) {
  const model = "anthropic/claude-opus-4.6";
  const library = [fixtureLibraryItem(model, ["chat"])];
  for (const additionalModel of additionalModels) library.push(fixtureLibraryItem(additionalModel, ["chat"]));
  await page.route("**/api/models", route => route.fulfill({ json: modelsRouteFixture(library, { chat: model }) }));
  await page.route("**/api/conversations", route => route.fulfill({ json: { data: chats } }));
  await page.route("**/api/conversations/*/messages", route => {
    const id = new URL(route.request().url()).pathname.split("/").at(-2);
    return route.fulfill({ json: { readThrough: { lastMessageAt: now, messageCount: 1 }, data: [{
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

test("a queued message in a task opened outside the sidebar page leaves model selection to that task", async ({ page }) => {
  const task = { id: "job", model: { providerId: "openrouter", modelId: "google/gemini-3-flash-preview" } };
  const queued = { id: "queued", text: "Continue the task", attachments: [] };
  await page.addInitScript(item => localStorage.setItem("ria.chat.queue", JSON.stringify({ outside: [item] })), queued);
  await open(page, task.model.modelId);
  await expect(page.getByLabel("选择要上传的附件", { exact: true })).toBeEnabled();
  let release!: () => void;
  const details = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/conversations/outside", async route => {
    await details;
    return route.fulfill({ json: { data: { ...chats[0], id: "outside", title: "Outside task", task } } });
  });
  await page.route("**/api/chat", route => route.fulfill({ status: 400, json: { error: { code: "VALIDATION_ERROR", message: "Refused" } } }));
  const post = page.waitForRequest("**/api/chat");
  try {
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("ria:open-conversation", { detail: "outside" })));
    await expect(page.getByText("Question outside", { exact: true })).toBeVisible();
  } finally { release(); }
  const body = (await post).postDataJSON();
  expect(body).toMatchObject({ id: "outside", chatId: "outside", mode: "chat" });
  expect(body.messages.at(-1)).toMatchObject({ id: queued.id, parts: [{ type: "text", text: queued.text }] });
  expect(body).not.toHaveProperty("model");
});

for (const switched of [false, true]) test(`a cross-page model command waits for the remembered conversation's details${switched ? " and expires on a switch" : ""}`, async ({ page }) => {
  const chat = "anthropic/claude-opus-4.6", chosen = "google/gemini-3-flash-preview";
  const image = "google/gemini-3.1-flash-image-preview";
  const preferences = { modelMode: "image", selectedChatModel: { providerId: "openrouter", modelId: chat },
    selectedImageModel: { providerId: "openrouter", modelId: image } };
  const outside = { ...chats[0], id: "outside", title: "Outside", modelPreferences: preferences };
  const writes: unknown[] = [];
  let release!: () => void;
  const details = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/models", route => route.fulfill({ json: modelsRouteFixture([
    fixtureLibraryItem(chat, ["chat"]), fixtureLibraryItem(chosen, ["chat"], { name: "Palette Gemini" }),
    fixtureLibraryItem(image, ["image"], { name: "Image model" }),
  ], { chat }) }));
  await page.route("**/api/conversations", route => route.fulfill({ json: { data: chats } }));
  await page.route("**/api/conversations/*/messages", route => {
    const id = new URL(route.request().url()).pathname.split("/").at(-2);
    return route.fulfill({ json: { data: [{ id: "user-" + id, role: "user", content: "Question " + id }] } });
  });
  await page.route(/\/api\/conversations\/(outside|session-0)$/, async route => {
    const id = new URL(route.request().url()).pathname.split("/").at(-1);
    const data = id === outside.id ? outside : chats[0];
    if (route.request().method() === "PATCH") {
      const patch = route.request().postDataJSON();
      writes.push({ id, ...patch });
      return route.fulfill({ json: { data: { ...data, ...patch } } });
    }
    if (id === outside.id) await details;
    return route.fulfill({ json: { data } });
  });
  const sidebar = page.waitForResponse("**/api/conversations");
  await page.goto("/tasks");
  await (await sidebar).finished();
  await page.evaluate(() => localStorage.setItem("chat:last-active-id", "outside"));
  await page.keyboard.press("Control+K");
  await page.getByRole("combobox", { name: "命令面板", exact: true }).fill("Palette Gemini");
  const reading = page.waitForRequest("**/api/conversations/outside");
  await page.getByRole("option", { name: /Palette Gemini/ }).click();
  const picker = page.getByRole("combobox", { name: "选择模型", exact: true });
  const read = page.waitForResponse("**/api/conversations/outside");
  try {
    await reading;
    await expect(picker).toBeDisabled();
    expect(writes).toEqual([]);
    if (switched) await switchTo(page, 0);
  } finally { release(); }
  await (await read).finished();
  if (switched) {
    await expect(picker).toContainText(chat);
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("ria:open-conversation", { detail: "outside" })));
    await expect(picker).toContainText("Image model");
    expect(writes).toEqual([]);
  } else {
    await expect(picker).toContainText("Palette Gemini");
    await expect.poll(() => writes).toEqual([{ id: "outside", modelPreferences: { ...preferences, modelMode: "chat", selectedChatModel: { providerId: "openrouter", modelId: chosen } } }]);
  }
});

for (const scenario of ["inherited", "unavailable", "unavailable-explicit", "unavailable-image", "removed", "explicit", "new", "refresh"] as const) {
  test(`queue recovery respects the effective mode and the time of enqueue (${scenario})`, async ({ page }) => {
    const model = "anthropic/claude-opus-4.6", image = "google/gemini-3.1-flash-image-preview";
    const ref = { providerId: "openrouter", modelId: model };
    const fromVideo = scenario === "new" || scenario === "refresh";
    const unavailable = scenario.startsWith("unavailable");
    const queuedInChat = scenario === "new" || scenario === "unavailable-explicit" || scenario === "unavailable-image" || scenario === "removed";
    const row = { ...chats[0], queueNeedsReview: fromVideo,
      ...((scenario === "unavailable" || scenario === "removed") && { task: { id: "job", model: ref, running: false } }),
      modelPreferences: { selectedChatModel: ref, selectedImageModel: { ...ref, modelId: image },
        ...(fromVideo || queuedInChat || scenario === "explicit" ? { modelMode: "chat" } : {}) } };
    const attachments = scenario === "unavailable-image"
      ? [{ type: "file", url: "/api/media/11111111-1111-4111-8111-111111111111", mediaType: "image/png" }] : [];
    const queued = { id: "saved", text: "Review this message", attachments, ...(queuedInChat && { queuedMode: "chat" }) };
    await page.addInitScript(item => localStorage.setItem("ria.chat.queue", JSON.stringify({ "session-0": [item] })), queued);
    await page.route("**/api/models", route => unavailable
      ? route.fulfill({ status: 503, json: { error: { message: "Cannot load workspace" } } })
      : route.fulfill({ json: { ...modelsRouteFixture(scenario === "removed" ? [] : [
        fixtureLibraryItem(model, ["chat"]), fixtureLibraryItem(image, ["image"], { name: "Image model" }),
      ], { chat: model, image }), reviewInheritedQueue: true } }));
    await page.route("**/api/conversations", route => route.fulfill({ json: { data: [row] } }));
    await page.route("**/api/conversations/*/messages", route => route.fulfill({ json: { data: [] } }));
    const sends: string[] = [];
    await page.route("**/api/chat", route => {
      sends.push(route.request().postDataJSON().messages.at(-1).id);
      return route.fulfill({ status: 400, json: { error: { code: "VALIDATION_ERROR", message: "End of test" } } });
    });
    await page.goto("/chat?conversationId=session-0");
    if (scenario === "new" || scenario === "explicit") {
      await expect.poll(() => sends).toEqual([queued.id]);
      return;
    }
    const sendFirst = page.getByRole("button", { name: "发送第一条", exact: true });
    if (scenario === "removed" || scenario === "unavailable-image") {
      await expect(page.locator(".composer-queue-held")).toContainText(scenario === "removed" ? "请先选择模型" : "是否支持图片");
      await expect(sendFirst).toHaveCount(0);
      await expect(page.locator(".composer-queue-text")).toHaveText(queued.text);
      expect(sends).toEqual([]);
      return;
    }
    await expect(sendFirst).toBeEnabled();
    if (scenario === "refresh") {
      row.queueNeedsReview = false;
      row.modelPreferences.modelMode = "image";
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect(page.getByRole("combobox", { name: "选择模型", exact: true })).toContainText("Image model");
    }
    await expect(page.locator(".composer-queue-text")).toHaveText(queued.text);
    expect(sends).toEqual([]);
    if (unavailable) {
      await expect(page.locator(".composer-queue-held")).toContainText("已暂停自动发送");
      await expect(page.getByText(/已不在“我的模型”|还没有可用的模型/)).toHaveCount(0);
      await expect(page.getByRole("combobox", { name: "选择模型", exact: true })).toHaveText(model);
      await sendFirst.click();
      await expect.poll(() => sends).toEqual([queued.id]);
      await expect(page.getByRole("alert").filter({ hasText: "End of test" })).toBeVisible();
    }
  });
}

test("a library refresh holds the queue while history arrives and a retry cannot revive a removed model", async ({ page }) => {
  const ref = { providerId: "openrouter", modelId: "my-chat" };
  const row = { ...chats[0], modelPreferences: { selectedChatModel: ref, modelMode: "chat" } };
  const queued = { id: "waiting", text: "Check the saved destination", attachments: [], queuedMode: "chat" };
  await page.addInitScript(item => localStorage.setItem("ria.chat.queue", JSON.stringify({ "session-0": [item] })), queued);
  let state: "ready" | "unavailable" | "removed" = "ready";
  let releaseHistory!: () => void, releaseModels!: () => void;
  const history = new Promise<void>(resolve => { releaseHistory = resolve; });
  const models = new Promise<void>(resolve => { releaseModels = resolve; });
  await page.route("**/api/models", async route => {
    if (state === "unavailable") {
      await models;
      return route.fulfill({ status: 503, json: { error: { message: "Cannot refresh models" } } });
    }
    return route.fulfill({ json: modelsRouteFixture(state === "removed" ? [] : [fixtureLibraryItem(ref.modelId, ["chat"])]) });
  });
  await page.route("**/api/conversations", route => route.fulfill({ json: { data: [row] } }));
  await page.route("**/api/conversations/*/messages", async route => {
    await history;
    return route.fulfill({ json: { data: [{ id: "past", role: "user", content: "History arrived" }] } });
  });
  const sends: string[] = [];
  await page.route("**/api/chat", route => {
    sends.push(route.request().postDataJSON().messages.at(-1).id);
    return route.abort();
  });
  const picker = page.getByRole("combobox", { name: "选择模型", exact: true });
  const refresh = () => page.evaluate(() => window.dispatchEvent(new Event("ria:model-preferences-changed")));
  const sendFirst = page.getByRole("button", { name: "发送第一条", exact: true });
  const retry = page.getByRole("button", { name: "重新加载模型库", exact: true });
  try {
    await page.goto("/chat?conversationId=session-0");
    await expect(picker).toHaveText(ref.modelId);
    state = "unavailable";
    await refresh();
    await expect(picker).toBeDisabled();
    releaseHistory();
    await expect(page.getByText("History arrived", { exact: true })).toBeVisible();
    await expect(page.locator(".composer-queue-text")).toHaveText(queued.text);
    expect(sends).toEqual([]);
  } finally { releaseHistory(); releaseModels(); }
  await expect(sendFirst).toBeEnabled();
  await expect(retry).toBeEnabled();
  const draft = page.locator("textarea[data-chat-draft]");
  await draft.fill("Keep this draft");
  state = "removed";
  await retry.click();
  await expect(picker).toContainText("当前模型不可用");
  await expect(page.getByRole("status").filter({ hasText: "已不在“我的模型”" }).getByRole("button", { name: "添加模型" })).toBeEnabled();
  await expect(page.getByRole("alert").filter({ hasText: "请求失败" })).toHaveCount(0);
  await expect(sendFirst).toHaveCount(0);
  await expect(retry).toHaveCount(0);
  state = "unavailable";
  await refresh();
  await expect(retry).toBeEnabled();
  await expect(sendFirst).toHaveCount(0);
  await expect(draft).toHaveValue("Keep this draft");
  await expect(page.locator(".composer-queue-text")).toHaveText(queued.text);
  expect(sends).toEqual([]);
});

test("a retired template model points to the assistant menu and an inactive image preference does not block chat", async ({ page }) => {
  const current = { providerId: "openrouter", modelId: "available-chat" };
  const retired = { ...current, modelId: "removed-chat" };
  const row = {
    ...chats[0], modelPreferences: { modelMode: "chat", selectedChatModel: current, selectedImageModel: { ...current, modelId: "old-image" } },
    assistantConfig: { templateId: "t", templateRevision: 1, name: "Fixed", description: "", instructions: "Help.",
      model: retired, tools: [], collections: [], usesMemory: true },
  };
  await page.route("**/api/models", route => route.fulfill({ json: modelsRouteFixture([fixtureLibraryItem(current.modelId, ["chat"])]) }));
  await page.route("**/api/conversations", route => route.fulfill({ json: { data: [row] } }));
  await page.route("**/api/conversations/*/messages", route => route.fulfill({ json: { data: [] } }));
  await page.route("**/api/conversations/session-0", async route => {
    expect(route.request().postDataJSON()).toEqual({ assistantTemplateId: null });
    await route.fulfill({ json: { data: { ...row, assistantConfig: null } } });
  });
  await page.goto("/chat?conversationId=session-0");
  const picker = page.getByRole("combobox", { name: "选择模型", exact: true });
  const notice = page.getByRole("status").filter({ hasText: "助理模板指定的模型 removed-chat 不可用" });
  await expect(picker).toBeDisabled();
  await expect(notice).toContainText("会话菜单");
  await expect(notice.getByRole("button")).toHaveCount(0);
  const draft = page.locator("textarea[data-chat-draft]");
  await draft.fill("Keep this draft");
  await page.getByRole("button", { name: "会话选项：Session 0" }).click();
  await page.getByRole("menuitemradio", { name: "通用助理", exact: true }).click();
  await expect(picker).toBeEnabled();
  await expect(picker).toHaveText(current.modelId);
  await expect(notice).toHaveCount(0);
  await expect(page.getByText(/已不在“我的模型”/)).toHaveCount(0);
  await expect(page.getByRole("alert").filter({ hasText: "请求失败" })).toHaveCount(0);
  await expect(draft).toHaveValue("Keep this draft");
});

for (const outcome of ["saved", "refused", "superseded", "reviewed", "review-refused"] as const) test(`a task keeps its queue until a chat model change is ${outcome}`, async ({ page }) => {
  const original = { providerId: "openrouter", modelId: "anthropic/claude-opus-4.6" };
  const chosen = { providerId: "openrouter", modelId: "google/gemini-3-flash-preview" };
  const replacement = { providerId: "openrouter", modelId: "anthropic/claude-sonnet-4.6" };
  const image = { providerId: "openrouter", modelId: "google/gemini-3.1-flash-image-preview" };
  const review = outcome === "reviewed" || outcome === "review-refused";
  const row = { ...chats[0], task: { id: "job", model: original, running: false }, queueNeedsReview: review,
    modelPreferences: { modelMode: review ? "chat" : "image", selectedChatModel: original, selectedImageModel: image } };
  const queued = { id: "queued", text: "Send with the new task model", attachments: [] };
  await page.addInitScript(item => localStorage.setItem("ria.chat.queue", JSON.stringify({ "session-0": [item] })), queued);
  await page.route("**/api/models", route => route.fulfill({ json: modelsRouteFixture([
    fixtureLibraryItem(original.modelId, ["chat"], { name: "Original model" }), fixtureLibraryItem(chosen.modelId, ["chat"], { name: "Chosen model" }),
    fixtureLibraryItem(replacement.modelId, ["chat"], { name: "Replacement model" }),
    fixtureLibraryItem(image.modelId, ["image"], { name: "Image model" }),
  ], { chat: original.modelId }) }));
  await page.route("**/api/conversations", route => route.fulfill({ json: { data: [row] } }));
  await page.route("**/api/conversations/*/messages", route => route.fulfill({ json: { data: [] } }));
  const sequence: string[] = [];
  await page.route("**/api/conversations/session-0", route => {
    if (route.request().method() === "PATCH") {
      if (outcome === "review-refused") return route.fulfill({ status: 409, json: { error: { message: "Mode refused" } } });
      Object.assign(row, route.request().postDataJSON());
      row.queueNeedsReview = false;
      sequence.push("mode:" + row.modelPreferences.modelMode);
    }
    return route.fulfill({ json: { data: row } });
  });
  let release!: () => void, releaseReplacement!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const replacementGate = new Promise<void>(resolve => { releaseReplacement = resolve; });
  await page.route("**/api/tasks/job", async route => {
    const model = route.request().postDataJSON().model;
    await gate;
    if (model.modelId === replacement.modelId) await replacementGate;
    if (outcome === "refused") return route.fulfill({ status: 409, json: { error: { message: "Task model refused" } } });
    row.task.model = model;
    sequence.push("task:" + model.modelId);
    return route.fulfill({ json: { data: { ...row.task, chatId: row.id } } });
  });
  await page.route("**/api/chat", route => {
    const body = route.request().postDataJSON();
    expect(body).not.toHaveProperty("model");
    expect(body.messages.at(-1).id).toBe(queued.id);
    sequence.push("sent:" + row.task.model.modelId);
    return route.fulfill({ status: 400, json: { error: { code: "VALIDATION_ERROR", message: "End of test" } } });
  });
  await page.goto("/chat?conversationId=session-0");
  const picker = page.getByRole("combobox", { name: "选择模型", exact: true });
  await expect(picker).toContainText(review ? "Original model" : "Image model");
  if (review) await expect(page.locator(".composer-queue-held")).toContainText("请先检查排队消息");
  const taskWrite = page.waitForRequest("**/api/tasks/job");
  try {
    await page.keyboard.press("Control+K");
    await page.getByRole("combobox", { name: "命令面板", exact: true }).fill("Chosen model");
    await page.getByRole("option", { name: /Chosen model/ }).click();
    await taskWrite;
    await expect(picker).toBeDisabled();
    await page.getByRole("link", { name: "首页", exact: true }).click();
    await expect(picker).toHaveCount(0);
    await (await openRecentConversations(page)).getByRole("button", { name: /^Session 0/ }).click();
    await expect(picker).toBeDisabled();
    if (outcome === "superseded") {
      await page.keyboard.press("Control+K");
      await page.getByRole("combobox", { name: "命令面板", exact: true }).fill("Replacement model");
      await page.getByRole("option", { name: /Replacement model/ }).click();
      const replacing = page.waitForRequest("**/api/tasks/job");
      release();
      await replacing;
      await expect(picker).toBeDisabled();
      await page.getByRole("link", { name: "首页", exact: true }).click();
      await expect(picker).toHaveCount(0);
      await (await openRecentConversations(page)).getByRole("button", { name: /^Session 0/ }).click();
      await expect(picker).toBeDisabled();
      expect(sequence).toEqual(["task:" + chosen.modelId, "mode:chat"]);
    } else {
      expect(sequence).toEqual([]);
    }
  } finally { release(); releaseReplacement(); }
  if (outcome === "review-refused") {
    await expect(page.getByText("Mode refused", { exact: true })).toBeVisible();
    await expect(page.locator(".composer-queue-held")).toContainText("请先检查排队消息");
    expect(sequence).toEqual(["task:" + chosen.modelId]);
  } else if (outcome !== "refused") {
    const superseded = outcome === "superseded";
    await expect(picker).toContainText(superseded ? "Replacement model" : "Chosen model");
    await expect.poll(() => sequence).toEqual(["task:" + chosen.modelId, "mode:chat",
      ...(superseded ? ["task:" + replacement.modelId] : []), "sent:" + (superseded ? replacement : chosen).modelId]);
  } else {
    await expect(page.getByText("Task model refused", { exact: true })).toBeVisible();
    await expect(picker).toContainText("Image model");
    await expect(picker).toBeEnabled();
    expect(sequence).toEqual([]);
    expect(row.modelPreferences.modelMode).toBe("image");
  }
});

test("a late task receipt cannot replace a newer task model already shown by the conversation list", async ({ page }) => {
  const selected = { providerId: "openrouter", modelId: "google/gemini-3-flash-preview" };
  const newer = { providerId: "openrouter", modelId: "anthropic/claude-sonnet-4.6" };
  const row = { ...chats[0], task: { id: "job", model: { providerId: "openrouter", modelId: "anthropic/claude-opus-4.6" } } };
  await open(page, selected.modelId, newer.modelId);
  const sidebar = await openRecentConversations(page);
  const picker = page.getByRole("combobox", { name: "选择模型", exact: true });
  await page.route("**/api/conversations", route => route.fulfill({ json: { data: [row] } }));
  await page.route("**/api/conversations/session-0", route => route.fulfill({ json: { data: row } }));
  const refresh = async (title: string) => {
    row.title = title;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(sidebar.getByRole("button", { name: new RegExp("^" + title) })).toBeVisible();
  };
  await refresh("Initial task");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/tasks/job", async route => {
    const saved = { ...row.task, chatId: row.id, model: route.request().postDataJSON().model };
    await gate;
    return route.fulfill({ json: { data: saved } });
  });
  const saving = page.waitForRequest("**/api/tasks/job");
  try {
    await picker.click();
    await page.getByRole("option", { name: new RegExp(selected.modelId) }).click();
    await saving;
    row.task.model = newer;
    await refresh("Newer task");
  } finally { release(); }
  await expect(picker).toBeEnabled();
  await expect(picker).toContainText(newer.modelId);
});

test("opening cached history leaves a later reply unread until its page is shown", async ({ page }) => {
  await open(page);
  await switchTo(page, 1);
  const lastMessageAt = "2026-10-03T00:01:00Z";
  const next = { ...chats[0], lastMessageAt, messageCount: 2, unread: true };
  const positions: number[] = [];
  await page.route("**/api/conversations", route => route.fulfill({ json: { data: [next, ...chats.slice(1)] } }));
  await page.route("**/api/conversations/session-0", route => {
    if (route.request().method() === "PATCH") {
      const { readThrough } = route.request().postDataJSON();
      positions.push(readThrough.messageCount);
      if (readThrough.messageCount === 2) next.unread = false;
    }
    return route.fulfill({ json: { data: next } });
  });
  let available = false;
  await page.route("**/api/conversations/session-0/messages", route => available
    ? route.fulfill({ json: { readThrough: { lastMessageAt, messageCount: 2 }, data: [
      { id: "row-session-0", role: "user", content: "Question session-0", createdAt: now },
      { id: "answer", role: "assistant", content: "Reply from another window", createdAt: lastMessageAt },
    ] } })
    : route.fulfill({ status: 503, json: { error: { message: "Waiting for history" } } }));
  const sidebar = await openRecentConversations(page);
  const dot = sidebar.locator(".sidebar-chat-open").filter({ hasText: "Session 0" }).locator(".sidebar-chat-dot");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(dot).toHaveAttribute("data-state", "unread");
  await switchTo(page, 0);
  await expect(page.getByText(/Waiting for history/).first()).toBeVisible();
  await switchTo(page, 1);
  await expect(dot).toHaveAttribute("data-state", "unread");
  expect(positions).toEqual([]);
  expect(next.unread).toBe(true);
  available = true;
  await switchTo(page, 0);
  await expect(page.getByText("Reply from another window", { exact: true })).toBeVisible();
  await expect.poll(() => next.unread).toBe(false);
  expect(positions).toEqual([2]);
});

test("a delayed mark-read receipt cannot undo a model selected after opening a conversation", async ({ page }) => {
  const chosen = "google/gemini-3-flash-preview";
  await open(page, chosen);
  let outside = { ...chats[0], id: "outside", title: "Outside", unread: true };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/conversations/outside", async route => {
    const patch = route.request().method() === "PATCH" ? route.request().postDataJSON() : {};
    const saved = { ...outside, ...patch, updatedAt: patch.unread === false ? "2026-10-03T00:01:00Z" : "2026-10-03T00:02:00Z" };
    outside = saved;
    if (patch.unread === false) await gate;
    return route.fulfill({ json: { data: saved } });
  });
  const show = () => page.evaluate(() => window.dispatchEvent(new CustomEvent("ria:open-conversation", { detail: "outside" })));
  const reading = page.waitForRequest(request => request.url().endsWith("/outside") && request.method() === "PATCH" && request.postDataJSON().unread === false);
  const picker = page.getByRole("combobox", { name: "选择模型", exact: true });
  await show();
  const read = await reading;
  try {
    expect(read.postDataJSON()).toEqual({ unread: false, readThrough: { lastMessageAt: now, messageCount: 1 } });
    const changed = page.waitForResponse(response => response.url().endsWith("/outside") && response.request().method() === "PATCH");
    await picker.click();
    await page.getByRole("option", { name: new RegExp(chosen) }).click();
    await (await changed).finished();
    await expect(picker).toContainText(chosen);
  } finally { release(); }
  await (await read.response())!.finished();
  await switchTo(page, 0);
  const sidebar = await openRecentConversations(page);
  const dot = sidebar.locator(".sidebar-chat-open").filter({ hasText: "Outside" }).locator(".sidebar-chat-dot");
  await expect(dot).toBeAttached();
  await expect(dot).not.toHaveAttribute("data-state", "unread");
  await show();
  await expect(page.getByText("Question outside", { exact: true })).toBeVisible();
  await expect(picker).toContainText(chosen);
});

test("a read sent before switching away cannot acknowledge a reply that arrived while away", async ({ page }) => {
  await open(page);
  const outside = { ...chats[0], id: "outside", title: "Outside", unread: true };
  const later = { ...outside, lastMessageAt: "2026-10-03T00:01:00Z", messageCount: 2 };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let current = outside;
  const positions: number[] = [];
  await page.route("**/api/conversations/outside", async route => {
    if (route.request().method() === "PATCH") {
      const { readThrough } = route.request().postDataJSON();
      positions.push(readThrough.messageCount);
      await gate;
      if (readThrough.messageCount === current.messageCount && readThrough.lastMessageAt === current.lastMessageAt) {
        current = { ...current, unread: false };
      }
    }
    return route.fulfill({ json: { data: current } });
  });
  await page.route("**/api/conversations/outside/messages", route => route.fulfill({ json: { readThrough: {
    lastMessageAt: current.lastMessageAt, messageCount: current.messageCount,
  }, data: [
    { id: "question", role: "user", content: "Question outside", createdAt: now },
    ...(current.messageCount === 2 ? [{ id: "answer", role: "assistant", content: "Reply while away", createdAt: later.lastMessageAt }] : []),
  ] } }));
  const show = () => page.evaluate(() => window.dispatchEvent(new CustomEvent("ria:open-conversation", { detail: "outside" })));
  const first = page.waitForResponse(response => response.url().endsWith("/outside") && response.request().method() === "PATCH");
  try {
    await show();
    await expect.poll(() => positions).toEqual([1]);
    await switchTo(page, 0);
    current = later;
  } finally { release(); }
  await (await first).finished();
  const sidebar = await openRecentConversations(page);
  const dot = sidebar.locator(".sidebar-chat-open").filter({ hasText: "Outside" }).locator(".sidebar-chat-dot");
  await expect(dot).toHaveAttribute("data-state", "unread");
  expect(current.unread).toBe(true);
  expect(positions).toEqual([1]);
  await show();
  await expect(page.getByText("Reply while away", { exact: true })).toBeVisible();
  await expect.poll(() => current.unread).toBe(false);
  expect(positions.at(-1)).toBe(2);
});

test("a queued second model selection survives a later pin receipt and reopening the conversation", async ({ page }) => {
  const firstModel = "google/gemini-3-flash-preview";
  const secondModel = "anthropic/claude-sonnet-4.6";
  await open(page, firstModel, secondModel);
  const sidebar = await openRecentConversations(page);
  const picker = page.getByRole("combobox", { name: "选择模型", exact: true });
  let releaseFirst!: () => void, releaseSecond!: () => void;
  const first = new Promise<void>(resolve => { releaseFirst = resolve; });
  const second = new Promise<void>(resolve => { releaseSecond = resolve; });
  const choices: string[] = [];
  await page.route("**/api/conversations/session-0", async route => {
    const patch = route.request().method() === "PATCH" ? route.request().postDataJSON() : {};
    const selected = patch.modelPreferences?.selectedChatModel?.modelId;
    if (selected) {
      choices.push(selected);
      await (selected === firstModel ? first : second);
    }
    const minute = selected === firstModel ? 1 : selected === secondModel ? 2 : 3;
    return route.fulfill({ json: { data: { ...chats[0], ...patch, updatedAt: `2026-10-03T00:0${minute}:00Z` } } });
  });
  const saved = page.waitForResponse(response => response.url().endsWith("/session-0") &&
    response.request().postDataJSON()?.modelPreferences?.selectedChatModel?.modelId === secondModel);
  try {
    for (const model of [firstModel, secondModel]) {
      await picker.click();
      await page.getByRole("option", { name: new RegExp(model) }).click();
      await expect(picker).toContainText(model);
    }
    await expect.poll(() => choices).toEqual([firstModel]);
    releaseFirst();
    await expect.poll(() => choices).toEqual([firstModel, secondModel]);
    await sidebar.getByRole("button", { name: "会话操作：Session 0", exact: true }).click();
    await page.getByRole("menuitem", { name: "置顶", exact: true }).click();
    await expect(sidebar.getByRole("region", { name: "置顶", exact: true }).getByRole("button", { name: /^Session 0/ })).toBeVisible();
  } finally { releaseFirst(); releaseSecond(); }
  await (await saved).finished();
  await switchTo(page, 1);
  await expect(picker).toContainText("anthropic/claude-opus-4.6");
  await switchTo(page, 0);
  await expect(picker).toContainText(secondModel);
  await expect(sidebar.getByRole("region", { name: "置顶", exact: true }).getByRole("button", { name: /^Session 0/ })).toBeVisible();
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

for (const result of ["verified", "offline", "newer choice"] as const) test(`a late or lost model receipt respects the reopened page's current selection (${result})`, async ({ page }) => {
  const chosen = "google/gemini-3-flash-preview";
  const newer = "anthropic/claude-sonnet-4.6";
  const draft = await open(page, chosen, newer);
  const sidebar = await openRecentConversations(page);
  const picker = page.getByRole("combobox", { name: "选择模型", exact: true });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let row = chats[0];
  let writes = 0;
  await page.route("**/api/conversations", route => route.fulfill({ json: { data: [row, ...chats.slice(1)] } }));
  await page.route("**/api/conversations/session-0", async route => {
    if (route.request().method() !== "PATCH") return result === "offline" ? route.abort("connectionreset") : route.fulfill({ json: { data: row } });
    writes++;
    const payload = { ...row, ...route.request().postDataJSON(), updatedAt: "2026-10-03T00:01:00Z" };
    row = { ...payload, title: "Saved session", ...(result === "newer choice" ? {
      updatedAt: "2026-10-03T00:02:00Z", modelPreferences: { ...payload.modelPreferences, selectedChatModel: { providerId: "openrouter", modelId: newer } },
    } : {}) };
    await gate;
    return result === "newer choice" ? route.fulfill({ json: { data: payload } }) : route.abort("connectionreset");
  });
  await page.route("**/api/chat", route => route.fulfill({ status: 400, json: { error: { code: "VALIDATION_ERROR", message: "End of test" } } }));
  const settled = result === "newer choice"
    ? page.waitForResponse(response => response.request().method() === "PATCH" && response.url().endsWith("/session-0"))
    : page.waitForEvent("requestfailed", request =>
      request.method() === (result === "offline" ? "GET" : "PATCH") && request.url().endsWith("/session-0"));
  try {
    await picker.click();
    await page.getByRole("option", { name: new RegExp(chosen) }).click();
    await expect.poll(() => writes).toBe(1);
    await page.getByRole("link", { name: "首页", exact: true }).click();
    await expect(draft).toHaveCount(0);
    await sidebar.getByRole("button", { name: /^(Session 0|Saved session)/ }).click();
    await expect(page.getByText("Question session-0", { exact: true })).toBeVisible();
    const refresh = page.waitForResponse("**/api/conversations");
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await (await refresh).finished();
    await expect(sidebar.getByRole("button", { name: /^Saved session/ })).toBeVisible();
    await expect(picker).toContainText(chosen);
  } finally { release(); }
  await settled;
  await draft.fill("Verify the actual model");
  const sending = page.waitForRequest("**/api/chat");
  await draft.press("Enter");
  const expected = result === "newer choice" ? newer : chosen;
  expect((await sending).postDataJSON().model).toEqual({ providerId: "openrouter", modelId: expected });
  await expect(picker).toContainText(expected);
  expect(writes).toBe(1);
});

test("model selections stay ordered across pages and a reopened conversation rolls back a refused selection", async ({ page }) => {
  const first = "google/gemini-3-flash-preview", second = "anthropic/claude-sonnet-4.6";
  const draft = await open(page, first, second);
  const sidebar = await openRecentConversations(page);
  const picker = page.getByRole("combobox", { name: "选择模型", exact: true });
  const choose = async (model: string) => {
    await picker.click();
    await page.getByRole("option", { name: new RegExp(model) }).click();
    await expect(picker).toContainText(model);
  };
  const reopen = async () => {
    await page.getByRole("link", { name: "首页", exact: true }).click();
    await expect(draft).toHaveCount(0);
    await sidebar.getByRole("button", { name: /^Session 0/ }).click();
    await expect(page.getByText("Question session-0", { exact: true })).toBeVisible();
    await expect(picker).toBeEnabled();
  };
  let releaseFirst!: () => void, releaseFailure!: () => void;
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
  const failureGate = new Promise<void>(resolve => { releaseFailure = resolve; });
  const writes: string[] = [];
  let current = chats[0];
  await page.route("**/api/conversations", route => route.fulfill({ json: { data: [current, ...chats.slice(1)] } }));
  await page.route("**/api/conversations/session-0", async route => {
    if (route.request().method() === "PATCH") {
      const patch = route.request().postDataJSON();
      const index = writes.push(patch.modelPreferences.selectedChatModel.modelId);
      if (index === 1) await firstGate;
      if (index === 3) {
        await failureGate;
        return route.fulfill({ status: 503, json: { error: { message: "Model selection refused" } } });
      }
      current = { ...current, ...patch };
    }
    return route.fulfill({ json: { data: current } });
  });
  try {
    await choose(first);
    await expect.poll(() => writes).toEqual([first]);
    await reopen();
    await expect(picker).toContainText(first);
    const saved = page.waitForResponse(response => response.url().endsWith("/session-0") &&
      response.request().postDataJSON()?.modelPreferences?.selectedChatModel?.modelId === second);
    await choose(second);
    expect(writes).toEqual([first]);
    releaseFirst();
    await (await saved).finished();
    expect(writes).toEqual([first, second]);
    await expect(picker).toContainText(second);

    await choose(first);
    await expect.poll(() => writes).toEqual([first, second, first]);
    await reopen();
    await expect(picker).toContainText(first);
    releaseFailure();
    await expect(page.getByText("Model selection refused", { exact: true })).toBeVisible();
    await expect(picker).toContainText(second);
    await switchTo(page, 1);
    await expect(picker).toContainText("anthropic/claude-opus-4.6");
    await switchTo(page, 0);
    await expect(picker).toContainText(second);
    expect(writes).toEqual([first, second, first]);
  } finally { releaseFirst(); releaseFailure(); }
});
