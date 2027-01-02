import { test as base, expect, type Page } from "@playwright/test";
import { decodePersistedAssistantToolMessage, decodePersistedUserMessage } from "../../src/lib/ai/ui-message";
import { chatTitle } from "../helpers/chat-header";
import { startStandaloneServer } from "../helpers/standalone-server";
import { openWorkspace } from "../helpers/workspace-entry";
import { browserApi, browserData } from "../helpers/browser-api";
import { configureOfflineModels } from "../helpers/model-fixture";
import { openRecentConversations } from "../helpers/conversations";
import { fadedWords, recordWordFades, wordHighlights } from "../helpers/word-fades";
import { testPng } from "../helpers/model-provider";

/*
 * Answers the service holds: leaving a conversation while it answers leaves
 * the answer running; coming back, or reloading, shows it as it is written;
 * one that ends unseen is unread until opened; stopping is the one thing that
 * ends it early. The offline provider releases a known prefix and pauses
 * until the test observes the corresponding state in the real service.
 */

const tokens = Array.from({ length: 300 }, (_, i) => `w${i}`);
const question = (gate: string) => "OFFLINE_STREAM_GATE_" + gate + " " + tokens.join(" ");
const LONG = question("long");
const LAST_WORD = tokens.at(-1)!;
const prefix = "离线回答：" + tokens.slice(0, 50).join(" ");
const rest = " " + tokens.slice(50).join(" ");
const firstPrefix = "甲的" + prefix;
const secondPrefix = "乙的" + prefix;

const test = base.extend<{ app: Awaited<ReturnType<typeof startStandaloneServer>> }>({
  app: async ({}, runTest) => {
    const app = await startStandaloneServer({ modelFixture: true, gatedReplies: {
      long: [prefix, rest],
      first: [firstPrefix, " " + tokens.slice(50, 150).join(" "), " " + tokens.slice(150).join(" ")],
      second: [secondPrefix, rest],
      next: [prefix, rest + " again"],
    } });
    try { await runTest(app); } finally { await app.close(); }
  },
});
test.describe.configure({ timeout: 90_000 });
type Message = { role: string; content: string; status?: string; clientMessageId: string | null };

declare global {
  interface Window {
    replyProbe: { posts: string[]; resumes: string[]; cut?: () => void; reconnect?: () => void };
  }
}

async function conversation(page: Page, origin: string, title: string): Promise<string> {
  return (await browserApi(page, `${origin}/api/conversations`, "POST", { title })).body.data.id;
}
const messagesOf = async (page: Page, origin: string, id: string) => (await browserData(page, `${origin}/api/conversations/${id}/messages`)) as Message[];
const summaryOf = async (page: Page, origin: string, id: string) => (await browserData(page, `${origin}/api/conversations/${id}`)) as {
  answering: boolean; unread: boolean; lastMessageAt: string; messageCount: number;
};
const transcript = (page: Page) => page.getByTestId("message-list");
/* The latest answer. Its last word is also the last word of the long question, so waiting for the answer to
   end has to look at the answer, not at the whole transcript, which shows the question at once. */
const answer = (page: Page) => transcript(page).locator('[data-message-role="assistant"]').last();
const title = (page: Page) => chatTitle(page);
async function send(page: Page, text: string) {
  await page.getByPlaceholder(/输入你的问题/).fill(text);
  await page.getByRole("button", { name: "发送", exact: true }).click();
}
const row = (sidebar: Awaited<ReturnType<typeof openRecentConversations>>, name: string) => sidebar.getByRole("button", { name: new RegExp(`^${name}`) });

test("a late archive response cannot remove a conversation restored after the service notice", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  const first = await conversation(page, app.origin, "重开的会话");
  await conversation(page, app.origin, "相邻会话");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(`${app.origin}/chat?conversationId=${first}`);
  await expect(title(page)).toHaveText("重开的会话");
  const sidebar = await openRecentConversations(page);
  const other = await page.context().newPage();
  await other.goto(`${app.origin}/api/health`);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route(`**/api/conversations/${first}`, async route => {
    if (route.request().method() !== "PATCH") return route.continue();
    const response = await route.fetch();
    await gate;
    await route.fulfill({ response });
  });
  try {
    await sidebar.getByRole("button", { name: "会话操作：重开的会话", exact: true }).click();
    await page.getByRole("menuitem", { name: "归档", exact: true }).click();
    await expect(row(sidebar, "重开的会话")).toHaveCount(0);
    await expect(title(page)).toHaveText("相邻会话");
    expect((await browserApi(other, `/api/conversations/${first}`, "PATCH", { archived: false })).status).toBe(200);
    await row(sidebar, "重开的会话").click();
    await expect(title(page)).toHaveText("重开的会话");
  } finally { release(); }
  await expect(page.getByText("已归档", { exact: true })).toBeVisible();
  await expect(row(sidebar, "重开的会话")).toHaveAttribute("aria-current", "true");
  await expect(title(page)).toHaveText("重开的会话");
});

