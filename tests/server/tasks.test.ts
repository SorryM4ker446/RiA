import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { after, beforeEach, test } from "node:test";
import type { TestContext } from "node:test";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";
import { createTestDatabase } from "../helpers/database";
import { localAccessCookie } from "../helpers/local-access";
import { languageModel, providerState } from "../helpers/model-provider";
import { seedTestModelPreferences } from "../helpers/model-library";

const cleanup = createTestDatabase();
process.env.RIA_TEST_PROVIDER = "1";
const { db } = await import("@/db");
const { nextCronOccurrence, parseCron, parseRunTime, presetOfCron, cronOfPreset, localInputOf, tomorrowMorning } = await import("@/lib/scheduler/cron");
const { createTask, updateTask, deleteTask, listTasks, claimDueTask, claimTaskNow, completeTask, releaseInterruptedTasks, TASK_LIMITS } = await import("@/lib/scheduler/jobs");
const { runDueTask, startDueTask, startTaskNow, stopTask, startScheduler } = await import("@/lib/scheduler/runner");
const { claimNoticesToAnnounce } = await import("@/lib/scheduler/notices");
const { listScheduledRuns } = await import("@/lib/scheduler/history");
const { exclusiveDataOperation } = await import("@/lib/server/data-operations");
const { decodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
const runRoute = await import("@/app/api/tasks/[id]/run/route");
const stopRoute = await import("@/app/api/tasks/[id]/stop/route");
const runsRoute = await import("@/app/api/tasks/runs/route");
const notificationsRoute = await import("@/app/api/tasks/notifications/route");

const { getModelPreferences, saveModelPreferences } = await import("@/lib/models/preferences");
const chatRoute = await import("@/app/api/chat/route");
const { compactionsSettled } = await import("@/lib/chat/compaction");
const tasksRoute = await import("@/app/api/tasks/route");
const declineRoute = await import("@/app/api/conversations/[id]/messages/[messageId]/decline/route");
const conversationRoute = await import("@/app/api/conversations/[id]/route");
const localeRoute = await import("@/app/api/interface-locale/route");
const { zhCN } = await import("@/lib/locale/zh-CN");
const { enUS } = await import("@/lib/locale/en-US");

const HOUR = 3_600_000;
let cookie: string;
const req = (path: string, method = "GET", authenticated = true) =>
  new NextRequest(`http://localhost${path}`, { method, headers: { host: "localhost", ...(authenticated ? { cookie } : {}) } });
const context = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(async (t: TestContext) => {
  // A finished prompt can still be reading its history for compaction.
  await compactionsSettled();
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "error", () => {});
  globalThis.__riaRateLimitStore?.clear();
  process.env.OPENROUTER_API_KEY = "offline-fixture-placeholder";
  process.env.APP_RUNTIME = "test";
  providerState.streamGate = undefined;
  providerState.streamError = false;
  cookie = localAccessCookie();
  await db.scheduledRun.deleteMany({});
  await db.scheduledJob.deleteMany({});
  await db.appNotice.deleteMany({});
  await db.agentRun.deleteMany({});
  await db.chat.deleteMany({});
  await db.workspacePreference.deleteMany({});
  await seedTestModelPreferences(db);
});
after(async () => { await compactionsSettled(); await db.$disconnect(); cleanup(); });

const daily = (overrides: Record<string, unknown> = {}) => ({ kind: "backupReminder" as const, title: "Reminder", enabled: true, cron: "0 9 * * *", timeZone: "UTC", ...overrides });
const prompt = (overrides: Record<string, unknown> = {}) => ({ kind: "prompt" as const, title: "Morning note", prompt: "Write the morning note.", enabled: true, cron: "0 9 * * *", timeZone: "UTC", ...overrides });
const makeDue = (id: string) => db.scheduledJob.update({ where: { id }, data: { nextRunAt: new Date(Date.now() - HOUR) } });
const iso = (value: Date | null) => value?.toISOString();

