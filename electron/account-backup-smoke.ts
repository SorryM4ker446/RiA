import { once } from "node:events";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { BrowserWindow, DownloadItem, Event, WebContents } from "electron";

export async function prepareAccountSettingsSmoke(origin: string, cookie: string) {
  if (process.env.DESKTOP_SMOKE_TEST !== "1") throw new Error("Account check requires smoke mode");
  const response = await fetch(`${origin}/api/models`, { headers: { Cookie: cookie } });
  const { data } = await response.json() as { data: Record<string, unknown> };
  const saved = await fetch(`${origin}/api/models`, { method: "PUT", headers: { Cookie: cookie, "Content-Type": "application/json" }, body: JSON.stringify({ ...data, defaultMode: "image", backupRetentionDays: 7 }) });
  if (!saved.ok) throw new Error("Desktop model preferences were not saved");
  await saved.json();
}

export async function verifyAccountBackupSmoke(window: BrowserWindow, origin: string, cookie: string, dataDirectory: string, restart: (destination: string) => Promise<string>) {
  if (process.env.DESKTOP_SMOKE_TEST !== "1") throw new Error("Account check requires smoke mode");
  const headers = { Cookie: cookie, "Content-Type": "application/json" };
  async function data(path: string, method = "GET", body?: unknown) {
    const response = await fetch(`${origin}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    if (!response.ok) throw new Error(`Desktop account check failed: ${path} ${response.status}`);
    return (await response.json()).data;
  }
  if ((await data("/api/models")).defaultMode !== "image") throw new Error("Desktop model preferences did not survive restart");
  if ((await fetch(`${origin}/api/backups`)).status !== 403 || (await fetch(`${origin}/api/usage`)).status !== 403) throw new Error("Desktop account data allowed anonymous access");
  if ((await fetch(`${origin}/api/backups`, { method: "POST", headers: { ...headers, Origin: "https://outside.invalid" } })).status !== 403) throw new Error("Desktop backup allowed foreign Origin");
  await window.loadURL(`${origin}/?settings=backups`);
  await window.webContents.executeJavaScript(`(async () => {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const button = [...document.querySelectorAll('button')].find(button => button.textContent === '创建备份' && !button.disabled);
      if (button) { button.click(); return; }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('Desktop backup page did not render');
  })()`);
  const waitForBackup = (expected?: string): Promise<string> => window.webContents.executeJavaScript(`(async () => {
    const expected = ${JSON.stringify(expected ?? null)};
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      for (const article of document.querySelectorAll('article[aria-label^="备份 "]')) {
        const id = article.getAttribute('aria-label').slice(3);
        if (article.getClientRects().length && (!expected || expected === id)) return id;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error(expected ? 'Desktop safety backup did not appear after restore' : 'Desktop backup was not created');
  })()`);
  const id = await waitForBackup();
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid backup smoke ID");
  const folder = resolve(dataDirectory, "smoke-backup-downloads"), destination = resolve(folder, `${id}.riab`);
  if (dirname(destination) !== folder) throw new Error("Unexpected backup download path");
  mkdirSync(folder, { recursive: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let listener: (event: Event, item: DownloadItem, contents: WebContents) => void = () => {};
  const download = new Promise<void>((resolveDownload, reject) => {
    timer = setTimeout(() => reject(new Error("Desktop backup download timed out")), 15000);
    listener = (_event, item, contents) => {
      if (contents !== window.webContents) return;
      if (item.getFilename() !== `${id}.riab` || item.getURL() !== `${origin}/api/backups/${id}?download=1`) { item.cancel(); reject(new Error("Unexpected backup download")); return; }
      item.setSavePath(destination); item.once("done", (_event, state) => state === "completed" ? resolveDownload() : reject(new Error(`Backup download ${state}`)));
    };
    window.webContents.session.on("will-download", listener);
  });
  try {
    // Downloading is in the backup row's actions menu, opened the way a keyboard user would.
    await Promise.all([download, window.webContents.executeJavaScript(`(async () => {
      const deadline = Date.now() + 10000;
      let opened = false;
      while (Date.now() < deadline) {
        const item = [...document.querySelectorAll('[role="menuitem"]')].find(item => item.textContent.trim() === '下载备份' && item.getAttribute('aria-disabled') !== 'true');
        if (item) { item.click(); return; }
        const trigger = document.querySelector(${JSON.stringify(`article[aria-label="备份 ${id}"] .item-row-action`)});
        if (!opened && trigger && !trigger.disabled) {
          trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
          opened = true;
        }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      throw new Error('Desktop backup download unavailable');
    })()`)]);
    if (readFileSync(destination).subarray(0, 8).toString() !== "RIAB0001") throw new Error("Desktop backup download is invalid");
  } finally { clearTimeout(timer); window.webContents.session.removeListener("will-download", listener); }
  const original = await data(`/api/backups/${id}`);
  const unconfirmed = await fetch(`${origin}/api/backups/${id}`, { method: "POST", headers, body: JSON.stringify({ confirm: false }) });
  if (unconfirmed.status !== 400) throw new Error("Desktop restore did not require confirmation");
  await unconfirmed.json();
  // Restore replaces the open document via the workspace event stream.
  // Subscribe first so the restart cannot race that navigation.
  const reload = new AbortController();
  const deadline = setTimeout(() => reload.abort(new Error("Desktop restore did not reload the window")), 10_000);
  const windowVersion = () => window.webContents.executeJavaScript("document.documentElement.dataset.workspaceVersion");
  let restoredVersion: string;
  try {
    const [, restored] = await Promise.all([
      once(window.webContents, "did-finish-load", { signal: reload.signal }),
      data(`/api/backups/${id}`, "POST", { confirm: true }),
    ]);
    if (!restored.safetyBackupId) throw new Error("Desktop restore omitted the safety backup");
    restoredVersion = restored.safetyBackupId;
    if (window.webContents.getURL() !== `${origin}/chat?settings=backups` || await windowVersion() !== restoredVersion) {
      throw new Error("Desktop backup page did not reopen in the restored workspace");
    }
  } finally {
    clearTimeout(deadline);
    reload.abort();
  }
  // The document can finish loading before the settings overlay has
  // fetched the restored backup list and mounted its controls.
  await waitForBackup(restoredVersion);
  origin = await restart("/?settings=models");
  if (await windowVersion() !== restoredVersion) throw new Error("Desktop workspace version did not survive restart");
  if ((await data("/api/models")).backupRetentionDays !== 7 || (await data(`/api/backups/${id}`)).counts.assets !== original.counts.assets) throw new Error("Desktop restored data did not survive restart");
  if ((await data("/api/tasks")).some((task: { enabled: boolean }) => task.enabled)) throw new Error("Desktop restore left a task switched on");
  const media = await data("/api/media/library");
  for (const asset of media) {
    const response = await fetch(`${origin}${asset.url}`, { headers });
    if (!response.ok || (await response.arrayBuffer()).byteLength !== asset.byteSize) throw new Error("Desktop restored media is unavailable");
  }
  await window.webContents.executeJavaScript(`(async () => {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      // The default-mode picker is a Radix combobox, not a native <select>: it
      // paints its own menu so it can follow the palette and the interface
      // language. The stored value is therefore not readable from the element —
      // the trigger shows the selected mode's label instead.
      const trigger = document.querySelector('[role="combobox"][aria-label="新会话默认模式"]');
      if (trigger && trigger.textContent?.trim() === '图片生成') return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('Desktop restored model settings did not render');
  })()`);
}
