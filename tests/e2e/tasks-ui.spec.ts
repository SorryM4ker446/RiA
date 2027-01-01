import { test as base, expect, type Page } from "@playwright/test";
import { closeChatMenu, openChatMenu } from "../helpers/chat-header";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { startStandaloneServer } from "../helpers/standalone-server";
import { openWorkspace, setWorkspaceAccessCookie } from "../helpers/workspace-entry";
import { browserApi, browserData } from "../helpers/browser-api";
import { configureOfflineModels } from "../helpers/model-fixture";
import { chooseOption } from "../helpers/select";
import { chooseTaskDateTime } from "../helpers/task-date-picker";
import { openMenu } from "../helpers/row-menu";

const test = base.extend<{
  app: Awaited<ReturnType<typeof startStandaloneServer>>;
}>({
  app: async ({}, runTest) => {
    const app = await startStandaloneServer({ modelFixture: true });
    try {
      await runTest(app);
    } finally {
      await app.close();
    }
  },
});
test.use({ locale: "en-US", timezoneId: "America/New_York" });

type Task = { id: string; title: string; cron: string | null; timeZone: string; enabled: boolean; nextRunAt: string; chatId: string | null; lastStatus: string | null };
const row = (page: Page, title: string) => page.getByTestId("task-item").filter({ hasText: title });
const configureTaskModels = (page: Page) => configureOfflineModels(page, { chat: "anthropic/claude-opus-4.6" }, ["chat"]);
async function rowAction(page: Page, title: string, action: string) {
  await page.getByRole("button", { name: `More actions for ${title}`, exact: true }).click();
  const menu = openMenu(page);
  await expect(menu).toBeVisible();
  await menu.getByRole("menuitem", { name: action, exact: true }).click();
  await expect(menu).toBeHidden();
}
async function openEditor(page: Page) {
  await page.getByRole("button", { name: "New task", exact: true }).first().click();
  const sheet = page.getByRole("dialog", { name: "New task", exact: true });
  await expect(sheet).toBeVisible();
  return sheet;
}

