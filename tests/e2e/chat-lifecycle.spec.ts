import { conversationList, openRecentConversations } from "../helpers/conversations";
import { expect, test, type Page } from "@playwright/test";
import { DEFAULT_IMAGE_MODEL, DEFAULT_MODEL } from "../../src/config/model";
import { fixtureLibraryItem, mockConversationModelPreferences, modelsRouteFixture } from "../helpers/model-fixture";
import { testPng } from "../helpers/model-provider";

const now = "2026-08-30T00:00:00Z";
const summary = (id: string, title: string) => ({ id, title, lastMessageAt: now, messageCount: 1 });
const storedMessage = (id: string, content: string) => ({ id, clientMessageId: id, role: "assistant", content, createdAt: now });

async function emptyPanels(page: Page) {
  await page.route("**/api/models", (route) => route.fulfill({ json: modelsRouteFixture(
    [fixtureLibraryItem(DEFAULT_MODEL, ["chat"]), fixtureLibraryItem(DEFAULT_IMAGE_MODEL, ["image"], { endpointImageInput: true, supportsTools: false })],
    { chat: DEFAULT_MODEL, image: DEFAULT_IMAGE_MODEL },
  ) }));
  await page.route("**/api/tasks**", (route) => route.fulfill({ json: { data: [] } }));
  await page.route("**/api/tools?*", (route) => route.fulfill({ json: { data: [] } }));
}

for (const lateFailure of [false, true]) {
  test(`conversation switching ignores late history ${lateFailure ? "errors" : "results"} and restores its own preferences`, async ({ page }) => {
    await emptyPanels(page);
    const beta = { ...summary("b", "Beta"), modelPreferences: { modelMode: "chat" } };
    await page.route("**/api/conversations", (route) => route.fulfill({ json: { data: [summary("a", "Alpha"), beta] } }));
    await page.addInitScript((defaults) => {
      localStorage.setItem("chat:last-active-id", "a");
      localStorage.setItem("chat:prefs:a", JSON.stringify({ ...defaults, modelMode: "image" }));
      localStorage.setItem("chat:prefs:b", JSON.stringify({ ...defaults, modelMode: "image", manualToolsOnly: true }));
    }, { selectedChatModel: DEFAULT_MODEL, selectedImageModel: DEFAULT_IMAGE_MODEL, selectedManualTool: "none", manualToolsOnly: false });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    await page.route("**/api/conversations/*/messages", async (route) => {
      if (route.request().url().includes("/b/")) {
        await gate;
        await route.fulfill(lateFailure
          ? { status: 500, json: { error: { code: "INTERNAL_ERROR", message: "Delayed history failure" } } }
          : { json: { data: [storedMessage("b-answer", "Beta answer")] } });
      } else {
        await route.fulfill({ json: { data: [storedMessage("a-answer", "Alpha answer")] } });
      }
    });
    try {
      await page.goto("/chat");
      await expect(page.getByText("Alpha answer", { exact: true })).toBeVisible();
      await expect(page.getByPlaceholder(/描述你想生成的图片/)).toBeVisible();
      const betaRequest = page.waitForRequest("**/api/conversations/b/messages");
      await openRecentConversations(page);
      await page.getByRole("button", { name: /^Beta/ }).click();
      await betaRequest;
      await expect(page.getByPlaceholder(/输入你的问题/)).toBeVisible();
      await expect(page.getByRole("checkbox", { name: "仅手动" })).toHaveCount(0);
      await openRecentConversations(page);
      await page.getByRole("button", { name: /^Alpha/ }).click();
      await expect(page.getByText("Alpha answer", { exact: true })).toBeVisible();
      await expect(page.getByPlaceholder(/描述你想生成的图片/)).toBeVisible();
      const lateResponse = page.waitForResponse("**/api/conversations/b/messages");
      release();
      await (await lateResponse).finished();
      await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      await expect(page.getByText("Alpha answer", { exact: true })).toBeVisible();
      await expect(page.getByText("Beta answer", { exact: true })).toHaveCount(0);
      await expect(page.getByRole("alert").filter({ hasText: "请求失败" })).toHaveCount(0);
    } finally { release(); }
  });
}

