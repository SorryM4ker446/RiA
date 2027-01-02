import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { decodePersistedAssistantToolMessage } from "../../src/lib/ai/ui-message";
import { browserApi, browserData } from "../helpers/browser-api";
import { startDesktopWindow } from "../helpers/desktop-window";
import { configureOfflineModels } from "../helpers/model-fixture";

declare global {
  interface Window {
    disconnectReader: () => void;
    allowReconnect: () => void;
  }
}

test("regenerating an unresolved action after restart still needs approval and executes once @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { server } = session;
    await expect(session.page.locator(".desktop-startup")).toHaveCount(0);
    await configureOfflineModels(session.page, { chat: "anthropic/claude-opus-4.6" }, ["chat"]);
    const { id } = (await browserApi(session.page, "/api/conversations", "POST", { title: "任务恢复" })).body.data;
    expect((await browserApi(session.page, "/api/conversations/" + id, "PATCH", { approvalRule: "full" })).status).toBe(200);

    // Simulate a service that went away after dispatch and before the receipt.
    await session.restart(() => {
      const db = new DatabaseSync(join(server.root, "app.db"));
      try {
        const time = Date.now();
        db.prepare("INSERT INTO messages (id, chatId, role, content, createdAt) VALUES ('first', ?, 'user', '请创建每日任务', ?)").run(id, time);
        db.prepare("INSERT INTO agent_runs (id, chatId, goal, startedAt, updatedAt) VALUES ('old', ?, '请创建每日任务', ?, ?)").run(id, time, time);
        db.prepare(`INSERT INTO agent_steps (id, runId, kind, position, toolName, toolCallId, state, input, startedAt)
          VALUES ('old-step', 'old', 'tool', 1, 'createTask', 'first-task', 'running', ?, ?)`).run(JSON.stringify({
          title: "浏览器真实任务", prompt: "向用户问好。", cron: "0 9 * * *", timeZone: "Asia/Shanghai",
        }), time);
      } finally { db.close(); }
    });
    const { page } = session;
    await page.goto(server.origin + "/chat?conversationId=" + id);
    const draft = page.locator("textarea[data-chat-draft]");
    await draft.fill("OFFLINE_CREATE_TASK 请再试一次");
    const request = page.waitForRequest(req => req.method() === "POST" && new URL(req.url()).pathname === "/api/chat");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    const submission = (await request).postDataJSON();
    const approve = page.getByRole("button", { name: "批准", exact: true });
    await expect(approve).toBeEnabled();
    expect(server.readRows("SELECT state,errorCode FROM agent_steps WHERE id='old-step'"))
      .toEqual([{ state: "cancelled", errorCode: "OUTCOME_UNKNOWN" }]);
    const tasks = () => browserData(page, "/api/tasks");
    expect(await tasks()).toHaveLength(0);

    // A stale reader can ask the service to regenerate before seeing the
    // first proposal. It cannot make the decision on the user's behalf.
    const retry = await page.evaluate(async body => {
      const response = await fetch("/api/chat", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...body, trigger: "regenerate-message", messageId: body.messages.at(-1).id }) });
      return { status: response.status, wire: await response.text() };
    }, submission);
    expect(retry.status).toBe(200);
    expect(retry.wire).toContain('"type":"tool-approval-request"');
    expect(await tasks()).toHaveLength(0);
    await page.reload();
    await expect(approve).toBeEnabled();
    await approve.click();
    await expect.poll(tasks).toHaveLength(1);
    await expect(approve).toHaveCount(0);
    await expect.poll(() => server.readRows("SELECT state FROM agent_steps WHERE toolName='createTask' AND state='done'")).toHaveLength(1);
    await expect.poll(() => {
      const replies = server.readRows("SELECT content FROM messages WHERE chatId=? AND role='assistant'", id);
      return replies.flatMap(row => decodePersistedAssistantToolMessage(String(row.content))?.tools.map(tool => tool.state) ?? []);
    }).toEqual(["output-available"]);
    await page.reload();
    await expect(page.locator('[data-message-role="assistant"]')).toHaveCount(1);
    expect(await tasks()).toHaveLength(1);
    await expect(approve).toHaveCount(0);
  } finally { await session.close(); }
});

