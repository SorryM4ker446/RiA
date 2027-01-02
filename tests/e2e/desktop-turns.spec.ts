import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test, type Locator } from "@playwright/test";
import { decodePersistedAssistantToolMessage } from "../../src/lib/ai/ui-message";
import { MAX_CONTINUATIONS } from "../../src/lib/models/continuation";
import { browserApi } from "../helpers/browser-api";
import { startDesktopWindow } from "../helpers/desktop-window";
import { configureOfflineModels } from "../helpers/model-fixture";

async function submitDraft(draft: Locator, text: string) {
  await draft.fill(text);
  // Draft editing is available while the conversation is still loading.
  await expect(draft.page().getByRole("button", { name: "发送", exact: true })).toBeEnabled();
  await draft.press("Enter");
}

test("desktop preserves numeric formulas, prices and code through a streamed reply and reload @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page, server } = session;
    await expect(page.locator(".desktop-startup")).toHaveCount(0);
    await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" }, ["chat"]);
    const chat = (await browserApi(page, "/api/conversations", "POST", { title: "行内公式" })).body.data;
    await page.goto(server.origin + "/chat?conversationId=" + chat.id);
    const source = "第 3 位由 $0$ 翻转为 $1$。仍为 $00101$。价格 $5 和 $10。\n\n结果 $$\n11011 \\to 11111\n$$。复核\n---\n\n" +
      "由 \\(1\\) 翻转为 \\(0\\)。示例 `$1$`。\n\n$x +\ny$ and $z$\n\n" +
      "|名称|价位|\n|---|---|\n|甲|$$|\n|乙|$$|";
    await submitDraft(page.locator("textarea[data-chat-draft]"), source);
    const answer = page.locator('[data-message-role="assistant"]');
    async function verify() {
      await expect(answer.locator(".katex annotation")).toHaveText(["0", "1", "00101", "11011 \\to 11111", "1", "0", "x + y", "z"]);
      await expect(answer.locator("td")).toHaveText(["甲", "$$", "乙", "$$"]);
      await expect(answer.locator(".katex-display")).toHaveCount(1);
      await expect(answer.locator(".katex-error")).toHaveCount(0);
      await expect(answer).toContainText("价格 $5 和 $10。");
      await expect(answer.locator("h2")).toHaveText("。复核");
      await expect(answer.locator("p code")).toHaveText("$1$");
    }
    await verify();
    await expect.poll(() => server.readRows("SELECT status FROM agent_runs WHERE chatId=?", chat.id)).toEqual([{ status: "succeeded" }]);
    const rows = server.readRows("SELECT content FROM messages WHERE chatId=? AND role='assistant'", chat.id);
    expect(rows).toHaveLength(1);
    expect(decodePersistedAssistantToolMessage(String(rows[0].content))?.text).toBe("离线回答：" + source);
    await page.reload();
    await verify();
  } finally { await session.close(); }
});

async function prepareProjectEdit(session: Awaited<ReturnType<typeof startDesktopWindow>>, approvalRule: "ask" | "acceptEdits") {
  const { page, server } = session;
  const folder = join(server.root, "project");
  mkdirSync(folder);
  const file = join(folder, "README.md");
  const original = "# 旧标题\n\n正文保持不变。\n";
  writeFileSync(file, original);
  await expect(page.locator(".desktop-startup")).toHaveCount(0);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" }, ["chat"]);
  const grant = (await browserApi(page, "/api/directory-grants", "POST", { path: folder })).body.data;
  const chat = (await browserApi(page, "/api/conversations", "POST", { title: "回读标题" })).body.data;
  expect((await browserApi(page, `/api/conversations/${chat.id}`, "PATCH", { workspaceGrantId: grant.id, approvalRule })).status).toBe(200);
  const url = server.origin + "/chat?conversationId=" + chat.id;
  await page.goto(url);
  return { server, chat, url, original, file, grantId: grant.id, draft: page.locator("textarea[data-chat-draft]") };
}

