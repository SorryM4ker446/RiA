import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { t } from "@/lib/locale";
import { ApiError } from "@/lib/server/api-error";
import { spawnPowerShell } from "./powershell";

const exec = promisify(execFile);
const windows = path.win32;
const system = windows.join(process.env.SystemRoot || "C:\\Windows", "System32");
const desktop = windows.join(system, "WindowsPowerShell", "v1.0", "powershell.exe");

export type TerminalShell = Readonly<{
  path: string; home: string; edition: "Desktop" | "Core"; version: string;
  label: string; id: string;
}>;

// Use the machine's registrations and the current user's Microsoft Store
// package identity. A PATH entry or a WindowsApps alias alone is not trusted.
function probeOptions(signal: AbortSignal) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(SystemRoot|SystemDrive|WINDIR|TEMP|TMP|USERPROFILE|LOCALAPPDATA|APPDATA|ProgramFiles(?:\(x86\))?|ProgramW6432|ProgramData|HOMEDRIVE|HOMEPATH)$/i.test(key))) as NodeJS.ProcessEnv;
  env.PATH = system;
  return { env, cwd: system, windowsHide: true, timeout: 5000, maxBuffer: 64 * 1024, signal };
}

const installed = String.raw`HKLM\SOFTWARE\Microsoft\PowerShellCore\InstalledVersions`;
const queries = {
  store: String.raw`"HKCU\Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages" /f "Microsoft.PowerShell_*__8wekyb3d8bbwe" /k`,
  volumes: String.raw`HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Appx\PackageVolumes /s /v SISPath /reg:64`,
  machine64: installed + " /s /v InstallLocation /reg:64",
  machine32: installed + " /s /v InstallLocation /reg:32",
};

async function registry(source: keyof typeof queries, signal: AbortSignal) {
  try {
    // reg.exe writes in the console code page. Use a private UTF-8 console
    // for these fixed queries only. No returned path enters cmd syntax.
    const { stdout } = await exec(windows.join(system, "cmd.exe"),
      ["/d", "/s", "/c", "chcp.com 65001 >nul && reg.exe query " + queries[source]],
      { ...probeOptions(signal), windowsVerbatimArguments: true });
    return stdout.split(/\r?\n/);
  } catch {
    signal.throwIfAborted();
    return []; // An optional installation source may be absent.
  }
}

export function powerShellCandidates(machine: string[], store: string[], packageRoots: string[], standard: string[]) {
  const candidates = new Map<string, string>();
  function add(dir: string) {
    if (!/^[a-z]:[\\/]/i.test(dir) || /[\r\n\0\uFFFD]/.test(dir)) return;
    const file = windows.join(dir, "pwsh.exe");
    candidates.set(file.toLowerCase(), file);
  }
  for (const line of machine) {
    const dir = /^\s*InstallLocation\s+REG_SZ\s+(.+)$/i.exec(line)?.[1];
    if (dir) add(dir);
  }
  for (const dir of standard) {
    if (/^\d+(?:\.\d+)*$/.test(windows.basename(dir))) add(dir);
  }
  // Only use an identity from HKCU. Resolve it under machine-owned package
  // volumes, including installations moved off the system drive.
  for (const line of store) {
    const name = windows.basename(line.trim());
    if (!/^Microsoft\.PowerShell_\d+(?:\.\d+){3}_[a-z0-9]+__8wekyb3d8bbwe$/i.test(name)) continue;
    for (const root of packageRoots) add(windows.join(root, name));
  }
  return [...candidates.values()].sort();
}

async function installedShells(signal: AbortSignal) {
  const roots = new Set([process.env.ProgramW6432, process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]);
  const [store, paths, ...machine] = await Promise.all([
    registry("store", signal), registry("volumes", signal),
    registry("machine64", signal), registry("machine32", signal),
  ]);
  const packageRoots: string[] = [], standard: string[] = [];
  for (const line of paths) {
    const dir = /^\s*SISPath\s+REG_SZ\s+(.+\\WindowsApps)$/i.exec(line)?.[1];
    if (dir) packageRoots.push(dir);
  }
  for (const root of roots) {
    if (!root) continue;
    signal.throwIfAborted();
    packageRoots.push(windows.join(root, "WindowsApps"));
    const dir = windows.join(root, "PowerShell");
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (entry.isDirectory()) standard.push(windows.join(dir, entry.name));
    }
  }
  return powerShellCandidates(machine.flat(), store, packageRoots, standard);
}
async function identity(file: string) {
  const files = file === desktop ? [file] : [file, ...["pwsh.dll", "System.Management.Automation.dll"]
    .map(name => windows.join(windows.dirname(file), name))];
  const ids = await Promise.all(files.map(async item => {
    const actual = await realpath(item);
    if (windows.relative(item, actual)) return;
    const info = await stat(actual, { bigint: true });
    if (info.isFile()) return [actual.toLowerCase(), info.dev, info.ino, info.size, info.mtimeNs].join("\0");
  }));
  if (ids.every(Boolean)) return ids.join("\0");
}

const shellId = (file: string, label: string) => createHash("sha256").update(file + "\0" + label).digest("hex");

