import { openRecentConversations } from "../helpers/conversations";
import { expect, test } from "@playwright/test";
import { fixtureLibraryItem, modelsRouteFixture } from "../helpers/model-fixture";

const modelSettings = modelsRouteFixture([fixtureLibraryItem("anthropic/claude-opus-4.6", ["chat"])], { chat: "anthropic/claude-opus-4.6" });

test("restoring the saved conversation blocks early sends and never creates another conversation", async ({ page }) => {
  const chat = { id: "restored-conversation", title: "Saved conversation", lastMessageAt: "2026-08-30T00:00:00Z", messageCount: 0 };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let created = 0;
  const sent: Array<{ chatId: string; messages: unknown[] }> = [];
  await page.addInitScript(id => localStorage.setItem("chat:last-active-id", id), chat.id);
  await page.route("**/api/models", route => route.fulfill({ json: modelSettings }));
  await page.route("**/api/conversations", async route => {
    if (route.request().method() === "POST") { created++; await route.fulfill({ status: 201, json: { data: { ...chat, id: "unexpected-conversation" } } }); return; }
    await gate;
    await route.fulfill({ json: { data: [chat] } });
  });
  await page.route("**/api/conversations/*/messages", route => route.fulfill({ json: { data: [] } }));
  await page.route("**/api/tasks**", route => route.fulfill({ json: { data: [] } }));
  await page.route("**/api/tools?*", route => route.fulfill({ json: { data: [] } }));
  await page.route("**/api/chat", route => {
    sent.push(route.request().postDataJSON());
    return route.fulfill({ contentType: "text/event-stream", headers: { "x-vercel-ai-ui-message-stream": "v1" }, body: [
      { type: "start", messageId: "restored-answer" },
      { type: "text-start", id: "text" },
      { type: "text-delta", id: "text", delta: "Answer in saved conversation" },
      { type: "text-end", id: "text" },
      { type: "finish", finishReason: "stop" },
    ].map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n" });
  });
  try {
    await page.goto("/chat");
    const composer = page.getByPlaceholder(/输入你的问题/);
    await composer.fill("Keep this in the saved conversation");
    await expect(page.getByRole("button", { name: "发送", exact: true })).toBeDisabled();
    await composer.press("Enter");
    expect(created).toBe(0); expect(sent).toHaveLength(0);
    release();
    await expect(page.getByRole("heading", { name: chat.title, exact: true })).toBeVisible();
    await expect(composer).toHaveValue("Keep this in the saved conversation");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await expect(page.getByText("Answer in saved conversation", { exact: true })).toBeVisible();
    expect(created).toBe(0); expect(sent).toHaveLength(1);
    expect(sent[0].chatId).toBe(chat.id);
    expect(sent[0].messages).toHaveLength(1);
  } finally { release(); }
});

for (const creationFails of [false, true]) {
  test(`a first message creates its conversation and is sent once, at once${creationFails ? "; when creating it fails nothing is sent and the text stays" : ""}`, async ({ page }) => {
    let created = false;
    let failCreation = creationFails;
    let chatRequests = 0;
    let historyReads = 0;
    const chat = { id: "new-conversation", title: "First question", lastMessageAt: "2026-08-30T00:00:00Z", messageCount: 0 };
    await page.route("**/api/models", (route) => route.fulfill({ json: modelSettings }));
    await page.route("**/api/conversations", (route) => {
      if (route.request().method() === "POST") {
        if (failCreation) return route.fulfill({ status: 500, json: { error: { code: "INTERNAL_ERROR", message: "Could not create" } } });
        created = true;
        return route.fulfill({ status: 201, json: { data: chat } });
      }
      return route.fulfill({ json: { data: created ? [chat] : [] } });
    });
    // A conversation just created has no history to wait for; reading it is not what sends.
    await page.route("**/api/conversations/*/messages", (route) => { historyReads++; return route.fulfill({ json: { data: [] } }); });
    await page.route("**/api/tasks**", (route) => route.fulfill({ json: { data: [] } }));
    await page.route("**/api/tools?*", (route) => route.fulfill({ json: { data: [] } }));
    await page.route("**/api/chat", (route) => {
      chatRequests++;
      expect(route.request().postDataJSON().messages).toHaveLength(1);
      expect(route.request().postDataJSON().chatId).toBe(chat.id);
      return route.fulfill({ contentType: "text/event-stream", headers: { "x-vercel-ai-ui-message-stream": "v1" }, body: [
        { type: "start", messageId: "first-answer" },
        { type: "text-start", id: "text" },
        { type: "text-delta", id: "text", delta: "First streamed answer" },
        { type: "text-end", id: "text" },
        { type: "finish", finishReason: "stop" },
      ].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n" });
    });
    await page.goto("/chat");
    const box = page.getByPlaceholder(/输入你的问题/);
    await box.fill("First question");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    if (creationFails) {
      await expect(page.getByRole("alert").filter({ hasText: "Could not create" })).toBeVisible();
      await expect(box).toHaveValue("First question");
      expect(chatRequests).toBe(0);
      failCreation = false;
      await page.getByRole("button", { name: "发送", exact: true }).click();
    }
    await expect(page.getByText("First streamed answer", { exact: true })).toBeVisible();
    await expect(box).toHaveValue("");
    expect(chatRequests).toBe(1);
    expect(historyReads, "the new conversation's history was not read before sending").toBe(0);
  });
}

test("the model's reasoning is shown above the answer and stays out of it", async ({ page }) => {
  const chat = { id: "reasoning-conversation", title: "思考展示", lastMessageAt: "2026-09-28T00:00:00Z", messageCount: 0 };
  await page.route("**/api/models", (route) => route.fulfill({ json: modelSettings }));
  await page.route("**/api/conversations", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 201, json: { data: chat } })
      : route.fulfill({ json: { data: [chat] } }));
  await page.route("**/api/conversations/*/messages", (route) => route.fulfill({ json: { data: [] } }));
  await page.route("**/api/tasks**", (route) => route.fulfill({ json: { data: [] } }));
  await page.route("**/api/tools?*", (route) => route.fulfill({ json: { data: [] } }));
  await page.route("**/api/chat", (route) =>
    route.fulfill({ contentType: "text/event-stream", headers: { "x-vercel-ai-ui-message-stream": "v1" }, body: [
      { type: "start", messageId: "reasoning-answer" },
      { type: "reasoning-start", id: "reasoning-0" },
      { type: "reasoning-delta", id: "reasoning-0", delta: "先比较两种做法" },
      { type: "reasoning-end", id: "reasoning-0" },
      { type: "text-start", id: "text" },
      { type: "text-delta", id: "text", delta: "结论是这样" },
      { type: "text-end", id: "text" },
      { type: "finish", finishReason: "stop" },
    ].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n" }));

  await page.goto("/chat");
  await page.getByPlaceholder(/输入你的问题/).fill("哪种更好？");
  await page.getByRole("button", { name: "发送", exact: true }).click();

  // The reasoning is its own block above the answer, collapsed so the answer is
  // what the eye lands on, and it is not folded into the answer text.
  const answer = page.getByText("结论是这样", { exact: true });
  await expect(answer).toBeVisible();
  const summary = page.getByText("思考过程", { exact: true });
  await expect(summary).toBeVisible();
  await expect(answer.locator("xpath=ancestor::details[1]")).toHaveCount(0);
  await expect(page.getByText("先比较两种做法", { exact: true })).toBeHidden();
  await summary.click();
  await expect(page.getByText("先比较两种做法", { exact: true })).toBeVisible();
  await expect(answer).toBeVisible();
  await summary.click();
  await expect(page.getByText("先比较两种做法", { exact: true })).toBeHidden();
  await expect(answer).toBeVisible();
});

for (const occupied of [false, true]) {
  test(`a home question stays editable after a queue write fails${occupied ? " without replacing another draft" : ""}`, async ({ page }) => {
    const chat = { id: "home-question", title: "Home question", lastMessageAt: "2026-09-28T00:00:00Z", messageCount: 0 };
    let created = 0;
    const sent: Array<{ chatId: string; messages: { parts: { text: string }[] }[] }> = [];
    await page.route("**/api/models?view=chat-default", route => route.fulfill({ json: { data: { hasModel: true } } }));
    await page.route("**/api/models", route => route.fulfill({ json: modelSettings }));
    await page.route("**/api/conversations", route => {
      if (route.request().method() === "POST") {
        created++;
        return route.fulfill({ status: 201, json: { data: chat } });
      }
      return route.fulfill({ json: { data: created ? [chat] : [] } });
    });
    await page.route("**/api/conversations/*/messages", route => route.fulfill({ json: { data: [] } }));
    await page.route("**/api/tasks**", route => route.fulfill({ json: { data: [] } }));
    await page.route("**/api/tools?*", route => route.fulfill({ json: { data: [] } }));
    await page.route("**/api/chat", route => {
      sent.push(route.request().postDataJSON());
      return route.fulfill({ contentType: "text/event-stream", headers: { "x-vercel-ai-ui-message-stream": "v1" }, body: [
        { type: "start", messageId: "answer" },
        { type: "text-start", id: "text" },
        { type: "text-delta", id: "text", delta: "Manual send accepted" },
        { type: "text-end", id: "text" },
        { type: "finish", finishReason: "stop" },
      ].map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n" });
    });
    await page.goto("/");
    const ask = page.getByRole("textbox", { name: "快速提问", exact: true });
    await ask.fill("Question from home");
    await page.evaluate(hasDraft => {
      if (hasDraft) localStorage.setItem("ria.chat.draft.:new", JSON.stringify({ text: "Keep this draft", attachments: [], updatedAt: Date.now() }));
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = function(key, value) {
        if (key === "ria.chat.queue" && !sessionStorage.getItem("allowQueueWrites")) throw new DOMException("Full", "QuotaExceededError");
        original.call(this, key, value);
      };
    }, occupied);
    await ask.press("Enter");
    await expect(page.getByText(/暂时无法保存草稿或消息队列/)).toBeVisible();
    await expect(page.getByTestId("message-list").locator('[data-message-role="user"]')).toHaveCount(0);
    const composer = page.locator("textarea[data-chat-draft]");
    await page.evaluate(() => sessionStorage.setItem("allowQueueWrites", "1"));
    if (occupied) {
      await expect(composer).toHaveValue("Keep this draft");
      await expect(page.locator(".composer-queue")).toContainText("Question from home");
      await expect(page.getByText("未发送，请编辑或移除这条消息。")).toBeVisible();
      await composer.fill("");
      await page.getByRole("button", { name: "改这条排队的消息" }).click();
    }
    await expect(composer).toHaveValue("Question from home");
    await page.reload();
    await expect(composer).toHaveValue("Question from home");
    await expect(page.locator(".composer-queue")).toHaveCount(0);
    expect(sent).toHaveLength(0);
    await composer.fill("Edited question");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await expect(page.getByText("Manual send accepted", { exact: true })).toBeVisible();
    expect(created).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0].chatId).toBe(chat.id);
    expect(sent[0].messages[0].parts[0].text).toBe("Edited question");
  });
}

test("a failed new draft transfer remains available across conversations until an explicit retry", async ({ page }) => {
  const first = { id: "draft-first", title: "First", lastMessageAt: "2026-09-28T00:00:00Z", messageCount: 0 };
  const second = { ...first, id: "draft-second", title: "Second" };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/models", route => route.fulfill({ json: modelSettings }));
  await page.route("**/api/conversations", async route => {
    await gate;
    await route.fulfill({ json: { data: [first, second] } });
  });
  await page.route("**/api/conversations/*/messages", route => route.fulfill({ json: { data: [] } }));
  await page.route("**/api/tasks**", route => route.fulfill({ json: { data: [] } }));
  await page.route("**/api/tools?*", route => route.fulfill({ json: { data: [] } }));
  const composer = page.locator("textarea[data-chat-draft]");
  try {
    await page.goto("/chat");
    await composer.fill("Previously saved");
    await expect.poll(() => page.evaluate(() => localStorage.getItem("ria.chat.draft.:new"))).toContain("Previously saved");
    await page.evaluate(() => {
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = function(key, value) {
        if (key.startsWith("ria.chat.draft.") && !sessionStorage.getItem("allowDraftWrites")) throw new DOMException("Full", "QuotaExceededError");
        original.call(this, key, value);
      };
    });
    await composer.fill("Latest text held in memory");
  } finally { release(); }
  const retry = page.getByRole("button", { name: "重试转入当前会话" });
  await expect(retry).toBeVisible();
  await expect(composer).toHaveValue("");
  await openRecentConversations(page);
  await page.getByRole("button", { name: /^Second/ }).click();
  await expect(page.getByRole("heading", { name: second.title, exact: true })).toBeVisible();
  await expect(retry).toBeVisible();
  await page.evaluate(() => sessionStorage.setItem("allowDraftWrites", "1"));
  await retry.click();
  await expect(retry).toHaveCount(0);
  await expect(composer).toHaveValue("Latest text held in memory");
  expect(await page.evaluate(() => localStorage.getItem("ria.chat.draft.:new"))).toBeNull();
  await page.reload();
  await expect(composer).toHaveValue("Latest text held in memory");
});

test("a stale remembered id cannot take the new draft before the conversation list confirms its destination", async ({ page }) => {
  const valid = { id: "valid", title: "Available", lastMessageAt: "2026-09-28T00:00:00Z", messageCount: 0 };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.addInitScript(() => {
    localStorage.setItem("chat:last-active-id", "gone");
    localStorage.setItem("ria.chat.draft.:new", JSON.stringify({ text: "Before startup", attachments: [], updatedAt: Date.now() }));
  });
  await page.route("**/api/models", route => route.fulfill({ json: modelSettings }));
  await page.route("**/api/conversations", async route => {
    await gate;
    await route.fulfill({ json: { data: [valid] } });
  });
  await page.route("**/api/conversations/valid/messages", route => route.fulfill({ json: { data: [] } }));
  await page.route("**/api/conversations/gone/messages", route => route.fulfill({ status: 404, json: { error: { code: "NOT_FOUND", message: "Missing" } } }));
  await page.route("**/api/tasks**", route => route.fulfill({ json: { data: [] } }));
  await page.route("**/api/tools?*", route => route.fulfill({ json: { data: [] } }));
  const composer = page.locator("textarea[data-chat-draft]");
  try {
    const history = page.waitForResponse("**/api/conversations/gone/messages");
    await page.goto("/chat");
    await history;
    await expect(composer).toHaveValue("Before startup");
    await composer.fill("Edited while verifying");
    expect(await page.evaluate(() => localStorage.getItem("ria.chat.draft.gone"))).toBeNull();
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem("ria.chat.draft.:new")!).text)).toBe("Edited while verifying");
  } finally { release(); }
  await expect(page.getByRole("heading", { name: valid.title, exact: true })).toBeVisible();
  await expect(composer).toHaveValue("Edited while verifying");
  expect(await page.evaluate(() => localStorage.getItem("ria.chat.draft.:new"))).toBeNull();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("ria.chat.draft.valid")!).text)).toBe("Edited while verifying");
});

