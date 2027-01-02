import { DesktopBusy, type DesktopHandoff } from "./desktop-handoff";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { copyFile, mkdir, open, readdir, readFile, rm, rmdir, statfs, writeFile } from "node:fs/promises";
import { basename, dirname, join, win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { DesktopLogger } from "./logger";
import { isLocationIssue, type UpdateLocationIssue, type LocationResult } from "./update-location";
import { compareVersions, isReleaseVersion, verifyManifest, VerificationError, type UpdateManifest, type UpdateArtifact } from "./update-manifest";
export { compareVersions, verifyManifest, type UpdateManifest } from "./update-manifest";
export type { UpdateLocationIssue } from "./update-location";

export const UPDATE_REPOSITORY = "SorryM4ker446/RiA";
export const UPDATE_MANIFEST_URL = `https://github.com/${UPDATE_REPOSITORY}/releases/latest/download/update-manifest.json`;
export const installerUrl = (manifest: UpdateArtifact & { version: string }) =>
  `https://github.com/${UPDATE_REPOSITORY}/releases/download/v${manifest.version}/${manifest.filename}`;

export type UpdatePhase = "idle" | "checking" | "current" | "available" | "downloading" | "ready" | "installing";
export type UpdateFailure = "network" | "verification" | "install" | "space" | "location" | "busy";
/** A volume without room for the update, in bytes. */
export type SpaceShortfall = { volume: string; required: number; available: number };
/** What became of the update the previous run handed to Windows Installer. */
export type PreviousInstall =
  | { outcome: "installed"; version: string }
  | { outcome: "cancelled"; version: string }
  | { outcome: "failed"; version: string; exitCode: number | null; logFile: string | null; diskFull: string | null; locationIssue?: UpdateLocationIssue | null };

export type UpdateState = {
  supported: boolean;
  phase: UpdatePhase;
  currentVersion: string;
  availableVersion: string | null;
  /** Set only while this client is below the signed minimum. */
  minimumSupportedVersion: string | null;
  checkedAt: string | null;
  received: number;
  total: number;
  /** The last action that failed, cleared when the next one starts. */
  failure: UpdateFailure | null;
  locationIssue?: UpdateLocationIssue | null;
  /** Which volume lacked room, while the failure is "space". */
  shortfall: SpaceShortfall | null;
  previousInstall: PreviousInstall | null;
};

/** Everything the installer step needs, so the script that runs it can be built and tested on its own. */
export type InstallPlan = {
  installer: string;
  installLog: string;
  resultFile: string;
  /** The installation root, kept on upgrade instead of the installer's default. */
  installRoot: string;
  /** Started after the installer finishes, unless Windows needs to restart. */
  relaunch: string;
  waitForPid: number;
};

class SpaceError extends Error {
  constructor(readonly shortfall: SpaceShortfall) { super(`Not enough free space on ${shortfall.volume}`); }
}

const MAX_MANIFEST_BYTES = 64 * 1024;
const DOWNLOAD_STALL_MS = 60_000;
const USER_CANCELLED = 1602;
const PENDING_FILE = "pending.json";
const RESULT_FILE = "install-result.json";
const INSTALL_LOG = "install.log";
const LAUNCHER_FILE = "install.js";
const LAUNCHER_OWNER_FILE = "install-owner.json";
const LAUNCHER_READY_FILE = "install-ready";
const LAUNCHER_START_TIMEOUT_MS = 15_000;
/*
 * Windows Installer works from a copy of the package in %WINDIR%\Installer,
 * made before it checks disk space, and registers the product by writing a
 * second cached copy there at the very end, which that check never counted.
 * Both are the size of the MSI. The headroom covers the verbose installer log
 * (tens of megabytes), rollback scripts and registry hives growing.
 */
const INSTALLER_PACKAGE_COPIES = 2;
const INSTALL_HEADROOM_BYTES = 128 * 1024 * 1024;
/** Windows Installer's "out of disk space" (1601) and "not enough space to install a file" (1307), as its log records them in any language. */
const DISK_FULL_NOTE = /Note: 1: (?:1601 2: ([A-Za-z]:)|1307 2: ([A-Za-z]:)\\)/;
const SETUP_PACKAGE_LOG = /^install_\d+_RiAMsi\.log$/i;
const isSetup = (filename: string) => filename.endsWith(".exe");

async function fileDigest(path: string): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(path)) { hash.update(chunk as Buffer); bytes += (chunk as Buffer).length; }
  return { bytes, sha256: hash.digest("hex") };
}

