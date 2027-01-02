/* Looking for, announcing and installing updates of an installed copy. */
import { basename, dirname, join } from "node:path";
import { app, Notification, powerMonitor } from "electron";
import { installationRoot, launchInstaller, type InstallPlan, type UpdateState } from "./updater";
import { runtime, PRODUCT_NAME, smokeTest } from "./runtime-state";
import { notificationIcon, quitFromTray, registerGlobalHotkey, showMainWindow } from "./desktop-presence";
import { createRequiredUpdateWindow } from "./required-update-window";
import { pauseForRequiredUpdate } from "./desktop-handoff";

/*
 * Updates replace an installed copy, so only an installed copy looks for them: a
 * development build has nothing for an installer to replace, and a smoke run must
 * not reach the network or touch the download folder an installed copy uses.
 */
export const updatesSupported = app.isPackaged && process.platform === "win32" && !smokeTest;
const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

function failClosed(error: unknown) {
  if (runtime.isQuitting) return;
  runtime.logger?.error("Could not isolate the required update", error);
  quitFromTray();
}

function showUpdateWindow(state: UpdateState) {
  if (runtime.updateWindow) return runtime.updateWindow.update(state);
  runtime.updateWindow = createRequiredUpdateWindow({
    state, locale: runtime.settingsStore!.getLocale(),
    apply: () => {
      const service = runtime.updateService;
      if (!runtime.isQuitting && service?.getState().minimumSupportedVersion) void service.apply().catch(failClosed);
    },
    quit: quitFromTray,
    failed: failClosed,
  });
}

/** The workspace cannot be reopened in this process. Already accepted work still
 * owns its normal installation interlock until it finishes or the user quits. */
async function closeWorkspaceForUpdate() {
  runtime.updateNotification?.close();
  runtime.tray?.destroy();
  runtime.tray = null;
  registerGlobalHotkey("");
  if (runtime.mainWindow && !runtime.mainWindow.isDestroyed()) runtime.mainWindow.destroy();
  // Do not let an overlapping restart launch another scheduler. If it already
  // adopted the replacement, that is the service which must acknowledge the pause.
  runtime.restartAbort?.abort(new Error("RiA requires an update."));
  if (runtime.restartInProgress) await runtime.restartInProgress.catch(error => runtime.logger?.warn("Service restart ended during the update check", error));
  if (runtime.isQuitting) return;
  if (runtime.pendingServer) throw new Error("A local service is still stopping.");
  await Promise.all([pauseForRequiredUpdate(runtime), runtime.reminderPoller?.stop(), runtime.conversationAlerts?.stop()]);
}

export function broadcastUpdateState(state: UpdateState) {
  if (runtime.isQuitting) return;
  if (state.minimumSupportedVersion) {
    try {
      if (!runtime.updateWindow && (runtime.mainWindow || runtime.nextServer || runtime.restartInProgress || runtime.pendingServer)) {
        // No installer can start until the local service has stopped admitting work.
        showUpdateWindow({ ...state, phase: "checking" });
        void closeWorkspaceForUpdate().then(() => {
          if (!runtime.isQuitting) showUpdateWindow(state);
        }).catch(failClosed);
      } else showUpdateWindow(state);
    } catch (error) { failClosed(error); }
    return;
  }
  if (runtime.mainWindow && !runtime.mainWindow.isDestroyed()) runtime.mainWindow.webContents.send("desktop:update:changed", state);
}

/**
 * Runs the installer once this process has gone, from a helper that outlives it
 * (see launchInstaller). The downloaded Setup or Windows Installer receives the handoff.
 */
export async function launchUpdateInstaller(plan: Pick<InstallPlan, "installer" | "installLog" | "resultFile">, registeredRoot: string): Promise<void> {
  const system = join(process.env.SystemRoot || "C:\\Windows", "System32");
  // Setup independently checks the running path. A legacy MSI needs the verified registered path.
  const installRoot = plan.installer.endsWith(".exe") ? installationRoot(process.execPath) : registeredRoot;
  await launchInstaller({
    ...plan,
    installRoot,
    // The running alias may disappear or point elsewhere while Setup runs.
    relaunch: join(registeredRoot, basename(process.execPath)),
    waitForPid: process.pid,
  }, { directory: dirname(plan.installer), system });
  runtime.logger?.info("Quitting so the update can install", { installRoot });
  // Give the visible update dialog time to show the handoff. The prepared
  // launcher waits for the actual process exit before starting Windows Installer.
  setTimeout(quitFromTray, 1500);
}

export function notifyUpdateAvailable(version: string) {
  if (!Notification.isSupported()) return;
  const english = runtime.settingsStore?.getLocale() === "en-US";
  runtime.updateNotification?.close();
  runtime.updateNotification = new Notification({
    ...notificationIcon(),
    title: english ? `${PRODUCT_NAME} ${version} is available` : `${PRODUCT_NAME} ${version} 已发布`,
    body: english ? "Open Settings › Application to download and install it." : "在 设置 › 应用 中下载并安装。",
  });
  runtime.updateNotification.once("click", () => {
    showMainWindow();
    if (runtime.mainWindow && !runtime.mainWindow.isDestroyed()) runtime.mainWindow.webContents.send("desktop:update:open");
  });
  runtime.updateNotification.show();
}

function optionalChecksEnabled() {
  try { return runtime.settingsStore?.getAutoCheckUpdates() ?? true; } catch { return false; }
}

/** Check before opening the workspace. Keep a slow network request visible and cancellable by quitting. */
export async function checkStartupVersion(): Promise<boolean> {
  if (!updatesSupported || !runtime.updateService) return !runtime.isQuitting;
  const service = runtime.updateService;
  const waiting = setTimeout(() => {
    if (runtime.isQuitting) return;
    try { showUpdateWindow({ ...service.getState(), phase: "checking" }); }
    catch (error) { failClosed(error); }
  }, 1000);
  try {
    const state = await service.check({ requiredOnly: !optionalChecksEnabled() });
    if (runtime.isQuitting || state.minimumSupportedVersion) return false;
    runtime.updateWindow?.dismiss();
    runtime.updateWindow = null;
    return true;
  } finally { clearTimeout(waiting); }
}

function announceOptionalUpdate() {
  const state = runtime.updateService?.getState();
  if (runtime.isQuitting || !optionalChecksEnabled() || !state || state.minimumSupportedVersion) return;
  if (state.phase === "available" && state.availableVersion && state.availableVersion !== runtime.notifiedUpdateVersion) {
    runtime.notifiedUpdateVersion = state.availableVersion;
    notifyUpdateAvailable(state.availableVersion);
  }
}

export async function runAutomaticUpdateCheck() {
  if (!updatesSupported || !runtime.updateService || runtime.isQuitting || runtime.updateWindow) return;
  await runtime.updateService.check({ requiredOnly: !optionalChecksEnabled() });
  announceOptionalUpdate();
}

export function scheduleUpdateChecks() {
  if (!updatesSupported) return;
  const run = () => { void runAutomaticUpdateCheck().catch(error => runtime.logger?.warn("Automatic update check failed", error)); };
  announceOptionalUpdate();
  setInterval(run, UPDATE_CHECK_INTERVAL_MS).unref();
  // A machine that slept through the interval checks when it wakes, not hours later.
  powerMonitor.on("resume", () => {
    const checkedAt = runtime.updateService?.lastCheckedAt;
    if (!checkedAt || Date.now() - checkedAt >= UPDATE_CHECK_INTERVAL_MS) run();
  });
}
