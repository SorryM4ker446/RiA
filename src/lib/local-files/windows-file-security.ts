import { spawn } from "node:child_process";
import { Socket } from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { t } from "@/lib/locale";
import { ApiError } from "@/lib/server/api-error";

const privateDirectoryScript = String.raw`
function New-PrivateDirectory([string]$directory) {
$security = [Security.AccessControl.DirectorySecurity]::new()
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$security.SetSecurityDescriptorSddlForm("D:P(A;OICI;FA;;;$sid)")
if ([IO.Directory]::Exists($directory)) { throw 'Staging directory already exists' }
[void][IO.Directory]::CreateDirectory($directory, $security)
$access = [Security.AccessControl.AccessControlSections]::Access
$applied = [IO.Directory]::GetAccessControl($directory, $access)
if ($applied.GetSecurityDescriptorSddlForm($access) -cne $security.GetSecurityDescriptorSddlForm($access)) {
  [IO.Directory]::Delete($directory)
  throw 'The directory could not be secured'
}
}
`;

// The integrity label is fetched separately from audit rules, which require
// different privileges. Copy the actual label ACE, including its policy mask.
const metadataScript = String.raw`
# Declare just the Win32 signatures in memory. Add-Type launches a compiler on
# every Windows PowerShell invocation, so an edit can spend seconds compiling
# the same signatures before it reads or applies any metadata.
$assembly = [AppDomain]::CurrentDomain.DefineDynamicAssembly([Reflection.AssemblyName]::new('RiAFileSecurity'), 'Run')
$builder = $assembly.DefineDynamicModule('Native').DefineType('FileSecurityNative', 'Public,Abstract,Sealed')
function Add-NativeMethod($name, $library, [type]$result, [type[]]$parameters) {
  $method = $builder.DefinePInvokeMethod($name, $library, $name, 'Public,Static,PinvokeImpl', 'Standard',
    $result, $parameters, 'Winapi', 'Unicode')
  $method.SetImplementationFlags('PreserveSig')
}
$pointerRef = [IntPtr].MakeByRefType()
$securityParameters = @([string], [int], [uint32], [IntPtr], [IntPtr], [IntPtr])
Add-NativeMethod GetNamedSecurityInfoW advapi32.dll ([int]) ($securityParameters + $pointerRef + $pointerRef)
Add-NativeMethod SetNamedSecurityInfoW advapi32.dll ([int]) ($securityParameters + [byte[]])
Add-NativeMethod LocalFree kernel32.dll ([IntPtr]) @([IntPtr])
$native = $builder.CreateType()
$fileObject = 1
$labelInformation = 0x10
$zero = [IntPtr]::Zero

function Read-IntegrityLabel([string]$file) {
  $acl = $zero
  $descriptor = $zero
  $result = $native::GetNamedSecurityInfoW($file, $fileObject, $labelInformation, $zero, $zero, $zero, [ref]$acl, [ref]$descriptor)
  if ($result -ne 0) { throw [ComponentModel.Win32Exception]::new($result) }
  try {
    if ($acl -eq $zero) { return '' }
    $length = [Runtime.InteropServices.Marshal]::ReadInt16($acl, 2) -band 0xffff
    $buffer = [byte[]]::new($length)
    [Runtime.InteropServices.Marshal]::Copy($acl, $buffer, 0, $buffer.Length)
    $raw = [Security.AccessControl.RawAcl]::new($buffer, 0)
    $labels = [Security.AccessControl.RawAcl]::new($raw.Revision, $raw.Count)
    foreach ($ace in $raw) {
      if ([int]$ace.AceType -eq 0x11) { $labels.InsertAce($labels.Count, $ace) }
    }
    if ($labels.Count -eq 0) { return '' }
    $bytes = [byte[]]::new($labels.BinaryLength)
    $labels.GetBinaryForm($bytes, 0)
    return [Convert]::ToBase64String($bytes)
  } finally { [void]$native::LocalFree($descriptor) }
}

function Write-IntegrityLabel([string]$file, [string]$label) {
  if ($label.Length -eq 0) {
    $empty = [Security.AccessControl.RawAcl]::new(2, 0)
    $bytes = [byte[]]::new($empty.BinaryLength)
    $empty.GetBinaryForm($bytes, 0)
  } else { $bytes = [Convert]::FromBase64String($label) }
  $result = $native::SetNamedSecurityInfoW($file, $fileObject, $labelInformation, $zero, $zero, $zero, $bytes)
  if ($result -ne 0) { throw [ComponentModel.Win32Exception]::new($result) }
}
$sections = [Security.AccessControl.AccessControlSections]'Access,Owner,Group'
function Read-Metadata($file) {
  $streams = @(Get-Item -LiteralPath $file -Stream '*' | Where-Object { $_.Stream -ne ':$DATA' } | ForEach-Object { $_.Stream })
  $access = [IO.File]::GetAccessControl($file, $sections).GetSecurityDescriptorSddlForm($sections)
  return @{
    access = $access
    rules = Access-Rules $access
    label = Read-IntegrityLabel $file
    streams = $streams
  }
}
`;

