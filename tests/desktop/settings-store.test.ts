import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
// The resolver is untyped JavaScript under scripts/, so it resolves as an implicit any.
import { resolveInstalledElectron } from "../../scripts/resolve-installed-electron.mjs";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const compiledStore = join(repositoryRoot, "electron-dist", "settings.js");

/*
 * The settings record is written by two callers: the settings screen, and the
 * debounced window geometry on every move and resize. Both are read-modify-write
 * of the same file, so the two failures this covers were both silent — a card that
 * sends one field wiped the others, and two overlapping writes each wrote back
 * the snapshot they took before the other one landed.
 *
 * The store reaches for `safeStorage`, so it can only be exercised inside a real
 * Electron process; the store itself is plain and has no other Electron coupling.
 */
const runner = `
const { app } = require("electron");
const { join } = require("node:path");
const { writeFileSync, readFileSync } = require("node:fs");
const { DesktopSettingsStore } = require(${JSON.stringify(compiledStore)});
const assert = require("node:assert/strict");

const root = __dirname;
const bounds = { x: 120, y: 80, width: 1180, height: 820 };

function finish(report, code) {
  writeFileSync(join(root, "report.json"), JSON.stringify(report));
  app.exit(code);
}

app.whenReady().then(async () => {
  const report = { encryptionAvailable: false, partialSave: null, concurrentWrites: null, extensionKeyStable: false, extensionKeyEncrypted: false, unreadableExtensionKeyIsolated: false, defaultLocale: null, defaultAutoCheckUpdates: null, savedLocale: null, invalidLocaleRejected: false, retiredSearchKeyDropped: false, error: null };
  try {
    // Each case gets its own file: the first must not depend on what the second left.
    const systemFile = join(root, "system.json");
    for (const [languages, expected] of [[["zh-Hans-CN", "en-US"], "zh-CN"], [["zh-TW"], "zh-CN"], [["en-GB", "zh-CN"], "en-US"], [["fr-FR", "zh-CN"], "zh-CN"], [["fr-FR"], "en-US"], [[], "en-US"]]) {
      const system = new DesktopSettingsStore(systemFile, languages);
      assert.equal(system.getLocale(), expected);
      assert.equal((await system.getView()).locale, expected);
    }
    const automatic = new DesktopSettingsStore(systemFile, ["en-GB"]);
    await automatic.save({ closeBehaviour: "tray" });
    assert.equal(JSON.parse(readFileSync(systemFile, "utf8")).locale, undefined);
    assert.equal(new DesktopSettingsStore(systemFile, ["zh-CN"]).getLocale(), "zh-CN");
    await automatic.save({ locale: "en-US" });
    assert.equal(new DesktopSettingsStore(systemFile, ["zh-CN"]).getLocale(), "en-US");
    const preferred = app.getPreferredSystemLanguages().find(language => /^(zh|en)(-|$)/i.test(language));
    assert.equal(new DesktopSettingsStore(join(root, "native-system.json")).getLocale(), /^zh/i.test(preferred || "") ? "zh-CN" : "en-US");
    // A downgrade can encounter the new file on startup or after a window has opened.
    const protectedFile = join(root, "protected.json");
    const protectedStore = new DesktopSettingsStore(protectedFile, ["en-US"]);
    await protectedStore.save({ closeBehaviour: "tray" });
    await protectedStore.saveWindowBounds(bounds);
    assert.equal((await protectedStore.getView()).closeBehaviour, "tray");
    const extended = { version: 1, future: { enabled: true }, taskNotifications: { future: "new-event" } };
    writeFileSync(protectedFile, JSON.stringify(extended));
    await protectedStore.saveWindowBounds(bounds);
    await protectedStore.save({ taskNotifications: { "task-finished": false } });
    const expected = { ...extended, windowBounds: bounds, taskNotifications: { future: "new-event", "task-finished": false } };
    await assert.rejects(protectedStore.save({ windowBounds: { ...bounds, width: "wide" } }), /Invalid desktop settings/);
    assert.deepEqual(JSON.parse(readFileSync(protectedFile, "utf8")), expected);
    for (const [original, recovery] of [
      ['{"version":2,"future":{"keep":true}}', /version 2.*compatible backup/],
      ['{"version":1', /unreadable.*restore a backup/],
      ['{"version":1,"globalHotkey":42}', /unreadable.*restore a backup/],
      ['{"version":1,"encryptedExtensionKey":null}', /unreadable.*restore a backup/],
      ['{"version":1,"autoCheckUpdates":"false"}', /unreadable.*restore a backup/],
      ['{"version":1,"windowBounds":{"x":0,"y":2,"height":712}}', /unreadable.*restore a backup/],
      ['{"version":1,"taskNotifications":[]}', /unreadable.*restore a backup/],
      ['{"version":1,"taskNotifications":{"task-finished":1}}', /unreadable.*restore a backup/],
      ['{"unversioned":true}', /unreadable.*restore a backup/],
      ['null', /unreadable.*restore a backup/],
    ]) {
      writeFileSync(protectedFile, original);
      assert.throws(() => protectedStore.getLocale(), recovery);
      await assert.rejects(protectedStore.getServerEnvironment(), recovery);
      await assert.rejects(protectedStore.saveWindowBounds(bounds), recovery);
      await assert.rejects(protectedStore.save({ autoCheckUpdates: false }), recovery);
      assert.equal(readFileSync(protectedFile, "utf8"), original);
    }
    writeFileSync(protectedFile, '{"version":1,"closeBehaviour":"tray"}');
    const newer = '{"version":3,"other":true}';
    await assert.rejects(protectedStore.saveConfiguration({ outboundProxyUrl: "http://proxy.invalid" }, {
      acquire: async () => writeFileSync(protectedFile, newer), assertCurrent() {},
    }), /version 3/);
    assert.equal(readFileSync(protectedFile, "utf8"), newer);
    assert.throws(() => new DesktopSettingsStore(protectedFile, ["zh-CN"]).getLocale(), /不支持.*备份/);
    const card = new DesktopSettingsStore(join(root, "card.json"), ["zh-CN"]);
    await card.save({
      outboundProxyUrl: "http://proxy.internal:8080",
      openrouterSiteName: "Example Corp",
      openrouterHttpReferer: "https://example.invalid/app",
    });
    report.defaultLocale = (await card.getView()).locale;
    report.defaultAutoCheckUpdates = (await card.getView()).autoCheckUpdates;
    assert.equal((await card.getView()).webFakeIpDoh, false);
    assert.equal((await card.getServerEnvironment()).RIA_WEB_FAKE_IP_DOH, "0");
    await card.save({ webFakeIpDoh: true });
    await card.save({ locale: "en-US" });
    // What the close-behaviour card and the hotkey picker each send on their own.
    await card.save({ closeBehaviour: "tray" });
    await card.save({ globalHotkey: "Ctrl+Shift+R" });
    await card.save({ autoCheckUpdates: false });
    report.defaultTaskNotifications = { finished: card.showsTaskNotice("task-finished"), unknown: card.showsTaskNotice("from-a-later-version") };
    await card.save({ taskNotifications: { "task-finished": false } });
    // A second toggle keeps the first.
    await card.save({ taskNotifications: { "task-failed": false, "not-an-event": false } });
    report.mutedFinished = card.showsTaskNotice("task-finished");
    report.partialSave = await card.getView();
    const reopenedCard = new DesktopSettingsStore(join(root, "card.json"));
    assert.equal((await reopenedCard.getView()).webFakeIpDoh, true);
    assert.equal((await reopenedCard.getServerEnvironment()).RIA_WEB_FAKE_IP_DOH, "1");
    await reopenedCard.save({ webFakeIpDoh: false });
    assert.equal((await reopenedCard.getServerEnvironment()).RIA_WEB_FAKE_IP_DOH, "0");
    report.savedLocale = (await reopenedCard.getView()).locale;
    try { await card.save({ locale: "invalid" }); } catch { report.invalidLocaleRejected = (await card.getView()).locale === "en-US"; }
    // Search runs through the model providers; a key saved for the former
    // separate search service is neither reported, exported nor kept.
    const retiredFile = join(root, "retired-search-key.json");
    writeFileSync(retiredFile, JSON.stringify({ version: 1, encryptedTavilyApiKey: "retired-search-key", openrouterSiteName: "Kept" }));
    const retired = new DesktopSettingsStore(retiredFile, ["zh-CN"]);
    const retiredView = await retired.getView();
    const retiredEnvironment = await retired.getServerEnvironment();
    await retired.save({ closeBehaviour: "tray" });
    const retiredStored = JSON.parse(readFileSync(retiredFile, "utf8"));
    report.retiredSearchKeyDropped = !("hasTavilyApiKey" in retiredView) && !("TAVILY_API_KEY" in retiredEnvironment)
      && !("encryptedTavilyApiKey" in retiredStored) && retiredStored.openrouterSiteName === "Kept";

    const concurrent = new DesktopSettingsStore(join(root, "concurrent.json"));
    report.encryptionAvailable = (await concurrent.getView()).encryptionAvailable;
    if (report.encryptionAvailable) {
      // The credential path is the one that awaits mid-write, which is what makes
      // the two writers overlap: the snapshot is taken, then the write pauses on
      // encryption while the geometry write lands, then the stale snapshot returns.
      const effective = new DesktopSettingsStore(join(root, "effective.json"));
      let acquisitions = 0;
      const guard = { acquire: async () => { acquisitions++; }, assertCurrent() {} };
      const input = { openrouterApiKey: "settings-store-regression-key", outboundProxyUrl: "http://proxy.invalid" };
      assert.equal((await effective.saveConfiguration(input, guard)).restarting, true);
      assert.equal((await effective.saveConfiguration({ ...input, outboundProxyUrl: " http://proxy.invalid/ ", openrouterSiteName: "RiA Desktop", clearDeepseekApiKey: true }, guard)).restarting, false);
      assert.equal(acquisitions, 1);
      await assert.rejects(effective.saveConfiguration({ clearOpenrouterApiKey: true }, { ...guard, async acquire() { throw new Error("busy"); } }), /busy/);
      assert.equal((await effective.getView()).hasOpenrouterApiKey, true);
      await assert.rejects(effective.saveConfiguration({ openrouterSiteName: "Draft" }, {
        ...guard, async acquire() { await new DesktopSettingsStore(join(root, "effective.json")).save({ openrouterSiteName: "Updated" }); },
      }), /settings changed/);
      assert.equal((await effective.getView()).openrouterSiteName, "Updated");
      const savingKey = concurrent.save({ openrouterApiKey: "settings-store-regression-key" });
      await concurrent.saveWindowBounds(bounds);
      await savingKey;
      report.concurrentWrites = await concurrent.getView();
      const firstEnvironment = await concurrent.getServerEnvironment();
      const reopened = new DesktopSettingsStore(join(root, "concurrent.json"));
      const secondEnvironment = await reopened.getServerEnvironment();
      report.extensionKeyStable = Buffer.from(firstEnvironment.RIA_EXTENSION_KEY, "base64").length === 32 && firstEnvironment.RIA_EXTENSION_KEY === secondEnvironment.RIA_EXTENSION_KEY;
      report.extensionKeyEncrypted = !readFileSync(join(root, "concurrent.json"), "utf8").includes(firstEnvironment.RIA_EXTENSION_KEY) && !JSON.stringify(await reopened.getView()).includes(firstEnvironment.RIA_EXTENSION_KEY);
      const damagedFile = join(root, "damaged-extension-key.json");
      writeFileSync(damagedFile, JSON.stringify({ version: 1, encryptedExtensionKey: "not-a-valid-encrypted-key", openrouterSiteName: "Retained workspace" }));
      const damaged = new DesktopSettingsStore(damagedFile);
      report.unreadableExtensionKeyIsolated = (await damaged.getServerEnvironment()).RIA_EXTENSION_KEY === "" && (await damaged.getView()).openrouterSiteName === "Retained workspace" && JSON.parse(readFileSync(damagedFile, "utf8")).encryptedExtensionKey === "not-a-valid-encrypted-key";
    }
    finish(report, 0);
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
    finish(report, 1);
  }
});
`;