/** The volume a path is on, as Windows names it ("C:"). */
export function volumeOf(path: string): string {
  return win32.parse(win32.resolve(path)).root.replace(/[\\/]+$/, "").toUpperCase();
}

/**
 * The free space an update needs on each volume, in bytes.
 *
 * The download needs its own size where it is saved; Windows Installer needs
 * room for its two copies of the package on the system volume. Once the
 * download is on disk it is already counted in what is free.
 */
export function updateSpaceNeeds(input: { downloadDirectory: string; installerCacheDirectory: string; bytes: number; downloaded: boolean; packageBytes?: number }): Map<string, number> {
  const needs = new Map<string, number>();
  const add = (path: string, bytes: number) => { const volume = volumeOf(path); needs.set(volume, (needs.get(volume) ?? 0) + bytes); };
  if (!input.downloaded) add(input.downloadDirectory, input.bytes);
  const packageBytes = input.packageBytes ?? input.bytes;
  add(input.installerCacheDirectory, packageBytes * INSTALLER_PACKAGE_COPIES + INSTALL_HEADROOM_BYTES);
  if (input.packageBytes !== undefined) {
    // Setup stages its embedded MSI in the user's temporary directory.
    add(input.downloadDirectory, packageBytes);
  }
  return needs;
}

/** The volume an installer log says ran out of space, if it says so. Windows Installer writes its log as UTF-16. */
export function diskFullVolume(log: Buffer): string | null {
  const text = log[0] === 0xff && log[1] === 0xfe ? log.subarray(2).toString("utf16le") : log.toString("utf8");
  const match = DISK_FULL_NOTE.exec(text);
  return match ? (match[1] ?? match[2]).toUpperCase() : null;
}

async function volumeFreeSpace(path: string): Promise<number> {
  const stats = await statfs(win32.parse(win32.resolve(path)).root);
  return stats.bavail * stats.bsize;
}

/**
 * The installation root of a packaged copy: the installer places the executable
 * in an `app-<version>` folder beneath it, beside a launcher of the same name.
 */
export function installationRoot(executable: string): string {
  const folder = dirname(executable);
  return VERSION_FOLDER.test(basename(folder)) ? dirname(folder) : folder;
}

const VERSION_FOLDER = /^app-\d+\.\d+\.\d+$/i;

/**
 * Removes the empty `app-<version>` folders earlier versions left in the installation root.
 *
 * Windows Installer deletes every file and subfolder of the version it replaces
 * or uninstalls, but it cannot delete a folder that a process has as its current
 * directory, and the launcher starts the application in its versioned folder.
 * Installers started from versions up to 0.1.18 inherited that directory, so each
 * upgrade left the old version's folder behind, empty. Only empty folders are
 * removed, so nothing that is still there is touched.
 */
export async function removeEmptyVersionFolders(executable: string, logger: DesktopLogger): Promise<string[]> {
  const own = basename(dirname(executable));
  if (!VERSION_FOLDER.test(own)) return [];
  const root = dirname(dirname(executable));
  const removed: string[] = [];
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || !VERSION_FOLDER.test(entry.name) || entry.name.toLowerCase() === own.toLowerCase()) continue;
    const folder = join(root, entry.name);
    try {
      await rmdir(folder);
      removed.push(folder);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // A folder that still holds something is not this leftover; leave it.
      if (code !== "ENOTEMPTY" && code !== "ENOENT") logger.warn("Could not remove an empty folder left by an earlier version", { folder, code });
    }
  }
  if (removed.length) logger.info("Removed empty folders left by earlier versions", { removed });
  return removed;
}

/** How Windows Installer is started and shown; tests pass a stand-in that runs unseen. */
export type InstallerProgram = { program: string; window: 0 | 1 };

/**
 * The script Windows Script Host runs to install the update once this process has gone.
 *
 * It waits for the application to exit, so Windows Installer never finds the running
 * copy's files in use, then runs the installer in its own progress window and waits
 * for it. It deletes the download after Windows Installer has finished with it,
 * records the outcome, and returns to RiA unless Windows needs to restart.
 */