test("concurrent task creation cannot take the last available slot twice", async () => {
  await db.scheduledJob.createMany({ data: Array.from({ length: TASK_LIMITS.tasks - 1 }, () => daily()) });
  const results = await Promise.allSettled([createTask(daily()), createTask(daily())]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(results.find(result => result.status === "rejected")?.reason.code, "VALIDATION_ERROR");
  assert.equal(await db.scheduledJob.count(), TASK_LIMITS.tasks);
});

// --- when a task runs ---------------------------------------------------------

test("a cron expression names the next time in the task's own zone", () => {
  const from = new Date("2026-11-10T03:00:00Z"); // a Tuesday
  assert.equal(iso(nextCronOccurrence("0 9 * * *", "UTC", from)), "2026-11-10T09:00:00.000Z");
  assert.equal(iso(nextCronOccurrence("0 9 * * *", "Asia/Shanghai", from)), "2026-11-11T01:00:00.000Z", "09:00 in Shanghai has passed today");
  assert.equal(iso(nextCronOccurrence("30 8 * * 1-5", "UTC", new Date("2026-11-13T09:00:00Z"))), "2026-11-16T08:30:00.000Z", "Friday after the time waits for Monday");
  assert.equal(iso(nextCronOccurrence("*/15 * * * *", "UTC", new Date("2026-11-10T03:07:00Z"))), "2026-11-10T03:15:00.000Z");
  assert.equal(iso(nextCronOccurrence("0 9 1 * *", "UTC", from)), "2026-12-01T09:00:00.000Z");
  assert.equal(iso(nextCronOccurrence("0 0 29 2 *", "UTC", from)), "2028-02-29T00:00:00.000Z", "a leap day is found years ahead");
  assert.equal(iso(nextCronOccurrence("0 9 * * 7", "UTC", from)), "2026-11-15T09:00:00.000Z", "7 is Sunday too");
  // When both day fields name days, either is enough.
  assert.equal(iso(nextCronOccurrence("0 9 13 * 1", "UTC", from)), "2026-11-13T09:00:00.000Z");
  // An occurrence exactly at `from` counts; the caller asks from one millisecond later to move on.
  assert.equal(iso(nextCronOccurrence("0 9 * * *", "UTC", new Date("2026-11-10T09:00:00Z"))), "2026-11-10T09:00:00.000Z");
});

async function settleDuringEdit(t: TestContext, once: boolean) {
  const now = new Date("2030-01-01T09:00:20Z");
  const due = "2030-01-01T09:00:00.000Z";
  const schedule = once ? { cron: null, runAt: due } : { cron: "0 9 * * *" };
  const task = await createTask(daily(schedule), new Date(+now - HOUR));
  const first = await claimDueTask(now);
  assert.equal(first?.id, task.id);
  // Finish the claim after updateTask reads its snapshot and before it writes.
  const read = db.scheduledJob.findUnique;
  t.after(() => { db.scheduledJob.findUnique = read; });
  db.scheduledJob.findUnique = (async args => {
    db.scheduledJob.findUnique = read;
    const row = await read.call(db.scheduledJob, args);
    assert.equal(await completeTask(task.id, { status: "succeeded" }, now, first!.runId), true);
    return row;
  }) as typeof read;
  return { task, now, due, schedule };
}

for (const once of [false, true]) test(`editing a ${once ? "one-time" : "repeating"} task while it settles never reopens the consumed occurrence`, async t => {
  const { task, now, due, schedule } = await settleDuringEdit(t, once);
  const edited = await updateTask(task.id, { title: "Renamed", enabled: true, timeZone: "UTC", ...schedule }, now);
  assert.equal(edited?.title, "Renamed");
  assert.equal(edited?.lastStatus, "done");
  assert.equal(edited?.enabled, !once);
  assert.equal(edited?.nextRunAt, once ? due : "2030-01-02T09:00:00.000Z");
  assert.equal(await claimDueTask(new Date(+now + 1_000)), null);
  assert.equal((await listScheduledRuns(task.id)).length, 1);
});

for (const interrupted of [false, true]) {
  for (const change of ["one-off", "repeating", "manual"] as const) {
    test(`${interrupted ? "interruption" : "completion"} leaves a ${change} run's unclaimed time due even if it has passed`, async () => {
      const start = new Date("2030-01-01T09:00:20Z");
      const due = "2030-01-01T09:01:00.000Z";
      const later = new Date("2030-01-01T09:03:00Z");
      const manual = change === "manual";
      const task = await createTask(daily(manual ? { cron: null, runAt: due } : {}), new Date(+start - HOUR));
      const run = manual ? await claimTaskNow(task.id, start) : await claimDueTask(start);
      assert.ok(run);
      if (!manual) {
        const edited = await updateTask(task.id, change === "one-off" ? { runAt: due } : { cron: "* * * * *" }, start);
        assert.equal(edited?.nextRunAt, due);
      }
      if (interrupted) assert.equal(await releaseInterruptedTasks(later), 1);
      else assert.equal(await completeTask(task.id, { status: "succeeded" }, later, run.runId), true);
      const [current] = await listTasks();
      assert.equal(current.enabled, true);
      assert.equal(current.nextRunAt, due);
      assert.equal((await listScheduledRuns(task.id))[0].missedCount, 0);
      const next = await claimDueTask(later);
      assert.equal(next?.scheduledFor?.toISOString(), due);
      assert.equal(await claimDueTask(later), null);
      assert.equal(await completeTask(task.id, { status: "succeeded" }, later, next!.runId), true);
      assert.equal(await claimDueTask(later), null);
    });
  }
}

for (const finish of ["complete", "recover", "no history"] as const) {
  test(`a manual start cannot consume an edited time after the clock moves back (${finish})`, async () => {
    const start = new Date("2030-01-01T10:00:00Z");
    const earlier = new Date(+start - HOUR);
    const task = await createTask(daily({ cron: null, runAt: "2030-01-01T11:00:00.000Z" }), earlier);
    const run = await claimTaskNow(task.id, start);
    const replacement = "2030-01-01T09:30:00.000Z";
    await updateTask(task.id, { runAt: replacement }, earlier);
    if (finish === "no history") await db.scheduledRun.delete({ where: { id: run.runId } });
    if (finish === "complete") assert.equal(await completeTask(task.id, { status: "succeeded" }, earlier, run.runId), true);
    else assert.equal(await releaseInterruptedTasks(earlier), 1);
    const [current] = await listTasks();
    assert.equal(current.enabled, true);
    assert.equal(current.nextRunAt, replacement);
    assert.equal(await claimDueTask(earlier), null);
    assert.equal((await claimDueTask(new Date(replacement)))?.id, task.id);
  });
}

test("a manual start still consumes the occurrence already due when it started", async () => {
  const start = new Date("2030-01-01T10:00:00Z");
  const task = await createTask(daily({ cron: null, runAt: "2030-01-01T09:30:00.000Z" }), new Date(+start - HOUR));
  const run = await claimTaskNow(task.id, start);
  assert.equal(run.scheduledFor, null);
  await updateTask(task.id, { title: "Edited" }, start);
  assert.equal(await completeTask(task.id, { status: "succeeded" }, start, run.runId), true);
  assert.equal((await listTasks())[0].enabled, false);
  assert.equal(await claimDueTask(start), null);
});

test("a stale change to the schedule conflicts without applying any part of the edit", async t => {
  const { task, now } = await settleDuringEdit(t, false);
  await assert.rejects(updateTask(task.id, { title: "Renamed", cron: "0 10 * * *" }, now), { code: "CONFLICT" });
  const [current] = await listTasks();
  assert.equal(current.title, "Reminder");
  assert.equal(current.cron, "0 9 * * *");
  assert.equal(current.nextRunAt, "2030-01-02T09:00:00.000Z");
  assert.equal(current.lastStatus, "done");
});

test("a schedule keeps its wall-clock hour across daylight saving, and a skipped hour costs one run", () => {
  // London springs forward on 29 March 2026 and falls back on 25 October.
  assert.equal(iso(nextCronOccurrence("0 9 * * *", "Europe/London", new Date("2026-03-28T12:00:00Z"))), "2026-03-29T08:00:00.000Z");
  assert.equal(iso(nextCronOccurrence("0 9 * * *", "Europe/London", new Date("2026-10-24T12:00:00Z"))), "2026-10-25T09:00:00.000Z");
  // 01:30 does not happen on the spring-forward day: that day is skipped, not nudged to another hour.
  assert.equal(iso(nextCronOccurrence("30 1 * * *", "Europe/London", new Date("2026-03-28T12:00:00Z"))), "2026-03-30T00:30:00.000Z");
  // 01:30 happens twice on the fall-back day: the task runs at the first and not again at the second.
  const first = nextCronOccurrence("30 1 * * *", "Europe/London", new Date("2026-10-24T12:00:00Z"))!;
  assert.equal(iso(first), "2026-10-25T00:30:00.000Z");
  assert.equal(iso(nextCronOccurrence("30 1 * * *", "Europe/London", new Date(first.getTime() + 1))), "2026-10-26T01:30:00.000Z");
});

test("expressions that are not schedules are refused, and ones that never occur have no next time", () => {
  for (const bad of ["", "0 9 * *", "0 9 * * * *", "60 9 * * *", "0 24 * * *", "0 9 0 * *", "0 9 * 13 *", "0 9 * * 8", "a b c d e", "5-1 * * * *", "*/0 * * * *", "*-5 * * * *"]) {
    assert.equal(parseCron(bad), null, `"${bad}" is not a schedule`);
  }
  assert.ok(parseCron("0,30 9-17/2 1,15 */3 1-5"));
  assert.equal(nextCronOccurrence("0 0 31 2 *", "UTC", new Date("2026-01-01T00:00:00Z")), null);
});

test("a time to run once is read in the task's zone, and a time that does not exist is refused", () => {
  assert.equal(iso(parseRunTime("2026-12-01T09:30", "Asia/Shanghai")), "2026-12-01T01:30:00.000Z");
  assert.equal(iso(parseRunTime("2026-12-01T09:30:00+02:00", "Asia/Shanghai")), "2026-12-01T07:30:00.000Z", "an offset names the instant itself");
  assert.equal(parseRunTime("2026-06-31T09:30", "UTC"), null);
  assert.equal(parseRunTime("2026-03-29T01:30", "Europe/London"), null, "the clocks jumped over it");
  assert.equal(parseRunTime("tomorrow", "UTC"), null);
});

test("the next morning follows the task's calendar across time zones and a 25-hour day", () => {
  const now = new Date("2031-07-03T04:00:00Z");
  assert.equal(tomorrowMorning(now, "Pacific/Honolulu"), "2031-07-03T09:00");
  assert.equal(tomorrowMorning(now, "Asia/Tokyo"), "2031-07-04T09:00");
  const beforeFallBack = new Date("2031-11-02T04:30:00Z");
  assert.equal(tomorrowMorning(beforeFallBack, "America/New_York"), "2031-11-03T09:00");
});

test("local and offset times validate the written calendar date before conversion and keep fractions", async () => {
  for (const zone of ["", "Z", "+05:30", "-04:00"]) {
    for (const invalid of ["2031-06-31T09:30", "2031-02-29T23:59:59.999", "2032-01-01T24:00"]) {
      assert.equal(parseRunTime(invalid + zone, "UTC"), null, invalid + zone);
    }
  }
  assert.equal(iso(parseRunTime("2032-02-29T00:10:02.45", "Asia/Kathmandu")), "2032-02-28T18:25:02.450Z");
  assert.equal(iso(parseRunTime("2032-02-29T00:10:02.45+05:45", "UTC")), "2032-02-28T18:25:02.450Z");
  await assert.rejects(createTask(daily({ cron: null, runAt: "2031-06-31T09:30Z" }), new Date("2031-01-01")), { code: "VALIDATION_ERROR" });
  assert.equal(await db.scheduledJob.count(), 0);
});

test("a one-off task keeps the second occurrence of a repeated minute through edits, then fires exactly once", async () => {
  const timeZone = "America/New_York";
  const start = new Date("2031-11-02T04:00Z");
  const due = "2031-11-02T06:30:45.123Z";
  const task = await createTask(daily({ cron: null, runAt: "2031-11-02T01:30:45.123-05:00", timeZone }), start);
  assert.equal(task.nextRunAt, due);
  const display = localInputOf(new Date(due), timeZone);
  assert.equal(display, "2031-11-02T01:30");
  assert.equal(iso(parseRunTime(display, timeZone)), "2031-11-02T05:30:00.000Z");
  await assert.rejects(updateTask(task.id, { runAt: "2032-04-31T10:00-04:00" }, start), { code: "VALIDATION_ERROR" });
  assert.equal((await updateTask(task.id, { title: "New title", timeZone }, start))?.nextRunAt, due);
  assert.equal(await claimDueTask(new Date(Date.parse(due) - 1)), null);
  const now = new Date(Date.parse(due) + 1);
  assert.equal((await updateTask(task.id, { title: "Already due", timeZone }, now))?.nextRunAt, due);
  const run = await claimDueTask(now);
  assert.equal(run?.id, task.id);
  assert.ok(await completeTask(task.id, { status: "succeeded" }, now, run!.runId));
  const renamed = await updateTask(task.id, { title: "Finished", timeZone }, now);
  assert.equal(renamed?.enabled, false);
  assert.equal(renamed?.nextRunAt, due);
  assert.equal(await claimDueTask(new Date(+now + HOUR)), null);
  assert.equal((await listScheduledRuns(task.id)).length, 1);
  const changed = await updateTask(task.id, { runAt: "2031-11-03T09:00", timeZone: "Asia/Kathmandu", enabled: true }, now);
  assert.equal(changed?.nextRunAt, "2031-11-03T03:15:00.000Z");
});

test("a schedule chosen in the form opens as the same choice", () => {
  const presets = [
    { type: "hourly", minute: 5 }, { type: "daily", time: "09:00" }, { type: "weekdays", time: "18:30" },
    { type: "weekly", time: "07:05", dayOfWeek: 0 }, { type: "monthly", time: "09:00", dayOfMonth: 15 }, { type: "custom", cron: "0 9 1 1 *" },
  ] as const;
  for (const preset of presets) assert.deepEqual(presetOfCron(cronOfPreset(preset)), preset);
  assert.deepEqual(presetOfCron(null), { type: "once" });
});

// --- claiming and what a task owes ---------------------------------------------

test("a task that is off is never claimed, however overdue it is", async () => {
  const task = await createTask(daily({ enabled: false }));
  await makeDue(task.id);
  assert.equal(await claimDueTask(new Date()), null);
});

test("a due task is claimed once, so two polls cannot both run it", async () => {
  const task = await createTask(daily());
  await makeDue(task.id);
  const now = new Date();
  const claims = await Promise.all([claimDueTask(now), claimDueTask(now), claimDueTask(now)]);
  assert.equal(claims.filter(Boolean).length, 1);
  assert.equal(await db.scheduledRun.count(), 1, "the claim and its run record commit together");
  const [first, second] = await Promise.all([runDueTask(now), runDueTask(now)]);
  assert.equal([first, second].filter(Boolean).length, 0, "a task still marked running is not claimed again");
});

test("a machine that was asleep catches up once rather than replaying every occurrence", async () => {
  const task = await createTask(daily());
  await db.scheduledJob.update({ where: { id: task.id }, data: { nextRunAt: new Date(Date.now() - 7 * 24 * HOUR) } });
  assert.ok(await runDueTask(new Date()));
  assert.equal(await runDueTask(new Date()), null, "one run was owed, not seven");
  const [after_] = await listTasks();
  assert.ok(new Date(after_.nextRunAt) > new Date());
  assert.equal(after_.lastStatus, "done");
});

test("a task that runs once is switched off after it has run, and asks for a new time before it runs again", async () => {
  const task = await createTask(daily({ cron: null, runAt: new Date(Date.now() + HOUR).toISOString() }));
  assert.equal(task.cron, null);
  assert.equal(await claimDueTask(new Date()), null, "not before its time");
  await makeDue(task.id);
  assert.ok(await runDueTask(new Date()));
  const [ran] = await listTasks();
  assert.equal(ran.enabled, false);
  assert.equal(ran.lastStatus, "done");
  await assert.rejects(updateTask(task.id, { enabled: true }), /Choose a new time/);
  const again = await updateTask(task.id, { enabled: true, runAt: new Date(Date.now() + 2 * HOUR).toISOString() });
  assert.equal(again?.enabled, true);
  await assert.rejects(updateTask(task.id, { runAt: "2020-01-01T09:00" }), /already passed/);
});

for (const finish of ["success", "interrupted", "no history", "legacy"] as const) {
  test(`a consumed one-time task still needs a new time after a clock correction (${finish})`, async () => {
    const now = new Date();
    const due = new Date(+now + HOUR);
    const task = await createTask(daily({ cron: null, runAt: due.toISOString() }), now);
    const run = await claimDueTask(due);
    assert.equal(run?.id, task.id);
    if (finish === "no history") await db.scheduledRun.delete({ where: { id: run!.runId } });
    if (finish === "interrupted" || finish === "no history") assert.equal(await releaseInterruptedTasks(now), 1);
    else assert.equal(await completeTask(task.id, { status: "succeeded" }, now, run!.runId), true);
    if (finish === "legacy") await db.scheduledJob.update({ where: { id: task.id }, data: { scheduleClaimed: null } });
    const [used] = await listTasks();
    assert.equal(used.enabled, false);
    await assert.rejects(updateTask(task.id, { enabled: true }, now), /Choose a new time/);
    await assert.rejects(updateTask(task.id, { enabled: true, runAt: due.toISOString() }, now), /Choose a new time/);
    const { needsNewTaskTime, taskState } = await import("@/features/tasks/task-client");
    assert.equal(needsNewTaskTime(used), true);
    if (used.lastStatus === "done") assert.equal(taskState(used), "finished");
    // Starting by hand while the clock is behind must not revive the old time.
    const manual = await claimTaskNow(task.id, now);
    await completeTask(task.id, { status: "succeeded" }, now, manual.runId);
    await assert.rejects(updateTask(task.id, { enabled: true }, now), /Choose a new time/);
    assert.equal(await claimDueTask(due), null);
    const replacement = new Date(+due + HOUR);
    const edited = await updateTask(task.id, { enabled: true, runAt: replacement.toISOString() }, now);
    assert.equal(edited?.enabled, true);
    assert.equal(await claimDueTask(due), null);
    assert.equal((await claimDueTask(replacement))?.id, task.id);
  });
}

test("a newly paused one-time task after a clock correction keeps its explicitly chosen earlier time", async () => {
  const now = new Date();
  const due = new Date(+now + 2 * HOUR);
  const earlier = new Date(+now + HOUR);
  const task = await createTask(daily({ cron: null, runAt: due.toISOString() }), now);
  const run = await claimDueTask(due);
  await completeTask(task.id, { status: "succeeded" }, due, run!.runId);
  const edited = await updateTask(task.id, { runAt: earlier.toISOString() }, now);
  const { needsNewTaskTime, taskState } = await import("@/features/tasks/task-client");
  assert.equal(needsNewTaskTime(edited!), false);
  assert.equal(taskState(edited!), "paused");
  assert.equal((await updateTask(task.id, { enabled: true }, now))?.enabled, true);
  assert.equal((await claimDueTask(earlier))?.id, task.id);
});

test("editing the schedule changes what is owed, and pausing does not", async () => {
  const task = await createTask(daily());
  const paused = await updateTask(task.id, { enabled: false });
  const resumed = await updateTask(task.id, { enabled: true });
  assert.equal(paused?.nextRunAt, task.nextRunAt);
  assert.equal(resumed?.nextRunAt, task.nextRunAt);
  const moved = await updateTask(task.id, { cron: "0 21 * * *" });
  assert.notEqual(moved?.nextRunAt, task.nextRunAt);
  await assert.rejects(updateTask(task.id, { cron: null }), /needs a date and time/, "ending the repeat needs a time to run once");
  const once = await updateTask(task.id, { runAt: new Date(Date.now() + HOUR).toISOString() });
  assert.equal(once?.cron, null, "a time to run once ends the repeat");
  await assert.rejects(updateTask(task.id, { prompt: "Not for a built-in action" }), /takes no prompt/);
});

test("a backup task makes a real archive without a model, and its run says which", async () => {
  const task = await createTask(daily({ kind: "scheduledBackup", title: "Nightly backup" }));
  await makeDue(task.id);
  const run = await runDueTask(new Date());
  assert.equal(run?.outcome.status, "succeeded");
  assert.ok(run?.outcome.backupId);
  const [record] = await listScheduledRuns(task.id);
  assert.equal(record.backupId, run?.outcome.backupId); assert.equal(record.chatId, null);
  assert.equal(await db.chat.count(), 0, "a built-in action has no conversation");
  assert.equal(await db.modelRequest.count(), 0);
});

test("a kind this version does not know is skipped rather than guessed at", async () => {
  await db.scheduledJob.create({ data: { kind: "somethingNewer", title: "From a later version", enabled: true, cron: "0 9 * * *", timeZone: "UTC", nextRunAt: new Date(Date.now() - HOUR) } });
  const run = await runDueTask(new Date());
  assert.deepEqual(run?.outcome, { status: "failed", error: "UNSUPPORTED_KIND" });
  assert.equal(await runDueTask(new Date()), null, "and it is not picked up again on the next poll");
});

for (const shape of ["history only", "job only", "missing both", "different occurrence", "started early"] as const) {
  test(`an interrupted legacy task infers the occurrence from the available records (${shape})`, async () => {
    const due = new Date("2030-01-01T09:00:00Z");
    const started = new Date(+due + (shape === "started early" ? -60_000 : 60_000));
    const recoveredAt = new Date(+due + HOUR);
    const job = await createTask(daily(), new Date(+due - HOUR));
    await db.scheduledJob.update({ where: { id: job.id }, data: {
      lastStatus: "running", lastRunAt: shape === "job only" ? started : null,
    } });
    if (shape !== "job only" && shape !== "missing both") {
      await db.scheduledRun.create({ data: {
        jobId: job.id, requestId: "interrupted-legacy", kind: job.kind, startedAt: started,
        trigger: shape === "started early" ? "manual" : "scheduled",
        scheduledFor: shape === "different occurrence" ? new Date(+due - HOUR) : null,
      } });
    }
    assert.equal(await releaseInterruptedTasks(recoveredAt), 1);
    assert.equal(await releaseInterruptedTasks(recoveredAt), 0);
    const [current] = await listTasks();
    assert.equal(current.lastStatus, "interrupted");
    const stillDue = shape === "different occurrence" || shape === "started early";
    assert.equal(current.nextRunAt, stillDue ? due.toISOString() : "2030-01-02T09:00:00.000Z");
    assert.equal((await claimDueTask(recoveredAt))?.id, stillDue ? job.id : undefined);
  });
}

for (const once of [false, true]) test(`orphan recovery preserves a concurrent ${once ? "one-time" : "repeating"} schedule edit`, async t => {
  const now = new Date("2030-01-01T09:00:20Z");
  const later = "2030-01-01T10:00:00.000Z";
  const task = await createTask(daily(once ? { cron: null, runAt: "2030-01-01T09:00:00.000Z" } : {}), new Date(+now - HOUR));
  await db.scheduledJob.update({ where: { id: task.id }, data: { lastStatus: "running", lastRunAt: now } });
  // Commit a new schedule after recovery identifies a task with no run history.
  const scan = db.scheduledJob.findMany;
  t.after(() => { db.scheduledJob.findMany = scan; });
  db.scheduledJob.findMany = (async args => {
    db.scheduledJob.findMany = scan;
    const rows = await scan.call(db.scheduledJob, args);
    const edited = await updateTask(task.id, once ? { runAt: later } : { cron: "0 10 * * *" }, now);
    assert.equal(edited?.nextRunAt, later);
    return rows;
  }) as typeof scan;
  // Recovery can run well after the new occurrence became due.
  const recoveredAt = new Date(+now + HOUR);
  assert.equal(await releaseInterruptedTasks(recoveredAt), 1);
  const [current] = await listTasks();
  assert.equal(current.lastStatus, "interrupted");
  assert.equal(current.enabled, true);
  assert.equal(current.nextRunAt, later);
  assert.equal(await releaseInterruptedTasks(recoveredAt), 0);
  assert.equal(await claimDueTask(now), null);
  assert.equal((await claimDueTask(new Date(later)))?.id, task.id);
});

for (const removed of [false, true]) test(`recovering a run refreshes history when the job was ${removed ? "removed" : "superseded"}`, async t => {
  const { onSchedulerChange } = await import("@/lib/conversations/events");
  const job = await createTask(daily());
  await makeDue(job.id);
  const run = await claimDueTask();
  assert.ok(run);
  if (removed) await db.scheduledJob.delete({ where: { id: job.id } });
  else await db.scheduledJob.update({ where: { id: job.id }, data: { lastStatus: "done" } });
  const changes: string[] = [];
  t.after(onSchedulerChange(source => changes.push(source)));
  await releaseInterruptedTasks();
  await releaseInterruptedTasks();
  assert.deepEqual(changes, ["tasks"]);
  assert.equal((await db.scheduledRun.findUniqueOrThrow({ where: { id: run.runId } })).status, "interrupted");
});

for (const history of [true, false]) test(`recovery after a clock rollback never replays a claimed time ${history ? "with" : "without"} run history`, async () => {
  const due = new Date("2030-01-01T09:00:00Z");
  const earlier = new Date(+due - 1_000);
  const recurring = await createTask(daily({ cron: "0 9 * * *" }), new Date(+due - HOUR));
  const once = await createTask(daily({ cron: null, runAt: due.toISOString() }), new Date(+due - HOUR));
  assert.ok(await claimDueTask(due));
  assert.ok(await claimDueTask(due));
  if (!history) await db.scheduledRun.deleteMany({});
  assert.equal(await releaseInterruptedTasks(earlier), 2);
  const tasks = await listTasks();
  assert.equal(tasks.find(task => task.id === once.id)?.enabled, false);
  assert.equal(tasks.find(task => task.id === recurring.id)?.nextRunAt, "2030-01-02T09:00:00.000Z");
  assert.equal(await claimDueTask(due), null);
  if (history) for (const row of await db.scheduledRun.findMany()) assert.equal(row.finishedAt?.getTime(), +due);
});

test("a run interrupted by the process going away is released once and not owed again", async () => {
  const repeating = await createTask(daily());
  const once = await createTask(daily({ title: "Once", cron: null, runAt: new Date(Date.now() + HOUR).toISOString() }));
  const untouched = await createTask(daily({ title: "Untouched" }));
  await db.scheduledJob.updateMany({ where: { id: { in: [repeating.id, once.id] } }, data: { nextRunAt: new Date(Date.now() - HOUR) } });
  assert.ok(await claimDueTask(new Date())); assert.ok(await claimDueTask(new Date()));
  assert.equal(await releaseInterruptedTasks(new Date()), 2);
  assert.equal(await releaseInterruptedTasks(new Date()), 0);
  const rows = new Map((await listTasks()).map(task => [task.id, task]));
  assert.equal(rows.get(repeating.id)?.lastStatus, "interrupted");
  assert.ok(new Date(rows.get(repeating.id)!.nextRunAt) > new Date());
  assert.equal(rows.get(once.id)?.enabled, false, "a task that runs once is not replayed after a restart");
  assert.equal(rows.get(untouched.id)?.nextRunAt, untouched.nextRunAt);
  assert.deepEqual((await db.scheduledRun.findMany()).map(run => run.status), ["interrupted", "interrupted"]);
  // A completion arriving late from the old process cannot overwrite the interruption.
  const stale = await db.scheduledRun.findFirstOrThrow();
  await completeTask(repeating.id, { status: "succeeded" }, new Date(), stale.id);
  assert.equal((await db.scheduledRun.findUniqueOrThrow({ where: { id: stale.id } })).status, "interrupted");
});

test("a restore in progress defers a due task without claiming it", async () => {
  const task = await createTask(daily());
  await makeDue(task.id);
  await exclusiveDataOperation(async () => { assert.equal(await startDueTask(new Date()), null); });
  assert.equal(await db.scheduledRun.count(), 0);
  assert.ok(await runDueTask(new Date()), "it runs once the restore is over");
});

test("the poller starts every task that is due and starts once per process", async () => {
  const first = await createTask(daily({ title: "First" }));
  const second = await createTask(daily({ title: "Second" }));
  await makeDue(first.id); await makeDue(second.id);
  const scheduler = startScheduler();
  await scheduler.tick();
  for (let attempt = 0; attempt < 200 && (await listTasks()).some(task => task.lastStatus !== "done"); attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual((await listTasks()).map(task => task.lastStatus), ["done", "done"], "one look started both");
  await scheduler.tick();
  const other = startScheduler();
  scheduler.start(); other.start();
  try {
    assert.ok((globalThis as { schedulerTimer?: unknown }).schedulerTimer);
    other.stop();
    assert.ok((globalThis as { schedulerTimer?: unknown }).schedulerTimer, "a scheduler that did not start the timer cannot stop it");
  } finally { scheduler.stop(); }
  assert.equal((globalThis as { schedulerTimer?: unknown }).schedulerTimer, undefined);
});

// --- a prompt runs in the task's own conversation --------------------------------

test("every run of a task continues the same conversation", async () => {
  const task = await createTask(prompt());
  await makeDue(task.id);
  const first = await runDueTask(new Date());
  assert.equal(first?.outcome.status, "succeeded");
  const chatId = first!.outcome.chatId!;
  assert.equal((await db.chat.findUniqueOrThrow({ where: { id: chatId } })).title, "Morning note");
  await makeDue(task.id);
  const second = await runDueTask(new Date());
  assert.equal(second?.outcome.chatId, chatId);
  assert.equal(await db.chat.count(), 1, "a task does not leave a conversation behind for every run");
  const messages = await db.message.findMany({ where: { chatId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  assert.deepEqual(messages.map(message => message.role), ["user", "assistant", "user", "assistant"]);
  assert.equal(messages[0].content, "Write the morning note.");
  assert.match(messages[1].content, /Generated answer/);
  assert.equal((await listTasks())[0].chatId, chatId);
  const runs = await listScheduledRuns(task.id);
  assert.deepEqual(runs.map(run => [run.status, run.chatId, run.title]), [["succeeded", chatId, "Morning note"], ["succeeded", chatId, "Morning note"]]);
});

test("the second run is sent what the first one said", async (t) => {
  const task = await createTask(prompt());
  await makeDue(task.id);
  await runDueTask(new Date());
  const prompts: string[] = [];
  const stream = languageModel.doStream;
  t.mock.method(languageModel, "doStream", async (options: Parameters<typeof stream>[0]) => { prompts.push(JSON.stringify(options.prompt)); return stream.call(languageModel, options); });
  await makeDue(task.id);
  await runDueTask(new Date());
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /Generated answer/, "the earlier answer is part of the conversation the model continues");
  assert.equal(prompts[0].split("Write the morning note.").length - 1, 2);
});

test("a conversation the user deleted is replaced by a new one on the next run", async () => {
  const task = await createTask(prompt());
  await makeDue(task.id);
  const first = await runDueTask(new Date());
  await db.chat.delete({ where: { id: first!.outcome.chatId! } });
  assert.equal((await listTasks())[0].chatId, null);
  await makeDue(task.id);
  const second = await runDueTask(new Date());
  assert.equal(second?.outcome.status, "succeeded");
  assert.notEqual(second?.outcome.chatId, first?.outcome.chatId);
  assert.equal(await db.chat.count(), 1);
});

test("a provider failure fails the run, keeps the task, and says so once", async () => {
  const task = await createTask(prompt());
  await makeDue(task.id);
  providerState.streamError = true;
  const run = await runDueTask(new Date());
  assert.equal(run?.outcome.status, "failed");
  assert.ok(run?.outcome.error);
  const [row] = await listTasks();
  assert.equal(row.lastStatus, "failed"); assert.equal(row.enabled, true);
  providerState.streamError = false;
  await makeDue(task.id);
  assert.equal((await runDueTask(new Date()))?.outcome.status, "succeeded");
  const notices = await db.appNotice.findMany({ where: { kind: "taskRun" } });
  assert.equal(notices.length, 1, "one notice per task, refreshed by each run");
  assert.equal(notices[0].title, "task-finished");
  assert.equal(notices[0].href, `/chat?conversationId=${row.chatId}`);
});

test("a tool that asks first stops the run until the user answers, and later runs wait behind it", async (t) => {
  const task = await createTask(prompt());
  await makeDue(task.id);
  let calls = 0;
  t.mock.method(languageModel, "doStream", async () => {
    calls += 1;
    return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.enqueue({ type: "tool-call", toolCallId: "ask-first", toolName: "createTask", input: JSON.stringify({ title: "Follow-up", prompt: "Follow up.", cron: "0 9 * * *", timeZone: "UTC" }) });
      controller.enqueue({ type: "finish", finishReason: { unified: "tool-calls", raw: undefined }, usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } } });
      controller.close();
    } }) };
  });
  const run = await runDueTask(new Date());
  assert.equal(run?.outcome.status, "waiting_approval");
  assert.equal(await db.scheduledJob.count(), 1, "nothing was approved on the user's behalf");
  const saved = await db.message.findFirstOrThrow({ where: { chatId: run!.outcome.chatId!, role: "assistant" } });
  assert.equal(decodePersistedAssistantToolMessage(saved.content)?.tools[0].state, "approval-requested", "the request is in the conversation for the user to answer");
  assert.equal((await listTasks())[0].lastStatus, "waiting_approval");
  assert.equal((await db.appNotice.findFirstOrThrow({ where: { kind: "taskRun" } })).title, "task-needs-approval");

  await makeDue(task.id);
  const next = await runDueTask(new Date());
  assert.equal(next?.outcome.status, "waiting_approval");
  assert.equal(calls, 1, "the next run does not send another message past the open request");
  assert.equal(await db.message.count({ where: { chatId: run!.outcome.chatId! } }), 2);
});