test("conversation create, rename and confirmed deletion preserve the remaining history", async ({ page }) => {
  await emptyPanels(page);
  let chats = [summary("a", "Alpha")];
  let deletes = 0;
  await page.route("**/api/conversations", async (route) => {
    if (route.request().method() === "POST") {
      const created = summary("new-chat", route.request().postDataJSON().title ?? "New Chat");
      chats = [created, ...chats];
      await route.fulfill({ status: 201, json: { data: created } });
    } else await route.fulfill({ json: { data: chats } });
  });
  await page.route("**/api/conversations/*/messages", (route) => route.fulfill({ json: { data: route.request().url().includes("/a/") ? [storedMessage("a-answer", "Alpha answer")] : [] } }));
  await page.route("**/api/conversations/new-chat", async (route) => {
    if (route.request().method() === "PATCH") {
      chats[0] = { ...chats[0], title: route.request().postDataJSON().title };
      await route.fulfill({ json: { data: chats[0] } });
    } else {
      deletes++;
      chats = chats.filter((chat) => chat.id !== "new-chat");
      await route.fulfill({ json: { success: true } });
    }
  });
  await page.goto("/chat");
  await expect(page.getByText("Alpha answer", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "新会话", exact: true }).click();
  await openRecentConversations(page);
  const row = page.getByRole("button", { name: /^New Chat/ }).locator("..");
  await row.getByRole("button", { name: /^会话操作：/ }).click();
  await page.getByRole("menuitem", { name: "重命名", exact: true }).click();
  const sidebar = conversationList(page);
  await expect(sidebar.getByRole("textbox")).toBeFocused();
  await sidebar.getByRole("textbox").fill("Renamed conversation");
  await page.keyboard.press("Enter");
  const renamed = page.getByRole("button", { name: /^Renamed conversation/ }).locator("..");
  await renamed.getByRole("button", { name: /^会话操作：/ }).click();
  await page.getByRole("menuitem", { name: "删除", exact: true }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "取消" }).click();
  expect(deletes).toBe(0);
  await openRecentConversations(page);
  await renamed.getByRole("button", { name: /^会话操作：/ }).click();
  await page.getByRole("menuitem", { name: "删除", exact: true }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "确认删除", exact: true }).click();
  await expect(page.getByText("Alpha answer", { exact: true })).toBeVisible();
  await openRecentConversations(page);
  await expect(page.getByRole("button", { name: /^Renamed conversation/ })).toHaveCount(0);
  expect(deletes).toBe(1);
});

test("a stored video opens in chat mode and survives reload without offering regeneration", async ({ page }) => {
  await emptyPanels(page);
  const assetId = "aa52f7d3-7867-4345-bb76-f2974fae101c";
  const videoChat = { ...summary("video-chat", "Video fixture"), modelPreferences: null };
  const history = [
    { ...storedMessage("question", "A short clip"), role: "user" },
    storedMessage("result", "__VIDEO_RESULT__:" + JSON.stringify({ type: "video-result", assetId, text: "Earlier result", modelId: "fixture-model" })),
  ];
  await page.route("**/api/conversations", route => route.fulfill({ json: { data: [videoChat] } }));
  await mockConversationModelPreferences(page, videoChat);
  await page.route("**/api/conversations/video-chat/messages", route => route.fulfill({ json: { data: history } }));
  await page.route("**/api/media/" + assetId, route => route.fulfill({ contentType: "video/mp4", body: Buffer.from([]) }));
  await page.addInitScript(() => {
    localStorage.setItem("chat:last-active-id", "video-chat");
    localStorage.setItem("ria.chat.queue", JSON.stringify({ "video-chat": [{ id: "queued", text: "Keep this pending", attachments: [] }] }));
    localStorage.setItem("chat:prefs:video-chat", JSON.stringify({ modelMode: "video", selectedVideoModel: "retired/model" }));
  });
  const posts: string[] = [];
  page.on("request", request => { if (request.method() === "POST" && /\/api\/(?:video|chat|image|conversations)\b/.test(request.url())) posts.push(request.url()); });
  await page.goto("/chat");
  await expect(page.locator("video")).toHaveAttribute("src", "/api/media/" + assetId);
  await expect(page.getByRole("button", { name: "重新生成", exact: true })).toHaveCount(0);
  await page.getByRole("combobox").filter({ hasText: "聊天模式" }).click();
  await expect(page.getByRole("option", { name: "文生图模式", exact: true })).toBeVisible();
  await expect(page.getByRole("option", { name: /视频/ })).toHaveCount(0);
  await page.reload();
  await expect(page.locator("video")).toHaveAttribute("src", "/api/media/" + assetId);
  await expect(page.getByPlaceholder(/输入你的问题/)).toBeVisible();
  await expect(page.locator(".composer-queue-held")).toContainText("请先检查排队消息");
  await expect(page.locator(".composer-queue-text")).toHaveText("Keep this pending");
  expect(posts).toEqual([]);
});

