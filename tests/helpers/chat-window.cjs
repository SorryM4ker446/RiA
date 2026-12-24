// Playwright owns the standalone service. Only this test process installs
// measurements or overrides the window size and background throttling.
const { app } = require("electron");
const { realpathSync } = require("node:fs");
const { basename, dirname, join, resolve } = require("node:path");
const { createChatStorageWorker, DesktopChatStorage } = require("../../electron-dist/chat-storage");
const { registerIpcHandlers } = require("../../electron-dist/ipc-handlers");
const { exitDesktop, registerDesktopShutdown } = require("../../electron-dist/app-shutdown");
const { applyDesktopPresence, showMainWindow } = require("../../electron-dist/desktop-presence");
const { createDesktopLogger } = require("../../electron-dist/logger");
const { createMainWindow } = require("../../electron-dist/main-window");
const { resolveDesktopPaths } = require("../../electron-dist/paths");
const { DesktopSettingsStore } = require("../../electron-dist/settings");
const { runtime, smokeTest, packagedRuntime } = require("../../electron-dist/runtime-state");

const { RIA_CHAT_TEST_ORIGIN: origin, RIA_CHAT_TEST_MODE: mode, RIA_CHAT_TEST_ROOT: root } = process.env;
const profile = app.getPath("userData");
const cache = join(root, "cache");
if (smokeTest || packagedRuntime || !["full", "performance"].includes(mode) ||
    !/^http:\/\/localhost:\d+$/.test(origin) || !process.env.DESKTOP_SESSION_TOKEN ||
    dirname(root) !== resolve(".desktop-data/test") || !/^http-[a-zA-Z0-9]{6}$/.test(basename(root)) ||
    realpathSync(root) !== root || realpathSync(join(root, "app.db")) !== join(root, "app.db") ||
    profile !== join(root, "profile") || app.getPath("sessionData") !== profile ||
    !process.argv.includes("--user-data-dir=" + profile) ||
    [profile, cache, join(root, "config")].some(path => realpathSync(path) !== path)) {
  throw new Error("Expected an isolated desktop test service and profile");
}
app.commandLine.appendSwitch("disk-cache-dir", join(cache, "web"));
registerDesktopShutdown();

app.whenReady().then(async () => {
  runtime.desktopPaths = resolveDesktopPaths({
    isPackaged: false, userDataPath: profile, dataDirectoryOverride: root,
    compiledDirectory: resolve(__dirname, "../../electron-dist"), cacheDirectory: cache,
  });
  runtime.logger = createDesktopLogger(runtime.desktopPaths.logFile);
  runtime.settingsStore = new DesktopSettingsStore(runtime.desktopPaths.settingsFile, ["zh-CN"]);
  runtime.dataLocation = { dataRoot: root, cacheDirectory: cache, cacheUnavailable: null };
  runtime.desktopSessionToken = process.env.DESKTOP_SESSION_TOKEN;
  runtime.nextServer = { origin, stop: async () => {} };
  const database = join(dirname(runtime.desktopPaths.settingsFile), "chat-storage.db");
  if (mode === "performance") {
    require("./chat-metrics.cjs")(database);
    app.once("browser-window-created", (_, window) => {
      window.setSize(1280, 800);
      window.webContents.setBackgroundThrottling(false);
    });
  } else {
    runtime.chatStorage = new DesktopChatStorage(database, createChatStorageWorker);
  }
  registerIpcHandlers();
  // The performance test installs its routes before entering chat.
  runtime.mainWindow = await createMainWindow(mode === "full" ? "/chat" : "/api/health", mode === "full");
  await applyDesktopPresence();
  app.on("activate", showMainWindow);
}).catch(error => {
  console.error(error);
  exitDesktop(1);
});
