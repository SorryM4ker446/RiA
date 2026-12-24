import { test as base, expect, type Page } from "@playwright/test";
import { mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { controlledChatStream, readChatError, trackChatStreams, type StreamWindow } from "../helpers/chat-stream";
import { openWorkspace } from "../helpers/workspace-entry";
import { startStandaloneServer } from "../helpers/standalone-server";
import { configureOfflineModels, fixtureLibraryItem, modelsRouteFixture } from "../helpers/model-fixture";
import { browserApi, browserData } from "../helpers/browser-api";
import { chooseFromSlashMenu, chosenWords, composerInput } from "../helpers/slash-menu";

const test = base.extend<{ app: Awaited<ReturnType<typeof startStandaloneServer>> }>({
  app: async ({}, runTest) => {
    const app = await startStandaloneServer({ modelFixture: true });
    try { await runTest(app); } finally { await app.close(); }
  },
});

const send = async (page: Page, text: string) => {
  await composerInput(page).fill(text);
  await page.getByRole("button", { name: "发送", exact: true }).click();
};

test("context usage shows full project instructions and reports when the model has no room", async ({ page, app }, info) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const folder = await mkdtemp(join(tmpdir(), "ria-context-project-"));
  const instructions = join(folder, "AGENTS.md");
  try {
    // The offline provider reports ten tokens for the whole request. Give this
    // part enough share of that total to survive rounding in the tooltip.
    await writeFile(instructions, "Use the project's established terminology in reports.\n".repeat(180));
    await openWorkspace(page, app.origin);
    await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
    const preferences = await browserData(page, "/api/models");
    // Allow room for the tool definitions and the first file. The second file
    // deliberately exceeds this window on its own.
    preferences.contextLimits["openrouter:anthropic/claude-opus-4.6"] = { contextLength: 48_000, maxOutputTokens: 2048 };
    expect((await browserApi(page, "/api/models", "PUT", preferences)).status).toBe(200);
    const grant = await browserApi(page, "/api/directory-grants", "POST", { path: folder });
    expect(grant.status).toBe(201);
    const chat = await browserApi(page, "/api/conversations", "POST", { title: "项目用量" });
    const chatId = chat.body.data.id;
    expect((await browserApi(page, `/api/conversations/${chatId}`, "PATCH", { workspaceGrantId: grant.body.data.id })).status).toBe(200);
    await page.goto(`${app.origin}/chat?conversationId=${chatId}`);
    const usage = page.getByLabel(/^上下文已用约/);
    const projectRow = page.locator(".context-usage-row").filter({ has: page.getByText("AGENTS.md", { exact: true }) });
    const started = page.waitForResponse(response => response.url() === `${app.origin}/api/chat` && response.request().method() === "POST");
    await send(page, "检查本地项目设置");
    expect((await started).status()).toBe(200);
    await usage.hover();
    await expect(projectRow).toBeVisible();
    await expect(projectRow.locator(".context-usage-tokens")).not.toHaveText("0");
    await info.attach("project instructions usage", { body: await page.screenshot(), contentType: "image/png" });

    await writeFile(instructions, "0".repeat(120_000));
    await trackChatStreams(page);
    const refusal = page.waitForResponse(response => response.url() === `${app.origin}/api/chat` && response.request().method() === "POST");
    await send(page, "再次检查本地项目设置");
    const refused = await refusal;
    expect(refused.status()).toBe(413);
    const { details } = (await readChatError(page)).error;
    expect(details.projectLimit).toBe("budget");
    expect(details.used).toBeGreaterThan(details.limit);
    await expect(page.getByText(/当前模型的上下文放不下完整的 AGENTS\.md.*工作区操作已暂停/).first()).toBeVisible();
    await expect(composerInput(page)).toHaveValue("再次检查本地项目设置");
    const retry = page.waitForResponse(response => response.url() === `${app.origin}/api/chat` && response.request().method() === "POST");
    await page.getByRole("button", { name: "本轮仅聊天", exact: true }).click();
    const resumed = await retry;
    expect(resumed.request().postDataJSON().chatOnly).toBe(true);
    expect(resumed.status()).toBe(200);
    const responseText = page.getByText("离线回答：再次检查本地项目设置", { exact: true });
    await expect(responseText).toBeVisible();
    await page.reload();
    await expect(responseText).toBeVisible();
    await expect(page.getByText("再次检查本地项目设置", { exact: true })).toHaveCount(1);
    await expect(page.getByRole("button", { name: "本轮仅聊天" })).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally {
    await unlink(instructions).catch(error => { if (error.code !== "ENOENT") throw error; });
    await rmdir(folder);
  }
});

test("the transcript says context is being organized until the answer can start", async ({ page }) => {
  const chat = { id: "organizing", title: "整理", lastMessageAt: "2026-09-28T00:00:00Z", messageCount: 0 };
  await page.route("**/api/models", route => route.fulfill({ json: modelsRouteFixture([fixtureLibraryItem("anthropic/claude-opus-4.6", ["chat"])], { chat: "anthropic/claude-opus-4.6" }) }));
  await page.route("**/api/conversations", route => route.request().method() === "POST" ? route.fulfill({ status: 201, json: { data: chat } }) : route.fulfill({ json: { data: [chat] } }));
  await page.route("**/api/conversations/*/messages", route => route.fulfill({ json: { data: [] } }));
  await page.route("**/api/tasks**", route => route.fulfill({ json: { data: [] } }));
  await page.route("**/api/tools?*", route => route.fulfill({ json: { data: [] } }));
  // Delivers the reply piece by piece, so each moment can be looked at.
  await page.addInitScript(() => {
    const original = window.fetch.bind(window);
    const encoder = new TextEncoder();
    const stream = { controller: null as ReadableStreamDefaultController<Uint8Array> | null };
    (window as unknown as { replyStream: typeof stream & { send: (chunks: unknown[], close?: boolean) => void } }).replyStream = Object.assign(stream, {
      send(chunks: unknown[], close = false) {
        for (const chunk of chunks) stream.controller!.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
        if (close) { stream.controller!.enqueue(encoder.encode("data: [DONE]\n\n")); stream.controller!.close(); }
      },
    });
    window.fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!new URL(url, location.href).pathname.endsWith("/api/chat")) return original(input, init);
      return new Response(new ReadableStream<Uint8Array>({ start(controller) { stream.controller = controller; } }), { headers: { "content-type": "text/event-stream", "x-vercel-ai-ui-message-stream": "v1" } });
    };
  });
  const emit = (chunks: unknown[], close = false) => page.evaluate(([items, done]) => (window as unknown as { replyStream: { send: (chunks: unknown[], close?: boolean) => void } }).replyStream.send(items as unknown[], done as boolean), [chunks, close] as const);
  await page.goto("/chat");
  await send(page, "接着上次说");
  const pending = page.locator(".reply-pending");
  await expect(pending).toHaveText("正在回复…");
  await expect.poll(() => page.evaluate(() => Boolean((window as unknown as { replyStream: { controller: unknown } }).replyStream.controller))).toBe(true);
  await emit([{ type: "data-context-status", data: { organizing: true }, transient: true }]);
  await expect(pending).toHaveText("正在整理上下文…");
  // A summary call can wait for a model slot just like the main reply.
  await emit([{ type: "data-turn-status", data: { state: "queued", ahead: 2 }, transient: true }]);
  await expect(pending).toHaveText("排队中，前面还有 2 个");
  await emit([{ type: "data-turn-status", data: { state: "running" }, transient: true }]);
  await expect(pending).toHaveText("正在整理上下文…");
  await emit([{ type: "data-context-status", data: { organizing: false }, transient: true }]);
  await expect(pending).toHaveText("正在回复…");
  // The next fold happens between steps, after the assistant already owns a row.
  await emit([{ type: "start", messageId: "live" }, { type: "start-step" },
    { type: "tool-input-available", toolCallId: "search", toolName: "webSearch", input: { query: "x" } },
    { type: "tool-output-available", toolCallId: "search", output: { results: [] } }, { type: "finish-step" }]);
  await expect(page.locator("article")).toHaveCount(2);
  await emit([{ type: "data-context-status", data: { organizing: true }, transient: true }]);
  const activeStep = page.locator("article .reply-pending");
  await expect(activeStep).toHaveText("正在整理上下文…");
  await emit([{ type: "data-turn-status", data: { state: "retrying", seconds: 8, attempt: 1 }, transient: true }]);
  await expect(activeStep).toHaveText("服务繁忙，8 秒后重试（第 1 次）");
  await emit([{ type: "data-turn-status", data: { state: "running" }, transient: true }]);
  await expect(activeStep).toHaveText("正在整理上下文…");
  await emit([{ type: "data-context-status", data: { organizing: false }, transient: true },
    { type: "start-step" }, { type: "text-start", id: "intro" },
    { type: "text-delta", id: "intro", delta: Array.from({ length: 60 }, (_, i) => "阅读段落" + i).join("\n\n") + "\n\n" },
    { type: "text-end", id: "intro" },
    { type: "tool-input-available", toolCallId: "second", toolName: "webSearch", input: { query: "y" } },
    { type: "tool-output-available", toolCallId: "second", output: { results: [] } }, { type: "finish-step" }]);
  await expect(page.locator(".run-status")).toHaveCount(0);
  const paragraph = page.getByText("阅读段落30", { exact: true });
  await paragraph.evaluate(node => node.scrollIntoView({ block: "center" }));
  await expect(paragraph).toBeInViewport();
  const y = () => paragraph.evaluate(node => node.getBoundingClientRect().top);
  const before = await y();
  await emit([{ type: "data-context-status", data: { organizing: true }, transient: true }]);
  await expect(activeStep).toHaveText("正在整理上下文…");
  expect(Math.abs(await y() - before)).toBeLessThanOrEqual(1);
  await emit([{ type: "data-context-status", data: { organizing: false }, transient: true }]);
  await expect(page.locator(".run-status")).toHaveCount(0);
  expect(Math.abs(await y() - before)).toBeLessThanOrEqual(1);
  await emit([{ type: "start-step" }, { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "这是回答" }, { type: "text-end", id: "t" }, { type: "finish-step" }, { type: "finish", finishReason: "stop" }], true);
  await expect(page.getByText("这是回答", { exact: true })).toBeVisible();
  await expect(pending).toHaveCount(0);
  await expect(page.locator("article")).toHaveCount(2);
  await expect(page.getByText("上下文已压缩")).toHaveCount(0);
  await expect(page.locator(".run-status")).toHaveCount(0);

  // A stop may close the stream without a final context event.
  await send(page, "先停一下");
  await expect(pending).toHaveText("正在回复…");
  await expect.poll(() => page.evaluate(() => (window as unknown as { replyStream: { controller: { desiredSize: number | null } } }).replyStream.controller.desiredSize !== null)).toBe(true);
  await emit([{ type: "data-context-status", data: { organizing: true }, transient: true }]);
  await expect(pending).toHaveText("正在整理上下文…");
  await emit([{ type: "abort" }], true);
  await expect(page.locator(".run-status")).toHaveCount(0);
  await expect(page.getByText("上下文已压缩")).toHaveCount(0);

  // A reply that fails while organizing does not leave the status behind.
  await send(page, "再问一次");
  await expect(pending).toHaveText("正在回复…");
  await expect.poll(() => page.evaluate(() => (window as unknown as { replyStream: { controller: { desiredSize: number | null } | null } }).replyStream.controller?.desiredSize !== null)).toBe(true);
  await emit([{ type: "data-context-status", data: { organizing: true }, transient: true }]);
  await expect(pending).toHaveText("正在整理上下文…");
  await emit([{ type: "error", errorText: JSON.stringify({ error: { code: "UPSTREAM_FAILED", message: "模型暂时不可用" } }) }], true);
  await expect(pending).toHaveCount(0);
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeVisible();
});

