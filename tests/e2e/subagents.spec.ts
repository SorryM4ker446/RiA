import { expect, test as base } from "@playwright/test";
import { startStandaloneServer } from "../helpers/standalone-server";
import { openWorkspace } from "../helpers/workspace-entry";
import { configureOfflineModels } from "../helpers/model-fixture";
import { browserApi } from "../helpers/browser-api";
import { openExecutionDetails } from "../helpers/execution-records";

const test = base.extend<{ app: Awaited<ReturnType<typeof startStandaloneServer>> }>({
  app: async ({}, provide) => {
    const app = await startStandaloneServer({ modelFixture: true });
    try { await provide(app); } finally { await app.close(); }
  },
});

for (const listStatus of [200, 503]) {
  test(`the reply shows progress until the sub-agent has its own card (initial list HTTP ${listStatus})`, async ({ page, app }) => {
    await openWorkspace(page, app.origin);
    await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
    const chat = (await browserApi(page, "/api/conversations", "POST", { title: "子代理进度" })).body.data;
    const listUrl = `${app.origin}/api/conversations/${chat.id}/subagents`;
    const launch = {
      id: "sa_preparation",
      runId: "foreground-run",
      toolCallId: "foreground-call",
      title: "核对源文件",
      background: false,
      status: "running",
      startedAt: new Date().toISOString(),
      finishedAt: null,
      currentStep: null,
      toolCalls: 0,
      report: null,
      notRun: [],
      error: null,
    };
    let releaseRead!: () => void;
    const listReady = new Promise<void>(resolve => { releaseRead = resolve; });
    await page.route(listUrl, async route => {
      await listReady;
      await route.fulfill({ status: listStatus, json: listStatus === 200 ? { data: [launch] } : {} });
    });
    type StreamWindow = Window & {
      subagentStream: { ready: boolean; emit: (chunks: unknown[], finish?: boolean) => void };
    };
    await page.addInitScript(() => {
      const originalFetch = window.fetch.bind(window);
      const encoder = new TextEncoder();
      let writer: ReadableStreamDefaultController<Uint8Array>;
      const stream: StreamWindow["subagentStream"] = (window as unknown as StreamWindow).subagentStream = {
        ready: false,
        emit(chunks, finish = false) {
          for (const chunk of chunks) writer.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
          if (finish) { writer.enqueue(encoder.encode("data: [DONE]\n\n")); writer.close(); }
        },
      };
      window.fetch = async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        if (new URL(url, location.href).pathname !== "/api/chat") return originalFetch(input, init);
        const submission = JSON.parse(String(init?.body)).messages.at(-1);
        return new Response(new ReadableStream<Uint8Array>({ start(controller) {
          writer = controller;
          stream.ready = true;
          stream.emit([{ type: "data-submission-saved", data: submission.id, transient: true }]);
        } }), { headers: { "content-type": "text/event-stream", "x-vercel-ai-ui-message-stream": "v1" } });
      };
    });
    const emit = (chunks: unknown[], finish = false) => page.evaluate(([items, done]) =>
      (window as unknown as StreamWindow).subagentStream.emit(items, done), [chunks, finish] as const);
    const progress = page.locator('[data-message-id="foreground-answer"] .reply-pending');
    const card = page.getByRole("group", { name: `子代理：${launch.title}`, exact: true });
    try {
      await page.goto(`${app.origin}/chat?conversationId=${chat.id}`);
      await page.getByPlaceholder(/输入你的问题/).fill("请核对源文件");
      await page.getByRole("button", { name: "发送", exact: true }).click();
      await expect.poll(() => page.evaluate(() => (window as unknown as StreamWindow).subagentStream.ready)).toBe(true);
      const listRequest = page.waitForRequest(listUrl);
      await emit([
        { type: "start", messageId: "foreground-answer", messageMetadata: { runId: launch.runId } },
        { type: "start-step" },
        { type: "tool-input-available", toolCallId: launch.toolCallId, toolName: "runSubagent", input: { title: launch.title, task: "核对源文件" } },
      ]);
      await listRequest;
      await expect(progress).toBeVisible();
      await expect(card).toHaveCount(0);

      const listResponse = page.waitForResponse(listUrl);
      releaseRead();
      expect((await listResponse).status()).toBe(listStatus);
      if (listStatus === 200) {
        await expect(card).toHaveAttribute("data-status", "running");
        await expect(progress).toHaveCount(0);
        const stop = card.getByRole("button", { name: `停止子代理「${launch.title}」` });
        const endpoint = `${listUrl}/${launch.id}/stop`;
        for (const failure of ["offline", "http", "declined"]) {
          await page.route(endpoint, route => failure === "offline" ? route.abort() : route.fulfill({
            status: failure === "http" ? 503 : 200, json: { data: { stopped: false } },
          }), { times: 1 });
          const refreshed = page.waitForResponse(listUrl);
          await stop.click();
          await refreshed;
          await expect(card.getByRole("alert")).toContainText("停止失败");
          await expect(stop).toBeEnabled();
        }
        // A completion racing the stop should replace the warning without another event.
        await page.route(endpoint, route => route.fulfill({ json: { data: { stopped: false } } }), { times: 1 });
        await page.route(listUrl, route => route.fulfill({ json: { data: [{ ...launch, status: "done", finishedAt: new Date().toISOString() }] } }), { times: 1 });
        await stop.click();
        await expect(card).toHaveAttribute("data-status", "done");
        await expect(card.getByRole("alert")).toHaveCount(0);
        await expect(stop).toHaveCount(0);
      } else {
        await expect(progress).toBeVisible();
        await expect(card).toHaveCount(0);
      }

      await emit([{ type: "tool-output-available", toolCallId: launch.toolCallId, output: { id: launch.id, status: "done" } }]);
      await expect(card).toHaveAttribute("data-status", "done");
      await expect(progress).toHaveCount(0);
      await emit([{ type: "finish-step" }, { type: "start-step" },
        { type: "tool-input-available", toolCallId: "second-call", toolName: "runSubagent", input: { title: "核对测试", task: "核对测试" } }]);
      await expect(card).toHaveAttribute("data-status", "done");
      await expect(progress).toBeVisible();
      await emit([{ type: "tool-output-available", toolCallId: "second-call", output: { id: "sa_second", status: "done" } }]);
      await expect(progress).toHaveCount(0);
      await emit([{ type: "finish-step" }, { type: "finish", finishReason: "stop" }], true);
    } finally { releaseRead(); }
  });
}