test("a repeating task is made in the form, keeps what was typed when refused, and fits a phone", async ({ page, app }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await openWorkspace(page, app.origin);
  await page.goto(`${app.origin}/tasks`);
  await expect(page.getByRole("heading", { name: "Tasks", exact: true })).toBeVisible();
  await expect(page.getByText(/^No tasks yet\./)).toBeVisible();
  const sheet = await openEditor(page);
  // What each run works with is folded away until asked for.
  await expect(sheet.getByLabel("Time zone", { exact: true })).toBeHidden();
  // Folded away it takes no room either: in a window just tall enough for the form, nothing scrolls.
  await page.setViewportSize({ width: 1280, height: 610 });
  const fits = () => sheet.evaluate(dialog => [dialog, dialog.querySelector(".dialog-body")!].map(box => ({ down: box.scrollHeight <= box.clientHeight + 1, across: box.scrollWidth <= box.clientWidth })));
  expect(await fits()).toEqual([{ down: true, across: true }, { down: true, across: true }]);
  await sheet.getByRole("button", { name: "Advanced", exact: true }).click();
  // Unfolded, the form scrolls under its actions, which stay where they were, and what opened is brought into view.
  await expect(sheet.getByRole("combobox", { name: "Model", exact: true })).toBeInViewport();
  await expect(sheet.getByRole("button", { name: "Create", exact: true })).toBeInViewport();
  // Only the form's body scrolls, and only downwards: nothing is wider than the dialog.
  expect(await fits()).toEqual([{ down: true, across: true }, { down: false, across: true }]);
  await page.setViewportSize({ width: 1280, height: 720 });
  // The zone a schedule is read in starts as the device's own; a new task follows the default model and has no folder.
  await expect(sheet.getByLabel("Time zone", { exact: true })).toHaveValue("America/New_York");
  await expect(sheet.getByRole("combobox", { name: "Model", exact: true })).toContainText("Follow the default chat model");
  await expect(sheet.getByRole("combobox", { name: "Working folder", exact: true })).toContainText("No folder");
  await sheet.getByLabel("Name", { exact: true }).fill("Weekly review");
  // Something was changed, so leaving asks first, and keeping the form keeps it.
  await page.keyboard.press("Escape");
  await page.getByRole("alertdialog", { name: "Discard unsaved changes?", exact: true }).getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(sheet.getByLabel("Name", { exact: true })).toHaveValue("Weekly review");
  await sheet.getByRole("button", { name: "Create", exact: true }).click();
  await expect(sheet.getByRole("alert")).toContainText("Say what the task should do");
  await expect(sheet.getByLabel("Name", { exact: true })).toHaveValue("Weekly review");
  await sheet.getByLabel("What to do", { exact: true }).fill("Summarise what changed this week.");
  await chooseOption(sheet.getByRole("combobox", { name: "When to run", exact: true }), "Every week");
  await chooseOption(sheet.getByRole("combobox", { name: "Day of the week", exact: true }), "Monday");
  await sheet.getByLabel("Time", { exact: true }).fill("09:30");
  await sheet.getByLabel("Time", { exact: true }).blur();
  // A save the service refuses leaves the form as it was.
  await page.route("**/api/tasks", route => route.request().method() === "POST" ? route.fulfill({ status: 503, json: { error: { message: "Tasks are briefly unavailable" } } }) : route.continue());
  await sheet.getByRole("button", { name: "Create", exact: true }).click();
  await expect(sheet.getByRole("alert")).toContainText("Tasks are briefly unavailable");
  await expect(sheet.getByLabel("What to do", { exact: true })).toHaveValue("Summarise what changed this week.");
  await page.unroute("**/api/tasks");
  await page.setViewportSize({ width: 390, height: 780 });
  await expect(sheet.getByRole("button", { name: "Create", exact: true })).toBeVisible();
  expect(await sheet.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.screenshot({ path: join(tmpdir(), "ria-tasks-ui", "create-mobile.png"), animations: "disabled" });
  await page.setViewportSize({ width: 1280, height: 900 });
  await sheet.getByRole("button", { name: "Create", exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await expect(row(page, "Weekly review")).toContainText("Every Monday at 09:30");
  await expect(row(page, "Weekly review")).toContainText("Scheduled");
  const [task] = await browserData(page, `${app.origin}/api/tasks`) as Task[];
  expect(task).toMatchObject({ cron: "30 9 * * 1", timeZone: "America/New_York", enabled: true, chatId: null });
  // A Monday at 09:30 in New York, whichever side of daylight saving it falls.
  const next = new Date(task.nextRunAt);
  expect(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false }).format(next)).toBe("Mon 09:30");

  // The editor opens on what was saved, and a change to it is what runs next.
  await rowAction(page, "Weekly review", "Edit");
  const editor = page.getByRole("dialog", { name: "Edit task", exact: true });
  await expect(editor.getByRole("combobox", { name: "When to run", exact: true })).toContainText("Every week");
  await expect(editor.getByLabel("Time", { exact: true })).toHaveValue("09:30");
  await chooseOption(editor.getByRole("combobox", { name: "When to run", exact: true }), "Custom");
  await editor.getByLabel("Cron expression", { exact: true }).fill("not a schedule");
  await editor.getByRole("button", { name: "Save", exact: true }).click();
  await expect(editor.getByRole("alert")).toContainText("not a valid cron expression");
  await editor.getByLabel("Cron expression", { exact: true }).fill("0 18 1,15 * *");
  await editor.getByRole("button", { name: "Save", exact: true }).click();
  await expect(editor).toHaveCount(0);
  await expect(row(page, "Weekly review")).toContainText("Cron: 0 18 1,15 * *");
  expect((await browserData(page, `${app.origin}/api/tasks`) as Task[])[0].cron).toBe("0 18 1,15 * *");
  expect(app.providerCalls).toEqual([]);
  expect(errors).toEqual([]);
});

test("running a task by hand answers in its one conversation, and every run continues it", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  await configureTaskModels(page);
  expect((await browserApi(page, `${app.origin}/api/tasks`, "POST", { kind: "prompt", title: "Water reminder", prompt: "Remind me to drink water", cron: "0 9 * * *", timeZone: "UTC" })).status).toBe(201);
  await page.goto(`${app.origin}/tasks`);
  await expect(row(page, "Water reminder")).toContainText("Paused");
  const runOnce = async (count: number) => {
    await rowAction(page, "Water reminder", "Run now");
    await expect.poll(async () => (await browserData(page, `${app.origin}/api/tasks/runs`) as unknown[]).length, { timeout: 20_000 }).toBe(count);
    await expect.poll(async () => ((await browserData(page, `${app.origin}/api/tasks`)) as Task[])[0].lastStatus, { timeout: 20_000 }).toBe("done");
    // The page hears the run end from the service and shows it, without being reloaded.
    await expect(row(page, "Water reminder")).toContainText("Paused");
    await expect(row(page, "Water reminder")).not.toContainText("Running");
  };
  await runOnce(1);
  const chatId = ((await browserData(page, `${app.origin}/api/tasks`)) as Task[])[0].chatId!;
  expect(chatId).toBeTruthy();
  await runOnce(2);
  const after = ((await browserData(page, `${app.origin}/api/tasks`)) as Task[])[0];
  expect(after.chatId).toBe(chatId);
  // Running it by hand did not switch it on.
  expect(after.enabled).toBe(false);
  expect((await browserData(page, `${app.origin}/api/conversations`) as unknown[]).length).toBe(1);
  await page.reload();
  await page.getByText("Run history", { exact: true }).click();
  await expect(page.getByRole("list", { name: "Run history" }).getByText("Run by hand", { exact: false })).toHaveCount(2);
  await rowAction(page, "Water reminder", "Open conversation");
  // The conversation opened, and the address no longer names it.
  await expect(page).toHaveURL(`${app.origin}/chat`);
  await expect(page.getByText("Remind me to drink water", { exact: true })).toHaveCount(2);
  expect(app.providerCalls.length).toBe(2);
});

