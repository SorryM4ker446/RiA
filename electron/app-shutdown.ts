import { app, BrowserWindow, dialog, globalShortcut } from "electron";
import { runtime, startupPresentations, windowTransitions } from "./runtime-state";
import { beginDesktopShutdown } from "./desktop-shutdown";

function exitDesktop(code: number) {
  try { runtime.chatStorage?.close(); }
  catch { runtime.logger?.warn("Unable to close desktop chat storage"); }
  app.exit(code);
}

export function registerDesktopShutdown() {
  let retry: (() => void) | undefined;
  function waitForRetry(error: unknown) {
    runtime.logger?.error("Still waiting for the local service to stop", error);
    const child = runtime.pendingServer!.child;
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    const controller = new AbortController();
    return new Promise<void>(resolve => {
      const resume = () => {
        if (retry !== resume) return;
        retry = undefined;
        child.off("exit", resume);
        controller.abort();
        resolve();
      };
      retry = resume;
      child.once("exit", resume);
      // Keep a way to retry even when the tray and the main window are gone.
      void Promise.resolve().then(() => {
        const chinese = app.getLocale().toLowerCase().startsWith("zh");
        return dialog.showMessageBox({
          type: "error", title: "RiA", signal: controller.signal,
          message: chinese ? "本地服务仍在运行，RiA 正在等待退出。" : "RiA is waiting for the local service to stop.",
          detail: chinese ? "服务停止后将自动退出。你也可以重试停止服务。" : "RiA will quit when the service stops. You can also try stopping it again.",
          buttons: [chinese ? "重试" : "Retry"],
        });
      }).then(resume, () => {
        if (!controller.signal.aborted) runtime.logger?.warn("Unable to show the shutdown prompt");
      });
    });
  }

  function shutdownDesktop(code: number) {
    if (retry) { retry(); return; }
    const shutdown = beginDesktopShutdown(runtime, () => {
      if (process.platform !== "win32") return;
      for (const window of BrowserWindow.getAllWindows()) {
        startupPresentations.get(window)?.dispose();
        windowTransitions.get(window)?.dispose();
        if (window.isVisible() || window.isMinimized()) window.hide();
      }
    }, () => globalShortcut.unregisterAll(), waitForRetry);
    void shutdown?.then(() => exitDesktop(code), error => {
      runtime.logger?.error("Desktop shutdown failed", error);
      if (!runtime.pendingServer) exitDesktop(1);
    });
  }

  app.on("before-quit", event => {
    // Keep Electron from destroying windows or bypassing a pending shutdown.
    event.preventDefault();
    shutdownDesktop(0);
  });
  return shutdownDesktop;
}