export function installLauncher(plan: InstallPlan, installer: InstallerProgram = { program: isSetup(plan.installer) ? plan.installer : "msiexec.exe", window: 1 }): string {
  // JSON string literals are valid JScript string literals. Windows paths cannot
  // contain a double quote, so the command lines need no further escaping.
  const literal = (value: string | number) => JSON.stringify(value);
  const setup = isSetup(plan.installer);
  const directory = dirname(plan.resultFile);
  const owner = literal(join(directory, LAUNCHER_OWNER_FILE));
  const command = setup
    ? `"${installer.program}" -passive -norestart -log "${plan.installLog}"`
    : `"${installer.program}" /i "${plan.installer}" /passive /norestart /L*V "${plan.installLog}" APPLICATIONROOTDIRECTORY="${plan.installRoot}"`;
  return [
    'var shell = new ActiveXObject("WScript.Shell");',
    'var files = new ActiveXObject("Scripting.FileSystemObject");',
    "function runCommand(command, windowStyle, wait) {",
    "  if (command.indexOf('%') < 0) return shell.Run(command, windowStyle, wait);",
    "  var commandEnvironment = shell.Environment('PROCESS');",
    // Run expands environment variables. A single expansion of the whole
    // command preserves literal percent characters in Windows paths.
    "  commandEnvironment('RIA_UPDATE_COMMAND') = command;",
    "  try { return shell.Run('%RIA_UPDATE_COMMAND%', windowStyle, wait); }",
    "  finally { commandEnvironment.Remove('RIA_UPDATE_COMMAND'); }",
    "}",
    "var processes;",
    `function appRunning() { return processes.ExecQuery("SELECT ProcessId FROM Win32_Process WHERE ProcessId = " + ${literal(Math.trunc(plan.waitForPid))}).Count > 0; }`,
    "var deadline = new Date().getTime() + 120000;",
    `var resultPath = ${literal(plan.resultFile)};`,
    "function record(code) {",
    "  var result = files.CreateTextFile(resultPath + '.tmp', true);",
    "  result.Write('{\"exitCode\":' + code + '}');",
    "  result.Close();",
    "  files.MoveFile(resultPath + '.tmp', resultPath);",
    "}",
    "try {",
    `  processes = GetObject(${literal(String.raw`winmgmts:{impersonationLevel=impersonate}!\\.\root\cimv2`)});`,
    "  if (!appRunning()) WScript.Quit(1);",
    `  files.CreateTextFile(${literal(join(directory, LAUNCHER_READY_FILE))}, false).Close();`,
    `  while (!files.FileExists(${owner})) {`,
    "    if (new Date().getTime() >= deadline) WScript.Quit(1);",
    // RiA may publish the owner file and exit while the WMI query is in flight.
    `    if (!appRunning() && !files.FileExists(${owner})) WScript.Quit(1);`,
    "    WScript.Sleep(50);",
    "  }",
    "  while (new Date().getTime() < deadline && appRunning()) WScript.Sleep(200);",
    "  if (appRunning()) { record(1618); WScript.Quit(1618); }",
    "} catch (error) { record(-1); WScript.Quit(1); }",
    ...(setup ? [
      'var environment = shell.Environment("PROCESS");',
      `environment("RIA_SETUP_UPDATE_ROOT") = ${literal(plan.installRoot)};`,
    ] : []),
    "var code = -1;",
    `try { code = runCommand(${literal(command)}, ${installer.window}, true); } catch (error) {}`,
    ...(setup ? ['environment.Remove("RIA_SETUP_UPDATE_ROOT");'] : []),
    `try { files.DeleteFile(${literal(plan.installer)}, true); } catch (error) {}`,
    "try { record(code); } catch (error) {}",
    `try { files.DeleteFile(${owner}, true); } catch (error) {}`,
    "if (code === 3010 || code === 1641) WScript.Quit(0);",
    `try { runCommand(${literal(`"${plan.relaunch}"`)}, 1, false); } catch (error) {}`,
  ].join("\r\n");
}

/**
 * Starts the installer step so that it outlives this process.
 *
 * Through Windows Script Host rather than a detached PowerShell: started hidden
 * from the application, PowerShell has no console and exits before running
 * anything, so no installation ever began. wscript.exe needs no console, shows no
 * window, and keeps running after the application quits. The script is written
 * as UTF-16 with a byte-order mark, which Windows Script Host reads as Unicode, so
 * paths outside the ANSI code page survive.
 *
 * It runs in the system folder, and so does the installer it starts. Inheriting
 * this process's current directory, the application's own versioned folder,
 * kept that folder in use, so Windows Installer could empty it but not remove it.
 */
