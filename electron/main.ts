/* The desktop app's main process: start-up, and the application's own events. Its parts live beside it. */
import { createResumeRecovery } from "./resume-recovery";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { app, BrowserWindow, dialog, net, Notification, powerMonitor, globalShortcut } from "electron";
import { createDesktopLogger } from "./logger";
import { runDesktopMigrations } from "./migrations";
import { runWorkspaceUpgrade } from "./desktop-workspace-upgrade";
import { findAvailablePort } from "./next-server";
import { resolveDataRoot, resolveDesktopPaths } from "./paths";
import { dataMoveRequested, removeLegacyWebCache, settleDataLocation, webCacheForThisRun, writeNotes } from "./desktop-data-location";
import { DesktopSettingsStore } from "./settings";
import { createChatStorageWorker, DesktopChatStorage } from "./chat-storage";
import { importLegacyChatStorage } from "./legacy-chat-storage";
import { probeUpdateLocation } from "./update-location";
import { installationRoot, reconcileUpdateDirectory, removeEmptyVersionFolders, updateInstallInProgress, UpdateService } from "./updater";
import { DEVELOPMENT_APP_USER_MODEL_ID, INSTALLED_APP_USER_MODEL_ID } from "./app-identity";
import { UPDATE_SIGNING_PUBLIC_KEY } from "./update-signing-key";
import { createTaskNotificationDelivery, TaskReminderPoller, type TaskNotice } from "./task-reminders";
import { ConversationAlerts, createConversationNotificationDelivery } from "./conversation-alerts";
import { runtime, PRODUCT_NAME, DESKTOP_COOKIE_NAME, packagedRuntime, smokeTest, applicationVersion, smokeReminders, startupPresentations, windowTransitions } from "./runtime-state";
import { beginDesktopShutdown } from "./desktop-shutdown";
import { focusMainWindow, notificationIcon, openFromNotice, applyDesktopPresence, registerGlobalHotkey } from "./desktop-presence";
import { launchNextServer, restartLocalService, setDesktopCookie } from "./local-service";
import { broadcastUpdateState, launchUpdateInstaller, scheduleUpdateChecks, updatesSupported } from "./desktop-updates";
import { registerIpcHandlers } from "./ipc-handlers";
import { createMainWindow } from "./main-window";
import { runSmokeAssertion } from "./smoke-run";

if (process.env.DESKTOP_USER_DATA_DIR) {
  app.setPath("userData", process.env.DESKTOP_USER_DATA_DIR);
}

app.setName(PRODUCT_NAME);

/** The fixed path the data is opened at; a directory junction when the data was moved to another drive. */
const dataRoot = resolveDataRoot({
  isPackaged: packagedRuntime,
  userDataPath: app.getPath("userData"),
  compiledDirectory: __dirname,
  projectRootOverride: process.env.DESKTOP_PROJECT_ROOT,
  dataDirectoryOverride: process.env.DESKTOP_DATA_DIR,
});
/*
 * Chromium's HTTP cache lives with RiA's own cache, not in the profile folder on
 * the system drive. Chromium takes the folder only before the app is ready, so it
 * is read from the location record as it stands; a cache move this start makes
 * applies from the next one.
 */
const webCacheInUse = webCacheForThisRun(dataRoot);
app.commandLine.appendSwitch("disk-cache-dir", webCacheInUse);

/** Whether start-up has opened the main window; until then closing windows never quits. */
let mainWindowOpened = false;

const updateDirectory = join(app.getPath("temp"), `${PRODUCT_NAME}-updates`);
const singleInstanceLock = !(updatesSupported && updateInstallInProgress(updateDirectory)) && app.requestSingleInstanceLock();
if (!singleInstanceLock) {
  app.quit();
}

function exitDesktop(code: number) {
  try { runtime.chatStorage?.close(); }
  catch { runtime.logger?.warn("Unable to close desktop chat storage"); }
  app.exit(code);
}