type WindowsFileSecurity = { rules: string; label: string };
export type WindowsFileMetadata = WindowsFileSecurity & { access: string; streams: string[] };

const preserveScript = String.raw`
# SetAccessControl can mark an existing file DACL as auto-inherited.
# Keep every access rule and the inheritance protection flag in the comparison.
function Access-Rules($sddl) {
  $descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($sddl)
  $autoInherited = [Security.AccessControl.ControlFlags]::DiscretionaryAclAutoInherited
  $descriptor.SetFlags($descriptor.ControlFlags -band (-bnot $autoInherited))
  return $descriptor.GetSddlForm($sections)
}
function Apply-FileSecurity([string]$file, $security) {
$sidType = [Security.Principal.SecurityIdentifier]
$source = [Security.AccessControl.RawSecurityDescriptor]::new($security.rules)
$target = [IO.File]::GetAccessControl($file, $sections)
if ((Read-IntegrityLabel $file) -cne $security.label) { Write-IntegrityLabel $file $security.label }
$target.SetSecurityDescriptorSddlForm($security.rules, [Security.AccessControl.AccessControlSections]::Access)
if ($target.GetOwner($sidType) -ne $source.Owner) { $target.SetOwner($source.Owner) }
if ($target.GetGroup($sidType) -ne $source.Group) { $target.SetGroup($source.Group) }
[IO.File]::SetAccessControl($file, $target)
$after = Read-Metadata $file
if ($after.rules -cne $security.rules -or $after.label -cne $security.label) { throw 'File permissions differ' }
return $after
}
function Copy-FileSecurity([string[]]$paths) {
$before = Read-Metadata $paths[0]
$after = Apply-FileSecurity $paths[1] $before
if ([IO.File]::GetAccessControl($paths[0], $sections).GetSecurityDescriptorSddlForm($sections) -cne $before.access -or
    (Read-IntegrityLabel $paths[0]) -cne $before.label) {
  throw 'File permissions differ'
}
return @{original = $before; replacement = $after}
}
`;