export async function launchInstaller(plan: InstallPlan, options: { directory: string; system: string; installer?: InstallerProgram }): Promise<void> {
  const launcher = join(options.directory, LAUNCHER_FILE);
  const ready = join(options.directory, LAUNCHER_READY_FILE);
  const owner = join(options.directory, LAUNCHER_OWNER_FILE);
  const ownerTemp = `${owner}.tmp`;
  const installer = options.installer ?? { program: isSetup(plan.installer) ? plan.installer : join(options.system, "msiexec.exe"), window: 1 };
  await rm(ready, { force: true });
  await writeFile(launcher, `\ufeff${installLauncher(plan, installer)}`, "utf16le");
  const child = spawn(join(options.system, "wscript.exe"), ["//B", "//Nologo", "//E:jscript", launcher], { cwd: options.system, detached: true, stdio: "ignore", windowsHide: true });
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    const deadline = Date.now() + LAUNCHER_START_TIMEOUT_MS;
    // Windows may start wscript.exe successfully even if policy prevents it
    // from running the script. Wait for the script to confirm it can watch RiA.
    while (true) {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error("Windows Script Host exited before the update launcher was ready.");
      if (existsSync(ready)) break;
      if (Date.now() >= deadline) throw new Error("The update launcher did not report readiness.");
      await delay(25);
    }
    await writeFile(ownerTemp, JSON.stringify({ pid: child.pid }));
    renameSync(ownerTemp, owner);
  } catch (error) {
    child.kill();
    await rm(ownerTemp, { force: true }).catch(() => {});
    throw error;
  }
  child.unref();
}

/** The detached launcher owns the download, logs and relaunch until it publishes a result. */
export function updateInstallInProgress(directory: string): boolean {
  try {
    const { pid } = JSON.parse(readFileSync(join(directory, LAUNCHER_OWNER_FILE), "utf8")) as { pid?: number };
    if (!pid || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fff_ffff) return false;
    if (existsSync(join(directory, RESULT_FILE))) return false;
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Settles the update directory at start-up, before anything else uses it.
 *
 * Whatever the previous run left — a finished installer's leftovers, a partial
 * download, an installer that was never run — none of it is needed by the time
 * the application is running again, so the directory is emptied every time. The
 * one thing worth keeping is the installer log of an update that failed, which is
 * moved beside the application logs, replacing the previous one.
 */
export async function reconcileUpdateDirectory(input: { directory: string; currentVersion: string; logsDirectory: string; logger: DesktopLogger }): Promise<PreviousInstall | null> {
  const { directory, currentVersion, logsDirectory, logger } = input;
  if (updateInstallInProgress(directory)) return null;
  let previous: PreviousInstall | null = null;
  try {
    const pending = JSON.parse(await readFile(join(directory, PENDING_FILE), "utf8")) as { version?: unknown };
    const version = isReleaseVersion(pending.version) ? pending.version : null;
    if (version) {
      const exitCode = await readFile(join(directory, RESULT_FILE), "utf8")
        .then(text => (JSON.parse(text.replace(/^﻿/, "")) as { exitCode?: unknown }).exitCode)
        .then(code => (Number.isInteger(code) ? code as number : null), () => null);
      if (compareVersions(currentVersion, version) >= 0) previous = { outcome: "installed", version };
      else if (exitCode === USER_CANCELLED) previous = { outcome: "cancelled", version };
      else {
        const kept = join(logsDirectory, "update-install.log");
        // Preserve a package log from an earlier Burn-based test build if present.
        const entries = await readdir(directory).catch(() => []);
        const packageLog = entries.filter(name => SETUP_PACKAGE_LOG.test(name)).sort().at(-1);
        const installerLog = packageLog ? join(directory, packageLog) : join(directory, INSTALL_LOG);
        const logFile = await copyFile(installerLog, kept).then(() => kept, () =>
          packageLog ? copyFile(join(directory, INSTALL_LOG), kept).then(() => kept, () => null) : null);
        const log = logFile ? await readFile(logFile).catch(() => null) : null;
        const diskFull = log && diskFullVolume(log);
        const firstLine = log?.subarray(0, 256).toString("utf8").split(/\r?\n/, 1)[0].replace(/^\uFEFF/, "");
        const reason = /^RIA_UPDATE_LOCATION=(.+)$/.exec(firstLine ?? "")?.[1];
        // Older Setup versions used a single message for all location failures.
        const locationIssue = isLocationIssue(reason) ? reason :
          firstLine === "The installed MSI directory does not match the requested update directory." ? "detection-failed" : null;
        previous = { outcome: "failed", version, exitCode, logFile, diskFull, ...(locationIssue && { locationIssue }) };
      }
    }
  } catch {
    // No record of an install: whatever is there is a download that never ran.
  }
  try {
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  } catch (error) {
    logger.warn("Could not remove the update download directory", error);
  }
  if (previous) logger.info("Previous update outcome", previous);
  return previous;
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** Stop an in-flight read even when the response stream outlives its request.
 * Closing the reader on an early exit also covers size limits and disk errors. */
async function* updateChunks(body: ReadableStream<Uint8Array>, signal: AbortSignal) {
  const reader = body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  let complete = false;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) { complete = true; return; }
      yield value;
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!complete) cancel();
    reader.releaseLock();
  }
}

