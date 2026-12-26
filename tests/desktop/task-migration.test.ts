import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const { runDesktopMigrations } = require("../../electron-dist/migrations.js");
const migrationsDirectory = resolve("src/db/migrations");
/** The last version that still kept to-dos; the one after it folds them into tasks. */
const LAST_TODO_MIGRATION = "20261105160000_memory_resumed";

test("an upgrade preserves the evidence for recovering legacy tasks without assuming a schedule was replaced", () => {
  const root = mkdtempSync(join(tmpdir(), "ria-task-upgrade-"));
  const databaseFile = join(root, "app.db");
  const options = { databaseFile, migrationsDirectory, backupsDirectory: join(root, "backups"), logger: { info() {}, warn() {}, error() {} } };
  try {
    runDesktopMigrations({ ...options, upToMigration: "20261226100000_repair_entry_vectors" });
    const before = new DatabaseSync(databaseFile);
    try {
      const job = before.prepare(`INSERT INTO scheduled_jobs (id,kind,timeZone,lastStatus,nextRunAt,lastRunAt,updatedAt)
        VALUES (?,'prompt','UTC',?,?,1000,1000)`);
      const run = before.prepare(`INSERT INTO scheduled_runs (id,jobId,kind,trigger,requestId,startedAt,scheduledFor)
        VALUES (?,?,'prompt',?,?,1000,?)`);
      job.run("idle", "done", 900);
      job.run("orphan", "running", 900);
      for (const [id, time, due] of [["early", 1100, null], ["manual", 900, null], ["due", 900, 900], ["edited", 900, 800]] as const) {
        job.run(id, "running", time);
        run.run(id, id, due === null ? "manual" : "scheduled", id, due);
      }
    } finally { before.close(); }
    const upgrade = runDesktopMigrations(options);
    assert.ok(upgrade.applied.includes("20261226110000_scheduled_claim_time"));
    assert.ok(upgrade.backupFile);
    const after = new DatabaseSync(databaseFile);
    try {
      const rows = after.prepare(`SELECT j.id,j.scheduleClaimed,j.nextRunAt,j.lastRunAt,r.scheduledFor
        FROM scheduled_jobs j LEFT JOIN scheduled_runs r ON r.jobId=j.id`).all();
      assert.deepEqual(Object.fromEntries(rows.map(row => [row.id, [row.scheduleClaimed, row.nextRunAt, row.lastRunAt, row.scheduledFor]])), {
        idle: [null, 900, 1000, null], orphan: [null, 900, 1000, null], early: [null, 1100, 1000, null],
        manual: [null, 900, 1000, null], due: [null, 900, 1000, 900], edited: [null, 900, 1000, 800],
      });
      assert.equal(after.prepare("SELECT COUNT(*) AS n FROM scheduled_runs").get()?.n, 4);
    } finally { after.close(); }
    assert.deepEqual(runDesktopMigrations(options).applied, []);
  } finally {
    if (resolve(dirname(root)) !== resolve(tmpdir()) || !root.startsWith(join(tmpdir(), "ria-task-upgrade-"))) throw new Error("Unexpected test directory");
    rmSync(root, { recursive: true, force: true });
  }
});

test("task reminder migration retains legacy dates and defaults to no notifications or recurrence", () => {
  const root = mkdtempSync(join(tmpdir(), "ria-task-upgrade-"));
  const databaseFile = join(root, "app.db");
  const migration = "20260831090000_task_reminders";
  const options = { databaseFile, migrationsDirectory, backupsDirectory: join(root, "backups"), logger: { info() {}, warn() {}, error() {} }, upToMigration: LAST_TODO_MIGRATION };
  try {
    const before = new DatabaseSync(databaseFile);
    try {
      before.exec("CREATE TABLE desktop_migrations (name TEXT PRIMARY KEY, appliedAt DATETIME DEFAULT CURRENT_TIMESTAMP)");
      for (const directory of readdirSync(migrationsDirectory, { withFileTypes: true }).filter(entry => entry.isDirectory() && entry.name < migration).sort((a, b) => a.name.localeCompare(b.name))) {
        before.exec(readFileSync(join(migrationsDirectory, directory.name, "migration.sql"), "utf8"));
        before.prepare("INSERT INTO desktop_migrations (name) VALUES (?)").run(directory.name);
      }
      before.exec("INSERT INTO users (id,email,updatedAt) VALUES ('owner','task-migration@example.invalid',CURRENT_TIMESTAMP)");
      before.prepare("INSERT INTO tasks (id,userId,title,dueDate,updatedAt) VALUES ('task','owner','Legacy task',?,CURRENT_TIMESTAMP)").run(1788048000000);
    } finally { before.close(); }
    const applied = runDesktopMigrations(options);
    assert.deepEqual(applied.applied, readdirSync(migrationsDirectory, { withFileTypes: true }).filter(entry => entry.isDirectory() && entry.name >= migration && entry.name <= LAST_TODO_MIGRATION).map(entry => entry.name).sort());
    assert.ok(applied.backupFile);
    const backup = new DatabaseSync(applied.backupFile, { readOnly: true });
    try {
      assert.equal(backup.prepare("SELECT title FROM tasks").get().title, "Legacy task");
      assert.equal(backup.prepare("PRAGMA table_info(tasks)").all().some(column => column.name === "timeZone"), false);
    } finally { backup.close(); }
    const upgraded = new DatabaseSync(databaseFile);
    try {
      assert.deepEqual({ ...upgraded.prepare("SELECT dueDate,timeZone,reminderEnabled,remindedAt,repeatRule,repeatGenerated FROM tasks").get() }, {
        dueDate: 1788048000000, timeZone: "UTC", reminderEnabled: 0, remindedAt: null, repeatRule: "none", repeatGenerated: 0,
      });
      upgraded.exec("UPDATE tasks SET reminderEnabled=1, remindedAt=1788134400000, repeatGenerated=1");
    } finally { upgraded.close(); }
    assert.deepEqual(runDesktopMigrations(options).applied, []);
    const reopened = new DatabaseSync(databaseFile);
    try {
      assert.deepEqual({ ...reopened.prepare("SELECT reminderEnabled,remindedAt,repeatGenerated FROM tasks").get() }, { reminderEnabled: 1, remindedAt: 1788134400000, repeatGenerated: 1 });
    } finally { reopened.close(); }
  } finally {
    if (resolve(dirname(root)) !== resolve(tmpdir()) || !root.startsWith(join(tmpdir(), "ria-task-upgrade-"))) throw new Error("Unexpected test directory");
    rmSync(root, { recursive: true, force: true });
  }
});