test("a one-off task stays scheduled after running early, and deleting keeps its conversation", async ({ page, app }) => {
  const year = new Date().getUTCFullYear() + 1;
  // Keep the date in the future for the real service and open the picker in its month.
  await page.clock.setFixedTime(new Date(`${year}-01-01T17:00:00Z`));
  // Seed the real model catalog from the same origin before opening the task UI.
  await setWorkspaceAccessCookie(page, app.origin);
  await page.goto(`${app.origin}/api/health`);
  await configureTaskModels(page);
  await page.goto(`${app.origin}/tasks`);
  const sheet = await openEditor(page);
  await sheet.getByLabel("Name", { exact: true }).fill("Send the report");
  await sheet.getByLabel("What to do", { exact: true }).fill("Remind me to send the quarterly report");
  await chooseOption(sheet.getByRole("combobox", { name: "When to run", exact: true }), "Once");
  await chooseTaskDateTime(page, sheet, "Date", `${year}-01-15T09:30`);
  await sheet.getByRole("button", { name: "Create", exact: true }).click();
  await expect(sheet).toHaveCount(0);
  const [task] = await browserData(page, `${app.origin}/api/tasks`) as Task[];
  expect(task).toMatchObject({ cron: null, nextRunAt: `${year}-01-15T14:30:00.000Z`, enabled: true });
  await expect(row(page, "Send the report")).toContainText("Once,");
  await rowAction(page, "Send the report", "Run now");
  let chatId: string | null = null;
  await expect.poll(async () => {
    const [updated] = await browserData(page, `${app.origin}/api/tasks`) as Task[];
    chatId = updated.chatId;
    return updated.lastStatus;
  }, { timeout: 20_000 }).toBe("done");
  expect(chatId).toBeTruthy();
  // It ran by hand before its time, so its time is still to come and it stays on.
  await page.reload();
  await expect(row(page, "Send the report")).toContainText("Scheduled");
  await rowAction(page, "Send the report", "Pause");
  await expect(row(page, "Send the report")).toContainText("Paused");
  await rowAction(page, "Send the report", "Turn on");
  await expect(row(page, "Send the report")).toContainText("Scheduled");

  await rowAction(page, "Send the report", "Delete");
  const confirm = page.getByRole("alertdialog");
  await expect(confirm).toContainText("Its conversation is kept");
  await confirm.getByRole("button").last().click();
  await expect(row(page, "Send the report")).toHaveCount(0);
  expect(await browserData(page, `${app.origin}/api/tasks`)).toEqual([]);
  expect((await browserData(page, `${app.origin}/api/conversations`) as Array<{ id: string }>).map(chat => chat.id)).toEqual([chatId]);
});