async function readManifest(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.body) throw new VerificationError("The update manifest is empty.");
  const bytes = new Uint8Array(MAX_MANIFEST_BYTES);
  let length = 0;
  for await (const chunk of updateChunks(response.body, signal)) {
    if (chunk.byteLength > bytes.length - length) throw new VerificationError("The update manifest is too large.");
    bytes.set(chunk, length);
    length += chunk.byteLength;
  }
  try { return JSON.parse(new TextDecoder().decode(bytes.subarray(0, length))); }
  catch { throw new VerificationError("The update manifest is not JSON."); }
}

/**
 * Finds, downloads and hands over one update at a time.
 *
 * Each check, download and install is a single flight: a second request joins
 * the one under way rather than starting another, and work that has been
 * cancelled or superseded can no longer change the state. Nothing is installed
 * without a request from the user, and nothing is offered unless its manifest
 * verifies and its version is newer than the running one.
 */
export class UpdateService {
  private state: UpdateState;
  private checking: Promise<UpdateState> | null = null;
  /** Null while a background minimum check leaves optional update state untouched. */
  private beforeCheck: UpdatePhase | null = null;
  private lastCheck: number | null = null;
  private manifest: UpdateManifest | null = null;
  private installer: string | null = null;
  private download: AbortController | null = null;

  constructor(private readonly options: {
    supported: boolean;
    currentVersion: string;
    directory: string;
    /** Where Windows Installer keeps its copies of a package (%WINDIR%\Installer). */
    installerCacheDirectory: string;
    /** Free bytes on the volume holding a path; tests stand in for the disk. */
    freeSpace?: (path: string) => Promise<number>;
    publicKey: string;
    fetch: Fetch;
    logger: DesktopLogger;
    checkLocation: (signal?: AbortSignal) => Promise<LocationResult>;
    launch: (plan: Omit<InstallPlan, "waitForPid" | "installRoot" | "relaunch">, registeredRoot: string) => Promise<void>;
    onChange: (state: UpdateState) => void;
    previousInstall?: PreviousInstall | null;
    manifestUrl?: string;
    /** Outside the temporary installer directory, which is emptied on every launch. */
    requiredManifestFile?: string;
    installerUrl?: (manifest: UpdateManifest) => string;
    /** True while something else owns the next start-up (a data folder move); no download or install begins then. */
    blocked?: () => boolean;
    reserveInstall?: () => DesktopHandoff;
  }) {
    this.state = {
      supported: options.supported, phase: "idle", currentVersion: options.currentVersion, availableVersion: null,
      minimumSupportedVersion: null, checkedAt: null, received: 0, total: 0, failure: null, shortfall: null, previousInstall: options.previousInstall ?? null,
    };
  }

  getState(): UpdateState { return { ...this.state }; }

  private update(change: Partial<UpdateState>) {
    // The shortfall describes a "space" failure and goes with it.
    if ("failure" in change && change.failure !== "space") change = { ...change, shortfall: null };
    if ("failure" in change && change.failure !== "location") change = { ...change, locationIssue: null };
    this.state = { ...this.state, ...change };
    this.options.onChange(this.getState());
  }

  get lastCheckedAt() { return this.lastCheck; }

  private requiresUpdate(manifest: UpdateManifest) {
    return !!manifest.minimumSupportedVersion && compareVersions(this.options.currentVersion, manifest.minimumSupportedVersion) < 0;
  }

  /** Never trust a local version string. Recheck the release signature after every restart. */
  private readRequirement(): UpdateManifest | null {
    const file = this.options.requiredManifestFile;
    if (!file) return null;
    try {
      if (!existsSync(file)) return null;
      if (statSync(file).size > MAX_MANIFEST_BYTES) throw new VerificationError("Saved manifest is too large.");
      const saved = verifyManifest(JSON.parse(readFileSync(file, "utf8")), this.options.publicKey);
      if (this.requiresUpdate(saved)) return saved;
      rmSync(file, { force: true });
    } catch (error) {
      this.options.logger.warn("Could not load the saved update requirement", error);
    }
    return null;
  }

