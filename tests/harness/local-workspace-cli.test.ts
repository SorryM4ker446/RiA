import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { createTempDirectory } from "../helpers/temp-directory";

function workspace(t: TestContext) {
  const { root, remove } = createTempDirectory("ria-workspace-cli-");
  t.after(remove);
  const database = join(root, "个人 工作区.db");
  const media = join(root, "媒体");
  const backups = join(root, "备份");
  const env = {
    ...process.env, APP_RUNTIME: "test", LOCAL_DATABASE_FILE: database, LOCAL_MEDIA_DIRECTORY: media,
    LOCAL_BACKUPS_DIRECTORY: backups, LOCAL_WORKSPACE_OWNER: "", LOCAL_ACCESS_TOKEN: "", DATABASE_URL: "",
  };
  function run(script: string, status: number, ...args: string[]) {
    const result = spawnSync(process.execPath, [
      "--import", "./tests/helpers/register-typescript.ts", `scripts/${script}.mjs`, ...args,
    ], { env, encoding: "utf8", windowsHide: true });
    assert.equal(result.status, status, result.stderr);
    return result;
  }
  return { root, database, media, backups, env, run };
}

function isolatedLauncher(root: string) {
  const launcher = join(root, "scripts/run-with-local-db.mjs");
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "electron"));
  copyFileSync("scripts/run-with-local-db.mjs", launcher);
  copyFileSync("electron/data-paths.ts", join(root, "electron/data-paths.ts"));
  return launcher;
}

