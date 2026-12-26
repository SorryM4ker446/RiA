import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { printDesktopSmokeDiagnostics } from "./smoke-desktop-diagnostics.mjs";

/**
 * Verify that the drawn window controls answer a real click.
 *
 * The DOM cannot answer this. `elementFromPoint` and `element.click()` both
 * bypass Chromium's input pipeline, and that pipeline is what honours
 * -webkit-app-region. A set of buttons can be correctly sized, correctly
 * placed, clear of the scrollbar and still swallow every click into a window
 * drag — which is exactly how the caption shipped broken while the smoke test
 * passed, because the smoke test called the bridge directly instead of
 * clicking anything.
 *
 * So this launches the real application, finds the controls, and dispatches a
 * genuine trusted mouse press at the centre of one. The window has to change.
 */

const require = createRequire(import.meta.url);
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const electronExecutable = require("electron");
const debugPort = 9400 + (process.pid % 400);
const CONTROL_SELECTORS = [
  'button[aria-label="最小化"], button[aria-label="Minimize"]',
  'button[aria-label="最大化"], button[aria-label="向下还原"], button[aria-label="Maximize"], button[aria-label="Restore"]',
  'button[aria-label="关闭"], button[aria-label="Close"]',
];
// The app is single-instance, so a window that is already open makes this one
// exit immediately and the debugging port never appears. Say so plainly rather
// than letting it look like a rendering timeout.
if (process.platform === "win32") {
  let running = false;
  try {
    const list = execFileSync("tasklist.exe", ["/FI", "IMAGENAME eq electron.exe", "/NH"], {
      encoding: "utf8", windowsHide: true, timeout: 20_000,
    });
    running = /electron\.exe/i.test(list);
  } catch {}
  if (running) {
    console.error("  close any open RiA window first: the app is single-instance,");
    console.error("  so this check cannot attach to a window that is already up.");
    process.exit(1);
  }
}

const testParent = join(repositoryRoot, ".desktop-data", "test");
mkdirSync(testParent, { recursive: true });
const testRoot = mkdtempSync(join(testParent, "caption-click-"));

