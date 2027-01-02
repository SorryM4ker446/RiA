/* What the page may ask of the desktop shell, each request checked to come from the app's own page. */
import { openLocalFile } from "./open-local-file";
import { type WindowAction } from "./window-transitions";
import { realpathSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { app, BrowserWindow, dialog, ipcMain, Notification, shell, type IpcMainInvokeEvent } from "electron";
import { reserveDesktopHandoff, type DesktopHandoff } from "./desktop-handoff";
import { includesServiceSettings, type DesktopSettingsInput } from "./settings";
import { runtime, PRODUCT_NAME, packagedRuntime, smokeTest, applicationVersion, windowTransitions, startupPresentations } from "./runtime-state";
import { quitFromTray, registerGlobalHotkey, updateTrayMenu, applyDesktopPresence } from "./desktop-presence";
import { restartLocalService } from "./local-service";
import { runAutomaticUpdateCheck } from "./desktop-updates";
import {
  acknowledge, checkLocation, chooseLocationFolder, dataLocationSizes, dataLocationView, deleteCopy, dismissLowSpace, forgetCopy,
  moveLocation, openListedFolder, type LocationKind,
} from "./desktop-data-location";

const locationKind = (value: unknown): LocationKind => {
  if (value !== "data" && value !== "cache") throw new Error("Unknown location kind.");
  return value;
};
/** A folder path from the page: absolute and bounded, or null where the request allows it. */
function folderPath(value: unknown): string;
function folderPath(value: unknown, nullable: true): string | null;
function folderPath(value: unknown, nullable = false): string | null {
  if (value === null && nullable) return null;
  if (typeof value !== "string" || !value || value.length > 1024 || !isAbsolute(value)) throw new Error("Invalid folder path.");
  return value;
}
const settledLocation = () => {
  if (!runtime.dataLocation) throw new Error("The data location is not settled.");
  return runtime.dataLocation;
};

export function assertTrustedIpcSender(event: IpcMainInvokeEvent | Electron.IpcMainEvent) {
  if (runtime.updateWindow || !runtime.nextServer) throw new Error("Desktop service is not ready.");
  // senderFrame is the frame that actually sent this; getURL() is the top
  // frame, so a subframe would be checked against the wrong document.
  const senderUrl = event.senderFrame?.url ?? event.sender.getURL();
  let senderOrigin = "";
  try {
    senderOrigin = new URL(senderUrl).origin;
  } catch {
    throw new Error("Desktop request came from an invalid renderer URL.");
  }
  if (senderOrigin !== runtime.nextServer.origin) {
    throw new Error("Desktop request came from an untrusted renderer.");
  }
}

export function performWindowAction(target: BrowserWindow, action: WindowAction) {
  const transitions = windowTransitions.get(target);
  if (transitions) { transitions.request(action); return; }
  if (action === "minimize") target.minimize();
  else if (action === "close") target.close();
  else if (target.isMaximized()) target.unmaximize(); else target.maximize();
}

/** A path with its links resolved; the path as given when it cannot be read. */
function realPath(path: string) {
  try { return realpathSync.native(path); } catch { return path; }
}
const samePlace = (a: string, b: string) => process.platform === "win32" ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);

function scheduleServiceRestart(reservation: DesktopHandoff, destination?: string) {
  // Keep the exclusive reservation while the save acknowledgement reaches the page.
  setTimeout(() => {
    if (runtime.isQuitting) return;
    void restartLocalService(destination).catch(error => {
      runtime.logger?.error("Unable to restart the local service", error);
      if (!smokeTest && !runtime.isQuitting) dialog.showErrorBox("Unable to restart", "See the desktop log for details.");
    }).finally(reservation.release);
  }, 150);
}