for (const scenario of ["cancelled", "succeeded", "failed", "failed while reconnecting"] as const) {
  const outcome = scenario === "failed while reconnecting" ? "failed" : scenario;
  test(`desktop keeps an interrupted reply and its terminal receipts (${scenario}) @desktop`, async () => {
    const session = await startDesktopWindow();
    const { page, server } = session;
    try {
      const path = join(server.root, "commands");
      mkdirSync(path);
      await expect(page.locator(".desktop-startup")).toHaveCount(0);
      await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" }, ["chat"]);
      const grant = (await browserApi(page, "/api/directory-grants", "POST", { path })).body.data;
      const { id } = (await browserApi(page, "/api/conversations", "POST", { title: "断流恢复" })).body.data;
      expect((await browserApi(page, "/api/conversations/" + id, "PATCH", { workspaceGrantId: grant.id, approvalRule: "full" })).status).toBe(200);
      await page.addInitScript(() => {
        const request = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          if (new Headers(init?.headers).has("x-ria-resume-turn-id")) {
            await new Promise<void>(resolve => { window.allowReconnect = resolve; });
          }
          const response = await request(input, init);
          if (!response.body || !/\/api\/chat\/[^/]+\/stream$/.test(response.url) || init?.method !== "GET") return response;
          const reader = response.body.getReader();
          let dropped = false;
          return new Response(new ReadableStream({
            start(controller) {
              window.disconnectReader = () => {
                dropped = true;
                controller.error(new TypeError("Failed to fetch"));
                void reader.cancel();
              };
            },
            async pull(controller) {
              const item = await reader.read();
              if (dropped) return;
              if (item.done) controller.close(); else controller.enqueue(item.value);
            },
            cancel() { return reader.cancel(); },
          }), { headers: response.headers });
        };
      });
      const url = server.origin + "/chat?conversationId=" + id;
      await page.goto(url);
      const draft = page.locator("textarea[data-chat-draft]");
      const stop = page.getByRole("button", { name: "停止", exact: true });
      const answer = page.locator('[data-message-role="assistant"]');
      const runs = () => server.readRows("SELECT id,status FROM agent_runs WHERE chatId=?", id);
      const marker = outcome === "failed" ? "OFFLINE_FATAL_STREAM" : "";
      await draft.fill(`OFFLINE_TERMINAL_COMMAND TERMINAL_EXIT_FAILURE TERMINAL_TWICE OFFLINE_STREAM_GATE_reply ${marker} GRANT_ID=${grant.id}`);
      await expect(page.getByRole("button", { name: "发送", exact: true })).toBeEnabled();
      await draft.press("Enter");
      await expect(answer).toContainText("replyStart");
      const run = runs()[0];
      expect(run.status).toBe("running");
      const steps = () => server.readRows("SELECT state,output,finishedAt FROM agent_steps WHERE runId=? ORDER BY position", String(run.id));
      const commands = steps();
      expect(commands).toHaveLength(2);
      expect(commands.map(row => [row.state, JSON.parse(String(row.output)).exitCode, !!row.finishedAt]))
        .toEqual([["failed", 7, true], ["failed", 7, true]]);
      await page.reload();
      await expect(answer).toContainText("replyStart");
      await expect(stop).toBeVisible();
      await expect(answer.locator("span[data-block], [data-streaming]")).toHaveCount(0);
      if (scenario !== "failed") {
        await page.evaluate(() => window.disconnectReader());
        const reconnecting = page.getByText(/正在重新接收本轮回复/);
        await expect(reconnecting).toBeVisible();
        await expect(answer).toContainText("replyStart");
        await expect(stop).toBeVisible();
        expect(runs()).toEqual([run]);
        if (scenario === "cancelled") {
          await stop.click();
          await expect.poll(() => runs()[0].status).toBe("cancelled");
        } else if (scenario === "succeeded") await page.evaluate(() => window.allowReconnect());
        // For cancellation and failure the GET never responds. Only the
        // service's end event can release the disconnected reader.
        else server.releaseProvider("reply");
        await expect(reconnecting).toHaveCount(0);
      }
      if (scenario === "succeeded" || scenario === "failed") server.releaseProvider("reply");
      await expect.poll(runs).toEqual([{ ...run, status: outcome }]);
      await expect(stop).toHaveCount(0);
      await expect(page.locator(".chat-error")).toHaveCount(outcome === "failed" ? 1 : 0);
      await expect(answer).toContainText(outcome === "succeeded" ? "replyStart replyEnd" : "replyStart");
      await page.reload();
      await expect(answer).toHaveCount(1);
      await expect(answer).toContainText("replyStart");
      expect(steps()).toEqual(commands);
      expect(server.providerCalls.filter(call => call.stream)).toHaveLength(3);
      const saved = server.readRows("SELECT content FROM messages WHERE chatId=? AND role='assistant'", id);
      expect(saved).toHaveLength(1);
      const reply = decodePersistedAssistantToolMessage(String(saved[0].content))!;
      expect(reply.tools).toHaveLength(2);
      expect(reply.contextBudget).toBeTruthy();
      expect(reply.text.trim()).toBe(outcome === "succeeded" ? "replyStart replyEnd" : "replyStart");
      expect(server.readRows("SELECT status FROM model_requests WHERE usageId=? ORDER BY rowid", String(run.id)).map(row => row.status))
        .toEqual(["success", "success", outcome === "succeeded" ? "success" : outcome === "failed" ? "error" : "aborted"]);
    } catch (error) {
      const records = server.readRows("SELECT id,status,stopReason FROM agent_runs ORDER BY rowid");
      const steps = server.readRows("SELECT runId,position,state FROM agent_steps ORDER BY rowid");
      const visible = await page.locator(".chat-dock").innerText().catch(() => "Window closed");
      await test.info().attach("turn-state", { body: JSON.stringify({ scenario, records, steps, visible,
        providerRequests: server.providerCalls.filter(call => call.stream).length }), contentType: "application/json" });
      throw error;
    } finally { await session.close(); }
  });
}