  private saveRequirement(document: unknown) {
    const file = this.options.requiredManifestFile;
    if (!file) return;
    const temporary = file + ".new";
    try {
      if (!document) { rmSync(file, { force: true }); return; }
      writeFileSync(temporary, JSON.stringify(document), { flush: true });
      renameSync(temporary, file);
    } catch (error) {
      this.options.logger.warn("Could not persist the update requirement", error);
    }
  }

  check({ requiredOnly = false } = {}): Promise<UpdateState> {
    if (!this.options.supported || this.state.minimumSupportedVersion || this.state.phase === "installing") return Promise.resolve(this.getState());
    // A manual check joining a silent one must still receive ordinary releases.
    if (!requiredOnly && !this.beforeCheck && this.state.phase !== "ready" && this.state.phase !== "downloading") {
      this.beforeCheck = this.state.phase;
      this.update({ phase: "checking", failure: null });
    }
    this.checking ??= this.runCheck().finally(() => { this.checking = null; this.beforeCheck = null; });
    return this.checking;
  }

  private async requireUpdate(manifest: UpdateManifest) {
    // An optional install may have started during a silent network check. A
    // successful handoff already owns exit. On failure, replace its retry.
    if (this.installation) await this.installation;
    if (this.state.phase === "installing") return;
    this.cancelDownload();
    this.installer = null;
    this.manifest = manifest;
    this.options.logger.info("Update required", { current: this.options.currentVersion, minimum: manifest.minimumSupportedVersion, latest: manifest.version });
    this.update({ phase: "available", availableVersion: manifest.version, minimumSupportedVersion: manifest.minimumSupportedVersion!,
      checkedAt: new Date().toISOString(), received: 0, total: 0, failure: null });
  }

  private async runCheck(): Promise<UpdateState> {
    const saved = this.readRequirement();
    try {
      const signal = AbortSignal.timeout(20_000);
      const response = await this.options.fetch(this.options.manifestUrl ?? UPDATE_MANIFEST_URL, { signal, cache: "no-store", redirect: "follow" });
      if (!response.ok) void response.body?.cancel().catch(() => {});
      if (response.status === 404) {
        if (saved) throw new VerificationError("The saved requirement has no signed replacement.");
        this.lastCheck = Date.now();
        this.options.logger.info("Update check: no release manifest is published");
        if (!this.beforeCheck) return this.getState();
        this.manifest = null;
        this.update({ phase: "current", availableVersion: null, checkedAt: new Date().toISOString() });
        return this.getState();
      }
      if (!response.ok) throw new Error(`Update manifest request failed (${response.status})`);
      const document = await readManifest(response, signal);
      const manifest = verifyManifest(document, this.options.publicKey);
      if (saved && compareVersions(manifest.version, saved.version) < 0) throw new VerificationError("The release predates the saved update requirement.");
      this.lastCheck = Date.now();
      if (this.requiresUpdate(manifest)) {
        this.saveRequirement(document);
        await this.requireUpdate(manifest);
        return this.getState();
      }
      if (saved) this.saveRequirement(null);
      if (!this.beforeCheck) {
        this.options.logger.info("Minimum version check: current version supported");
        return this.getState();
      }
      const newer = compareVersions(manifest.version, this.options.currentVersion) > 0;
      this.manifest = newer ? manifest : null;
      this.options.logger.info(newer ? "Update available" : "Update check: up to date", { current: this.options.currentVersion, latest: manifest.version });
      this.update({ phase: newer ? "available" : "current", availableVersion: newer ? manifest.version : null, checkedAt: new Date().toISOString() });
    } catch (error) {
      const failure = error instanceof VerificationError ? "verification" : "network";
      this.options.logger.warn("Update check failed", error instanceof Error ? error.message : error);
      if (saved) await this.requireUpdate(saved);
      else if (this.beforeCheck) this.update({ phase: this.beforeCheck, failure });
    }
    return this.getState();
  }