test("archiving in another window revokes an offscreen upload without deleting the saved draft", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" }, ["chat"]);
  const first = await conversation(page, app.origin, "上传会话");
  await conversation(page, app.origin, "当前会话");
  const other = await page.context().newPage();
  await other.goto(`${app.origin}/api/health`);
  await page.goto(`${app.origin}/chat?conversationId=${first}`);
  await expect(title(page)).toHaveText("上传会话");
  const sidebar = await openRecentConversations(page);
  const draft = page.locator("textarea[data-chat-draft]");
  await draft.fill("保留这段文字");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/media/upload", async route => { await gate; await route.continue(); });
  const started = page.waitForRequest("**/api/media/upload");
  const uploaded = page.waitForResponse("**/api/media/upload");
  const archive = (archived: boolean) => browserApi(other, `/api/conversations/${first}`, "PATCH", { archived });
  try {
    await page.getByLabel("选择要上传的附件", { exact: true }).setInputFiles({ name: "late.png", mimeType: "image/png", buffer: testPng });
    await started;
    await row(sidebar, "当前会话").click();
    await expect(title(page)).toHaveText("当前会话");
    await draft.fill("另一个草稿");
    expect((await archive(true)).status).toBe(200);
    await expect(row(sidebar, "上传会话")).toHaveCount(0);
  } finally { release(); }
  const response = await uploaded;
  expect(response.ok()).toBe(true);
  await response.finished();
  await expect(draft).toHaveValue("另一个草稿");
  expect((await archive(false)).status).toBe(200);
  await row(sidebar, "上传会话").click();
  await expect(draft).toHaveValue("保留这段文字");
  await expect(page.locator(".composer-attachment-remove")).toHaveCount(0);
  const persisted = await page.evaluate(id => JSON.parse(localStorage.getItem("ria.chat.draft." + id)!), first);
  expect(persisted).toMatchObject({ text: "保留这段文字", attachments: [] });
});

test("an answer keeps being written after leaving its conversation, shows live on return, and is unread until opened", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  const first = await conversation(page, app.origin, "第一段");
  await conversation(page, app.origin, "第二段");
  await page.goto(`${app.origin}/chat?conversationId=${first}`);
  await expect(title(page)).toHaveText("第一段");
  const sidebar = await openRecentConversations(page);

  await send(page, LONG);
  await expect(transcript(page)).toContainText("离线回答：w0");
  // The question already shows the last word while the answer is still being written, which is why waiting
  // for the answer to end looks at the answer.
  await expect(transcript(page)).toContainText(LAST_WORD);
  expect(await answer(page).textContent()).not.toContain(LAST_WORD);
  // Away to the other conversation mid-answer: the first goes on answering.
  await row(sidebar, "第二段").click();
  await expect(title(page)).toHaveText("第二段");
  await expect(row(sidebar, "第一段").locator(".sidebar-chat-dot")).toHaveAttribute("data-state", "working");
  expect((await summaryOf(page, app.origin, first)).answering).toBe(true);

  // Back while it is still being written: it shows as it goes, and can be stopped from here.
  await row(sidebar, "第一段").click();
  await expect(title(page)).toHaveText("第一段");
  await expect(transcript(page)).toContainText("离线回答：w0");
  await expect(page.getByRole("button", { name: "停止", exact: true })).toBeVisible();
  app.releaseProvider("long");
  await expect(answer(page)).toContainText(LAST_WORD, { timeout: 30_000 });
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeVisible();
  // Saved once, whole, by the service.
  await expect.poll(async () => (await messagesOf(page, app.origin, first)).map(message => message.role)).toEqual(["user", "assistant"]);
  expect((await messagesOf(page, app.origin, first))[1].content).toContain(LAST_WORD);
  // Read as it was written, so not unread.
  await expect.poll(async () => (await summaryOf(page, app.origin, first)).unread).toBe(false);

  // An answer that ends while another conversation is open is unread until opened.
  await send(page, LONG);
  await expect(answer(page)).toContainText(prefix);
  await expect(answer(page)).not.toContainText(LAST_WORD);
  await row(sidebar, "第二段").click();
  await expect(title(page)).toHaveText("第二段");
  app.releaseProvider("long");
  await expect(row(sidebar, "第一段").locator(".sidebar-chat-dot")).toHaveAttribute("data-state", "unread", { timeout: 30_000 });
  await expect(row(sidebar, "第一段")).toHaveAccessibleName(/有新回答/);
  await row(sidebar, "第一段").click();
  await expect(answer(page)).toContainText(LAST_WORD);
  await expect(row(sidebar, "第一段").locator(".sidebar-chat-dot")).not.toHaveAttribute("data-state", /.+/);
  await expect.poll(async () => (await summaryOf(page, app.origin, first)).unread).toBe(false);
  expect((await messagesOf(page, app.origin, first)).filter(message => message.role === "assistant")).toHaveLength(2);
});