export function shellDescription(file: string, output: string) {
  const [edition, version, home, extra] = output.trimEnd().split(/\r?\n/);
  if (extra !== undefined || !home || !windows.isAbsolute(home) || windows.relative(windows.dirname(file), home) ||
    !/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(version)) return;
  if (file === desktop ? edition !== "Desktop" || !version.startsWith("5.1.") : edition !== "Core") return;
  const label = (edition === "Desktop" ? "Windows PowerShell " : "PowerShell ") + version;
  return { home, edition: edition as TerminalShell["edition"], version, label };
}

export async function probeTerminalShell(file: string, signal: AbortSignal): Promise<TerminalShell | undefined> {
  try {
    signal.throwIfAborted();
    const before = await identity(file);
    if (!before) return;
    const options = probeOptions(signal);
    options.env.PSModulePath = windows.join(windows.dirname(file), "Modules");
    const started = performance.now();
    const { child } = spawnPowerShell(file, options, "probe");
    const stdout = await new Promise<string>((resolve, reject) => {
      let output = "";
      let overflow = false;
      // No installation paths, environment values or child output in diagnostics.
      function report(reason: string, code?: string | number | null) {
        if (!signal.aborted) console.warn("terminal.shell.probe_failed", {
          host: file === desktop ? "Desktop" : "Core", code, reason,
          durationMs: Math.round(performance.now() - started),
        });
      }
      child.once("error", (error: NodeJS.ErrnoException) => {
        report("spawn", error.code);
        reject(error);
      });
      child.stdin?.end();
      child.stderr?.resume();
      child.stdout!.setEncoding("utf8").on("data", chunk => {
        if (overflow) return;
        if (output.length + chunk.length > options.maxBuffer) {
          overflow = true;
          child.kill();
        } else output += chunk;
      });
      child.once("close", code => {
        if (child.pid === undefined) return; // Spawn failed and already emitted an error.
        if (code === 0 && !overflow) return resolve(output);
        report(overflow ? "output-limit" : child.killed ? "timeout" : "exit", code);
        resolve("");
      });
    });
    signal.throwIfAborted();
    const info = shellDescription(file, stdout);
    if (!info || await identity(file) !== before) return;
    signal.throwIfAborted();
    return { path: file, ...info, id: shellId(before, info.label) };
  } catch {
    signal.throwIfAborted();
    return;
  }
}

export async function selectTerminalShell(candidates: string[], signal: AbortSignal, probe = probeTerminalShell) {
  let best: TerminalShell | undefined;
  for (const file of candidates) {
    signal.throwIfAborted();
    const shell = await probe(file, signal);
    if (shell && (!best || shell.version.localeCompare(best.version, "en", { numeric: true }) > 0)) best = shell;
  }
  signal.throwIfAborted();
  return best ?? await probe(desktop, signal);
}

async function discover(signal: AbortSignal) {
  const shell = await selectTerminalShell(await installedShells(signal), signal);
  signal.throwIfAborted();
  if (!shell) throw new ApiError({ code: "SERVICE_UNAVAILABLE", message: t("server.terminal.shellUnavailable") });
  return shell;
}

// Concurrent turns share one probe. Cancelling a turn releases only its
// interest, and the last departing waiter stops any outstanding child.
export function terminalShellResolver(find: typeof discover) {
  type Lookup = { promise: Promise<TerminalShell>; controller: AbortController; waiting: number };
  let current: TerminalShell | undefined, pending: Lookup | undefined;
  return {
    invalidate(shell: TerminalShell) {
      if (current === shell) current = undefined;
    },
    async resolve(signal?: AbortSignal): Promise<TerminalShell> {
      signal?.throwIfAborted();
      if (current) return current;
      if (!pending) {
        const controller = new AbortController();
        pending = { promise: find(controller.signal), controller, waiting: 0 };
      }
      const lookup = pending;
      lookup.waiting++;
      let cancel: () => void;
      try {
        const shell = signal ? await Promise.race([lookup.promise, new Promise<never>((_, reject) => {
          cancel = () => reject(signal.reason);
          signal.addEventListener("abort", cancel, { once: true });
        })]) : await lookup.promise;
        signal?.throwIfAborted();
        if (pending === lookup) current = shell;
        return shell;
      } finally {
        signal?.removeEventListener("abort", cancel!);
        if (!--lookup.waiting && pending === lookup) {
          pending = undefined;
          if (!current) lookup.controller.abort();
        }
      }
    },
  };
}

// Chat, scheduler and approval routes may be separate server bundles.
const state = globalThis as typeof globalThis & { __riaTerminalShell?: ReturnType<typeof terminalShellResolver> };
const resolver = state.__riaTerminalShell ??= terminalShellResolver(discover);
export const resolveTerminalShell = resolver.resolve;

export async function verifyTerminalShell(shell: TerminalShell, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const id = await identity(shell.path).catch(() => undefined);
  signal?.throwIfAborted();
  if (!id || shellId(id, shell.label) !== shell.id) {
    resolver.invalidate(shell);
    throw new ApiError({ code: "FORBIDDEN", message: t("server.terminal.shellChanged") });
  }
}