test("an image-mode edit appends a picture and preserves both prompts after switching to chat", async ({ page }) => {
  await emptyPanels(page);
  const row = { ...summary("picture", "Pictures"), modelPreferences: null };
  const original = { ...storedMessage("question", "Original prompt"), role: "user" };
  const history = [original, storedMessage("answer", "Original answer")];
  const id = "ab52f7d3-7867-4345-bb76-f2974fae101c";
  const asset = { assetId: id, mediaType: "image/png", relativePath: "private/image.png", url: "/api/media/" + id };
  const requests: string[] = [];
  await page.route("**/api/conversations", route => route.fulfill({ json: { data: [row] } }));
  await mockConversationModelPreferences(page, row);
  await page.route("**/api/conversations/picture/messages", route => {
    if (route.request().method() !== "POST") return route.fulfill({ json: { data: history } });
    const input = route.request().postDataJSON();
    requests.push(input.role);
    if (requests.length === 1) {
      return route.fulfill({ status: 400, json: { error: { code: "VALIDATION_ERROR", message: "Prompt refused" } } });
    }
    history.push({ ...input, id: input.clientMessageId, createdAt: now });
    return route.fulfill({ status: 201, json: { data: input } });
  });
  await page.route("**/api/conversations/picture/messages/*", route => { requests.push("rewrite"); return route.abort(); });
  await page.route("**/api/chat", route => { requests.push("chat"); return route.abort(); });
  await page.route("**/api/image", route => {
    const { model, prompt } = route.request().postDataJSON();
    requests.push(model.modelId + "/" + prompt);
    return route.fulfill({ json: { asset, modelId: model.modelId } });
  });
  await page.route("**" + asset.url, route => route.fulfill({ contentType: "image/png", body: testPng }));
  await page.goto("/chat?conversationId=picture");
  const regenerate = page.getByRole("button", { name: "重新生成", exact: true });
  await expect(regenerate).toBeEnabled();
  await page.getByRole("combobox").filter({ hasText: "聊天模式" }).click();
  await page.getByRole("option", { name: "文生图模式", exact: true }).click();
  await expect(regenerate).toHaveCount(0);
  await page.getByText(original.content, { exact: true }).hover();
  await page.getByRole("button", { name: "编辑消息" }).click();
  await page.locator("article textarea").fill("Draw a tree");
  await page.getByRole("button", { name: "重新发送", exact: true }).click();
  await expect(page.getByText("Prompt refused")).toBeVisible();
  await expect(page.locator("article textarea")).toHaveValue("Draw a tree");
  expect(requests).toEqual(["user"]);
  await page.getByRole("button", { name: "重新发送", exact: true }).click();
  await expect(page.getByTestId("generated-image")).toBeVisible();
  await page.getByRole("combobox").filter({ hasText: "文生图模式" }).click();
  await page.getByRole("option", { name: "聊天模式", exact: true }).click();
  await expect(page.getByPlaceholder(/输入你的问题/)).toBeVisible();
  await expect(regenerate).toHaveCount(0);
  await expect(page.getByText(original.content, { exact: true })).toBeVisible();
  const revised = page.locator("article").filter({ has: page.getByText("Draw a tree", { exact: true }) });
  await revised.hover();
  await revised.getByRole("button", { name: "编辑消息" }).click();
  await expect(page.getByRole("button", { name: "重新发送", exact: true })).toBeVisible();
  expect(requests).toEqual(["user", "user", DEFAULT_IMAGE_MODEL + "/Draw a tree", "assistant"]);
});

test("an inherited pause waits for the last selected model before draining a legacy queue", async ({ page }) => {
  await emptyPanels(page);
  const models = [DEFAULT_MODEL, "google/gemini-3-flash-preview", "anthropic/claude-sonnet-4.6"];
  const chat = { ...summary("inherited", "Pending messages"), modelPreferences: null };
  await page.addInitScript(model => {
    localStorage.setItem("chat:prefs:inherited", JSON.stringify({ selectedChatModel: model }));
    localStorage.setItem("ria.chat.queue", JSON.stringify({ inherited: [{ id: "queued", text: "Review this", attachments: [] }] }));
  }, DEFAULT_MODEL);
  await page.route("**/api/models", route => route.fulfill({ json: {
    ...modelsRouteFixture(models.map(id => fixtureLibraryItem(id, ["chat"])), { chat: DEFAULT_MODEL }), reviewInheritedQueue: true,
  } }));
  await page.route("**/api/conversations", route => route.fulfill({ json: { data: [chat] } }));
  await page.route("**/api/conversations/inherited/messages", route => route.fulfill({ json: { data: [] } }));
  let releaseFirst!: () => void, releaseLast!: () => void;
  const first = new Promise<void>(resolve => { releaseFirst = resolve; });
  const last = new Promise<void>(resolve => { releaseLast = resolve; });
  const events: string[] = [];
  await page.route("**/api/conversations/inherited", async route => {
    if (route.request().method() === "PATCH") {
      const { modelPreferences } = route.request().postDataJSON();
      const id = modelPreferences.selectedChatModel.modelId;
      events.push("saving " + id);
      await (id === models[1] ? first : last);
      chat.modelPreferences = modelPreferences;
      events.push("saved " + id);
    }
    return route.fulfill({ json: { data: chat } });
  });
  await page.route("**/api/chat", route => {
    const { model, messages } = route.request().postDataJSON();
    events.push("sent " + messages.at(-1).id + " to " + model.modelId);
    return route.fulfill({ status: 400, json: { error: { code: "VALIDATION_ERROR", message: "End of test" } } });
  });
  await page.goto("/chat?conversationId=inherited");
  const confirm = page.getByRole("button", { name: "发送第一条", exact: true });
  const picker = page.getByRole("combobox", { name: "选择模型", exact: true });
  try {
    await expect(confirm).toBeEnabled();
    for (const model of models.slice(1)) {
      await picker.click();
      await page.getByRole("option", { name: model, exact: true }).click();
      await expect(picker).toContainText(model);
    }
    await expect(confirm).toBeDisabled();
    releaseFirst();
    await expect.poll(() => events).toEqual(["saving " + models[1], "saved " + models[1], "saving " + models[2]]);
    await expect(confirm).toBeDisabled();
  } finally { releaseFirst(); releaseLast(); }
  await expect.poll(() => events.slice(3)).toEqual(["saved " + models[2], "sent queued to " + models[2]]);
});