test("a task can be run now whether or not it is on, and stopped while it runs", async t => {
  const task = await createTask(prompt({ enabled: false }));
  let entered!: () => void, release!: () => void;
  const streaming = new Promise<void>(resolve => { entered = resolve; });
  const stream = languageModel.doStream.bind(languageModel);
  t.mock.method(languageModel, "doStream", (...args: Parameters<typeof stream>) => {
    entered();
    return stream(...args);
  });
  providerState.streamGate = new Promise<void>(resolve => { release = resolve; });
  try {
    const started = await runRoute.POST(req(`/api/tasks/${task.id}/run`, "POST"), context(task.id));
    assert.equal(started.status, 202);
    const [running] = await listTasks();
    assert.equal(running.lastStatus, "running");
    assert.equal(running.runningRunId, (await started.json()).data.runId);
    assert.equal((await runRoute.POST(req(`/api/tasks/${task.id}/run`, "POST"), context(task.id))).status, 409, "it is already running");
    await assert.rejects(deleteTask(task.id), /正在运行/);
    assert.equal((await stopRoute.POST(req(`/api/tasks/${task.id}/stop`, "POST"), context(task.id))).status, 400);
    await streaming;
    assert.equal((await stopRoute.POST(req(`/api/tasks/${task.id}/stop?runId=${running.runningRunId}`, "POST"), context(task.id))).status, 202);
  } finally { release(); }
  for (let attempt = 0; attempt < 300 && (await listTasks())[0].lastStatus === "running"; attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
  const [row] = await listTasks();
  assert.equal(row.lastStatus, "failed"); assert.equal(row.lastError, "ABORTED");
  assert.equal(row.enabled, false, "running it by hand did not switch it on");
  const [record] = await listScheduledRuns(task.id);
  assert.equal(record.trigger, "manual"); assert.equal(record.status, "failed");
  assert.equal((await stopRoute.POST(req(`/api/tasks/${task.id}/stop?runId=${record.id}`, "POST"), context(task.id))).status, 409);
  assert.equal(stopTask(task.id, record.id), false);
  assert.deepEqual(await deleteTask(task.id), { deleted: true });
  assert.equal(await db.chat.count(), 1, "deleting a task keeps its conversation");
  assert.equal((await listScheduledRuns())[0].title, null, "and its runs stay on record");
  await assert.rejects(startTaskNow(task.id), (error: { code?: string }) => error.code === "NOT_FOUND");
});

test("a delayed stop for a previous invocation cannot cancel the next invocation", async () => {
  const job = await createTask(prompt());
  const first = await startTaskNow(job.id);
  assert.equal((await first.finished).status, "succeeded");
  const second = await startTaskNow(job.id);
  const stale = req(`/api/tasks/${job.id}/stop?runId=${first.task.runId}`, "POST");
  assert.equal((await stopRoute.POST(stale, context(job.id))).status, 409);
  assert.equal((await second.finished).status, "succeeded");
  assert.equal((await listTasks())[0].runningRunId, undefined);
});

test("a queued built-in action can be cancelled without interrupting the active write", { timeout: 5000 }, async t => {
  const first = await createTask(daily());
  const next = await createTask(daily({ title: "Later reminder" }));
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const original = fs.readdir.bind(fs);
  let visits = 0;
  const mock = t.mock.method(fs, "readdir", async (...args: Parameters<typeof fs.readdir>) => {
    if (String(args[0]).includes("backups")) {
      visits++;
      entered();
      await gate;
    }
    return original(...args);
  });
  syncBuiltinESMExports();
  const running = await startTaskNow(first.id);
  try {
    await started;
    assert.equal(stopTask(first.id, running.task.runId), "finishing");
    const waiting = await startTaskNow(next.id);
    const queue = (globalThis as { builtInQueue?: Set<unknown> }).builtInQueue!;
    while (queue.size === 1) {
      t.signal.throwIfAborted();
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    assert.equal(stopTask(next.id, waiting.task.runId), true);
    assert.equal((await waiting.finished).error, "ABORTED");
    assert.equal(queue.size, 1);
  } finally {
    release();
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal((await running.finished).status, "succeeded");
  assert.equal(visits, 1);
});

test("a rejected completion cannot announce success or replay the prompt", async () => {
  const job = await createTask(prompt());
  await db.$executeRawUnsafe(`CREATE TRIGGER "test_refuse_success" BEFORE UPDATE OF "status" ON "scheduled_runs"
    WHEN NEW.status = 'succeeded' BEGIN SELECT RAISE(ABORT, 'refused'); END`);
  try {
    const run = await startTaskNow(job.id);
    const outcome = await run.finished;
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.error, "OUTCOME_UNKNOWN");
    assert.equal((await listScheduledRuns(job.id))[0].status, "failed");
    assert.equal((await db.appNotice.findFirstOrThrow({ where: { fingerprint: `task:${job.id}` } })).title, "task-failed");
    assert.equal(await db.message.count({ where: { role: "user" } }), 1);
  } finally {
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "test_refuse_success"`);
  }
});

test("a poll repairs two rejected settlement writes once, without repeating the scheduled prompt", async () => {
  const job = await createTask(prompt());
  await makeDue(job.id);
  const scheduler = startScheduler();
  await db.$executeRawUnsafe(`CREATE TRIGGER "test_refuse_result" BEFORE UPDATE OF "status" ON "scheduled_runs"
    WHEN OLD.status = 'running' BEGIN SELECT RAISE(ABORT, 'refused'); END`);
  const started = await startDueTask();
  assert.ok(started);
  try {
    assert.deepEqual(await started.finished, { status: "failed", error: "OUTCOME_UNKNOWN" });
    assert.equal(stopTask(job.id, started.task.runId), false);
    await scheduler.tick();
    assert.equal((await listScheduledRuns(job.id))[0].status, "running");
    assert.equal(await db.appNotice.count(), 0);
    assert.equal(await db.message.count({ where: { role: "user" } }), 1);
  } finally {
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "test_refuse_result"`);
  }
  await Promise.all([scheduler.tick(), startScheduler().tick()]);
  const [task] = await listTasks();
  assert.equal(task.lastStatus, "failed");
  assert.equal(task.lastError, "OUTCOME_UNKNOWN");
  assert.equal(task.runningRunId, undefined);
  assert.ok(task.nextRunAt && new Date(task.nextRunAt) > new Date());
  const runs = await listScheduledRuns(job.id);
  assert.deepEqual(runs.map(run => [run.id, run.status, run.errorCode, run.chatId]),
    [[started.task.runId, "failed", "OUTCOME_UNKNOWN", task.chatId]]);
  assert.deepEqual((await claimNoticesToAnnounce()).map(notice => [notice.title, notice.href]),
    [["task-failed", `/chat?conversationId=${task.chatId}`]]);
  await scheduler.tick();
  assert.equal((await claimNoticesToAnnounce()).length, 0);
  assert.equal(await db.message.count({ where: { role: "user" } }), 1);
  const fresh = await startTaskNow(job.id);
  assert.equal((await fresh.finished).status, "succeeded");
  assert.equal(await completeTask(job.id, { status: "failed" }, new Date(), started.task.runId), false);
  assert.equal((await listTasks())[0].lastStatus, "done");
  assert.equal((await listScheduledRuns(job.id)).length, 2);
  assert.deepEqual((await claimNoticesToAnnounce()).map(notice => notice.title), ["task-finished"]);
});

test("opening run history can repair a reminder without raising it a second time", async t => {
  const job = await createTask(daily());
  const original = fs.readdir.bind(fs);
  let visits = 0;
  const mock = t.mock.method(fs, "readdir", async (...args: Parameters<typeof fs.readdir>) => {
    if (!String(args[0]).includes("backups")) return original(...args);
    visits++;
    return [];
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  await db.$executeRawUnsafe(`CREATE TRIGGER "test_refuse_job_completion" BEFORE UPDATE OF "lastStatus" ON "scheduled_jobs"
    WHEN OLD.lastStatus = 'running' BEGIN SELECT RAISE(ABORT, 'refused'); END`);
  const started = await startTaskNow(job.id);
  const history = () => runsRoute.GET(req(`/api/tasks/runs?taskId=${job.id}`));
  try {
    assert.equal((await started.finished).error, "OUTCOME_UNKNOWN");
    const blocked = await history();
    assert.equal(blocked.status, 503);
    assert.deepEqual((await blocked.json()).error.details, { taskId: job.id, runId: started.task.runId, errorCode: "OUTCOME_UNKNOWN" });
    const notice = await db.appNotice.findFirstOrThrow({ where: { kind: "backupReminder" } });
    await db.appNotice.update({ where: { id: notice.id }, data: { readAt: new Date() } });
  } finally { await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "test_refuse_job_completion"`); }
  const response = await history();
  assert.equal(response.status, 200);
  const { data } = await response.json();
  assert.equal(data.length, 1);
  assert.equal(data[0].id, started.task.runId);
  assert.equal(data[0].errorCode, "OUTCOME_UNKNOWN");
  assert.equal((await listTasks())[0].lastStatus, "failed");
  assert.ok((await db.appNotice.findFirstOrThrow({ where: { kind: "backupReminder" } })).readAt);
  assert.equal(visits, 1);
});

test("an unavailable task notice rolls back settlement and a manual start reconciles the old run first", async () => {
  const job = await createTask(prompt());
  await db.$executeRawUnsafe(`CREATE TRIGGER "test_refuse_task_notice" BEFORE INSERT ON "app_notices"
    WHEN NEW.kind = 'taskRun' BEGIN SELECT RAISE(ABORT, 'refused'); END`);
  const first = await startTaskNow(job.id);
  try {
    assert.equal((await first.finished).error, "OUTCOME_UNKNOWN");
    assert.equal((await listTasks())[0].lastStatus, "running");
    await assert.rejects(startTaskNow(job.id));
    assert.equal(await db.message.count({ where: { role: "user" } }), 1);
  } finally {
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "test_refuse_task_notice"`);
  }
  const next = await startTaskNow(job.id);
  assert.equal((await next.finished).status, "succeeded");
  const runs = await listScheduledRuns(job.id);
  assert.equal(runs.find(run => run.id === first.task.runId)?.errorCode, "OUTCOME_UNKNOWN");
  assert.equal(runs.find(run => run.id === next.task.runId)?.status, "succeeded");
  assert.equal(await db.message.count({ where: { role: "user" } }), 2);
});

test("a later poll releases an interrupted one-off task when startup cleanup failed and spares live work", async () => {
  const once = await createTask(prompt({ cron: null, runAt: new Date(Date.now() + HOUR).toISOString() }));
  await makeDue(once.id);
  const orphan = await claimDueTask();
  assert.ok(orphan);
  const live = await createTask(prompt({ enabled: false }));
  let finish!: () => void;
  providerState.streamGate = new Promise<void>(resolve => { finish = resolve; });
  const started = await startTaskNow(live.id);
  const scheduler = startScheduler();
  try {
    await db.$executeRawUnsafe(`CREATE TRIGGER "test_refuse_interruption" BEFORE UPDATE OF "status" ON "scheduled_runs"
      WHEN NEW.status = 'interrupted' BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    try {
      await scheduler.tick();
      assert.equal((await listScheduledRuns(once.id))[0].status, "running");
    } finally { await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "test_refuse_interruption"`); }
    await scheduler.tick();
    const tasks = await listTasks();
    assert.equal(tasks.find(task => task.id === live.id)?.runningRunId, started.task.runId);
    assert.equal(tasks.find(task => task.id === once.id)?.enabled, false);
    assert.deepEqual((await listScheduledRuns(once.id)).map(run => [run.id, run.status]), [[orphan.runId, "interrupted"]]);
    assert.deepEqual((await claimNoticesToAnnounce()).map(notice => notice.title), ["task-unverified"]);
  } finally {
    finish();
    providerState.streamGate = undefined;
  }
  assert.equal((await started.finished).status, "succeeded");
  assert.equal(await db.message.count({ where: { role: "user" } }), 1);
});

test("a run due while the user is getting an answer in its conversation waits for that answer, then runs", async () => {
  const { holdTurn, isTurnLive } = await import("@/lib/chat/live-turns");
  const task = await createTask(prompt());
  await (await startTaskNow(task.id)).finished;
  const chatId = (await db.scheduledJob.findUniqueOrThrow({ where: { id: task.id } })).chatId!;
  // The user's turn in that conversation, held open by the test.
  let end!: () => void;
  const yours = await holdTurn(chatId, async () => new Response(new ReadableStream({ start(controller) { end = () => controller.close(); } }), { headers: { "content-type": "text/event-stream" } }), { source: "chat" });
  const reading = new Response(yours.body).text();
  await makeDue(task.id);
  const started = await startDueTask(new Date());
  assert.ok(started);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal((await db.message.count({ where: { chatId, role: "assistant" } })), 1, "the run has not answered while the user's turn runs");
  assert.equal(isTurnLive(chatId), true);
  end();
  await reading;
  const outcome = await started!.finished;
  assert.equal(outcome.status, "succeeded", "it ran once the conversation was free, rather than failing");
  assert.equal(await db.message.count({ where: { chatId, role: "assistant" } }), 2);
});

// --- telling the user ----------------------------------------------------------

test("a notice is handed to the desktop once, and again only after the task runs again", async () => {
  const task = await createTask(prompt());
  await makeDue(task.id);
  await runDueTask(new Date());
  const [first, second] = await Promise.all([claimNoticesToAnnounce(), claimNoticesToAnnounce()]);
  assert.equal(first.length + second.length, 1);
  assert.deepEqual(await claimNoticesToAnnounce(), []);
  await makeDue(task.id);
  await runDueTask(new Date());
  assert.equal((await claimNoticesToAnnounce()).length, 1, "a new run is announced again");
  await db.appNotice.updateMany({ data: { notifiedAt: null, readAt: new Date() } });
  assert.deepEqual(await claimNoticesToAnnounce(), [], "a notice the user already read is not announced");
});

test("task routes need the local credential, and notifications are for the desktop alone", async () => {
  const task = await createTask(daily());
  for (const call of [
    () => runRoute.POST(req(`/api/tasks/${task.id}/run`, "POST", false), context(task.id)),
    () => stopRoute.POST(req(`/api/tasks/${task.id}/stop`, "POST", false), context(task.id)),
    () => runsRoute.GET(req("/api/tasks/runs", "GET", false)),
    () => notificationsRoute.POST(req("/api/tasks/notifications", "POST", false)),
  ]) assert.equal((await call()).status, 401);
  assert.equal((await notificationsRoute.POST(req("/api/tasks/notifications", "POST"))).status, 403);
  assert.equal((await runsRoute.GET(req("/api/tasks/runs?taskId=not%20an%20id"))).status, 400);
  // The desktop presents its own session, on the host its service listens on.
  Object.assign(process.env, { APP_RUNTIME: "desktop", DESKTOP_SERVER_HOST: "localhost", DESKTOP_SESSION_TOKEN: "desktop-session-placeholder" });
  try {
    const desktop = () => new NextRequest("http://localhost/api/tasks/notifications", { method: "POST", headers: { host: "localhost", cookie: "desktop_session=desktop-session-placeholder" } });
    assert.equal((await notificationsRoute.POST(req("/api/tasks/notifications", "POST"))).status, 403, "the browser credential is not the desktop's");
    await db.appNotice.create({ data: { kind: "taskRun", title: "task-finished", detail: "Reminder", href: "/chat", fingerprint: `task:${task.id}` } });
    const response = await notificationsRoute.POST(desktop());
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).data.map((notice: { title: string; detail: string }) => [notice.title, notice.detail]), [["task-finished", "Reminder"]]);
    assert.deepEqual((await (await notificationsRoute.POST(desktop())).json()).data, []);
  } finally {
    process.env.APP_RUNTIME = "test"; delete process.env.DESKTOP_SERVER_HOST; delete process.env.DESKTOP_SESSION_TOKEN;
  }
});

