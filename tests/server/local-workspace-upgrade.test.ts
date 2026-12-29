import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";

import { createTempDirectory } from "../helpers/temp-directory";
import { ACCOUNT_SCOPED_MIGRATIONS, createLegacyWorkspace, readOwnerCounts, SINGLE_USER_WORKSPACE_MIGRATION, tableExists } from "../helpers/legacy-workspace";
import { runDesktopMigrations } from "../../electron/migrations.ts";
import { runWorkspaceUpgrade } from "../../electron/desktop-workspace-upgrade.ts";
import {
  planWorkspaceUpgrade,
  prepareWorkspaceUpgrade,
  restoreLatestWorkspaceSnapshot,
  writeRecordedOwner,
} from "../../electron/workspace-upgrade-core.ts";
import { verifyWorkspaceSnapshot } from "../../electron/workspace-snapshot.ts";
import type { DesktopPaths } from "../../electron/paths.ts";

const temporaryDirectories = [];

function fixture(options = {}) {
  const temporary = createTempDirectory("ria-workspace-upgrade-");
  temporaryDirectories.push(temporary);
  const workspace = createLegacyWorkspace(temporary.root, options);
  const backupsDirectory = join(temporary.root, "backups");
  return {
    ...temporary,
    ...workspace,
    backupsDirectory,
    plan: (extra = {}) =>
      planWorkspaceUpgrade({
        runtime: "test",
        checkoutRoot: temporary.root,
        databaseFile: workspace.databaseFile,
        mediaDirectory: workspace.mediaDirectory,
        backupsDirectory,
        environment: {} as NodeJS.ProcessEnv,
        // Other databases on this machine must never influence a test result.
        includeOtherWorkspaces: false,
        ...extra,
      }),
  };
}

after(() => {
  for (const temporary of temporaryDirectories) temporary.remove();
});

