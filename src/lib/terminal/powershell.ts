import { spawn } from "node:child_process";
import path from "node:path";
import type { Duplex } from "node:stream";
import type { TerminalShell } from "./shell";

function storePowerShell(file: string) {
  return /[\\/]WindowsApps[\\/]Microsoft\.PowerShell_[^\\/]+$/i.test(path.win32.dirname(file));
}

// Windows may launch unpackaged programs outside a Store host's job.
// Attach live intermediaries so their own children inherit the job even
// when the intermediary exits before the script. Sweep once more at exit.
const storeCleanup = `
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct Entry {
    public uint Size, Usage, Id; public UIntPtr Heap;
    public uint Module, Threads, Parent; public int Priority; public uint Flags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=260)] public string Name;
  }
  [DllImport("kernel32.dll")] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint id);
  [DllImport("kernel32.dll")] static extern bool Process32FirstW(IntPtr snapshot, ref Entry entry);
  [DllImport("kernel32.dll")] static extern bool Process32NextW(IntPtr snapshot, ref Entry entry);
  [DllImport("kernel32.dll")] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool member);
  [DllImport("kernel32.dll")] static extern bool GetProcessHandleCount(IntPtr process, out uint count);
  static void CheckChildren(bool exiting) {
    var until = DateTime.UtcNow;
    var snapshot = CreateToolhelp32Snapshot(2, 0);
    if (snapshot == new IntPtr(-1)) return;
    try {
      using var shell = System.Diagnostics.Process.GetCurrentProcess();
      var entry = new Entry { Size = (uint)Marshal.SizeOf(typeof(Entry)) };
      if (!Process32FirstW(snapshot, ref entry)) return;
      do {
        if (entry.Parent != shell.Id) continue;
        try {
          using var child = System.Diagnostics.Process.GetProcessById((int)entry.Id);
          // Hold the handle through termination and exclude stale parent IDs.
          var handle = child.Handle;
          if (!exiting && (!IsProcessInJob(handle, owner, out bool member) || member)) continue;
          var started = child.StartTime.ToUniversalTime();
          if (started < shell.StartTime.ToUniversalTime() || started > until) continue;
          if (exiting) child.Kill(true);
          else AssignProcessToJobObject(owner, handle);
        } catch (ArgumentException) {} catch (InvalidOperationException) {}
          catch (Win32Exception) {} catch (AggregateException) {}
      } while (Process32NextW(snapshot, ref entry));
    } finally { CloseHandle(snapshot); }
  }
  [DllImport("ucrtbase.dll", CallingConvention=CallingConvention.Cdecl)] static extern IntPtr _get_osfhandle(int fd);
  static void WatchControlPipe() {
    var handle = new Microsoft.Win32.SafeHandles.SafeFileHandle(_get_osfhandle(3), false);
    var pipe = new System.IO.FileStream(handle, System.IO.FileAccess.ReadWrite);
    pipe.WriteByte(1); pipe.Flush();
    if (pipe.ReadByte() != 1) throw new System.IO.IOException("Terminal service disconnected");
    // Starting a native command opens process handles. Avoid enumerating
    // the machine on every tick while a long-lived shell waits for input.
    uint last = 0;
    var gate = new object();
    var tracking = new System.Threading.Timer(_ => {
      if (!System.Threading.Monitor.TryEnter(gate)) return;
      try {
        if (!GetProcessHandleCount(GetCurrentProcess(), out uint count) || count != last) {
          last = count;
          CheckChildren(false);
        }
      } finally { System.Threading.Monitor.Exit(gate); }
    }, null, 100, 100);
    AppDomain.CurrentDomain.ProcessExit += (sender, args) => {
      tracking.Dispose();
      lock (gate) CheckChildren(true);
    };
    var watcher = new System.Threading.Thread(() => {
      try { pipe.ReadByte(); } catch (System.IO.IOException) {}
      Environment.Exit(125);
    });
    watcher.IsBackground = true; watcher.Start();
  }
`;

// A job owns the shell and ordinary descendant processes. Closing its last
// handle (including shell termination) kills the remaining members. This is
// process lifetime management, not a filesystem or network sandbox.
const jobSource = (store: boolean) => `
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
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint id);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  static IntPtr owner;
  ${store ? storeCleanup : ""}
  public static void Attach(uint parentId) {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) throw new Win32Exception();
    var limits = new Limits(); limits.Basic.Flags = 0x2000;
    int length = Marshal.SizeOf(typeof(Limits)); IntPtr data = Marshal.AllocHGlobal(length);
    try {
      Marshal.StructureToPtr(limits, data, false);
      if (!SetInformationJobObject(job, 9, data, (uint)length) || !AssignProcessToJobObject(job, GetCurrentProcess())) {
        int error = Marshal.GetLastWin32Error(); CloseHandle(job); throw new Win32Exception(error);
      }
      owner = job;
      ${store ? "WatchControlPipe();" : `IntPtr parent = OpenProcess(0x100000, false, parentId);
      if (parent == IntPtr.Zero) throw new Win32Exception();
      var watcher = new System.Threading.Thread(() => {
        uint result = WaitForSingleObject(parent, 0xffffffff);
        CloseHandle(parent);
        if (result == 0) Environment.Exit(125);
      });
      watcher.IsBackground = true; watcher.Start();`}
    } finally { Marshal.FreeHGlobal(data); }
  }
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
  const source = jobSource(store);
  return Buffer.from(`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$riaStage = 'startup'
$riaDesktop = $PSVersionTable.PSEdition -eq 'Desktop'
$riaName = if ($riaDesktop) { 'Windows PowerShell' } else { 'PowerShell' }
$riaLabel = $riaName + ' ' + $PSVersionTable.PSVersion.ToString()
try {
  ${check}
  $OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
  [Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
  Add-Type -TypeDefinition @'
${source}
'@
  [RiATerminalJob]::Attach(${process.pid})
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
`, "utf16le").toString("base64");
}

// The Store host uses an extra inherited pipe. It cannot consume a script
// until both sides are ready. EOF then covers stop, timeout and service exit
// without taking over the command's own stdin or bypassing ProcessExit.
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