test("running a one-off task by hand before its time leaves that time still to come", async () => {
  const at = new Date(Date.now() + 2 * HOUR);
  const task = await createTask(daily({ cron: null, runAt: at.toISOString() }));
  const started = await startTaskNow(task.id);
  assert.equal((await started.finished).status, "succeeded");
  const [row] = await listTasks();
  assert.equal(row.enabled, true, "it is still on");
  assert.equal(row.nextRunAt, at.toISOString(), "and still owed at the time it was set for");
  await db.scheduledJob.update({ where: { id: task.id }, data: { nextRunAt: new Date(Date.now() - 1000) } });
  assert.ok(await runDueTask(new Date()));
  assert.equal((await listTasks())[0].enabled, false, "the run at its own time uses it up");
});

// --- background limits ---------------------------------------------------------

async function callLimits(patch: Record<string, number>) {
  const preferences = await getModelPreferences();
  await saveModelPreferences({ ...preferences, callLimits: { ...preferences.callLimits, ...patch } });
}

test("a run that starts on its own is billed as background work, one the user starts is not", async (t) => {
  const { modelCallSource } = await import("@/lib/models/call-context");
  const sources: string[] = [];
  const stream = languageModel.doStream;
  t.mock.method(languageModel, "doStream", async (options: Parameters<typeof stream>[0]) => { sources.push(modelCallSource()); return stream.call(languageModel, options); });
  const task = await createTask(prompt());
  await makeDue(task.id);
  await runDueTask(new Date());
  assert.deepEqual([...new Set(sources)], ["scheduled"]);
  sources.length = 0;
  await (await startTaskNow(task.id)).finished;
  assert.deepEqual([...new Set(sources)], ["chat"]);
});

