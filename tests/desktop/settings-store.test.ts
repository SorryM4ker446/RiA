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
const { app, safeStorage } = require("electron");
const { join } = require("node:path");
const { writeFileSync, readFileSync } = require("node:fs");
const { DesktopSettingsStore, includesServiceSettings } = require(${JSON.stringify(compiledStore)});
const { credentialRevisionEnv, hasAnyProviderKey, providerCredentials } = require(${JSON.stringify(join(repositoryRoot, "electron-dist", "model-providers.js"))});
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
      ['{"version":1,"encryptedOpenaiApiKey":false}', /unreadable.*restore a backup/],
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
    // A legacy credential and a custom connection can both outlive the OS key
    // that protected them. Preserve the original record for recovery.
    const recoveryFile = join(root, "credentials-recovery.json");
    const legacy = {
      id: "gateway-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", revision: "old-revision",
      name: "Old gateway", baseURL: "https://old.test/v1", protocol: "responses", modelId: "old-model",
      checks: { basic: true, stream: true, tools: true, result: true, image: false },
      encryptedKey: "unreadable-gateway-ciphertext",
    };
    const oldSettings = { version: 1, encryptedOpenrouterApiKey: "unreadable-provider-ciphertext", gateways: [legacy] };
    writeFileSync(recoveryFile, JSON.stringify(oldSettings));
    const recovery = new DesktopSettingsStore(recoveryFile);
    const initial = await recovery.getView();
    assert.equal(hasAnyProviderKey(initial), false);
    assert.deepEqual(initial.unreadableKeys, ["openrouter"]);
    assert.equal(initial.gateways[0].hasKey, false);
    assert.equal(JSON.stringify(initial).includes("ciphertext"), false);
    const initialEnv = await recovery.getServerEnvironment();
    assert.equal(initialEnv.OPENROUTER_API_KEY, "");
    const [unavailable] = JSON.parse(initialEnv.RIA_MODEL_GATEWAYS);
    assert.equal("apiKey" in unavailable || "encryptedKey" in unavailable, false);
    assert.equal(unavailable.id, legacy.id);
    assert.equal(unavailable.revision, legacy.revision);
    assert.deepEqual(unavailable.modelChecks, [{ modelId: legacy.modelId, checks: legacy.checks }]);
    assert.equal((await recovery.saveConfiguration({ closeBehaviour: "tray", openrouterApiKey: "" })).restarting, false);
    const preserved = JSON.parse(readFileSync(recoveryFile, "utf8"));
    assert.equal(preserved.encryptedOpenrouterApiKey, oldSettings.encryptedOpenrouterApiKey);
    assert.deepEqual(preserved.gateways, oldSettings.gateways);

    if (report.encryptionAvailable) {
      const credentialsFile = join(root, "credentials.json");
      const credentials = new DesktopSettingsStore(credentialsFile);
      assert.equal(hasAnyProviderKey(await credentials.getView()), false);
      assert.equal(includesServiceSettings({ locale: "zh-CN" }), false);
      const gateway = { name: "Example", protocol: "responses", baseURL: "https://example.test/v1/", apiKey: "offline-gateway-placeholder", modelId: "sample" };
      const saveGateway = draft => ({ gatewayChange: { action: "save", draft } });
      const mixed = await recovery.save({ ...saveGateway(gateway), deepseekApiKey: "offline-healthy" });
      assert.equal(hasAnyProviderKey(mixed), true);
      assert.deepEqual(mixed.unreadableKeys, ["openrouter"]);
      assert.equal(mixed.hasDeepseekApiKey, true);
      assert.deepEqual(mixed.gateways.map(row => row.hasKey), [false, true]);
      assert.equal(JSON.stringify(mixed).includes("offline-"), false);
      const reopenedRecovery = new DesktopSettingsStore(recoveryFile);
      const mixedEnv = await reopenedRecovery.getServerEnvironment();
      assert.equal(mixedEnv.OPENROUTER_API_KEY, "");
      assert.equal(mixedEnv.DEEPSEEK_API_KEY, "offline-healthy");
      assert.equal(JSON.parse(mixedEnv.RIA_MODEL_GATEWAYS)[1].apiKey, gateway.apiKey);
      const replaced = await reopenedRecovery.saveConfiguration({
        ...saveGateway({ ...mixed.gateways[0], apiKey: "offline-replacement" }), openrouterApiKey: "offline-restored",
      });
      assert.equal(replaced.restarting, true);
      assert.deepEqual(replaced.settings.unreadableKeys, []);
      assert.equal(replaced.settings.gateways[0].id, legacy.id);
      assert.notEqual(replaced.settings.gateways[0].revision, legacy.revision);
      assert.equal(replaced.settings.gateways[0].modelChecks, undefined);
      const repairedEnv = await new DesktopSettingsStore(recoveryFile).getServerEnvironment();
      assert.equal(repairedEnv.OPENROUTER_API_KEY, "offline-restored");
      assert.equal(JSON.parse(repairedEnv.RIA_MODEL_GATEWAYS)[0].apiKey, "offline-replacement");

      // The async key store can be temporarily unavailable even after startup.
      const available = safeStorage.isAsyncEncryptionAvailable;
      try {
        safeStorage.isAsyncEncryptionAvailable = async () => false;
        const locked = await recovery.getView();
        assert.equal(locked.encryptionAvailable, false);
        assert.equal(hasAnyProviderKey(locked), false);
        assert.deepEqual(locked.unreadableKeys, ["openrouter", "deepseek"]);
        const lockedEnv = await recovery.getServerEnvironment();
        assert.equal(lockedEnv.RIA_EXTENSION_KEY, "");
        assert.equal(lockedEnv.DEEPSEEK_API_KEY, "");
        assert.ok(JSON.parse(lockedEnv.RIA_MODEL_GATEWAYS).every(row => !("apiKey" in row)));
        await assert.rejects(recovery.save({ openrouterApiKey: "offline-restored" }), /encryption is not available/);
        await assert.rejects(recovery.save(saveGateway({ ...locked.gateways[1], apiKey: gateway.apiKey })), /encryption is not available/);
        const cleared = await recovery.saveConfiguration({
          clearOpenrouterApiKey: true, gatewayChange: { action: "delete", id: legacy.id, revision: locked.gateways[0].revision },
        });
        assert.equal(cleared.restarting, true);
        assert.deepEqual(cleared.settings.unreadableKeys, ["deepseek"]);
        assert.equal(cleared.settings.gateways.length, 1);
      } finally {
        safeStorage.isAsyncEncryptionAvailable = available;
      }
      const restored = saveGateway({ ...(await recovery.getView()).gateways[0], apiKey: gateway.apiKey });
      assert.equal((await recovery.saveConfiguration({ deepseekApiKey: "offline-healthy" })).restarting, true);
      assert.equal((await recovery.saveConfiguration(restored)).restarting, true);
      await recovery.getServerEnvironment();
      assert.equal((await recovery.saveConfiguration({ deepseekApiKey: "offline-healthy", ...restored })).restarting, false);
      const unlockedEnv = await new DesktopSettingsStore(recoveryFile).getServerEnvironment();
      assert.equal(unlockedEnv.OPENROUTER_API_KEY, "");
      assert.equal(unlockedEnv.DEEPSEEK_API_KEY, "offline-healthy");
      assert.equal(JSON.parse(unlockedEnv.RIA_MODEL_GATEWAYS)[0].apiKey, gateway.apiKey);
      assert.equal(unlockedEnv.RIA_EXTENSION_KEY, repairedEnv.RIA_EXTENSION_KEY);

      // An older installation may need its first wrapping key just as the
      // key store goes offline. Opening settings must still be possible.
      const upgradeFile = join(root, "upgrade.json");
      writeFileSync(upgradeFile, JSON.stringify(oldSettings));
      const encrypt = safeStorage.encryptStringAsync;
      try {
        safeStorage.encryptStringAsync = async () => { throw new Error("Credential store unavailable"); };
        const upgrade = new DesktopSettingsStore(upgradeFile);
        assert.equal((await upgrade.getServerEnvironment()).RIA_EXTENSION_KEY, "");
        assert.deepEqual(JSON.parse(readFileSync(upgradeFile, "utf8")), oldSettings);
        assert.deepEqual((await upgrade.getView()).unreadableKeys, ["openrouter"]);
      } finally {
        safeStorage.encryptStringAsync = encrypt;
      }

      assert.equal(includesServiceSettings(saveGateway(gateway)), true);
      const added = await credentials.saveConfiguration(saveGateway(gateway));
      assert.equal(added.restarting, true);
      assert.equal(hasAnyProviderKey(added.settings), true);
      const [first] = added.settings.gateways;
      assert.equal(first.baseURL, "https://example.test/v1");
      assert.equal(JSON.stringify(first).includes(gateway.apiKey), false);
      assert.equal(readFileSync(credentialsFile, "utf8").includes(gateway.apiKey), false);
      assert.equal((await credentials.saveConfiguration(saveGateway(first))).restarting, false);
      await assert.rejects(credentials.save(saveGateway({ ...first, baseURL: "https://another.test/v1" })));
      await assert.rejects(credentials.save(saveGateway({ ...first, protocol: "messages" })));
      await assert.rejects(credentials.save(saveGateway({ ...gateway, name: "EXAMPLE" })));
      const moved = await credentials.save(saveGateway({ ...first, apiKey: "second-offline-key", baseURL: "https://another.test/v1" }));
      assert.notEqual(first.id, moved.gateways[0].id);
      const [second] = moved.gateways;
      const reopenedGateway = new DesktopSettingsStore(credentialsFile);
      const [target] = JSON.parse((await reopenedGateway.getServerEnvironment()).RIA_MODEL_GATEWAYS);
      assert.equal(target.apiKey, "second-offline-key");
      assert.equal(target.id, second.id);
      const renamed = await reopenedGateway.save(saveGateway({ ...second, name: "Changed" }));
      await assert.rejects(credentials.save({ gatewayChange: { action: "delete", id: second.id, revision: second.revision } }));
      const deleted = await credentials.save({ gatewayChange: { action: "delete", id: second.id, revision: renamed.gateways[0].revision } });
      assert.equal(hasAnyProviderKey(deleted), false);
      assert.equal((await credentials.getServerEnvironment()).RIA_MODEL_GATEWAYS, "[]");

      // Metadata edits and fresh tests share the credential. A stale view
      // submitted with a replacement key cannot grant the new key capabilities.
      const probes = new DesktopSettingsStore(join(root, "probe-credentials.json"));
      const prior = { modelId: gateway.modelId, checks: legacy.checks };
      const initial = await probes.saveConfiguration(saveGateway({ ...gateway, modelChecks: [prior], imageModelId: "art", imageEditing: true }));
      assert.deepEqual(initial.refreshProviders, []);
      const [savedProbe] = initial.settings.gateways;
      const revisionEnv = credentialRevisionEnv(savedProbe.id);
      const oldRevision = (await probes.getServerEnvironment())[revisionEnv];
      assert.ok(oldRevision && !JSON.stringify(initial).includes(oldRevision));
      const same = await probes.saveConfiguration(saveGateway({ ...savedProbe, apiKey: gateway.apiKey, modelChecks: undefined, imageEditing: undefined }));
      assert.equal(same.restarting, false);
      assert.deepEqual(same.refreshProviders, []);
      // A saved-account check can be cleared or updated before the user
      // re-enters that same key and tests an additional model.
      const edits = new DesktopSettingsStore(join(root, "edited-credentials.json"));
      const otherModel = { ...prior, modelId: "other" };
      const [beforeEdit] = (await edits.save(saveGateway({ ...gateway, modelChecks: [prior, otherModel],
        imageModelId: "art", imageEditing: true }))).gateways;
      const revised = { ...otherModel, checks: { ...otherModel.checks, image: true } };
      const newCheck = { ...prior, modelId: "new" };
      const updated = await edits.saveConfiguration({ gatewayChange: {
        action: "save", draft: { ...beforeEdit, apiKey: gateway.apiKey, modelChecks: [revised], imageEditing: undefined },
        testedWithKey: { modelChecks: [newCheck] },
      } });
      assert.deepEqual(updated.refreshProviders, []);
      assert.deepEqual(updated.settings.gateways[0].modelChecks, [revised, newCheck]);
      assert.equal(updated.settings.gateways[0].imageEditing, undefined);
      const changedName = await probes.saveConfiguration(saveGateway({ ...savedProbe, name: "Renamed" }));
      assert.deepEqual(changedName.refreshProviders, []);
      assert.equal((await probes.getServerEnvironment())[revisionEnv], oldRevision);
      const [renamedProbe] = changedName.settings.gateways;
      assert.deepEqual(renamedProbe.modelChecks, [prior]);
      assert.equal(renamedProbe.imageEditing, true);
      const rotated = await probes.saveConfiguration(saveGateway({ ...renamedProbe, apiKey: "new-placeholder" }));
      assert.deepEqual(rotated.refreshProviders, [savedProbe.id]);
      assert.notEqual((await probes.getServerEnvironment())[revisionEnv], oldRevision);
      const [unverified] = rotated.settings.gateways;
      assert.equal(unverified.modelChecks, undefined);
      assert.equal(unverified.imageEditing, undefined);
      const fresh = { ...prior, modelId: "new-sample" };
      const retested = await probes.saveConfiguration({ gatewayChange: {
        action: "save", draft: { ...unverified, apiKey: gateway.apiKey, modelChecks: [prior], imageEditing: true },
        testedWithKey: { modelChecks: [fresh], imageEditing: false },
      } });
      const [verified] = retested.settings.gateways;
      assert.deepEqual(verified.modelChecks, [fresh]);
      assert.equal(verified.imageEditing, false);
      const currentRevision = (await probes.getServerEnvironment())[revisionEnv];
      const movedProbe = await probes.saveConfiguration(saveGateway({ ...verified, apiKey: gateway.apiKey, baseURL: "https://other.test/v1" }));
      assert.deepEqual(movedProbe.refreshProviders, []);
      const [other] = movedProbe.settings.gateways;
      assert.notEqual(other.id, verified.id);
      assert.equal(other.modelChecks, undefined);
      assert.equal(other.imageEditing, undefined);
      assert.notEqual((await probes.getServerEnvironment())[credentialRevisionEnv(other.id)], currentRevision);

      const saved = Object.fromEntries(providerCredentials.map(field => [field.input, "offline-" + field.id]));
      const allKeys = await credentials.save(saved);
      assert.ok(allKeys.hasOpenrouterApiKey && allKeys.hasDeepseekApiKey && allKeys.hasOpenaiApiKey && allKeys.hasAnthropicApiKey);
      const environment = await new DesktopSettingsStore(credentialsFile).getServerEnvironment();
      const encrypted = JSON.parse(readFileSync(credentialsFile, "utf8"));
      assert.ok(encrypted.encryptedOpenrouterApiKey && encrypted.encryptedDeepseekApiKey);
      assert.equal(environment.OPENROUTER_API_KEY, "offline-openrouter");
      assert.equal(environment.DEEPSEEK_API_KEY, "offline-deepseek");
      assert.equal(environment.OPENAI_API_KEY, "offline-openai");
      assert.equal(environment.ANTHROPIC_API_KEY, "offline-anthropic");
      for (const field of providerCredentials) {
        assert.equal(includesServiceSettings({ [field.input]: "new" }), true);
        assert.equal(includesServiceSettings({ [field.clear]: true }), true);
        const before = readFileSync(credentialsFile, "utf8");
        for (const invalid of ["   ", "a b", "a" + String.fromCharCode(0) + "b", "a".repeat(4097), 42, null]) {
          await assert.rejects(credentials.saveConfiguration({ [field.input]: invalid, closeBehaviour: "tray" }), /Invalid .* API key/);
        }
        await assert.rejects(credentials.saveConfiguration({ [field.clear]: "false" }), /Invalid API key deletion/);
        assert.equal(readFileSync(credentialsFile, "utf8"), before);
        const untouched = await credentials.saveConfiguration({ [field.input]: "" });
        assert.equal(untouched.restarting, false);
        assert.deepEqual(untouched.refreshProviders, []);
        assert.equal((await credentials.getServerEnvironment())[credentialRevisionEnv(field.id)], environment[credentialRevisionEnv(field.id)]);
        const input = { [field.input]: "  " + field.id + "-replacement  " };
        const replacedKey = await credentials.saveConfiguration(input);
        assert.equal(replacedKey.restarting, true);
        assert.deepEqual(replacedKey.refreshProviders, [field.id]);
        const changed = await credentials.getServerEnvironment();
        const unchanged = await credentials.saveConfiguration(input);
        assert.equal(unchanged.restarting, false);
        assert.deepEqual(unchanged.refreshProviders, []);
        const savedAgain = await new DesktopSettingsStore(credentialsFile).getServerEnvironment();
        assert.equal(savedAgain[field.apiKeyEnv], field.id + "-replacement");
        const cleared = await credentials.saveConfiguration({ ...input, [field.clear]: true });
        assert.equal(cleared.restarting, true);
        assert.deepEqual(cleared.refreshProviders, []);
        const remaining = await credentials.getServerEnvironment();
        const revision = credentialRevisionEnv(field.id);
        assert.ok(environment[revision] && changed[revision] && environment[revision] !== changed[revision]);
        assert.equal(savedAgain[revision], changed[revision]);
        assert.equal(remaining[revision], "");
        assert.equal(JSON.stringify(unchanged).includes(changed[revision]), false);
        for (const other of providerCredentials) {
          assert.equal(cleared.settings[other.configured], other !== field);
          assert.equal(remaining[other.apiKeyEnv], other === field ? "" : saved[other.input]);
        }
        await credentials.save({ [field.input]: saved[field.input] });
      }
      const boundary = new DesktopSettingsStore(join(root, "boundary.json"));
      await boundary.save({ openaiApiKey: "  " + "!".repeat(4096) + " " });
      assert.equal((await boundary.getServerEnvironment()).OPENAI_API_KEY, "!".repeat(4096));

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
