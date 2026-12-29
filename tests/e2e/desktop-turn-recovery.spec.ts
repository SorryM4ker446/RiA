import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { decodePersistedAssistantToolMessage } from "../../src/lib/ai/ui-message";
import { browserApi } from "../helpers/browser-api";
import { startDesktopWindow } from "../helpers/desktop-window";
import { configureOfflineModels } from "../helpers/model-fixture";

declare global {
  interface Window {
    disconnectReader: () => void;
    allowReconnect: () => void;
  }
}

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
