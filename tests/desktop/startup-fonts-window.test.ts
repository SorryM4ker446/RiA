import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { resolveInstalledElectron } from "../../scripts/resolve-installed-electron.mjs";
import { createTempDirectory } from "../helpers/temp-directory";

for (const missing of [false, true]) {
  test(`startup windows work ${missing ? "with missing packaged fonts" : "with local fonts before the first build"}`, {
    skip: process.platform !== "win32",
  }, t => {
    const { root, remove } = createTempDirectory("ria-startup-fonts-");
    t.after(remove);
    const script = join(root, "fonts.cjs");
    writeFileSync(script, String.raw`
      const assert = require("node:assert/strict");
      const { once } = require("node:events");
      const { join } = require("node:path");
      const { app, BrowserWindow, nativeTheme, session } = require("electron");
      const { createRequiredUpdateWindow } = require(${JSON.stringify(resolve("electron-dist/required-update-window.js"))});
      const { settleDataLocation } = require(${JSON.stringify(resolve("electron-dist/desktop-data-location.js"))});
      const location = require(${JSON.stringify(resolve("electron-dist/data-location.js"))});
      app.getLocale = () => "zh-CN";
      app.on("window-all-closed", () => {});
      function fail(error) { console.error(error); app.exit(1); }

      async function check(page, weight) {
        assert.notEqual(page.session, session.defaultSession);
        assert.equal(session.defaultSession.protocol.isProtocolHandled("ria-font"), false);
        assert.equal(await page.executeJavaScript("getComputedStyle(document.body).fontWeight"), weight);
        if (${missing}) {
          assert.equal(await page.executeJavaScript("document.fonts.size"), 0);
          return;
        }
        // Check the glyphs actually drawn in the mixed Chinese/Latin heading and buttons.
        const api = page.debugger;
        api.attach();
        await api.sendCommand("DOM.enable");
        await api.sendCommand("CSS.enable");
        const { root } = await api.sendCommand("DOM.getDocument");
        async function renderedFamilies(selector) {
          const { nodeId } = await api.sendCommand("DOM.querySelector", { nodeId: root.nodeId, selector });
          const { fonts } = await api.sendCommand("CSS.getPlatformFontsForNode", { nodeId });
          return fonts.map(font => font.familyName).sort();
        }
        assert.deepEqual(await renderedFamilies("h1"), ["Geist", "MiSans VF"]);
        assert.deepEqual(await renderedFamilies("button"), ["MiSans VF"]);
        api.detach();
      }

      app.whenReady().then(async () => {
        nativeTheme.themeSource = "light";
        const choice = Promise.withResolvers();
        const update = createRequiredUpdateWindow({
          locale: "zh-CN", failed: fail, apply: () => choice.resolve("apply"), quit: () => choice.resolve("quit"),
          state: { phase: "available", currentVersion: "1.0.0", minimumSupportedVersion: "1.1.0", availableVersion: "1.2.0" },
        });
        const page = BrowserWindow.getAllWindows()[0].webContents;
        await once(page.ipc, "required-update:presented");
        await check(page, "400");
        await page.executeJavaScript("document.querySelector('#apply').click()");
        assert.equal(await choice.promise, "apply");
        update.dismiss();

        nativeTheme.themeSource = "dark";
        const dataRoot = join(__dirname, "数据");
        await location.requestCacheMove({ dataRoot, target: join(__dirname, "缓存"), freeSpace: async () => 1e9 });
        // Hold the copy until the shared progress window is rendered and closed via Electron.
        location.runPendingCacheMove = async (_root, { signal }) => {
          const [win] = BrowserWindow.getAllWindows();
          await once(win, "show");
          await check(win.webContents, "360");
          const cancelled = once(signal, "abort");
          win.close();
          await cancelled;
        };
        await settleDataLocation({ dataRoot, interactive: false, webCacheInUse: join(__dirname, "web") });
        assert.equal(BrowserWindow.getAllWindows().length, 0);
      }).then(() => app.exit(0), fail);
    `);
    const env: NodeJS.ProcessEnv = {
      ...process.env, DESKTOP_FORCE_PACKAGED: missing ? "1" : "0", DESKTOP_RUNTIME_DIR: join(root, "unbuilt"),
    };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = spawnSync(resolveInstalledElectron(), [script, "--user-data-dir=" + join(root, "profile")], {
      env, encoding: "utf8", windowsHide: true, timeout: 20_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  });
}