for (const reducedMotion of ["no-preference", "reduce"] as const) test(`the first text is readable during the context handoff with ${reducedMotion} motion`, async ({ page, app }) => {
  await page.emulateMedia({ reducedMotion });
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  const chat = await browserApi(page, "/api/conversations", "POST", { title: "交接" });
  await controlledChatStream(page);
  await page.goto(app.origin + "/chat?conversationId=" + chat.body.data.id);
  await send(page, "接着说");
  await page.waitForFunction(() => (window as unknown as StreamWindow).approvalStream.requests.length > 0);
  const pending = page.locator(".reply-pending");
  await expect(pending).toHaveText("正在回复…");
  await page.evaluate(() => (window as unknown as StreamWindow).approvalStream.emit(0, [
    { type: "data-context-status", data: { organizing: true }, transient: true },
  ]));
  await expect(pending).toHaveText("正在整理上下文…");
  await expect(pending.locator(".run-previous")).toHaveAttribute("aria-hidden", "true");
  // Inspect the commit that first makes text available, before any outgoing
  // animation can finish. The old status must already be silent.
  const first = await page.getByTestId("message-list").evaluate(list => new Promise(resolve => {
    const observer = new MutationObserver(() => {
      if (!list.querySelector('[data-message-role="assistant"] .markdown-message')?.textContent?.includes("首段正文")) return;
      observer.disconnect();
      const outgoing = list.querySelector(".run-status[data-closing]");
      resolve({ active: !!list.querySelector('.run-status:not([aria-hidden])'), closing: !!outgoing?.getAnimations().length });
    });
    observer.observe(list, { subtree: true, characterData: true, childList: true });
    (window as unknown as StreamWindow).approvalStream.emit(0, [
      { type: "data-context-status", data: { organizing: false }, transient: true },
      { type: "start", messageId: "answer" }, { type: "start-step" }, { type: "text-start", id: "t" },
      { type: "text-delta", id: "t", delta: "首段正文" },
    ]);
  }));
  expect(first).toEqual({ active: false, closing: reducedMotion === "no-preference" });
  await expect(page.getByText("首段正文", { exact: true })).toBeVisible();
  await page.evaluate(() => (window as unknown as StreamWindow).approvalStream.emit(0, [
    { type: "text-delta", id: "t", delta: "继续" }, { type: "text-end", id: "t" },
    { type: "finish-step" }, { type: "finish", finishReason: "stop" },
  ], true));
  await expect(page.getByText("首段正文继续", { exact: true })).toBeVisible();
  await expect(page.locator(".run-status")).toHaveCount(0);
});