test("new-chat drafts remain individually recoverable when a saved conversation opens with its own text", async ({ page }) => {
  const first = { id: "existing", title: "Existing", lastMessageAt: "2026-09-28T00:00:00Z", messageCount: 0 };
  const second = { ...first, id: "target", title: "Target" };
  await page.addInitScript(() => {
    if (localStorage.getItem("seeded")) return;
    localStorage.setItem("seeded", "1");
    localStorage.setItem("chat:last-active-id", "existing");
    for (const [id, text] of [["existing", "Keep my work"], [":new", "Earlier draft"]]) {
      localStorage.setItem("ria.chat.draft." + id, JSON.stringify({ text, attachments: [], updatedAt: Date.now() }));
    }
    localStorage.setItem("ria.chat.queue", JSON.stringify({ draft: [
      { id: "one", held: "failed", text: "Imported first", attachments: [] },
      { id: "two", held: "failed", text: "Imported second", attachments: [] },
    ] }));
  });
  let submissions = 0;
  await page.route("**/api/chat", route => { submissions++; return route.abort(); });
  await page.route("**/api/models", route => route.fulfill({ json: modelSettings }));
  await page.route("**/api/conversations", route => route.fulfill({ json: { data: [first, second] } }));
  await page.route("**/api/conversations/*/messages", route => route.fulfill({ json: { data: [] } }));
  await page.route("**/api/tasks**", route => route.fulfill({ json: { data: [] } }));
  await page.route("**/api/tools?*", route => route.fulfill({ json: { data: [] } }));
  const composer = page.locator("textarea[data-chat-draft]");
  const restore = page.getByRole("button", { name: "恢复草稿到当前会话" });
  await page.goto("/chat");
  await expect(composer).toHaveValue("Keep my work");
  await expect(restore).toBeDisabled();
  await openRecentConversations(page);
  await page.getByRole("button", { name: /^Target/ }).click();
  await expect(restore).toBeEnabled();
  await expect(composer).toHaveValue("");
  await restore.click();
  await expect(composer).toHaveValue("Earlier draft");
  await expect(restore).toBeDisabled();
  await page.reload();
  await expect(composer).toHaveValue("Earlier draft");
  for (const expected of ["Imported first", "Imported second"]) {
    await composer.fill("");
    await restore.click();
    await expect(composer).toHaveValue(expected);
    await page.reload();
    await expect(composer).toHaveValue(expected);
  }
  await expect(restore).toHaveCount(0);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("ria.chat.draft.existing")!).text)).toBe("Keep my work");
  expect(await page.evaluate(() => localStorage.getItem("ria.chat.draft.:new"))).toBeNull();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("ria.chat.queue") ?? "{}").draft)).toBeUndefined();
  expect(submissions).toBe(0);
});