const workerScript = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
# Use only the modules shipped with Windows PowerShell for this private pipe.
Import-Module ([IO.Path]::Combine($PSHOME, 'Modules/Microsoft.PowerShell.Utility'))
Import-Module ([IO.Path]::Combine($PSHOME, 'Modules/Microsoft.PowerShell.Management'))
$PSModuleAutoLoadingPreference = 'None'
${privateDirectoryScript}
${metadataScript}
${preserveScript}
[Console]::WriteLine('ready')
while ($null -ne ($line = [Console]::ReadLine())) {
  try {
    $request = ConvertFrom-Json -InputObject $line
    $paths = $request.paths
    $result = switch ($request.operation) {
      'stage' { New-PrivateDirectory $paths[0] }
      'read' { Read-Metadata $paths[0] }
      'preserve' { Copy-FileSecurity $paths }
      'apply' { Apply-FileSecurity $paths[0] $request.security }
      'move' { [IO.File]::Move($paths[0], $paths[1]) }
      default { throw 'Unknown file security operation' }
    }
    $reply = @{ok = $true; result = $result}
  } catch { $reply = @{ok = $false; error = $_.Exception.Message} }
  [Console]::WriteLine((ConvertTo-Json -InputObject $reply -Compress -Depth 5))
}
`;

class FileSecurityTimeout extends Error {}
type FileSecurityOperation = "stage" | "read" | "preserve" | "apply" | "move";
const MAX_REPLY_BYTES = 1024 * 1024;

function readWithin(lines: AsyncIterator<string>, milliseconds: number, phase: string) {
  let timer: NodeJS.Timeout;
  return Promise.race([
    lines.next().then(line => {
      if (line.done) throw new Error(`The Windows file security helper exited during ${phase}.`);
      return line.value;
    }),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new FileSecurityTimeout(`Windows file security ${phase} timed out.`)), milliseconds);
    }),
  ]).finally(() => clearTimeout(timer));
}

function launchWorker() {
  const systemRoot = process.env.SystemRoot || "C:/Windows";
  const shell = path.join(systemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
  const encoded = Buffer.from(workerScript, "utf16le").toString("base64");
  const child = spawn(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
    env: { NODE_ENV: process.env.NODE_ENV, SystemRoot: systemRoot, WINDIR: systemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, LOCALAPPDATA: process.env.LOCALAPPDATA,
      PSModulePath: path.join(path.dirname(shell), "Modules") },
    windowsHide: true,
    stdio: ["pipe", "pipe", "ignore"],
  });
  let failure: Error | undefined;
  let stopping = false;
  let replyBytes = 0;
  child.stdout.on("data", (chunk: Buffer | string) => {
    replyBytes += Buffer.byteLength(chunk);
    if (replyBytes > MAX_REPLY_BYTES && !failure) {
      failure = new Error("The Windows file security helper exceeded its response limit.");
      child.kill();
    }
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  child.on("error", error => { failure ??= error; });
  child.stdin.on("error", error => { failure ??= error; child.kill(); });
  const closed = new Promise<void>(resolve => child.once("close", () => { stopping = true; resolve(); }));
  let idleTimer: NodeJS.Timeout | undefined;
  // A retained helper must let a CLI or test exit when it has no outstanding work.
  const pipes = [child.stdin, child.stdout].filter(pipe => pipe instanceof Socket);
  const ready = readWithin(lines, 30_000, "startup").then(line => {
    if (line !== "ready") throw new Error("Invalid handshake from the Windows file security helper.");
  });

  async function stop() {
    clearTimeout(idleTimer);
    if (!stopping) {
      stopping = true;
      child.kill();
    }
    await closed;
  }

  return {
    isStopped: () => stopping,
    async request(operation: FileSecurityOperation, paths: string[], security?: WindowsFileSecurity) {
      clearTimeout(idleTimer);
      child.ref();
      for (const pipe of pipes) pipe.ref();
      try {
        await ready;
        replyBytes = 0;
        child.stdin.write(JSON.stringify({ operation, paths: paths.map(file => path.toNamespacedPath(file)), security }) + "\n");
        const line = await readWithin(lines, 5_000, operation);
        if (failure) throw failure;
        return JSON.parse(line) as { ok: true; result: unknown } | { ok: false; error: string };
      } catch (error) {
        await stop();
        throw error instanceof FileSecurityTimeout ? error : failure ?? error;
      } finally {
        if (!stopping) {
          child.unref();
          for (const pipe of pipes) pipe.unref();
          idleTimer = setTimeout(() => { void stop(); }, 30_000).unref();
        }
      }
    },
  };
}

let worker: ReturnType<typeof launchWorker> | undefined;
let previousRequest: Promise<unknown> = Promise.resolve();

async function run<T>(operation: FileSecurityOperation, paths: string[], security?: WindowsFileSecurity): Promise<T> {
  // Each request owns the reply pipe until it finishes. The deadline starts
  // after the helper is ready and after earlier work has left the pipe.
  const result = previousRequest.then(async () => {
    if (!worker || worker.isStopped()) worker = launchWorker();
    const reply = await worker.request(operation, paths, security);
    if (reply.ok === false) throw new Error(reply.error);
    return reply.result as T;
  });
  previousRequest = result.catch(() => {});
  try { return await result; }
  catch (cause) {
    if (cause instanceof FileSecurityTimeout) {
      throw Object.assign(new ApiError({ code: "TIMEOUT", message: t("server.request.timeout") }), { cause });
    }
    throw Object.assign(new Error("Could not preserve the file's Windows access permissions.", { cause }), { code: "EACCES" });
  }
}

/** Stage contents under a directory whose permissions are restricted at creation. */
export function createPrivateWindowsDirectory(directory: string) {
  return run<void>("stage", [directory]);
}

export function readWindowsFileMetadata(absolute: string) {
  return run<WindowsFileMetadata>("read", [absolute]);
}

/** Verify that the staged file has the original's owner, group, access rules and integrity label. */
export function preserveWindowsFileSecurity(original: string, replacement: string) {
  return run<{ original: WindowsFileMetadata; replacement: WindowsFileMetadata }>("preserve", [original, replacement]);
}

export function restoreWindowsFileSecurity(absolute: string, security: WindowsFileSecurity) {
  return run<WindowsFileMetadata>("apply", [absolute], security);
}

/** A same-directory move can publish a file without recreating its permissions. */
export function moveWindowsFileWithoutReplacement(source: string, destination: string) {
  return run<void>("move", [source, destination]);
}