test("an empty conversation shows a local result and a failed fold restores the editable request", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  await page.goto(app.origin + "/chat");
  const feedback = page.getByTestId("message-list").locator(".compaction-feedback");
  await chooseFromSlashMenu(page, "压缩上下文");
  const compact = page.getByRole("button", { name: "开始整理", exact: true });
  await compact.click();
  await expect(feedback).toHaveText("暂时无需压缩");
  await expect(page.locator(".toast")).toHaveCount(0);
  await expect(page.locator(".chat-welcome")).toBeVisible();
  await expect(feedback).toHaveCount(0);
  await send(page, "第一次提问");
  await expect(page.locator("article")).toHaveCount(2);
  await page.route("**/api/tools/run", route => route.fulfill({
    status: 409, json: { error: { code: "CONFLICT", message: "当前对话仍在运行" } },
  }), { times: 1 });
  await chooseFromSlashMenu(page, "压缩上下文");
  await composerInput(page).fill("保留标题");
  await compact.click();
  await expect(page.locator(".chat-error")).toContainText("当前对话仍在运行");
  await expect(composerInput(page)).toHaveValue("保留标题");
  await expect(compact).toBeEnabled();
  await compact.click();
  await expect(feedback).toHaveText("暂时无需压缩");
  await expect(page.locator(".chat-error, .toast")).toHaveCount(0);
  await page.reload();
  await expect(page.locator("article")).toHaveCount(2);
  await expect(feedback).toHaveCount(0);
});

