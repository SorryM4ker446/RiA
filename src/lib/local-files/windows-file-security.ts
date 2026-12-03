import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { t } from "@/lib/locale";
import { ApiError } from "@/lib/server/api-error";

const exec = promisify(execFile);

async function run(script: string, paths: string[]) {
  const systemRoot = process.env.SystemRoot || "C:/Windows";
  const shell = path.join(systemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
  const encoded = Buffer.from(`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$paths = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:RIA_FILE_SECURITY_PATHS)) | ConvertFrom-Json
${script}
`, "utf16le").toString("base64");
  try {
    const { stdout } = await exec(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
      env: { NODE_ENV: process.env.NODE_ENV, SystemRoot: systemRoot, WINDIR: systemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
        // PowerShell's .NET file APIs otherwise impose legacy limits on the staged sibling names.
        RIA_FILE_SECURITY_PATHS: Buffer.from(JSON.stringify(paths.map(file => path.toNamespacedPath(file))), "utf8").toString("base64") },
      windowsHide: true, timeout: 5_000,
    });
    return stdout.trim();
  } catch (cause) {
    const failure = cause as { code?: unknown; killed?: boolean; signal?: string } | undefined;
    // execFile has no external cancellation here. A signal with no exit code
    // after it killed the child is the timeout, not a file access error.
    if (failure?.code === null && failure.killed && failure.signal === "SIGTERM") {
      throw Object.assign(new ApiError({ code: "TIMEOUT", message: t("server.request.timeout") }), { cause });
    }
    throw Object.assign(new Error("Could not preserve the file's Windows access permissions.", { cause }), { code: "EACCES" });
  }
}

/** Stage contents under a directory whose permissions are restricted at creation. */
export function createPrivateWindowsDirectory(directory: string) {
  return run(`
$security = [Security.AccessControl.DirectorySecurity]::new()
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$security.SetSecurityDescriptorSddlForm("D:P(A;OICI;FA;;;$sid)")
if ([IO.Directory]::Exists($paths[0])) { throw 'Staging directory already exists' }
[IO.Directory]::CreateDirectory($paths[0], $security) | Out-Null
$access = [Security.AccessControl.AccessControlSections]::Access
$applied = [IO.Directory]::GetAccessControl($paths[0], $access)
if ($applied.GetSecurityDescriptorSddlForm($access) -cne $security.GetSecurityDescriptorSddlForm($access)) {
  [IO.Directory]::Delete($paths[0])
  throw 'The directory could not be secured'
}
`, [directory]);
}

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
  } finally { $native::LocalFree($descriptor) | Out-Null }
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
  return @{
    access = [IO.File]::GetAccessControl($file, $sections).GetSecurityDescriptorSddlForm($sections)
    label = Read-IntegrityLabel $file
    streams = $streams
  }
}
`;

export type WindowsFileMetadata = { access: string; label: string; streams: string[] };

export async function readWindowsFileMetadata(absolute: string): Promise<WindowsFileMetadata> {
  return JSON.parse(await run(`${metadataScript}
Read-Metadata $paths[0] | ConvertTo-Json -Compress
`, [absolute]));
}

/** Verify that the staged file has the original's owner, group, access rules and integrity label. */
export async function preserveWindowsFileSecurity(original: string, replacement: string): Promise<{ original: WindowsFileMetadata; replacement: WindowsFileMetadata }> {
  return JSON.parse(await run(`${metadataScript}
# SetAccessControl can mark an existing file DACL as auto-inherited.
# Keep every access rule and the inheritance protection flag in the comparison.
function Access-Rules($sddl) {
  $descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($sddl)
  $autoInherited = [Security.AccessControl.ControlFlags]::DiscretionaryAclAutoInherited
  $descriptor.SetFlags($descriptor.ControlFlags -band (-bnot $autoInherited))
  return $descriptor.GetSddlForm($sections)
}
$sidType = [Security.Principal.SecurityIdentifier]
$source = [IO.File]::GetAccessControl($paths[0], $sections)
$target = [IO.File]::GetAccessControl($paths[1], $sections)
$before = Read-Metadata $paths[0]
if ((Read-IntegrityLabel $paths[1]) -cne $before.label) { Write-IntegrityLabel $paths[1] $before.label }
$target.SetSecurityDescriptorSddlForm($before.access, [Security.AccessControl.AccessControlSections]::Access)
if ($target.GetOwner($sidType) -ne $source.GetOwner($sidType)) { $target.SetOwner($source.GetOwner($sidType)) }
if ($target.GetGroup($sidType) -ne $source.GetGroup($sidType)) { $target.SetGroup($source.GetGroup($sidType)) }
[IO.File]::SetAccessControl($paths[1], $target)
$after = Read-Metadata $paths[1]
if ((Access-Rules $after.access) -cne (Access-Rules $before.access) -or $after.label -cne $before.label -or
    [IO.File]::GetAccessControl($paths[0], $sections).GetSecurityDescriptorSddlForm($sections) -cne $before.access -or
    (Read-IntegrityLabel $paths[0]) -cne $before.label) {
  throw 'File permissions differ'
}
@{original = $before; replacement = $after} | ConvertTo-Json -Compress -Depth 4
`, [original, replacement]));
}

/** A same-directory move can publish a file without recreating its permissions. */
export function moveWindowsFileWithoutReplacement(source: string, destination: string) {
  return run("[IO.File]::Move($paths[0], $paths[1])", [source, destination]);
}
