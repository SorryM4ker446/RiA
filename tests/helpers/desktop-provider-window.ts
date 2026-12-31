import { expect, test as base } from "@playwright/test";
import { _electron, type Page } from "playwright";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { providerCredentials } from "../../electron/model-providers";

type ProviderWindow = {
  data: string;
  settingsFile: string;
  launch: (verify: (page: Page) => Promise<void>) => Promise<void>;
};

// Use the production startup route and local service. The smoke runner seeds
// keys before startup, so it cannot exercise an empty or single-key profile.
export const desktopProviderTest = base.extend<{ providerWindow: ProviderWindow }>({ providerWindow: async ({}, runTest) => {
  const root = mkdtempSync(join(tmpdir(), "ria-provider-settings-"));
  const profile = join(root, "profile"), data = join(root, "data");
  const settingsFile = join(data, "config", "settings.json");
  const inherited = Object.fromEntries(providerCredentials.map(field => [field.apiKeyEnv, "ignored-shell-fixture"]));

  async function launch(verify: (page: Page) => Promise<void>) {
    const desktop = await _electron.launch({
      args: [resolve("electron-dist/main.js"), "--user-data-dir=" + profile],
      env: {
        ...process.env, ...inherited, RIA_MODEL_GATEWAYS: "[]", NODE_OPTIONS: "", RIA_REAL_API_KEY: "",
        DESKTOP_FORCE_PACKAGED: "1", DESKTOP_SMOKE_TEST: "0",
        DESKTOP_PROJECT_ROOT: resolve("."), DESKTOP_RUNTIME_DIR: resolve(".desktop-runtime"),
        DESKTOP_USER_DATA_DIR: profile, DESKTOP_DATA_DIR: data,
      },
    });
    try {
      await desktop.evaluate(({ app, BrowserWindow }) => {
        // A hidden Chromium window throttles animation frames needed by the
        // picker and Playwright. Keep it rendering without taking focus.
        function renderOffscreen(window: Electron.BrowserWindow) {
          window.webContents.setBackgroundThrottling(false);
          window.setOpacity(0);
          window.setSkipTaskbar(true);
          window.setFocusable(false);
          window.showInactive();
        }
        app.on("browser-window-created", (_, window) => renderOffscreen(window));
        BrowserWindow.getAllWindows().forEach(renderOffscreen);
      });
      const page = await desktop.firstWindow();
      await page.waitForURL(/\/chat/);
      expect((await page.evaluate(() => window.riaDesktop!.getRuntimeInfo())).dataDirectory).toBe(data);
      await verify(page);
    } finally {
      const exited = once(desktop.process(), "exit");
      await desktop.close();
      await exited;
    }
  }

  try {
    mkdirSync(profile);
    mkdirSync(dirname(settingsFile), { recursive: true });
    writeFileSync(settingsFile, JSON.stringify({ version: 1, locale: "zh-CN", autoCheckUpdates: false }));
    await runTest({ data, settingsFile, launch });
  } finally {
    if (dirname(root) !== resolve(tmpdir())) throw new Error("Unexpected desktop test directory");
    rmSync(root, { recursive: true, force: true });
  }
} });