async function bootstrap() {
  await app.whenReady();
  /*
    Windows groups a taskbar entry and routes a notification by this id, and
    takes the notification's name and icon from the Start menu shortcut the
    installer registers under it. Only an installed copy may use that id: a
    development or test run is electron.exe, and Windows remembers the name and
    icon of the first program that posts under an id, so sharing it left the
    installed application's notifications labelled "Electron".
  */
  app.setAppUserModelId(packagedRuntime ? INSTALLED_APP_USER_MODEL_ID : DEVELOPMENT_APP_USER_MODEL_ID);

  /*
   * The data folder is settled before anything opens it, the log included: a
   * requested move runs here, an interrupted one is finished or undone, and a
   * folder the data was moved to that cannot be found stops the start instead
   * of leaving an empty workspace in its place. Then the workspace upgrade, then
   * the migrations, then the service, so an update's migrations always run on
   * the data where it now lives.
   */
  const location = await settleDataLocation({ dataRoot, interactive: !smokeTest, webCacheInUse });
  runtime.dataLocation = { dataRoot, cacheDirectory: location.cacheDirectory, cacheUnavailable: location.cacheUnavailable };
  runtime.desktopPaths = resolveDesktopPaths({
    isPackaged: packagedRuntime,
    resourcesPath: process.resourcesPath,
    userDataPath: app.getPath("userData"),
    compiledDirectory: __dirname,
    projectRootOverride: process.env.DESKTOP_PROJECT_ROOT,
    runtimeDirectoryOverride: process.env.DESKTOP_RUNTIME_DIR,
    dataDirectoryOverride: process.env.DESKTOP_DATA_DIR,
    cacheDirectory: location.cacheDirectory,
  });
  runtime.logger = createDesktopLogger(runtime.desktopPaths.logFile);
  runtime.logger.info("Starting desktop application", {
    version: applicationVersion,
    packagedRuntime,
    platform: process.platform,
    osVersion: process.getSystemVersion(),
    gpu: app.getGPUFeatureStatus(),
  });
  writeNotes(runtime.logger, location.notes);
  removeLegacyWebCache(app.getPath("userData"), runtime.logger);

  runWorkspaceUpgrade({ desktopPaths: runtime.desktopPaths, logger: runtime.logger });

  runDesktopMigrations({
    databaseFile: runtime.desktopPaths.databaseFile,
    migrationsDirectory: runtime.desktopPaths.migrationsDirectory,
    backupsDirectory: runtime.desktopPaths.backupsDirectory,
    logger: runtime.logger,
  });
  runtime.settingsStore = new DesktopSettingsStore(runtime.desktopPaths.settingsFile);
  runtime.chatStorage = new DesktopChatStorage(join(dirname(runtime.desktopPaths.settingsFile), "chat-storage.db"), createChatStorageWorker);
  await importLegacyChatStorage({ store: runtime.chatStorage, logFile: runtime.desktopPaths.logFile, logger: runtime.logger, quitting: () => runtime.isQuitting });
  if (runtime.isQuitting) return;
  if (smokeTest) {
    const smokeSecret = `desktop-smoke-key-${process.pid}`;
    // Both providers are seeded so the smoke proves a second key is stored and
    // cleared on its own, not just that one key happens to work.
    const deepseekSecret = `desktop-smoke-deepseek-${process.pid}`;
    // These UI fixtures assert Chinese copy. Make their preference explicit
    // so the smoke checks do not depend on the host's system language.
    await runtime.settingsStore.save({ locale: "zh-CN", openrouterApiKey: smokeSecret, deepseekApiKey: deepseekSecret });
    const storedSettings = readFileSync(runtime.desktopPaths.settingsFile, "utf8");
    if (storedSettings.includes(smokeSecret) || storedSettings.includes(deepseekSecret)) {
      throw new Error("Desktop settings stored an API key without encryption.");
    }
    const smokeView = await runtime.settingsStore.getView();
    if (!smokeView.hasOpenrouterApiKey || !smokeView.hasDeepseekApiKey) {
      throw new Error("Desktop settings did not report both provider keys as configured.");
    }
    await runtime.settingsStore.save({ clearDeepseekApiKey: true });
    const clearedView = await runtime.settingsStore.getView();
    if (clearedView.hasDeepseekApiKey || !clearedView.hasOpenrouterApiKey) {
      throw new Error("Clearing one provider key disturbed another.");
    }
    await runtime.settingsStore.save({ deepseekApiKey: deepseekSecret });
  }
  runtime.desktopSessionToken = randomBytes(32).toString("hex");
  runtime.serverPort = await findAvailablePort();
  runtime.nextServer = await launchNextServer();
  /*
   * Release acceptance has to update a test machine to a build that is not
   * published yet, so a folder served over HTTP can stand in for the release.
   * It is no shortcut past the checks: the manifest must still verify against the
   * shipped key and the installer against the manifest.
   */
  const updateFeed = process.env.RIA_UPDATE_FEED_URL?.replace(/\/+$/, "");
  runtime.updateService = new UpdateService({
    ...(updateFeed ? { manifestUrl: `${updateFeed}/update-manifest.json`, installerUrl: manifest => `${updateFeed}/${manifest.filename}` } : {}),
    supported: updatesSupported,
    currentVersion: applicationVersion,
    directory: updateDirectory,
    // Windows Installer copies each package it runs into %WINDIR%\Installer.
    installerCacheDirectory: join(process.env.SystemRoot || "C:\\Windows", "Installer"),
    publicKey: UPDATE_SIGNING_PUBLIC_KEY,
    // Chromium's network stack, so the system proxy configuration applies.
    fetch: (url, init) => net.fetch(url, init),
    logger: runtime.logger,
    checkLocation: signal => probeUpdateLocation(join(process.resourcesPath, "RiA.UpdateProbe.exe"), installationRoot(process.execPath), runtime.logger!, signal),
    launch: launchUpdateInstaller,
    onChange: broadcastUpdateState,
    blocked: dataMoveRequested,
    previousInstall: updatesSupported
      ? await reconcileUpdateDirectory({ directory: updateDirectory, currentVersion: applicationVersion, logsDirectory: runtime.desktopPaths.logsDirectory, logger: runtime.logger })
      : null,
  });
  // Upgrades by earlier versions left their replaced versioned folders behind, empty.
  if (updatesSupported) void removeEmptyVersionFolders(process.execPath, runtime.logger);
  registerIpcHandlers();

  const settings = await runtime.settingsStore.getView();
  // The welcome page is for an installation that cannot call any model at all.
  // Keying it on one provider sent a workspace configured only for DeepSeek to
  // the settings screen on every launch, asking for a key it does not need.
  const hasAnyProviderKey = settings.hasOpenrouterApiKey || settings.hasDeepseekApiKey;
  const initialPath = packagedRuntime && !hasAnyProviderKey ? "/chat?settings=services&welcome=1" : "/chat";
  runtime.mainWindow = await createMainWindow(initialPath, true);
  if (runtime.isQuitting) return;
  mainWindowOpened = true;
  const showTaskNotice = createTaskNotificationDelivery(Notification, openFromNotice, runtime.logger, () => runtime.settingsStore?.getLocale() ?? "zh-CN", notificationIcon);
  // The notice stays in the app either way; the user chose which ones also appear on screen.
  const announceTaskNotice = (notice: TaskNotice) => { if (runtime.settingsStore?.showsTaskNotice(notice.title) !== false) showTaskNotice(notice); };
  runtime.reminderPoller = new TaskReminderPoller({
    connection: () => runtime.nextServer ? { origin: runtime.nextServer.origin, cookie: `${DESKTOP_COOKIE_NAME}=${runtime.desktopSessionToken}` } : null,
    supported: () => smokeTest || Notification.isSupported(),
    deliver: smokeTest ? task => { smokeReminders.push(task); } : announceTaskNotice,
    logger: runtime.logger,
  });
  runtime.reminderPoller.start();
  runtime.conversationAlerts = new ConversationAlerts({
    connection: () => runtime.nextServer ? { origin: runtime.nextServer.origin, cookie: `${DESKTOP_COOKIE_NAME}=${runtime.desktopSessionToken}` } : null,
    supported: () => !smokeTest && Notification.isSupported(),
    inFront: () => Boolean(runtime.mainWindow && !runtime.mainWindow.isDestroyed() && runtime.mainWindow.isVisible() && !runtime.mainWindow.isMinimized() && runtime.mainWindow.isFocused()),
    deliver: createConversationNotificationDelivery(Notification, openFromNotice, runtime.logger, () => runtime.settingsStore?.getLocale() ?? "zh-CN", notificationIcon),
    logger: runtime.logger,
  });
  runtime.conversationAlerts.start();
  /*
   * The tray and the global shortcut have to be set up on a cold start, not only
   * after a settings change. They were once wired into the service-restart path
   * alone, which meant a normally launched application had neither: closing the
   * window would quit even with "keep running in the tray" chosen, and the
   * shortcut the user had set was never taken.
   */
  if (!smokeTest) {
    await applyDesktopPresence().catch((error) => {
      runtime.logger?.warn("Could not apply the desktop presence setting", error);
    });
    const hotkey = await runtime.settingsStore?.getGlobalHotkey().catch(() => "");
    if (hotkey && !runtime.isQuitting) registerGlobalHotkey(hotkey);
  }
  const recoverAfterResume = createResumeRecovery({
    current: () => runtime.nextServer,
    quitting: () => runtime.isQuitting || runtime.restartInProgress !== null,
    healthy: async service => {
      try { return (await fetch(`${service.origin}/api/health`, { signal: AbortSignal.timeout(5000), redirect: "error" })).ok; }
      catch { return false; }
    },
    refreshSession: service => setDesktopCookie(service.origin),
    restart: () => {
      let destination = "/chat";
      try {
        const url = new URL(runtime.mainWindow?.webContents.getURL() ?? "");
        if (url.origin === runtime.nextServer?.origin) destination = `${url.pathname}${url.search}${url.hash}`;
      } catch { /* A stopped page has no local route to preserve. */ }
      return restartLocalService(destination);
    },
    poll: () => runtime.reminderPoller?.poll() ?? Promise.resolve(),
    failed: () => runtime.logger?.error("Unable to recover the local service after resume"),
  });
  powerMonitor.on("resume", () => { void recoverAfterResume(); });
  if (smokeTest) await Promise.all([recoverAfterResume(), recoverAfterResume()]);
  scheduleUpdateChecks();


  if (smokeTest) {
    await runSmokeAssertion();
    runtime.isQuitting = true;
    await runtime.reminderPoller.stop();
    await runtime.conversationAlerts?.stop();
    await runtime.nextServer.stop();
    exitDesktop(0);
  }
}

