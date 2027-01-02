import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { resolveInstalledElectron } from "../../scripts/resolve-installed-electron.mjs";
import { createTempDirectory } from "../helpers/temp-directory";

test("the isolated update window only allows updating or quitting, including after failure", {
  skip: process.platform !== "win32", timeout: 25_000,
}, t => {
  const { root, remove } = createTempDirectory("ria-required-update-window-");
  t.after(remove);
  const script = join(root, "window.cjs");
  writeFileSync(script, String.raw`
    const assert = require("node:assert/strict");
    const { once } = require("node:events");
    const { app, BrowserWindow, session } = require("electron");
    const { createRequiredUpdateWindow } = require(${JSON.stringify(resolve("electron-dist/required-update-window.js"))});
    app.on("window-all-closed", () => {});
    function failed(error) { console.error(error); app.exit(1); }
    setTimeout(() => failed(Error("Update window did not settle")), 15000).unref();
    const checking = { phase: "checking", currentVersion: "1.0.9" };
    const available = { ...checking, phase: "available", minimumSupportedVersion: "1.0.10", availableVersion: "1.2.0" };
    const downloading = { ...available, phase: "downloading", received: 9, total: 12 };
    const choices = [];
    function open(state, locale = "zh-CN", onFailure = failed) {
      const controller = createRequiredUpdateWindow({
        state, locale, failed: onFailure,
        apply() { choices.push("apply"); controller.update(downloading); },
        quit() { choices.push("quit"); },
      });
      const [win] = BrowserWindow.getAllWindows();
      const page = win.webContents;
      const shown = once(page.ipc, "required-update:presented");
      const run = code => page.executeJavaScript(code);
      const until = condition => run("new Promise(resolve => { const observer = new MutationObserver(check);" +
        "function check() { if (" + condition + ") { observer.disconnect(); resolve(true); } }" +
        "observer.observe(document.body, { subtree:true, childList:true, attributes:true }); check(); })");
      return { ...controller, win, page, shown, run, until };
    }
    async function run() {
      // A fast check can finish even before the preload starts.
      open(checking).dismiss();
      const passive = open(checking, "en-US");
      await passive.shown;
      assert.match(await passive.run("document.body.innerText"), /Checking version support/);
      assert.equal(await passive.run("document.querySelector('#apply').hidden"), true);
      passive.dismiss();
      assert.deepEqual(choices, []);

      const gate = open(checking);
      gate.update(available);
      await gate.shown;
      assert.notEqual(gate.page.session, session.defaultSession);
      assert.equal(await gate.run("typeof require + '/' + typeof window.riaDesktop"), "undefined/undefined");
      assert.deepEqual(await gate.run("Array.from(document.querySelectorAll('button'), b => b.innerText)"), ["退出应用", "立即更新"]);
      assert.match(await gate.run("document.body.innerText"), /1\.0\.9.*1\.0\.10.*1\.2\.0/);
      assert.equal(await gate.run("document.querySelector('main').scrollHeight <= document.querySelector('main').clientHeight"), true);
      const original = gate.page.getURL();
      const navigating = once(gate.page, "will-navigate");
      await gate.run("location.href = 'http://127.0.0.1:1/'");
      await navigating;
      assert.equal(gate.page.getURL(), original);
      await gate.run("document.querySelector('#apply').click(); document.querySelector('#apply').click()");
      await gate.until("document.querySelector('progress').value === 75");
      assert.deepEqual(choices, ["apply"]);
      assert.equal(await gate.run("document.querySelector('#apply').hidden"), true);
      gate.update({ ...available, phase: "installing" });
      await gate.until("document.querySelector('#quit').disabled");
      const closing = once(gate.win, "close");
      gate.win.close();
      await closing;
      assert.deepEqual(choices, ["apply"]);
      gate.update({ ...available, phase: "ready", failure: "space", shortfall: { volume: "C:", required: 2097152, available: 1048576 } });
      await gate.until("document.body.innerText.includes('1 MB')");
      assert.equal(await gate.run("document.querySelector('#apply').hidden"), false);
      await gate.run("document.querySelector('#apply').click()");
      await gate.until("!document.querySelector('progress').hidden");
      assert.deepEqual(choices, ["apply", "apply"]);
      const escaped = once(gate.page.ipc, "required-update:quit");
      await gate.run("window.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape'}))");
      await escaped;
      gate.dismiss();
      const closed = open(available, "en-US");
      await closed.shown;
      assert.match(await closed.run("document.body.innerText"), /Update now/);
      const rejected = once(closed.win, "close");
      closed.win.close();
      await rejected;
      closed.dismiss();
      assert.deepEqual(choices, ["apply", "apply", "quit", "quit"]);

      // A local document can bypass will-navigate. The owner must still
      // receive a failure instead of being left with a blank update page.
      const lost = Promise.withResolvers();
      const replaced = open(available, "en-US", lost.resolve);
      await replaced.shown;
      await replaced.run("location.href = 'about:blank'");
      assert.match((await lost.promise).message, /left its local page/);
      replaced.dismiss();
    }
    app.whenReady().then(run).then(() => app.exit(0), failed);
  `);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const result = spawnSync(resolveInstalledElectron(), [script, "--user-data-dir=" + join(root, "profile")], {
    env, encoding: "utf8", windowsHide: true, timeout: 20_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});