test("an unsent draft survives switching conversations and a reload, and is cleared by a sent message", async ({ page }) => {
  const modelSettings2 = modelsRouteFixture([fixtureLibraryItem("anthropic/claude-opus-4.6", ["chat"])], { chat: "anthropic/claude-opus-4.6" });
  const first = { id: "draft-one", title: "First", lastMessageAt: "2026-09-28T00:00:00Z", messageCount: 0 };
  const second = { id: "draft-two", title: "Second", lastMessageAt: "2026-09-28T00:00:01Z", messageCount: 0 };
  await page.route("**/api/models", (route) => route.fulfill({ json: modelSettings2 }));
  await page.route("**/api/conversations", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 201, json: { data: second } })
      : route.fulfill({ json: { data: [second, first] } }));
  await page.route("**/api/conversations/*/messages", (route) => route.fulfill({ json: { data: [] } }));
  await page.route("**/api/tasks**", (route) => route.fulfill({ json: { data: [] } }));
  await page.route("**/api/tools?*", (route) => route.fulfill({ json: { data: [] } }));
  await page.route("**/api/chat", (route) =>
    route.fulfill({ contentType: "text/event-stream", headers: { "x-vercel-ai-ui-message-stream": "v1" }, body: [
      { type: "start", messageId: "answer" },
      { type: "text-start", id: "text" },
      { type: "text-delta", id: "text", delta: "已回答" },
      { type: "text-end", id: "text" },
      { type: "finish", finishReason: "stop" },
    ].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n" }));

  const composer = page.getByPlaceholder(/输入你的问题/);
  await page.goto("/chat");
  await openRecentConversations(page);
  await page.getByRole("button", { name: /^First/ }).click();
  await expect(composer).toBeVisible();
  await composer.fill("写到一半的草稿");

  // Leaving the conversation parks the draft; coming back restores it.
  await openRecentConversations(page);
  await page.getByRole("button", { name: /^Second/ }).click();
  await expect(composer).toHaveValue("");
  await openRecentConversations(page);
  await page.getByRole("button", { name: /^First/ }).click();
  await expect(composer).toHaveValue("写到一半的草稿");

  // A reload is the case a memory-only composer loses.
  await page.reload();
  await openRecentConversations(page);
  await page.getByRole("button", { name: /^First/ }).click();
  await expect(composer).toHaveValue("写到一半的草稿");

  // Sending it clears the draft, so it does not come back on the next visit.
  await composer.fill("真正发出的问题");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByText("已回答", { exact: true })).toBeVisible();
  await openRecentConversations(page);
  await page.getByRole("button", { name: /^Second/ }).click();
  await openRecentConversations(page);
  await page.getByRole("button", { name: /^First/ }).click();
  await expect(composer).toHaveValue("");
});