test("desktop reads back an edit in the same model step and keeps both results after restart @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { server, chat, url, file, grantId, draft } = await prepareProjectEdit(session, "acceptEdits");
    await submitDraft(draft, `OFFLINE_PROJECT_EDIT_VERIFY GRANT_ID=${grantId}`);
    const answer = () => session.page.locator('[data-message-role="assistant"]');
    await expect(answer()).toContainText("回读结果：# 新标题");
    await expect.poll(() => server.readRows("SELECT status FROM agent_runs WHERE chatId=?", chat.id)).toEqual([{ status: "succeeded" }]);

    await session.restart();
    await session.page.goto(url);
    await expect(answer()).toContainText("回读结果：# 新标题");
    expect(readFileSync(file, "utf8")).toBe("# 新标题\n\n正文保持不变。\n");
    const rows = server.readRows("SELECT content FROM messages WHERE chatId=? AND role='assistant'", chat.id);
    expect(rows).toHaveLength(1);
    const saved = decodePersistedAssistantToolMessage(String(rows[0].content))!;
    expect(saved.steps?.map(step => step.calls).filter(ids => ids.length)).toEqual([
      ["project-edit-call-0"], ["project-edit-call-1", "project-read-back"],
    ]);
    expect(saved.tools).toMatchObject([
      { toolCallId: "project-edit-call-0", toolName: "readProjectFile", output: { lines: expect.arrayContaining([{ line: 1, text: "# 旧标题" }]) } },
      { toolCallId: "project-edit-call-1", toolName: "editProjectFile", state: "output-available", output: { path: "README.md" } },
      { toolCallId: "project-read-back", toolName: "readProjectFile", output: { lines: expect.arrayContaining([{ line: 1, text: "# 新标题" }]) } },
    ]);
    expect(server.providerCalls.filter(call => call.stream)).toHaveLength(3);
  } finally { await session.close(); }
});

for (const approvalRule of ["ask", "acceptEdits"] as const) {
  test(`desktop withholds a complete edit from a cut-off response across restart (${approvalRule}) @desktop`, async () => {
    const session = await startDesktopWindow();
    try {
      const { server, chat, url, original, file, grantId, draft } = await prepareProjectEdit(session, approvalRule);
      await submitDraft(draft, `OFFLINE_PROJECT_EDIT_LIMIT GRANT_ID=${grantId}`);
      const verify = async () => {
        const answer = session.page.locator('[data-message-role="assistant"]');
        await expect(answer).toContainText("正在准备修改。");
        await expect.poll(() => server.readRows("SELECT status,stopReason FROM agent_runs WHERE chatId=?", chat.id))
          .toEqual([{ status: "failed", stopReason: "output-limit" }]);
        expect(server.providerCalls.filter(call => call.stream)).toHaveLength(2);
        expect(readFileSync(file, "utf8")).toBe(original);
        expect(server.readRows("SELECT toolName,state FROM agent_steps WHERE runId IN (SELECT id FROM agent_runs WHERE chatId=?)", chat.id))
          .toEqual([{ toolName: "readProjectFile", state: "done" }]);
        const rows = server.readRows("SELECT content FROM messages WHERE chatId=? AND role='assistant'", chat.id);
        expect(rows).toHaveLength(1);
        const saved = decodePersistedAssistantToolMessage(String(rows[0].content))!;
        expect(saved.completion).toMatchObject({ delivery: "incomplete", reason: "output-limit" });
        expect(saved.tools.some(call => call.approval || call.state === "approval-requested")).toBe(false);
        expect(saved.tools.filter(call => call.state === "output-available").map(call => call.toolName)).toEqual(["readProjectFile"]);
        await expect(answer).toContainText("已达到输出上限，报告不完整。");
        await expect(answer).toContainText("请在执行记录中核对未完成的操作");
      };
      await verify();
      await session.restart();
      await session.page.goto(url);
      await verify();
    } finally { await session.close(); }
  });
}

test("desktop prompts for a change of approach after three searches make no progress and keeps tools available @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page, server } = session;
    await expect(page.locator(".desktop-startup")).toHaveCount(0);
    await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" }, ["chat"]);
    const chat = (await browserApi(page, "/api/conversations", "POST", { title: "报销期限" })).body.data;
    await page.goto(server.origin + "/chat?conversationId=" + chat.id);
    await submitDraft(page.locator("textarea[data-chat-draft]"), "OFFLINE_EMPTY_SEARCHES 从知识库查找差旅报销期限");
    await expect(page.locator('[data-message-role="assistant"]')).toContainText("知识库里没有找到报销期限，请提供差旅规程。");
    const calls = server.providerCalls.filter(call => call.stream);
    expect(calls).toHaveLength(4);
    expect(calls.map(call => JSON.stringify(call.messages).includes("Change approach"))).toEqual([false, false, false, true]);
    expect(calls[3].toolCount).toBeGreaterThan(0);
    const results = calls[3].messages.filter(message => message.role === "tool").map(message => JSON.parse(String(message.content)));
    expect(results).toMatchObject(["差旅报销期限", "出差报账时限", "费用核销截止日期"].map(query => ({ query, total: 0, results: [] })));
  } finally { await session.close(); }
});

