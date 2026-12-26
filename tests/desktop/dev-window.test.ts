import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
// The launcher is untyped JavaScript under scripts/, so it resolves as an implicit any.
import { resolveInstalledElectron } from "../../scripts/resolve-installed-electron.mjs";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

test("desktop development launcher allows the application window to become visible", {
  skip: process.platform !== "win32" && "Windows process startup visibility regression",
  timeout: 30_000,
}, async () => {
  const electronExecutable = resolveInstalledElectron();
  const root = mkdtempSync(join(tmpdir(), "ria-dev-window-"));
  try {
    for (const directory of ["scripts", "electron-dist", "node_modules/electron", "user-data"]) {
      mkdirSync(join(root, directory), { recursive: true });
    }
    copyFileSync(join(repositoryRoot, "scripts", "run-desktop-dev.mjs"), join(root, "scripts", "run-desktop-dev.mjs"));
    writeFileSync(join(root, "node_modules", "electron", "index.js"), `module.exports = ${JSON.stringify(electronExecutable)};`);
    writeFileSync(join(root, "electron-dist", "main.js"), `
      const { app, BrowserWindow } = require("electron");
      const { writeFileSync } = require("node:fs");
      const { join } = require("node:path");
      const root = join(__dirname, "..");
      writeFileSync(join(root, "electron.pid"), String(process.pid));
      const profile = app.commandLine.getSwitchValue("user-data-dir");
      app.setPath("userData", join(root, "user-data"));
      let finished = false;
      function finish(result) {
        if (finished) return;
        finished = true;
        clearTimeout(deadline);
        writeFileSync(join(root, "window-result.json"), JSON.stringify({ ...result, profile }));
        process.exitCode = result.visible ? 0 : 1;
        // Close the window normally so its renderer releases the fixture directory before teardown.
        app.quit();
      }
      const deadline = setTimeout(() => finish({ visible: false, error: "Window startup timed out" }), 10_000);
      app.whenReady().then(() => {
        const window = new BrowserWindow({
          show: false, width: 320, height: 160,
          title: "Desktop startup regression check",
          webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
        });
        window.once("ready-to-show", () => {
          window.show();
          setTimeout(() => finish({ visible: window.isVisible() }), 250);
        });
        return window.loadURL("data:text/html,<title>Desktop startup regression check</title><p>Checking window visibility</p>");
      }).catch(() => finish({ visible: false, error: "Window initialization failed" }));
    `);
    const environment: NodeJS.ProcessEnv = { ...process.env, OPENROUTER_API_KEY: "", DESKTOP_USER_DATA_DIR: join(root, "user-data") };
    delete environment.ELECTRON_RUN_AS_NODE;
    const launcher = spawn(process.execPath, [join(root, "scripts", "run-desktop-dev.mjs")], {
      cwd: root, env: environment, stdio: ["ignore", "ignore", "inherit"], windowsHide: true,
    });
    // Let the launcher observe Electron exiting. Killing the launcher first
    // can leave Chromium holding the directory and hide the timeout behind EPERM.
    const deadline = AbortSignal.timeout(20_000);
    const stop = () => {
      if (!launcher.pid || launcher.exitCode !== null || launcher.signalCode !== null) return;
      const pidFile = join(root, "electron.pid");
      const electronPid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : 0;
      const target = Number.isSafeInteger(electronPid) && electronPid > 0 ? electronPid : launcher.pid;
      spawnSync(join(process.env.SystemRoot ?? "C:/Windows", "System32", "taskkill.exe"),
        ["/PID", String(target), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    };
    deadline.addEventListener("abort", stop, { once: true });
    const [status] = await once(launcher, "close").finally(() => deadline.removeEventListener("abort", stop));
    deadline.throwIfAborted();
    assert.ok(existsSync(join(root, "window-result.json")), "Electron must report window visibility");
    const windowResult = JSON.parse(readFileSync(join(root, "window-result.json"), "utf8"));
    assert.equal(windowResult.profile, join(root, "user-data"));
    assert.equal(windowResult.visible, true, windowResult.error || "The desktop window remained hidden after show()");
    assert.equal(status, 0);
  } finally {
    if (resolve(dirname(root)) !== resolve(tmpdir())) throw new Error("Unexpected test directory");
    rmSync(root, { recursive: true, force: true });
  }
});