test("stopping asks the service to stop, and what was written is kept once", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  const id = await conversation(page, app.origin, "停下来");
  await page.goto(`${app.origin}/chat?conversationId=${id}`);
  await expect(title(page)).toHaveText("停下来");
  await send(page, LONG);
  await expect(transcript(page)).toContainText("离线回答：w0");
  await page.getByRole("button", { name: "停止", exact: true }).click();
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeVisible();
  await expect.poll(async () => (await summaryOf(page, app.origin, id)).answering).toBe(false);
  await expect.poll(async () => (await messagesOf(page, app.origin, id)).map(message => message.role)).toEqual(["user", "assistant"]);
  const kept = (await messagesOf(page, app.origin, id))[1].content;
  expect(kept).toContain(prefix);
  expect(kept).not.toContain(LAST_WORD);
  // Releasing the stopped request cannot append anything to the saved row.
  app.releaseProvider("long");
  await page.reload();
  await expect(answer(page)).toContainText(prefix);
  await expect(answer(page)).not.toContainText(LAST_WORD);
  expect((await messagesOf(page, app.origin, id))[1].content).toBe(kept);
  // A stopped answer was watched; it is not left unread.
  expect((await summaryOf(page, app.origin, id)).unread).toBe(false);
});

for (const recovery of ["uninterrupted", "manual", "events", "reopen"] as const) {
  const interrupt = recovery !== "uninterrupted";
  const description = {
    uninterrupted: "on an uninterrupted connection",
    manual: "after a truncated POST and a manual reconnect",
    events: "when the conversation event stream reconnects",
    reopen: "when reopening a disconnected conversation",
  }[recovery];
  test(`the original reply finishes once ${description}`, async ({ page, app }) => {
    await openWorkspace(page, app.origin);
    await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" }, ["chat"]);
    const id = await conversation(page, app.origin, "接收回复");
    if (recovery === "reopen") await conversation(page, app.origin, "临时切换");
    await page.addInitScript(drop => {
      const request = window.fetch.bind(window);
      window.replyProbe = { posts: [], resumes: [] };
      const probe = window.replyProbe;
      window.EventSource = class extends EventSource {
        constructor(url: string | URL, options?: EventSourceInit) {
          super(url, options);
          if (new URL(url, location.href).pathname !== "/api/conversations/events") return;
          this.addEventListener("ready", () => {
            probe.reconnect = () => {
              this.dispatchEvent(new Event("error"));
              this.dispatchEvent(new MessageEvent("ready"));
            };
          }, { once: true });
        }
      };
      window.fetch = async (input, init) => {
        const headers = new Headers(init?.headers);
        const resume = headers.get("x-ria-resume-turn-id");
        if (resume) {
          probe.resumes.push(resume);
          if (drop && probe.resumes.length === 1) throw new TypeError("Failed to fetch");
        }
        const turn = headers.get("x-ria-turn-id");
        if (init?.method !== "POST" || !turn) return request(input, init);
        probe.posts.push(turn);
        const response = await request(input, init);
        if (!drop || probe.posts.length !== 1 || !response.body) return response;
        // Present a clean EOF to the SDK while the service is still answering.
        const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
          start(controller) { probe.cut = () => controller.terminate(); },
        }));
        return new Response(body, { headers: response.headers, status: response.status });
      };
    }, interrupt);
    await page.goto(`${app.origin}/chat?conversationId=${id}`);
    await expect(title(page)).toHaveText("接收回复");
    const stop = page.getByRole("button", { name: "停止", exact: true });
    const retry = page.getByRole("button", { name: "重新连接", exact: true });
    const connection = page.getByText(/暂时无法接收回复|正在重新接收本轮回复/);
    const runs = () => app.readRows("SELECT id,status FROM agent_runs WHERE chatId=?", id);
    const reply = transcript(page).locator('[data-message-role="assistant"]');
    await send(page, "OFFLINE_STREAM_GATE_reply");
    await expect(reply).toContainText("replyStart");
    await expect(stop).toBeEnabled();
    const [run] = runs();
    expect(run.status).toBe("running");
    const [turn] = await page.evaluate(() => window.replyProbe.posts);
    expect(turn).toBeTruthy();
    if (interrupt) {
      await page.evaluate(() => window.replyProbe.cut!());
      await expect(page.getByText(/暂时无法接收回复/)).toBeVisible();
      await expect(retry).toBeEnabled();
      await expect(reply).toContainText("replyStart");
      await expect(stop).toBeEnabled();
      expect(runs()).toEqual([run]);
      expect(await page.evaluate(() => window.replyProbe.resumes)).toEqual([turn]);
      if (recovery === "events") {
        await expect.poll(() => page.evaluate(() => Boolean(window.replyProbe.reconnect))).toBe(true);
        await page.evaluate(() => window.replyProbe.reconnect!());
      } else if (recovery === "reopen") {
        const sidebar = await openRecentConversations(page);
        await row(sidebar, "临时切换").click();
        await expect(title(page)).toHaveText("临时切换");
        await row(sidebar, "接收回复").click();
        await expect(title(page)).toHaveText("接收回复");
      } else await retry.click();
      await expect.poll(() => page.evaluate(() => window.replyProbe.resumes)).toEqual([turn, turn]);
    }
    await expect(connection).toHaveCount(0);
    await expect(retry).toHaveCount(0);
    await expect(stop).toBeEnabled();
    await expect(reply).toContainText("replyStart");
    app.releaseProvider("reply");
    await expect(reply).toContainText("replyStart replyEnd");
    await expect(reply).toHaveCount(1);
    expect((await reply.innerText()).match(/replyStart/g)).toHaveLength(1);
    await expect(stop).toHaveCount(0);
    await expect(page.getByRole("button", { name: "发送", exact: true })).toBeVisible();
    await expect(page.locator(".chat-error")).toHaveCount(0);
    await expect.poll(runs).toEqual([{ ...run, status: "succeeded" }]);
    expect(await page.evaluate(() => window.replyProbe.posts)).toEqual([turn]);
    expect(await page.evaluate(() => window.replyProbe.resumes)).toEqual(interrupt ? [turn, turn] : []);
    expect(app.providerCalls.filter(call => call.stream)).toHaveLength(1);
    const saved = app.readRows("SELECT role,content FROM messages WHERE chatId=? ORDER BY rowid", id);
    expect(saved.map(row => row.role)).toEqual(["user", "assistant"]);
    expect(decodePersistedAssistantToolMessage(String(saved[1].content))?.text.trim()).toBe("replyStart replyEnd");
  });
}