test("desktop reload and tray keep one live answer, and stopping a later answer survives restart @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page, desktop, server } = session;
    await expect(page.locator(".desktop-startup")).toHaveCount(0);
    await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" }, ["chat"]);
    const chat = (await browserApi(page, "/api/conversations", "POST", { title: "后台检查" })).body.data;
    const url = server.origin + "/chat?conversationId=" + chat.id;
    const runs = () => server.readRows("SELECT status FROM agent_runs WHERE chatId=? ORDER BY rowid", chat.id).map(row => row.status);
    const replies = () => server.readRows("SELECT status FROM messages WHERE chatId=? AND role='assistant' ORDER BY rowid", chat.id).map(row => row.status);
    await page.goto(url);
    await page.evaluate(() => window.riaDesktop!.saveSettings({ closeBehaviour: "tray" }));
    const draft = page.locator("textarea[data-chat-draft]");
    const stop = page.getByRole("button", { name: "停止", exact: true });
    const send = async (prefix: string) => {
      await submitDraft(draft, "OFFLINE_STREAM_GATE_" + prefix);
      await expect(page.locator('[data-message-role="assistant"]').last()).toContainText(prefix + "Start");
      await expect(stop).toBeVisible();
    };
    await send("first");
    await page.reload();
    await expect(stop).toBeVisible();
    const resumed = page.locator('[data-message-role="assistant"]').last();
    await expect(resumed).toContainText("firstStart");
    await expect(resumed.locator("span[data-block], [data-streaming]")).toHaveCount(0);
    expect(runs()).toEqual(["running"]);
    await page.locator('button.desktop-titlebar-interactive[aria-label="关闭"]').click();
    await expect.poll(() => desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible())).toBe(false);
    server.releaseProvider("first");
    await expect.poll(runs).toEqual(["succeeded"]);
    expect(replies()).toEqual(["success"]);
    await desktop.evaluate(({ app }) => { app.emit("activate"); });
    await expect(page.locator('[data-message-role="assistant"]').last()).toContainText("firstEnd");
    await send("second");
    const stopping = page.waitForResponse(response => response.request().method() === "DELETE" && response.url().includes("/stream"));
    await stop.click();
    expect((await (await stopping).json()).data.stopped).toBe(true);
    await expect.poll(runs).toEqual(["succeeded", "cancelled"]);
    expect(replies()).toEqual(["success", "error"]);
    await session.restart();
    await session.page.goto(url);
    const answers = session.page.locator('[data-message-role="assistant"]');
    await expect(answers).toHaveCount(2);
    await expect(answers.last()).toContainText("secondStart");
    await expect(answers.last()).not.toContainText("secondEnd");
    expect(runs()).toEqual(["succeeded", "cancelled"]);
    expect(server.providerCalls.filter(call => call.stream)).toHaveLength(2);
  } finally { await session.close(); }
});

test("desktop keeps a truncated reply and its warning across reload without starting a second run @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page, server } = session;
    await expect(page.locator(".desktop-startup")).toHaveCount(0);
    await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" }, ["chat"]);
    const chat = (await browserApi(page, "/api/conversations", "POST", { title: "部分报告" })).body.data;
    await page.goto(server.origin + "/chat?conversationId=" + chat.id);
    const draft = page.locator("textarea[data-chat-draft]");
    await submitDraft(draft, "OFFLINE_OUTPUT_LIMIT");
    const answer = page.locator('[data-message-role="assistant"]');
    const verify = async () => {
      await expect(answer).toHaveCount(1);
      await expect(answer).toContainText("离线回答：OFFLINE_OUTPUT_LIMIT");
      await expect(answer).toContainText("已达到输出上限，报告不完整。");
      await expect(answer).toContainText("（续写片段）".repeat(MAX_CONTINUATIONS));
      expect(server.readRows("SELECT status, stopReason FROM agent_runs WHERE chatId=?", chat.id))
        .toEqual([{ status: "failed", stopReason: "output-limit" }]);
      expect(server.readRows("SELECT status FROM messages WHERE chatId=? AND role='assistant'", chat.id))
        .toEqual([{ status: "error" }]);
    };
    await verify();
    await page.reload();
    await verify();
    expect(server.providerCalls.filter(call => call.stream)).toHaveLength(1 + MAX_CONTINUATIONS);
  } finally { await session.close(); }
});