test("the first scheduled prompt owns its conversation when the task link becomes visible", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const { onSchedulerChange } = await import("@/lib/conversations/events");
  const { holdTurn } = await import("@/lib/chat/live-turns");
  const { encodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
  await db.modelCallDay.deleteMany({});
  await callLimits({ backgroundDailyCalls: 1 });
  const task = await createTask(prompt());
  await makeDue(task.id);
  // Read the committed link synchronously at publication. Waiting for another
  // asynchronous query here would miss the gap before the turn was acquired.
  const reader = new DatabaseSync(process.env.DATABASE_URL!.slice(5), { readOnly: true });
  const link = reader.prepare("SELECT chatId FROM scheduled_jobs WHERE id = ?");
  let competing: Promise<string> | undefined;
  const off = onSchedulerChange(source => {
    if (source !== "tasks" || competing) return;
    const chatId = link.get(task.id)?.chatId;
    if (typeof chatId !== "string") return;
    competing = holdTurn(chatId, async () => {
      const content = encodePersistedAssistantToolMessage({
        type: "assistant-tool-message", text: "",
        tools: [{ toolCallId: "review", toolName: "createTask", state: "approval-requested", approval: { id: "pending" } }],
      });
      await db.message.create({ data: { chatId, role: "assistant", content } });
      return new Response(null);
    }, { source: "chat", waitForResult: true }).then(() => "started", error => error.code);
  });
  t.after(() => { off(); reader.close(); });
  const run = await runDueTask();
  assert.equal(await competing, "CONFLICT");
  assert.equal(run?.outcome.status, "succeeded");
  assert.equal(await db.message.count({ where: { role: "user" } }), 1);
  assert.equal((await db.modelCallDay.aggregate({ _sum: { calls: true } }))._sum.calls, 1);
});

for (const failedWrite of ["create", "link"]) test(`a failed first conversation ${failedWrite} consumes no daily place and leaves no empty chat`, async () => {
  await db.modelCallDay.deleteMany({});
  await callLimits({ backgroundDailyCalls: 1 });
  const task = await createTask(prompt());
  await makeDue(task.id);
  const write = failedWrite === "create" ? "INSERT ON chats" : "UPDATE OF chatId ON scheduled_jobs";
  await db.$executeRawUnsafe(`CREATE TRIGGER refuse_task_conversation BEFORE ${write}
    BEGIN SELECT RAISE(ABORT, 'refused task conversation'); END`);
  try {
    const run = await runDueTask();
    assert.equal(run?.outcome.status, "failed");
    assert.equal(run?.outcome.chatId, undefined);
    assert.equal((await listScheduledRuns(task.id))[0].chatId, null);
    assert.equal((await listTasks())[0].chatId, null);
    assert.equal(await db.chat.count(), 0);
    assert.equal((await db.modelCallDay.aggregate({ _sum: { calls: true } }))._sum.calls ?? 0, 0);
  } finally { await db.$executeRawUnsafe("DROP TRIGGER IF EXISTS refuse_task_conversation"); }
  await makeDue(task.id);
  assert.equal((await runDueTask())?.outcome.status, "succeeded");
  assert.equal(await db.chat.count(), 1);
  assert.equal((await db.modelCallDay.aggregate({ _sum: { calls: true } }))._sum.calls, 1);
});

test("only the winner of the last daily place creates a first conversation, and a manual start still works", async () => {
  await db.modelCallDay.deleteMany({});
  await callLimits({ backgroundDailyCalls: 1 });
  for (const title of ["First", "Second"]) await makeDue((await createTask(prompt({ title }))).id);
  const runs = await Promise.all([runDueTask(), runDueTask()]);
  assert.deepEqual(runs.map(run => run?.outcome.status).sort(), ["skipped", "succeeded"]);
  const skipped = runs.find(run => run?.outcome.status === "skipped")!;
  assert.equal(skipped.outcome.error, "BACKGROUND_LIMIT");
  assert.equal(skipped.outcome.chatId, undefined);
  assert.equal((await listTasks()).find(task => task.id === skipped.task.id)?.chatId, null);
  assert.equal((await listScheduledRuns(skipped.task.id))[0].chatId, null);
  assert.equal(await db.chat.count(), 1);
  assert.equal((await (await startTaskNow(skipped.task.id)).finished).status, "succeeded");
  assert.equal(await db.chat.count(), 2);
  assert.equal((await db.modelCallDay.aggregate({ _sum: { calls: true } }))._sum.calls, 1);
});

test("an approval arriving between the scheduler check and the turn reservation leaves the daily place free", async t => {
  await db.modelCallDay.deleteMany({});
  await callLimits({ backgroundDailyCalls: 1 });
  const task = await createTask(prompt());
  const { chatId } = await (await startTaskNow(task.id)).finished;
  assert.ok(chatId);
  await makeDue(task.id);
  const { encodePersistedAssistantToolMessage } = await import("@/lib/ai/ui-message");
  const content = encodePersistedAssistantToolMessage({
    type: "assistant-tool-message", text: "",
    tools: [{ toolCallId: "review", toolName: "createTask", state: "approval-requested", approval: { id: "pending" } }],
  });
  // A different turn saves an approval immediately after the initial check.
  const transaction = db.$transaction;
  t.after(() => { db.$transaction = transaction; });
  db.$transaction = (async (work: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
    const result = await transaction.call(db, work);
    if ((result as { waiting?: boolean } | null)?.waiting === false) {
      db.$transaction = transaction;
      await db.message.create({ data: { chatId, role: "assistant", content } });
    }
    return result;
  }) as typeof db.$transaction;
  assert.equal((await runDueTask())?.outcome.status, "waiting_approval");
  assert.equal(await db.message.count({ where: { chatId, role: "user" } }), 1);
  const other = await createTask(prompt({ title: "Other" }));
  await makeDue(other.id);
  assert.equal((await runDueTask())?.outcome.status, "succeeded");
  assert.equal((await db.modelCallDay.aggregate({ _sum: { calls: true } }))._sum.calls, 1);
});