test("a reload mid-answer picks the answer up again, without writing it twice", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  const id = await conversation(page, app.origin, "重新载入");
  await page.goto(`${app.origin}/chat?conversationId=${id}`);
  await expect(title(page)).toHaveText("重新载入");
  await send(page, LONG);
  await expect(transcript(page)).toContainText("离线回答：w0");
  await page.reload();
  await expect(title(page)).toHaveText("重新载入");
  await expect(answer(page)).toContainText(prefix);
  await expect(answer(page).locator("span[data-block]")).toHaveCount(0);
  app.releaseProvider("long");
  await expect(answer(page)).toContainText(LAST_WORD, { timeout: 30_000 });
  await expect.poll(async () => (await messagesOf(page, app.origin, id)).map(message => message.role)).toEqual(["user", "assistant"]);
  await expect(transcript(page).getByText(/离线回答：w0/)).toHaveCount(1);
});

test("a task's run shows in its open conversation as it is written", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  const task = (await browserApi(page, `${app.origin}/api/tasks`, "POST", { kind: "prompt", title: "长任务", prompt: "short", cron: "0 9 * * *", timeZone: "UTC" })).body.data;
  // A first run makes the task's conversation; the second, long one is watched.
  await browserApi(page, `${app.origin}/api/tasks/${task.id}/run`, "POST");
  await expect.poll(async () => ((await browserData(page, `${app.origin}/api/tasks`)) as { lastStatus: string | null }[])[0].lastStatus, { timeout: 20_000 }).toBe("done");
  const chatId = ((await browserData(page, `${app.origin}/api/tasks`)) as { chatId: string }[])[0].chatId;
  expect((await browserApi(page, `${app.origin}/api/tasks/${task.id}`, "PATCH", { prompt: LONG })).status).toBe(200);
  await page.goto(`${app.origin}/chat?conversationId=${chatId}`);
  await expect(title(page)).toHaveText("长任务");
  await expect(transcript(page)).toContainText("离线回答：short");

  await browserApi(page, `${app.origin}/api/tasks/${task.id}/run`, "POST");
  // Shown while it is still being written, not only once it is done: after the run's own message, as an answer of its own.
  await expect(answer(page)).toContainText("离线回答：w0", { timeout: 20_000 });
  expect(await answer(page).textContent()).not.toContain(LAST_WORD);
  await expect(transcript(page).locator('[data-message-role="user"]').last()).toContainText(LAST_WORD);
  await expect(transcript(page).locator('[data-message-role="assistant"]').first()).not.toContainText("w0");
  app.releaseProvider("long");
  await expect(answer(page)).toContainText(LAST_WORD, { timeout: 30_000 });
  await expect.poll(async () => ((await browserData(page, `${app.origin}/api/tasks`)) as { lastStatus: string | null }[])[0].lastStatus, { timeout: 20_000 }).toBe("done");
  await expect(transcript(page).getByText(/离线回答：w0/)).toHaveCount(1);
});