test("desktop shows the outcome of a background report once after leaving chat @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page, server } = session;
    await expect(page.locator(".desktop-startup")).toHaveCount(0);
    await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" }, ["chat"]);
    const chat = (await browserApi(page, "/api/conversations", "POST", { title: "后台报告" })).body.data;
    const url = server.origin + "/chat?conversationId=" + chat.id;
    await page.goto(url);
    const draft = page.locator("textarea[data-chat-draft]");
    await submitDraft(draft, "OFFLINE_SUBAGENT_BG 整理差旅资料，附上长报告");
    await expect.poll(() => server.readRows("SELECT id FROM subagent_runs WHERE chatId=?", chat.id).length).toBe(1);
    await page.goto(server.origin + "/tasks");
    const result = () => server.readRows("SELECT status, delivered FROM subagent_runs WHERE chatId=?", chat.id);
    await expect.poll(result).toEqual([{ status: "done", delivered: 1 }]);
    await page.goto(url);
    await expect(page.getByText("离线回答：后台子代理的报告到了。", { exact: true })).toBeVisible();
    await expect(page.locator(".subagent-card")).toHaveCount(1);
    await expect(page.locator(".subagent-card")).toContainText("待核实");
    expect(result()).toEqual([{ status: "done", delivered: 1 }]);
    const [record] = server.readRows("SELECT id, report FROM subagent_runs WHERE chatId=?", chat.id);
    expect(record.report).toContain("资料明细。".repeat(3000));
    const notices = server.providerCalls.filter(call => call.stream && JSON.stringify(call.messages).includes("[Automatic notice from RiA"));
    expect(notices).toHaveLength(1);
    const notice = JSON.stringify(notices[0].messages);
    expect(notice).toContain("核验结束。");
    expect(notice).toContain("1 not run");
    expect(notice).not.toContain("资料明细。".repeat(1000));
    // The initial delegation needed a write. Its follow-up gets the report
    // but no write tools, even when the conversation now grants full access.
    expect((await browserApi(page, `/api/conversations/${chat.id}`, "PATCH", { approvalRule: "full" })).status).toBe(200);
    await submitDraft(draft, `OFFLINE_SUBAGENT_RESUME ${record.id} 核实上次保存结果`);
    const follow = page.getByRole("group", { name: "子代理：核实保存结果", exact: true });
    await expect(follow).toHaveAttribute("data-status", "done");
    await follow.locator("summary").click();
    await expect(follow.getByText("上次没有保存差旅规程。")).toBeVisible();
    await expect(follow.getByText(`续问自 ${record.id}`, { exact: false })).toBeVisible();
  } finally { await session.close(); }
});

