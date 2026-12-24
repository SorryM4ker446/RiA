import { app, BrowserWindow, globalShortcut } from "electron";
import { runtime, startupPresentations, windowTransitions } from "./runtime-state";
import { beginDesktopShutdown } from "./desktop-shutdown";

export function exitDesktop(code: number) {
  try { runtime.chatStorage?.close(); }
  catch { runtime.logger?.warn("Unable to close desktop chat storage"); }
  app.exit(code);
}

export function registerDesktopShutdown() {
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
}
