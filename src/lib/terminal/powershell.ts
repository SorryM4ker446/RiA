import { spawn } from "node:child_process";
import path from "node:path";
import type { Duplex } from "node:stream";
import type { TerminalShell } from "./shell";
import { storeSupervisor } from "./store-powershell";

function storePowerShell(file: string) {
  return /[\\/]WindowsApps[\\/]Microsoft\.PowerShell_[^\\/]+$/i.test(path.win32.dirname(file));
}

// A cold C# compiler can consume the entire startup check. Ordinary hosts
// only need these fixed Windows calls. Run the same code for discovery and
// commands, before reading any input, with no compiler or profile dependency.
const attachShell = `
  & {
    $name = [Reflection.AssemblyName]::new('RiATerminal')
    $assembly = if ($riaDesktop) { [AppDomain]::CurrentDomain.DefineDynamicAssembly($name, 'Run') }
      else { [Reflection.Emit.AssemblyBuilder]::DefineDynamicAssembly($name, 'Run') }
    $builder = $assembly.DefineDynamicModule('Native').DefineType('RiATerminalJob', 'Public,Abstract,Sealed')
    function Add-JobMethod($name, [type]$result, [type[]]$arguments) {
      $method = $builder.DefinePInvokeMethod($name, 'kernel32.dll', $name, 'Public,Static,PinvokeImpl', 'Standard',
        $result, $arguments, 'Winapi', 'Unicode')
      $method.SetImplementationFlags('PreserveSig')
    }
    Add-JobMethod CreateJobObjectW ([IntPtr]) @([IntPtr], [IntPtr])
    Add-JobMethod SetInformationJobObject ([bool]) @([IntPtr], [int], [byte[]], [uint32])
    Add-JobMethod GetCurrentProcess ([IntPtr]) @()
    Add-JobMethod AssignProcessToJobObject ([bool]) @([IntPtr], [IntPtr])
    Add-JobMethod OpenProcess ([IntPtr]) @([uint32], [bool], [uint32])
    Add-JobMethod WaitForSingleObject ([uint32]) @([IntPtr], [uint32])
    $native = $builder.CreateType()

    # JOBOBJECT_EXTENDED_LIMIT_INFORMATION starts with two 64-bit time
    # limits, then LimitFlags. Set JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE.
    $length = if ([IntPtr]::Size -eq 8) { 144 } else { 112 }
    $limits = [byte[]]::new($length)
    [BitConverter]::GetBytes([uint32]0x2000).CopyTo($limits, 16)
    $job = $native::CreateJobObjectW([IntPtr]::Zero, [IntPtr]::Zero)
    if ($job -eq [IntPtr]::Zero) { throw 'Could not create the terminal job.' }
    if (-not $native::SetInformationJobObject($job, 9, $limits, $length)) { throw 'Could not configure terminal cleanup.' }
    if (-not $native::AssignProcessToJobObject($job, $native::GetCurrentProcess())) { throw 'Could not join the terminal job.' }

    # A background thread has no PowerShell runspace. Bind the parent
    # wait and exit calls directly; both handles live until process exit.
    $parent = $native::OpenProcess(0x100000, $false, ${process.pid})
    if ($parent -eq [IntPtr]::Zero) { throw 'Could not watch the terminal service.' }
    $expr = [Linq.Expressions.Expression]
    $wait = $expr::Call($native.GetMethod('WaitForSingleObject'), $expr::Constant($parent), $expr::Constant([uint32]::MaxValue))
    $exit = $expr::Call([Environment].GetMethod('Exit'), $expr::Constant(125))
    $watcher = [Threading.Thread]::new($expr::Lambda([Threading.ThreadStart], $expr::Block($wait, $exit)).Compile())
    $watcher.IsBackground = $true
    $watcher.Start()
  }
`;

// A job owns the shell and ordinary descendant processes. Closing its last
// handle (including shell termination) kills the remaining members. This is
// process lifetime management, not a filesystem or network sandbox.
const storeJob = `
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class RiATerminalJob {
  [StructLayout(LayoutKind.Sequential)] struct Basic {
    public long ProcessTime, JobTime; public uint Flags;
    public UIntPtr Minimum, Maximum; public uint ActiveProcesses;
    public UIntPtr Affinity; public uint Priority, Scheduling;
  }
  [StructLayout(LayoutKind.Sequential)] struct Counters {
    public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
  }
  [StructLayout(LayoutKind.Sequential)] struct Limits {
    public Basic Basic; public Counters IO;
    public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
  }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr security, string name);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int kind, IntPtr data, uint length);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  static IntPtr CreateJob() {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) throw new Win32Exception();
    var limits = new Limits(); limits.Basic.Flags = 0x2000;
    int length = Marshal.SizeOf(typeof(Limits)); IntPtr data = Marshal.AllocHGlobal(length);
    try {
      Marshal.StructureToPtr(limits, data, false);
      if (!SetInformationJobObject(job, 9, data, (uint)length)) {
        int error = Marshal.GetLastWin32Error(); CloseHandle(job); throw new Win32Exception(error);
      }
      return job;
    } finally { Marshal.FreeHGlobal(data); }
  }
  ${storeSupervisor}
}
`;

