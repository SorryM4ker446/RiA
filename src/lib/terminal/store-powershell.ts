// Packaged pwsh can start programs outside its job. Attaching them after
// launch misses helpers that have already spawned children and exited.
// A packaged host starts the same executable with both policies in effect
// before the worker runs, and retains the only handle to its job.
export const storeSupervisor = String.raw`
  [StructLayout(LayoutKind.Sequential)] struct StartupInfoEx {
    public int Size; public IntPtr Reserved, Desktop, Title;
    public int X, Y, Width, Height, Columns, Rows, Fill, Flags;
    public short Show, Bytes; public IntPtr Extra, Input, Output, Error, Attributes;
  }
  [StructLayout(LayoutKind.Sequential)] struct ProcessInfo {
    public IntPtr Process, Thread; public uint ProcessId, ThreadId;
  }
  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int id);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list, int flags, IntPtr attr, IntPtr value, IntPtr size, IntPtr prev, IntPtr length);
  [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateProcessW(string file, System.Text.StringBuilder command, IntPtr sa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref StartupInfoEx info, out ProcessInfo child);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process, out int code);
  [DllImport("ucrtbase.dll", CallingConvention=CallingConvention.Cdecl)] static extern IntPtr _get_osfhandle(int fd);

  static void Attribute(IntPtr list, int key, IntPtr value, int size) {
    if (!UpdateProcThreadAttribute(list, 0, (IntPtr)key, value, (IntPtr)size, IntPtr.Zero, IntPtr.Zero))
      throw new Win32Exception();
  }

  static IntPtr Launch(IntPtr job, string script) {
    using var host = System.Diagnostics.Process.GetCurrentProcess();
    string file = host.MainModule.FileName;
    string encoded = Convert.ToBase64String(System.Text.Encoding.Unicode.GetBytes(script));
    var command = new System.Text.StringBuilder("\"" + file + "\" -NoLogo -NoProfile -NonInteractive -EncodedCommand " + encoded);
    var si = new StartupInfoEx { Size = Marshal.SizeOf<StartupInfoEx>(), Flags = 0x100,
      Input = GetStdHandle(-10), Output = GetStdHandle(-11), Error = GetStdHandle(-12) };
    IntPtr size = IntPtr.Zero;
    InitializeProcThreadAttributeList(IntPtr.Zero, 3, 0, ref size);
    if (size == IntPtr.Zero) throw new Win32Exception();
    si.Attributes = Marshal.AllocHGlobal(size);
    bool initialized = false;
    IntPtr data = IntPtr.Zero;
    try {
      initialized = InitializeProcThreadAttributeList(si.Attributes, 3, 0, ref size);
      if (!initialized) throw new Win32Exception();
      // Each value must remain valid until the list is destroyed. Only
      // stdio crosses into the worker. The control pipe stays here.
      int width = IntPtr.Size;
      data = Marshal.AllocHGlobal(4 * width + 4);
      Marshal.Copy(new[] { si.Input, si.Output, si.Error, job }, 0, data, 4);
      Marshal.WriteInt32(data, 4 * width, 2); // DESKTOP_APP_BREAKAWAY_DISABLE_PROCESS_TREE
      Attribute(si.Attributes, 0x20002, data, 3 * width); // HANDLE_LIST
      Attribute(si.Attributes, 0x2000d, data + 3 * width, width); // JOB_LIST
      Attribute(si.Attributes, 0x20012, data + 4 * width, 4); // DESKTOP_APP_POLICY
      if (!CreateProcessW(file, command, IntPtr.Zero, IntPtr.Zero, true, 0x08080000,
          IntPtr.Zero, null, ref si, out ProcessInfo child)) throw new Win32Exception();
      CloseHandle(child.Thread);
      return child.Process;
    } finally {
      if (initialized) DeleteProcThreadAttributeList(si.Attributes);
      Marshal.FreeHGlobal(data);
      Marshal.FreeHGlobal(si.Attributes);
    }
  }

  public static int Run(string script) {
    var handle = new Microsoft.Win32.SafeHandles.SafeFileHandle(_get_osfhandle(3), false);
    var pipe = new System.IO.FileStream(handle, System.IO.FileAccess.ReadWrite);
    pipe.WriteByte(1); pipe.Flush();
    if (pipe.ReadByte() != 1) throw new System.IO.IOException("Terminal service disconnected");
    var watcher = new System.Threading.Thread(() => {
      try { pipe.ReadByte(); } catch (System.IO.IOException) {}
      Environment.Exit(125);
    });
    watcher.IsBackground = true; watcher.Start();
    IntPtr job = CreateJob();
    try {
      IntPtr child = Launch(job, script);
      try {
        if (WaitForSingleObject(child, 0xffffffff) != 0 || !GetExitCodeProcess(child, out int code))
          throw new Win32Exception();
        return code;
      } finally { CloseHandle(child); }
    } finally {
      if (!CloseHandle(job)) Console.Error.WriteLine("terminal.cleanup.failed");
    }
  }
`;