test("editing a one-time task keeps the precise instant through a repeated hour and an overdue display", async ({ page, app }) => {
  const year = new Date().getUTCFullYear() + 1;
  const sunday = 1 + (7 - new Date(Date.UTC(year, 10, 1)).getUTCDay()) % 7;
  const day = `${year}-11-0${sunday}`;
  const runAt = `${day}T06:30:45.123Z`;
  await openWorkspace(page, app.origin);
  const created = await browserApi(page, `${app.origin}/api/tasks`, "POST", {
    kind: "backupReminder", title: "Archive", enabled: true, runAt, timeZone: "America/New_York",
  });
  expect(created.status).toBe(201);
  await page.goto(`${app.origin}/tasks`);
  const editor = page.getByRole("dialog", { name: "Edit task", exact: true });
  let title = "Archive";
  for (const [next, offset] of [["Renamed", -1], ["Overdue", 1]] as const) {
    await page.clock.setFixedTime(new Date(Date.parse(runAt) + offset));
    await rowAction(page, title, "Edit");
    await expect(editor.getByRole("button", { name: `Date ${day} 01:30`, exact: true })).toBeVisible();
    await editor.getByLabel("Name", { exact: true }).fill(next);
    await editor.getByRole("button", { name: "Save", exact: true }).click();
    await expect(editor).toHaveCount(0);
    expect((await browserData(page, `${app.origin}/api/tasks`) as Task[])[0]).toMatchObject({ title: next, nextRunAt: runAt });
    title = next;
  }
  await rowAction(page, title, "Edit");
  await chooseTaskDateTime(page, editor, "Date", `${year}-11-12T12:15`);
  await editor.getByRole("button", { name: "Save", exact: true }).click();
  await expect(editor).toHaveCount(0);
  expect((await browserData(page, `${app.origin}/api/tasks`) as Task[])[0].nextRunAt).toBe(`${year}-11-12T17:15:00.000Z`);
});

test("re-enabling a recovered one-time task after a clock correction asks for a new date", async ({ page, app }) => {
  const year = new Date().getUTCFullYear() + 1;
  const runAt = `${year}-01-15T14:30:00.000Z`;
  await openWorkspace(page, app.origin);
  const title = "Check the archive";
  const created = await browserApi(page, `${app.origin}/api/tasks`, "POST", {
    kind: "backupReminder", title, enabled: true, runAt, timeZone: "UTC",
  });
  expect(created.status).toBe(201);
  const id = created.body.data.id;
  const { file } = app.readRows("PRAGMA database_list")[0] as { file: string };
  // The previous process reached that time and claimed it before the clock was corrected.
  await app.restart(() => {
    const sqlite = new DatabaseSync(file);
    try {
      sqlite.prepare("UPDATE scheduled_jobs SET lastStatus='running', lastRunAt=nextRunAt, scheduleClaimed=1 WHERE id=?").run(id);
    } finally { sqlite.close(); }
  });
  await expect.poll(async () => (await browserData(page, `${app.origin}/api/tasks`) as Task[])[0]?.lastStatus).toBe("interrupted");
  await page.goto(`${app.origin}/tasks`);
  await rowAction(page, title, "Turn on");
  const editor = page.getByRole("dialog", { name: "Edit task", exact: true });
  await expect(editor).toBeVisible();
  expect((await browserData(page, `${app.origin}/api/tasks`) as Task[])[0].enabled).toBe(false);
  await chooseTaskDateTime(page, editor, "Date", `${year}-01-16T14:30`);
  await editor.getByRole("button", { name: "Save", exact: true }).click();
  await expect(editor).toHaveCount(0);
  expect((await browserData(page, `${app.origin}/api/tasks`) as Task[])[0]).toMatchObject({
    id, enabled: true, nextRunAt: `${year}-01-16T14:30:00.000Z`,
  });
  expect(app.providerCalls).toEqual([]);
});