export function encodedPowerShellCommand(scriptBytes?: number | "probe", expected?: { version: string; edition: "Desktop" | "Core"; home: string }, store = false) {
  // Keep the installation path out of PowerShell syntax. Check the running
  // process itself before reading even the first byte of the approved script.
  const identity = expected && Buffer.from([expected.version, expected.edition, expected.home].join("\n"), "utf8").toString("base64");
  const check = identity ? `
  $riaActual = ($PSVersionTable.PSVersion.ToString(), $PSVersionTable.PSEdition, $PSHOME) -join [char]10
  $riaExpected = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${identity}'))
  if (-not [string]::Equals($riaActual, $riaExpected, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'PowerShell installation changed. The approved script did not run.'
  }` : "";
  // Read exactly the UTF-8 script frame with no read-ahead. A buffered text
  // reader could consume input intended for a native program the script starts.
  // A candidate must support the same startup and process cleanup as a real
  // command. Discovery has no command input and never touches the workspace.
  const script = scriptBytes === "probe" ? `
  [Console]::WriteLine($PSVersionTable.PSEdition)
  [Console]::WriteLine($PSVersionTable.PSVersion.ToString())
  [Console]::WriteLine($PSHOME)
  exit 0
  ` : scriptBytes === undefined ? "$command = [Console]::In.ReadToEnd()" : `
  $stream = [Console]::OpenStandardInput()
  $bytes = New-Object byte[] ${scriptBytes}
  $offset = 0
  while ($offset -lt $bytes.Length) {
    $count = $stream.Read($bytes, $offset, $bytes.Length - $offset)
    if ($count -le 0) { throw 'Incomplete command' }
    $offset += $count
  }
  $command = [Text.Encoding]::UTF8.GetString($bytes)
  `;
  const startup = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$riaStage = 'startup'
$riaDesktop = $PSVersionTable.PSEdition -eq 'Desktop'
$riaName = if ($riaDesktop) { 'Windows PowerShell' } else { 'PowerShell' }
$riaLabel = $riaName + ' ' + $PSVersionTable.PSVersion.ToString()`;
  const encoding = `
  $OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
  [Console]::InputEncoding = [Text.UTF8Encoding]::new($false)`;
  const worker = `${startup}
try {
  ${check}
  ${encoding}
  ${store ? "" : attachShell}
  ${script}
  $riaStage = 'parse'
  $riaScript = [ScriptBlock]::Create($command)
  $riaStage = 'execute'
  $global:LASTEXITCODE = 0
  # Formatted here, inside the statement: left to the host, a table of objects (Select-Object Name,Length)
  # was still waiting to be written when the script exited, and the command printed nothing.
  & { & $riaScript; $global:RiACommandSucceeded = $? } | Out-Default
  if (-not $global:RiACommandSucceeded) { exit 1 }
  exit $global:LASTEXITCODE
} catch {
  $kind = $_.Exception.GetType().Name
  if ($riaDesktop -and $PSVersionTable.PSVersion.Major -eq 5 -and $PSVersionTable.PSVersion.Minor -eq 1 -and $_.FullyQualifiedErrorId -eq 'NativeCommandError') {
    $kind = 'NativeCommandError: redirected native stderr can stop Windows PowerShell 5.1. Later statements may not have run. Both streams are already captured separately.'
  }
  [Console]::Error.WriteLine(('[{0} / {1} / {2}]' -f $riaLabel, $riaStage, $kind))
  [Console]::Error.WriteLine($_.ToString())
  exit 1
}
`;
  // Encode the fixed worker script once to stay within the Windows command
  // line limit. Only the worker consumes the approved script from stdin.
  const source = store ? `${startup}
try {
  ${encoding}
  Add-Type -TypeDefinition @'
${storeJob}
'@
  $worker = @'
${worker}
'@
  exit [RiATerminalJob]::Run($worker)
} catch {
  $cause = $_.Exception.GetBaseException()
  [Console]::Error.WriteLine(('[{0} / {1} / {2}]' -f $riaLabel, $riaStage, $cause.GetType().Name))
  [Console]::Error.WriteLine($cause.Message)
  exit 1
}
` : worker;
  return Buffer.from(source, "utf16le").toString("base64");
}

// The Store host uses an extra inherited pipe. It cannot consume a script
// until both sides are ready. EOF then covers stop, timeout and service exit
// without taking over the command's own stdin.
export function spawnPowerShell(file: string, options: { cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal; timeout?: number },
  scriptBytes?: number | "probe", expected?: TerminalShell) {
  const store = storePowerShell(file);
  const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand",
    encodedPowerShellCommand(scriptBytes, expected, store)];
  const child = spawn(/* turbopackIgnore: true */ file, args, { ...options, windowsHide: true,
    stdio: store ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"] });
  const control = child.stdio[3] as Duplex | undefined;
  let started = false;
  control?.on("error", () => control.destroy());
  control?.once("data", () => {
    if (!control.writable) return;
    started = true;
    control.write(Buffer.from([1]));
  });
  return { child, stop() {
    if (child.exitCode !== null || child.signalCode !== null) return;
    control?.destroy();
    if (!started) { child.kill(); return; }
    // A blocked runtime might never handle EOF.
    const fallback = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }, 1000);
    child.once("exit", () => clearTimeout(fallback));
  } };
}
