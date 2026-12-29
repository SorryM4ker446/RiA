import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { closeSync, mkdirSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveAppRuntime, resolveLocalDataPaths } from "../electron/data-paths.ts";

const require = createRequire(import.meta.url);
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const migrateScript = resolve(repositoryRoot, "scripts", "migrate-local-db.mjs");

const input = process.argv.slice(2);
const shouldMigrate = input[0] === "--migrate";
if (shouldMigrate) input.shift();

const command = input.shift();
if (!command) {
  console.error("Usage: node scripts/run-with-local-db.mjs [--migrate] <next|prisma|node> [...args]");
  process.exit(1);
}

const paths = resolveLocalDataPaths(resolveAppRuntime(), repositoryRoot);
const databasePath = paths.databaseFile;

mkdirSync(dirname(databasePath), { recursive: true });
closeSync(openSync(databasePath, "a"));

const childEnvironment = {
  ...process.env,
  APP_RUNTIME: paths.runtime,
  LOCAL_DATABASE_FILE: databasePath,
  LOCAL_MEDIA_DIRECTORY: paths.mediaDirectory,
  MEDIA_DIRECTORY: paths.mediaDirectory,
  LOCAL_BACKUPS_DIRECTORY: paths.backupsDirectory,
  DATABASE_URL: `file:${databasePath.replaceAll("\\", "/")}`,
};

function resolveNodeCommand(name, args) {
  if (name === "node") return [process.execPath, args];
  if (name === "next") return [process.execPath, [require.resolve("next/dist/bin/next"), ...args]];
  if (name === "prisma") return [process.execPath, [require.resolve("prisma/build/index.js"), ...args]];
  if (name === "migrate") return [process.execPath, [migrateScript, ...args]];
  throw new Error(`Unsupported local runtime command: ${name}`);
}

/**
 * Records the account the workspace adopts and snapshots the database before
 * the account schema is removed. Every runtime converts now, so browser
 * development, tests and the desktop application all take this path and a real
 * database is never rewritten without a snapshot first.
 */
function prepareWorkspaceUpgrade() {
  const result = spawnSync(
    process.execPath,
    ["--import", "./tests/helpers/register-typescript.ts", "scripts/upgrade-local-workspace.mjs", "--prepare"],
    { cwd: repositoryRoot, env: childEnvironment, stdio: "inherit" },
  );

  if (result.error) throw result.error;
  if (result.status === 0) return;
  // Exit code 2 means the data needs a human decision; the module already
  // explained what to do, so pass that through instead of starting anyway.
  process.exit(result.status ?? 1);
}

function deployMigrations() {
  // Browser development and the desktop application share one migrator, so the
  // two never disagree about which migrations a database has received.
  const [executable, args] = resolveNodeCommand("migrate", []);
  const result = spawnSync(executable, args, {
    cwd: repositoryRoot,
    env: childEnvironment,
    stdio: "inherit",
  });

  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const [executable, args] = resolveNodeCommand(command, input);
if (shouldMigrate) {
  prepareWorkspaceUpgrade();
  deployMigrations();
}

// A rejected upgrade, build or database check leaves the existing
// service's entry untouched. Standalone test services request a pinned entry.
const startsNext = command === "next" && (input[0] === "dev" || input[0] === "start");
const requestedToken = process.env.LOCAL_ACCESS_TOKEN?.trim();
const startsStandalone = command === "node" && input[0] && resolve(repositoryRoot, input[0]) === resolve(repositoryRoot, ".desktop-runtime/server.js");
if (startsNext || startsStandalone || (command === "node" && requestedToken)) {
  const accessTokenFile = join(dirname(databasePath), ".local-access-token");
  if (requestedToken && /^[a-f0-9]{32,128}$/.test(requestedToken)) {
    writeFileSync(accessTokenFile, `${requestedToken}\n`, { encoding: "utf8", mode: 0o600 });
  } else {
    try { unlinkSync(accessTokenFile); } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}

/**
 * Browser development has no login, so the application is opened through a
 * one-time link. The code is generated here and handed to the server process,
 * because only that process can consume it.
 */
let localAccessCode = null;
if (startsNext) {
  localAccessCode = randomBytes(24).toString("hex");
  childEnvironment.LOCAL_HANDSHAKE_CODE = localAccessCode;
}

const child = spawn(executable, args, {
  cwd: repositoryRoot,
  env: childEnvironment,
  stdio: "inherit",
});

if (localAccessCode) {
  const port = childEnvironment.PORT?.trim() || process.env.PORT?.trim() || "3000";
  // Next dev initializes with localhost, and its dev asset fence treats other
  // hostnames as cross-origin, so the printed entry keeps that host too.
  const entryOrigin = childEnvironment.APP_ORIGIN?.trim() || `http://localhost:${port}`;
  console.log(
    `\nLocal workspace (no account required): ${entryOrigin}/api/local-access?handshake=${localAccessCode}\n` +
      "This link works only once. Use the new link after restarting the server.\n",
  );
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    if (!child.killed) child.kill(signal);
  });
}

child.on("error", (error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.exitCode = 1;
    return;
  }
  process.exitCode = code ?? 1;
});