test("past the day's run limit a run is skipped, says so, and sends nothing; a run by hand still goes", async () => {
  await db.modelCallDay.deleteMany({});
  await callLimits({ backgroundDailyCalls: 1 });
  const task = await createTask(prompt());
  await makeDue(task.id);
  assert.equal((await runDueTask(new Date()))?.outcome.status, "succeeded");
  const before = await db.message.count();
  await makeDue(task.id);
  const skipped = await runDueTask(new Date());
  assert.deepEqual(skipped?.outcome.status, "skipped");
  assert.equal(skipped?.outcome.error, "BACKGROUND_LIMIT");
  assert.equal(await db.message.count(), before, "nothing was sent");
  const [row] = await listTasks();
  assert.equal(row.lastStatus, "skipped"); assert.equal(row.enabled, true);
  assert.ok(new Date(row.nextRunAt) > new Date(), "the next run goes ahead as planned");
  assert.equal((await listScheduledRuns(task.id))[0].status, "skipped");
  assert.equal((await db.appNotice.findFirstOrThrow({ where: { kind: "taskRun" } })).title, "task-skipped");
  assert.equal((await (await startTaskNow(task.id)).finished).status, "succeeded", "the user's own run is not background work");
  await db.modelCallDay.deleteMany({});
});

test("a task's conversation starts with long-term memory off", async () => {
  const task = await createTask(prompt());
  await makeDue(task.id);
  const run = await runDueTask(new Date());
  assert.equal((await db.chat.findUniqueOrThrow({ where: { id: run!.outcome.chatId! } })).ephemeral, true);
});

test("prompts falling due together all start at once, with no limit on runs of their own", async () => {
  await db.modelCallDay.deleteMany({});
  // Even with one call place, both runs start: only their model calls take places
  // (sharing them is covered in live-turns.test.ts).
  await callLimits({ maxConcurrent: 1 });
  const first = await createTask(prompt({ title: "First" }));
  const second = await createTask(prompt({ title: "Second" }));
  await makeDue(first.id); await makeDue(second.id);
  let release!: () => void;
  providerState.streamGate = new Promise<void>(resolve => { release = resolve; });
  const scheduler = startScheduler();
  scheduler.start();
  try {
    const states = async () => Object.fromEntries((await listTasks()).map(task => [task.title, task.lastStatus]));
    for (let attempt = 0; attempt < 200 && Object.values(await states()).some(status => status !== "running"); attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(Object.values(await states()), ["running", "running"], "no run waits for another to start");
    release();
    for (let attempt = 0; attempt < 400 && Object.values(await states()).some(status => status !== "done"); attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(Object.values(await states()), ["done", "done"]);
    assert.equal(await db.modelRequest.count({ where: { errorCode: "CONFLICT" } }), 0);
  } finally { release(); scheduler.stop(); providerState.streamGate = undefined; await callLimits({ maxConcurrent: 4 }); }
});

test("a run waiting for the user's answer does not hold up other due tasks meanwhile", async () => {
  const { holdTurn } = await import("@/lib/chat/live-turns");
  await db.modelCallDay.deleteMany({});
  // Two call places: the user's turn holds one, and a run waiting for the user's
  // answer holds none while it waits, so another due task runs meanwhile.
  await callLimits({ maxConcurrent: 2 });
  const waiting = await createTask(prompt({ title: "Waiting" }));
  await (await startTaskNow(waiting.id)).finished;
  const chatId = (await db.scheduledJob.findUniqueOrThrow({ where: { id: waiting.id } })).chatId!;
  let end!: () => void, ended = false;
  const yours = await holdTurn(chatId, async () => new Response(new ReadableStream({ start(controller) { end = () => { if (!ended) { ended = true; controller.close(); } }; } }), { headers: { "content-type": "text/event-stream" } }), { source: "chat" });
  const reading = new Response(yours.body).text();
  try {
    await makeDue(waiting.id);
    const started = await startDueTask(new Date(), { prompts: true });
    assert.ok(started);
    await new Promise(resolve => setTimeout(resolve, 50));
    // Another task falls due while the first waits: the place is free for it.
    const other = await createTask(prompt({ title: "Other" }));
    await makeDue(other.id);
    const scheduler = startScheduler();
    await scheduler.tick();
    for (let attempt = 0; attempt < 300 && (await db.scheduledJob.findUniqueOrThrow({ where: { id: other.id } })).lastStatus !== "done"; attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal((await db.scheduledJob.findUniqueOrThrow({ where: { id: other.id } })).lastStatus, "done", "the other task ran while the first waited");
    assert.equal((await db.scheduledJob.findUniqueOrThrow({ where: { id: waiting.id } })).lastStatus, "running", "the first is still waiting for the user's answer");
    end();
    await reading;
    assert.equal((await started!.finished).status, "succeeded", "it took a place again and ran once the answer ended");
  } finally { end(); await callLimits({ maxConcurrent: 4 }); }
});

// --- answered approvals, stale pages, missed times, wording ---------------------

const putJson = (path: string, body: unknown) => new NextRequest(`http://localhost${path}`, { method: "PUT", headers: { host: "localhost", cookie, "content-type": "application/json" }, body: JSON.stringify(body) });
const jsonRequest = (path: string, body: unknown) => new NextRequest(`http://localhost${path}`, { method: "POST", headers: { host: "localhost", cookie, "content-type": "application/json" }, body: JSON.stringify(body) });
function askFirst(t: TestContext) {
  t.mock.method(languageModel, "doStream", async () => ({ stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
    controller.enqueue({ type: "stream-start", warnings: [] });
    controller.enqueue({ type: "tool-call", toolCallId: "ask-first", toolName: "createTask", input: JSON.stringify({ title: "Follow-up", prompt: "Follow up.", cron: "0 9 * * *", timeZone: "UTC" }) });
    controller.enqueue({ type: "finish", finishReason: { unified: "tool-calls", raw: undefined }, usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } } });
    controller.close();
  } }) }));
}

test("a task keeps its conversation between turn completion and settlement", async () => {
  const { deleteConversations } = await import("@/lib/conversations/mutations");
  const task = await createTask(prompt());
  const { chatId } = await (await startTaskNow(task.id)).finished;
  assert.ok(chatId);
  await makeDue(task.id);
  const run = await claimDueTask();
  assert.equal(run?.id, task.id);
  await assert.rejects(deleteConversations([chatId]), { code: "CONFLICT" });
  assert.equal(await completeTask(task.id, { status: "succeeded", chatId }, new Date(), run!.runId), true);
  assert.equal(await deleteConversations([chatId]), 1);
  assert.equal((await listTasks())[0].lastStatus, "done");
  const notice = await db.appNotice.findFirstOrThrow({ where: { fingerprint: `task:${task.id}` } });
  assert.equal(notice.readAt, null);
  assert.equal(notice.href, "/tasks");
});

test("deleting a task conversation closes its outstanding approvals and retires the notice link", async t => {
  const { deleteConversations } = await import("@/lib/conversations/mutations");
  const { onSchedulerChange } = await import("@/lib/conversations/events");
  askFirst(t);
  const task = await createTask(prompt());
  const { chatId, status } = await (await startTaskNow(task.id)).finished;
  assert.equal(status, "waiting_approval");
  assert.ok(chatId);
  const changes: string[] = [];
  t.after(onSchedulerChange(source => changes.push(source)));
  await assert.rejects(deleteConversations([chatId, "missing"]));
  assert.deepEqual(changes, []);
  assert.equal((await listTasks())[0].lastStatus, "waiting_approval");
  assert.equal(await deleteConversations([chatId]), 1);
  assert.deepEqual(changes.sort(), ["notices", "tasks"]);
  const [job] = await listTasks();
  assert.equal(job.chatId, null);
  assert.equal(job.lastStatus, "approval_closed");
  assert.equal((await listScheduledRuns(task.id))[0].status, "approval_closed");
  const notice = await db.appNotice.findFirstOrThrow({ where: { fingerprint: `task:${task.id}` } });
  assert.ok(notice.readAt);
  assert.equal(notice.href, "/tasks");
  assert.deepEqual(await claimNoticesToAnnounce(), []);
});

test("answering a request after deleting its task settles the retained run and notice", async t => {
  askFirst(t);
  const task = await createTask(prompt());
  const { chatId, status } = await (await startTaskNow(task.id)).finished;
  assert.equal(status, "waiting_approval");
  assert.ok(chatId);
  const pending = await db.message.findFirstOrThrow({ where: { chatId, role: "assistant" } });
  const messageId = pending.clientMessageId ?? pending.id;
  await deleteTask(task.id);
  assert.equal((await listScheduledRuns())[0].status, "waiting_approval");
  const notice = () => db.appNotice.findFirstOrThrow({ where: { fingerprint: `task:${task.id}` } });
  assert.equal((await notice()).readAt, null);
  const declined = await declineRoute.POST(jsonRequest(`/api/conversations/${chatId}/messages/${messageId}/decline`, {}), { params: Promise.resolve({ id: chatId, messageId }) });
  assert.equal(declined.status, 200);
  assert.equal((await listScheduledRuns())[0].status, "approval_closed");
  assert.ok((await notice()).readAt);
});

test("a task stops saying it needs approval once the request is answered in its conversation", async (t) => {
  askFirst(t);
  const task = await createTask(prompt());
  await makeDue(task.id);
  const run = await runDueTask(new Date());
  t.mock.restoreAll();
  const chatId = run!.outcome.chatId!;
  const pending = await db.message.findFirstOrThrow({ where: { chatId, role: "assistant" } });
  const messageId = pending.clientMessageId ?? pending.id;
  // A delayed replan cannot decline a different request on the same reply.
  const outdated = await declineRoute.POST(jsonRequest(`/api/conversations/${chatId}/messages/${messageId}/decline`, { approvals: ["older-decision"] }), { params: Promise.resolve({ id: chatId, messageId }) });
  assert.equal(outdated.status, 409);
  assert.equal((await listScheduledRuns(task.id))[0].status, "waiting_approval");
  // Giving the request up in the conversation.
  const declined = await declineRoute.POST(jsonRequest(`/api/conversations/${chatId}/messages/${messageId}/decline`, {}), { params: Promise.resolve({ id: chatId, messageId }) });
  assert.equal(declined.status, 200, await declined.clone().text());
  assert.equal((await listTasks())[0].lastStatus, "approval_closed");
  assert.equal((await listScheduledRuns(task.id))[0].status, "approval_closed");
  const declinedMessage = await db.message.findUniqueOrThrow({ where: { id: pending.id } });
  assert.equal(decodePersistedAssistantToolMessage(declinedMessage.content)?.completion?.delivery, "blocked");
  assert.ok((await db.appNotice.findFirstOrThrow({ where: { fingerprint: `task:${task.id}` } })).readAt, "its notice is no longer outstanding");

  // Moving on with another message settles it too, the next time the list is read.
  askFirst(t);
  await makeDue(task.id);
  await runDueTask(new Date());
  t.mock.restoreAll();
  assert.equal((await listTasks())[0].lastStatus, "waiting_approval");
  await db.message.create({ data: { chatId, role: "user", content: "Never mind, carry on.", status: "success" } });
  assert.equal((await tasksRoute.GET(req("/api/tasks"))).status, 200);
  assert.equal((await listTasks())[0].lastStatus, "approval_closed");
  assert.ok((await listScheduledRuns(task.id)).every(run => run.status === "approval_closed"));
});

test("a new run settles a superseded approval without closing a new request or its notice", async (t) => {
  askFirst(t);
  const task = await createTask(prompt());
  const first = await startTaskNow(task.id);
  const { chatId, status } = await first.finished;
  assert.equal(status, "waiting_approval");
  assert.ok(chatId);
  const moveOn = () => db.message.create({ data: { chatId, role: "user", content: "Never mind.", status: "success" } });
  const history = (id: string) => db.scheduledRun.findUniqueOrThrow({ where: { id } });
  const notice = () => db.appNotice.findFirstOrThrow({ where: { fingerprint: `task:${task.id}` } });

  // Another invocation sees the same unanswered request and must not close it.
  const blocked = await startTaskNow(task.id);
  assert.equal((await blocked.finished).status, "waiting_approval");
  assert.equal((await history(first.task.runId)).status, "waiting_approval");

  // The user moves on without visiting the tasks page. The next run asks again.
  await moveOn();
  await makeDue(task.id);
  const next = await startDueTask(new Date());
  assert.ok(next);
  assert.equal((await next.finished).status, "waiting_approval");
  assert.equal((await tasksRoute.GET(req("/api/tasks"))).status, 200);
  assert.equal((await history(first.task.runId)).status, "approval_closed");
  assert.equal((await history(blocked.task.runId)).status, "approval_closed");
  assert.equal((await history(next.task.runId)).status, "waiting_approval");
  assert.equal((await listTasks())[0].lastStatus, "waiting_approval");
  assert.equal((await notice()).readAt, null);

  // A successful rerun before the next list refresh must also leave accurate history.
  await moveOn();
  t.mock.restoreAll();
  const last = await startTaskNow(task.id);
  assert.equal((await last.finished).status, "succeeded");
  assert.equal((await tasksRoute.GET(req("/api/tasks"))).status, 200);
  assert.equal((await history(next.task.runId)).status, "approval_closed");
  assert.equal((await history(last.task.runId)).status, "succeeded");
  assert.equal((await listTasks())[0].lastStatus, "done");
  assert.equal((await notice()).title, "task-finished");
  assert.equal((await notice()).readAt, null);
});