describe("workspace upgrade plan", () => {
  it("adopts the only account and snapshots before converting", () => {
    const workspace = fixture({
      owners: [
        {
          id: "owner-single",
          email: "owner@example.invalid",
          chats: 2,
          messagesPerChat: 2,
          memories: 1,
          mediaAssets: 1,
          preferences: { defaultMode: "image" },
        },
      ],
    });

    const plan = workspace.plan();
    assert.equal(plan.state, "ready");
    assert.equal(plan.needsConversion, true);
    assert.equal(plan.adoptionOwner?.id, "owner-single");

    const prepared = prepareWorkspaceUpgrade(plan);
    assert.ok(prepared.snapshot && existsSync(prepared.snapshot.directory));
    assert.deepEqual(verifyWorkspaceSnapshot(prepared.snapshot.directory).problems, []);
    assert.equal(prepared.snapshot.manifest.adoptedOwner?.id, "owner-single");

    // The adopted account is recorded for the migration and for the operator.
    const database = new DatabaseSync(workspace.databaseFile, { readOnly: true });
    try {
      const row = database.prepare('SELECT "ownerId" FROM "local_workspace_adoption"').get();
      assert.equal(row.ownerId, "owner-single");
    } finally {
      database.close();
    }
    const recorded = JSON.parse(readFileSync(join(workspace.backupsDirectory, "workspace-adoption.json"), "utf8"));
    assert.equal(recorded.ownerId, "owner-single");
  });

  it("reuses the existing snapshot instead of taking a second one", () => {
    const workspace = fixture({ owners: [{ id: "owner-single", email: "owner@example.invalid", chats: 1 }] });

    const first = prepareWorkspaceUpgrade(workspace.plan());
    const second = prepareWorkspaceUpgrade(workspace.plan());

    assert.ok(first.snapshot);
    assert.equal(second.snapshot, null);
    assert.match(second.message, /复用已有快照/);
  });

  it("takes a new recovery point when the same owner's data changes, even without a row count change", () => {
    const workspace = fixture({ owners: [{ id: "writer", chats: 1, mediaAssets: 1 }] });
    const first = prepareWorkspaceUpgrade(workspace.plan());
    assert.ok(first.snapshot);
    assert.equal(prepareWorkspaceUpgrade(workspace.plan()).snapshot, null);
    const db = new DatabaseSync(workspace.databaseFile);
    try { db.exec("UPDATE chats SET title = 'after first preparation'"); }
    finally { db.close(); }
    const second = prepareWorkspaceUpgrade(workspace.plan());
    assert.ok(second.snapshot);
    assert.notEqual(second.snapshot.directory, first.snapshot.directory);
    assert.equal(prepareWorkspaceUpgrade(workspace.plan()).snapshot, null);
    assert.ok(verifyWorkspaceSnapshot(first.snapshot.directory).ok);
    assert.equal(restoreLatestWorkspaceSnapshot(workspace).restoredFrom, second.snapshot.directory);
    assert.equal(chatTitle(workspace.databaseFile), "after first preparation");
  });

  it("includes committed WAL content in both the upgrade snapshot and the file saved before restore", () => {
    const workspace = fixture({ owners: [{ id: "writer", chats: 1 }] });
    leaveCommittedWal(workspace.databaseFile, "before preparation");
    const first = prepareWorkspaceUpgrade(workspace.plan());
    assert.ok(first.snapshot);
    assert.equal(chatTitle(first.snapshot.databaseFile), "before preparation");
    leaveCommittedWal(workspace.databaseFile, "before restore");
    const restored = restoreLatestWorkspaceSnapshot(workspace);
    assert.ok(restored.replacedBackupFile);
    assert.equal(chatTitle(restored.replacedBackupFile), "before restore");
    assert.equal(chatTitle(workspace.databaseFile), "before preparation");
  });

  it("does not replace a working database or record an upgrade while its WAL is in use", () => {
    const workspace = fixture({ owners: [{ id: "writer", chats: 1 }] });
    const first = prepareWorkspaceUpgrade(workspace.plan());
    assert.ok(first.snapshot);
    const selection = join(workspace.backupsDirectory, "workspace-adoption.json");
    const previous = readFileSync(selection);
    const db = new DatabaseSync(workspace.databaseFile);
    try {
      db.exec("PRAGMA journal_mode=WAL; UPDATE chats SET title='committed'; BEGIN IMMEDIATE; UPDATE chats SET title='writing'");
      const plan = workspace.plan({ locale: "en-US" });
      assert.throws(() => prepareWorkspaceUpgrade(plan), /Close other applications/);
      assert.throws(() => restoreLatestWorkspaceSnapshot(workspace), /关闭正在使用/);
      assert.deepEqual(readFileSync(selection), previous);
      assert.equal(chatTitle(workspace.databaseFile), "committed");
      db.exec("COMMIT");
    } finally { db.close(); }
    assert.equal(chatTitle(workspace.databaseFile), "writing");
    const restored = restoreLatestWorkspaceSnapshot(workspace);
    assert.ok(restored.replacedBackupFile);
    assert.equal(chatTitle(restored.replacedBackupFile), "writing");
  });

  it("requires a new decision if the accounts changed between inventory and preparation", () => {
    const workspace = fixture({ owners: [{ id: "one", chats: 1 }, { id: "two", chats: 1 }] });
    const plan = workspace.plan({ adoptOwnerId: "one", locale: "en-US" });
    const db = new DatabaseSync(workspace.databaseFile);
    try { db.exec("DELETE FROM users WHERE id='one'"); } finally { db.close(); }
    assert.throws(() => prepareWorkspaceUpgrade(plan), /accounts.*changed/i);
    assert.equal(tableExists(workspace.databaseFile, "local_workspace_adoption"), false);
    assert.equal(readOwnerCounts(workspace.databaseFile, "two").chats, 1);
    assert.equal(existsSync(plan.selectionFile), false);
  });

  it("refuses a stale adoption in the migration transaction, preserving the remaining account", () => {
    const workspace = fixture({ owners: [{ id: "one" }, { id: "two", chats: 1 }] });
    prepareWorkspaceUpgrade(workspace.plan({ adoptOwnerId: "one" }));
    const db = new DatabaseSync(workspace.databaseFile);
    try {
      db.exec("DELETE FROM users WHERE id='one'; CREATE TABLE desktop_migrations(name TEXT PRIMARY KEY)");
      const applied = db.prepare("INSERT INTO desktop_migrations(name) VALUES (?)");
      for (const name of ACCOUNT_SCOPED_MIGRATIONS) applied.run(name);
    } finally { db.close(); }
    assert.throws(() => runDesktopMigrations({
      databaseFile: workspace.databaseFile, backupsDirectory: workspace.backupsDirectory,
      migrationsDirectory: join(process.cwd(), "src", "db", "migrations"), upToMigration: SINGLE_USER_WORKSPACE_MIGRATION,
      logger: { info() {}, warn() {}, error() {} },
    }), /account.*unavailable/i);
    assert.equal(readOwnerCounts(workspace.databaseFile, "two").chats, 1);
  });

  it("can initialize an empty workspace after the last prepared account was deleted", () => {
    const workspace = fixture({ owners: [{ id: "former", chats: 1 }] });
    const folder = (id: string) => join(workspace.backupsDirectory, createHash("sha256").update(id).digest("hex"));
    const archive = "00000000-0000-0000-0000-000000000001.riab";
    mkdirSync(folder("former"), { recursive: true });
    writeFileSync(join(folder("former"), archive), "personal");
    const prior = prepareWorkspaceUpgrade(workspace.plan());
    const db = new DatabaseSync(workspace.databaseFile);
    try {
      db.exec("PRAGMA foreign_keys = ON; DELETE FROM users; CREATE TABLE desktop_migrations(name TEXT PRIMARY KEY)");
      const applied = db.prepare("INSERT INTO desktop_migrations(name) VALUES (?)");
      for (const name of ACCOUNT_SCOPED_MIGRATIONS) applied.run(name);
    } finally { db.close(); }
    assert.equal(workspace.plan().state, "needs-owner-choice");
    renameSync(prior.selectionFile, join(workspace.root, "former-selection"));
    assert.equal(prepareWorkspaceUpgrade(workspace.plan()).adoptionOwner, null);
    runDesktopMigrations({
      databaseFile: workspace.databaseFile, backupsDirectory: workspace.backupsDirectory,
      migrationsDirectory: join(process.cwd(), "src", "db", "migrations"), upToMigration: SINGLE_USER_WORKSPACE_MIGRATION,
      logger: { info() {}, warn() {}, error() {} },
    });
    assert.equal(tableExists(workspace.databaseFile, "users"), false);
    assert.equal(existsSync(join(folder("cmt4aw3vg0000v1j0gkv9bhei"), archive)), false);
    assert.equal(readFileSync(join(folder("former"), archive), "utf8"), "personal");
  });

  it("does not commit a new account or rewrite media when the choice cannot be published", () => {
    const workspace = fixture({ owners: [{ id: "one", mediaAssets: 1 }] });
    const plan = workspace.plan({ adoptOwnerId: "one" });
    mkdirSync(plan.selectionFile, { recursive: true });
    const before = readFileSync(workspace.databaseFile);
    assert.throws(() => prepareWorkspaceUpgrade(plan));
    assert.equal(tableExists(workspace.databaseFile, "local_workspace_adoption"), false);
    assert.deepEqual(readFileSync(workspace.databaseFile), before);
  });

  it("rejects an earlier preview after another process has selected a different account", () => {
    const workspace = fixture({ owners: [{ id: "one", chats: 1 }, { id: "two", chats: 1 }] });
    prepareWorkspaceUpgrade(workspace.plan({ adoptOwnerId: "one" }));
    const earlier = workspace.plan({ locale: "en-US" });
    prepareWorkspaceUpgrade(workspace.plan({ adoptOwnerId: "two" }));
    assert.throws(() => prepareWorkspaceUpgrade(earlier), /account choice changed/);
    assert.equal(workspace.plan().adoptionOwner?.id, "two");
    assert.equal(prepareWorkspaceUpgrade(workspace.plan()).snapshot, null);
  });

  it("keeps portable archives beside the media root when snapshot storage is overridden", () => {
    const workspace = fixture({ owners: [{ id: "one", chats: 1 }] });
    const backupsDirectory = join(workspace.root, "snapshots");
    const hash = (id: string) => createHash("sha256").update(id).digest("hex");
    const old = join(workspace.backupsDirectory, hash("one"));
    const name = "00000000-0000-0000-0000-000000000001.paib";
    mkdirSync(old, { recursive: true });
    writeFileSync(join(old, name), "one");
    prepareWorkspaceUpgrade(workspace.plan({ backupsDirectory }));
    assert.equal(readFileSync(join(workspace.backupsDirectory, hash("cmt4aw3vg0000v1j0gkv9bhei"), name), "utf8"), "one");
    assert.ok(existsSync(join(backupsDirectory, "workspace-adoption.json")));
  });

  it("keeps the previous account's archives separate after changing the choice", () => {
    const workspace = fixture({ owners: [{ id: "one", chats: 1 }, { id: "two", chats: 1 }] });
    const folder = (id: string) => join(workspace.backupsDirectory, createHash("sha256").update(id).digest("hex"));
    const live = folder("cmt4aw3vg0000v1j0gkv9bhei");
    const names = ["00000000-0000-0000-0000-000000000001.paib", "00000000-0000-0000-0000-000000000002.paib"];
    mkdirSync(live, { recursive: true });
    writeFileSync(join(live, "unrelated.riab"), "preserve this");
    for (const [index, id] of ["one", "two"].entries()) {
      mkdirSync(folder(id));
      writeFileSync(join(folder(id), names[index]), id);
      writeFileSync(join(folder(id), "desktop.ini"), id);
      prepareWorkspaceUpgrade(workspace.plan({ adoptOwnerId: id }));
      assert.equal(readFileSync(join(live, names[index]), "utf8"), id);
    }
    assert.deepEqual(readdirSync(live).sort(), [names[1], "unrelated.riab"]);
    assert.equal(readFileSync(join(folder("one"), names[0]), "utf8"), "one");
    for (const [index, id] of ["one", "two"].entries()) {
      prepareWorkspaceUpgrade(workspace.plan({ adoptOwnerId: id }));
      assert.deepEqual(readdirSync(live).sort(), [names[index], "unrelated.riab"]);
      assert.deepEqual(readdirSync(folder(id)).sort(), [names[index], "desktop.ini"]);
    }
  });

  it("leaves the active archives available on a failed account change, including a legacy workspace ID", () => {
    const shared = "cmt4aw3vg0000v1j0gkv9bhei";
    const workspace = fixture({ owners: [{ id: shared, chats: 1 }, { id: "two", chats: 1 }] });
    const folder = (id: string) => join(workspace.backupsDirectory, createHash("sha256").update(id).digest("hex"));
    const live = folder(shared);
    const original = "00000000-0000-0000-0000-000000000001.paib";
    const next = "00000000-0000-0000-0000-000000000002.riab";
    mkdirSync(live, { recursive: true });
    writeFileSync(join(live, original), "one");
    writeFileSync(folder("two"), "not a folder");
    prepareWorkspaceUpgrade(workspace.plan({ adoptOwnerId: shared }));
    assert.throws(() => prepareWorkspaceUpgrade(workspace.plan({ adoptOwnerId: "two", locale: "en-US" })), /Unsafe previous backup folder/);
    assert.equal(readFileSync(join(live, original), "utf8"), "one");
    assert.equal(prepareWorkspaceUpgrade(workspace.plan()).adoptionOwner?.id, shared);
    renameSync(folder("two"), join(workspace.root, "obstruction"));
    mkdirSync(folder("two"));
    writeFileSync(join(folder("two"), next), "two");
    prepareWorkspaceUpgrade(workspace.plan({ adoptOwnerId: "two" }));
    assert.deepEqual(readdirSync(live), [next]);
    prepareWorkspaceUpgrade(workspace.plan({ adoptOwnerId: shared }));
    assert.deepEqual(readdirSync(live), [original]);
    assert.equal(readFileSync(join(live, original), "utf8"), "one");
  });

  it("does not assign unidentified live archives to a new owner after a database-only restore", () => {
    const workspace = fixture({ owners: [{ id: "one", chats: 1 }, { id: "two", chats: 1 }] });
    const folder = (id: string) => join(workspace.backupsDirectory, createHash("sha256").update(id).digest("hex"));
    const live = folder("cmt4aw3vg0000v1j0gkv9bhei");
    const archive = "00000000-0000-0000-0000-000000000001.riab";
    mkdirSync(live, { recursive: true });
    mkdirSync(folder("one"));
    writeFileSync(join(live, archive), "first");
    writeFileSync(join(folder("one"), archive), "first");
    const selection = join(workspace.backupsDirectory, "workspace-adoption.json");
    writeRecordedOwner(selection, "one");
    const plan = workspace.plan({ adoptOwnerId: "two", locale: "en-US" });
    assert.throws(() => prepareWorkspaceUpgrade(plan), /archive owner/i);
    assert.equal(tableExists(workspace.databaseFile, "local_workspace_adoption"), false);
    assert.equal(JSON.parse(readFileSync(selection, "utf8")).ownerId, "one");
    assert.equal(existsSync(join(workspace.backupsDirectory, "workspace-archive-owner.json")), false);
    assert.equal(readFileSync(join(live, archive), "utf8"), "first");
    // The originally copied archive can be verified against its own source.
    assert.equal(prepareWorkspaceUpgrade(workspace.plan()).adoptionOwner?.id, "one");
  });

  it("keeps the active archive owner across a database-only restore, including backups created after selection", () => {
    const shared = "cmt4aw3vg0000v1j0gkv9bhei";
    for (const first of ["one", shared]) {
      const workspace = fixture({ owners: [{ id: first, chats: 1 }, { id: "two", chats: 1 }] });
      const folder = (id: string) => join(workspace.backupsDirectory, createHash("sha256").update(id).digest("hex"));
      const live = folder(shared);
      const original = "00000000-0000-0000-0000-000000000001.paib";
      const next = "00000000-0000-0000-0000-000000000002.riab";
      const later = "00000000-0000-0000-0000-000000000003.riab";
      mkdirSync(folder(first), { recursive: true });
      mkdirSync(folder("two"));
      writeFileSync(join(folder(first), original), "one");
      writeFileSync(join(folder("two"), next), "two");
      const select = (adoptOwnerId: string) => prepareWorkspaceUpgrade(workspace.plan({ adoptOwnerId }));
      select(first);
      const second = select("two");
      assert.ok(second.snapshot);
      writeFileSync(join(live, later), "new backup");
      assert.equal(restoreLatestWorkspaceSnapshot(workspace).restoredFrom, second.snapshot.directory);
      // A user may replace the choice with the documented minimal file.
      writeRecordedOwner(join(workspace.backupsDirectory, "workspace-adoption.json"), first);
      assert.equal(prepareWorkspaceUpgrade(workspace.plan()).adoptionOwner?.id, first);
      assert.deepEqual(readdirSync(live), [original]);
      assert.equal(readFileSync(join(live, original), "utf8"), "one");
      select("two");
      assert.deepEqual(readdirSync(live).sort(), [next, later]);
      assert.equal(readFileSync(join(live, later), "utf8"), "new backup");
      renameSync(folder("two"), join(workspace.root, "old-files"));
      select(first);
      assert.deepEqual(readdirSync(live), [original]);
      select("two");
      assert.deepEqual(readdirSync(live).sort(), [next, later]);
    }
  });

  it("rewrites adopted media and backup paths to the stable workspace directory", () => {
    const ownerId = "owner-single";
    const workspace = fixture({ owners: [{ id: ownerId, email: "owner@example.invalid", mediaAssets: 1 }] });
    const oldDirectory = createHash("sha256").update(ownerId).digest("hex");
    const newDirectory = createHash("sha256").update("cmt4aw3vg0000v1j0gkv9bhei").digest("hex");
    const oldBackupDirectory = join(workspace.backupsDirectory, oldDirectory);
    mkdirSync(oldBackupDirectory, { recursive: true });
    writeFileSync(join(oldBackupDirectory, "00000000-0000-0000-0000-000000000001.paib"), "backup");

    prepareWorkspaceUpgrade(workspace.plan());

    const database = new DatabaseSync(workspace.databaseFile, { readOnly: true });
    try {
      const asset = database.prepare('SELECT "id", "relativePath" FROM "media_assets"').get();
      assert.equal(asset.relativePath, `${newDirectory}/${asset.id}.png`);
      assert.equal(existsSync(join(workspace.mediaDirectory, asset.relativePath)), true);
      assert.equal(existsSync(join(workspace.mediaDirectory, oldDirectory, `${asset.id}.png`)), true);
    } finally {
      database.close();
    }
    assert.equal(existsSync(join(workspace.backupsDirectory, newDirectory, "00000000-0000-0000-0000-000000000001.paib")), true);
  });

  it("repairs a missing workspace copy from the selected owner's original after restoring a prepared database", () => {
    const workspace = fixture({ owners: [{ id: "one", mediaAssets: 1 }, { id: "two", chats: 1 }] });
    const folder = (id: string) => join(workspace.mediaDirectory, createHash("sha256").update(id).digest("hex"));
    const source = folder("one");
    const filename = readdirSync(source)[0];
    const copy = join(folder("cmt4aw3vg0000v1j0gkv9bhei"), filename);
    prepareWorkspaceUpgrade(workspace.plan({ adoptOwnerId: "one" }));
    const second = prepareWorkspaceUpgrade(workspace.plan({ adoptOwnerId: "two" }));
    assert.ok(second.snapshot);
    renameSync(copy, join(workspace.root, "unreferenced-copy"));
    assert.equal(restoreLatestWorkspaceSnapshot(workspace).restoredFrom, second.snapshot.directory);
    prepareWorkspaceUpgrade(workspace.plan({ adoptOwnerId: "one" }));
    assert.deepEqual(readFileSync(copy), readFileSync(join(source, filename)));
  });

  it("rolls back archive changes when a media destination contains a different file", () => {
    const workspace = fixture({ owners: [{ id: "first", chats: 1 }, { id: "second", mediaAssets: 1 }] });
    const hash = (id: string) => createHash("sha256").update(id).digest("hex");
    const stable = hash("cmt4aw3vg0000v1j0gkv9bhei");
    const oldName = "00000000-0000-0000-0000-000000000001.paib";
    const nextName = "00000000-0000-0000-0000-000000000002.riab";
    for (const [id, name] of [["first", oldName], ["second", nextName]]) {
      const folder = join(workspace.backupsDirectory, hash(id));
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, name), id);
    }
    prepareWorkspaceUpgrade(workspace.plan({ adoptOwnerId: "first" }));
    const [file] = readdirSync(join(workspace.mediaDirectory, hash("second")));
    const to = join(workspace.mediaDirectory, stable, file);
    mkdirSync(join(workspace.mediaDirectory, stable), { recursive: true });
    writeFileSync(to, "other media");
    const before = readFileSync(workspace.databaseFile);
    assert.throws(() => prepareWorkspaceUpgrade(workspace.plan({ adoptOwnerId: "second", locale: "en-US" })), /Different media/);
    assert.equal(readFileSync(to, "utf8"), "other media");
    assert.deepEqual(readFileSync(workspace.databaseFile), before);
    assert.deepEqual(readdirSync(join(workspace.backupsDirectory, stable)), [oldName]);
    assert.equal(workspace.plan().adoptionOwner?.id, "first");
  });

  it("stops and asks for a choice when two accounts hold content", () => {
    const workspace = fixture({
      owners: [
        { id: "owner-one", email: "one@example.invalid", chats: 1 },
        { id: "owner-two", email: "two@example.invalid", memories: 1 },
      ],
    });

    const plan = workspace.plan();

    assert.equal(plan.state, "needs-owner-choice");
    assert.equal(plan.needsConversion, true);
    assert.match(plan.message, /需要先选择一个/);
    assert.equal(plan.adoptionOwner, null);
    assert.equal(plan.snapshot, null);

    // Nothing was written: no snapshot, no adoption row, data untouched.
    assert.equal(existsSync(join(workspace.backupsDirectory, "workspace-adoption.json")), false);
    const database = new DatabaseSync(workspace.databaseFile, { readOnly: true });
    try {
      const adoption = database
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='local_workspace_adoption'")
        .get();
      assert.equal(adoption, undefined);
    } finally {
      database.close();
    }
    assert.equal(readOwnerCounts(workspace.databaseFile, "owner-one").chats, 1);
    assert.equal(readOwnerCounts(workspace.databaseFile, "owner-two").memories, 1);
  });

  it("honours an explicitly chosen account", () => {
    const workspace = fixture({
      owners: [
        { id: "owner-one", email: "one@example.invalid", chats: 1 },
        { id: "owner-two", email: "two@example.invalid", memories: 2 },
      ],
    });

    const plan = workspace.plan({ environment: { LOCAL_WORKSPACE_OWNER: "owner-two" } });
    assert.equal(plan.state, "ready");
    assert.equal(plan.adoptionOwner?.id, "owner-two");

    const prepared = prepareWorkspaceUpgrade(plan);
    assert.equal(prepared.snapshot?.manifest.adoptedOwner?.id, "owner-two");
  });

  it("ignores an unknown or unsafe owner id", () => {
    const workspace = fixture({ owners: [{ id: "owner-one", email: "one@example.invalid", chats: 1 }] });

    const missing = workspace.plan({ environment: { LOCAL_WORKSPACE_OWNER: "not-an-owner" } });
    assert.equal(missing.state, "needs-owner-choice");

    const unsafe = workspace.plan({ environment: { LOCAL_WORKSPACE_OWNER: "owner'; DROP TABLE users; --" } });
    assert.equal(unsafe.state, "needs-owner-choice");
  });

  it("reads a recorded choice from the backups directory", () => {
    const workspace = fixture({
      owners: [
        { id: "owner-one", email: "one@example.invalid", chats: 1 },
        { id: "owner-two", email: "two@example.invalid", memories: 1 },
      ],
    });
    writeRecordedOwner(join(workspace.backupsDirectory, "workspace-adoption.json"), "owner-one");

    const plan = workspace.plan();
    assert.equal(plan.state, "ready");
    assert.equal(plan.adoptionOwner?.id, "owner-one");
  });

  it("reports an already converted database as needing no work", () => {
    const workspace = fixture({ owners: [] });
    const database = new DatabaseSync(workspace.databaseFile);
    database.exec('DROP TABLE "users"; DROP TABLE "sessions";');
    database.close();

    const plan = workspace.plan();

    assert.equal(plan.needsConversion, false);
    assert.equal(plan.state, "ready");
    assert.equal(plan.adoptionOwner, null);
    assert.match(plan.message, /已经是单用户工作区/);
  });

  it("handles a database with no accounts at all", () => {
    const workspace = fixture({ owners: [] });

    const plan = workspace.plan();

    assert.equal(plan.needsConversion, true);
    assert.equal(plan.state, "ready");
    assert.equal(plan.adoptionOwner, null);
    // Without accounts the migration keeps every row, so no snapshot is needed.
    assert.equal(prepareWorkspaceUpgrade(plan).snapshot, null);
  });
});

