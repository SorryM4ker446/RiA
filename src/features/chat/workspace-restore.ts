import { CHAT_PREFS_STORAGE_PREFIX } from "./types";
import { lastActiveChatKey } from "./open-conversation";
import { storagePrefix, windowVersion } from "@/lib/workspace-client";

let leaving = false;
const noticeKey = "ria.restore.notice";

export function reloadRestoredWorkspace(version: string, cleanupFailed = false) {
  if (leaving || !version || version === windowVersion()) return;
  leaving = true;
  try {
    sessionStorage.setItem(noticeKey, JSON.stringify({ version, cleanupFailed }));
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(storagePrefix() + CHAT_PREFS_STORAGE_PREFIX) || key === lastActiveChatKey()) localStorage.removeItem(key);
    }
  } catch { /* Browser storage may be unavailable. The document must still be replaced. */ }
  // A fresh document drops session caches, approval dialogs and in-flight
  // callbacks together. Old window writes remain in their original namespace.
  window.location.replace(new URLSearchParams(location.search).get("settings") === "backups" ? "/chat?settings=backups" : "/chat");
}

export function takeRestoreNotice() {
  try {
    const raw = sessionStorage.getItem(noticeKey);
    if (!raw) return;
    sessionStorage.removeItem(noticeKey);
    const notice = JSON.parse(raw);
    if (notice?.version === windowVersion()) return { version: windowVersion(), cleanupFailed: !!notice.cleanupFailed };
  } catch { /* A missing notification does not change the current version. */ }
}