test("the tasks page reconciles an older approval after a later invocation was interrupted", async (t) => {
  askFirst(t);
  const task = await createTask(prompt());
  const first = await startTaskNow(task.id);
  const { chatId } = await first.finished;
  assert.ok(chatId);
  await makeDue(task.id);
  const interrupted = await claimDueTask();
  assert.ok(interrupted);
  await releaseInterruptedTasks();
  await db.message.create({ data: { chatId, role: "user", content: "Never mind.", status: "success" } });
  assert.equal((await tasksRoute.GET(req("/api/tasks"))).status, 200);
  const history = await listScheduledRuns(task.id);
  assert.equal(history.find(run => run.id === first.task.runId)?.status, "approval_closed");
  assert.equal(history.find(run => run.id === interrupted.runId)?.status, "interrupted");
  assert.equal((await listTasks())[0].lastStatus, "interrupted");
  const notice = await db.appNotice.findFirstOrThrow({ where: { fingerprint: `task:${task.id}` } });
  assert.equal(notice.title, "task-unverified");
  assert.equal(notice.readAt, null, "settling an earlier approval does not dismiss the interruption");
});

test("a poll closes a superseded approval without opening the tasks page or starting another run", async (t) => {
  askFirst(t);
  const task = await createTask(prompt({ enabled: false }));
  const first = await startTaskNow(task.id);
  const { chatId } = await first.finished;
  assert.ok(chatId);
  await db.message.create({ data: { chatId, role: "user", content: "Never mind.", status: "success" } });
  await startScheduler().tick();
  assert.equal((await listTasks())[0].lastStatus, "approval_closed");
  assert.deepEqual((await listScheduledRuns(task.id)).map(run => run.status), ["approval_closed"]);
  assert.equal((await claimNoticesToAnnounce()).length, 0);
});

