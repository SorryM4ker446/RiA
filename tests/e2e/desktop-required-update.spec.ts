import { expect, test } from "@playwright/test";
import { _electron, type ElectronApplication, type Page } from "playwright";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { runtime } from "../../electron/runtime-state";

// Run the real bootstrap, Chromium fetch, manifest verification, isolated window
// and service handoff. Only the installation identity, probe and launcher are simulated.
async function withUpdateFeed(scenario: "startup" | "running") {
  const root = mkdtempSync(join(tmpdir(), "ria-required-update-"));
  const profile = join(root, "profile"), data = join(root, "data");
  const entry = join(root, "main.cjs"), dist = resolve("electron-dist");
  const installed = join(root, "handoff");
  const keys = generateKeyPairSync("ed25519");
  const bytes = Buffer.from("inert installer fixture");
  let minimum = scenario === "startup" ? "1.2.10" : "1.2.9", offline = false, requests = 0;
  const server = createServer((request, response) => {
    if (offline) return response.destroy();
    if (request.url === "/RiA-1.3.0-x64.msi") return response.end(bytes);
    if (request.url !== "/update-manifest.json") return response.writeHead(404).end();
    requests++;
    const payload = JSON.stringify({
      product: "RiA", platform: "win32", arch: "x64", version: "1.3.0", minimumSupportedVersion: minimum,
      filename: "RiA-1.3.0-x64.msi", bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"),
    });
    response.end(JSON.stringify({ payload, signature: sign(null, Buffer.from(payload), keys.privateKey).toString("base64") }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing update feed address");
  const feed = "http://127.0.0.1:" + address.port;
  mkdirSync(profile);
  mkdirSync(join(data, "config"), { recursive: true });
  writeFileSync(join(data, "config", "settings.json"), JSON.stringify({ version: 1, locale: "zh-CN", autoCheckUpdates: false, closeBehaviour: "tray" }));
  writeFileSync(entry, `
    const {app} = require("electron");
    Object.defineProperty(app, "isPackaged", {value:true});
    app.getVersion = () => "1.2.9";
    app.setPath("temp", __dirname);
    const fromDist = require("node:module").createRequire(${JSON.stringify(join(dist, "main.js"))});
    fromDist("./update-signing-key").UPDATE_SIGNING_PUBLIC_KEY = ${JSON.stringify(keys.publicKey.export({type:"spki", format:"pem"}))};
    fromDist("./update-location").probeUpdateLocation = async () => ({reason:"ok", directory:__dirname});
    fromDist("./updater").launchInstaller = async plan => {
      require("node:assert/strict").equal(require("node:fs").readFileSync(plan.installer, "utf8"), "inert installer fixture");
      require("node:fs").writeFileSync(${JSON.stringify(installed)}, "verified");
    };
    fromDist("./main");
  `);
  let desktop: ElectronApplication | undefined;
  async function launch() {
    desktop = await _electron.launch({
      args: [entry, "--user-data-dir=" + profile],
      env: { ...process.env, NODE_OPTIONS: "", DESKTOP_SMOKE_TEST: "0", DESKTOP_USER_DATA_DIR: profile,
        DESKTOP_PROJECT_ROOT: resolve("."), DESKTOP_RUNTIME_DIR: resolve(".desktop-runtime"),
        DESKTOP_DATA_DIR: data, RIA_UPDATE_FEED_URL: feed },
    });
    return desktop;
  }
  async function checkWindow(app: ElectronApplication, page: Page, started: boolean) {
    await expect(page.getByRole("button", { name: "立即更新" })).toBeVisible();
    await expect(page.locator("body")).toContainText("1.2.10");
    expect(await page.evaluate(async () => {
      await document.fonts.ready;
      const loaded = Array.from(document.fonts).filter(face => face.status === "loaded");
      return [...new Set(loaded.map(face => face.family.replace(/["']/g, "")))].sort();
    })).toEqual(["Geist", "MiSans VF"]);
    expect(await app.evaluate(async ({ app, BrowserWindow }, entry) => {
      const state: typeof runtime = process.getBuiltinModule("module")!.createRequire(entry)("./runtime-state").runtime;
      app.emit("activate");
      const origin = state.nextServer?.origin;
      const tasks = origin ? await fetch(origin + "/api/tasks", {
        headers: { Origin: origin, Cookie: "desktop_session=" + state.desktopSessionToken },
      }) : null;
      return [BrowserWindow.getAllWindows().length, !!state.mainWindow, !!state.tray, tasks?.status ?? null];
    }, join(dist, "main.js"))).toEqual([1, false, false, started ? 503 : null]);
    expect(existsSync(installed)).toBe(false);
  }
  async function choose(page: Page, name: string) {
    const closed = desktop!.waitForEvent("close");
    await page.getByRole("button", { name }).click();
    await closed;
    desktop = undefined;
  }
  try {
    if (scenario === "startup") {
      const blocked = await launch();
      const prompt = await blocked.firstWindow();
      await checkWindow(blocked, prompt, false);
      expect(existsSync(join(data, "app.db"))).toBe(false);
      expect(requests).toBe(1);
      await choose(prompt, "退出应用");
      offline = true;
      const cached = await launch();
      const held = await cached.firstWindow();
      await checkWindow(cached, held, false);
      await held.getByRole("button", { name: "立即更新" }).click();
      await expect(held.getByRole("status")).toContainText("无法连接更新服务器");
      await checkWindow(cached, held, false);
      offline = false;
      await choose(held, "立即更新");
      expect(existsSync(installed)).toBe(true);
      return;
    }
    const running = await launch();
    const chat = await running.firstWindow();
    await chat.waitForURL(/\/chat/);
    expect((await chat.evaluate(() => window.riaDesktop!.updates!.state())).phase).toBe("idle");
    minimum = "1.2.10";
    const opened = running.waitForEvent("window");
    await chat.evaluate(() => { void window.riaDesktop!.updates!.check(); });
    const required = await opened;
    await checkWindow(running, required, true);
    await choose(required, "立即更新");
    expect(existsSync(installed)).toBe(true);
  } finally {
    await desktop?.close();
    server.closeAllConnections();
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
}

test("a signed minimum gates cold startup, offline restart and retry with automatic checks off @desktop", async () => {
  await withUpdateFeed("startup");
});

test("manual discovery replaces the workspace and stops new operations before installation @desktop", async () => {
  await withUpdateFeed("running");
});
