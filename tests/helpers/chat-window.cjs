// Run only in Playwright's isolated Electron process. Use the production bridge and handlers.
const { app, BrowserWindow, ipcMain } = require("electron");
const { resolve } = require("node:path");
const { Worker, setEnvironmentData } = require("node:worker_threads");
const { DesktopChatStorage } = require("../../electron-dist/chat-storage");
const { registerIpcHandlers } = require("../../electron-dist/ipc-handlers");
const { runtime } = require("../../electron-dist/runtime-state");

const profile = app.getPath("userData");
if (!process.env.RIA_CHAT_TEST_ORIGIN || !process.argv.includes("--user-data-dir=" + profile)) {
  throw new Error("Expected a dedicated test profile");
}
runtime.nextServer = { origin: process.env.RIA_CHAT_TEST_ORIGIN };
runtime.settingsStore = { getView: () => ({ locale: "zh-CN" }) };
const counters = new Int32Array(new SharedArrayBuffer(4096));
setEnvironmentData("composer-commits", counters);
require("./chat-commits.cjs");
runtime.chatStorage = new DesktopChatStorage(resolve(profile, "chat-storage.db"), file =>
  new Worker(resolve(__dirname, "../../electron-dist/chat-storage-worker.js"), {
    workerData: file, execArgv: ["--require", resolve(__dirname, "chat-commits.cjs")],
  }));
global.chatMetrics = { sync: 0, async: 0 };
global.measureChat = stall => {
  runtime.chatStorage.flushEdits();
  const snapshot = { ...global.chatMetrics, commits: Array.from(counters.slice(2, 2 + counters[1]), us => us / 1000) };
  global.chatMetrics = { sync: 0, async: 0 };
  counters[0] = Number(stall);
  counters[1] = 0;
  return snapshot;
};
ipcMain.on("desktop:chat:storage", () => global.chatMetrics.sync++);
const handle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, handler) => handle(channel, (...args) => {
  if (channel.startsWith("desktop:chat:")) global.chatMetrics.async++;
  const response = handler(...args);
  if (global.crashOnEdit && channel === "desktop:chat:edit") {
    global.crashOnEdit = false;
    args[0].sender.forcefullyCrashRenderer();
  }
  return response;
});
app.whenReady().then(() => {
  registerIpcHandlers();
  runtime.mainWindow = new BrowserWindow({ width: 1280, height: 800, show: false,
    webPreferences: { preload: resolve(__dirname, "../../electron-dist/preload.js"),
      sandbox: true, contextIsolation: true, backgroundThrottling: false } });
  runtime.mainWindow.showInactive();
  runtime.mainWindow.loadURL("about:blank");
});
app.on("will-quit", () => runtime.chatStorage.close());