test("with every place taken by a call in flight a conversation's call waits, says so, and answers once it frees", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  const settings = await browserData(page, `${app.origin}/api/models`);
  expect((await browserApi(page, `${app.origin}/api/models`, "PUT", { ...settings, callLimits: { ...settings.callLimits, maxConcurrent: 1 } })).status).toBe(200);
  const first = await conversation(page, app.origin, "先来的");
  const second = await conversation(page, app.origin, "后到的");
  await page.goto(`${app.origin}/chat?conversationId=${first}`);
  await expect(title(page)).toHaveText("先来的");
  const sidebar = await openRecentConversations(page);
  // The provider takes seconds to answer this one, so its call holds the only place meanwhile.
  await send(page, "OFFLINE_SLOW_PROVIDER");
  await row(sidebar, "后到的").click();
  await expect(title(page)).toHaveText("后到的");
  await send(page, "排队的问题");
  // Not refused: it waits, says so here and in the sidebar, and can still be stopped.
  await expect(page.getByRole("status").filter({ hasText: /排队中/ })).toBeVisible();
  await expect(row(sidebar, "后到的").locator(".sidebar-chat-dot")).toHaveAttribute("data-state", "queued");
  await expect(page.getByRole("button", { name: "停止", exact: true })).toBeVisible();
  // Kept while it waits.
  expect((await messagesOf(page, app.origin, second)).map(message => message.role)).toEqual(["user"]);
  await expect(transcript(page)).toContainText("离线回答：排队的问题", { timeout: 40_000 });
  await expect.poll(async () => (await messagesOf(page, app.origin, second)).map(message => message.role)).toEqual(["user", "assistant"]);
  await expect.poll(async () => (await messagesOf(page, app.origin, first)).at(-1)?.content ?? "").toContain("离线回答：慢");
});

test("a message written while the answer is coming waits in the queue and is sent when it ends", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  const id = await conversation(page, app.origin, "排队发送");
  await page.goto(`${app.origin}/chat?conversationId=${id}`);
  await expect(title(page)).toHaveText("排队发送");
  await send(page, LONG);
  await expect(transcript(page)).toContainText("离线回答：w0");
  const queue = page.getByRole("list", { name: "排队中的消息", exact: true });
  // Enter queues it while the answer is still coming; the button does the same.
  const input = page.getByPlaceholder(/输入你的问题/);
  await input.fill("接着问的问题");
  await input.press("Enter");
  await expect(queue.getByText("接着问的问题", { exact: true })).toBeVisible();
  await input.fill("不要了的问题");
  await page.getByRole("button", { name: "排队发送", exact: true }).click();
  await expect(queue.getByText("不要了的问题", { exact: true })).toBeVisible();
  await expect(input).toHaveValue("");
  await queue.getByRole("listitem").filter({ hasText: "不要了的问题" }).getByRole("button", { name: "移除这条排队的消息", exact: true }).click();
  await expect(queue.getByText("不要了的问题", { exact: true })).toHaveCount(0);
  // The answer ends; the queued message goes by itself, in order, and the queue empties.
  app.releaseProvider("long");
  await expect(transcript(page)).toContainText("离线回答：接着问的问题", { timeout: 40_000 });
  await expect(queue).toHaveCount(0);
  await expect.poll(async () => (await messagesOf(page, app.origin, id)).map(message => message.role)).toEqual(["user", "assistant", "user", "assistant"]);
  expect((await messagesOf(page, app.origin, id)).some(message => message.content.includes("不要了的问题"))).toBe(false);
});


test("a queued message that cannot be sent yet stays queued and says why", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page);
  // No chat model chosen.
  const settings = (await browserApi(page, `${app.origin}/api/models`)).body.data;
  settings.chat = { model: null, fallback: null };
  expect((await browserApi(page, `${app.origin}/api/models`, "PUT", settings)).status).toBe(200);
  const id = await conversation(page, app.origin, "排队待发");
  // Queued earlier, as a previous visit left it.
  await page.evaluate(([chatId]) => window.localStorage.setItem("ria.chat.queue", JSON.stringify({
    [chatId]: [{ id: "held", text: "还没发出的问题", attachments: [] }],
  })), [id]);
  await page.goto(`${app.origin}/chat?conversationId=${id}`);
  await expect(title(page)).toHaveText("排队待发");
  const queue = page.getByRole("list", { name: "排队中的消息", exact: true });
  await expect(queue.getByText("还没发出的问题", { exact: true })).toBeVisible();
  await expect(queue.getByRole("status")).toContainText("请先选择模型");
  // Nothing went out, and it stays where it can be changed.
  expect(await messagesOf(page, app.origin, id)).toEqual([]);
  await queue.getByRole("listitem").filter({ hasText: "还没发出的问题" }).getByRole("button", { name: "移除这条排队的消息", exact: true }).click();
  await expect(queue).toHaveCount(0);
});

