/* The local Next.js service the window talks to: launching it, noticing it stop, and restarting it. */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { app, session } from "electron";
import { desktopServiceEnvironment, startNextServer, type NextServerExit, type RunningNextServer } from "./next-server";
import { toSqliteUrl } from "./paths";
import { runtime, PRODUCT_NAME, DESKTOP_COOKIE_NAME, packagedRuntime, smokeTest } from "./runtime-state";
import { applyDesktopPresence, registerGlobalHotkey } from "./desktop-presence";

export async function resolveServerEnvironment(): Promise<Record<string, string>> {
  if (!runtime.settingsStore) throw new Error("Desktop settings store is not ready.");
  return desktopServiceEnvironment({ ...await runtime.settingsStore.getServerEnvironment(),
    RIA_USER_DESKTOP: app.getPath("desktop"), RIA_USER_DOCUMENTS: app.getPath("documents"), RIA_USER_DOWNLOADS: app.getPath("downloads"),
  });
}

export async function launchNextServer(signal?: AbortSignal): Promise<RunningNextServer> {
  if (!runtime.desktopPaths || !runtime.logger) throw new Error("Desktop paths are not initialized.");
  if (packagedRuntime && !existsSync(runtime.desktopPaths.serverEntry)) {
    throw new Error(`Packaged Next.js server is missing: ${runtime.desktopPaths.serverEntry}`);
  }

  const nodeExecutable = process.env.DESKTOP_NODE_EXECUTABLE || process.env.npm_node_execpath || "node";
  runtime.desktopHandoffToken = randomBytes(32).toString("hex");
  return startNextServer({
    packagedRuntime,
    projectRoot: runtime.desktopPaths.projectRoot,
    runtimeDirectory: runtime.desktopPaths.runtimeDirectory,
    serverEntry: runtime.desktopPaths.serverEntry,
    nodeExecutable,
    databaseUrl: toSqliteUrl(runtime.desktopPaths.databaseFile),
    mediaDirectory: runtime.desktopPaths.mediaDirectory,
    cacheDirectory: runtime.desktopPaths.cacheDirectory,
    desktopSessionToken: runtime.desktopSessionToken,
    port: runtime.serverPort,
    environment: { ...await resolveServerEnvironment(), DESKTOP_HANDOFF_TOKEN: runtime.desktopHandoffToken },
    onSpawn: server => { runtime.pendingServer = server; },
    logger: runtime.logger,
    signal,
    onUnexpectedExit: handleUnexpectedServiceExit,
  });
}

/**
 * What this application does when the local service stops existing.
 *
 * Nothing else can notice it. The child is a separate process, the window is
 * holding a document that stays perfectly renderable without the service that
 * produced it, and the IPC trust checks compare an origin string a dead
 * process still matches — so the shell carries on looking healthy while every
 * request to it fails, and nothing in the log says why. The tray and the
 * global shortcut need nothing from the service and are left alone; both of
 * them bring the window forward, which now has something to say.
 *
 * The window is put into the state a launch that never came up already
 * produces, because it is the same fact: there is no service for this window
 * to reach. It is deliberately not restarted. A service that died is something
 * the user has to see and be able to report, and a restart loop would only
 * replace that with a window that keeps changing state without ever saying
 * what happened.
 */
export function handleUnexpectedServiceExit(exit: NextServerExit): void {
  if (runtime.isQuitting) return;
  /*
   * Identity, not emptiness. A child this application has already replaced is
   * not the service it is running, and a launch that has not been adopted yet
   * is not one either — reporting either would put the window into a state
   * describing a process nothing is waiting for.
   */
  if (runtime.nextServer?.child !== exit.child) return;
  runtime.nextServer = null;
  /*
   * The poller reads `nextServer` for its connection, so clearing it also ends
   * the checks that would otherwise keep failing against a port nothing is
   * listening on, every thirty seconds, for as long as the window is open.
   */
  void (async () => {
    await runtime.reminderPoller?.stop(); await runtime.conversationAlerts?.stop();
    // The quit can land while the poller settles, and there is then nothing
    // left to tell anyone.
    if (runtime.isQuitting || runtime.nextServer || runtime.restartInProgress || !runtime.mainWindow || runtime.mainWindow.isDestroyed()) return;
    await runtime.mainWindow.loadURL(serviceStoppedPage());
  })().catch((error) => {
    // Called from a process event, where an unhandled rejection is a crash.
    runtime.logger?.warn("Unable to show the page for a stopped local service", error);
  });
}

export async function setDesktopCookie(origin: string) {
  // A session cookie lives as long as the Chromium session itself. The token
  // rotates on every launch, so a persistent expiry would only guarantee a
  // 403 wall for windows left open longer than a day.
  await session.defaultSession.cookies.set({
    url: origin,
    name: DESKTOP_COOKIE_NAME,
    value: runtime.desktopSessionToken,
    httpOnly: true,
    secure: false,
    sameSite: "strict",
  });
}