test("a settings card that sends one field does not wipe the fields beside it", {
  timeout: 60_000,
}, () => {
  assert.ok(existsSync(compiledStore), "electron-dist must be compiled before this test runs");
  const root = mkdtempSync(join(tmpdir(), "ria-settings-card-"));
  try {
    const runnerFile = join(root, "runner.js");
    writeRunner(runnerFile);
    const result = spawnSync(resolveInstalledElectron(), [runnerFile, "--user-data-dir=" + join(root, "profile")], {
      // Electron helpers can briefly retain the working directory after exit.
      // The runner uses __dirname for data, so its disposable directory need not be cwd.
      cwd: repositoryRoot, env: electronEnvironment(), encoding: "utf8", windowsHide: true, timeout: 45_000,
    });
    assert.ifError(result.error);
    const report = readReport(root, result);
    assert.equal(report.error, null, `The settings store runner failed: ${report.error}\n${result.stderr || ""}`);
    assert.ok(report.partialSave, "The settings store produced no report");
    // Every one of these was normalised to an empty string by a save that never
    // mentioned it, so a proxied installation lost its proxy without an error.
    assert.equal(report.partialSave.outboundProxyUrl, "http://proxy.internal:8080/");
    assert.equal(report.partialSave.openrouterSiteName, "Example Corp");
    assert.equal(report.partialSave.openrouterHttpReferer, "https://example.invalid/app");
    // And the fields the cards did send still took.
    assert.equal(report.partialSave.closeBehaviour, "tray");
    assert.equal(report.partialSave.globalHotkey, "Ctrl+Shift+R");
    // Update checks are on until turned off, and turning them off is kept.
    assert.equal(report.defaultAutoCheckUpdates, true);
    assert.equal(report.partialSave.autoCheckUpdates, false);
    // Task notifications are on until turned off, one event at a time.
    assert.deepEqual(report.defaultTaskNotifications, { finished: true, unknown: true });
    assert.equal(report.mutedFinished, false);
    assert.deepEqual(report.partialSave.taskNotifications, { "task-finished": false, "task-unverified": true, "task-failed": false, "task-needs-approval": true, "task-skipped": true, "task-missed": true });
    assert.equal(report.defaultLocale, "zh-CN");
    assert.equal(report.savedLocale, "en-US");
    assert.equal(report.partialSave.locale, "en-US");
    assert.equal(report.invalidLocaleRejected, true);
    assert.equal(report.retiredSearchKeyDropped, true);
  } finally {
    if (resolve(dirname(root)) !== resolve(tmpdir())) throw new Error("Unexpected test directory");
    rmSync(root, { recursive: true, force: true });
  }
});