test("after its own answer ends the page does not ask to follow it again", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  const id = await conversation(page, app.origin, "自己的回答");
  await page.goto(`${app.origin}/chat?conversationId=${id}`);
  await expect(title(page)).toHaveText("自己的回答");
  const follows: string[] = [];
  const receipts: unknown[] = [];
  page.on("request", request => {
    if (request.method() === "GET" && request.url().includes(`/api/chat/${id}/stream`)) follows.push(request.url());
    if (request.method() === "PATCH" && request.url().endsWith(`/api/conversations/${id}`) && request.postDataJSON().unread === false) {
      receipts.push(request.postDataJSON().readThrough);
    }
  });
  await send(page, "短问题");
  await expect(transcript(page)).toContainText("离线回答：短问题");
  await expect(page.getByRole("button", { name: "停止", exact: true })).toHaveCount(0);
  // The sidebar has heard the end too.
  await expect.poll(async () => (await summaryOf(page, app.origin, id)).answering).toBe(false);
  const sidebar = await openRecentConversations(page);
  await expect(row(sidebar, "自己的回答").locator(".sidebar-chat-dot")).not.toHaveAttribute("data-state", "working");
  const { lastMessageAt, messageCount } = await summaryOf(page, app.origin, id);
  expect(messageCount).toBe(2);
  await expect.poll(() => receipts).toEqual([{ lastMessageAt, messageCount }]);
  await expect.poll(async () => (await summaryOf(page, app.origin, id)).unread).toBe(false);
  expect(follows).toEqual([]);
});

test("switching between conversations that are answering shows each where it has got to, still moving, without reading it again", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  const first = await conversation(page, app.origin, "甲");
  const second = await conversation(page, app.origin, "乙");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto(`${app.origin}/chat?conversationId=${first}`);
  await expect(title(page)).toHaveText("甲");
  const sidebar = await openRecentConversations(page);
  const followed: string[] = [];
  page.on("request", request => { if (request.method() === "GET" && /\/api\/chat\/[^/]+\/stream/.test(request.url())) followed.push(request.url()); });
  // Both questions also contain all 300 tokens. Track the same assistant
  // row through every switch, including the final return to a finished turn.
  const user = transcript(page).locator('[data-message-role="user"]');
  const assistant = transcript(page).locator('[data-message-role="assistant"]');
  const body = assistant.locator("[data-chat-copy-body] .markdown-message");
  const words = () => body.innerText().then(text => (text.match(/\bw\d+\b/g) ?? []).length);
  async function begin(gate: string, start: string) {
    const prompt = question(gate);
    await send(page, prompt);
    await expect(user).toContainText(prompt);
    await expect(body).toHaveText(start);
    const userId = await user.getAttribute("data-message-id");
    const answerId = await assistant.getAttribute("data-message-id");
    expect(userId).toBeTruthy();
    expect(answerId).toBeTruthy();
    return { userId: userId!, answerId: answerId!, prompt, expected: start + rest };
  }

  const firstTurn = await begin("first", firstPrefix);
  await row(sidebar, "乙").click();
  await expect(title(page)).toHaveText("乙");
  const secondTurn = await begin("second", secondPrefix);
  expect(firstTurn.answerId).not.toBe(secondTurn.answerId);

  // Back to the first at the paused prefix, then live updates resume.
  await row(sidebar, "甲").click();
  await expect(title(page)).toHaveText("甲");
  await expect(body).toHaveText(firstPrefix, { timeout: 1_000 });
  await expect(user).toHaveAttribute("data-message-id", firstTurn.userId);
  await expect(assistant).toHaveAttribute("data-message-id", firstTurn.answerId);
  const shown = await words();
  expect(shown).toBe(50);
  await expect(answer(page).locator("span[data-block]")).toHaveCount(0);
  await page.evaluate(recordWordFades);
  app.releaseProvider("first");
  await expect.poll(words).toBeGreaterThan(shown);
  await expect(body).toHaveText(firstPrefix + " " + tokens.slice(50, 150).join(" "));
  await expect(page.getByRole("button", { name: "停止", exact: true })).toBeVisible();
  expect((await fadedWords(page)).at(-1)).toBe("w149");
  // The second is still waiting for its own release.
  await row(sidebar, "乙").click();
  await expect(body).toHaveText(secondPrefix, { timeout: 1_000 });
  await expect(title(page)).toHaveText("乙");
  await expect(user).toHaveAttribute("data-message-id", secondTurn.userId);
  await expect(assistant).toHaveAttribute("data-message-id", secondTurn.answerId);
  await expect(answer(page).locator("span[data-block]")).toHaveCount(0);
  expect(await page.evaluate(wordHighlights)).toEqual([]);
  app.releaseProvider("second");
  await expect.poll(words, { timeout: 30_000 }).toBe(300);
  await expect(body).toHaveText(secondTurn.expected);
  app.releaseProvider("first");
  await row(sidebar, "甲").click();
  await expect(title(page)).toHaveText("甲");
  await expect(user).toHaveAttribute("data-message-id", firstTurn.userId);
  await expect(assistant).toHaveAttribute("data-message-id", firstTurn.answerId);
  await expect.poll(words, { timeout: 30_000 }).toBe(300);
  await expect(body).toHaveText(firstTurn.expected);
  expect(followed, "nothing was read again from the start").toEqual([]);
  for (const [id, turn] of [[first, firstTurn], [second, secondTurn]] as const) {
    await expect.poll(async () => (await messagesOf(page, app.origin, id)).map(message => message.role)).toEqual(["user", "assistant"]);
    const [request, reply] = await messagesOf(page, app.origin, id);
    expect(request.clientMessageId).toBe(turn.userId);
    expect(reply.clientMessageId).toBe(turn.answerId);
    expect(decodePersistedUserMessage(request.content)?.text ?? request.content).toBe(turn.prompt);
    expect((reply.content.match(/\bw\d+\b/g) ?? []).length).toBe(300);
    expect(decodePersistedAssistantToolMessage(reply.content)?.text).toBe(turn.expected);
  }
});

