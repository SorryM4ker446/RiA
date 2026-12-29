import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, normalize } from "node:path";
import { expect, test } from "@playwright/test";
import { decodePersistedAssistantToolMessage } from "../../src/lib/ai/ui-message";
import { resolveTerminalShell } from "../../src/lib/terminal/shell";
import { browserApi } from "../helpers/browser-api";
import { trackChatStreams, waitForChatStream } from "../helpers/chat-stream";
import { startDesktopWindow } from "../helpers/desktop-window";
import { openExecutionDetails } from "../helpers/execution-records";
import { configureOfflineModels } from "../helpers/model-fixture";
import { processExited } from "../helpers/process-exit";

test.skip(process.platform !== "win32", "PowerShell selection is specific to Windows.");

async function openTerminal(session: Awaited<ReturnType<typeof startDesktopWindow>>, approvalRule: "ask" | "full") {
  const { page, server } = session;
  const folder = join(server.root, "终端 工作区");
  mkdirSync(folder);
  await expect(page.locator(".desktop-startup")).toHaveCount(0);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" }, ["chat"]);
  const grant = (await browserApi(page, "/api/directory-grants", "POST", { path: folder })).body.data;
  const { id } = (await browserApi(page, "/api/conversations", "POST", { title: "终端版本" })).body.data;
  expect((await browserApi(page, "/api/conversations/" + id, "PATCH", { workspaceGrantId: grant.id, approvalRule })).status).toBe(200);
  await page.goto(server.origin + "/chat?conversationId=" + id);
  await trackChatStreams(page);
  return { folder, grant, id };
}

test("desktop approves the advertised PowerShell and preserves one failed execution after reload @desktop", async () => {
  const shell = await resolveTerminalShell();
  const session = await startDesktopWindow();
  const { page, server } = session;
  try {
    const { folder, grant, id } = await openTerminal(session, "ask");
    const marker = join(folder, "terminal-proof.txt");
    const calls = () => server.providerCalls.filter(call => call.stream);
    const approval = page.getByRole("region", { name: "操作审批", exact: true });
    const approve = approval.getByRole("button", { name: "批准", exact: true });
    await page.locator("textarea[data-chat-draft]").fill("OFFLINE_TERMINAL_COMMAND TERMINAL_SHELL_PROBE GRANT_ID=" + grant.id);
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await waitForChatStream(page);
    await expect(approve).toBeEnabled();
    expect(calls()).toMatchObject([{ offeredShell: shell.label }]);
    await expect(approval).toContainText(shell.label);
    expect(existsSync(marker)).toBe(false);

    await page.reload();
    await expect(approve).toBeEnabled();
    await expect(approval).toContainText(shell.label);
    await expect(approval.getByLabel("PowerShell 命令", { exact: true })).toContainText("$PSVersionTable");
    expect(existsSync(marker)).toBe(false);
    await trackChatStreams(page);
    await approve.click();
    await waitForChatStream(page);
    await expect(approval).toHaveCount(0);

    // The script appends one line per process before exiting with a nonzero code.
    const proof = readFileSync(marker, "utf8").trim();
    expect(proof).not.toMatch(/[\r\n]/);
    const [pid, edition, version, home] = proof.split("|");
    expect(pid).toMatch(/^[1-9]\d*$/);
    expect(edition).toBe(shell.edition);
    expect(version).toBe(shell.version);
    expect(normalize(home).toLowerCase()).toBe(normalize(shell.home).toLowerCase());
    expect(shell.label).toBe((edition === "Desktop" ? "Windows PowerShell " : "PowerShell ") + version);
    expect(calls()).toHaveLength(2);
    const output = { shell: shell.label, status: "failed", exitCode: 7, stdout: expect.stringContaining(proof) };
    const receipt = calls()[1].messages.find(message => message.role === "tool");
    const callId = "terminal-fixture-call-0";
    expect(receipt).toMatchObject({ tool_call_id: callId });
    expect(JSON.parse(String(receipt!.content))).toMatchObject(output);
    const rows = server.readRows("SELECT content FROM messages WHERE chatId=? AND role='assistant'", id);
    expect(rows).toHaveLength(1);
    const reply = decodePersistedAssistantToolMessage(String(rows[0].content));
    expect(reply?.tools).toMatchObject([{ toolName: "runTerminalCommand", toolCallId: callId, state: "output-available", output }]);

    await page.reload();
    const history = await openExecutionDetails(page);
    const command = history.locator('details[data-call-id="' + callId + '"]');
    await expect(command).toHaveCount(1);
    if (await command.getAttribute("open") === null) await command.locator("summary").click();
    await expect(command.getByLabel("终端输出", { exact: true })).toContainText(proof);
    await expect(command).toContainText(shell.label);
    await expect(command).toContainText("退出码：7");
    expect(readFileSync(marker, "utf8").trim().split(/\r?\n/)).toEqual([proof]);
    expect(calls()).toHaveLength(2);
  } finally { await session.close(); }
});

