import { join } from "node:path";
import { BrowserWindow, nativeTheme } from "electron";
import type { DesktopLocale } from "./settings";
import type { UpdateState } from "./updater";
import { serveWindowFonts, windowFontPolicy, windowFontStyles } from "./window-fonts";

function updatePage(locale: DesktopLocale) {
  const zh = locale === "zh-CN";
  return `<!doctype html><html lang="${locale}"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; ${windowFontPolicy}; base-uri 'none'; form-action 'none'">
<title>RiA</title>${windowFontStyles}<style>
:root{color-scheme:light dark;--bg:light-dark(#fff,#181818);--fg:light-dark(#171717,#f5f5f5);--muted:light-dark(#575757,#bfbfbf);--line:light-dark(#dedede,#3f3f3f);--soft:light-dark(#f6f6f6,#262626)}
*{box-sizing:border-box}body{display:flex;flex-direction:column;margin:0;height:100vh;background:var(--bg);color:var(--fg);border:1px solid var(--line);font-size:14px;line-height:1.55;user-select:none}
header{display:flex;align-items:center;gap:12px;padding:24px 26px 12px;-webkit-app-region:drag}
svg{background:var(--soft);padding:8px;border-radius:10px;width:36px;height:36px}
h1{font-size:18px;font-weight:600;line-height:1.3;letter-spacing:-.02em;margin:0}
main{padding:0 26px;flex:1;min-height:0;overflow:auto;overflow-wrap:anywhere}
p{margin:0;color:var(--muted)}#status{margin-top:12px;font-size:13px;font-variant-numeric:tabular-nums}
#status.error{color:light-dark(#ad3025,#ffaba4)}
progress{width:100%;height:7px;accent-color:var(--fg)}
footer{padding:18px 26px 22px;display:flex;justify-content:flex-end;gap:10px}
button{font:inherit;font-size:13px;font-weight:500;padding:6px 16px;background:var(--bg);color:var(--fg);border:1px solid var(--line);border-radius:8px;cursor:pointer}
#apply{background:var(--fg);color:var(--bg);border-color:var(--fg)}
button:hover{background:var(--soft)}#apply:hover{opacity:.88}button:disabled{opacity:.55;cursor:default}
button:focus-visible{outline:2px solid var(--fg);outline-offset:3px}
</style></head><body>
<header><svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12m-5-5 5 5 5-5M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/></svg><h1 id="title" aria-live="polite"></h1></header>
<main><p id="detail"></p><div id="status" role="status"></div><progress max="100" aria-labelledby="title status" hidden></progress></main>
<footer><button id="quit">${zh ? "退出应用" : "Quit RiA"}</button><button id="apply" hidden>${zh ? "立即更新" : "Update now"}</button></footer>
</body></html>`;
}