test("a cached reader follows a new turn started elsewhere while another conversation was open", async ({ page, app, context }) => {
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  const id = await conversation(page, app.origin, "共享会话");
  await conversation(page, app.origin, "另一会话");
  await page.goto(`${app.origin}/chat?conversationId=${id}`);
  const sidebar = await openRecentConversations(page);
  const writer = await context.newPage();
  const reads: string[] = [];
  const body = (tab: Page) => answer(tab).locator("[data-chat-copy-body] .markdown-message");
  page.on("request", request => {
    if (request.method() === "GET" && new URL(request.url()).pathname === `/api/chat/${id}/stream`) reads.push(request.url());
  });
  try {
    await writer.goto(`${app.origin}/chat?conversationId=${id}`);
    await send(writer, LONG);
    await expect(body(page)).toHaveText(prefix);
    await row(sidebar, "另一会话").click();
    await expect(title(page)).toHaveText("另一会话");
    app.releaseProvider("long");
    await expect(answer(writer)).toContainText(LAST_WORD);
    const dot = row(sidebar, "共享会话").locator(".sidebar-chat-dot");
    await expect(dot).not.toHaveAttribute("data-state", "working");
    await send(writer, question("second"));
    await expect(body(writer)).toHaveText(secondPrefix);
    await expect(dot).toHaveAttribute("data-state", "working");
    expect(reads).toHaveLength(1);

    await row(sidebar, "共享会话").click();
    await expect(body(page)).toHaveText(secondPrefix);
    await expect(answer(page).locator("span[data-block], [data-streaming]")).toHaveCount(0);
    expect(reads).toHaveLength(2);
    app.releaseProvider("second");
    await expect(body(page)).toHaveText(secondPrefix + rest);
    await expect(transcript(page).locator('[data-message-role="assistant"]')).toHaveCount(2);
    expect(reads).toHaveLength(2);
  } finally {
    await writer.close();
  }
});

test("the first conversation created from a draft refreshes a completed turn read in another window", async ({ page, app, context }) => {
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  await send(page, "第一问");
  await expect(answer(page)).toContainText("离线回答：第一问");
  const [{ id }] = await browserData(page, `${app.origin}/api/conversations`) as { id: string }[];
  expect((await browserApi(page, `${app.origin}/api/conversations/${id}`, "PATCH", { title: "从空白开始" })).status).toBe(200);
  await conversation(page, app.origin, "暂时离开");
  const sidebar = await openRecentConversations(page);
  await row(sidebar, "暂时离开").click();
  await expect(title(page)).toHaveText("暂时离开");

  const writer = await context.newPage();
  try {
    await writer.goto(`${app.origin}/chat?conversationId=${id}`);
    await expect(answer(writer)).toContainText("离线回答：第一问");
    await send(writer, "另一扇窗口");
    await expect(answer(writer)).toContainText("离线回答：另一扇窗口");
    await expect.poll(async () => {
      const summary = await summaryOf(writer, app.origin, id);
      return [summary.messageCount, summary.answering, summary.unread];
    }).toEqual([4, false, false]);
    const cached = row(sidebar, "从空白开始");
    await expect(cached.locator(".sidebar-chat-dot")).not.toHaveAttribute("data-state", "working");
    await cached.click();
    await expect(answer(page)).toContainText("离线回答：另一扇窗口");
    await expect(transcript(page).locator('[data-message-role="assistant"]')).toHaveCount(2);
  } finally {
    await writer.close();
  }
});

