import { test as base, expect } from "@playwright/test";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startStandaloneServer } from "../helpers/standalone-server";
import { openWorkspace, TEST_ACCESS_TOKEN } from "../helpers/workspace-entry";
import { browserApi, browserData } from "../helpers/browser-api";
import { trackChatStreams, waitForChatStream } from "../helpers/chat-stream";
import { configureOfflineModels } from "../helpers/model-fixture";
import type { RunView } from "../../src/lib/agent/runs";
import { decodePersistedAssistantToolMessage } from "../../src/lib/ai/ui-message";

const test = base.extend<{ app: Awaited<ReturnType<typeof startStandaloneServer>> }>({
  app: async ({}, runTest) => {
    const app = await startStandaloneServer({ desktopScheduler: true, modelFixture: true });
    try { await runTest(app); } finally { await app.close(); }
  },
});

test.beforeEach(async ({ page }) => {
  await page.context().addCookies([{ name: "desktop_session", value: TEST_ACCESS_TOKEN, domain: "localhost", path: "/", httpOnly: true, sameSite: "Lax" }]);
});

type Task = { id: string; lastStatus: string | null; chatId: string | null };
const databaseOf = (app: { readRows: (sql: string) => unknown[] }) => (app.readRows("PRAGMA database_list")[0] as { file: string }).file;
/** Makes the task due in the isolated database, so the real startup scheduler is what runs it. */
const makeDue = (file: string, id: string) => {
  const sqlite = new DatabaseSync(file);
  try { sqlite.prepare("UPDATE scheduled_jobs SET nextRunAt = 0 WHERE id = ?").run(id); } finally { sqlite.close(); }
};

test("a due task runs on its own at startup, and every later run continues its one conversation", async ({ page, app }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  const task = (await browserApi(page, "/api/tasks", "POST", { kind: "prompt", title: "晨间提醒", prompt: "提醒我喝水", enabled: true, cron: "0 9 * * *", timeZone: "UTC" })).body.data as Task;
  const file = databaseOf(app);
  const finished = async () => (await browserData(page, "/api/tasks") as Task[])[0];

  await app.restart(() => makeDue(file, task.id));
  await expect.poll(async () => (await finished()).lastStatus, { timeout: 30_000 }).toBe("done");
  const chatId = (await finished()).chatId!;
  expect(chatId).toBeTruthy();

  // The startup scheduler ran the first; the second, started by hand, must continue the same conversation.
  expect((await browserApi(page, `/api/tasks/${task.id}/run`, "POST")).status).toBe(202);
  await expect.poll(async () => (await browserData(page, "/api/tasks/runs") as unknown[]).length).toBe(2);
  await expect.poll(async () => (await finished()).lastStatus).toBe("done");
  expect((await finished()).chatId).toBe(chatId);
  expect(app.readRows("SELECT count(*) AS count FROM chats")[0]).toMatchObject({ count: 1 });
  expect(app.readRows("SELECT role FROM messages WHERE chatId = ? ORDER BY createdAt, id", chatId)).toEqual([{ role: "user" }, { role: "assistant" }, { role: "user" }, { role: "assistant" }]);

  await page.goto(`${app.origin}/tasks`);
  const row = page.getByTestId("task-item").filter({ hasText: "晨间提醒" });
  await expect(row).toContainText("已安排");
  await page.getByText("执行记录", { exact: true }).click();
  await expect(page.getByRole("list", { name: "执行记录" }).getByText("完成", { exact: true })).toHaveCount(2);
  await row.getByRole("link", { name: "晨间提醒", exact: true }).click();
  // The conversation opened, and the address no longer names it.
  await expect(page).toHaveURL(`${app.origin}/chat`);
  await expect(page.getByText("提醒我喝水", { exact: true }).first()).toBeVisible();

  // Each run is announced to the desktop once.
  const announced = await browserApi(page, "/api/tasks/notifications", "POST");
  expect(announced.status).toBe(200);
  expect(announced.body.data.map((notice: { title: string; detail: string }) => [notice.title, notice.detail])).toEqual([["task-finished", "晨间提醒"]]);
  expect((await browserApi(page, "/api/tasks/notifications", "POST")).body.data).toEqual([]);
  await page.goto(`${app.origin}/settings`);
  await page.getByRole("tab", { name: "自动化与通知", exact: true }).click();
  await expect(page.getByText("任务已完成", { exact: true })).toBeVisible();

  // The diagnostics carry structure only, never the task's words or where the database is.
  const diagnostics = await page.evaluate(() => fetch("/api/diagnostics").then(response => response.text()));
  expect(diagnostics).toContain('"kind":"prompt"');
  expect(diagnostics).not.toContain("提醒我喝水");
  expect(diagnostics).not.toContain(file);
  expect(errors).toEqual([]);
});

