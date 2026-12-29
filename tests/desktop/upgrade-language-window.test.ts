import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { resolveInstalledElectron } from "../../scripts/resolve-installed-electron.mjs";
import { createLegacyWorkspace } from "../helpers/legacy-workspace";
import { createTempDirectory } from "../helpers/temp-directory";

// Exercise the real startup path before any renderer or migration runs.
// Capture the native dialog arguments so unattended runs never wait for a click.
for (const [locale, saved, system] of [
  ["en-US", true, ["zh-CN"]], ["zh-CN", true, ["en-US"]],
  ["en-US", false, ["de-DE"]], ["zh-CN", false, ["de-DE", "zh-Hant", "en-US"]],
] as const) {
  test(`desktop startup uses the ${saved ? "saved" : "fallback"} ${locale} preference before choosing a legacy account`, { skip: process.platform !== "win32" }, t => {
    const { root, remove } = createTempDirectory("ria-upgrade-locale-");
    t.after(remove);
    const data = join(root, "旧工作区"), profile = join(root, "profile");
    const { databaseFile } = createLegacyWorkspace(data, { owners: [{ id: "one", chats: 1 }, { id: "two", chats: 1 }] });
    const original = readFileSync(databaseFile);
    mkdirSync(profile);
    if (saved) {
      mkdirSync(join(data, "config"));
      writeFileSync(join(data, "config/settings.json"), JSON.stringify({ version: 1, locale }));
    }
    const resultFile = join(root, "dialog.json"), script = join(root, "startup.cjs");
    writeFileSync(script, `
      const { app, dialog } = require("electron");
      app.getPreferredSystemLanguages = () => ${JSON.stringify(system)};
      dialog.showErrorBox = (title, message) => require("node:fs").writeFileSync(${JSON.stringify(resultFile)}, JSON.stringify({ title, message }));
      require(${JSON.stringify(resolve("electron-dist/main.js"))});
    `);
    const env: NodeJS.ProcessEnv = {
      ...process.env, DESKTOP_DATA_DIR: data, DESKTOP_USER_DATA_DIR: profile, DESKTOP_PROJECT_ROOT: root,
      DESKTOP_FORCE_PACKAGED: "0", DESKTOP_SMOKE_TEST: "0", LOCAL_DATABASE_FILE: databaseFile, LOCAL_WORKSPACE_OWNER: "",
    };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = spawnSync(resolveInstalledElectron(), [script, "--user-data-dir=" + profile], { env, encoding: "utf8", windowsHide: true, timeout: 20_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    const { title, message } = JSON.parse(readFileSync(resultFile, "utf8"));
    assert.match(title, locale === "zh-CN" ? /启动失败/ : /failed to start/);
    assert.match(message, locale === "zh-CN" ? /选择要保留的旧账户/ : /Choose a previous account/);
    assert.equal(message.split(join(data, "backups", "workspace-adoption.json")).length - 1, 1);
    assert.ok(message.includes("one") && message.includes("two"));
    assert.deepEqual(readFileSync(databaseFile), original);

    if (!saved) return;
    // With a valid choice the same fixture now reaches the missing migration directory.
    const next = spawnSync(resolveInstalledElectron(), [script, "--user-data-dir=" + profile], {
      env: { ...env, LOCAL_WORKSPACE_OWNER: "two" }, encoding: "utf8", windowsHide: true, timeout: 20_000,
    });
    assert.ifError(next.error);
    assert.equal(next.status, 1, next.stderr);
    const failure = JSON.parse(readFileSync(resultFile, "utf8"));
    assert.match(failure.message, locale === "zh-CN" ? /无法迁移工作区数据库/ : /Could not migrate the workspace database/);
    assert.ok(failure.message.includes(databaseFile));
    assert.match(failure.message, /ENOENT/);
    assert.ok(failure.message.includes(join(root, "src", "db", "migrations")));
  });
}
