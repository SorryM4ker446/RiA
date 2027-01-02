import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { beginDesktopShutdown } from "../../electron/desktop-shutdown";
import { pauseForRequiredUpdate, reserveDesktopHandoff, DesktopBusy } from "../../electron/desktop-handoff";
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
    settingsStore: { getServerEnvironment: async () => ({}), getLocale: () => "en-US" },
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

test("a required update interrupts a restart without adopting a new service or leaving a child", async () => {
  for (const during of ["stop", "launch"]) {
    let reached!: () => void, finish!: () => void;
    const ready = new Promise<void>(resolve => { reached = resolve; });
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const blocked = async () => { reached(); await gate; };
    const desktop = fixture(async () => {}, during === "launch" ? blocked : undefined);
    if (during === "stop") desktop.runtime.nextServer!.stop = blocked;
    const replacement = desktop.restartLocalService();
    await ready;
    desktop.runtime.updateWindow = {} as NonNullable<typeof desktop.runtime.updateWindow>;
    desktop.runtime.restartAbort!.abort();
    finish();
    await replacement;
    await desktop.restartLocalService();
    assert.equal(desktop.calls.filter(call => call === "launch").length, during === "launch" ? 1 : 0);
    assert.equal(desktop.calls.includes("stop new"), during === "launch");
    assert.equal(desktop.runtime.nextServer, null);
    assert.equal(desktop.runtime.pendingServer, null);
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

test("only required updates can reserve startup without a service", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => assert.fail());
  let minimumSupportedVersion: string | null = null;
  const state = { nextServer: null, updateService: { getState: () => ({ minimumSupportedVersion }) } } as unknown as typeof desktopState;
  await pauseForRequiredUpdate(state);
  assert.throws(() => reserveDesktopHandoff(state, "update"), DesktopBusy);
  minimumSupportedVersion = "1.5.0";
  for (const kind of ["move", "settings"] as const) assert.throws(() => reserveDesktopHandoff(state, kind), DesktopBusy);
  const install = reserveDesktopHandoff(state, "update");
  await install.acquire();
  install.assertCurrent();
  assert.throws(() => reserveDesktopHandoff(state, "update"), DesktopBusy);
  state.pendingServer = {} as NonNullable<typeof state.pendingServer>;
  assert.throws(install.assertCurrent, DesktopBusy);
  install.release();
  assert.throws(() => reserveDesktopHandoff(state, "update"), DesktopBusy);
  state.pendingServer = null;
  const retry = reserveDesktopHandoff(state, "update");
  state.isQuitting = true;
  await assert.rejects(retry.acquire(), DesktopBusy);
  retry.release();
  assert.equal(fetch.mock.callCount(), 0);
});

test("a required update prevents pending settings changes and data moves from committing", async () => {
  for (const kind of ["settings", "move"] as const) {
    const { runtime } = fixture(async () => {});
    const prior = reserveDesktopHandoff(runtime, kind);
    runtime.updateWindow = {} as NonNullable<typeof runtime.updateWindow>;
    assert.throws(prior.assertCurrent, DesktopBusy);
    await assert.rejects(prior.acquire(), DesktopBusy);
    prior.release();
    assert.throws(() => reserveDesktopHandoff(runtime, kind), DesktopBusy);
    reserveDesktopHandoff(runtime, "update").release();
  }
});

test("required update admission closes only on acknowledgement from the same service", async t => {
  const { runtime } = fixture(async () => {});
  runtime.desktopSessionToken = "test-session";
  runtime.desktopHandoffToken = "test-handoff";
  const server = runtime.nextServer!;
  let status = 204;
  let replaced = false;
  const fetch = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, server.origin + "/api/desktop/handoff");
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    assert.ok(init.signal);
    const headers = new Headers(init.headers);
    assert.equal(headers.get("origin"), server.origin);
    assert.equal(headers.get("cookie"), "desktop_session=" + runtime.desktopSessionToken);
    assert.equal(headers.get("X-RiA-Desktop-Handoff"), runtime.desktopHandoffToken);
    assert.equal(headers.get("X-RiA-Desktop-Action"), "required-update");
    if (replaced) runtime.nextServer = { ...server };
    return new Response(null, { status });
  });
  await pauseForRequiredUpdate(runtime);
  assert.equal(fetch.mock.callCount(), 1);
  for (status of [403, 409, 200]) await assert.rejects(pauseForRequiredUpdate(runtime), DesktopBusy);
  status = 204;
  replaced = true;
  await assert.rejects(pauseForRequiredUpdate(runtime), DesktopBusy);
});
