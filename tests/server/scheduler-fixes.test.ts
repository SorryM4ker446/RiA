import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { after, beforeEach, test } from "node:test";
import { NextRequest } from "next/server";
import { randomUUID } from "node:crypto";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";

const cleanup = createTestDatabase();
const { db } = await import("@/db");
const { createTask, listTasks } = await import("@/lib/scheduler/jobs");
const { runDueTask } = await import("@/lib/scheduler/runner");
const { raiseNotice, listNotices, unreadNoticeCount, NOTICE_LIMITS } = await import("@/lib/scheduler/notices");
const { RATE_LIMIT_POLICIES } = await import("@/lib/server/rate-limit");
const { onSchedulerChange, announceConversationsChanged } = await import("@/lib/conversations/events");
const tasksRoute = await import("@/app/api/tasks/route");
const taskIdRoute = await import("@/app/api/tasks/[id]/route");
const noticesRoute = await import("@/app/api/notices/route");
const noticeIdRoute = await import("@/app/api/notices/[id]/route");

const HOUR = 60 * 60 * 1000;

let cookie: string;
const req = (path: string, method = "GET", body?: unknown) =>
  new NextRequest(`http://localhost${path}`, {
    method,
    headers: { cookie, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
const context = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(async () => {
  globalThis.__riaRateLimitStore?.clear();
  cookie = localAccessCookie();
  await db.workspaceReview.deleteMany({});
  await db.workspaceEvent.deleteMany({});
  await db.scheduledRun.deleteMany({});
  await db.scheduledJob.deleteMany({});
  await db.appNotice.deleteMany({});
});

after(async () => {
  await db.$disconnect();
  cleanup();
});

const dueNow = async (input: { kind: "backupReminder" | "scheduledBackup" }) => {
  const job = await createTask({ kind: input.kind, title: input.kind, enabled: true, cron: "0 9 * * *", timeZone: "UTC" });
  await db.scheduledJob.update({ where: { id: job.id }, data: { nextRunAt: new Date(Date.now() - HOUR) } });
  return job;
};

// --- the notice centre stays bounded -----------------------------------------

test("only committed scheduler changes invalidate the affected lists", async t => {
  const changes: string[] = [];
  t.after(onSchedulerChange(source => changes.push(source)));
  announceConversationsChanged();
  await assert.rejects(db.$transaction(async tx => {
    await raiseNotice({ kind: "taskRun", title: "uncommitted", fingerprint: "aborted" }, tx);
    throw new Error("rollback");
  }), /rollback/);
  assert.deepEqual(changes, []);
  await createTask({ kind: "backupReminder", title: "remind", enabled: false, timeZone: "UTC" });
  assert.deepEqual(changes.splice(0), ["tasks"]);
  const notice = await raiseNotice({ kind: "taskRun", title: "done", fingerprint: "done" });
  assert.deepEqual(changes.splice(0), ["notices"]);
  for (let i = 0; i < 2; i++) assert.equal((await noticeIdRoute.PATCH(req("/api/notices/" + notice.id, "PATCH"), context(notice.id))).status, 200);
  assert.deepEqual(changes, ["notices"]);
});

test("a stale notice action cannot read or delete the next occurrence", async () => {
  const { claimNoticesToAnnounce } = await import("@/lib/scheduler/notices");
  const notice = { kind: "taskRun", title: "task-finished", fingerprint: "recurring" };
  const first = await raiseNotice(notice);
  const path = "/api/notices/" + first.id;
  const action = (method: "PATCH" | "DELETE", version: string) => {
    const request = req(path, method);
    request.headers.set("If-Match", JSON.stringify(version));
    return noticeIdRoute[method](request, context(first.id));
  };
  const second = await raiseNotice(notice);
  assert.equal(first.id, second.id);
  for (const method of ["PATCH", "DELETE"] as const) {
    assert.equal((await action(method, first.updatedAt)).status, 412);
    assert.equal(await unreadNoticeCount(), 1);
  }
  await claimNoticesToAnnounce();
  assert.equal((await action("PATCH", second.updatedAt)).status, 200);
  assert.equal(await unreadNoticeCount(), 0);
});

test("raising more notices than the list can show keeps the newest, and the unread badge still matches the list", async () => {
  // A brief writes one notice per day and nothing ever removed it, so the table
  // outgrew the list: the badge reported more unread than the list returned,
  // and the oldest rows stayed forever.
  const total = NOTICE_LIMITS.kept + 20;
  for (let index = 0; index < total; index += 1) {
    await raiseNotice({ kind: "dailyBrief", title: "daily-brief-ready", detail: String(index), fingerprint: `dailyBrief:${index}` });
  }

  assert.equal(await db.appNotice.count(), NOTICE_LIMITS.kept, "the notices that no longer fit are removed, not just hidden");
  const rows = await listNotices();
  assert.equal(rows.length, NOTICE_LIMITS.kept);
  assert.equal(rows[0].detail, String(total - 1), "the newest notice survives");
  assert.ok(!rows.some((row) => row.detail === "0"), "the oldest notice is the one that goes");
  assert.equal(await unreadNoticeCount(), rows.length, "the badge counts exactly what the list shows");
});

test("a notice that repeats is refreshed in place and is not displaced by the bound", async () => {
  const reminder = { kind: "backupReminder", title: "backup-due", detail: "overdue", href: "/backups", fingerprint: "backup-reminder" };
  const original = await raiseNotice(reminder);
  await db.appNotice.update({ where: { id: original.id }, data: { createdAt: new Date(0) } });
  for (let index = 0; index < NOTICE_LIMITS.kept - 1; index += 1) {
    await raiseNotice({ kind: "dailyBrief", title: "daily-brief-ready", detail: String(index), fingerprint: `dailyBrief:${index}` });
  }
  const repeat = await raiseNotice(reminder);
  assert.equal(repeat.id, original.id);
  await raiseNotice({ kind: "dailyBrief", title: "daily-brief-ready", fingerprint: "dailyBrief:next" });
  const rows = await listNotices();
  assert.equal(rows.filter((row) => row.kind === "backupReminder").length, 1, "one row, and it is still on the list");
  assert.equal(rows.find(row => row.kind === "backupReminder")?.id, original.id);
  assert.equal(await unreadNoticeCount(), rows.length);
});

// --- a scheduled job is claimed once and is never left stuck ------------------

test("two polls racing the same due job run it once", async () => {
  await dueNow({ kind: "backupReminder" });
  const now = new Date();

  const [first, second] = await Promise.all([runDueTask(now), runDueTask(now)]);

  assert.equal([first, second].filter(Boolean).length, 1, "exactly one of two concurrent polls executed the job");
  const [job] = await listTasks();
  assert.notEqual(job.lastStatus, "running", "the claim was released when the run finished");
});

// --- a scheduled backup only reports success for a backup that exists ---------

test("a half-written backup is never something a restore accepts", async () => {
  // The archive is written to a `.partial` file and renamed once it is complete,
  // so an interrupted run leaves a file the restore path cannot open.
  const { backupFile, listBackupFiles, removeBackupFile } = await import("@/lib/backups/files");
  const { inspectAccountBackup } = await import("@/lib/backups/archive");
  const id = randomUUID();
  const partial = await backupFile(id, "partial");
  await writeFile(partial, Buffer.from("RIAB0001 truncated"));
  try {
    assert.ok((await listBackupFiles()).some((file) => file.id === id && file.extension === "partial"), "the half-written file is on disk");
    await assert.rejects(
      () => inspectAccountBackup(id),
      (error: unknown) => error instanceof Error && (error as { code?: string }).code === "NOT_FOUND",
      "the restore path opens `.riab`, so a `.partial` file is not an archive it will accept"
    );
  } finally {
    await removeBackupFile(id, "partial");
  }
});

test("a scheduled backup that succeeded leaves a real archive and a recorded run", async t => {
  const { listBackupFiles } = await import("@/lib/backups/files");
  const before = new Set((await listBackupFiles()).filter((file) => file.extension === "riab").map((file) => file.id));
  await dueNow({ kind: "scheduledBackup" });
  await raiseNotice({ kind: "backupReminder", title: "backup-due", fingerprint: "backup-reminder" });
  const changes: string[] = [];
  t.after(onSchedulerChange(source => changes.push(source)));

  const result = await runDueTask(new Date());
  const after_ = (await listBackupFiles()).filter((file) => file.extension === "riab");
  assert.equal(after_.some((file) => !before.has(file.id)), true, "a real archive exists for the run that reported success");
  assert.equal(result?.outcome.status, "succeeded", `a successful run reports success: ${JSON.stringify(result?.outcome)}`);
  const [job] = await listTasks();
  assert.equal(job.lastStatus, "done");
  assert.equal(await unreadNoticeCount(), 0);
  assert.equal(changes.filter(source => source === "notices").length, 1);
  assert.ok(new Date(job.nextRunAt) > new Date());
});

// --- the schedule and notice mutation routes are metered ----------------------

test("every task and notice mutation is rate limited", async () => {
  const notice = await raiseNotice({ kind: "backupReminder", title: "backup-due", href: "/backups", fingerprint: "backup-reminder" });
  const schedule = await createTask({ kind: "backupReminder", title: "Reminder", enabled: false, cron: "0 9 * * *", timeZone: "UTC" });

  const body = { kind: "backupReminder", title: "Reminder", cron: "0 9 * * *", timeZone: "UTC" };
  const calls: { call: () => Promise<Response>; policy: "tasks" | "reminders" }[] = [
    { call: () => tasksRoute.POST(req("/api/tasks", "POST", body)), policy: "tasks" },
    { call: () => taskIdRoute.PATCH(req(`/api/tasks/${schedule.id}`, "PATCH", { enabled: true }), context(schedule.id)), policy: "tasks" },
    { call: () => taskIdRoute.DELETE(req(`/api/tasks/${schedule.id}`, "DELETE"), context(schedule.id)), policy: "tasks" },
    { call: () => noticesRoute.POST(req("/api/notices", "POST")), policy: "reminders" },
    { call: () => noticeIdRoute.PATCH(req(`/api/notices/${notice.id}`, "PATCH"), context(notice.id)), policy: "reminders" },
    { call: () => noticeIdRoute.DELETE(req(`/api/notices/${notice.id}`, "DELETE"), context(notice.id)), policy: "reminders" }
  ];

  for (const { call, policy } of calls) {
    // Each route is exercised on its own quota, so the answer below is about
    // that route and not about what the route before it spent.
    globalThis.__riaRateLimitStore?.clear();
    const budget = RATE_LIMIT_POLICIES[policy].limit;
    const responses = [];
    for (let attempt = 0; attempt <= budget; attempt += 1) responses.push(await call());
    assert.ok(
      responses.slice(0, budget).every((response) => response.status !== 429),
      "a metered route answers normally inside its quota"
    );
    assert.equal(responses[budget].status, 429, `and refuses the ${policy} request past it`);
  }
});