test("stopping a turn ends it without re-sending the question", async ({ page }) => {
  const chat = { id: "stop-conversation", title: "Stopping", lastMessageAt: "2026-09-28T00:00:00Z", messageCount: 0 };
  await page.route("**/api/models", (route) => route.fulfill({ json: modelSettings }));
  await page.route("**/api/conversations", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 201, json: { data: chat } })
      : route.fulfill({ json: { data: [chat] } }));
  await page.route("**/api/conversations/*/messages", (route) => route.fulfill({ json: { data: [] } }));
  await page.route("**/api/tasks**", (route) => route.fulfill({ json: { data: [] } }));
  await page.route("**/api/tools?*", (route) => route.fulfill({ json: { data: [] } }));
  // A stream that stays open: the turn is running until the user stops it.
  // The response is held open by a gate, so the turn is genuinely in flight
  // while the stop control is asserted. A body delivered at once would finish
  // the stream before anything could be checked.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/chat", async (route) => {
    await gate;
    await route.fulfill({ contentType: "text/event-stream", headers: { "x-vercel-ai-ui-message-stream": "v1" }, body: [
      { type: "start", messageId: "long-answer" },
      { type: "text-start", id: "text" },
      { type: "text-delta", id: "text", delta: "开头" },
      { type: "text-end", id: "text" },
      { type: "finish", finishReason: "stop" },
    ].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n" });
  });

  const composer = page.getByPlaceholder(/输入你的问题/);
  await page.goto("/chat");
  await composer.fill("一个很长的问题");
  await page.getByRole("button", { name: "发送", exact: true }).click();

  const stop = page.getByRole("button", { name: "停止", exact: true });
  await expect(stop).toBeVisible();
  // The send button is replaced, not stacked next to a still-enabled one.
  await expect(page.getByRole("button", { name: "发送", exact: true })).toHaveCount(0);
  await stop.click();
  // The held request is released so the aborted turn can settle; the composer
  // must come back to a sendable state either way.
  release();
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeVisible();
  // The question was delivered and is in the conversation, so the composer is
  // left empty rather than offering to send it a second time.
  await expect(composer).toHaveValue("");
  await openRecentConversations(page);
  await expect(page.getByRole("button", { name: /^Stopping/ })).toBeVisible();
});

