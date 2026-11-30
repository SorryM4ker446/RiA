import { execFile } from "node:child_process";
import { open, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { resolveProjectFile } from "@/lib/local-files/safe-path";

const exec = promisify(execFile);
const standardNames = "PATH PATHEXT JAVA_HOME JDK_HOME DOTNET_ROOT GOROOT GOPATH GOBIN CARGO_HOME RUSTUP_HOME RUSTUP_TOOLCHAIN NVM_HOME NVM_SYMLINK VOLTA_HOME PYENV_ROOT PYENV_HOME VIRTUAL_ENV CONDA_PREFIX INCLUDE LIB LIBPATH VCINSTALLDIR VCTOOLSINSTALLDIR WINDOWSSDKDIR WINDOWSSDKVERSION".split(" ");
const installationFallbacks = new Set(["node", "npm", "npx", "pnpm", "yarn", "python", "python3", "go", "cargo", "rustc", "dotnet", "java", "javac"]);
const credentialName = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|(?:^|_)PWD(?:$|_)|CREDENTIAL|AUTHORIZATION|COOKIE|DATABASE|CONNECTION_STRING|PRIVATE|SESSION/i;
const reservedName = /^(?:RIA_|APP_RUNTIME$|APP_ORIGIN$|OUTBOUND_PROXY_URL$|DESKTOP_|ELECTRON_|NEXT_|OPENROUTER_|OPENAI_|DEEPSEEK_|NODE_|NPM_CONFIG_|GIT_CONFIG|GIT_SSH|RUSTC_WRAPPER$|BASH_ENV$|PYTHONSTARTUP$|PSMODULEPATH$|COMSPEC$|SYSTEMROOT$|SYSTEMDRIVE$|WINDIR$|HOME$|USERPROFILE$|APPDATA$|LOCALAPPDATA$|TEMP$|TMP$|PYTHONPATH$|PYTHONHOME$)/i;
type RegistryValue = { value: string; expandable: boolean };
type Configured = Record<string, { user: RegistryValue | null; machine: RegistryValue | null }>;

async function declaredNames(root: string, file: string) {
  try {
    const target = await resolveProjectFile({ realPath: root }, file, "read");
    if (target.byteSize > 32_768) return [];
    const handle = await open(target.absolutePath, "r");
    try {
      const bytes = Buffer.alloc(32_769);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      if (bytesRead >= bytes.length) return [];
      return [...bytes.toString("utf8", 0, bytesRead).matchAll(/^\s*(?:export\s+)?([a-z_][a-z0-9_]{0,79})\s*=/gim)].map(match => match[1]);
    } finally { await handle.close(); }
  } catch { return []; }
}

async function configuredNames(shell: string, names: string[], launch: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<Configured> {
  const encoded = Buffer.from(names.join("\0"), "utf8").toString("base64");
  const script = String.raw`
$ErrorActionPreference = 'Stop'
$selected = @{}
foreach ($name in [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')).Split([char]0)) { $selected[$name] = $true }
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

async function locateCommands(shell: string, names: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<Record<string, boolean>> {
  // Names come from the fixed executable list. Let PowerShell apply its own precedence and PATHEXT.
  const script = `
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$PSModuleAutoLoadingPreference = 'None'
$result = @{}
foreach ($name in @(${names.map(name => `'${name}'`).join(",")})) {
  $result[$name] = [bool](Get-Command -Name $name -CommandType Application,ExternalScript -ErrorAction SilentlyContinue)
}
Microsoft.PowerShell.Utility\\ConvertTo-Json -InputObject $result -Depth 3 -Compress
`;
  const { stdout } = await exec(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    { env, windowsHide: true, signal, timeout: 4_000, maxBuffer: 128_000 });
  return JSON.parse(stdout) as Record<string, boolean>;
}

const pathEntries = (value: string | null | undefined) => (value ?? "").split(";")
  .map(entry => entry.trim().replace(/^"|"$/g, "")).filter(entry => /^[a-z]:[\\/]/i.test(entry));
const pathKey = (entry: string) => path.win32.normalize(entry).replace(/\\+$/, "").toLowerCase();
const mergePaths = (...lists: string[][]) => [...new Map(lists.flat().map(entry => [pathKey(entry), entry])).values()];
const isFile = (name: string) => stat(name).then(item => item.isFile(), () => false);
const isLocalFile = (name: string) => realpath(name).then(actual => pathKey(actual) === pathKey(name) && isFile(actual), () => false);

export function mergeConfiguredTerminalEnvironment(launch: Readonly<Record<string, string | undefined>>, configured: Configured, names: readonly string[]) {
  const inherited = Object.fromEntries(Object.entries(launch).map(([key, value]) => [key.toUpperCase(), value])) as NodeJS.ProcessEnv;
  const env = { ...inherited };
  const requested = new Set(names);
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
  for (const [name, setting] of Object.entries(configured)) {
    // User-only settings can resolve references without becoming ambient variables.
    if (name === "PATH" || (!setting.machine && !requested.has(name)) || usesLaunch(name)) continue;
    const value = expand(name, setting.user ?? setting.machine);
    if (value !== undefined) env[name] = value;
  }
  const persisted = mergePaths(pathEntries(expand("PATH", configured.PATH?.machine)), pathEntries(expand("PATH", configured.PATH?.user)));
  const persistedKeys = new Set(persisted.map(pathKey));
  const launchPaths = pathEntries(inherited.PATH);
  const search = persisted.length ? mergePaths(launchPaths.filter(entry => !persistedKeys.has(pathKey(entry))), persisted) : launchPaths;
  return { env, search };
}

async function installedLocations(name: string, env: NodeJS.ProcessEnv) {
  const locations: string[] = [];
  if (["cargo", "rustc"].includes(name)) {
    if (env.CARGO_HOME) locations.push(path.join(env.CARGO_HOME, "bin"));
    if (env.USERPROFILE) locations.push(path.join(env.USERPROFILE, ".cargo", "bin"));
  }
  if (name === "go") {
    if (env.GOROOT) locations.push(path.join(env.GOROOT, "bin"));
    if (env.PROGRAMFILES) locations.push(path.join(env.PROGRAMFILES, "Go", "bin"));
  }
  if (["node", "npm", "npx", "pnpm", "yarn"].includes(name)) {
    if (env.NVM_SYMLINK) locations.push(env.NVM_SYMLINK);
    if (env.PROGRAMFILES) locations.push(path.join(env.PROGRAMFILES, "nodejs"));
    if (env.VOLTA_HOME) locations.push(path.join(env.VOLTA_HOME, "bin"));
    if (env.APPDATA && ["pnpm", "yarn"].includes(name)) locations.push(path.join(env.APPDATA, "npm"));
  }
  if (name === "dotnet") {
    if (env.DOTNET_ROOT) locations.push(env.DOTNET_ROOT);
    if (env.PROGRAMFILES) locations.push(path.join(env.PROGRAMFILES, "dotnet"));
  }
  if (["java", "javac"].includes(name) && env.JAVA_HOME) locations.push(path.join(env.JAVA_HOME, "bin"));
  if (["python", "python3"].includes(name) && env.LOCALAPPDATA) {
    const directory = path.join(env.LOCALAPPDATA, "Programs", "Python");
    const versions = (await readdir(directory, { withFileTypes: true }).catch(() => []))
      .filter(entry => entry.isDirectory() && /^Python\d+$/.test(entry.name))
      .sort((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true })).slice(0, 12);
    locations.push(...versions.map(entry => path.join(directory, entry.name)));
  }
  return locations;
}

/** Prepares the environment inherited by the command process. */
export async function resolveTerminalEnvironment(shell: string, root: string, command: string, launch: NodeJS.ProcessEnv, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const ordinary = new Set<string>();
  const addName = (name: string) => {
    if (!credentialName.test(name) && !reservedName.test(name) && ordinary.size < 48) ordinary.add(name.toUpperCase());
  };
  for (const match of command.matchAll(/(?:\$env:|\bprocess\.env\.|\b(?:process\.env|os\.environ)\[['"]|\b(?:os\.getenv|GetEnvironmentVariable)\([ \t]*['"])([a-z_][a-z0-9_]{0,79})(?![a-z0-9_])/gi)) {
    addName(match[1]);
    if (ordinary.size >= 48) break;
  }
  const declarations = await Promise.all([".env.example", ".env.sample", ".env.template", ".env.dist"].map(file => declaredNames(root, file)));
  for (const name of declarations.flat()) addName(name);
  const names = [...new Set([...standardNames, ...ordinary])];
  const configured = await configuredNames(shell, names, launch, signal).catch(() => {
    signal?.throwIfAborted();
    return {} as Configured;
  });
  const merged = mergeConfiguredTerminalEnvironment(launch, configured, names);
  const { env } = merged;
  let { search } = merged;
  const executableNames = new Map<string, string>();
  for (const match of command.matchAll(/(?:^|[;|\r\n])[ \t]*(?:&[ \t]+(?:'([a-z0-9.-]+)'|"([a-z0-9.-]+)"|([a-z0-9.-]+))|([a-z0-9.-]+))(?=[ \t;|\r\n]|$)/gi)) {
    const invocation = (match[1] ?? match[2] ?? match[3] ?? match[4]).toLowerCase();
    const name = invocation.replace(/\.(exe|cmd|bat|ps1)$/, "");
    if ((installationFallbacks.has(name) || name === "pip") && !executableNames.has(name)) executableNames.set(name, invocation);
  }
  const extensions = [...new Set((env.PATHEXT || ".COM;.EXE;.BAT;.CMD").toLowerCase().split(";").filter(ext => /^\.[a-z0-9]{1,8}$/.test(ext)))];
  const venv = path.join(root, ".venv", "Scripts");
  if (["python", "pip"].some(name => executableNames.has(name)) && await isLocalFile(path.join(root, ".venv", "pyvenv.cfg")) && await isLocalFile(path.join(venv, "python.exe"))) {
    search = mergePaths([venv], search);
    env.VIRTUAL_ENV = path.dirname(venv);
  }
  if (search.length) env.PATH = search.join(";");
  const fallbacks = [...executableNames].filter(([name]) => installationFallbacks.has(name));
  if (!fallbacks.length) return env;
  const discovered = await locateCommands(shell, fallbacks.map(([, invocation]) => invocation), env, signal).catch(() => {
    signal?.throwIfAborted();
    return null;
  });
  if (!discovered) return env;
  for (const [name, invocation] of fallbacks) {
    if (discovered[invocation]) continue;
    const suffixes = invocation === name ? [".ps1", ...extensions] : [invocation.slice(name.length)];
    for (const directory of await installedLocations(name, env)) {
      if (!(await Promise.all(suffixes.map(extension => isFile(path.join(directory, name + extension))))).some(Boolean)) continue;
      search = mergePaths(search, [directory]);
      break;
    }
  }
  if (search.length) env.PATH = search.join(";");
  return env;
}