test("work handed to a sub-agent shows its report, what it did not run, and its own actions inside its entry", { tag: "@integration" }, async ({ page, app }) => {
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  const chat = (await browserApi(page, `${app.origin}/api/conversations`, "POST", { title: "子代理" })).body.data;
  await page.evaluate(id => localStorage.setItem("chat:last-active-id", id), chat.id);
  await page.goto(`${app.origin}/chat?conversationId=${chat.id}`);
  await page.getByPlaceholder(/输入你的问题/).fill("OFFLINE_SUBAGENT 整理差旅资料");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByText("离线回答：子代理已经交回报告。", { exact: true })).toBeVisible({ timeout: 30_000 });
  // Its card stays in the answer: the title, that it finished, and its report folded under it.
  const card = page.getByRole("group", { name: "子代理：整理差旅资料", exact: true });
  await expect(card).toBeVisible();
  await expect(card).toHaveAttribute("data-status", "done");
  await expect(card).toContainText("待核实");
  await expect(card).not.toContainText("已完成");
  await expect(card).not.toContainText("后台");
  await card.locator("summary").click();
  await expect(card).toContainText("已查看差旅资料");
  await expect(card).toContainText("1 项需要你批准的操作没有执行");
  // Once the answer is in, nothing says it is still running.
  await expect(page.locator(".reply-pending")).toHaveCount(0);
  // The entry was not saved: under the default rule a sub-agent cannot ask for the approval.
  expect(app.readRows("SELECT key FROM memories WHERE key = ?", "差旅规程")).toEqual([]);

  const dialog = await openExecutionDetails(page);
  const entry = dialog.locator("details").filter({ has: page.locator("summary").filter({ hasText: "子代理：整理差旅资料" }) }).first();
  await expect(entry).toBeVisible();
  await expect(entry.locator(":scope > summary")).toContainText("待核实");
  if (await entry.getAttribute("open") === null) await entry.locator(":scope > summary").click();
  await expect(entry.getByText("已查看差旅资料。保存“差旅规程”这条知识条目需要你批准，没有执行。")).toBeVisible();
  await expect(entry.getByText("需要你批准、没有执行的操作（1）")).toBeVisible();
  const actions = entry.getByRole("region", { name: "子代理的操作", exact: true });
  await expect(actions.getByText("子代理的操作（1）")).toBeVisible();
  await expect(actions.locator("details")).toHaveCount(1);
  await expect(actions.locator("summary").first()).toContainText("保存知识条目");
  expect(errors).toEqual([]);
});

