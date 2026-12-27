import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { createTempDirectory } from "../helpers/temp-directory";

const require = createRequire(import.meta.url);
const { runDesktopMigrations } = require("../../electron-dist/migrations.js");

function fixture(t: TestContext) {
  const { root, remove } = createTempDirectory("ria-initialize-database-");
  t.after(remove);
  const databaseFile = join(root, "app.db");
  const migrationsDirectory = join(root, "migrations");
  const backupsDirectory = join(root, "backups");
  const reported: string[] = [];
  const logger = { info(_message: string, data: { migrationName?: string }) {
    if (data?.migrationName) reported.push(data.migrationName);
  }, warn() {}, error() {} };
  function migration(name: string, sql: string) {
    const directory = join(migrationsDirectory, name);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "migration.sql"), sql);
  }
  function inspect(file = databaseFile) {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const chats = db.prepare("SELECT name FROM sqlite_master WHERE name = 'chats'").get();
      return {
        ledger: db.prepare("SELECT name FROM desktop_migrations ORDER BY name").all().map(row => row.name),
        titles: chats ? db.prepare("SELECT title FROM chats ORDER BY id").all().map(row => row.title) : null,
        violations: db.prepare("PRAGMA foreign_key_check").all(),
      };
    } finally { db.close(); }
  }
  migration("01_create", "CREATE TABLE chats (id INTEGER PRIMARY KEY, title TEXT); INSERT INTO chats VALUES (1, 'original');");
  const run = () => runDesktopMigrations({ databaseFile, migrationsDirectory, backupsDirectory, logger });
  return { run, migration, inspect, backupsDirectory, reported };
}

test("a failed first launch leaves no partial schema, successful ledger entries or empty-workspace backup", t => {
  const db = fixture(t);
  db.migration("02_fill", "INSERT INTO chats VALUES (2, 'second');");
  db.migration("03_fail", "INSERT INTO missing VALUES (1);");
  assert.throws(db.run, /no such table/);
  assert.deepEqual(db.inspect(), { ledger: [], titles: null, violations: [] });
  assert.deepEqual(db.reported, []);
  assert.equal(existsSync(db.backupsDirectory), false);
  db.migration("03_fail", "INSERT INTO chats VALUES (3, 'third');");
  const initialized = db.run();
  assert.equal(initialized.backupFile, null);
  assert.deepEqual(initialized.applied, ["01_create", "02_fill", "03_fail"]);
  assert.deepEqual(db.reported, initialized.applied);
  assert.deepEqual(db.inspect(), { ledger: initialized.applied, titles: ["original", "second", "third"], violations: [] });
  assert.deepEqual(db.run(), { applied: [], backupFile: null });
});

test("a foreign key violation rolls back the offending upgrade before it reaches the ledger", t => {
  const db = fixture(t);
  db.run();
  db.migration("02_edit", "UPDATE chats SET title = 'upgraded';");
  db.migration("03_links", "CREATE TABLE links (chat INTEGER REFERENCES chats(id)); INSERT INTO links VALUES (999);");
  assert.throws(db.run, /foreign key violation/);
  assert.deepEqual(db.inspect(), { ledger: ["01_create", "02_edit"], titles: ["upgraded"], violations: [] });
  const backups = readdirSync(db.backupsDirectory);
  assert.equal(backups.length, 1);
  assert.deepEqual(db.inspect(join(db.backupsDirectory, backups[0])), { ledger: ["01_create"], titles: ["original"], violations: [] });
  db.migration("03_links", "CREATE TABLE links (chat INTEGER REFERENCES chats(id)); INSERT INTO links VALUES (1);");
  assert.deepEqual(db.run().applied, ["03_links"]);
  assert.deepEqual(db.inspect().violations, []);
});
