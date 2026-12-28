import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { decodePersistedAssistantToolMessage } from "../../src/lib/ai/ui-message";
import { contentHash } from "../../src/lib/project-files/text";
import { browserApi } from "../helpers/browser-api";
import { startDesktopWindow } from "../helpers/desktop-window";
import { openExecutionDetails } from "../helpers/execution-records";
import { configureOfflineModels } from "../helpers/model-fixture";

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
