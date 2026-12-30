import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import sharp from "sharp";
import { decodePersistedAssistantToolMessage } from "../../src/lib/ai/ui-message";
import { contentHash } from "../../src/lib/project-files/text";
import { browserApi } from "../helpers/browser-api";
import { trackChatStreams, waitForChatStream } from "../helpers/chat-stream";
import { startDesktopWindow } from "../helpers/desktop-window";
import { openExecutionDetails } from "../helpers/execution-records";
import { configureOfflineModels } from "../helpers/model-fixture";

test("desktop never reattaches local image pixels from a name or a previous-image mention @desktop", async ({}, testInfo) => {
  const session = await startDesktopWindow();
  const { page, server } = session;
  try {
    await configureOfflineModels(page, { chat: "google/gemini-3-flash-preview" }, ["chat"]);
    const chat = (await browserApi(page, "/api/conversations", "POST", { title: "图片来源" })).body.data;
    await page.goto(server.origin + "/chat?conversationId=" + chat.id);
    await trackChatStreams(page);
    const draft = page.locator("textarea[data-chat-draft]");
    const calls = () => server.providerCalls.filter(call => call.stream);
    let turn = 0;
    const send = async (text: string) => {
      const count = calls().length;
      await draft.fill(text);
      await page.getByRole("button", { name: "发送", exact: true }).click();
      expect(await waitForChatStream(page, ++turn)).toBeUndefined();
      await expect.poll(() => calls().length).toBeGreaterThan(count);
      return calls().slice(count).map(call => JSON.stringify(call.messages));
    };
    const pixels: string[] = [];
    for (const [directory, background] of [["left", "#ac4433"], ["right", "#2c6380"]]) {
      const folder = testInfo.outputPath(directory);
      mkdirSync(folder);
      const file = join(folder, "sample.png");
      const png = await sharp({ create: { width: 20, height: 24, channels: 3, background } }).png().toBuffer();
      writeFileSync(file, png);
      const [beforeRead, afterRead] = await send(`请读取本地文件「${file}」。`);
      expect(beforeRead).not.toContain("data:image/");
      expect(afterRead).toContain(png.toString("base64"));
      if (pixels.length) expect(afterRead).not.toContain(pixels[0]);
      pixels.push(png.toString("base64"));
    }
    const mentions = await send("OFFLINE_ACKNOWLEDGE 不要看上一张图，也不要读取 sample.png。");
    expect(mentions).toHaveLength(1);
    expect(mentions[0]).toContain("Earlier local images");
    expect(mentions[0]).toContain("left");
    expect(mentions[0]).toContain("right");
    expect(mentions[0]).not.toContain("data:image/");
    for (const data of pixels) expect(mentions[0]).not.toContain(data);
    expect(server.readRows("SELECT id FROM agent_steps WHERE toolName='readExternalProjectFile' AND state='done'")).toHaveLength(2);
  } finally { await session.close(); }
});