test("a built-in action needs no prompt and makes a backup without the model", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  await page.goto(`${app.origin}/tasks`);
  const sheet = await openEditor(page);
  await chooseOption(sheet.getByRole("combobox", { name: "Start from", exact: true }), "Scheduled backup");
  // The template filled the form in; it is saved only when the user saves it.
  await expect(sheet.getByLabel("Name", { exact: true })).toHaveValue("Back up the workspace");
  expect(await browserData(page, `${app.origin}/api/tasks`)).toEqual([]);
  await expect(sheet.getByLabel("What to do", { exact: true })).toHaveCount(0);
  await expect(sheet.getByText(/No model is involved/)).toBeVisible();
  await sheet.getByLabel("Name", { exact: true }).fill("Nightly backup");
  await sheet.getByRole("button", { name: "Create", exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await rowAction(page, "Nightly backup", "Run now");
  await expect.poll(async () => ((await browserData(page, `${app.origin}/api/tasks/runs`)) as Array<{ status: string; backupId: string | null }>)[0]?.status, { timeout: 20_000 }).toBe("succeeded");
  const [run] = await browserData(page, `${app.origin}/api/tasks/runs`) as Array<{ backupId: string | null; chatId: string | null }>;
  expect(run.backupId).toBeTruthy();
  expect(run.chatId).toBeNull();
  expect((await browserData(page, `${app.origin}/api/backups`) as unknown[]).length).toBe(1);
  expect(app.providerCalls).toEqual([]);
});

test("the daily brief and weekly summary are templates that fill the form and create nothing on their own", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  await page.goto(`${app.origin}/tasks`);
  const templates = page.getByRole("group", { name: "Start from a template", exact: true });
  await expect(templates.getByRole("button")).toHaveText(["Daily brief", "Weekly summary", "Scheduled backup", "Backup reminder"]);
  await templates.getByRole("button", { name: "Weekly summary", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "New task", exact: true });
  await expect(sheet.getByLabel("Name", { exact: true })).toHaveValue("Weekly summary");
  // The prompt follows the interface language, and the schedule is a suggestion to change.
  await expect(sheet.getByLabel("What to do", { exact: true })).toHaveValue(/^Use readWorkspaceActivity .*complete week/);
  await expect(sheet.getByRole("combobox", { name: "When to run", exact: true })).toContainText("Every week");
  await expect(sheet.getByRole("combobox", { name: "Day of the week", exact: true })).toContainText("Monday");
  await sheet.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(sheet).toHaveCount(0);
  expect(await browserData(page, `${app.origin}/api/tasks`)).toEqual([]);

  await templates.getByRole("button", { name: "Daily brief", exact: true }).click();
  await chooseOption(sheet.getByRole("combobox", { name: "Start from", exact: true }), "Custom task");
  await expect(sheet.getByLabel("What to do", { exact: true })).toHaveValue("");
  await chooseOption(sheet.getByRole("combobox", { name: "Start from", exact: true }), "Daily brief");
  await sheet.getByLabel("Time", { exact: true }).fill("07:45");
  await sheet.getByLabel("Time", { exact: true }).blur();
  await sheet.getByRole("button", { name: "Create", exact: true }).click();
  await expect(sheet).toHaveCount(0);
  const [task] = await browserData(page, `${app.origin}/api/tasks`) as Task[];
  // Saved still worded as the template, so it keeps following the interface language.
  expect(task).toMatchObject({ template: "dailyBrief", title: "", prompt: null, cron: "45 7 * * *", enabled: true });
  await expect(row(page, "Daily brief")).toContainText("Every day at 07:45");
  expect(app.providerCalls).toEqual([]);
});