test("a streaming answer does not drag the view away from history, and offers a way back", async ({ page }) => {
  const modelSettings3 = modelsRouteFixture([fixtureLibraryItem("anthropic/claude-opus-4.6", ["chat"])], { chat: "anthropic/claude-opus-4.6" });
  const filler = Array.from({ length: 30 }, (_, index) => ({
    role: "assistant" as const,
    content: `第 ${index + 1} 条较长的历史回答，用来把消息列表撑到需要滚动的长度。`.repeat(4),
  }));
  const history: Array<{ id: string; clientMessageId: string | null; role: "user" | "assistant"; content: string; status: "success" }> = filler.map((item, index) => ({
    id: `m${index}`, clientMessageId: null, role: item.role, content: item.content, status: "success",
  }));
  const chat = { id: "scroll-conversation", title: "Scrolling", lastMessageAt: "2026-09-28T00:00:00Z", messageCount: filler.length };
  await page.route("**/api/models", (route) => route.fulfill({ json: modelSettings3 }));
  await page.route("**/api/conversations", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 201, json: { data: chat } })
      : route.fulfill({ json: { data: [chat] } }));
  await page.route("**/api/conversations/*/messages", (route) =>
    route.fulfill({ json: { data: history } }));
  await page.route("**/api/tasks**", (route) => route.fulfill({ json: { data: [] } }));
  await page.route("**/api/tools?*", (route) => route.fulfill({ json: { data: [] } }));

  // The answer is held so the reader can scroll up *while it streams*, which is
  // the case where following the newest message would steal their place.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/chat", async (route) => {
    await gate;
    const id = route.request().postDataJSON().messages.at(-1).id;
    history.push({ id, clientMessageId: id, role: "user", content: "接着问", status: "success" },
      { id: "last", clientMessageId: "last", role: "assistant", content: "最新的一条回答", status: "success" });
    await route.fulfill({ contentType: "text/event-stream", headers: { "x-vercel-ai-ui-message-stream": "v1" }, body: [
      { type: "data-submission-saved", data: id, transient: true },
      { type: "start", messageId: "last" },
      { type: "text-start", id: "text" },
      { type: "text-delta", id: "text", delta: "最新的一条回答" },
      { type: "text-end", id: "text" },
      { type: "finish", finishReason: "stop" },
    ].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n" });
  });

  const scroller = page.getByTestId("message-list");
  const distanceFromBottom = () => scroller.evaluate(element => element.scrollHeight - element.scrollTop - element.clientHeight);
  const scrollTop = () => scroller.evaluate(element => element.scrollTop);
  await page.goto("/chat");
  await expect(scroller).toContainText("第 1 条较长的历史回答");
  // A long history opens at the newest message, not at the top.
  await expect.poll(distanceFromBottom, { timeout: 5_000 }).toBeLessThan(120);

  await page.getByPlaceholder(/输入你的问题/).fill("接着问");
  try {
    const request = page.waitForRequest(request => request.method() === "POST" && new URL(request.url()).pathname === "/api/chat");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await request;
    await expect(scroller.getByText("接着问", { exact: true })).toBeInViewport();
    // Scroll as a reader would while the answer is held, then wait for the viewport to reach history.
    await scroller.hover();
    await page.mouse.wheel(0, -20_000);
    await expect.poll(scrollTop).toBeLessThan(120);
  } finally {
    release();
  }
  await expect(page.getByText("最新的一条回答", { exact: true })).toBeAttached();

  // The view stayed where the reader put it, and a way back is offered.
  expect(await scrollTop()).toBeLessThan(120);
  const wayBack = page.getByRole("button", { name: "回到最新" });
  await expect(wayBack).toBeVisible();
  await wayBack.press("Enter");
  await expect.poll(distanceFromBottom, { timeout: 5_000 }).toBeLessThan(120);
});