test("desktop reconnects to pending instructions and applies them to the same answer without sending a new draft @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page, server } = session;
    await expect(page.locator(".desktop-startup")).toHaveCount(0);
    await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" }, ["chat"]);
    const chat = (await browserApi(page, "/api/conversations", "POST", { title: "补充说明" })).body.data;
    const url = server.origin + "/chat?conversationId=" + chat.id;
    await page.goto(url);
    const draft = page.locator("textarea[data-chat-draft]");
    await submitDraft(draft, "OFFLINE_STREAM_GATE_live");
    const answer = page.locator('[data-message-role="assistant"]');
    await expect(answer).toContainText("liveStart");
    const surface = page.locator(".composer-surface");
    const height = (await surface.boundingBox())!.height;
    await draft.fill("字".repeat(4001));
    await draft.press("Control+Enter");
    await expect(draft).toHaveValue("字".repeat(4001));
    await expect(page.getByRole("list", { name: "排队中的消息" })).toHaveCount(0);
    await draft.fill("按日期排序");
    await expect(page.getByRole("button", { name: "排队发送" })).toBeVisible();
    const steer = page.getByRole("button", { name: "引导当前任务", exact: true });
    await expect(steer).toBeVisible();
    await expect(steer).toHaveText("引导");
    await expect(steer).toHaveAttribute("aria-keyshortcuts", "Control+Enter Meta+Enter");
    expect((await surface.boundingBox())!.height).toBe(height);
    await draft.press("Enter");
    const queue = page.getByRole("list", { name: "排队中的消息" });
    await expect(queue).toContainText("按日期排序");
    const correction = "保留原件，只处理副本 OFFLINE_STREAM_GATE_revised";
    await draft.fill(correction);
    const queuedSteer = queue.getByRole("button", { name: "用这条消息引导当前任务" });
    await expect(queuedSteer).toHaveText("引导");
    await expect(queuedSteer).toHaveAttribute("title", "补充要求，调整当前任务的执行方向");
    await queuedSteer.click();
    await expect(queue).toHaveCount(0);
    await expect(page.getByText("等待引导生效")).toBeVisible();
    await expect(draft).toHaveValue(correction);
    await expect(draft).toBeFocused();
    await draft.dispatchEvent("keydown", { key: "Enter", ctrlKey: true, isComposing: true });
    await expect(draft).toHaveValue(correction);
    await draft.press("Control+Enter");
    await expect(draft).toHaveValue("");
    await expect(draft).toBeFocused();
    await expect(queue).toHaveCount(0);
    await page.getByRole("button", { name: /等待引导生效/ }).click();
    const history = page.getByRole("dialog", { name: "引导记录" });
    await expect(history.getByRole("listitem")).toHaveCount(2);
    await expect(history).toContainText("按日期排序");
    await expect(history).toContainText("保留原件，只处理副本");
    await page.keyboard.press("Escape");
    await expect(history).toHaveCount(0);
    await page.reload();
    await expect(page.getByText("等待引导生效")).toBeVisible();
    await draft.fill("下一条草稿");
    const applied = answer.getByRole("complementary", { name: "已应用引导" });
    await expect(applied).toHaveCount(0);
    const verifyOrder = async () => {
      await expect(applied).toHaveText(["按日期排序", correction]);
      await expect(page.getByText("等待引导生效")).toHaveCount(0);
      await expect(page.locator("form .steering-summary")).toHaveCount(0);
      await expect(answer.locator(".markdown-message, [data-steering-id]")).toHaveText([
        /liveStart.*liveEnd/, "按日期排序", correction, /revisedStart/,
      ]);
    };
    server.releaseProvider("live");
    await verifyOrder();
    await expect(draft).toHaveValue("下一条草稿");
    await expect(page.getByRole("button", { name: "停止", exact: true })).toBeVisible();
    await page.reload();
    await verifyOrder();
    await expect(answer.locator("span[data-block], [data-streaming]")).toHaveCount(0);
    await expect(draft).toHaveValue("下一条草稿");
    server.releaseProvider("revised");
    await expect(answer).toContainText("revisedEnd");
    await expect(page.getByRole("button", { name: "停止", exact: true })).toBeHidden();
    await page.reload();
    await expect(answer).toHaveCount(1);
    await verifyOrder();
    await expect(applied.first().locator(".chat-user-bubble")).toHaveCSS("animation-name", "none");
    expect(server.readRows("SELECT status FROM agent_runs WHERE chatId=?", chat.id)).toEqual([{ status: "succeeded" }]);
    const requests = server.providerCalls.filter(call => call.stream);
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[1].messages).split("按日期排序")).toHaveLength(2);
    expect(JSON.stringify(requests[1].messages)).toContain("保留原件，只处理副本");
    await expect(page.locator('[data-message-role="user"]')).toHaveCount(1);
    expect(JSON.stringify(requests[1].messages)).not.toContain("下一条草稿");

    // The old answer is still on disk until its replacement commits.
    await page.getByRole("button", { name: "重新生成", exact: true }).click();
    await expect(page.getByRole("button", { name: "停止", exact: true })).toBeVisible();
    const paragraph = answer.locator(".markdown-message");
    await expect(paragraph).toHaveText([/^(live|revised)Start$/]);
    const start = (await paragraph.innerText()).trim();
    const gate = start.slice(0, -"Start".length);
    await page.reload();
    await expect(page.getByRole("button", { name: "停止", exact: true })).toBeVisible();
    await expect(answer).toHaveCount(1);
    await expect(answer.locator(".markdown-message, [data-steering-id]")).toHaveText(["按日期排序", correction, start]);
    server.releaseProvider(gate);
    await expect(paragraph).toHaveText([start + " " + gate + "End"]);
    await expect(page.getByRole("button", { name: "停止", exact: true })).toBeHidden();
    await expect(applied).toHaveCount(2);
    await expect(draft).toHaveValue("下一条草稿");
    expect(server.providerCalls.filter(call => call.stream)).toHaveLength(3);
  } finally { await session.close(); }
});