  /**
   * Refuses an update the disk cannot take before anything is written, rather
   * than leaving Windows Installer to run out of space part-way. A volume whose
   * free space cannot be read is not held against the update.
   */
  private async ensureSpace(manifest: UpdateManifest, downloaded: boolean): Promise<void> {
    const { directory, installerCacheDirectory } = this.options;
    const needs = updateSpaceNeeds({ downloadDirectory: directory, installerCacheDirectory,
      bytes: manifest.setup?.bytes ?? manifest.bytes, downloaded, packageBytes: manifest.setup ? manifest.bytes : undefined });
    const freeSpace = this.options.freeSpace ?? volumeFreeSpace;
    for (const [volume, required] of needs) {
      const path = volume === volumeOf(installerCacheDirectory) ? installerCacheDirectory : directory;
      let available: number;
      try { available = await freeSpace(path); }
      catch (error) {
        this.options.logger.warn("Could not read free disk space", { volume, error: error instanceof Error ? error.message : error });
        continue;
      }
      if (available < required) throw new SpaceError({ volume, required, available });
    }
  }

  /** Starts the download of the offered update; the returned promise settles when it ends. */
  startDownload(): Promise<UpdateState> {
    return this.downloadUpdate(false);
  }

  private async downloadUpdate(installAfterDownload: boolean): Promise<UpdateState> {
    const manifest = this.manifest;
    if (this.state.phase !== "available" || !manifest) return this.getState();
    if (this.options.blocked?.()) {
      this.update({ failure: "busy" });
      return this.getState();
    }
    const controller = new AbortController();
    this.download = controller;
    const artifact = manifest.setup ?? manifest;
    const final = join(this.options.directory, artifact.filename);
    const partial = `${final}.${randomUUID()}.partial`;
    this.update({ phase: "downloading", failure: null, received: 0, total: artifact.bytes });
    let stall: ReturnType<typeof setTimeout> | undefined;
    const armStall = () => {
      clearTimeout(stall);
      stall = setTimeout(() => controller.abort(new Error("The download stalled.")), DOWNLOAD_STALL_MS);
      stall.unref?.();
    };
    try {
      const location = await this.options.checkLocation(controller.signal);
      if (this.download !== controller) return this.getState();
      if (location.reason !== "ok" || this.options.blocked?.()) {
        this.update(location.reason !== "ok" ? { phase: "available", failure: "location", locationIssue: location.reason }
          : { phase: "available", failure: "busy" });
        return this.getState();
      }
      await this.ensureSpace(manifest, false);
      if (this.download !== controller) throw new Error("The download was superseded.");
      await mkdir(this.options.directory, { recursive: true });
      controller.signal.throwIfAborted();
      const started = Date.now();
      this.options.logger.info("Downloading update", { version: manifest.version, bytes: artifact.bytes, file: final });
      armStall();
      const hash = createHash("sha256");
      const file = await open(partial, "w");
      let received = 0, reported = -1;
      try {
        controller.signal.throwIfAborted();
        const response = await this.options.fetch((this.options.installerUrl ?? installerUrl)({ ...manifest, ...artifact }), { signal: controller.signal, redirect: "follow" });
        if (!response.ok || !response.body) {
          void response.body?.cancel().catch(() => {});
          throw new Error(`Installer request failed (${response.status})`);
        }
        for await (const value of updateChunks(response.body, controller.signal)) {
          armStall();
          received += value.byteLength;
          if (received > artifact.bytes) throw new VerificationError("The installer is larger than its manifest says.");
          hash.update(value);
          await file.writeFile(value);
          const percent = Math.floor((received / artifact.bytes) * 100);
          if (percent !== reported && this.download === controller) { reported = percent; this.update({ received }); }
        }
      } finally {
        await file.close();
      }
      controller.signal.throwIfAborted();
      if (received !== artifact.bytes || hash.digest("hex") !== artifact.sha256) throw new VerificationError("The installer does not match its manifest.");
      if (this.download !== controller) throw new Error("The download was superseded.");
      // Publish without yielding between the ownership check and the rename.
      renameSync(partial, final);
      this.installer = final;
      this.options.logger.info("Update downloaded and verified", { version: manifest.version, bytes: received, seconds: Math.round((Date.now() - started) / 1000) });
      this.update({ phase: "ready", received });
      if (installAfterDownload) return this.install();
    } catch (error) {
      await rm(partial, { force: true }).catch(() => {});
      // A cancelled download has already put the state back; nothing to report.
      if (this.download === controller) {
        const cancelled = controller.signal.aborted && controller.signal.reason === "cancelled";
        if (!cancelled) this.options.logger.warn("Update download failed", error instanceof Error ? error.message : error);
        if (error instanceof SpaceError) this.update({ phase: "available", received: 0, failure: "space", shortfall: error.shortfall });
        else this.update({ phase: "available", received: 0, failure: cancelled ? null : error instanceof VerificationError ? "verification" : "network" });
      }
    } finally {
      clearTimeout(stall);
      if (this.download === controller) this.download = null;
    }
    return this.getState();
  }

