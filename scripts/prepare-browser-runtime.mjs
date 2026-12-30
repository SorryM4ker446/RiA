import { execFileSync } from "node:child_process";

// Shared and per-scenario services both migrate their own databases with the
// compiled desktop migrator. Never start them against a previous build.
for (const args of [
  ["node_modules/typescript/bin/tsc", "-p", "electron/tsconfig.json"],
  ["scripts/build-terminal-supervisor.mjs"],
  ["scripts/run-with-local-db.mjs", "next", "build"],
  ["scripts/prepare-desktop.mjs"],
]) execFileSync(process.execPath, args, { stdio: "inherit", windowsHide: true });