test("desktop explains a version conflict on a ./ path and rereads the changed file @desktop", async () => {
  const session = await startDesktopWindow();
  const { page, server } = session;
  try {
    const folder = join(server.root, "workspace");
    mkdirSync(folder);
    const file = join(folder, "queue.json");
    const before = '{"pending":1}', after = '{"pending":2}';
    writeFileSync(file, before);
    await expect(page.locator(".desktop-startup")).toHaveCount(0);
    await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" }, ["chat"]);
    const grant = (await browserApi(page, "/api/directory-grants", "POST", { path: folder })).body.data;
    const chat = (await browserApi(page, "/api/conversations", "POST", { title: "核对队列" })).body.data;
    expect((await browserApi(page, "/api/conversations/" + chat.id, "PATCH", { workspaceGrantId: grant.id })).status).toBe(200);
    await page.goto(server.origin + "/chat?conversationId=" + chat.id);

    const draft = page.locator("textarea[data-chat-draft]");
    const send = async (suffix = "") => {
      await draft.fill("OFFLINE_WORKSPACE_QUEUE GRANT_ID=" + grant.id + suffix);
      await expect(page.getByRole("button", { name: "发送", exact: true })).toBeEnabled();
      await draft.press("Enter");
    };
    const answers = page.locator('[data-message-role="assistant"]');
    const calls = () => server.providerCalls.filter(call => call.stream);
    const lastTool = (index: number) => calls()[index].messages.filter(message => message.role === "tool").at(-1);
    const expected = (text: string) => ({
      grantId: grant.id, path: "queue.json", hash: contentHash(Buffer.from(text)), lines: [{ line: 1, text }],
    });
    await send();
    await expect(answers).toContainText(before);
    expect(calls()).toHaveLength(2);
    expect(lastTool(1)).toMatchObject({ tool_call_id: "queue-initial" });
    const original = JSON.parse(String(lastTool(1)!.content));
    expect(original).toMatchObject(expected(before));

    // Change the disk version only after the provider has received the original read.
    writeFileSync(file, after);
    await send(" EXPECTED_HASH=" + original.hash);
    await expect(answers.last()).toContainText(after);
    await expect.poll(() => server.readRows("SELECT status FROM agent_runs WHERE chatId=?", chat.id))
      .toEqual([{ status: "succeeded" }, { status: "succeeded" }]);
    expect(calls()).toHaveLength(5);
    const rows = server.readRows("SELECT content FROM messages WHERE chatId=? AND role='assistant' ORDER BY rowid", chat.id);
    expect(rows).toHaveLength(2);
    const saved = decodePersistedAssistantToolMessage(String(rows[1].content))!;
    expect(saved.tools).toMatchObject([
      { toolName: "readProjectFile", toolCallId: "queue-checked", state: "output-error", input: { path: "./queue.json", expectedHash: original.hash } },
      { toolName: "readProjectFile", toolCallId: "queue-fresh", state: "output-available", input: { path: "./queue.json" }, output: expected(after) },
    ]);
    expect(saved.tools[1].input).not.toHaveProperty("expectedHash");
    const { error } = JSON.parse(saved.tools[0].errorText!);
    expect(error).toMatchObject({ code: "CONFLICT", details: { reason: "version-changed", path: "queue.json", readTool: "readProjectFile" } });
    expect(error.message).toContain(expected(after).hash);
    expect(error.message).toContain("expectedHash");
    expect(error.message).toMatch(/重读|重新读取/);
    expect(lastTool(3)).toMatchObject({ tool_call_id: "queue-checked", content: error.message });
    expect(lastTool(4)).toMatchObject({ tool_call_id: "queue-fresh" });
    expect(JSON.parse(String(lastTool(4)!.content))).toMatchObject(expected(after));
    expect(server.readRows("SELECT toolCallId,state,errorCode FROM agent_steps WHERE runId IN (SELECT id FROM agent_runs WHERE chatId=?) ORDER BY rowid", chat.id))
      .toEqual([
        { toolCallId: "queue-initial", state: "done", errorCode: null },
        { toolCallId: "queue-checked", state: "failed", errorCode: "CONFLICT" },
        { toolCallId: "queue-fresh", state: "done", errorCode: null },
      ]);

    await page.reload();
    await expect(answers.last()).toContainText(after);
    const details = await openExecutionDetails(page);
    const failed = details.locator('details[data-call-id="queue-checked"]');
    await expect(failed.locator("summary")).toContainText("失败");
    await failed.locator("summary").click();
    await expect(failed.getByText(error.message, { exact: true })).toBeVisible();
    await expect(failed).not.toContainText(/重新批准|导出诊断信息/);
    const fresh = details.locator('details[data-call-id="queue-fresh"]');
    await expect(fresh.locator("summary")).toContainText("完成");
    await fresh.locator("summary").click();
    await expect(fresh.locator("pre").filter({ hasText: expected(after).hash })).toBeVisible();
    expect(readFileSync(file, "utf8")).toBe(after);
  } finally { await session.close(); }
});

test("desktop confirms one search folder across restart even with full access @desktop", async () => {
  const session = await startDesktopWindow();
  const { server, page } = session;
  try {
    await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" }, ["chat"]);
    expect((await browserApi(page, "/api/approval-preferences", "PUT", { defaultRule: "full" })).status).toBe(200);
    const chat = (await browserApi(page, "/api/conversations", "POST", { title: "确认查找范围" })).body.data;
    expect(chat.approvalRule).toBe("full");
    const file = (folder: string) => join(server.root, folder, "会议纪要.txt");
    for (const folder of ["Desktop", "Downloads"]) {
      mkdirSync(join(server.root, folder), { recursive: true });
      writeFileSync(file(folder), "external before\n");
    }
    const url = server.origin + "/chat?conversationId=" + chat.id;
    await page.goto(url);
    await page.locator("textarea[data-chat-draft]").fill("把桌面上的会议纪要中的 external before 改成 external after");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    const searches = () => server.readRows("SELECT id FROM agent_steps WHERE toolName='findExternalProjectFiles' AND state='done'");
    await expect(page.locator("#chat-approval-card")).toContainText("会议纪要");
    expect(searches()).toHaveLength(0);
    await session.restart();
    await session.page.goto(url);
    const approval = session.page.locator("#chat-approval-card");
    await expect(approval).toContainText("桌面");
    await expect(approval).toContainText("子目录");
    await expect(approval).toContainText("会议纪要");
    expect(searches()).toHaveLength(0);
    await approval.getByRole("button", { name: "批准", exact: true }).click();
    await expect(session.page.getByText("External file updated.", { exact: true })).toBeVisible();
    expect(searches()).toHaveLength(1);
    expect(readFileSync(file("Desktop"), "utf8")).toBe("external after\n");
    expect(readFileSync(file("Downloads"), "utf8")).toBe("external before\n");
    const requests = JSON.stringify(server.providerCalls);
    expect(requests).toContain("Desktop");
    expect(requests).not.toMatch(/Downloads[\\/]+会议纪要/);
  } finally { await session.close(); }
});