test("desktop restart marks an unfinished run interrupted without replaying it", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  const task = (await browserApi(page, "/api/tasks", "POST", { kind: "scheduledBackup", title: "夜间备份", enabled: true, cron: "0 3 * * *", timeZone: "UTC" })).body.data as Task;
  const file = databaseOf(app);
  await app.restart(() => {
    const sqlite = new DatabaseSync(file);
    try {
      sqlite.prepare("UPDATE scheduled_jobs SET lastStatus = 'running', nextRunAt = 0 WHERE id = ?").run(task.id);
      sqlite.prepare("INSERT INTO scheduled_runs (id, jobId, kind, requestId, status, startedAt) VALUES (?, ?, ?, ?, 'running', ?)").run("interrupted-fixture", task.id, "scheduledBackup", "interrupted-request", Date.now() - 60_000);
    } finally { sqlite.close(); }
  });
  await expect.poll(async () => (await browserData(page, "/api/tasks/runs") as Array<{ status: string }>)[0]?.status).toBe("interrupted");
  const runs = await browserData(page, "/api/tasks/runs") as Array<{ status: string }>;
  expect(runs).toHaveLength(1);
  const [row] = await browserData(page, "/api/tasks") as Array<{ lastStatus: string; nextRunAt: string }>;
  expect(row.lastStatus).toBe("interrupted");
  expect(new Date(row.nextRunAt).getTime()).toBeGreaterThan(Date.now());
  await page.goto(`${app.origin}/tasks`);
  await expect(page.getByTestId("task-item").filter({ hasText: "夜间备份" })).toContainText("上次失败");
  await page.getByText("执行记录", { exact: true }).click();
  await expect(page.getByRole("list", { name: "执行记录" }).getByText("被中断", { exact: true })).toBeVisible();
  expect(app.readRows("SELECT count(*) AS count FROM chats")[0]).toMatchObject({ count: 0 });
});

