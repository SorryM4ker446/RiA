import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { resolveInstalledElectron } from "../../scripts/resolve-installed-electron.mjs";
import { createTempDirectory } from "../helpers/temp-directory";

test("a restarted Electron profile migrates historical composer data without contacting its old origin", {
  skip: process.platform !== "win32", timeout: 45_000,
}, async t => {
  const { root, remove } = createTempDirectory("ria-legacy-chat-window-");
  t.after(remove);
  let requests = 0;
  const server = createServer((_req, res) => {
    requests++;
    res.setHeader("Content-Type", "text/html");
    res.end("<!doctype html><title>Old desktop origin</title>");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { server.closeAllConnections(); await promisify(server.close.bind(server))(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const draft = JSON.stringify({ text: "Unsent before desktop migration", attachments: [], updatedAt: Date.now() });
  const script = join(root, "check.cjs");
  writeFileSync(script, `
    const assert = require('node:assert/strict');
    const { app, BrowserWindow, session } = require('electron');
    const { join } = require('node:path');
    const { DesktopChatStorage } = require(${JSON.stringify(resolve("electron-dist/chat-storage.js"))});
    const { importLegacyChatStorage } = require(${JSON.stringify(resolve("electron-dist/legacy-chat-storage.js"))});
    const { createDesktopLogger } = require(${JSON.stringify(resolve("electron-dist/logger.js"))});
    const origin = ${JSON.stringify(origin)};
    const draft = ${JSON.stringify(draft)};
    const mode = process.argv.at(-1);
    const key = 'ria.chat.draft.:new';
    const alias = 'private-ai.chat.draft.:new';
    app.setPath('userData', join(__dirname, 'profile'));
    app.on('window-all-closed', () => {});
    const logFile = join(__dirname, 'desktop.log');
    const logger = createDesktopLogger(logFile);
    const fail = error => { console.error(error); app.exit(1); };
    setTimeout(() => fail(new Error('Historical import did not settle')), 15_000).unref();
    async function run() {
      if (mode === 'seed' || mode === 'source') {
        const window = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } });
        await window.loadURL(origin);
        if (mode === 'seed') {
          await window.webContents.executeJavaScript('localStorage.setItem(' + JSON.stringify(alias) + ',' + JSON.stringify(draft.replace("Unsent", "Superseded")) + ')');
          await window.webContents.executeJavaScript('localStorage.setItem(' + JSON.stringify(key) + ',' + JSON.stringify(draft) + ')');
          logger.info('Local Next.js service is ready', { origin });
          session.defaultSession.flushStorageData();
        } else {
          assert.equal(await window.webContents.executeJavaScript('localStorage.getItem(' + JSON.stringify(key) + ')'), null);
          assert.equal(await window.webContents.executeJavaScript('localStorage.getItem(' + JSON.stringify(alias) + ')'), null);
        }
        window.destroy();
        return;
      }
      const store = new DesktopChatStorage(join(__dirname, 'chat-storage.db'));
      try {
        await importLegacyChatStorage({ store, logFile, logger, quitting: () => false });
        if (mode === 'incomplete') {
          assert.equal(store.legacyScanDone('*'), false);
          assert.equal(store.getItem(key), null);
          return;
        }
        assert.equal(store.legacyScanDone(origin), true);
        assert.equal(store.legacyScanDone('*'), true);
        assert.equal(store.getItem('ria.chat.queue'), null);
        if (mode === 'migrate') {
          assert.equal(store.getItem(key), draft);
          store.removeItem(key);
        } else {
          assert.equal(store.getItem(key), null, 'a deleted draft must not reappear after another launch');
        }
      } finally { store.close(); }
    }
    app.whenReady().then(run).then(() => app.quit(), fail);
  `);

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  // Isolate Chromium from other Electron fixtures even before the entry
  // script runs. All five launches intentionally share this one profile.
  const run = (stage: string) => promisify(execFile)(resolveInstalledElectron(), [script, "--user-data-dir=" + join(root, "profile"), stage], {
    cwd: root, env, windowsHide: true, timeout: 20_000, signal: t.signal,
  });
  await run("seed");
  const initialRequests = requests;
  assert.ok(initialRequests > 0);
  const log = join(root, "desktop.log");
  renameSync(log, log + ".saved");
  mkdirSync(log + ".1");
  await run("incomplete");
  rmdirSync(log + ".1");
  renameSync(log + ".saved", log + ".1");
  await run("migrate");
  await run("retry");
  assert.equal(requests, initialRequests, "the old service must receive no migration requests");
  await run("source");
});