test("a task's link opens its own conversation, whichever one chat had open last", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  await configureTaskModels(page);
  const other = (await browserApi(page, `${app.origin}/api/conversations`, "POST", { title: "Something else entirely" })).body.data as { id: string };
  expect((await browserApi(page, `${app.origin}/api/tasks`, "POST", { kind: "prompt", title: "Stretch reminder", prompt: "Remind me to stretch", cron: "0 9 * * *", timeZone: "UTC" })).status).toBe(201);
  await page.goto(`${app.origin}/tasks`);
  await rowAction(page, "Stretch reminder", "Run now");
  await expect.poll(async () => ((await browserData(page, `${app.origin}/api/tasks`)) as Task[])[0].lastStatus, { timeout: 20_000 }).toBe("done");
  // Chat last had the other conversation open.
  await page.evaluate(id => localStorage.setItem("chat:last-active-id", id), other.id);
  await page.reload();
  await row(page, "Stretch reminder").getByRole("link", { name: "Stretch reminder", exact: true }).click();
  await expect(page.getByText("Remind me to stretch", { exact: true })).toBeVisible();
  // The address does not keep forcing it once it has opened.
  await expect(page).toHaveURL(`${app.origin}/chat`);
  await page.reload();
  await expect(page.getByText("Remind me to stretch", { exact: true })).toBeVisible();
});

test("a task still worded as a template follows the interface language, and one rewritten keeps its words", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  await page.goto(`${app.origin}/tasks`);
  await page.getByRole("group", { name: "Start from a template", exact: true }).getByRole("button", { name: "Daily brief", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "New task", exact: true });
  await sheet.getByRole("button", { name: "Create", exact: true }).click();
  await expect(sheet).toHaveCount(0);
  // Shown in Chinese once the interface is.
  await page.evaluate(() => localStorage.setItem("ui:locale", "zh-CN"));
  await page.reload();
  await expect(row(page, "每日简报")).toBeVisible();
  await page.getByRole("button", { name: "更多操作 每日简报", exact: true }).click();
  await page.getByRole("menuitem", { name: "编辑", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "编辑任务", exact: true });
  await expect(editor.getByLabel("要做什么", { exact: true })).toHaveValue(/^用 readWorkspaceActivity 读取上一个完整日/);
  // Saving it unchanged keeps it on the template.
  await editor.getByRole("button", { name: "保存", exact: true }).click();
  await expect(editor).toHaveCount(0);
  expect(((await browserData(page, `${app.origin}/api/tasks`)) as Task[])[0]).toMatchObject({ template: "dailyBrief", title: "", prompt: null });
  // Rewriting the prompt makes it the user's own.
  await page.getByRole("button", { name: "更多操作 每日简报", exact: true }).click();
  await page.getByRole("menuitem", { name: "编辑", exact: true }).click();
  await editor.getByLabel("要做什么", { exact: true }).fill("只看文档变化。");
  await editor.getByRole("button", { name: "保存", exact: true }).click();
  await expect(editor).toHaveCount(0);
  expect(((await browserData(page, `${app.origin}/api/tasks`)) as Task[])[0]).toMatchObject({ template: "dailyBrief", title: "", prompt: "只看文档变化。" });
  expect(app.providerCalls).toEqual([]);
});

test("the task editor distinguishes a pending model read from an empty library and tracks the current draft", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  await configureTaskModels(page);
  const saved = { providerId: "openrouter", modelId: "anthropic/claude-opus-4.6" };
  const draft = { providerId: "openrouter", modelId: "google/gemini-3-flash-preview" };
  const title = "Review notes";
  const created = await browserApi(page, "/api/tasks", "POST", {
    kind: "prompt", title, prompt: "Review the notes.", model: saved, enabled: false, timeZone: "UTC",
  });
  expect(created.status).toBe(201);
  async function changeLibrary(action: "add" | "remove", model: typeof saved) {
    expect((await browserApi(page, "/api/models/library", "POST", { action, model })).status).toBe(200);
  }
  const refresh = () => page.evaluate(() => window.dispatchEvent(new Event("ria:model-preferences-changed")));
  await changeLibrary("remove", saved);
  await changeLibrary("remove", draft);
  await page.goto(`${app.origin}/tasks`);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/models", async route => { await gate; await route.continue(); });
  const editor = page.getByRole("dialog", { name: "Edit task", exact: true });
  const picker = editor.getByRole("combobox", { name: "Model", exact: true });
  try {
    await rowAction(page, title, "Edit");
    await editor.getByRole("button", { name: "Advanced", exact: true }).click();
    await expect(picker).toHaveText(saved.modelId);
  } finally { release(); }
  await expect(picker).toHaveText(`${saved.modelId} (unavailable)`);
  await changeLibrary("add", saved);
  await changeLibrary("add", draft);
  await refresh();
  await expect(picker).toHaveText("Claude Opus Offline");
  await chooseOption(picker, "Gemini Flash Offline");
  await changeLibrary("remove", draft);
  await refresh();
  const unavailable = `${draft.modelId} (unavailable)`;
  await expect(picker).toHaveText(unavailable);
  await picker.click();
  await expect(page.getByRole("option", { name: unavailable, exact: true })).toBeDisabled();
});