for (const crossTurn of [false, true]) {
test(`a restarted service lets the user finish verification ${crossTurn ? "after an unrelated turn" : "in the next turn"} without repeating a completed write`, async ({ page, app }, info) => {
  await openWorkspace(page, app.origin);
  await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
  const folder = join(dirname(realpathSync.native(databaseOf(app))), "registration");
  mkdirSync(folder);
  copyFileSync(resolve("tests/fixtures/event-registration.cjs"), join(folder, "registration.cjs"));
  const ledger = join(folder, "ledger.txt"), receipt = join(folder, "receipt.txt");
  const granted = await browserApi(page, "/api/directory-grants", "POST", { path: folder });
  expect(granted.status).toBe(201);
  const grantId = granted.body.data.id as string;
  const created = await browserApi(page, "/api/conversations", "POST", { title: "登记和验证" });
  expect(created.status).toBe(201);
  const chatId = created.body.data.id as string;
  const conversation = `/api/conversations/${chatId}`;
  const configured = await browserApi(page, conversation, "PATCH", { workspaceGrantId: grantId, approvalRule: "full" });
  expect(configured.status).toBe(200);
  const runs = () => browserData(page, `${conversation}/runs`) as Promise<RunView[]>;
  const send = (id: string, text: string) => page.evaluate(async ({ chatId, id, text }) => {
    const response = await fetch("/api/chat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
      chatId, messages: [{ id, role: "user", parts: [{ type: "text", text }] }],
    }) });
    await response.text();
    return response.status;
  }, { chatId, id, text });
  const initialResponse = page.waitForResponse(response => new URL(response.url()).pathname === "/api/chat" && response.request().method() === "POST");
  // Restarting the process can cut the old stream before its final message is saved.
  const initial = send("begin-registration", `OFFLINE_REGISTRATION_START GRANT_ID=${grantId} Register once, then verify separately.`).catch(() => null);
  expect((await initialResponse).status()).toBe(200);
  // These markers belong to separate terminal invocations, each with its own startup.
  await expect.poll(() => existsSync(ledger) ? readFileSync(ledger, "utf8") : null).toBe("REG-63\n");
  await expect.poll(() => existsSync(join(folder, "verification-started.txt"))).toBe(true);
  expect(readFileSync(ledger, "utf8")).toBe("REG-63\n");
  expect(existsSync(receipt)).toBe(false);
  const [inProgress] = await runs();
  const write = expect.objectContaining({ toolName: "runTerminalCommand", state: "done", input: expect.objectContaining({ command: expect.stringContaining("registration.cjs apply") }) });
  const verification = (state: string) => expect.objectContaining({ toolName: "runTerminalCommand", state, input: expect.objectContaining({ command: expect.stringContaining("registration.cjs verify") }) });
  expect(inProgress).toMatchObject({ status: "running", steps: [write, verification("running")] });
  const requestsBeforeRestart = app.providerCalls.length;

  await app.restart();
  await initial;
  expect(app.providerCalls).toHaveLength(requestsBeforeRestart);
  expect(readFileSync(ledger, "utf8")).toBe("REG-63\n");
  expect(existsSync(receipt)).toBe(false);

  let requestsBeforeContinue = requestsBeforeRestart;
  if (crossTurn) {
    expect(await send("unrelated", "Which day follows Monday?")).toBe(200);
    expect(existsSync(receipt)).toBe(false);
    requestsBeforeContinue = app.providerCalls.length;
    await page.goto(`${app.origin}/chat?conversationId=${chatId}`);
    await page.getByRole("button", { name: "执行记录", exact: true }).click();
    const history = page.getByRole("dialog", { name: "执行记录", exact: true });
    await history.getByRole("button", { name: /OFFLINE_REGISTRATION_START/ }).click();
    await expect(history.getByText("执行因本地服务重启而中断", { exact: true })).toBeVisible();
    await expect(history.getByText(/执行终端命令.*服务重启，结果未知/)).toBeVisible();
    await expect(history).not.toContainText("interrupted-by-restart");
    const resume = history.getByRole("button", { name: "继续这次执行", exact: true });
    await expect(resume).toHaveAccessibleDescription("接续时会先核对结果未知的操作，再完成剩余步骤。");
    await resume.click();
  } else {
    expect(await send("continue-registration", `OFFLINE_REGISTRATION_CONTINUE GRANT_ID=${grantId} Check the existing registration and finish verification.`)).toBe(200);
    await page.goto(`${app.origin}/chat?conversationId=${chatId}`);
  }
  // A successful read cannot authorize repeating the exact command
  // whose exit is unknown, even when this conversation normally permits it.
  const approve = page.getByRole("button", { name: "批准", exact: true });
  await expect(approve).toBeEnabled();
  await expect(page.getByLabel("PowerShell 命令", { exact: true })).toContainText("registration.cjs verify");
  expect(existsSync(receipt)).toBe(false);
  expect(readFileSync(ledger, "utf8")).toBe("REG-63\n");
  await expect.poll(async () => (await runs())[0].stopReason).toBe("awaiting-approval");
  const [checked] = await runs();
  expect(checked).toMatchObject({ stopReason: "awaiting-approval", steps: [
    expect.objectContaining({ toolName: "readProjectFile", state: "done", input: expect.objectContaining({ path: "ledger.txt" }) }),
  ] });
  await trackChatStreams(page);
  await approve.click();
  await waitForChatStream(page);
  await expect(page.getByText("Verified REG-63 against the registration ledger.", { exact: true })).toBeVisible();
  const saved = await browserData(page, `${conversation}/messages`) as { role: string; content: string }[];
  const reply = saved.filter(message => message.role === "assistant").at(-1);
  expect(reply && decodePersistedAssistantToolMessage(reply.content)?.text).toContain("Verified REG-63 against the registration ledger.");
  const records = await runs();
  const [completed] = records;
  const paused = records.find(run => run.id === inProgress.id)!;
  expect(completed).toMatchObject({ status: "succeeded", steps: [verification("done")] });
  expect(paused).toMatchObject({ id: inProgress.id, status: "paused", stopReason: "interrupted-by-restart", steps: [write, verification("cancelled")] });
  expect(paused.steps[0]).toEqual(inProgress.steps[0]);
  expect(paused.steps[1].errorCode).toBe("OUTCOME_UNKNOWN");
  expect(readFileSync(receipt, "utf8")).toBe("VERIFIED REG-63\n");
  expect(readFileSync(ledger, "utf8")).toBe("REG-63\n");
  const firstFollowUp = app.providerCalls.slice(requestsBeforeContinue).find(call => call.stream);
  expect(firstFollowUp).toBeDefined();
  const providerInput = JSON.stringify(firstFollowUp!.messages);
  expect(providerInput).toContain(crossTurn ? `Original run ID: ${inProgress.id}` : "Execution evidence from the previous turn interrupted by a service restart");
  expect(providerInput).toContain("Registered REG-63");
  expect(providerInput).toContain("interrupted; outcome unknown");
  if (crossTurn) {
    const stored = saved.find(message => message.role === "user" && message.content.includes("resumeRunId"));
    expect(stored?.content).toContain(inProgress.id);
    const explicit = (target: string, id: string) => page.evaluate(async ({ chatId, id, runId }) => {
      const response = await fetch("/api/chat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
        chatId, messages: [{ id, role: "user", metadata: { resumeRunId: runId }, parts: [{ type: "text", text: "Continue the selected execution." }] }],
      }) });
      return response.status;
    }, { chatId: target, id, runId: inProgress.id });
    const beforeRefusals = app.providerCalls.length;
    const other = await browserApi(page, "/api/conversations", "POST", { title: "另一个会话" });
    expect(await explicit(other.body.data.id, "foreign-resume")).toBe(404);
    const otherFolder = join(dirname(folder), "different");
    mkdirSync(otherFolder);
    const otherGrant = await browserApi(page, "/api/directory-grants", "POST", { path: otherFolder });
    expect((await browserApi(page, conversation, "PATCH", { workspaceGrantId: otherGrant.body.data.id })).status).toBe(200);
    expect(await explicit(chatId, "switched-workspace")).toBe(403);
    expect((await browserApi(page, conversation, "PATCH", { workspaceGrantId: grantId })).status).toBe(200);
    expect((await browserApi(page, `/api/directory-grants/${grantId}`, "DELETE")).status).toBe(200);
    expect(await explicit(chatId, "revoked-workspace")).toBe(403);
    expect(app.providerCalls).toHaveLength(beforeRefusals);
  }
  await info.attach("restart-evidence", { contentType: "application/json", body: JSON.stringify({
    providerSawOriginalWriteResult: providerInput.includes("Registered REG-63"),
    preservedSteps: paused.steps.map(step => step.state),
    resumedSteps: [...checked.steps, ...completed.steps].map(step => step.toolName),
  }) });
});
}