test("a message sent from a page that missed a task's run is answered with that run in view", async (t) => {
  const task = await createTask(prompt());
  await makeDue(task.id);
  const first = await runDueTask(new Date());
  const chatId = first!.outcome.chatId!;
  const loaded = await db.message.findMany({ where: { chatId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  // The task runs again while the page still shows the first run.
  await db.message.create({ data: { chatId, role: "user", content: "Second run prompt", status: "success", createdAt: new Date(Date.now() + 1000) } });
  await db.message.create({ data: { chatId, role: "assistant", content: "WHAT THE SECOND RUN SAID", status: "success", createdAt: new Date(Date.now() + 2000) } });
  const prompts: string[] = [];
  const stream = languageModel.doStream;
  t.mock.method(languageModel, "doStream", async (options: Parameters<typeof stream>[0]) => { prompts.push(JSON.stringify(options.prompt)); return stream.call(languageModel, options); });
  const stale = loaded.map(row => ({ id: row.clientMessageId ?? row.id, role: row.role, parts: [{ type: "text", text: row.content }] }));
  const response = await chatRoute.POST(new NextRequest("http://localhost/api/chat", { method: "POST", headers: { host: "localhost", cookie, "content-type": "application/json" },
    body: JSON.stringify({ chatId, messages: [...stale, { id: "from-the-stale-page", role: "user", parts: [{ type: "text", text: "What did it say just now?" }] }] }) }));
  assert.equal(response.status, 200, await response.clone().text());
  await response.text();
  assert.match(prompts[0], /WHAT THE SECOND RUN SAID/);
  assert.ok(prompts[0].indexOf("WHAT THE SECOND RUN SAID") < prompts[0].indexOf("What did it say just now?"), "in order, before the new message");
  // The conversation says a task writes into it, so an open page knows to look.
  assert.equal((await (await conversationRoute.GET(req(`/api/conversations/${chatId}`), context(chatId))).json()).data.task?.id, task.id);
});

test("a late run says when it was due and counts the times it stands in for", async (t) => {
  const prompts: string[] = [];
  const stream = languageModel.doStream;
  t.mock.method(languageModel, "doStream", async (options: Parameters<typeof stream>[0]) => { prompts.push(JSON.stringify(options.prompt)); return stream.call(languageModel, options); });
  const task = await createTask(prompt({ cron: "0 * * * *" }));
  const due = new Date(Date.now() - 3 * HOUR);
  await db.scheduledJob.update({ where: { id: task.id }, data: { nextRunAt: due } });
  assert.equal((await runDueTask(new Date()))?.outcome.status, "succeeded");
  assert.match(prompts[0], /was due at .* and is starting about 1[78]\d minutes late/);
  assert.match(prompts[0], /later scheduled time\(s\) of this task also passed/);
  const [run] = await listScheduledRuns(task.id);
  assert.equal(run.scheduledFor, due.toISOString());
  assert.equal(run.late, true);
  assert.ok(run.missedCount >= 2 && run.missedCount <= 3, `the hours in between are counted (${run.missedCount})`);
  // The note is reference data for the model, not part of the conversation.
  assert.equal(await db.message.count({ where: { content: { contains: "starting about" } } }), 0);
  // On time, nothing is said.
  prompts.length = 0;
  await db.scheduledJob.update({ where: { id: task.id }, data: { nextRunAt: new Date(Date.now() - 60_000) } });
  await runDueTask(new Date());
  // The first run keeps its note as it was sent; the new message carries none.
  const latest = (JSON.parse(prompts[0]) as Array<{ role: string; content: unknown }>).filter(message => message.role === "user").at(-1);
  assert.doesNotMatch(JSON.stringify(latest), /starting about/);
});

test("a task set not to catch up records a late time as missed and waits for the next", async () => {
  const task = await createTask(prompt({ catchUp: false }));
  assert.equal(task.catchUp, false);
  await makeDue(task.id);
  const run = await runDueTask(new Date());
  assert.equal(run?.outcome.status, "missed");
  assert.equal(await db.message.count(), 0, "nothing was sent");
  const [row] = await listTasks();
  assert.equal(row.lastStatus, "missed"); assert.equal(row.enabled, true);
  assert.ok(new Date(row.nextRunAt) > new Date());
  assert.equal((await listScheduledRuns(task.id))[0].status, "missed");
  assert.equal((await db.appNotice.findFirstOrThrow({ where: { fingerprint: `task:${task.id}` } })).title, "task-missed");
  // A run on time still goes.
  await db.scheduledJob.update({ where: { id: task.id }, data: { nextRunAt: new Date(Date.now() - 60_000) } });
  assert.equal((await runDueTask(new Date()))?.outcome.status, "succeeded");
  assert.equal((await updateTask(task.id, { catchUp: true }))?.catchUp, true);
});

test("a task made from a template is worded in the interface language each time it runs, until rewritten", async (t) => {
  const zh = (key: string) => (zhCN as Record<string, string>)[key], en = (key: string) => (enUS as Record<string, string>)[key];
  const prompts: string[] = [];
  const stream = languageModel.doStream;
  t.mock.method(languageModel, "doStream", async (options: Parameters<typeof stream>[0]) => { prompts.push(JSON.stringify(options.prompt)); return stream.call(languageModel, options); });
  const latestUser = () => JSON.stringify((JSON.parse(prompts.at(-1)!) as Array<{ role: string }>).filter(message => message.role === "user").at(-1));
  await db.interfacePreference.deleteMany({});
  const brief = await createTask({ kind: "prompt", template: "dailyBrief", title: "", enabled: true, cron: "0 9 * * *", timeZone: "UTC" });
  assert.deepEqual([brief.template, brief.title, brief.prompt], ["dailyBrief", "", null], "nothing of the wording is stored");

  assert.equal((await localeRoute.PUT(putJson("/api/interface-locale", { locale: "en-US" }))).status, 200);
  await makeDue(brief.id);
  await runDueTask(new Date());
  assert.ok(latestUser().includes(en("tasks.template.dailyBrief.prompt").slice(0, 40)), "worded in English");
  assert.equal((await db.chat.findUniqueOrThrow({ where: { id: (await listTasks())[0].chatId! } })).title, en("tasks.template.dailyBrief.title"));
  assert.equal((await listScheduledRuns(brief.id))[0].title, en("tasks.template.dailyBrief.title"));

  assert.equal((await localeRoute.PUT(putJson("/api/interface-locale", { locale: "zh-CN" }))).status, 200);
  await makeDue(brief.id);
  await runDueTask(new Date());
  assert.ok(latestUser().includes(zh("tasks.template.dailyBrief.prompt").slice(0, 20)), "the same task, now worded in Chinese");
  assert.equal((await listScheduledRuns(brief.id))[0].title, zh("tasks.template.dailyBrief.title"));

  // Rewritten, it stays as written; handed back, it follows the template again.
  await updateTask(brief.id, { prompt: "只看文档变化。" });
  await makeDue(brief.id);
  await runDueTask(new Date());
  assert.match(latestUser(), /只看文档变化/);
  assert.equal((await updateTask(brief.id, { prompt: null }))?.prompt, null);
  assert.equal((await localeRoute.PUT(putJson("/api/interface-locale", { locale: "fr-FR" }))).status, 400);
});

test("only a task made from a template can leave its name or prompt to it", async () => {
  await assert.rejects(createTask({ kind: "prompt", title: "", prompt: "Do it.", enabled: true, cron: "0 9 * * *", timeZone: "UTC" }), /needs a name/);
  await assert.rejects(createTask({ kind: "prompt", title: "No prompt", enabled: true, cron: "0 9 * * *", timeZone: "UTC" }), /needs a prompt/);
  await assert.rejects(createTask({ kind: "scheduledBackup", template: "dailyBrief", title: "x", cron: "0 9 * * *", timeZone: "UTC" }), /wording template/);
  const own = await createTask(prompt());
  await assert.rejects(updateTask(own.id, { title: "" }), /needs a name/);
  await assert.rejects(updateTask(own.id, { prompt: null }), /needs a prompt/);
});

test("without a language chosen in the app, the one the desktop passed at start is used", async () => {
  const { interfaceLocale } = await import("@/lib/scheduler/task-wording");
  await db.interfacePreference.deleteMany({});
  process.env.RIA_INTERFACE_LOCALE = "en-US";
  try {
    assert.equal(await interfaceLocale(), "en-US");
    await db.interfacePreference.create({ data: { id: "local", locale: "zh-CN" } });
    assert.equal(await interfaceLocale(), "zh-CN", "a language chosen in the app wins");
  } finally { delete process.env.RIA_INTERFACE_LOCALE; await db.interfacePreference.deleteMany({}); }
});

test("scheduled runs exclude interactive questions and external file access independently of memory", async (t) => {
  const offered: string[][] = [];
  const stream = languageModel.doStream;
  t.mock.method(languageModel, "doStream", async (options: Parameters<typeof stream>[0]) => {
    offered.push((options.tools ?? []).map(tool => tool.name).sort());
    return stream.call(languageModel, options);
  });
  // A conversation the user starts with no template: the general assistant.
  const general = await db.chat.create({ data: { title: "General" } });
  const response = await chatRoute.POST(new NextRequest("http://localhost/api/chat", { method: "POST", headers: { host: "localhost", cookie, "content-type": "application/json" },
    body: JSON.stringify({ chatId: general.id, messages: [{ id: "general-question", role: "user", parts: [{ type: "text", text: "Hello" }] }] }) }));
  assert.equal(response.status, 200, await response.clone().text());
  await response.text();
  const task = await createTask(prompt());
  await makeDue(task.id);
  const run = await runDueTask(new Date());
  const taskChat = await db.chat.findUniqueOrThrow({ where: { id: run!.outcome.chatId! } });
  // The same template (none), so the same whole library, and the same folder (none until the user picks one).
  assert.deepEqual([taskChat.assistantConfig, taskChat.workspaceGrantId], [general.assistantConfig, general.workspaceGrantId]);
  const [generalTools, taskTools] = offered;
  assert.ok(generalTools.includes("createTask") && generalTools.includes("extractMemory"));
  // External files require a live user's request even when memory is enabled.
  const interactive = ["askUser", "findExternalProjectFiles", "readExternalProjectFile",
    "editExternalProjectFile", "organizeExternalProjectFile"];
  for (const tool of interactive) assert.ok(generalTools.includes(tool), tool);
  const scheduled = generalTools.filter(name => !interactive.includes(name));
  assert.deepEqual(taskTools, scheduled.filter(name => name !== "extractMemory"));
  await updateTask(task.id, { usesMemory: true });
  await makeDue(task.id);
  await runDueTask(new Date());
  assert.deepEqual(offered[2], scheduled);
});

// --- what a task decides for its conversation ---------------------------------

const TASK_MODEL = { providerId: "openrouter", modelId: "deepseek/deepseek-v4-pro" };
const chatPost = (chatId: string, text: string, model?: { providerId: string; modelId: string }) => chatRoute.POST(new NextRequest("http://localhost/api/chat", {
  method: "POST", headers: { host: "localhost", cookie, "content-type": "application/json" },
  body: JSON.stringify({ chatId, ...(model ? { model } : {}), messages: [{ id: `typed-${text.replace(/\W/g, "")}`, role: "user", parts: [{ type: "text", text }] }] }),
}));
const typedModel = async (chatId: string, text: string) => {
  const response = await chatPost(chatId, text);
  assert.equal(response.status, 200, await response.clone().text());
  await response.text();
  return response.headers.get("x-model-id");
};

test("a task's model decides every turn in its conversation, run or typed, and the default chat model stands in without one", async () => {
  const { CHAT_MODEL_REF } = await import("../helpers/model-library");
  const { parseChatRequest } = await import("@/lib/chat/request");
  // What a run sends: the conversation and the prompt, with no model named.
  const runRequest = (chatId: string) => parseChatRequest({ chatId, messages: [{ id: "run-prompt", role: "user", parts: [{ type: "text", text: "Write the morning note." }] }] });
  const task = await createTask(prompt({ model: TASK_MODEL }));
  assert.deepEqual(task.model, TASK_MODEL);
  await makeDue(task.id);
  const run = await runDueTask(new Date());
  assert.equal(run?.outcome.status, "succeeded");
  const chatId = run!.outcome.chatId!;
  assert.deepEqual((await runRequest(chatId)).modelRef, TASK_MODEL);
  // A message typed into the task's conversation names no model and still uses the task's.
  assert.equal(await typedModel(chatId, "And tomorrow?"), TASK_MODEL.modelId);
  // A page that names another model is told the model belongs to the task.
  const other = await chatPost(chatId, "Use another", CHAT_MODEL_REF);
  assert.equal(other.status, 400);
  assert.match(await other.text(), /uses the task's model/);
  // A template applied before this version no longer decides it either.
  await db.chat.update({ where: { id: chatId }, data: { assistantConfig: { templateId: "builtin_writing", templateRevision: 1, name: "Writing", model: CHAT_MODEL_REF, tools: [] } } });
  assert.deepEqual((await runRequest(chatId)).modelRef, TASK_MODEL);
  assert.equal((await runRequest(chatId)).assistant, null);
  await db.chat.update({ where: { id: chatId }, data: { assistantConfig: Prisma.DbNull } });
  // Handed back to the default, both follow the default chat model.
  assert.equal((await updateTask(task.id, { model: null }))?.model, null);
  assert.deepEqual((await runRequest(chatId)).modelRef, CHAT_MODEL_REF);
  assert.equal(await typedModel(chatId, "And now?"), CHAT_MODEL_REF.modelId);
});

test("a task's model must be one added for chat, and a built-in action takes no model or folder", async () => {
  await assert.rejects(createTask(prompt({ model: { providerId: "openrouter", modelId: "not/added" } })), /added for chat/);
  await assert.rejects(createTask(prompt({ model: { providerId: "openrouter", modelId: "google/gemini-2.5-flash-image" } })), /added for chat/, "an image model is not a chat model");
  await assert.rejects(createTask(daily({ model: TASK_MODEL })), /uses no model/);
  const grant = await db.directoryGrant.create({ data: { label: "Notes", path: "fixture/notes", realPath: "fixture/task-notes" } });
  try {
    await assert.rejects(createTask(daily({ workspaceGrantId: grant.id })), /uses no folder/);
    await assert.rejects(createTask(prompt({ workspaceGrantId: "not-a-grant" })), /尚未授权/);
  } finally { await db.directoryGrant.delete({ where: { id: grant.id } }); }
});

test("a task's conversation works in the task's folder and takes no assistant template", async () => {
  const { conversationWorkspace } = await import("@/lib/local-files/workspace");
  const { updateConversation } = await import("@/lib/conversations/mutations");
  const grant = await db.directoryGrant.create({ data: { label: "Notes", path: "fixture/notes", realPath: "fixture/task-folder" } });
  try {
    const task = await createTask(prompt({ workspaceGrantId: grant.id }));
    await makeDue(task.id);
    const chatId = (await runDueTask(new Date()))!.outcome.chatId!;
    // The first run already works in the folder the task chose.
    assert.equal((await conversationWorkspace(chatId))?.id, grant.id);
    assert.equal((await db.chat.findUniqueOrThrow({ where: { id: chatId } })).workspaceGrantId, null, "the folder is kept on the task alone");
    const summary = await (await conversationRoute.GET(req(`/api/conversations/${chatId}`), context(chatId))).json();
    assert.deepEqual([summary.data.task?.id, summary.data.workspaceGrantId, summary.data.assistantConfig], [task.id, grant.id, null]);
    // The conversation's own controls do not change what belongs to the task.
    await assert.rejects(updateConversation(chatId, { assistantTemplateId: "builtin_writing" }), /general assistant/);
    await assert.rejects(updateConversation(chatId, { workspaceGrantId: null }), /task's folder/);
    // Changed on the task, the folder follows; cleared, there is none.
    await updateTask(task.id, { workspaceGrantId: null });
    assert.equal(await conversationWorkspace(chatId), null);
    // Once the task is gone the conversation is an ordinary one again.
    await deleteTask(task.id);
    const ordinary = await updateConversation(chatId, { workspaceGrantId: grant.id });
    assert.deepEqual([ordinary.task, ordinary.workspaceGrantId], [null, grant.id]);
  } finally { await db.chat.updateMany({ data: { workspaceGrantId: null } }); await db.directoryGrant.delete({ where: { id: grant.id } }); }
});

test("saving a task with its schedule unchanged leaves what it owes alone", async () => {
  const task = await createTask(daily());
  await makeDue(task.id);
  const due = (await db.scheduledJob.findUniqueOrThrow({ where: { id: task.id } })).nextRunAt.toISOString();
  // The form sends the whole task back, schedule included, when only the name changed.
  const renamed = await updateTask(task.id, { title: "Renamed", cron: "0 9 * * *", timeZone: "UTC" });
  assert.equal(renamed?.nextRunAt, due, "an overdue run is still owed");
  const zoned = await updateTask(task.id, { timeZone: "Asia/Shanghai" });
  assert.notEqual(zoned?.nextRunAt, due, "a new time zone moves a repeating task");
  const runAt = new Date(Date.now() + 2 * HOUR).toISOString();
  const once = await updateTask(task.id, { runAt });
  const again = await updateTask(task.id, { title: "Once", runAt });
  assert.equal(again?.nextRunAt, once?.nextRunAt);
});

// --- what else a task decides for its runs ------------------------------------

test("a task with neither a repeat nor a time runs only when started by hand", async () => {
  const task = await createTask(prompt({ cron: null }));
  assert.equal(task.nextRunAt, null);
  assert.equal(await claimDueTask(new Date(Date.now() + 365 * 24 * HOUR)), null, "never due, however far ahead");
  const run = await (await startTaskNow(task.id)).finished;
  assert.equal(run.status, "succeeded");
  const after = (await listTasks())[0];
  assert.deepEqual([after.nextRunAt, after.cron], [null, null], "running it by hand owes nothing afterwards");
  // A repeating task can become one run by hand, and back.
  const repeating = await createTask(prompt({ title: "Repeating" }));
  assert.equal((await updateTask(repeating.id, { cron: null, runAt: null }))?.nextRunAt, null);
  assert.ok((await updateTask(repeating.id, { cron: "0 9 * * *" }))?.nextRunAt);
  // A built-in action may run only by hand too.
  assert.equal((await createTask(daily({ cron: null }))).nextRunAt, null);
});

test("a task's memory switch is what its conversation uses, and turning it on reads nothing said while it was off", async () => {
  const { parseChatRequest } = await import("@/lib/chat/request");
  const task = await createTask(prompt());
  assert.equal(task.usesMemory, false);
  await makeDue(task.id);
  const chatId = (await runDueTask(new Date()))!.outcome.chatId!;
  const request = () => parseChatRequest({ chatId, messages: [{ id: "memory-check", role: "user", parts: [{ type: "text", text: "Hi" }] }] });
  assert.equal((await request()).conversationPolicy?.ephemeral, true);
  await db.chat.update({ where: { id: chatId }, data: { ephemeral: false } });
  assert.equal((await request()).conversationPolicy?.ephemeral, true, "the conversation's own switch does not decide it");
  const before = Date.now();
  await updateTask(task.id, { usesMemory: true });
  assert.equal((await request()).conversationPolicy?.ephemeral, false);
  assert.ok((await db.chat.findUniqueOrThrow({ where: { id: chatId } })).memoryResumedAt!.getTime() >= before - 1000);
});

test("deleting a task keeps its latest memory choice even if the conversation started with the opposite setting", async () => {
  for (const usesMemory of [true, false]) {
    const task = await createTask(prompt({ usesMemory }));
    const chatId = (await (await startTaskNow(task.id)).finished).chatId!;
    await updateTask(task.id, { usesMemory: !usesMemory });
    await deleteTask(task.id);
    const chat = await db.chat.findUniqueOrThrow({ where: { id: chatId } });
    assert.equal(chat.ephemeral, usesMemory);
    if (!usesMemory) assert.ok(chat.memoryResumedAt);
  }
});

test("a task's effort decides how hard its turns reason, and without one the app's setting stands", async () => {
  const { parseChatRequest } = await import("@/lib/chat/request");
  const task = await createTask(prompt());
  await makeDue(task.id);
  const chatId = (await runDueTask(new Date()))!.outcome.chatId!;
  const reasoning = async () => (await parseChatRequest({ chatId, messages: [{ id: "effort-check", role: "user", parts: [{ type: "text", text: "Hi" }] }] })).reasoning;
  assert.deepEqual(await reasoning(), { enabled: true, effort: null });
  await updateTask(task.id, { reasoningEffort: "off" });
  assert.deepEqual(await reasoning(), { enabled: false, effort: null });
  await updateTask(task.id, { reasoningEffort: "high" });
  assert.deepEqual(await reasoning(), { enabled: true, effort: "high" });
});

test("a task's notification choice decides what reaches the screen; the notice in the app is raised either way", async () => {
  const important = await createTask(prompt({ notify: "important" }));
  await makeDue(important.id);
  await runDueTask(new Date());
  assert.equal(await db.appNotice.count({ where: { fingerprint: `task:${important.id}` } }), 1);
  assert.deepEqual(await claimNoticesToAnnounce(), [], "a run that simply finished is not important");
  providerState.streamError = true;
  await makeDue(important.id);
  await runDueTask(new Date());
  assert.equal((await claimNoticesToAnnounce()).length, 1, "a failure is");
  providerState.streamError = false;
  const quiet = await createTask(prompt({ title: "Quiet", notify: "off" }));
  providerState.streamError = true;
  await makeDue(quiet.id);
  await runDueTask(new Date());
  providerState.streamError = false;
  assert.equal(await db.appNotice.count({ where: { fingerprint: `task:${quiet.id}`, readAt: null } }), 1);
  assert.deepEqual(await claimNoticesToAnnounce(), []);
});

test("a built-in action takes none of the settings that belong to a conversation", async () => {
  for (const setting of [{ approvalRule: "full" }, { usesMemory: true }, { notify: "off" }, { reasoningEffort: "high" }]) {
    await assert.rejects(createTask(daily(setting)), /no conversation/);
  }
  const reminder = await createTask(daily());
  await assert.rejects(updateTask(reminder.id, { approvalRule: "acceptEdits" }), /no conversation/);
  assert.equal((await updateTask(reminder.id, { approvalRule: "ask" }))?.approvalRule, "ask", "the default is no setting at all");
});
