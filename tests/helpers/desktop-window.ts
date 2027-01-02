import { emptyProviderKeys } from "./e2e-run";
import { expect } from "@playwright/test";
import { _electron, type ElectronApplication, type Page } from "playwright";
import { once } from "node:events";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { startStandaloneServer, type GatedReplies } from "./standalone-server";
import { TEST_ACCESS_TOKEN } from "./workspace-entry";

export async function startDesktopWindow(mode: "full" | "performance" = "full",
  provider?: string | { key: string; limit: number } | { gatedReplies: GatedReplies }) {
  const service = typeof provider !== "object" ? { modelFixture: true, serverEntry: provider }
    : "gatedReplies" in provider ? { modelFixture: true, gatedReplies: provider.gatedReplies } : { metered: provider };
  const server = await startStandaloneServer({ desktopScheduler: true, ...service });
  const profile = join(server.root, "profile");
  const config = join(server.root, "config");
  let desktop: ElectronApplication;
  let child: ReturnType<ElectronApplication["process"]>;
  let page: Page;

  async function launch() {
    for (const path of [profile, config, server.cacheDirectory]) mkdirSync(path, { recursive: true });
    desktop = await _electron.launch({
      args: [resolve("tests/helpers/chat-window.cjs"), "--user-data-dir=" + profile],
      env: {
        ...process.env, NODE_OPTIONS: "", DESKTOP_SMOKE_TEST: "0", DESKTOP_FORCE_PACKAGED: "0",
        RIA_REAL_API_KEY: "", ...emptyProviderKeys,
        RIA_CHAT_TEST_ORIGIN: server.origin, RIA_CHAT_TEST_ROOT: server.root,
        RIA_CHAT_TEST_MODE: mode, DESKTOP_SESSION_TOKEN: TEST_ACCESS_TOKEN,
      },
    });
    child = desktop.process();
    page = await desktop.firstWindow();
    await page.waitForURL(server.origin + (mode === "full" ? "/chat" : "/api/health"));
    const info = await page.evaluate(() => window.riaDesktop!.getRuntimeInfo());
    expect(info.dataDirectory).toBe(server.root);
    expect(info.cacheDirectory).toBe(server.cacheDirectory);
    await expect.poll(() => desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible())).toBe(true);
  }

  async function quit() {
    if (!child) return;
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      await desktop.close();
      await exited;
    }
    expect(child.exitCode).toBe(0);
  }
  async function close() {
    try { await quit(); } finally { await server.close(); }
  }
  try {
    await launch();
    return {
      server, chatDatabase: join(config, "chat-storage.db"),
      get desktop() { return desktop; },
      get page() { return page; },
      quit, close,
      async restart(prepare?: () => void) {
        await quit();
        await server.restart(prepare);
        await launch();
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