test("a key save and a window-geometry save in flight together both survive", {
  timeout: 60_000,
}, () => {
  assert.ok(existsSync(compiledStore), "electron-dist must be compiled before this test runs");
  const root = mkdtempSync(join(tmpdir(), "ria-settings-race-"));
  try {
    const runnerFile = join(root, "runner.js");
    writeRunner(runnerFile);
    const result = spawnSync(resolveInstalledElectron(), [runnerFile, "--user-data-dir=" + join(root, "profile")], {
      cwd: repositoryRoot, env: electronEnvironment(), encoding: "utf8", windowsHide: true, timeout: 45_000,
    });
    assert.ifError(result.error);
    const report = readReport(root, result);
    assert.equal(report.error, null, `The settings store runner failed: ${report.error}\n${result.stderr || ""}`);
    if (!report.encryptionAvailable) return;
    assert.ok(report.concurrentWrites, "The settings store produced no concurrency report");
    assert.equal(report.concurrentWrites.hasOpenrouterApiKey, true);
    // Without serialising the writers, the geometry write lands during the
    // encryption and is then overwritten by the snapshot taken before it.
    assert.deepEqual(report.concurrentWrites.windowBounds, { x: 120, y: 80, width: 1180, height: 820 });
    assert.equal(report.extensionKeyStable, true);
    assert.equal(report.extensionKeyEncrypted, true);
    assert.equal(report.unreadableExtensionKeyIsolated, true);
  } finally {
    if (resolve(dirname(root)) !== resolve(tmpdir())) throw new Error("Unexpected test directory");
    rmSync(root, { recursive: true, force: true });
  }
});

type SettingsReport = {
  defaultLocale: string | null;
  defaultAutoCheckUpdates: boolean | null;
  defaultTaskNotifications?: { finished: boolean; unknown: boolean };
  mutedFinished?: boolean;
  savedLocale: string | null;
  invalidLocaleRejected: boolean;
  retiredSearchKeyDropped: boolean;
  error: string | null;
  encryptionAvailable: boolean;
  extensionKeyStable: boolean;
  extensionKeyEncrypted: boolean;
  unreadableExtensionKeyIsolated: boolean;
  partialSave: Record<string, never> | null;
  concurrentWrites: Record<string, never> | null;
};

function writeRunner(path: string) {
  writeFileSync(path, runner, "utf8");
}

function electronEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env };
  delete environment.ELECTRON_RUN_AS_NODE;
  return environment;
}

function readReport(root: string, result: { stdout: string; stderr: string }): SettingsReport {
  const reportFile = join(root, "report.json");
  assert.ok(existsSync(reportFile), `Electron must report a result.\n${result.stdout || ""}\n${result.stderr || ""}`);
  return JSON.parse(readFileSync(reportFile, "utf8")) as SettingsReport;
}