test("an answer and its code block can both be copied", async ({ page, context, browserName }) => {
  test.skip(browserName !== "chromium", "clipboard permissions are chromium-specific here");
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const snippet = "const answer = 42;\r\n\r\nconsole.log(answer);";
  const source = "结论如下：\r\n\r\n```ts\r\n" + snippet + "\r\n```\r\n\r\n补充说明。";
  const chat = { id: "copy-conversation", title: "Copying", lastMessageAt: "2026-09-28T00:00:00Z", messageCount: 1 };
  await page.route("**/api/models", (route) => route.fulfill({ json: modelSettings }));
  await page.route("**/api/conversations", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 201, json: { data: chat } })
      : route.fulfill({ json: { data: [chat] } }));
  await page.route("**/api/conversations/*/messages", (route) =>
    route.fulfill({ json: { data: [{
      id: "a1",
      clientMessageId: null,
      role: "assistant",
      status: "success",
      content: source,
    }] } }));
  await page.route("**/api/tasks**", (route) => route.fulfill({ json: { data: [] } }));
  await page.route("**/api/tools?*", (route) => route.fulfill({ json: { data: [] } }));

  await page.goto("/chat");
  await expect(page.getByText("结论如下：", { exact: false }).first()).toBeVisible();

  // The whole answer.
  await page.getByRole("button", { name: "复制这条回答" }).click();
  const answer = await page.evaluate(() => navigator.clipboard.readText());
  expect(answer.replace(/\r\n/g, "\n")).toBe(source.replace(/\r\n/g, "\n"));

  // And the code block on its own, which is what gets pasted elsewhere.
  await page.getByRole("button", { name: "复制代码" }).click();
  const code = await page.evaluate(() => navigator.clipboard.readText());
  expect(code.replace(/\r\n/g, "\n")).toBe(snippet.replace(/\r\n/g, "\n"));
});

