using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

namespace RiA.Installer
{
    // Compiled into both the read-only desktop probe and Setup. The probe is
    // advisory. Setup independently checks the live MSI record on each pass.
    internal sealed class UpdateLocation
    {
        public readonly string Reason;
        public readonly string Registered;
        public readonly string Requested;
        public readonly string Directory;
        public readonly Version Version;
        public readonly string Detail;
        private readonly string identity;

        private UpdateLocation(string reason, InstalledProduct product, string requested, string detail = null,
            string directory = null, string identity = null)
        {
            Reason = reason;
            Registered = product == null ? null : product.Directory;
            Requested = requested;
            Directory = directory;
            Version = product == null ? null : product.Version;
            Detail = detail;
            this.identity = identity;
        }

        public static UpdateLocation Check(string upgradeCode, string requested)
        {
            InstalledProduct product = null;
            try
            {
                product = InstalledProduct.Find(upgradeCode);
                return Inspect(product, requested);
            }
            catch (Exception error)
            {
                return new UpdateLocation("detection-failed", product, requested, error.Message);
            }
        }

        internal static UpdateLocation Inspect(InstalledProduct product, string requested)
        {
            if (product == null) return new UpdateLocation("missing-product", null, requested);
            if (String.IsNullOrWhiteSpace(product.Directory))
                return new UpdateLocation("missing-directory", product, requested);
            var registered = NormalizeLocation(product.Directory);
            var actual = Identity(registered);
            if (actual == null) return new UpdateLocation("invalid-directory", product, requested);
            var expected = Identity(NormalizeLocation(requested));
            if (expected == null) return new UpdateLocation("invalid-request", product, requested);
            if (actual != expected) return new UpdateLocation("mismatch", product, requested);
            // Never pass the application-supplied alias to Windows Installer.
            return new UpdateLocation("ok", product, requested, null, registered, actual);
        }

        internal bool SameTarget(UpdateLocation previous)
        {
            return previous != null && Reason == "ok" && previous.Reason == "ok"
                && String.Equals(Directory, previous.Directory, StringComparison.OrdinalIgnoreCase)
                && identity == previous.identity;
        }

        // Resolve junctions and symbolic links through an open directory handle.
        // A volume GUID rules out network destinations and drive-letter aliases.
        // Compare file IDs rather than lowercased paths on case-sensitive volumes.
        private static string Identity(string path)
        {
            if (path == null || !System.IO.Directory.Exists(path)) return null;
            const uint openExisting = 3, backupSemantics = 0x02000000;
            using (var handle = CreateFile(path, 0, FileShare.ReadWrite | FileShare.Delete, IntPtr.Zero,
                openExisting, backupSemantics, IntPtr.Zero))
            {
                if (handle.IsInvalid) return null;
                const uint volumeNameGuid = 1, driveFixed = 3;
                var target = new StringBuilder(32768);
                uint length = GetFinalPathNameByHandle(handle, target, (uint)target.Capacity, volumeNameGuid);
                if (length == 0 || length >= target.Capacity) return null;
                var name = target.ToString();
                var end = name.IndexOf(@"}\", StringComparison.Ordinal);
                if (!name.StartsWith(@"\\?\Volume{", StringComparison.OrdinalIgnoreCase) ||
                    end < 0 || end + 2 >= name.Length) return null;
                var volume = name.Substring(0, end + 2);
                if (GetDriveType(volume) != driveFixed) return null;
                const int fileIdInfo = 18;
                FileId id;
                if (!GetFileInformationByHandleEx(handle, fileIdInfo, out id, Marshal.SizeOf(typeof(FileId))) ||
                    (id.High == 0 && id.Low == 0)) return null;
                return volume + id.High.ToString("X16") + id.Low.ToString("X16");
            }
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct FileId
        {
            public ulong VolumeSerialNumber, Low, High;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        private static extern SafeFileHandle CreateFile(string path, uint access, FileShare share, IntPtr security,
            uint creation, uint flags, IntPtr template);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        private static extern uint GetFinalPathNameByHandle(SafeFileHandle handle, StringBuilder path, uint capacity, uint flags);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        private static extern uint GetDriveType(string root);
        [DllImport("kernel32.dll", ExactSpelling = true)]
        private static extern bool GetFileInformationByHandleEx(SafeFileHandle handle, int infoClass, out FileId id, int size);

        internal static string NormalizeLocation(string input)
        {
            var path = (input ?? "").Trim();
            if (path.Length < 4 || path[1] != ':' || path[2] != '\\' || !Char.IsLetter(path[0]))
                return null;
            try
            {
                var fullPath = Path.GetFullPath(path).TrimEnd('\\');
                var root = Path.GetPathRoot(fullPath);
                if (root == null || fullPath.Length <= root.Length || File.Exists(fullPath)
                    || new DriveInfo(root).DriveType != DriveType.Fixed)
                    return null;
                return fullPath;
            }
            catch (Exception error)
            {
                if (error is IOException || error is ArgumentException || error is NotSupportedException || error is UnauthorizedAccessException)
                    return null;
                throw;
            }
        }
    }

    internal sealed class InstalledProduct
    {
        private const uint MachineContext = 4;
        public Version Version;
        public string Directory;

        public static InstalledProduct Find(string upgradeCode)
        {
            InstalledProduct installed = null;
            using (var machine = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64))
            {
                for (uint index = 0; ; index++)
                {
                    var productCode = new StringBuilder(39);
                    var result = MsiEnumRelatedProducts(upgradeCode, 0, index, productCode);
                    if (result == 259) return installed;
                    if (result != 0) throw new Win32Exception((int)result);
                    var versionText = new StringBuilder(32);
                    var size = (uint)versionText.Capacity;
                    result = MsiGetProductInfoEx(productCode.ToString(), null, MachineContext, "VersionString", versionText, ref size);
                    if (result == 1605) continue;
                    if (result != 0) throw new Win32Exception((int)result);
                    var version = new Version(versionText.ToString());
                    if (installed != null && installed.Version >= version) continue;
                    using (var key = machine.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\" + productCode + ".msq"))
                        installed = new InstalledProduct { Version = version, Directory = key == null ? null : key.GetValue("InstallPath") as string };
                }
            }
        }

        [DllImport("msi.dll", EntryPoint = "MsiEnumRelatedProductsW", CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern uint MsiEnumRelatedProducts(string upgradeCode, uint reserved, uint index, StringBuilder productCode);
        [DllImport("msi.dll", EntryPoint = "MsiGetProductInfoExW", CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern uint MsiGetProductInfoEx(string productCode, string sid, uint context, string property, StringBuilder value, ref uint length);
    }
}