test("desktop preserves an exhausted step budget and an unapplied instruction across restart @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page, server } = session;
    await expect(page.locator(".desktop-startup")).toHaveCount(0);
    await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" }, ["chat"]);
    const chat = (await browserApi(page, "/api/conversations", "POST", { title: "执行上限" })).body.data;
    const url = server.origin + "/chat?conversationId=" + chat.id;
    await page.goto(url);
    const draft = page.locator("textarea[data-chat-draft]");
    const answer = () => session.page.locator('[data-message-role="assistant"]');
    await submitDraft(draft, "OFFLINE_STREAM_GATE_limit");
    await expect(answer()).toContainText("limitStart");
    // Apply an explicit limit after this request has been admitted. The
    // next decision must read it even if the first step used no tools.
    const db = new DatabaseSync(join(server.root, "app.db"));
    try {
      expect(db.prepare("UPDATE agent_runs SET maxSteps=1 WHERE chatId=? AND status='running'").run(chat.id).changes).toBe(1);
    } finally { db.close(); }
    await draft.fill("再检查一次原件");
    await page.getByRole("button", { name: "引导当前任务" }).click();
    await expect(page.getByText("等待引导生效")).toBeVisible();
    server.releaseProvider("limit");
    const verify = async () => {
      await expect(answer()).toContainText("limitEnd");
      await expect(answer()).toContainText("执行已达到设置的上限");
      await expect(answer()).toContainText("未生效");
      expect(server.providerCalls.filter(call => call.stream)).toHaveLength(1);
      expect(server.readRows("SELECT status,stopReason FROM agent_runs WHERE chatId=?", chat.id))
        .toEqual([{ status: "failed", stopReason: "step-budget" }]);
      const rows = server.readRows("SELECT status,content FROM messages WHERE chatId=? AND role='assistant'", chat.id);
      expect(rows).toHaveLength(1);
      expect(rows[0].status).toBe("error");
      expect(decodePersistedAssistantToolMessage(String(rows[0].content))).toMatchObject({
        completion: { delivery: "incomplete", reason: "step-budget" },
        steering: [{ state: "expired", text: "再检查一次原件" }],
      });
    };
    await verify();
    await session.restart();
    await session.page.goto(url);
    await verify();
  } finally { await session.close(); }
});

test("desktop expires an update on stop and refuses the same request on the next answer @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page, server } = session;
    await expect(page.locator(".desktop-startup")).toHaveCount(0);
    await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" }, ["chat"]);
    const chat = (await browserApi(page, "/api/conversations", "POST", { title: "停止与补充" })).body.data;
    const other = (await browserApi(page, "/api/conversations", "POST", { title: "其他会话" })).body.data;
    const open = (id: string) => page.goto(server.origin + "/chat?conversationId=" + id);
    await open(chat.id);
    const draft = page.locator("textarea[data-chat-draft]");
    const answer = page.locator('[data-message-role="assistant"]').last();
    const stop = page.getByRole("button", { name: "停止", exact: true });
    await submitDraft(draft, "OFFLINE_STREAM_GATE_earlier");
    await expect(answer).toContainText("earlierStart");
    await draft.fill("保留旧文件");
    const sent = page.waitForRequest(request => request.method() === "POST" && request.url().endsWith("/stream"));
    await page.getByRole("button", { name: "引导当前任务" }).click();
    const update = (await sent).postDataJSON();
    await expect(page.getByText("等待引导生效")).toBeVisible();
    await open(other.id);
    await expect(draft).toHaveValue("");
    await expect(page.getByText("等待引导生效")).toHaveCount(0);
    await open(chat.id);
    await expect(page.getByText("等待引导生效")).toBeVisible();
    await stop.click();
    await expect(stop).toBeHidden();
    await page.reload();
    await expect(answer).toContainText("未生效");
    await expect(answer.locator("[data-steering-id]")).toHaveCount(0);
    await submitDraft(draft, "OFFLINE_STREAM_GATE_later");
    await expect(answer).toContainText("laterStart");
    await expect(draft).toHaveValue("");
    expect((await browserApi(page, "/api/chat/" + chat.id + "/stream", "POST", update)).status).toBe(409);
    expect(JSON.stringify(server.providerCalls.filter(call => call.stream).at(-1)?.messages)).not.toContain("保留旧文件");
    server.releaseProvider("later");
    await expect(answer).toContainText("laterEnd");
    await expect(stop).toBeHidden();
    expect(server.providerCalls.filter(call => call.stream)).toHaveLength(2);
  } finally { await session.close(); }
});