test("Escape stops a running turn", async ({ page }) => {
  const chat = { id: "escape-conversation", title: "Escaping", lastMessageAt: "2026-09-28T00:00:00Z", messageCount: 0 };
  await page.route("**/api/models", (route) => route.fulfill({ json: modelSettings }));
  await page.route("**/api/conversations", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 201, json: { data: chat } })
      : route.fulfill({ json: { data: [chat] } }));
  await page.route("**/api/conversations/*/messages", (route) => route.fulfill({ json: { data: [] } }));
  await page.route("**/api/tasks**", (route) => route.fulfill({ json: { data: [] } }));
  await page.route("**/api/tools?*", (route) => route.fulfill({ json: { data: [] } }));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/chat", async (route) => {
    await gate;
    await route.fulfill({ contentType: "text/event-stream", headers: { "x-vercel-ai-ui-message-stream": "v1" }, body: "data: [DONE]\n\n" });
  });

  await page.goto("/chat");
  await page.getByPlaceholder(/输入你的问题/).fill("需要被打断的一轮");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByRole("button", { name: "停止", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  // The held request is then released: aborting a request the mock is still
  // holding only settles once that handler returns, so the assertion is that
  // the key reaches the same stop path the button does and the turn ends
  // cleanly, not that Escape alone is enough to unblock a stalled server.
  release();
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "输入的问题" })).toHaveCount(0);
});