test("work handed off in the background answers at once, then its report comes back, and RiA's notice reads as a line", { tag: "@integration" }, async ({ page, app }) => {
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  const chat = (await browserApi(page, `${app.origin}/api/conversations`, "POST", { title: "后台子代理" })).body.data;
  await page.goto(`${app.origin}/chat?conversationId=${chat.id}`);
  await page.getByPlaceholder(/输入你的问题/).fill("OFFLINE_SUBAGENT_BG 整理差旅资料");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const card = page.getByRole("group", { name: "子代理：整理差旅资料", exact: true });
  await expect(card).toBeVisible({ timeout: 30_000 });
  await expect(card).toContainText("后台");
  // The report reaches the model by itself: in the same turn if it was still going, or in a turn woken for it.
  await expect(page.getByText("离线回答：后台子代理的报告到了。", { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(card).toHaveAttribute("data-status", "done");
  const records = app.readRows("SELECT status, delivered, background FROM subagent_runs WHERE chatId = ?", chat.id) as Array<{ status: string; delivered: number; background: number }>;
  expect(records).toEqual([{ status: "done", delivered: 1, background: 1 }]);
  expect(errors).toEqual([]);
});

test("a completed sub-agent can answer a follow-up after restart without replaying its skipped action", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  const chat = (await browserApi(page, "/api/conversations", "POST", { title: "差旅续问" })).body.data;
  await page.goto(`${app.origin}/chat?conversationId=${chat.id}`);
  const send = async (text: string) => {
    await page.getByPlaceholder(/输入你的问题/).fill(text);
    await page.getByRole("button", { name: "发送", exact: true }).click();
  };
  await send("OFFLINE_SUBAGENT 整理差旅资料");
  await expect(page.getByText("离线回答：子代理已经交回报告。", { exact: true })).toBeVisible();
  const original = page.getByRole("group", { name: "子代理：整理差旅资料", exact: true });
  await original.locator("summary").click();
  const [first] = app.readRows("SELECT id FROM subagent_runs WHERE chatId = ?", chat.id) as { id: string }[];
  await expect(original.getByText(`运行编号 ${first.id}`)).toBeVisible();
  await app.restart();
  await page.reload();
  await expect(original).toHaveAttribute("data-status", "done");
  await send(`OFFLINE_SUBAGENT_RESUME ${first.id} 核实上次保存结果`);
  const follow = page.getByRole("group", { name: "子代理：核实保存结果", exact: true });
  await expect(follow).toHaveAttribute("data-status", "done");
  await follow.locator("summary").click();
  await expect(follow.getByText("上次没有保存差旅规程。")).toBeVisible();
  await expect(follow.getByText(`续问自 ${first.id}`, { exact: false })).toBeVisible();
  expect(app.readRows("SELECT key FROM memories WHERE key = ?", "差旅规程")).toEqual([]);
});

test("a notice RiA wrote itself shows as a line between the turns, not as the user's message", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  const chat = (await browserApi(page, `${app.origin}/api/conversations`, "POST", { title: "通知行" })).body.data;
  const { DatabaseSync } = await import("node:sqlite");
  const file = (app.readRows("PRAGMA database_list") as Array<{ file: string }>)[0].file;
  const writer = new DatabaseSync(file);
  try {
    writer.exec("PRAGMA busy_timeout=5000");
    const content = `__USER_MESSAGE__:${JSON.stringify({ type: "user-message", text: "[Automatic notice from RiA, not a message from the user] …", files: [], notice: { kind: "subagents", titles: ["整理差旅资料", "查日志"] } })}`;
    writer.prepare("INSERT INTO messages (id, chatId, role, content, status, createdAt) VALUES (?, ?, 'user', ?, 'success', ?)").run("notice-message", chat.id, content, Date.now());
  } finally { writer.close(); }
  await page.goto(`${app.origin}/chat?conversationId=${chat.id}`);
  const line = page.getByRole("note");
  await expect(line).toHaveText("子代理「整理差旅资料」、「查日志」已结束，RiA 继续处理");
  await expect(page.locator(".chat-user-bubble")).toHaveCount(0);
  await expect(page.getByText("Automatic notice from RiA")).toHaveCount(0);
});
