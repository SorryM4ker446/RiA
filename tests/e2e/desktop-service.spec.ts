import { expect, test as base } from "@playwright/test";
import { _electron, type ElectronApplication, type Page } from "playwright";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { runtime } from "../../electron/runtime-state";

type Shell = typeof globalThis & {
  testRuntime: typeof runtime;
  held?: AbortController;
  previous?: import("node:child_process").ChildProcess;
  failures: string[];
};

// This test needs the actual main process to own its service. A separately
// supervised Playwright server cannot prove that quit closes the listener.
type Service = {
  desktop: ElectronApplication;
  page: Page;
  origin: string;
  originalPid: number;
  pid: () => Promise<number | undefined>;
};

const test = base.extend<{ service: Service }>({ service: async ({}, provide) => {
  const root = mkdtempSync(join(tmpdir(), "ria-desktop-service-"));
  const profile = join(root, "profile"), data = join(root, "data");
  const entry = resolve("electron-dist/main.js");
  mkdirSync(profile);
  mkdirSync(join(data, "config"), { recursive: true });
  writeFileSync(join(data, "config", "settings.json"), JSON.stringify({ version: 1, locale: "zh-CN", autoCheckUpdates: false }));
  const desktop = await _electron.launch({
    args: [entry, "--user-data-dir=" + profile],
    env: {
      ...process.env, NODE_OPTIONS: "", DESKTOP_FORCE_PACKAGED: "1", DESKTOP_SMOKE_TEST: "0",
      DESKTOP_PROJECT_ROOT: resolve("."), DESKTOP_RUNTIME_DIR: resolve(".desktop-runtime"),
      DESKTOP_USER_DATA_DIR: profile, DESKTOP_DATA_DIR: data,
    },
  });
  let origin = "";
  try {
    const page = await desktop.firstWindow();
    await page.waitForURL(/\/chat/);
    await expect(page.getByRole("button", { name: "重启本地服务", exact: true })).toBeVisible();
    origin = new URL(page.url()).origin;
    const originalPid = await desktop.evaluate((_, entry) => {
      const main = globalThis as Shell;
      main.testRuntime = process.getBuiltinModule("module")!.createRequire(entry)("./runtime-state").runtime;
      main.previous = main.testRuntime.nextServer!.child;
      return main.previous.pid;
    }, entry);
    const pid = () => desktop.evaluate(() => (globalThis as Shell).testRuntime.nextServer?.child.pid);
    expect((await page.evaluate(() => window.riaDesktop!.getRuntimeInfo())).dataDirectory).toBe(data);
    expect(originalPid).toBeTruthy();
    await provide({ desktop, page, origin, originalPid: originalPid!, pid });
  } finally {
    await desktop.close();
    rmSync(root, { recursive: true, force: true });
  }
  await expect(fetch(origin + "/api/health", { redirect: "error" })).rejects.toThrow();
} });

test("desktop keeps a busy service and restarts it only for changed settings @desktop", async ({ service }) => {
  const { desktop, page, originalPid, pid } = service;

  // Hold an actual exclusive operation, then check no setting was written.
  await desktop.evaluate(async () => {
    const main = globalThis as Shell;
    const state = main.testRuntime;
    main.held = new AbortController();
    const origin = state.nextServer!.origin;
    const response = await fetch(origin + "/api/desktop/handoff", {
      method: "POST", signal: main.held.signal,
      headers: { Origin: origin, Cookie: "desktop_session=" + state.desktopSessionToken, "X-RiA-Desktop-Handoff": state.desktopHandoffToken },
    });
    if (response.status !== 200 || (await response.body!.getReader().read()).value?.[0] !== 0x31) throw new Error("Expected an exclusive desktop operation");
  });
  const unchanged = await page.evaluate(() => window.riaDesktop!.saveSettings({ openrouterSiteName: " RiA Desktop ", webFakeIpDoh: false }));
  expect(unchanged.restarting).toBe(false);
  await expect(page.evaluate(() => window.riaDesktop!.saveSettings({ openrouterSiteName: "Updated" }))).rejects.toThrow(/当前有工作/);
  expect((await page.evaluate(() => window.riaDesktop!.getSettings())).openrouterSiteName).toBe("RiA Desktop");
  expect(await pid()).toBe(originalPid);
  await desktop.evaluate(() => { (globalThis as Shell).held!.abort(); });
  await expect.poll(() => page.evaluate(async () => (await fetch("/api/conversations")).status)).toBe(200);

  const changed = await page.evaluate(() => window.riaDesktop!.saveSettings({ openrouterSiteName: "Updated" }));
  expect(changed.restarting).toBe(true);
  await expect(page.getByText("设置已保存，本地 AI 服务已使用新配置重新启动。", { exact: true })).toBeVisible();
  const secondPid = await pid();
  expect(secondPid).toBeTruthy();
  expect(secondPid).not.toBe(originalPid);
  expect(await desktop.evaluate(() => {
    const child = (globalThis as Shell).previous!;
    return child.exitCode !== null || child.signalCode !== null;
  })).toBe(true);
  await expect(page.locator("textarea[data-chat-draft]")).toBeVisible();
  expect((await page.evaluate(() => window.riaDesktop!.getSettings())).openrouterSiteName).toBe("Updated");
});

test("a manual restart keeps ownership through navigation failures and restores the window @desktop", async ({ service }) => {
  const { desktop, page, origin, originalPid, pid } = service;
  const settings = await page.evaluate(() => window.riaDesktop!.getSettings());
  await desktop.evaluate(({ BrowserWindow }) => {
    const main = globalThis as Shell;
    main.failures = [];
    const window = BrowserWindow.getAllWindows()[0];
    const load = window.loadURL.bind(window);
    window.loadURL = async (url, options) => {
      if (url === "about:blank" || url.includes("restarted=1")) {
        main.failures.push(url);
        throw new Error("Navigation refused by test");
      }
      return load(url, options);
    };
  });
  await page.getByRole("button", { name: "重启本地服务", exact: true }).click();
  await expect.poll(() => desktop.evaluate(() => {
    const main = globalThis as Shell;
    const state = main.testRuntime;
    return {
      failures: main.failures.length, stopped: main.previous!.exitCode !== null || main.previous!.signalCode !== null,
      running: !!state.nextServer && !state.restartInProgress, polling: !!(state.reminderPoller as unknown as { timer?: unknown })?.timer,
      alerts: !!(state.conversationAlerts as unknown as { controller?: unknown })?.controller,
    };
  })).toEqual({ failures: 2, stopped: true, running: true, polling: true, alerts: true });
  expect(await pid()).toBeTruthy();
  expect(await pid()).not.toBe(originalPid);
  await expect(page).toHaveURL(origin + "/chat");
  await expect(page.locator("textarea[data-chat-draft]")).toBeVisible();
  expect((await page.evaluate(() => window.riaDesktop!.getSettings())).openrouterSiteName).toBe(settings.openrouterSiteName);
});
