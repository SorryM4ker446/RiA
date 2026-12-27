import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const electronExecutable = require("electron");
console.log("Starting Electron development window. Service startup details are written to desktop.log.");
const args = [join(repositoryRoot, "electron-dist", "main.js")];
// Chromium starts opening its profile before the main script can call app.setPath.
if (process.env.DESKTOP_USER_DATA_DIR) args.push(`--user-data-dir=${process.env.DESKTOP_USER_DATA_DIR}`);
const child = spawn(electronExecutable, args, {
  cwd: repositoryRoot,
  env: {
    ...process.env,
    APP_RUNTIME: "desktop",
    DESKTOP_PROJECT_ROOT: repositoryRoot,
    DESKTOP_NODE_EXECUTABLE: process.execPath,
  },
  stdio: "inherit",
  // Electron owns the visible application window; hiding it suppresses its first show() on Windows.
  windowsHide: false,
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    if (!child.killed) child.kill(signal);
  });
}

child.on("error", (error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
child.on("exit", (code) => {
  process.exitCode = code ?? 1;
});