test("a message sent before leaving its conversation does not come back into its message box", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  const first = await conversation(page, app.origin, "送出后离开");
  await conversation(page, app.origin, "别处");
  await page.goto(`${app.origin}/chat?conversationId=${first}`);
  await expect(title(page)).toHaveText("送出后离开");
  const sidebar = await openRecentConversations(page);
  const box = page.getByPlaceholder(/输入你的问题/);
  // Left at once, while its answer is still being written, and back.
  await send(page, LONG);
  await row(sidebar, "别处").click();
  await expect(title(page)).toHaveText("别处");
  await expect(box).toHaveValue("");
  await row(sidebar, "送出后离开").click();
  await expect(title(page)).toHaveText("送出后离开");
  await expect(transcript(page)).toContainText("离线回答：w0");
  await expect(box).toHaveValue("");
  // Left again, and it ends while elsewhere: still nothing comes back.
  await row(sidebar, "别处").click();
  await expect(title(page)).toHaveText("别处");
  app.releaseProvider("long");
  await expect.poll(async () => (await summaryOf(page, app.origin, first)).answering, { timeout: 30_000 }).toBe(false);
  await row(sidebar, "送出后离开").click();
  await expect(title(page)).toHaveText("送出后离开");
  await expect(box).toHaveValue("");
  // What was being written elsewhere stays there.
  await row(sidebar, "别处").click();
  await box.fill("还没写完");
  await row(sidebar, "送出后离开").click();
  await expect(box).toHaveValue("");
  await row(sidebar, "别处").click();
  await expect(box).toHaveValue("还没写完");
});

test("a stop delayed in a second window leaves the next turn running", async ({ page, app, context }) => {
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  const id = await conversation(page, app.origin, "停下再问");
  await page.goto(`${app.origin}/chat?conversationId=${id}`);
  await expect(title(page)).toHaveText("停下再问");
  await send(page, LONG);
  await expect(transcript(page)).toContainText("离线回答：w0");
  const other = await context.newPage();
  await other.goto(`${app.origin}/chat?conversationId=${id}`);
  await expect(transcript(other)).toContainText("离线回答：w0");
  const stopPath = `/api/chat/${id}/stream`;
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  await other.route(url => url.pathname === stopPath, async route => {
    if (route.request().method() === "DELETE") await wait;
    await route.continue();
  });
  try {
    const requested = other.waitForRequest(request => request.method() === "DELETE" && new URL(request.url()).pathname === stopPath);
    await other.getByRole("button", { name: "停止", exact: true }).click();
    expect(new URL((await requested).url()).searchParams.get("turnId")).toMatch(/^[a-f0-9-]{36}$/);
    await page.getByRole("button", { name: "停止", exact: true }).click();
    await expect(page.getByRole("button", { name: "发送", exact: true })).toBeVisible();
    await send(page, question("next") + " again");
    await expect(answer(page)).toContainText(prefix);
    await expect.poll(async () => (await summaryOf(page, app.origin, id)).answering).toBe(true);
    const late = other.waitForResponse(response => response.request().method() === "DELETE" && new URL(response.url()).pathname === stopPath);
    release();
    expect((await (await late).json()).data.stopped).toBe(false);
    app.releaseProvider("next");
  } finally {
    release();
    await other.close();
  }
  await expect(answer(page)).toContainText("again", { timeout: 30_000 });
  await expect.poll(async () => (await messagesOf(page, app.origin, id)).map(message => message.role)).toEqual(["user", "assistant", "user", "assistant"]);
  expect((await messagesOf(page, app.origin, id))[3].content).toContain("again");
});

test("an approval answered in one window shows answered in the other, which follows the continuation without writing it twice", async ({ page, app, context }) => {
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  const id = await conversation(page, app.origin, "两个窗口");
  await page.goto(`${app.origin}/chat?conversationId=${id}`);
  await expect(title(page)).toHaveText("两个窗口");
  await send(page, "OFFLINE_SAVE_ENTRY KEY=两个窗口 VALUE=从第一个窗口批准。");
  const card = (on: Page) => on.getByRole("region", { name: "操作审批", exact: true });
  await expect(card(page).getByRole("button", { name: "批准", exact: true })).toBeEnabled();

  const other = await context.newPage();
  await other.goto(`${app.origin}/chat?conversationId=${id}`);
  await expect(title(other)).toHaveText("两个窗口");
  await expect(card(other).getByRole("button", { name: "批准", exact: true })).toBeEnabled();

  await card(page).getByRole("button", { name: "批准", exact: true }).click();
  await expect(card(page)).toBeHidden();
  // The other window hears of it and shows the same: no approval left to give, and the answer that followed.
  await expect(card(other)).toBeHidden({ timeout: 15_000 });
  await expect.poll(async () => (await messagesOf(page, app.origin, id)).map(message => message.role)).toEqual(["user", "assistant"]);
  await expect.poll(async () => (await summaryOf(page, app.origin, id)).answering).toBe(false);
  const saved = (await messagesOf(page, app.origin, id))[1].content;
  await expect(transcript(other).locator('[data-message-role="assistant"]')).toHaveCount(1);
  await expect(transcript(page).locator('[data-message-role="assistant"]')).toHaveCount(1);
  // Reloaded, it shows what was saved, once.
  await other.reload();
  await expect(transcript(other).locator('[data-message-role="assistant"]')).toHaveCount(1);
  expect((await messagesOf(page, app.origin, id))[1].content).toBe(saved);
  await other.close();
});
