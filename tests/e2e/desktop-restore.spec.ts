import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { test, expect } from "@playwright/test";
import { configureOfflineModels } from "../helpers/model-fixture";
import { startDesktopWindow } from "../helpers/desktop-window";
import { browserApi, browserData } from "../helpers/browser-api";

test("desktop restore isolates old drafts, queue entries and pending receipts across a restart @desktop", async () => {
  const session = await startDesktopWindow();
  try {
    const { page, server } = session;
    await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" }, ["chat"]);
    const title = "相同的会话名";
    const old = (await browserApi(page, "/api/conversations", "POST", { title })).body.data.id;
    await page.goto(server.origin + "/chat?conversationId=" + old);
    const draft = page.locator("textarea[data-chat-draft]");
    await draft.fill("恢复前保留的输入");
    const backup = await browserApi(page, "/api/backups", "POST");
    expect(backup.status).toBe(201);
    const path = "/api/backups/" + backup.body.data.id;
    const version = () => session.page.locator("html").getAttribute("data-workspace-version");
    const messages: string[] = [];
    page.on("request", request => {
      if (request.method() === "POST" && new URL(request.url()).pathname === "/api/chat") messages.push(request.url());
    });
    // Reject missing confirmation and inject a failure late in a real
    // replacement transaction. Neither may switch the window's version.
    expect((await browserApi(page, path, "POST", { confirm: false })).status).toBe(400);
    const database = new DatabaseSync(join(server.root, "app.db"));
    try {
      database.exec("CREATE TRIGGER reject_restore BEFORE INSERT ON account_preferences WHEN NEW.id='local.restore' BEGIN SELECT RAISE(ABORT, 'rollback'); END");
      const failed = await browserApi(page, path, "POST", { confirm: true });
      expect(failed.status).toBe(500);
      expect(server.readRows("SELECT id FROM chats")).toEqual([{ id: old }]);
    } finally {
      database.exec("DROP TRIGGER IF EXISTS reject_restore");
      database.close();
    }
    expect(await version()).toBe("original");
    await expect(draft).toHaveValue("恢复前保留的输入");
    await page.evaluate(id => {
      const storage = window.riaDesktop!.chatStorage!;
      // A Home command is still waiting for the Chat route when another
      // window restores. It must not run under the new version.
      sessionStorage.setItem("ria:pending-chat-command", JSON.stringify({ type: "ask", text: "恢复前的首页提问" }));
      const queued = { id: "q1", text: "旧队列不可重发", attachments: [] };
      storage.setItem("ria.chat.queue", JSON.stringify({ [id]: [queued], ":new": [{ ...queued, id: "q2" }] }));
      storage.setItem("ria.chat.submission." + id + "/pending", JSON.stringify({ ...queued, id: "pending", held: "unconfirmed" }));
    }, old);
    // Let the UI learn about a restore initiated elsewhere via the event
    // stream, without relying on receiving the initiating request's result.
    const response = await page.context().request.post(server.origin + path, { data: { confirm: true } });
    expect(response.status()).toBe(200);
    const restored = (await response.json()).data.safetyBackupId;
    await expect.poll(version).toBe(restored);
    await expect(draft).toHaveValue("");
    const chats = await browserData(page, "/api/conversations");
    expect(chats).toHaveLength(1);
    expect(chats[0].id).not.toBe(old);
    expect(chats[0].title).toBe(title);
    const stale = await page.context().request.post(server.origin + "/api/conversations", {
      headers: { "X-RiA-Workspace": "original" }, data: { title: "late" },
    });
    expect(stale.status()).toBe(409);
    // Simulate an obsolete window publishing a late edit, even targeting
    // a valid ID. A reader of the old queue could now actually submit it.
    await page.evaluate(id => {
      const storage = window.riaDesktop!.chatStorage!;
      const queue = JSON.parse(storage.getItem("ria.chat.queue")!);
      queue[id] = [{ id: crypto.randomUUID(), text: "旧窗口迟到的消息", attachments: [] }];
      storage.setItem("ria.chat.queue", JSON.stringify(queue));
    }, chats[0].id);
    await page.goto(server.origin + "/chat?settings=backups");
    await page.getByRole("button", { name: "查看旧记录" }).click();
    await expect(page.getByLabel("恢复前的未发送内容")).toHaveValue(/恢复前的首页提问/);
    await page.goto(server.origin + "/chat?conversationId=" + chats[0].id);
    await draft.fill("恢复后的新输入");
    await session.restart();
    expect(await version()).toBe(restored);
    await expect(session.page.locator("textarea[data-chat-draft]")).toHaveValue("恢复后的新输入");
    expect(await browserData(session.page, "/api/conversations/" + chats[0].id + "/messages")).toHaveLength(0);
    await session.page.goto(server.origin + "/chat?settings=backups");
    await session.page.getByRole("button", { name: "查看旧记录" }).click();
    const records = session.page.getByLabel("恢复前的未发送内容");
    await expect(records).toHaveValue(/恢复前保留的输入/);
    await expect(records).toHaveValue(/旧队列不可重发/);
    await expect(records).toHaveValue(/unconfirmed/);
    await expect(records).not.toHaveValue(/恢复后的新输入/);
    await expect(records).toHaveValue(/旧窗口迟到的消息/);
    // An old window can update a draft during confirmation. Refuse the
    // entire deletion, including the unchanged queue, until reviewed again.
    const discard = async () => {
      await session.page.getByRole("button", { name: "清除已查看的旧记录" }).click();
      await session.page.getByRole("alertdialog").getByRole("button", { name: "继续" }).click();
    };
    await session.page.evaluate(id => {
      window.riaDesktop!.chatStorage!.setItem("ria.chat.draft." + id, JSON.stringify({ text: "迟到的修改", attachments: [] }));
    }, old);
    await discard();
    await expect(session.page.getByText("旧记录已变化或存储不可用，请重新查看。")).toBeVisible();
    await session.page.getByRole("button", { name: "查看旧记录" }).click();
    await expect(records).toHaveValue(/迟到的修改/);
    await expect(records).toHaveValue(/旧队列不可重发/);
    await discard();
    await expect(session.page.getByText("没有旧记录。", { exact: true })).toBeVisible();
    await session.page.goto(server.origin + "/chat");
    await expect(session.page.locator("textarea[data-chat-draft]")).toHaveValue("恢复后的新输入");
    expect(server.readRows("SELECT id FROM chats")).toEqual([{ id: chats[0].id }]);
    expect(server.readRows("SELECT id FROM messages")).toEqual([]);
    expect(server.readRows("SELECT id FROM agent_runs")).toEqual([]);
    expect(server.providerCalls).toHaveLength(0);
    expect(messages).toEqual([]);
  } finally { await session.close(); }
});