/**
 * What the window says when the local service could not be started.
 *
 * This replaces `about:blank`, whose origin is the string "null" and is refused
 * by every IPC trust check, so a blank window could ask the shell for nothing at
 * all. Plain text on a `data:` URL needs no origin to be trusted against, which is
 * why it can be the one page loaded while there is no server to trust anything to.
 */
export function serviceStoppedPage(origin?: string): string {
  const document = [
    `<!doctype html><meta charset='utf-8'><title>${PRODUCT_NAME}</title>`,
    `<body style='font:15px/1.6 system-ui,sans-serif;margin:3rem auto;max-width:34rem;color:#111'>`,
    origin ? `<h1>Could not open ${PRODUCT_NAME}.</h1><a href="${origin}/chat">Open chat</a>`
      : "<h1>The local service is not running.</h1>",
    "<p>The details are in the desktop log. Close the application and start it again if the problem persists.</p>",
  ].join("");
  return `data:text/html;charset=utf-8,${encodeURIComponent(document)}`;
}

/** A navigation can be rejected by Chromium or superseded by a quit. It
 * never determines who owns a child process. */
async function navigate(url: string, signal: AbortSignal): Promise<boolean> {
  const window = runtime.mainWindow;
  if (!window || window.isDestroyed() || signal.aborted) return false;
  let cancel!: () => void;
  const cancelled = new Promise<false>(resolve => {
    cancel = () => {
      resolve(false);
      if (!window.isDestroyed()) window.webContents.stop();
    };
  });
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await Promise.race([window.loadURL(url).then(() => true), cancelled]);
  } catch {
    if (!signal.aborted) runtime.logger?.warn("Local service navigation failed");
    return false;
  } finally { signal.removeEventListener("abort", cancel); }
}

async function stopOwnedService() {
  const server = runtime.nextServer ?? runtime.pendingServer;
  if (!server) return;
  runtime.pendingServer = server;
  runtime.nextServer = null;
  await server.stop();
  runtime.pendingServer = null;
}

async function replaceService(signal: AbortSignal, destination?: string) {
  if (destination) {
    runtime.logger?.info("Restarting local Next.js service");
    await Promise.all([runtime.reminderPoller?.stop(), runtime.conversationAlerts?.stop()]);
    // Detach HMR before restarting. A rejected navigation is recoverable.
    if (!await navigate("about:blank", signal) && !signal.aborted) {
      // A failed detach can leave the old renderer reconnecting to the same
      // port. Replace its document locally before the service goes away.
      await navigate("data:text/html;charset=utf-8," + encodeURIComponent("<title>RiA</title>Restarting the local service…"), signal);
    }
    await stopOwnedService();
  }
  if (signal.aborted) return;
  const server = await launchNextServer(signal);
  signal.throwIfAborted();
  if (destination) await setDesktopCookie(server.origin);
  signal.throwIfAborted();
  if (server.child.exitCode !== null || server.child.signalCode !== null) throw new Error("The local service exited during startup.");
  runtime.nextServer = server;
  runtime.pendingServer = null;
  if (!destination) return;

  // Polling belongs to the adopted service even if the requested route fails.
  runtime.reminderPoller?.start();
  runtime.conversationAlerts?.start();
  const opened = await navigate(server.origin + destination, signal);
  if (!opened && runtime.nextServer === server) {
    const recovered = destination !== "/chat" && await navigate(server.origin + "/chat", signal);
    if (!recovered && runtime.nextServer === server) await navigate(serviceStoppedPage(server.origin), signal);
  }
  if (!runtime.nextServer && !signal.aborted) throw new Error("The local service stopped while opening the window.");
  if (!signal.aborted && !smokeTest) {
    await applyDesktopPresence();
    const hotkey = await runtime.settingsStore?.getGlobalHotkey().catch(() => "");
    if (hotkey && !runtime.isQuitting) registerGlobalHotkey(hotkey);
  }
}

/** Initial launch and replacement are both joined by the quit handler. */
function startServiceTransition(destination?: string) {
  if (runtime.isQuitting || runtime.updateWindow) return Promise.resolve();
  if (runtime.restartInProgress) return runtime.restartInProgress;
  const abort = new AbortController();
  const previous = runtime.nextServer;
  runtime.restartAbort = abort;
  runtime.restartInProgress = replaceService(abort.signal, destination).catch(async error => {
    if (runtime.isQuitting) return;
    if (!runtime.nextServer && runtime.pendingServer && runtime.pendingServer !== previous) {
      await stopOwnedService().catch(() => runtime.logger?.error("Unable to stop the unready local service"));
    }
    if (abort.signal.aborted && runtime.updateWindow) return;
    if (destination && !runtime.nextServer) await navigate(serviceStoppedPage(), abort.signal);
    throw error;
  }).finally(() => {
    runtime.restartInProgress = null;
    runtime.restartAbort = null;
  });
  return runtime.restartInProgress;
}

export function startLocalService() { return startServiceTransition(); }
export function restartLocalService(destination = "/chat?settings=services&saved=1") {
  return startServiceTransition(destination);
}
