import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { beginDesktopShutdown } from "../../electron/desktop-shutdown";
import { reserveDesktopHandoff, DesktopBusy } from "../../electron/desktop-handoff";
import type { runtime as desktopState } from "../../electron/runtime-state";

const { outputText } = ts.transpileModule(readFileSync(new URL("../../electron/local-service.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});

function fixture(navigate: (url: string) => Promise<void>, launch?: (signal: AbortSignal) => Promise<void>) {
  const calls: string[] = [];
  const service = (name: string) => ({
    origin: "http://127.0.0.1:12345", child: { exitCode: null, signalCode: null },
    stop: async () => { calls.push("stop " + name); },
  });
  const poller = (name: string) => ({ start: () => calls.push("start " + name), stop: async () => { calls.push("stop " + name); } });
  const runtime = {
    settingsStore: { getServerEnvironment: async () => ({}) },
    desktopPaths: {}, logger: { info() {}, warn() {}, error() {} }, isQuitting: false, nextServer: service("old"),
    mainWindow: { isDestroyed: () => false, loadURL: navigate, webContents: { stop: () => calls.push("abort navigation") } },
    reminderPoller: poller("polling"), conversationAlerts: poller("alerts"), restartInProgress: null, pendingServer: null,
  } as unknown as typeof desktopState;
  const modules = {
    "node:fs": {}, "node:crypto": { randomBytes: () => Buffer.alloc(32) },
    electron: { app: { getPath: () => "" }, session: { defaultSession: { cookies: { set: async () => {} } } } },
    "./runtime-state": { runtime, PRODUCT_NAME: "RiA", smokeTest: true },
    "./paths": { toSqliteUrl: () => "" }, "./desktop-presence": {},
    "./next-server": {
      desktopServiceEnvironment: () => ({}),
      startNextServer: async (options: { signal: AbortSignal; onSpawn: (item: unknown) => void }) => {
        const server = service("new");
        calls.push("launch");
        options.onSpawn(server);
        await launch?.(options.signal);
        return server;
      },
    },
  };
  const exports = {} as typeof import("../../electron/local-service");
  runInNewContext(outputText, { exports, process, AbortController, require: (name: keyof typeof modules) => modules[name] });
  return { ...exports, calls, runtime, quit: () => beginDesktopShutdown(runtime, () => {}, () => {}) };
}

test("neither rejected window navigation abandons the service or its pollers", async () => {
  const urls: string[] = [];
  const desktop = fixture(async url => {
    urls.push(url);
    if (!url.endsWith("/chat")) throw new Error("navigation refused");
  });
  await desktop.restartLocalService();
  assert.equal(urls[0], "about:blank");
  assert.match(urls[1], /^data:text\/html/);
  assert.deepEqual(urls.slice(2), ["http://127.0.0.1:12345/chat?settings=services&saved=1", "http://127.0.0.1:12345/chat"]);
  assert.deepEqual(desktop.calls, ["stop polling", "stop alerts", "stop old", "launch", "start polling", "start alerts"]);
  assert.ok(desktop.runtime.nextServer);
  await desktop.quit();
  assert.deepEqual(desktop.calls.filter(call => /stop (old|new)/.test(call)), ["stop old", "stop new"]);
});

test("quit interrupts a hung navigation without waiting for Chromium to finish", async () => {
  for (const during of ["detach", "open"]) {
    let navigation!: () => void;
    const ready = new Promise<void>(resolve => { navigation = resolve; });
    const desktop = fixture(async url => {
      if ((url === "about:blank") === (during === "detach")) {
        navigation();
        await new Promise<void>(() => {});
      }
    });
    const restart = desktop.restartLocalService();
    await ready;
    await desktop.quit();
    await restart;
    assert.deepEqual(desktop.calls.filter(call => /stop (old|new)/.test(call)), during === "detach" ? ["stop old"] : ["stop old", "stop new"]);
    assert.ok(desktop.calls.includes("abort navigation"));
    assert.equal(desktop.runtime.nextServer, null);
    assert.equal(desktop.runtime.pendingServer, null);
  }
});

test("failed launch after spawn cleans up the unready child and shows the failure", async () => {
  const urls: string[] = [];
  const desktop = fixture(async url => { urls.push(url); }, async () => { throw new Error("failed health check"); });
  await assert.rejects(desktop.restartLocalService(), /failed health check/);
  assert.match(urls.at(-1)!, /^data:text\/html/);
  assert.deepEqual(desktop.calls, ["stop polling", "stop alerts", "stop old", "launch", "stop new"]);
  assert.equal(desktop.runtime.nextServer, null);
  assert.equal(desktop.runtime.pendingServer, null);
});

test("an unconfirmed stop keeps the child available for shutdown but never for requests", async () => {
  const desktop = fixture(async () => {});
  const old = desktop.runtime.nextServer!;
  old.stop = async () => { throw new Error("stop failed"); };
  await assert.rejects(desktop.restartLocalService(), /stop failed/);
  assert.equal(desktop.runtime.nextServer, null);
  assert.equal(desktop.runtime.pendingServer, old);
  assert.ok(!desktop.calls.includes("launch"));
  old.stop = async () => { desktop.calls.push("stop old"); };
  await desktop.quit();
  assert.equal(desktop.calls.at(-1), "stop old");
});

test("quit joins a cold launch and a late replacement, without adopting the new process", async () => {
  for (const initial of [true, false]) {
    let spawning!: () => void;
    const ready = new Promise<void>(resolve => { spawning = resolve; });
    const desktop = fixture(async () => {}, async signal => {
      spawning();
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    });
    if (initial) desktop.runtime.nextServer = null;
    const launch = initial ? desktop.startLocalService() : desktop.restartLocalService();
    await ready;
    await desktop.quit();
    await launch;
    assert.equal(desktop.calls.filter(call => call === "stop new").length, 1);
    assert.equal(desktop.runtime.nextServer, null);
    assert.equal(desktop.runtime.pendingServer, null);
    assert.ok(!desktop.calls.includes("start polling"));
  }
});

test("moves reserve before validation, block other transitions and release on failure", async () => {
  const state = { nextServer: {}, handoff: null } as unknown as typeof desktopState;
  const move = reserveDesktopHandoff(state, "move");
  for (const kind of ["move", "update", "settings"] as const) assert.throws(() => reserveDesktopHandoff(state, kind), DesktopBusy);
  move.release();
  const install = reserveDesktopHandoff(state, "update");
  move.release();
  assert.throws(() => reserveDesktopHandoff(state, "settings"), DesktopBusy);
  state.isQuitting = true;
  assert.throws(install.assertCurrent, DesktopBusy);
  install.release();
  assert.throws(() => reserveDesktopHandoff(state, "move"), DesktopBusy);
});
