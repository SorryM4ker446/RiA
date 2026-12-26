import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const { runDesktopMigrations } = require("../../electron-dist/migrations.js");

test("old sub-agent reports survive the upgrade without acquiring a scope or a parent", () => {
  const root = mkdtempSync(join(tmpdir(), "ria-subagent-upgrade-"));
  try {
    const databaseFile = join(root, "app.db"), migrationsDirectory = resolve("src/db/migrations");
    const migration = "20261212100000_subagent_followups";
    const before = new DatabaseSync(databaseFile);
    try {
      before.exec("CREATE TABLE desktop_migrations (name TEXT PRIMARY KEY, appliedAt DATETIME DEFAULT CURRENT_TIMESTAMP)");
      const old = readdirSync(migrationsDirectory, { withFileTypes: true }).filter(entry => entry.isDirectory() && entry.name < migration);
      for (const name of old.map(entry => entry.name).sort()) {
        before.exec(readFileSync(join(migrationsDirectory, name, "migration.sql"), "utf8"));
        before.prepare("INSERT INTO desktop_migrations (name) VALUES (?)").run(name);
      }
      before.exec("INSERT INTO chats (id,title,updatedAt) VALUES ('old','Earlier chat',CURRENT_TIMESTAMP)");
      before.exec("INSERT INTO subagent_runs (id,chatId,toolCallId,title,task,status,report,delivered) VALUES ('sa_01','old','call','Review','Read','done','Reviewed',1)");
    } finally { before.close(); }
    const options = { databaseFile, migrationsDirectory, backupsDirectory: join(root, "backups"), logger: { info() {}, warn() {}, error() {} } };
    const result = runDesktopMigrations(options);
    assert.ok(result.backupFile);
    assert.ok(result.applied.includes(migration));
    assert.ok(result.applied.includes("20261226090000_subagent_context"));
    assert.deepEqual(runDesktopMigrations(options).applied, []);
    const current = new DatabaseSync(databaseFile);
    try {
      assert.deepEqual({ ...current.prepare("SELECT report, delivered, scopeHash, previousId, scheduled, contextInfo FROM subagent_runs WHERE id='sa_01'").get() },
        { report: "Reviewed", delivered: 1, scopeHash: null, previousId: null, scheduled: null, contextInfo: null });
      assert.deepEqual(current.prepare("PRAGMA foreign_key_check").all(), []);
    } finally { current.close(); }
  } finally {
    if (resolve(dirname(root)) !== resolve(tmpdir()) || !basename(root).startsWith("ria-subagent-upgrade-")) throw new Error("Unexpected upgrade directory");
    rmSync(root, { recursive: true, force: true });
  }
});