export function registerIpcHandlers() {
  // The caption is drawn by the page, so the verbs live here rather than in the
  // window factory: `createMainWindow` runs a second time from `activate`, and
  // registering there duplicated every `on` listener (one click, N actions) and
  // made `ipcMain.handle` throw on the second call.
  //
  // These are `send` rather than `invoke` so the page never waits on a window
  // operation. That also means there is no promise for Electron to turn a throw
  // into a rejection, so the trust check is caught here: an unhandled throw in
  // an `ipcMain.on` callback is an uncaught exception in the main process, and
  // a refused sender would take the whole shell down instead of being ignored.
  const guarded = (event: Electron.IpcMainEvent, action: (target: BrowserWindow) => void) => {
    try {
      assertTrustedIpcSender(event);
    } catch {
      return;
    }
    const target = BrowserWindow.fromWebContents(event.sender);
    if (target && !target.isDestroyed()) action(target);
  };
  ipcMain.on("desktop:window:minimize", (event) => {
    guarded(event, (target) => performWindowAction(target, "minimize"));
  });
  ipcMain.on("desktop:window:toggle-maximize", (event) => {
    guarded(event, (target) => performWindowAction(target, "toggle-maximize"));
  });
  ipcMain.on("desktop:window:close", (event) => {
    guarded(event, (target) => performWindowAction(target, "close"));
  });
  // The page mounts before it can have observed a maximise event, so the initial
  // state has to be pullable. This one is an `invoke`, so a rejected sender
  // becomes a rejected promise instead.
  ipcMain.handle("desktop:window:state", (event) => {
    assertTrustedIpcSender(event);
    return { maximized: BrowserWindow.fromWebContents(event.sender)?.isMaximized() ?? false };
  });

  const startupFor = (event: IpcMainInvokeEvent) => {
    assertTrustedIpcSender(event);
    if (event.senderFrame !== event.sender.mainFrame) throw new Error("Startup presentation belongs to the main frame.");
    const target = BrowserWindow.fromWebContents(event.sender);
    return target && !target.isDestroyed() ? startupPresentations.get(target) : undefined;
  };
  ipcMain.handle("desktop:startup:claim", event => startupFor(event)?.claim() ?? null);
  ipcMain.handle("desktop:startup:present", (event, token: unknown) => startupFor(event)?.present(token) ?? false);

  ipcMain.handle("desktop:chat:paste", (event) => {
    assertTrustedIpcSender(event);
    if (event.senderFrame !== event.sender.mainFrame || !event.sender.isFocused()) return false;
    // Deliver the platform paste event to the focused editor without granting
    // the page access to read the system clipboard through the Clipboard API.
    event.sender.paste();
    return true;
  });

  ipcMain.handle("desktop:chat:edit", (event, edit: unknown) => {
    assertTrustedIpcSender(event);
    const store = runtime.chatStorage;
    if (event.senderFrame !== event.sender.mainFrame || !store) throw new Error("Desktop chat storage is unavailable.");
    return store.edit(event.sender.id, edit);
  });

  // The renderer moves a draft to pending storage before sending it. It must
  // know the write survived before it can discard the draft it already kept.
  ipcMain.on("desktop:chat:storage", (event, operation: unknown, key: unknown, value: unknown) => {
    try {
      assertTrustedIpcSender(event);
      const store = runtime.chatStorage;
      if (event.senderFrame !== event.sender.mainFrame || !store) throw new Error("Desktop chat storage is unavailable.");
      if (operation === "flushEdits") {
        event.returnValue = { ok: true, value: store.flushEdits(event.sender.id, typeof key === "string" ? key : undefined) };
        return;
      }
      let result: string | string[] | null | boolean | void;
      switch (operation) {
        case "getItem": result = store.getItem(key); break;
        case "setItem": result = store.setItem(key, value); break;
        case "removeItem": result = store.removeItem(key); break;
        case "keys": result = store.keys(key); break;
        case "compareAndSet": result = store.compareAndSet(key); break;
        case "importLegacy": result = store.importLegacy(runtime.nextServer!.origin, key); break;
        default: throw new Error("Unknown desktop chat storage operation.");
      }
      event.returnValue = { ok: true, value: result };
    } catch {
      event.returnValue = { ok: false };
    }
  });

  /*
   * Where things really are, for the diagnostics the settings copy. The data is
   * opened at a fixed path, which after a move is only a link to where it lives;
   * reporting that path said the data was still on the system drive. Every path
   * here has its links resolved. Media is part of the data and has no place of its
   * own to report.
   */
  ipcMain.handle("desktop:runtime:get", (event) => {
    assertTrustedIpcSender(event);
    if (!runtime.desktopPaths) throw new Error("Desktop paths are not initialized.");
    const fixedData = runtime.dataLocation?.dataRoot ?? dirname(runtime.desktopPaths.databaseFile);
    const dataDirectory = realPath(fixedData);
    const cacheDirectory = realPath(runtime.dataLocation?.cacheDirectory ?? fixedData);
    return {
      appVersion: applicationVersion,
      packaged: packagedRuntime,
      platform: process.platform,
      dataDirectory,
      dataMoved: !samePlace(dataDirectory, fixedData),
      cacheDirectory,
      cacheSeparate: !samePlace(cacheDirectory, dataDirectory),
      logFile: realPath(runtime.desktopPaths.logFile),
      notificationsSupported: Notification.isSupported(),
    };
  });
  ipcMain.handle("desktop:logs:open", async (event) => {
    assertTrustedIpcSender(event);
    if (!runtime.desktopPaths) throw new Error("Desktop paths are not initialized.");
    const failure = await shell.openPath(realPath(runtime.desktopPaths.logsDirectory));
    return { opened: !failure };
  });

  ipcMain.handle("desktop:settings:get", async (event) => {
    assertTrustedIpcSender(event);
    if (!runtime.settingsStore) throw new Error("Desktop settings store is not ready.");
    return runtime.settingsStore.getView();
  });

  const updates = (event: IpcMainInvokeEvent) => {
    assertTrustedIpcSender(event);
    if (!runtime.updateService) throw new Error("Desktop updates are not ready.");
    return runtime.updateService;
  };
  ipcMain.handle("desktop:update:state", event => updates(event).getState());
  ipcMain.handle("desktop:update:check", event => updates(event).check());
  // The confirmed installer handoff owns quitting; repeated IPC requests only see progress.
  ipcMain.handle("desktop:update:apply", event => {
    const service = updates(event);
    void service.apply().catch(error => runtime.logger?.error("Update failed", error));
    return service.getState();
  });
  ipcMain.handle("desktop:update:cancel", event => updates(event).cancelDownload());

  ipcMain.handle("desktop:folder:reveal", async (event, target: unknown) => {
    assertTrustedIpcSender(event);
    if (typeof target !== "string" || !target) return { revealed: false };
    // Containment is not decided here. It was decided by the service, which
    // resolved the path inside a granted folder using the same check every read
    // goes through; this handler only selects what it is handed, so it is not a
    // second boundary and nothing above it should be read as one.
    if (!isAbsolute(target)) return { revealed: false };
    shell.showItemInFolder(target);
    return { revealed: true };
  });

  ipcMain.handle("desktop:file:open", async (event, target: unknown) => {
    assertTrustedIpcSender(event);
    return openLocalFile(target, path => shell.openPath(path));
  });

  const choosePath = (kind: "openDirectory" | "openFile") => async (event: Electron.IpcMainInvokeEvent) => {
    assertTrustedIpcSender(event);
    const parent = BrowserWindow.fromWebContents(event.sender);
    if (!parent) return { canceled: true, path: "" };
    const result = await dialog.showOpenDialog(parent, {
      title: PRODUCT_NAME,
      properties: [kind, "dontAddToRecent"],
    });
    if (result.canceled || result.filePaths.length === 0) return { canceled: true, path: "" };
    return { canceled: false, path: result.filePaths[0] };
  };
  ipcMain.handle("desktop:folder:choose", choosePath("openDirectory"));
  ipcMain.handle("desktop:file:choose", choosePath("openFile"));

  ipcMain.handle("desktop:service:restart", async event => {
    assertTrustedIpcSender(event);
    const reservation = reserveDesktopHandoff(runtime, "settings");
    try {
      await reservation.acquire();
      reservation.assertCurrent();
      scheduleServiceRestart(reservation, "/chat?settings=services&restarted=1");
    } catch (error) {
      reservation.release();
      throw error;
    }
  });

  ipcMain.handle("desktop:settings:save", async (event, input: DesktopSettingsInput) => {
    assertTrustedIpcSender(event);
    if (!runtime.settingsStore) throw new Error("Desktop settings store is not ready.");
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new Error("Invalid desktop settings payload.");
    }
    const reservation = includesServiceSettings(input) ? reserveDesktopHandoff(runtime, "settings") : undefined;
    const result = await runtime.settingsStore.saveConfiguration(input, reservation).catch(error => {
      reservation?.release();
      throw error;
    });
    if (reservation) {
      if (result.restarting) {
        const destination = new URLSearchParams({ settings: "services", saved: "1" });
        for (const id of result.refreshProviders) destination.append("refresh", id);
        scheduleServiceRestart(reservation, "/chat?" + destination);
      } else reservation.release();
    }
    if (input.locale !== undefined && runtime.tray) updateTrayMenu(runtime.tray);
    /*
     * The close behaviour and the tray follow the setting immediately, rather
     * than at some restart the user did not know they needed. The service restart
     * is only for what the server reads at start-up — the keys, the proxy and the
     * OpenRouter identity — so switching the close behaviour no longer parks the
     * window on `about:blank` and reloads it for a change that needed neither.
     */
    if (input.autoCheckUpdates === true) void runAutomaticUpdateCheck().catch(error => runtime.logger?.warn("Update check failed", error));
    if (input.closeBehaviour !== undefined) {
      /*
       * Deliberately not swallowed. `settings.json` saying "tray"
       * while no tray was ever created is a state the user cannot see and cannot
       * get out of, so the failure is allowed to reach the screen that asked for
       * the change.
       */
      await applyDesktopPresence();
    }
    return result;
  });

  /*
   * Where the data and the cache are, and moving them. A move is only recorded
   * here; it runs at the next start, before anything opens the data, so the
   * reply comes first and the application then restarts into it.
   */
  ipcMain.handle("desktop:data-location:view", async event => {
    assertTrustedIpcSender(event);
    const location = settledLocation();
    return dataLocationView(location.dataRoot, { path: location.cacheDirectory, unavailable: location.cacheUnavailable });
  });
  ipcMain.handle("desktop:data-location:sizes", async event => {
    assertTrustedIpcSender(event);
    const location = settledLocation();
    return dataLocationSizes(location.dataRoot, location.cacheDirectory);
  });
  ipcMain.handle("desktop:data-location:choose", async (event, kind: unknown) => {
    assertTrustedIpcSender(event);
    const parent = BrowserWindow.fromWebContents(event.sender);
    return parent ? chooseLocationFolder(parent, locationKind(kind)) : null;
  });
  ipcMain.handle("desktop:data-location:check", async (event, input: { kind?: unknown; target?: unknown } | undefined) => {
    assertTrustedIpcSender(event);
    const kind = locationKind(input?.kind);
    const target = kind === "cache" ? folderPath(input?.target, true) : folderPath(input?.target);
    return checkLocation(settledLocation().dataRoot, kind, target, runtime.updateService?.getState().phase ?? null);
  });
  ipcMain.handle("desktop:data-location:move", async (event, input: { kind?: unknown; target?: unknown } | undefined) => {
    assertTrustedIpcSender(event);
    const kind = locationKind(input?.kind);
    const target = kind === "cache" ? folderPath(input?.target, true) : folderPath(input?.target);
    return moveLocation({
      dataRoot: settledLocation().dataRoot, kind, target,
      updatePhase: runtime.updateService?.getState().phase ?? null,
      restart: () => {
        if (runtime.isQuitting) return;
        runtime.logger?.info("Restarting to move the data or cache folder", { kind });
        app.relaunch();
        quitFromTray();
      },
    });
  });
  ipcMain.handle("desktop:data-location:delete-copy", async (event, path: unknown) => {
    assertTrustedIpcSender(event);
    const result = await deleteCopy(settledLocation().dataRoot, folderPath(path));
    runtime.logger?.info("Deleted a data copy", { path, ok: result.ok });
    return result;
  });
  ipcMain.handle("desktop:data-location:forget-copy", async (event, path: unknown) => {
    assertTrustedIpcSender(event);
    return forgetCopy(settledLocation().dataRoot, folderPath(path));
  });
  ipcMain.handle("desktop:data-location:acknowledge", async (event, id: unknown) => {
    assertTrustedIpcSender(event);
    if (typeof id === "string" && id.length <= 64) acknowledge(settledLocation().dataRoot, id);
  });
  ipcMain.handle("desktop:data-location:dismiss-low-space", async event => {
    assertTrustedIpcSender(event);
    dismissLowSpace(settledLocation().dataRoot);
  });
  ipcMain.handle("desktop:data-location:open", async (event, path: unknown) => {
    assertTrustedIpcSender(event);
    const location = settledLocation();
    return openListedFolder(location.dataRoot, location.cacheDirectory, folderPath(path));
  });

  ipcMain.handle("desktop:hotkey:set", async (event, accelerator: unknown) => {
    assertTrustedIpcSender(event);
    if (typeof accelerator !== "string") return { ok: false, hotkey: "", reason: "invalid" as const };
    const outcome = registerGlobalHotkey(accelerator);
    if (!outcome.ok || !runtime.settingsStore) return outcome;
    try {
      await runtime.settingsStore.save({ globalHotkey: accelerator });
    } catch (error) {
      /*
       * A write that failed leaves the combination live in the operating system
       * until the next launch and the stored record holding the previous one, so
       * the two disagree about what the user's shortcut is. Put the stored one
       * back rather than telling them it saved, and say so instead of reporting
       * success for a shortcut that will not survive a restart.
       */
      runtime.logger?.warn("Could not store the global shortcut", error);
      const previous = await runtime.settingsStore.getGlobalHotkey().catch(() => "");
      registerGlobalHotkey(previous);
      return { ok: false, hotkey: previous, reason: "not-stored" as const };
    }
    return outcome;
  });
}
