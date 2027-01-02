import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { beginDesktopShutdown } from "../../electron/desktop-shutdown";

test("quit removes the windows and tray before service teardown and ignores repeated requests", async () => {
  const calls: string[] = [];
  const abort = new AbortController();
  abort.signal.addEventListener("abort", () => calls.push("abort restart"));
  let finishRestart!: () => void;
  const restart = new Promise<void>((resolve) => { finishRestart = resolve; });
  const state: Parameters<typeof beginDesktopShutdown>[0] = {
    isQuitting: false,
    tray: { destroy: () => { calls.push("remove tray"); } },
    reminderPoller: { stop: async () => { calls.push("stop reminders"); } },
    conversationAlerts: { stop: async () => { calls.push("stop alerts"); } },
    restartAbort: abort,
    restartInProgress: restart,
    updateService: { cancelDownload: () => calls.push("cancel download") },
    nextServer: null,
  };
  const hide = () => {
    assert.equal(state.isQuitting, true);
    calls.push("hide windows");
  };
  const releaseKeys = () => { calls.push("release shortcuts"); };
  const shutdown = beginDesktopShutdown(state, hide, releaseKeys);
  assert.ok(shutdown);
  assert.equal(beginDesktopShutdown(state, hide, releaseKeys), undefined);
  assert.equal(state.tray, null);
  assert.deepEqual(calls, ["hide windows", "remove tray", "release shortcuts", "cancel download", "abort restart", "stop reminders", "stop alerts"]);
  state.nextServer = { stop: async () => { calls.push("stop service"); } };
  finishRestart();
  await shutdown;
  assert.equal(calls.at(-1), "stop service");
});

test("a failed notification cleanup still stops the local service", async () => {
  let stopped = false;
  const shutdown = beginDesktopShutdown({
    isQuitting: false, tray: null, reminderPoller: null,
    conversationAlerts: { stop: async () => { throw new Error("failed to stop notifications"); } },
    restartAbort: null, restartInProgress: null,
    nextServer: { stop: async () => { stopped = true; } },
  }, () => {}, () => {});
  assert.ok(shutdown);
  await assert.rejects(shutdown, /failed to stop notifications/);
  assert.equal(stopped, true);
});

test("a failed quit retains the child and handoff until retry, another Quit, or a late child exit", async () => {
  const { outputText } = ts.transpileModule(readFileSync(new URL("../../electron/app-shutdown.ts", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  for (const action of ["retry", "quit", "exit", "startup failure"]) {
    const calls: string[] = [];
    let finish!: (code: number) => void;
    const exited = new Promise<number>(resolve => { finish = resolve; });
    const app = Object.assign(new EventEmitter(), { exit: finish, getLocale: () => "zh-CN" });
    const child = Object.assign(new EventEmitter(), { exitCode: null as number | null, signalCode: null });
    const service = {
      child, async stop() {
        if (child.exitCode !== null) return;
        calls.push("stop");
        if (calls.length === 1) throw new Error("still running");
        child.exitCode = 0;
      },
    };
    const runtime = {
      nextServer: action === "startup failure" ? null : service, isQuitting: false,
      pendingServer: action === "startup failure" ? service : null,
      handoff: { release() { calls.push("release"); } },
    };
    let notify!: (signal: AbortSignal) => void, retry!: () => void;
    const prompted = new Promise<AbortSignal>(resolve => { notify = resolve; });
    const dialog = { showMessageBox: ({ signal }: { signal: AbortSignal }) => {
      notify(signal);
      return new Promise<void>(resolve => { retry = resolve; signal.addEventListener("abort", retry); });
    } };
    const modules = {
      electron: { app, dialog, BrowserWindow: { getAllWindows: () => [] }, globalShortcut: { unregisterAll() {} } },
      "./runtime-state": { runtime }, "./desktop-shutdown": { beginDesktopShutdown },
    };
    const exports = {} as typeof import("../../electron/app-shutdown");
    runInNewContext(outputText, { exports, process, AbortController, require: (name: keyof typeof modules) => modules[name] });
    const shutdown = exports.registerDesktopShutdown();
    const quit = () => app.emit("before-quit", { preventDefault() {} });
    if (action === "startup failure") shutdown(1);
    else quit();
    const signal = await prompted;
    assert.deepEqual(calls, ["stop"]);
    assert.equal(runtime.nextServer, null);
    assert.equal(runtime.pendingServer, service);
    if (action === "retry") retry();
    else if (action === "quit" || action === "startup failure") quit();
    else { child.exitCode = 0; child.emit("exit"); }
    assert.equal(await exited, action === "startup failure" ? 1 : 0);
    assert.equal(signal.aborted, true);
    assert.equal(runtime.pendingServer, null);
    assert.equal(child.listenerCount("exit"), 0);
    assert.deepEqual(calls, action === "exit" ? ["stop", "release"] : ["stop", "stop", "release"]);
  }
});