test("a task's conversation keeps the general assistant, and its model picker changes the task's model", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  await configureTaskModels(page);
  await page.goto(`${app.origin}/tasks`);
  const sheet = await openEditor(page);
  await sheet.getByLabel("Name", { exact: true }).fill("Morning note");
  await sheet.getByLabel("What to do", { exact: true }).fill("Write the morning note.");
  await sheet.getByRole("button", { name: "Advanced", exact: true }).click();
  await chooseOption(sheet.getByRole("combobox", { name: "Model", exact: true }), "Gemini Flash Offline");
  await sheet.getByRole("button", { name: "Create", exact: true }).click();
  await expect(sheet).toHaveCount(0);
  const [created] = await browserData(page, `${app.origin}/api/tasks`) as Array<Task & { model: { modelId: string } | null }>;
  expect(created.model?.modelId).toBe("google/gemini-3-flash-preview");
  await rowAction(page, "Morning note", "Run now");
  await expect.poll(async () => ((await browserData(page, `${app.origin}/api/tasks`)) as Task[])[0].lastStatus, { timeout: 20_000 }).toBe("done");
  await page.reload();
  await row(page, "Morning note").getByRole("link", { name: "Morning note", exact: true }).click();
  await expect(page.getByText("Write the morning note.", { exact: true })).toBeVisible();
  // No template can be applied here: the title menu stays on the general assistant, and says why.
  const menu = await openChatMenu(page);
  const general = menu.getByRole("menuitemradio", { name: "General assistant", exact: true });
  await expect(general).toHaveAttribute("aria-checked", "true");
  await expect(general).toBeDisabled();
  await expect(menu.getByRole("menuitemradio", { name: "Writing assistant", exact: true })).toBeDisabled();
  await closeChatMenu(page);
  // The picker shows the task's model, and choosing Default hands the task back to the default chat model.
  const picker = page.getByRole("combobox", { name: "Choose model", exact: true });
  await expect(picker).toContainText("Gemini Flash Offline");
  await chooseOption(picker, /^Default \(Claude Opus Offline\)$/);
  await expect.poll(async () => ((await browserData(page, `${app.origin}/api/tasks`)) as Array<{ model: unknown }>)[0].model).toBeNull();
});