describe("desktop workspace upgrade entry point", () => {
  const logger = { info() {}, warn() {}, error() {} };

  it("prepares a single-account upgrade", () => {
    const workspace = fixture({ owners: [{ id: "owner-single", email: "owner@example.invalid", chats: 1 }] });
    const result = runWorkspaceUpgrade({
      desktopPaths: {
        projectRoot: workspace.root,
        databaseFile: workspace.databaseFile,
        mediaDirectory: workspace.mediaDirectory,
        backupsDirectory: workspace.backupsDirectory,
      } as DesktopPaths,
      logger,
      environment: {} as NodeJS.ProcessEnv,
    });

    assert.equal(result.state, "ready");
    assert.ok(result.snapshot);
  });

  it("refuses to merge accounts and explains what to do", () => {
    const workspace = fixture({
      owners: [
        { id: "owner-one", email: "one@example.invalid", chats: 1 },
        { id: "owner-two", email: "two@example.invalid", tasks: 1 },
      ],
    });

    assert.throws(
      () =>
        runWorkspaceUpgrade({
          desktopPaths: {
            projectRoot: workspace.root,
            databaseFile: workspace.databaseFile,
            mediaDirectory: workspace.mediaDirectory,
            backupsDirectory: workspace.backupsDirectory,
          } as DesktopPaths,
          logger,
          environment: {} as NodeJS.ProcessEnv,
        }),
      /需要先选择要保留的旧账户/,
    );
    // The refused upgrade must not have touched the data.
    assert.equal(readOwnerCounts(workspace.databaseFile, "owner-one").chats, 1);
    assert.equal(readOwnerCounts(workspace.databaseFile, "owner-two").tasks, 1);
  });
});