test("desktop keeps interactive stdin separate from the command lifetime pipe @desktop", async () => {
  const session = await startDesktopWindow();
  const { page } = session;
  try {
    const { grant, folder } = await openTerminal(session, "full");
    await page.locator("textarea[data-chat-draft]").fill(
      "OFFLINE_TERMINAL_COMMAND TERMINAL_INTERACTIVE GRANT_ID=" + grant.id);
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await waitForChatStream(page);
    const dialog = await openExecutionDetails(page);
    const output = dialog.getByLabel("终端输出", { exact: true });
    await expect(output).toContainText("terminal-ready-你好");
    const input = dialog.getByRole("textbox", { name: "终端输入" });
    await input.fill("本地输入");
    await input.press("Enter");
    await expect(output).toContainText("received");
    await dialog.getByRole("button", { name: "关闭输入" }).click();
    await expect(output).toContainText("finished");
    await expect(input).toHaveCount(0);
    expect(readFileSync(join(folder, "terminal-proof.txt"), "utf8")).toBe("once");
  } finally { await session.close(); }
});

for (const timeout of [false, true]) {
  test(`desktop ends a direct child and a worker left by a launcher on background ${timeout ? "timeout" : "stop"} @desktop`, async () => {
    const shell = await resolveTerminalShell();
    const session = await startDesktopWindow();
    const { page } = session;
    try {
      const { folder, grant } = await openTerminal(session, "full");
      writeFileSync(join(folder, "launch.cmd"), '@start "" /b powershell.exe -NoProfile -NonInteractive -Command "' +
        "[IO.File]::WriteAllText('worker.tmp', [string]$PID); [IO.File]::Move('worker.tmp', 'worker.pid'); Start-Sleep -Seconds 30" +
        '" <nul >nul 2>&1\r\n');
      await page.locator("textarea[data-chat-draft]").fill(
        "OFFLINE_TERMINAL_COMMAND TERMINAL_BACKGROUND TERMINAL_CHILD_PROBE GRANT_ID=" + grant.id +
        (timeout ? " TERMINAL_CHILD_TIMEOUT" : ""));
      await page.getByRole("button", { name: "发送", exact: true }).click();
      await waitForChatStream(page);
      const dialog = await openExecutionDetails(page);
      const terminal = dialog.locator('section[aria-label="终端命令"]');
      await expect(terminal).toContainText(shell.label);
      await expect(terminal).toContainText("后台运行");
      const output = terminal.getByLabel("终端输出", { exact: true });
      await expect(output).toHaveText(/^\s*\d+\s+\d+\s*$/);
      const pids = (await output.textContent())!.trim().split(/\s+/).map(Number);
      expect(new Set(pids).size).toBe(2);
      for (const pid of pids) expect(pid).toBeGreaterThan(0);
      const stop = terminal.getByRole("button", { name: "停止命令", exact: true });
      if (!timeout) {
        for (const pid of pids) expect(process.kill(pid, 0)).toBe(true);
        await stop.click();
      }
      await expect(terminal.getByText(timeout ? "已超时" : "已停止", { exact: true })).toBeVisible();
      await expect(stop).toHaveCount(0);
      await expect.poll(() => pids.every(processExited)).toBe(true);
    } finally { await session.close(); }
  });
}