function updateView(state: UpdateState, locale: DesktopLocale) {
  const say = (zh: string, en: string) => locale === "zh-CN" ? zh : en;
  const { currentVersion, minimumSupportedVersion, availableVersion, phase, failure, shortfall, previousInstall } = state;
  const checking = phase === "checking";
  const handingOff = phase === "installing" || (phase === "ready" && !failure);
  const percent = phase === "downloading" && state.total > 0 ? Math.floor(state.received * 100 / state.total) : null;
  let status = say("安装时 Windows 会请求管理员权限，完成后 RiA 会重新打开。", "Windows will ask for administrator approval. RiA will reopen after installation.");
  if (checking) status = "";
  else if (failure === "network") status = say("无法连接更新服务器，请检查网络后重试。", "Could not connect to the update server. Check your connection and try again.");
  else if (failure === "verification") status = say("更新文件未通过校验，请重试。", "The update failed verification. Try again.");
  else if (failure === "location") status = say("无法确认安装目录。请从开始菜单打开已安装的 RiA，或使用官方安装程序更新。", "Could not verify the installation folder. Open RiA from the Start menu or use the official installer.");
  else if (failure === "space" && shortfall) {
    const needed = Math.ceil((shortfall.required - shortfall.available) / 1024 ** 2) + " MB";
    status = say(`${shortfall.volume} 磁盘空间不足，请再腾出 ${needed} 空间后重试。`, `Low disk space on ${shortfall.volume}. Free up ${needed} more and try again.`);
  } else if (failure === "space") {
    status = say("磁盘空间不足，请清理后重试。", "Not enough disk space. Free up space and try again.");
  } else if (failure === "busy") status = say("仍有工作在进行，请稍后重试。", "Work is still in progress. Try again when it finishes.");
  else if (failure === "install") status = say("无法启动安装程序。请重试，详情见桌面日志。", "Could not start the installer. Try again or see the desktop log for details.");
  else if (handingOff) status = say("正在启动安装程序，RiA 即将退出…", "Starting the installer. RiA will quit shortly…");
  else if (percent !== null) status = say(`正在下载更新 · ${percent}%`, `Downloading update · ${percent}%`);
  else if (previousInstall?.outcome === "cancelled") status = say("上次安装已取消，请重试。", "The last installation was cancelled. Update again to continue.");
  else if (previousInstall?.outcome === "failed") status = say("上次安装未完成，请重试。详情见桌面日志。", "The last installation failed. Try again or see the desktop log for details.");
  return {
    title: checking ? say("正在检查版本支持情况…", "Checking version support…") : say("需要更新 RiA", "RiA requires an update"),
    detail: checking ? say(`当前版本 ${currentVersion}`, `Current version ${currentVersion}`) : say(
      `当前版本 ${currentVersion} 低于最低支持版本 ${minimumSupportedVersion}。请更新到 ${availableVersion} 后继续使用。`,
      `You’re using ${currentVersion}. RiA requires ${minimumSupportedVersion} or later. Update to ${availableVersion} to continue.`),
    status, percent, checking, error: Boolean(failure), canQuit: !handingOff,
    canApply: phase === "available" || (phase === "ready" && Boolean(failure)),
  };
}

export type RequiredUpdateView = ReturnType<typeof updateView>;

/** The update must also work before RiA has opened a workspace or started its local service. */
export function createRequiredUpdateWindow(input: {
  locale: DesktopLocale;
  state: UpdateState;
  apply: () => void;
  quit: () => void;
  failed: (error: unknown) => void;
}) {
  const window = new BrowserWindow({
    width: 470, height: 254, center: true, show: false, frame: false, resizable: false, maximizable: false, fullscreenable: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#181818" : "#ffffff",
    webPreferences: {
      partition: "ria-required-update", sandbox: true, nodeIntegration: false, contextIsolation: true, devTools: false,
      preload: join(__dirname, "required-update-preload.js"),
    },
  });
  window.setMenu(null);
  const contents = window.webContents;
  serveWindowFonts(contents.session);
  const source = `data:text/html;charset=utf-8,${encodeURIComponent(updatePage(input.locale))}`;
  let view = updateView(input.state, input.locale);
  let loaded = false, presented = false, finished = false;
  function fail(error: unknown) {
    if (finished) return;
    finished = true;
    input.failed(error);
  }
  function quit() {
    if (finished || !view.canQuit) return;
    finished = true;
    input.quit();
  }
  function focus() {
    if (finished || !presented || window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    if (!window.isVisible()) window.show();
    window.focus();
  }
  function send() {
    if (loaded && !finished) contents.send("required-update:view", view);
  }
  contents.on("will-navigate", event => event.preventDefault());
  // Chromium can commit a local document such as about:blank without
  // emitting will-navigate. Never leave the application in an empty window.
  contents.on("did-navigate", (_event, url) => {
    if (url !== source) fail(new Error("The update window left its local page."));
  });
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.once("preload-error", (_event, _path, error) => fail(error));
  contents.once("render-process-gone", (_event, details) => fail(new Error(`Update window stopped: ${details.reason}`)));
  window.once("closed", () => fail(new Error("Update window closed unexpectedly.")));
  window.on("close", event => { event.preventDefault(); quit(); });
  contents.ipc.on("required-update:quit", quit);
  contents.ipc.on("required-update:apply", () => {
    if (!finished && view.canApply) input.apply();
  });
  contents.ipc.once("required-update:presented", () => { presented = true; focus(); });
  contents.on("did-finish-load", () => { loaded = true; send(); });
  void window.loadURL(source).catch(fail);

  return {
    focus,
    update(state: UpdateState) { view = updateView(state, input.locale); send(); },
    dismiss() {
      finished = true;
      if (!window.isDestroyed()) window.destroy();
    },
  };
}
