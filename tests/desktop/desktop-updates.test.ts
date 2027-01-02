import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as paths from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const { outputText } = ts.transpileModule(readFileSync(new URL("../../electron/desktop-updates.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});

function fixture({ enabled = true, packaged = true, smoke = false, required = false, launch = async () => {} } = {}) {
  const state = { phase: "available", availableVersion: "1.2.4", minimumSupportedVersion: required ? "1.2.4" : null };
  const calls: string[] = [];
  const destinations: { installRoot: string; relaunch: string }[] = [];
  const timeouts: (() => void)[] = [];
  const intervals: (() => void)[] = [];
  const resumes: (() => void)[] = [];
  const exports = {} as typeof import("../../electron/desktop-updates");
  const prompts: Parameters<typeof import("../../electron/required-update-window").createRequiredUpdateWindow>[0][] = [];
  const modules = {
    "node:path": paths,
    "electron": {
      app: { isPackaged: packaged },
      Notification: class {
        static isSupported() { return true; }
        once() {}
        show() { calls.push("notify"); }
      },
      powerMonitor: { on: (_event: string, fn: () => void) => resumes.push(fn) },
    },
    "./runtime-state": { smokeTest: smoke, runtime: {
      settingsStore: { getAutoCheckUpdates: () => enabled, getLocale: () => "zh-CN" },
      updateService: {
        lastCheckedAt: 0,
        async check({ requiredOnly }: { requiredOnly: boolean }) {
          calls.push(requiredOnly ? "required-only" : "check");
          this.lastCheckedAt = Date.now();
          await Promise.resolve();
          if (required) exports.broadcastUpdateState(state as import("../../electron/updater").UpdateState);
          return state;
        },
        getState: () => state,
        apply: async () => { calls.push("apply"); },
      },
    } },
    "./updater": {
      installationRoot: paths.dirname,
      launchInstaller: ({ installRoot, relaunch }: import("../../electron/updater").InstallPlan) => {
        destinations.push({ installRoot, relaunch });
        return launch();
      },
    },
    "./desktop-presence": { quitFromTray: () => calls.push("quit"), notificationIcon: () => ({}), registerGlobalHotkey() {} },
    "./required-update-window": {
      createRequiredUpdateWindow(input: typeof prompts[number]) {
        prompts.push(input);
        return { update: (state: typeof input.state) => calls.push(state.phase), dismiss: () => calls.push("dismiss") };
      },
    },
    "./desktop-handoff": { pauseForRequiredUpdate: async () => { calls.push("pause"); } },
  };
  runInNewContext(outputText, {
    exports,
    process: { platform: "win32", execPath: process.execPath, pid: process.pid, env: {} },
    require: (name: keyof typeof modules) => modules[name],
    setTimeout: (fn: () => void) => { timeouts.push(fn); return fn; },
    clearTimeout: (fn: () => void) => timeouts.splice(timeouts.indexOf(fn), 1),
    setInterval: (fn: () => void) => { intervals.push(fn); return { unref() {} }; },
  });
  return { ...exports, destinations, calls, timeouts, intervals, resumes, prompts, runtime: modules["./runtime-state"].runtime };
}

test("startup checks once before opening, with optional notifications only after opening", async () => {
  const desktop = fixture();
  assert.ok(await desktop.checkStartupVersion());
  assert.deepEqual(desktop.calls, ["check"]);
  desktop.scheduleUpdateChecks();
  await Promise.resolve();
  assert.deepEqual(desktop.calls, ["check", "notify"]);
  assert.equal(desktop.timeouts.length, 0);
  assert.equal(desktop.intervals.length, 1);
  desktop.resumes[0]();
  assert.deepEqual(desktop.calls, ["check", "notify"]);
  for (const options of [{ packaged: false }, { smoke: true }]) {
    const stopped = fixture(options);
    assert.ok(await stopped.checkStartupVersion());
    stopped.scheduleUpdateChecks();
    assert.deepEqual(stopped.calls, []);
  }
});

test("turning automatic checks off still checks support on startup, timer and overdue resume", async () => {
  const desktop = fixture({ enabled: false });
  const startup = desktop.checkStartupVersion();
  desktop.timeouts[0]();
  assert.equal(desktop.prompts[0].state.phase, "checking");
  assert.ok(await startup);
  desktop.scheduleUpdateChecks();
  desktop.resumes[0]();
  desktop.intervals[0]();
  desktop.runtime.updateService.lastCheckedAt -= 6 * 60 * 60 * 1000;
  desktop.resumes[0]();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(desktop.calls, ["required-only", "dismiss", "required-only", "required-only"]);
});

test("the required update replaces a slow startup check and only a user action starts it", async () => {
  const desktop = fixture({ enabled: false, required: true });
  const starting = desktop.checkStartupVersion();
  desktop.timeouts[0]();
  assert.equal(await starting, false);
  assert.equal(desktop.prompts.length, 1);
  assert.deepEqual(desktop.calls, ["required-only", "available"]);
  desktop.prompts[0].apply();
  desktop.prompts[0].quit();
  assert.deepEqual(desktop.calls.slice(-2), ["apply", "quit"]);
});

test("manual and scheduled discoveries remove the workspace once and never offer a background update", async () => {
  for (const manual of [true, false]) {
    const desktop = fixture({ required: true, enabled: false });
    Object.assign(desktop.runtime, {
      mainWindow: { isDestroyed: () => false, destroy: () => desktop.calls.push("destroy") },
      restartAbort: { abort: () => desktop.calls.push("abort restart") },
      restartInProgress: Promise.resolve(),
      tray: { destroy: () => desktop.calls.push("remove tray") },
      reminderPoller: { stop: () => desktop.calls.push("stop") },
    });
    if (manual) await desktop.runtime.updateService.check({ requiredOnly: false });
    else await desktop.runAutomaticUpdateCheck();
    await new Promise(resolve => setImmediate(resolve));
    await desktop.runAutomaticUpdateCheck();
    desktop.broadcastUpdateState({ ...desktop.prompts[0].state, phase: "downloading" });
    assert.deepEqual(desktop.calls, [manual ? "check" : "required-only", "remove tray", "destroy", "abort restart", "pause", "stop", "available", "downloading"]);
    assert.equal(desktop.prompts.length, 1);
  }
});

test("Setup verifies the running location and an MSI receives the registered destination", async () => {
  const desktop = fixture();
  const plan = { installLog: "install.log", resultFile: "result.json" };
  await desktop.launchUpdateInstaller({ ...plan, installer: "setup.exe" }, "registered");
  await desktop.launchUpdateInstaller({ ...plan, installer: "legacy.msi" }, "registered");
  const relaunch = paths.join("registered", paths.basename(process.execPath));
  assert.deepEqual(desktop.destinations, [
    { installRoot: paths.dirname(process.execPath), relaunch },
    { installRoot: "registered", relaunch },
  ]);
});

test("RiA only schedules its quit after the installer handoff succeeds", async () => {
  const plan = { installer: "setup.exe", installLog: "install.log", resultFile: "result.json" };
  let ready!: () => void;
  const waiting = new Promise<void>(resolve => { ready = resolve; });
  const desktop = fixture({ launch: () => waiting });
  const launch = desktop.launchUpdateInstaller(plan, "registered");
  assert.equal(desktop.timeouts.length, 0);
  ready();
  await launch;
  assert.equal(desktop.timeouts.length, 1);
  desktop.timeouts[0]();
  assert.deepEqual(desktop.calls, ["quit"]);

  const failed = fixture({ launch: async () => { throw new Error("launcher not ready"); } });
  await assert.rejects(failed.launchUpdateInstaller(plan, "registered"), /launcher not ready/);
  assert.equal(failed.timeouts.length, 0);
});