  /**
   * One request from the user takes the offered update the rest of the way:
   * download and verify it, then hand it to the installer. A cancelled or failed
   * download stops here, so nothing is installed that the user called off.
   */
  async apply(): Promise<UpdateState> {
    if (this.state.phase === "available") return this.downloadUpdate(true);
    return this.state.phase === "ready" ? this.install() : this.getState();
  }

  cancelDownload(): UpdateState {
    const controller = this.download;
    if (this.state.phase !== "downloading" || !controller) return this.getState();
    this.download = null;
    controller.abort("cancelled");
    this.options.logger.info("Update download cancelled", { version: this.state.availableVersion, received: this.state.received });
    this.update({ phase: "available", received: 0, failure: null });
    return this.getState();
  }

  /**
   * Hands the downloaded installer to the detached launcher.
   *
   * The file is checked again immediately before, since it has been sitting in a
   * user-writable folder since the download. Resolves once the installer step is
   * running; the caller then quits so it can proceed.
   */
  installation: Promise<UpdateState> | null = null;

  async install(): Promise<UpdateState> {
    if (this.installation) return this.getState();
    this.installation = this.installOnce();
    try { return await this.installation; }
    finally { this.installation = null; }
  }

  private async installOnce(): Promise<UpdateState> {
    const manifest = this.manifest, installer = this.installer;
    if (this.state.phase !== "ready" || !manifest || !installer) return this.getState();
    if (this.options.blocked?.()) {
      this.update({ failure: "busy" });
      return this.getState();
    }
    let reservation: DesktopHandoff | undefined;
    try { reservation = this.options.reserveInstall?.(); }
    catch { this.update({ phase: "ready", failure: "busy" }); return this.getState(); }
    this.update({ phase: "installing", failure: null });
    let handedOff = false;
    let pending = false;
    try {
      const artifact = manifest.setup ?? manifest;
      await this.ensureSpace(manifest, true);
      const location = await this.options.checkLocation();
      if (location.reason !== "ok" || this.options.blocked?.()) {
        this.update(location.reason !== "ok" ? { phase: "ready", failure: "location", locationIssue: location.reason }
          : { phase: "ready", failure: "busy" });
        return this.getState();
      }
      const digest = await fileDigest(installer);
      if (digest.bytes !== artifact.bytes || digest.sha256 !== artifact.sha256) throw new VerificationError("The downloaded installer changed after it was verified.");
      if (this.options.blocked?.()) {
        this.update({ phase: "ready", failure: "busy" });
        return this.getState();
      }
      await reservation?.acquire();
      reservation?.assertCurrent();
      await rm(join(this.options.directory, RESULT_FILE), { force: true });
      reservation?.assertCurrent();
      pending = true;
      await writeFile(join(this.options.directory, PENDING_FILE), JSON.stringify({ version: manifest.version, startedAt: new Date().toISOString() }));
      reservation?.assertCurrent();
      await this.options.launch({ installer, installLog: join(this.options.directory, INSTALL_LOG), resultFile: join(this.options.directory, RESULT_FILE) }, location.directory);
      handedOff = true;
      this.options.logger.info("Update handed to Windows Installer", { version: manifest.version, installer, installLog: join(this.options.directory, INSTALL_LOG) });
    } catch (error) {
      if (error instanceof SpaceError) this.options.logger.warn("Update installation needs more free space", error.shortfall);
      else this.options.logger.error("Could not start the update installer", error instanceof Error ? error.message : error);
      if (pending) await rm(join(this.options.directory, PENDING_FILE), { force: true }).catch(() => {});
      const tampered = error instanceof VerificationError;
      if (tampered) {
        await rm(installer, { force: true }).catch(() => {});
        this.installer = null;
      }
      // Too little space keeps the verified download, so freeing some and retrying needs no new download.
      if (error instanceof SpaceError) this.update({ phase: "ready", received: 0, failure: "space", shortfall: error.shortfall });
      else this.update({ phase: tampered ? "available" : "ready", received: 0, failure: tampered ? "verification" : error instanceof DesktopBusy ? "busy" : "install" });
    } finally {
      if (!handedOff) reservation?.release();
    }
    return this.getState();
  }
}