for (const finished of [false, true]) {
  test(`restart recovers a background command ${finished ? "with a saved result" : "with an unknown outcome"} after the chat turn ends`, async ({ page, app }) => {
    await openWorkspace(page, app.origin);
    await configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" });
    const folder = join(dirname(realpathSync.native(databaseOf(app))), "registration");
    mkdirSync(folder);
    copyFileSync(resolve("tests/fixtures/event-registration.cjs"), join(folder, "registration.cjs"));
    const ledger = join(folder, "ledger.txt");
    const granted = await browserApi(page, "/api/directory-grants", "POST", { path: folder });
    expect(granted.status).toBe(201);
    const grantId = granted.body.data.id as string;
    const created = await browserApi(page, "/api/conversations", "POST", { title: "后台登记" });
    expect(created.status).toBe(201);
    const chatId = created.body.data.id as string;
    const conversation = `/api/conversations/${chatId}`;
    expect((await browserApi(page, conversation, "PATCH", { workspaceGrantId: grantId, approvalRule: "full" })).status).toBe(200);
    const send = (id: string, text: string, resumeRunId?: string) => page.evaluate(async ({ chatId, id, text, resumeRunId }) => {
      const response = await fetch("/api/chat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
        chatId, messages: [{ id, role: "user", ...(resumeRunId ? { metadata: { resumeRunId } } : {}), parts: [{ type: "text", text }] }],
      }) });
      await response.text();
      return response.status;
    }, { chatId, id, text, resumeRunId });
    expect(await send("start", `OFFLINE_BACKGROUND_START GRANT_ID=${grantId} Register once in the background.`)).toBe(200);
    await expect.poll(() => existsSync(ledger) && readFileSync(ledger, "utf8")).toBe("REG-63\n");
    const [run] = await browserData(page, `${conversation}/runs`) as RunView[];
    expect(run.status).toBe("succeeded");
    const [record] = app.readRows("SELECT id, result FROM background_terminal_commands WHERE runId = ?", run.id) as { id: string; result: string | null }[];
    expect(record.result).toBeNull();
    if (finished) {
      writeFileSync(join(folder, "finish-background.txt"), "");
      await expect.poll(() => app.readRows("SELECT json_extract(result, '$.exitCode') AS exitCode FROM background_terminal_commands WHERE id = ?", record.id)[0]).toMatchObject({ exitCode: 0 });
    }
    const beforeRestart = app.providerCalls.length;
    await app.restart();
    expect(app.providerCalls).toHaveLength(beforeRestart);
    expect(readFileSync(ledger, "utf8")).toBe("REG-63\n");

    const reply = await send("continue", `OFFLINE_BACKGROUND_CONTINUE GRANT_ID=${grantId} Check the existing registration.`);
    expect(reply).toBe(200);
    const request = JSON.stringify(app.providerCalls.slice(beforeRestart).find(call => call.stream)?.messages);
    expect(request).toContain(`Background command ${record.id}`);
    if (finished) {
      expect(request).toContain("recorded status: completed, exit code: 0");
      expect(request).toContain("Registered REG-63");
    } else {
      expect(request).toContain("interrupted by service restart; outcome unknown");
      expect(request).not.toContain("recorded status: completed");
    }
    const [continued, original] = await browserData(page, `${conversation}/runs`) as RunView[];
    expect(continued.steps.map(step => step.toolName)).toEqual(["readProjectFile"]);
    expect(original).toMatchObject({ id: run.id, status: "succeeded" });
    expect(readFileSync(ledger, "utf8")).toBe("REG-63\n");
    if (finished) {
      const beforeExplicitResume = app.providerCalls.length;
      expect(await send("continue-again", `OFFLINE_BACKGROUND_CONTINUE GRANT_ID=${grantId} Return to the original background registration.`, run.id)).toBe(200);
      const explicitRequest = JSON.stringify(app.providerCalls.slice(beforeExplicitResume).find(call => call.stream)?.messages);
      expect(explicitRequest).toContain(`Original run ID: ${run.id}`);
      expect(explicitRequest).toContain("recorded status: completed, exit code: 0");
      expect(readFileSync(ledger, "utf8")).toBe("REG-63\n");
    }
  });
}
