import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { credentialName, reservedName } from "./environment-policy";
import type { TerminalPathSource, TerminalVariableSource } from "./schema";

const exec = promisify(execFile);
const standardNames = "PATH PATHEXT JAVA_HOME JDK_HOME DOTNET_ROOT GOROOT GOPATH GOBIN CARGO_HOME RUSTUP_HOME RUSTUP_TOOLCHAIN NVM_HOME NVM_SYMLINK VOLTA_HOME PYENV_ROOT PYENV_HOME VIRTUAL_ENV CONDA_PREFIX INCLUDE LIB LIBPATH VCINSTALLDIR VCTOOLSINSTALLDIR WINDOWSSDKDIR WINDOWSSDKVERSION".split(" ");
type RegistryValue = { value: string; expandable: boolean };
type Configured = Record<string, { user: RegistryValue | null; machine: RegistryValue | null }>;

async function configuredEnvironment(shell: string, launch: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<Configured> {
  const script = String.raw`
$ErrorActionPreference = 'Stop'
$selected = @{}
$machine = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\CurrentControlSet\Control\Session Manager\Environment')
$user = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
function Encode-Value($key, $name) {
  if ($null -eq $key) { return '-' }
  $value = $key.GetValue($name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
  if ($value -isnot [string]) { return '-' }
  $prefix = if ($key.GetValueKind($name) -eq [Microsoft.Win32.RegistryValueKind]::ExpandString) { 'e' } else { 's' }
  return $prefix + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($value))
}
try {
  foreach ($key in @($machine, $user)) {
    if ($null -eq $key) { continue }
    foreach ($name in $key.GetValueNames()) {
      if ($name -match '^[a-z_][a-z0-9_]{0,79}$' -and $name -notmatch '${credentialName.source}' -and $name -notmatch '${reservedName.source}') {
        $selected[$name] = $true
      }
    }
  }
  foreach ($name in $selected.Keys) {
    [Console]::WriteLine(('{0}|{1}|{2}' -f $name.ToUpperInvariant(), (Encode-Value $user $name), (Encode-Value $machine $name)))
  }
} finally {
  if ($null -ne $user) { $user.Close() }
  if ($null -ne $machine) { $machine.Close() }
}
`;
  const { stdout } = await exec(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    { env: launch, windowsHide: true, signal, timeout: 4_000, maxBuffer: 1_000_000 });
  // All records are ASCII. The marker distinguishes an unset value from an empty one.
  const decode = (value: string): RegistryValue | null => value === "-" ? null :
    { value: Buffer.from(value.slice(1), "base64").toString("utf8"), expandable: value.startsWith("e") };
  return Object.fromEntries(stdout.trimEnd().split(/\r?\n/).filter(Boolean).map(line => {
    const [name, user, machine] = line.split("|");
    return [name, { user: decode(user), machine: decode(machine) }];
  }));
}

const unquotePath = (entry: string) => entry.trim().replace(/^"|"$/g, "");
const configuredPathEntries = (value: string | undefined) => (value ?? "").split(";")
  .map(unquotePath).filter(entry => /^[a-z]:[\\/]/i.test(entry));
const pathKey = (entry: string) => {
  const normalized = path.win32.normalize(unquotePath(entry)).toLowerCase();
  return normalized === path.win32.parse(normalized).root ? normalized : normalized.replace(/\\+$/, "");
};

// PowerShell can expand DOS names for scripts while keeping them for native
// tools. Resolve only the short prefixes needed for this inspection. Never
// replace the actual PATH entries, reorder them or follow the tool itself.
export async function inspectionPathKey(entries: string[], cwd: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  // Compare relative entries in the approved shell's directory. The server
  // can have a different cwd. An empty PATH segment is not an explicit ".".
  const localKey = (entry: string) => {
    if (!entry.trim()) return "";
    const key = pathKey(entry);
    return path.win32.parse(key).root ? key : pathKey(path.win32.join(cwd, key));
  };
  const prefix = (key: string) => /^[a-z]:\\.*~\d+(?:\.[^\\.]{1,3})?(?=\\|$)/.exec(key)?.[0];
  const expanded = new Map<string, string>();
  for (const entry of entries) {
    const short = prefix(localKey(entry));
    if (!short || expanded.has(short)) continue;
    signal?.throwIfAborted();
    const full = await realpath(short).catch(() => short);
    signal?.throwIfAborted();
    expanded.set(short, pathKey(full));
  }
  return (entry: string) => {
    const key = localKey(entry);
    const short = prefix(key);
    return short ? (expanded.get(short) ?? short) + key.slice(short.length) : key;
  };
}

export function mergeConfiguredTerminalEnvironment(launch: Readonly<Record<string, string | undefined>>, configured: Configured) {
  const inherited = Object.fromEntries(Object.entries(launch).map(([key, value]) => [key.toUpperCase(), value])) as NodeJS.ProcessEnv;
  const env = { ...inherited };
  const selected = (name: string) => configured[name]?.user ?? configured[name]?.machine;
  const usesLaunch = (name: string) => standardNames.includes(name) && inherited[name] !== undefined;
  function expand(name: string, setting: RegistryValue | null | undefined) {
    let substitutions = 128;
    const active = new Set<string>([name]);
    function resolve(entry: RegistryValue): string {
      if (!entry.expandable) return entry.value;
      let output = "", end = 0;
      for (const match of entry.value.matchAll(/%([a-z_][a-z0-9_()]{0,79})%/gi)) {
        if (--substitutions < 0) return entry.value;
        const reference = match[1].toUpperCase();
        let value = inherited[reference] ?? match[0];
        if (!active.has(reference) && !usesLaunch(reference) && !credentialName.test(reference) && !reservedName.test(reference)) {
          const dependency = selected(reference);
          if (dependency) {
            active.add(reference);
            value = resolve(dependency);
            active.delete(reference);
          }
        }
        output += entry.value.slice(end, match.index) + value;
        if (output.length > 32_767) return entry.value;
        end = match.index + match[0].length;
      }
      const tail = entry.value.slice(end);
      return output.length + tail.length <= 32_767 ? output + tail : entry.value;
    }
    return setting ? resolve(setting) : undefined;
  }
  function fromSettings(name: string, setting: Configured[string] | undefined) {
    return name !== "PATH" && (setting?.machine || standardNames.includes(name)) && !usesLaunch(name);
  }
  for (const [name, setting] of Object.entries(configured)) {
    // User-only settings can resolve references without becoming ambient variables.
    if (!fromSettings(name, setting)) continue;
    const value = expand(name, setting.user ?? setting.machine);
    if (value !== undefined) env[name] = value;
  }
  const search = inherited.PATH ? inherited.PATH.split(";") : [];
  // PowerShell ignores quoted entries. Preserve the inherited PATH verbatim
  // but let an unquoted Windows setting for that directory take effect.
  const searchable = (entry: string) => !!entry.trim() && !entry.includes('"');
  const seen = new Set(search.filter(searchable).map(pathKey));
  const launchCount = search.length;
  let machineEnd = launchCount;
  for (const scope of ["machine", "user"] as const) {
    for (const entry of configuredPathEntries(expand("PATH", configured.PATH?.[scope]))) {
      const key = pathKey(entry);
      if (seen.has(key)) continue;
      seen.add(key);
      search.push(entry);
    }
    if (scope === "machine") machineEnd = search.length;
  }
  // Query the same merge used for the child, without returning a snapshot.
  function pathSource(directory: string, keyOf = pathKey): TerminalPathSource {
    const key = keyOf(directory);
    const index = search.findIndex(entry => searchable(entry) && keyOf(entry) === key);
    return index < 0 ? "unknown" : index < launchCount ? "launch" : index < machineEnd ? "machine" : "user";
  }
  function variable(name: string, available = true): TerminalVariableSource {
    const setting = configured[name];
    const inspected = available && !reservedName.test(name) && !credentialName.test(name);
    const effective = env[name] === undefined ? "absent" : !fromSettings(name, setting) || !selected(name)
      ? "launch" : setting.user ? "user" : "machine";
    return { effective, empty: env[name] === "", launch: inherited[name] !== undefined,
      user: inspected ? !!setting?.user : null, machine: inspected ? !!setting?.machine : null };
  }
  return { env, search, pathSource, variable };
}

export type TerminalSources = Pick<ReturnType<typeof mergeConfiguredTerminalEnvironment>, "variable" | "pathSource"> & {
  configuration: "read" | "unavailable";
};

// Electron or Node may inherit built-ins from a different PowerShell host.
// Keep this installation's modules and user paths in their original order.
async function windowsPowerShellEnvironment(shell: string, launch: NodeJS.ProcessEnv, signal?: AbortSignal) {
  const key = Object.keys(launch).find(name => name.toUpperCase() === "PSMODULEPATH");
  if (!key || !launch[key]) return launch;
  const native = path.win32.join(path.win32.dirname(shell), "Modules");
  const own = pathKey(native);
  const desktop = pathKey(path.win32.join(process.env.SystemRoot || "C:/Windows", "System32/WindowsPowerShell/v1.0/Modules"));
  const entries = launch[key].split(";");
  const keep: string[] = [];
  for (const entry of entries) {
    signal?.throwIfAborted();
    const dir = pathKey(entry);
    if (dir !== own && /^[a-z]:[\\/]/i.test(dir) && path.win32.basename(dir) === "modules") {
      if (dir === desktop) continue;
      const host = path.win32.dirname(unquotePath(entry));
      if ((await stat(path.win32.join(host, "pwsh.exe")).catch(() => null))?.isFile()
        && (await stat(path.win32.join(host, "pwsh.dll")).catch(() => null))?.isFile()) continue;
    }
    keep.push(entry);
  }
  if (keep.length === entries.length) return launch;
  const env = { ...launch };
  if (!keep.length) delete env[key];
  else {
    if (!keep.some(entry => pathKey(entry) === own)) keep.push(native);
    env[key] = keep.join(";");
  }
  return env;
}

/** Windows settings are inherited independently of the command and working directory. */
export async function resolveTerminalEnvironment(shell: string, launch: NodeJS.ProcessEnv, signal?: AbortSignal,
  observe?: (sources: TerminalSources) => void) {
  signal?.throwIfAborted();
  launch = await windowsPowerShellEnvironment(shell, launch, signal);
  signal?.throwIfAborted();
  const configured = await configuredEnvironment(shell, launch, signal).catch(() => null);
  signal?.throwIfAborted();
  const { env, search, pathSource, variable } = mergeConfiguredTerminalEnvironment(launch, configured ?? {});
  if (search.length) env.PATH = search.join(";");
  observe?.({ configuration: configured ? "read" : "unavailable", pathSource, variable: name => variable(name, !!configured) });
  return env;
}
