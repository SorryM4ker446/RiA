import { readFileSync, statSync } from "node:fs";
import { BrowserWindow } from "electron";
import { DesktopChatStorage, isLegacyChatStorageKey, type LegacyChatStorageEntry } from "./chat-storage";
import { DESKTOP_LOG_LIMITS, type DesktopLogger } from "./logger";

/** Older desktop builds used an arbitrary localhost port on every launch.
 * Recover known prior origins from the launch records in the rolling log. */
export function legacyChatOrigins(logFile: string) {
  const origins = new Set<string>();
  let complete = true;
  for (let index = 0; index <= DESKTOP_LOG_LIMITS.backupCount; index++) {
    const file = index ? `${logFile}.${index}` : logFile;
    let stat;
    try {
      stat = statSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") complete = false;
      continue;
    }
    if (!stat.isFile() || stat.size > DESKTOP_LOG_LIMITS.maxBytes) { complete = false; continue; }
    // A file which disappears after stat may have rotated during discovery.
    let content: string;
    try { content = readFileSync(file, "utf8"); }
    catch { complete = false; continue; }
    for (const line of content.split(/\r?\n/).reverse()) {
      const match = /^\[[\d:T.Z-]+\] \[INFO\] Local Next\.js service is ready \{ origin: '(http:\/\/127\.0\.0\.1:(\d{1,5}))' \}$/.exec(line);
      const port = Number(match?.[2]);
      if (match && port > 0 && port <= 65535) origins.add(match[1]);
    }
  }
  return { origins: [...origins], complete };
}

const ALL_ORIGINS = "*";
const HTML = Buffer.from("<!doctype html><title>RiA</title>").toString("base64");

/** Read Chromium storage without connecting to any previous HTTP endpoint.
 * A hidden sandboxed renderer supplies the original storage origin. Its
 * debugger intercepts every request and serves an inert local document. */
export async function importLegacyChatStorage(input: {
  store: DesktopChatStorage; logFile: string; logger: DesktopLogger; quitting: () => boolean;
}) {
  let window: BrowserWindow | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  try {
    if (input.store.legacyScanDone(ALL_ORIGINS)) return;
    const scan = legacyChatOrigins(input.logFile);
    const origins = scan.origins.filter(origin => !input.store.legacyScanDone(origin));
    if (!origins.length) {
      if (scan.complete) input.store.markLegacyScanDone(ALL_ORIGINS);
      else input.logger.warn("Unable to read all older desktop launch records.");
      return;
    }
    window = new BrowserWindow({
      show: false,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, devTools: true },
    });
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    const contents = window.webContents;
    const debuggerClient = contents.debugger;
    // Loading a historical profile must not indefinitely delay startup.
    deadline = setTimeout(() => {
      expired = true;
      if (window && !window.isDestroyed()) window.destroy();
    }, 10_000);
    // Network-domain commands need an initialized renderer. Start with an
    // inert document so the interception and bypass rules are all installed
    // before navigating to any historical origin.
    await window.loadURL("about:blank");
    if (expired || input.quitting()) return;
    debuggerClient.attach("1.3");
    debuggerClient.on("detach", () => { if (window && !window.isDestroyed()) window.destroy(); });
    let target = "";
    debuggerClient.on("message", (_event, method, params) => {
      if (method !== "Fetch.requestPaused") return;
      const command = params.request.url === target && params.resourceType === "Document"
        ? debuggerClient.sendCommand("Fetch.fulfillRequest", { requestId: params.requestId, responseCode: 200,
          responseHeaders: [{ name: "Content-Type", value: "text/html" }, { name: "Content-Security-Policy", value: "default-src 'none'" }], body: HTML })
        : debuggerClient.sendCommand("Fetch.failRequest", { requestId: params.requestId, errorReason: "BlockedByClient" });
      void command.catch(() => { if (window && !window.isDestroyed()) window.destroy(); });
    });
    await debuggerClient.sendCommand("Network.enable");
    await debuggerClient.sendCommand("Network.setBypassServiceWorker", { bypass: true });
    await debuggerClient.sendCommand("Network.setCacheDisabled", { cacheDisabled: true });
    await debuggerClient.sendCommand("Fetch.enable");
    let complete = scan.complete;
    // Newer origins are visited first so the newest unsent draft takes its
    // conversation's composer. Distinct older drafts become editable entries.
    for (const origin of origins) {
      if (expired || input.quitting()) return;
      target = `${origin}/`;
      await window.loadURL(target);
      const pairs = await contents.executeJavaScript(`Object.keys(localStorage).flatMap(key => {
        if (key !== "ria.chat.queue" && !key.startsWith("ria.chat.draft.") && !key.startsWith("private-ai.chat.draft.") && !key.startsWith("ria.chat.submission.")) return [];
        return [{ key, value: localStorage.getItem(key) }];
      })`) as LegacyChatStorageEntry[];
      if (expired || input.quitting()) return;
      const entries = pairs.filter(entry => isLegacyChatStorageKey(entry.key));
      try {
        if (!input.store.importLegacy(origin, entries)) { complete = false; continue; }
        const cleared = await contents.executeJavaScript(`for (const { key, value } of ${JSON.stringify(entries)}) {
          if (localStorage.getItem(key) === value) localStorage.removeItem(key);
        }
        ${JSON.stringify(entries.map(entry => entry.key))}.every(key => localStorage.getItem(key) === null)`);
        if (!cleared) { complete = false; continue; }
        if (!expired && !input.quitting()) input.store.markLegacyScanDone(origin);
      } catch { complete = false; }
    }
    if (complete && !expired && !input.quitting()) input.store.markLegacyScanDone(ALL_ORIGINS);
    else input.logger.warn("Some older composer records could not be imported.");
  } catch {
    input.logger.warn("Unable to import older composer records.");
  } finally {
    clearTimeout(deadline);
    if (window && !window.isDestroyed()) window.destroy();
  }
}