const child = spawn(
  electronExecutable,
  [
    join(repositoryRoot, "electron-dist", "main.js"),
    `--user-data-dir=${testRoot}`,
    `--remote-debugging-port=${debugPort}`,
    // Restoring can put this test window entirely behind another window.
    // Keep Chromium rendering so the visibility and animation checks still
    // measure the caption, independent of other windows on the desktop.
    ...(process.platform === "win32" ? ["--disable-backgrounding-occluded-windows"] : []),
  ],
  {
    cwd: repositoryRoot,
    env: {
      ...process.env,
      APP_RUNTIME: "desktop",
      DESKTOP_FORCE_PACKAGED: "1",
      DESKTOP_PROJECT_ROOT: repositoryRoot,
      DESKTOP_RUNTIME_DIR: join(repositoryRoot, ".desktop-runtime"),
      DESKTOP_USER_DATA_DIR: testRoot,
      DESKTOP_DATA_DIR: join(testRoot, "data"),
      DESKTOP_NODE_EXECUTABLE: process.execPath,
    },
    stdio: "ignore",
    windowsHide: true,
  },
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function findPage() {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`, { signal: AbortSignal.timeout(2000) })).json();
      const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl && /^http:\/\/127\.0\.0\.1:\d+\//.test(t.url));
      if (page) return page;
    } catch {}
    await sleep(1000);
  }
  throw new Error("the renderer never appeared on the debugging port");
}

function connect(url) {
  const socket = new WebSocket(url);
  const pending = new Map();
  const defaultContexts = new Map();
  let id = 0;
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.method === "Runtime.executionContextCreated") {
      const { context } = message.params;
      if (context.auxData?.isDefault) defaultContexts.set(context.auxData.frameId, context.id);
    } else if (message.method === "Runtime.executionContextsCleared") {
      defaultContexts.clear();
    } else if (message.method === "Runtime.executionContextDestroyed") {
      for (const [frame, contextId] of defaultContexts) {
        if (contextId === message.params.executionContextId) defaultContexts.delete(frame);
      }
    }
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    if (message.error) entry.reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
    else entry.resolve(message.result);
  });
  socket.addEventListener("close", () => {
    for (const entry of pending.values()) entry.reject(new Error("the renderer CDP socket closed"));
    pending.clear();
  });
  const ready = new Promise((resolveOpen, rejectOpen) => {
    socket.addEventListener("open", resolveOpen);
    socket.addEventListener("error", () => rejectOpen(new Error("the CDP socket failed")));
  });
  return {
    ready,
    defaultContext: frame => defaultContexts.get(frame),
    send: (method, params = {}) =>
      new Promise((resolveCall, rejectCall) => {
        const callId = ++id;
        pending.set(callId, { resolve: resolveCall, reject: rejectCall });
        socket.send(JSON.stringify({ id: callId, method, params }));
      }),
    close: () => socket.close(),
  };
}

let failed = false;
let cdp;
try {
  const page = await findPage();
  cdp = connect(page.webSocketDebuggerUrl);
  await cdp.ready;
  const { frameTree } = await cdp.send("Page.getFrameTree");
  await cdp.send("Runtime.enable");

  // Wait for the caption to mount on whichever header this width selects.
  async function readCaption() {
    for (let attempt = 0; attempt < 60; attempt++) {
      // A target publishes its URL before its main frame has a JavaScript context.
      const contextId = cdp.defaultContext(frameTree.frame.id);
      const probe = contextId === undefined ? null : await cdp.send("Runtime.evaluate", {
        contextId,
        expression: `(async () => {
          const state = await window.riaDesktop?.windowControls.state();
          if (!state) return null;
          const selectors = ${JSON.stringify(CONTROL_SELECTORS)};
          const nodes = selectors
            .map(selector => [...document.querySelectorAll(selector)]
              .find(node => node.getClientRects().length > 0));
          if (nodes.some(node => !node)) return null;
          // An entrance or reframe can begin while the native state request is in flight.
          const root = document.documentElement;
          if (document.visibilityState !== "visible" || getComputedStyle(root).transform !== "none" ||
              root.getAnimations().some(animation => animation.playState === "running" || animation.pending)) return null;
          return {
            maximized: state.maximized,
            windowWidth: window.innerWidth,
            screenWidth: window.screen.availWidth,
            contentRight: root.clientWidth,
            // The app-region is not inherited, so a control that only inherits
            // no-drag from a wrapper is still inside the drag region.
            regions: nodes.map(node => getComputedStyle(node).webkitAppRegion || "-"),
            boxes: nodes.map(node => {
              const box = node.getBoundingClientRect();
              return {
                label: node.getAttribute("aria-label"),
                x: Math.round(box.left + box.width / 2),
                y: Math.round(box.top + box.height / 2),
                width: Math.round(box.width),
                height: Math.round(box.height),
                barHeight: node.closest(".workspace-topbar")?.clientHeight ?? 0,
                right: Math.round(box.right),
              };
            })
          };
        })()`,
        returnByValue: true,
        awaitPromise: true,
      }).catch(error => {
        // Navigation can replace the context between the event and evaluation.
        if (error.code === -32000 && /^(Cannot find context with specified id|Execution context was destroyed)(\.|$)/.test(error.message)) return null;
        throw error;
      });
      if (probe?.exceptionDetails) throw new Error(probe.exceptionDetails.exception?.description ?? probe.exceptionDetails.text);
      if (probe?.result.value) return probe.result.value;
      await sleep(1000);
    }
    throw new Error("the window controls never mounted");
  }

  // Exercise both verbs with trusted input, regardless of the starting state.
  for (let transition = 0; transition < 2; transition++) {
    const caption = await readCaption();

    if (caption.regions.some((region) => region !== "no-drag")) {
      throw new Error(`a window control sits inside a drag region: ${JSON.stringify(caption.regions)}`);
    }
    if (caption.boxes.some((box) => box.height < 32 || box.height !== box.barHeight || box.width < 24)) {
      throw new Error(`a window control is not a full-size target: ${JSON.stringify(caption.boxes)}`);
    }
    // The layout viewport excludes the document scrollbar, so a control ending at
    // contentRight is flush against the window and clear of the scrollbar.
    const gap = caption.contentRight - caption.boxes[2].right;
    if (gap !== 0) {
      throw new Error(`the close control is ${gap}px from the window edge instead of flush`);
    }

    const maximise = caption.boxes[1];
    for (const type of ["mousePressed", "mouseReleased"]) {
      await cdp.send("Input.dispatchMouseEvent", {
        type,
        x: maximise.x,
        y: maximise.y,
        button: "left",
        clickCount: 1,
        buttons: type === "mousePressed" ? 1 : 0,
      });
    }
    // Require both the native transition and its rendered label before the next click.
    const expectedLabels = caption.maximized ? ["最大化", "Maximize"] : ["向下还原", "Restore"];
    let state;
    const deadline = Date.now() + 1500;
    do {
      state = await readCaption();
      if (state.maximized !== caption.maximized && expectedLabels.includes(state.boxes[1].label)) break;
      await sleep(50);
    } while (Date.now() < deadline);
    if (state.maximized === caption.maximized || !expectedLabels.includes(state.boxes[1].label)) {
      throw new Error(`a real click did not update the native window and caption: ${JSON.stringify(state)}`);
    }

    console.log("  window controls answer a real click");
    console.log(`  ${caption.boxes.map((b) => b.label).join(" / ")} — flush to the window edge, 0px from the scrollbar`);
    console.log(`  real click on ${maximise.label} took the window ${caption.windowWidth}px -> ${state.windowWidth}px`);
  }
} catch (error) {
  failed = true;
  console.error("  window control check failed:", error instanceof Error ? error.message : String(error));
} finally {
  cdp?.close();
  const exited = child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve()
    : new Promise((r) => child.once("exit", r));
  child.kill();
  await Promise.race([exited, sleep(5000)]);
  if (failed) {
    console.error(`Caption-click diagnostics: ${testRoot}`);
    printDesktopSmokeDiagnostics(testRoot);
  } else {
    // A passing run leaves nothing behind; a failing one keeps its profile and logs.
    try {
      rmSync(testRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (error) {
      console.warn(`  could not remove ${testRoot}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

process.exitCode = failed ? 1 : 0;
