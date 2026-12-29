import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { planWorkspaceUpgrade, prepareWorkspaceUpgrade, restoreLatestWorkspaceSnapshot } from "../../electron/workspace-upgrade-core";
import { readSnapshotManifest, restoreWorkspaceSnapshot, verifyWorkspaceSnapshot } from "../../electron/workspace-snapshot";
import { createLegacyWorkspace } from "../helpers/legacy-workspace";
import { createTempDirectory } from "../helpers/temp-directory";

function fixture(t: TestContext, locale: "zh-CN" | "en-US") {
  const { root, remove } = createTempDirectory("ria-upgrade-language-");
  t.after(remove);
  const databaseFile = join(root, "工作区.db");
  const backupsDirectory = join(root, "备份");
  const plan = (ownerId = "", adoptOwnerId?: string) => planWorkspaceUpgrade({
    runtime: "test", checkoutRoot: root, includeOtherWorkspaces: false,
    databaseFile, backupsDirectory, mediaDirectory: null, locale, adoptOwnerId,
    environment: { NODE_ENV: "test", LOCAL_WORKSPACE_OWNER: ownerId },
  });
  return { root, databaseFile, backupsDirectory, plan };
}

for (const locale of ["zh-CN", "en-US"] as const) {
  const english = locale === "en-US";

  test(`upgrade distinguishes a fresh, converted and unreadable database in ${locale}`, t => {
    const { databaseFile, backupsDirectory, plan } = fixture(t, locale);
    const fresh = plan();
    assert.equal(fresh.state, "ready");
    assert.equal(fresh.needsConversion, false);
    assert.match(fresh.message, english ? /No previous data/ : /未发现旧数据/);
    assert.equal(existsSync(databaseFile), false);
    const db = new DatabaseSync(databaseFile);
    try {
      assert.match(plan().message, english ? /No saved content/ : /没有业务内容/);
      db.exec("CREATE TABLE notes (id TEXT)");
    } finally { db.close(); }
    const converted = plan();
    assert.equal(converted.state, "ready");
    assert.equal(converted.needsConversion, false);
    assert.match(converted.message, english ? /already a single-user workspace/ : /已经是单用户工作区/);

    writeFileSync(databaseFile, "damaged database");
    const blocked = plan("selected");
    assert.equal(blocked.state, "needs-review");
    assert.equal(blocked.inventory.decision.action, "review");
    assert.match(blocked.message, english ? /Could not read 1 data file/ : /无法读取 1 个数据文件/);
    assert.ok(blocked.message.includes(databaseFile));
    const reason = blocked.inventory.datasets[0].unreadableReason;
    assert.ok(reason && blocked.message.includes(reason));
    assert.equal(prepareWorkspaceUpgrade(blocked), blocked);
    assert.equal(readFileSync(databaseFile, "utf8"), "damaged database");
    assert.equal(existsSync(backupsDirectory), false, "planning and refused preparation must not create the backup folder");
  });

  test(`a saved choice precedes the environment and a proposed override remains read-only in ${locale}`, t => {
    const { root, databaseFile, backupsDirectory, plan } = fixture(t, locale);
    createLegacyWorkspace(root, { databaseFile, owners: [{ id: "first", chats: 1 }, { id: "second", chats: 1 }] });
    const original = readFileSync(databaseFile);
    const selection = join(backupsDirectory, "workspace-adoption.json");
    mkdirSync(backupsDirectory, { recursive: true });
    writeFileSync(selection, JSON.stringify({ ownerId: "first" }));
    assert.equal(plan("second").adoptionOwner?.id, "first");
    for (const invalid of ['{"ownerId":"missing"}', '{"ownerId":"!"}', '{"ownerId":""}', '{"ownerId":123}', "{"]) {
      writeFileSync(selection, invalid);
      const blocked = plan("second");
      assert.equal(blocked.state, "needs-owner-choice");
      assert.equal(blocked.adoptionOwner, null);
      assert.ok(blocked.message.includes(selection));
      assert.match(blocked.message, english ? /move the file aside before setting LOCAL_WORKSPACE_OWNER/ : /先移走该文件再设置 LOCAL_WORKSPACE_OWNER/);
      assert.equal(prepareWorkspaceUpgrade(blocked), blocked);
      assert.equal(plan("first", "second").adoptionOwner?.id, "second");
      assert.equal(readFileSync(selection, "utf8"), invalid);
    }
    assert.deepEqual(readFileSync(databaseFile), original);
  });

  test(`account selection and snapshot diagnostics preserve identifiers and paths in ${locale}`, t => {
    const { root, databaseFile, plan } = fixture(t, locale);
    createLegacyWorkspace(root, { databaseFile, owners: [{ id: "first", chats: 1 }, { id: "second", chats: 1 }] });
    assert.match(plan().inventory.decision.reason, english ? /Multiple previous accounts/ : /多个含业务内容的旧账户/);
    assert.match(plan("invalid!").message, english ? /invalid/ : /不支持的字符/);
    assert.match(plan("unknown").message, english ? /unknown was not found/ : /unknown 不在/);
    const prepared = prepareWorkspaceUpgrade(plan("second"));
    const snapshot = prepared.snapshot;
    assert.ok(snapshot);
    assert.equal(snapshot.manifest.adoptedOwner?.id, "second");
    assert.match(prepared.message, english ? /selected account second.*Created a pre-upgrade snapshot/ : /旧账户 second.*已创建升级前快照/);
    assert.ok(prepared.message.includes(snapshot.directory));
    assert.match(prepareWorkspaceUpgrade(plan()).message, english ? /Reused the existing snapshot/ : /复用已有快照/);

    const original = readFileSync(databaseFile);
    writeFileSync(snapshot.databaseFile, "invalid database");
    const verification = verifyWorkspaceSnapshot(snapshot.directory, locale);
    assert.equal(verification.ok, false);
    const diagnostics = verification.problems.join(" ");
    assert.match(diagnostics, english ? /size mismatch.*checksum mismatch.*Could not read/ : /大小不一致.*校验值不一致.*无法读取/);
    assert.ok(diagnostics.includes(snapshot.databaseFile));
    assert.throws(() => restoreWorkspaceSnapshot({
      snapshotDirectory: snapshot.directory, targetDatabaseFile: databaseFile, locale,
    }), english ? /Snapshot verification failed/ : /快照未通过校验/);
    assert.deepEqual(readFileSync(databaseFile), original);

    assert.throws(() => restoreLatestWorkspaceSnapshot({ databaseFile, backupsDirectory: prepared.backupsDirectory, locale }), (error: Error) => {
      assert.ok(error.message.includes(snapshot.directory));
      assert.ok(error.message.includes(databaseFile));
      assert.ok(error.message.includes(verification.problems[0]));
      return true;
    });
    assert.deepEqual(readFileSync(databaseFile), original);
    const manifestFile = join(snapshot.directory, "snapshot.json");
    writeFileSync(manifestFile, "{");
    assert.throws(() => readSnapshotManifest(snapshot.directory, locale), (error: Error) => {
      assert.match(error.message, english ? /Could not read the snapshot manifest/ : /无法读取快照清单/);
      assert.ok(error.message.includes(manifestFile));
      assert.ok(error.cause instanceof SyntaxError && error.message.includes(error.cause.message));
      return true;
    });
  });
}