test("choosing compact context from the slash menu folds earlier turns with no model answering", async ({ page, app }) => {
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  const chat = (await page.evaluate(() => fetch("/api/conversations", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: "压缩" }) }).then(response => response.json()))).data;
  await page.goto(`${app.origin}/chat?conversationId=${chat.id}`);
  const articles = page.locator("article"), idle = page.getByRole("button", { name: "发送", exact: true });
  await send(page, "第一个问题");
  await expect(articles).toHaveCount(2);
  await expect(idle).toBeVisible();

  // Too little so far: the one exchange is kept as it is.
  await chooseFromSlashMenu(page, "压缩上下文");
  await expect(chosenWords(page)).toHaveCount(1);
  await page.getByRole("button", { name: "开始整理", exact: true }).click();
  await expect(page.getByTestId("message-list").locator(".compaction-feedback")).toHaveText("暂时无需压缩");
  await expect(page.locator(".toast")).toHaveCount(0);
  await expect(chosenWords(page)).toHaveCount(0);

  await composerInput(page).fill("第二个问题");
  await idle.click();
  await expect(articles).toHaveCount(4);
  await expect(idle).toBeVisible();

  await chooseFromSlashMenu(page, "压缩上下文");
  await composerInput(page).click();
  await page.keyboard.type("保留第一个问题");
  await page.getByRole("button", { name: "开始整理", exact: true }).click();
  await expect(page.getByTestId("message-list").locator(".compaction-feedback")).toHaveText("上下文已压缩");
  await expect(page.locator(".toast")).toHaveCount(0);
  await expect(chosenWords(page)).toHaveCount(0);
  await expect(composerInput(page)).toHaveText("");
  await expect(articles).toHaveCount(4);
  await expect(page.locator(".reply-pending")).toHaveCount(0);
  // The turns stay readable, and the marker shows what now stands in for them.
  const marker = page.locator("[data-compaction-marker]");
  await expect(marker).toHaveCount(1);
  await expect(marker.locator("summary")).toHaveText("前面的对话已压缩");
  await expect(marker).not.toHaveAttribute("open", "");
  await marker.locator("summary").click();
  await expect(marker).toHaveAttribute("open", "");
  await expect(marker.locator(".message-reasoning-body")).not.toBeEmpty();
  await page.reload();
  await expect(page.locator("[data-compaction-marker]")).toHaveCount(1);
  await expect(articles).toHaveCount(4);
  expect(errors).toEqual([]);
});

test("the auxiliary model is chosen in settings, follows the conversation by default, and clears when removed", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  await page.goto(`${app.origin}/chat?settings=models`);
  const select = page.getByRole("combobox", { name: "内部子代理模型", exact: true });
  await expect(select).toContainText("跟随对话模型");
  await select.click();
  await page.getByRole("option").filter({ hasText: /gemini/i }).first().click();
  await page.getByRole("button", { name: "保存模型偏好", exact: true }).click();
  await expect(page.getByText("模型偏好已保存")).toBeVisible();
  const auxiliary = (await browserData(page, "/api/models")).auxiliary;
  expect(auxiliary.modelId).toBe("google/gemini-3-flash-preview");
  expect((await browserApi(page, "/api/models/library", "POST", { action: "remove", model: auxiliary })).status).toBe(200);
  expect((await browserData(page, "/api/models")).auxiliary).toBeNull();
});