test("the launcher opens the same runtime database as workspace preparation without touching another profile", t => {
  const { root, env } = workspace(t);
  const launcher = isolatedLauncher(root);
  const profile = join(root, "profile");
  const moved = join(root, "desktop data");
  for (const [runtime, directory, override] of [
    ["test", join(root, ".desktop-data", "test", "local-workspace"), moved],
    ["desktop", moved, moved],
    ["desktop", join(root, " desktop data"), " desktop data"],
    ["desktop", join(profile, "data"), ""],
  ]) {
    const database = join(directory, "app.db");
    const result = spawnSync(process.execPath, [launcher, "node", "-e",
      'const e = process.env; if (e.DATABASE_URL !== "file:" + process.argv[1].replaceAll("\\\\", "/")) process.exit(7);',
      database], {
      cwd: root,
      env: { ...env, APP_RUNTIME: runtime, DESKTOP_USER_DATA_DIR: profile, DESKTOP_DATA_DIR: override, LOCAL_DATABASE_FILE: "",
        LOCAL_MEDIA_DIRECTORY: "", MEDIA_DIRECTORY: "", LOCAL_BACKUPS_DIRECTORY: "" },
      encoding: "utf8", windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(database), true);
    if (override) assert.equal(existsSync(join(profile, "data")), false);
    assert.equal(existsSync(join(root, ".desktop-data", "dev")), false);
  }
});

test("a custom database keeps account selection, snapshots and media in its own workspace", t => {
  const { root, database, env, run } = workspace(t);
  const desktop = join(root, "unselected");
  Object.assign(env, { APP_RUNTIME: "desktop", DESKTOP_DATA_DIR: desktop, LOCAL_BACKUPS_DIRECTORY: "", LOCAL_MEDIA_DIRECTORY: "", MEDIA_DIRECTORY: "" });
  const db = new DatabaseSync(database);
  try {
    db.exec("CREATE TABLE users (id TEXT, email TEXT, name TEXT, createdAt TEXT); INSERT INTO users (id) VALUES ('a'), ('b')");
  } finally { db.close(); }
  const backups = join(root, "backups");
  const media = join(root, "media");
  mkdirSync(media);
  mkdirSync(backups);
  writeFileSync(join(backups, "workspace-adoption.json"), JSON.stringify({ ownerId: "b" }));
  const plan = JSON.parse(run("upgrade-local-workspace", 0, "--status", "--json").stdout);
  assert.equal(plan.backupDirectory, backups);
  assert.equal(plan.adoptionOwner.id, "b");
  const report = JSON.parse(run("inventory-local-data", 0, "--json").stdout);
  assert.equal(report.datasets[0].media.directory, media);
  const prepared = JSON.parse(run("upgrade-local-workspace", 0, "--prepare", "--json").stdout);
  assert.ok(prepared.snapshot.startsWith(backups));
  const verifyChild = "const e = process.env; if (e.MEDIA_DIRECTORY !== process.argv[1] || e.LOCAL_BACKUPS_DIRECTORY !== process.argv[2]) process.exit(8)";
  run("run-with-local-db", 0, "node", "-e", verifyChild, media, backups);
  const other = join(root, "custom media");
  Object.assign(env, { MEDIA_DIRECTORY: other });
  run("run-with-local-db", 0, "node", "-e", verifyChild, other, backups);
  assert.equal(existsSync(desktop), false);
});

test("inventory and upgrade use English guidance without changing JSON fields, account data or Unicode paths", (t) => {
  const { database, media, backups, run } = workspace(t);
  const db = new DatabaseSync(database);
  try {
    db.exec(`
      CREATE TABLE users (id TEXT, email TEXT, name TEXT, createdAt TEXT);
      INSERT INTO users VALUES ('first', NULL, '旧账户', NULL), ('second', NULL, '工作', NULL);
      CREATE TABLE chats (userId TEXT);
      INSERT INTO chats VALUES ('first'), ('second');
    `);
  } finally { db.close(); }
  const original = readFileSync(database);
  mkdirSync(media);
  writeFileSync(join(media, "样本.txt"), "sample");

  const args = ["--database", database, "--media", media];
  const text = run("inventory-local-data", 0, ...args).stdout;
  assert.match(text, /Decision: account selection required/);
  assert.match(text, /Chats: 1/);
  assert.ok(text.includes(database) && text.includes(media));
  const report = JSON.parse(run("inventory-local-data", 0, ...args, "--json").stdout);
  assert.deepEqual(Object.keys(report).sort(), ["datasets", "decision", "generatedAt", "version"]);
  assert.equal(report.datasets[0].databaseFile, database);
  assert.equal(report.datasets[0].media.directory, media);
  assert.equal(report.datasets[0].owners[0].name, "旧账户");
  assert.equal(report.decision.action, "choose");
  assert.match(report.decision.reason, /account/i);

  const plan = JSON.parse(run("upgrade-local-workspace", 2, "--status", "--json").stdout);
  assert.equal(plan.state, "needs-owner-choice");
  assert.equal(plan.inventoryVersion, report.version);
  assert.equal(plan.databaseFile, database);
  assert.equal(plan.backupDirectory, backups);
  assert.match(plan.message, /account/i);
  assert.ok(plan.message.includes("LOCAL_WORKSPACE_OWNER"));
  assert.deepEqual(readFileSync(database), original);
  for (const flags of [["--adopt", "second", "--status"], ["--status", "--adopt", "second"]]) {
    const preview = JSON.parse(run("upgrade-local-workspace", 0, ...flags, "--json").stdout);
    assert.equal(preview.state, "ready");
    assert.equal(preview.adoptionOwner.id, "second");
    assert.equal(preview.inventoryVersion, report.version);
    assert.equal(preview.snapshot, null);
    assert.equal(existsSync(backups), false);
    assert.deepEqual(readFileSync(database), original);
  }
  const selection = join(backups, "workspace-adoption.json");
  mkdirSync(backups);
  const saved = JSON.stringify({ ownerId: "first" });
  writeFileSync(selection, saved);
  for (const invalid of ["not-an-owner", "invalid!"]) {
    const blocked = JSON.parse(run("upgrade-local-workspace", 2, "--adopt", invalid, "--json").stdout);
    assert.equal(blocked.state, "needs-owner-choice");
    assert.equal(blocked.snapshot, null);
    assert.equal(readFileSync(selection, "utf8"), saved);
    assert.deepEqual(readFileSync(database), original);
  }
  const prepared = JSON.parse(run("upgrade-local-workspace", 0, "--adopt", "second", "--json").stdout);
  assert.equal(JSON.parse(readFileSync(selection, "utf8")).ownerId, "second");
  assert.equal(prepared.state, "ready");
  assert.equal(prepared.adoptionOwner.id, "second");
  assert.match(prepared.message, /snapshot/i);
  assert.ok(existsSync(join(prepared.snapshot, "snapshot.json")));
  const restored = run("upgrade-local-workspace", 0, "--restore").stdout;
  assert.ok(restored.includes(`Restored from snapshot: ${prepared.snapshot}`));
  assert.deepEqual(readFileSync(database), original);
});

test("CLI argument errors and unreadable databases block migration with actionable diagnostics", (t) => {
  const { root, database, backups, run } = workspace(t);
  assert.match(run("inventory-local-data", 0, "--help").stdout, /Usage:.*--database.*--media/);
  assert.match(run("inventory-local-data", 1, "--media").stderr, /--media requires a value/);
  assert.match(run("upgrade-local-workspace", 1, "--adopt").stderr, /requires a legacy account ID/);
  writeFileSync(database, "invalid database");
  const selection = join(backups, "workspace-adoption.json");
  mkdirSync(backups);
  const saved = JSON.stringify({ ownerId: "first" });
  writeFileSync(selection, saved);
  const unreadable = JSON.parse(run("upgrade-local-workspace", 2, "--adopt", "second", "--json").stdout);
  assert.equal(unreadable.state, "needs-review");
  assert.equal(readFileSync(selection, "utf8"), saved);
  const report = run("upgrade-local-workspace", 2, "--status");
  assert.match(report.stdout, /Status: manual review required/);
  const previousEntry = join(root, ".local-access-token");
  writeFileSync(previousEntry, "existing service marker");
  const blocked = run("run-with-local-db", 2, "--migrate", "node", "-e", "process.exit(9)");
  assert.equal(readFileSync(previousEntry, "utf8"), "existing service marker");
  assert.doesNotMatch(blocked.stdout, /Next step: run the database migrations/);
  assert.equal(readFileSync(database, "utf8"), "invalid database");
});

test("an error after snapshot verification leaves the saved account unchanged", t => {
  const { database, backups, run } = workspace(t);
  const db = new DatabaseSync(database);
  try {
    db.exec("CREATE TABLE users (id TEXT, email TEXT, name TEXT, createdAt TEXT); INSERT INTO users (id) VALUES ('first'), ('second')");
  } finally { db.close(); }
  const original = readFileSync(database);
  mkdirSync(backups);
  const selection = join(backups, "workspace-adoption.json");
  const saved = JSON.stringify({ ownerId: "first" });
  writeFileSync(selection, saved);
  writeFileSync(join(backups, createHash("sha256").update("second").digest("hex")), "expected a directory");
  const failed = run("upgrade-local-workspace", 1, "--prepare", "--adopt", "second");
  assert.match(failed.stderr, /Unsafe previous backup folder/);
  assert.equal(readFileSync(selection, "utf8"), saved);
  assert.deepEqual(readFileSync(database), original);
});

test("the launcher reports migration progress in English and forwards the child exit code", (t) => {
  const { root, run } = workspace(t);
  const previousEntry = join(root, ".local-access-token");
  writeFileSync(previousEntry, "existing service marker");
  const initial = run("run-with-local-db", 0, "--migrate", "node", "--version");
  assert.match(initial.stdout, /Applied migrations: /);
  const repeat = run("run-with-local-db", 9, "--migrate", "node", "-e", "process.exit(9)");
  assert.match(repeat.stdout, /The database is up to date/);
  assert.equal(readFileSync(previousEntry, "utf8"), "existing service marker");
});

test("the browser launcher explains one-time access without needing a running Next.js server", (t) => {
  const { root, env } = workspace(t);
  const launcher = isolatedLauncher(root);
  mkdirSync(join(root, "node_modules/next/dist/bin"), { recursive: true });
  writeFileSync(join(root, "node_modules/next/dist/bin/next.js"), "process.exit(process.env.LOCAL_HANDSHAKE_CODE ? 0 : 1);");
  const result = spawnSync(process.execPath, [launcher, "next", "dev"], {
    env: { ...env, APP_ORIGIN: "", PORT: "3091" }, encoding: "utf8", windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes("Local workspace (no account required): http://localhost:3091/api/local-access?handshake="));
  assert.ok(result.stdout.includes("This link works only once."));
});