describe("workspace snapshot recovery", () => {
  for (const fault of ["concurrent commit", "damaged copy"]) it(`checks the staged restore before replacing the latest data (${fault})`, t => {
    const workspace = fixture({ owners: [{ id: "writer", chats: 1 }] });
    const { snapshot } = prepareWorkspaceUpgrade(workspace.plan());
    assert.ok(snapshot);
    const before = readFileSync(workspace.databaseFile);
    const copy = fs.copyFileSync;
    const hook = t.mock.method(fs, "copyFileSync", (...args: Parameters<typeof copy>) => {
      copy(...args);
      if (args[0] !== snapshot.databaseFile) return;
      if (fault === "damaged copy") writeFileSync(args[1], "interrupted");
      else {
        const db = new DatabaseSync(workspace.databaseFile);
        try { db.exec("UPDATE chats SET title='late commit'"); } finally { db.close(); }
      }
    });
    syncBuiltinESMExports();
    try {
      if (fault === "damaged copy") {
        assert.throws(() => restoreLatestWorkspaceSnapshot({ ...workspace, locale: "en-US" }), /checksum/i);
        assert.deepEqual(readFileSync(workspace.databaseFile), before);
      } else {
        const result = restoreLatestWorkspaceSnapshot(workspace);
        assert.ok(result.replacedBackupFile);
        assert.equal(chatTitle(result.replacedBackupFile), "late commit");
      }
      assert.equal(readdirSync(workspace.root).some(name => name.includes(".restore-")), false);
    } finally { hook.mock.restore(); syncBuiltinESMExports(); }
  });

  it("refuses replacement during a read transaction even without a journal", () => {
    const workspace = fixture({ owners: [{ id: "one", chats: 1 }] });
    prepareWorkspaceUpgrade(workspace.plan());
    const reader = new DatabaseSync(workspace.databaseFile, { readOnly: true });
    try {
      reader.exec("BEGIN; SELECT * FROM users");
      assert.equal(existsSync(workspace.databaseFile + "-journal"), false);
      assert.throws(() => restoreLatestWorkspaceSnapshot({ ...workspace, locale: "en-US" }), /Close other applications/);
    } finally { reader.close(); }
    assert.ok(restoreLatestWorkspaceSnapshot(workspace).replacedBackupFile);
  });

  it("keeps the exact damaged standalone file when restoring a verified copy", () => {
    const workspace = fixture({ owners: [{ id: "one", chats: 1 }] });
    const before = chatTitle(workspace.databaseFile);
    prepareWorkspaceUpgrade(workspace.plan());
    writeFileSync(workspace.databaseFile, "unreadable standalone data");
    const restored = restoreLatestWorkspaceSnapshot(workspace);
    assert.ok(restored.replacedBackupFile);
    assert.equal(readFileSync(restored.replacedBackupFile, "utf8"), "unreadable standalone data");
    assert.equal(chatTitle(workspace.databaseFile), before);
  });
  for (const mode of ["PERSIST", "TRUNCATE"]) {
    it(`restores over a cleanly closed ${mode} rollback journal`, () => {
      const workspace = fixture({ owners: [{ id: "one", chats: 1 }] });
      const before = chatTitle(workspace.databaseFile);
      prepareWorkspaceUpgrade(workspace.plan());
      const db = new DatabaseSync(workspace.databaseFile);
      try { db.exec(`PRAGMA journal_mode=${mode}; UPDATE chats SET title='after'`); } finally { db.close(); }
      assert.ok(existsSync(workspace.databaseFile + "-journal"));
      const restored = restoreLatestWorkspaceSnapshot(workspace);
      assert.ok(restored.replacedBackupFile);
      assert.equal(chatTitle(restored.replacedBackupFile), "after");
      assert.equal(chatTitle(workspace.databaseFile), before);
    });
  }

  it("skips unreadable newer manifests for both preparation and restore, including equivalent paths", () => {
    const workspace = fixture({ owners: [{ id: "one", chats: 1 }] });
    const { snapshot } = prepareWorkspaceUpgrade(workspace.plan());
    assert.ok(snapshot);
    const broken = join(workspace.backupsDirectory, "9999-pre-upgrade");
    mkdirSync(broken);
    writeFileSync(join(broken, "snapshot.json"), "{");
    const databaseFile = workspace.databaseFile.replaceAll(sep, "/").replace("/app.db", "/./app.db");
    assert.equal(prepareWorkspaceUpgrade(workspace.plan({ databaseFile })).snapshot, null);
    assert.equal(restoreLatestWorkspaceSnapshot({ ...workspace, databaseFile }).restoredFrom, snapshot.directory);
    writeFileSync(join(snapshot.directory, "snapshot.json"), "invalid");
    assert.throws(() => restoreLatestWorkspaceSnapshot(workspace), /9999-pre-upgrade/);
  });
  it("restores the database that a failed upgrade replaced", () => {
    const workspace = fixture({
      owners: [{ id: "owner-single", email: "owner@example.invalid", chats: 2, memories: 1 }],
    });
    prepareWorkspaceUpgrade(workspace.plan());

    // Simulate a conversion that lost content.
    const database = new DatabaseSync(workspace.databaseFile);
    database.exec('DELETE FROM "chats"; DELETE FROM "memories";');
    database.close();

    const restored = restoreLatestWorkspaceSnapshot({
      databaseFile: workspace.databaseFile,
      backupsDirectory: workspace.backupsDirectory,
    });

    assert.ok(existsSync(restored.restoredFrom));
    assert.equal(readOwnerCounts(workspace.databaseFile, "owner-single").chats, 2);
    assert.equal(readOwnerCounts(workspace.databaseFile, "owner-single").memories, 1);
  });
});

function chatTitle(file: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare("SELECT title FROM chats").get()?.title; }
  finally { db.close(); }
}

// Preserve a committed database/WAL pair as it would be left by an abrupt exit.
function leaveCommittedWal(file: string, title: string) {
  const source = file + ".writer";
  copyFileSync(file, source);
  const db = new DatabaseSync(source);
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;");
    db.prepare("UPDATE chats SET title = ?").run(title);
    copyFileSync(source, file);
    copyFileSync(source + "-wal", file + "-wal");
  } finally { db.close(); }
}