app.on("second-instance", () => {
  focusMainWindow();
});

// A crashed GPU process can leave the window unpainted without any error in the page.
app.on("child-process-gone", (_event, details) => runtime.logger?.error("Child process gone", details));

app.on("activate", () => {
  if (runtime.isQuitting) return;
  if (runtime.mainWindow) {
    focusMainWindow();
    return;
  }
  if (runtime.nextServer) {
    void createMainWindow("/chat").then((window) => {
      runtime.mainWindow = window;
    }).catch(error => {
      if (!runtime.isQuitting) runtime.logger?.warn("Could not open the main window", error);
    });
  }
});

/*
 * Closing the window with a tray present does not mean quitting. Without one
 * it does, which is the default and what happens until the user chooses
 * otherwise in settings.
 */
app.on("window-all-closed", () => {
  /*
   * Before the main window exists the only windows are start-up's own, such as
   * the progress window of a data or cache move. Closing the last of those is
   * not the user closing the app: quitting there ended the start right after
   * every move, so the restart that runs a move never came back. Start-up ends
   * itself when it has to, through its own failure path or the Quit choice.
   */
  if (!mainWindowOpened || runtime.isQuitting || runtime.tray) return;
  app.quit();
});

app.on("before-quit", (event) => {
  // Keep Electron from destroying a still-visible window or bypassing service
  // cleanup on a repeated Quit. The handler below completes the exit.
  event.preventDefault();
  const shutdown = beginDesktopShutdown(runtime, () => {
    if (process.platform !== "win32") return;
    for (const window of BrowserWindow.getAllWindows()) {
      startupPresentations.get(window)?.dispose();
      windowTransitions.get(window)?.dispose();
      if (window.isVisible() || window.isMinimized()) window.hide();
    }
  }, () => globalShortcut.unregisterAll());
  void shutdown?.catch(error => runtime.logger?.error("Desktop shutdown failed", error)).finally(() => exitDesktop(0));
});

if (singleInstanceLock) {
  void bootstrap().catch((error) => {
    if (runtime.isQuitting) return;
    const message = error instanceof Error ? error.message : String(error);
    runtime.logger?.error("Desktop application failed to start", error);
    if (!smokeTest) dialog.showErrorBox(`${PRODUCT_NAME} failed to start`, `${message}\n\nSee the desktop log for details.`);
    runtime.isQuitting = true;
    void (async () => { await runtime.reminderPoller?.stop(); await runtime.conversationAlerts?.stop(); await runtime.nextServer?.stop(); })().finally(() => exitDesktop(1));
  });
}