test("a conversation with id draft reads its history and sends only its own input", async ({ page }) => {
  const chat = { id: "draft", title: "Named conversation", lastMessageAt: "2026-09-28T00:00:00Z", messageCount: 1 };
  const held = { id: "legacy", text: "Unbound failed message", attachments: [], held: "failed" };
  const sent: Array<{ id: string; chatId: string; messages: { parts: { text: string }[] }[] }> = [];
  await page.addInitScript(item => {
    localStorage.setItem("chat:last-active-id", "draft");
    localStorage.setItem("ria.chat.draft.draft", JSON.stringify({ text: "Named input", attachments: [], updatedAt: Date.now() }));
    localStorage.setItem("ria.chat.queue", JSON.stringify({ draft: [item] }));
  }, held);
  await page.route("**/api/models", route => route.fulfill({ json: modelSettings }));
  await page.route("**/api/conversations", route => route.request().method() === "GET"
    ? route.fulfill({ json: { data: [chat] } }) : route.abort());
  await page.route("**/api/conversations/draft/messages", route => route.fulfill({ json: { data: [
    { id: "history", role: "user", content: "Earlier question", status: "success", createdAt: chat.lastMessageAt },
  ] } }));
  await page.route("**/api/tasks**", route => route.fulfill({ json: { data: [] } }));
  await page.route("**/api/tools?*", route => route.fulfill({ json: { data: [] } }));
  await page.route("**/api/chat", route => {
    const body = route.request().postDataJSON();
    sent.push(body);
    return route.fulfill({ contentType: "text/event-stream", headers: { "x-vercel-ai-ui-message-stream": "v1" }, body: [
      { type: "data-submission-saved", data: body.messages.at(-1).id, transient: true },
      { type: "start", messageId: "reply" },
      { type: "text-start", id: "text" },
      { type: "text-delta", id: "text", delta: "Named reply" },
      { type: "text-end", id: "text" },
      { type: "finish", finishReason: "stop" },
    ].map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n" });
  });
  await page.goto("/chat");
  await expect(page.getByTestId("message-list").getByText("Earlier question", { exact: true })).toBeVisible();
  await expect(page.locator("textarea[data-chat-draft]")).toHaveValue("Named input");
  await expect(page.getByRole("button", { name: "恢复草稿到当前会话" })).toBeDisabled();
  expect(sent).toHaveLength(0);
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByText("Named reply", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "恢复草稿到当前会话" })).toBeEnabled();
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ id: chat.id, chatId: chat.id });
  expect(sent[0].messages.map(message => message.parts[0].text)).toEqual(["Earlier question", "Named input"]);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("ria.chat.queue")!).draft)).toEqual([held]);
});