for (const narrow of [false, true]) {
  test(`sidebar conversations keep their order, one-line titles and keyboard menus usable ${narrow ? "in a narrow window" : "on desktop"}`, async ({ page }) => {
    await page.clock.setFixedTime(new Date("2026-10-16T19:00:00Z"));
    if (narrow) await page.setViewportSize({ width: 390, height: 780 });
    await emptyPanels(page);
    const longTitle = "梳理产品界面的交互细节与下一阶段的完整设计计划";
    const chats = [
      { ...summary("pinned", "本周工作计划"), pinned: true, lastMessageAt: "2026-09-01T19:00:00Z" },
      { ...summary("today", longTitle), lastMessageAt: "2026-10-16T18:00:00Z" },
      { ...summary("yesterday", "读书笔记"), lastMessageAt: "2026-10-15T19:00:00Z" },
      { ...summary("week", "下周学习安排"), lastMessageAt: "2026-10-13T19:00:00Z" },
      { ...summary("older", "项目需求讨论"), lastMessageAt: "2026-09-20T19:00:00Z" },
      { ...summary("hidden", "知识库文档总结"), lastMessageAt: "2026-09-19T19:00:00Z" },
    ];
    await page.route("**/api/conversations", route => route.fulfill({ json: { data: chats } }));
    await page.route("**/api/conversations/*/messages", route => route.fulfill({ json: { data: [] } }));
    await page.goto("/chat");
    const sidebar = await openRecentConversations(page);
    await expect(sidebar.getByRole("region", { name: "置顶", exact: true }).locator(".sidebar-chat-open")).toHaveText(["本周工作计划"]);
    // Every other conversation in one list, most recently active first, with no dates.
    await expect(sidebar.getByRole("region")).toHaveCount(2);
    const ordinary = sidebar.getByRole("region", { name: "会话", exact: true });
    await expect(ordinary.getByRole("button", { name: "新会话", exact: true })).toBeVisible();
    await expect(ordinary.locator(".sidebar-chat-open"))
      .toHaveText([longTitle, "读书笔记", "下周学习安排", "项目需求讨论", "知识库文档总结"]);
    // A long title stays on one line, cut short, with the whole of it on hover.
    const long = sidebar.getByRole("button", { name: new RegExp(`^${longTitle}`) });
    expect((await long.boundingBox())!.height).toBeLessThanOrEqual(33);
    // Cut short, it shows in full when pointed at; a title that fits shows no tip.
    await long.getByText(longTitle, { exact: true }).hover();
    await expect(page.getByRole("tooltip")).toHaveText(longTitle);
    await sidebar.getByText("读书笔记", { exact: true }).hover();
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await page.mouse.move(0, 0);
    const action = sidebar.getByRole("button", { name: `会话操作：${longTitle}`, exact: true });
    await action.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("menu")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(action).toBeFocused();
    await page.keyboard.press("Enter");
    await page.getByRole("menuitem", { name: "重命名", exact: true }).click();
    const editor = sidebar.getByRole("textbox", { name: "重命名", exact: true });
    await expect(editor).toBeFocused();
    await editor.fill("还未保存的标题");
    await page.keyboard.press("Escape");
    await expect(sidebar.getByRole("button", { name: new RegExp(`^${longTitle}`) })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}