test("a task can run only by hand, and decides its approval rule, memory, effort and notifications", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  await page.goto(`${app.origin}/tasks`);
  const sheet = await openEditor(page);
  await sheet.getByLabel("Name", { exact: true }).fill("Tidy the notes");
  await sheet.getByLabel("What to do", { exact: true }).fill("Tidy the notes folder.");
  await chooseOption(sheet.getByRole("combobox", { name: "When to run", exact: true }), "Run by hand only");
  // Nothing to time: no time row, and no missed-time choice under Advanced.
  await expect(sheet.getByLabel("Time", { exact: true })).toHaveCount(0);
  await sheet.getByRole("button", { name: "Advanced", exact: true }).click();
  await expect(sheet.getByRole("combobox", { name: "If its time is missed", exact: true })).toHaveCount(0);
  await expect(sheet.getByRole("combobox", { name: "Approval rule", exact: true })).toContainText("Ask");
  await chooseOption(sheet.getByRole("combobox", { name: "Approval rule", exact: true }), "Accept edits");
  await sheet.getByRole("checkbox", { name: "Long-term memory", exact: true }).click();
  await chooseOption(sheet.getByRole("combobox", { name: "Effort", exact: true }), "High");
  await chooseOption(sheet.getByRole("combobox", { name: "Notifications", exact: true }), "Important only");
  await sheet.getByRole("button", { name: "Create", exact: true }).click();
  await expect(sheet).toHaveCount(0);
  const [task] = await browserData(page, `${app.origin}/api/tasks`) as Array<Task & { approvalRule: string; usesMemory: boolean; reasoningEffort: string | null; notify: string }>;
  expect(task).toMatchObject({ cron: null, nextRunAt: null, approvalRule: "acceptEdits", usesMemory: true, reasoningEffort: "high", notify: "important" });
  await expect(row(page, "Tidy the notes")).toContainText("Run by hand only");
  await expect(row(page, "Tidy the notes")).toContainText("Manual");
  // A task run only by hand has nothing to pause.
  await page.getByRole("button", { name: "More actions for Tidy the notes", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: "Run now", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Pause", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  // Opened again, the form shows what was saved.
  await rowAction(page, "Tidy the notes", "Edit");
  const editor = page.getByRole("dialog", { name: "Edit task", exact: true });
  await expect(editor.getByRole("combobox", { name: "When to run", exact: true })).toContainText("Run by hand only");
  await editor.getByRole("button", { name: "Advanced", exact: true }).click();
  await expect(editor.getByRole("combobox", { name: "Approval rule", exact: true })).toContainText("Accept edits");
  await expect(editor.getByRole("checkbox", { name: "Long-term memory", exact: true })).toBeChecked();
  expect(app.providerCalls).toEqual([]);
});

/** What is on screen in each animation frame while something happens: the form dialog's height and the question's opacity. */
async function framesWhile(page: Page, action: () => Promise<void>) {
  await page.evaluate(() => {
    const frames: { form: number | null; question: number | null }[] = [];
    (window as unknown as { dialogFrames: typeof frames }).dialogFrames = frames;
    const started = performance.now();
    const tick = () => {
      const form = document.querySelector(".dialog-content"), question = document.querySelector(".alert-dialog-content");
      frames.push({ form: form ? Math.round(form.getBoundingClientRect().height) : null, question: question ? Number(getComputedStyle(question).opacity) : null });
      if (performance.now() - started < 900) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await action();
  await expect.poll(() => page.evaluate(() => document.querySelector(".dialog-content, .alert-dialog-content") === null)).toBe(true);
  return page.evaluate(() => (window as unknown as { dialogFrames: { form: number | null; question: number | null }[] }).dialogFrames);
}

test("the task form stays whole while its dialog closes, and a discarded form goes at once behind the question asked about it", async ({ page, app }) => {
  await openWorkspace(page, app.origin);
  await page.goto(`${app.origin}/tasks`);
  let sheet = await openEditor(page);
  await sheet.evaluate(dialog => Promise.all(dialog.getAnimations().map(animation => animation.finished)));
  // Closing fades the dialog as it was: the form is not taken out first, which left a small box of the title to fade alone.
  const closing = (await framesWhile(page, () => sheet.getByRole("button", { name: "Cancel", exact: true }).click())).flatMap(frame => frame.form ?? []);
  expect(closing.length).toBeGreaterThan(1);
  expect(Math.min(...closing), closing.join(",")).toBeGreaterThan(closing[0] * 0.9);

  sheet = await openEditor(page);
  await sheet.getByLabel("Name", { exact: true }).fill("Changed");
  await sheet.getByRole("button", { name: "Cancel", exact: true }).click();
  const question = page.getByRole("alertdialog", { name: "Discard unsaved changes?", exact: true });
  await question.evaluate(dialog => Promise.all(dialog.getAnimations().map(animation => animation.finished)));
  // Discarding takes the form away with the answer: nothing of it shows through while the question fades.
  const discarding = await framesWhile(page, () => question.getByRole("button", { name: "Discard changes", exact: true }).click());
  const fading = discarding.filter(frame => frame.question !== null && frame.question < 1);
  expect(fading.length).toBeGreaterThan(0);
  expect(fading.filter(frame => frame.form !== null)).toEqual([]);
});
