using System;
using System.IO;
using System.Runtime.InteropServices;

[assembly: DefaultDllImportSearchPaths(DllImportSearchPath.System32)]

namespace RiA.Installer
{
    internal static class UpdateLocationTest
    {
        private static UpdateLocation Expect(string registered, string requested, string reason)
        {
            var product = new InstalledProduct { Directory = registered, Version = new Version("1.2.3") };
            var result = UpdateLocation.Inspect(product, requested);
            if (result.Reason != reason || (reason != "ok" && result.Directory != null))
                throw new Exception("Expected " + reason + ", got " + result.Reason + " for " + registered + " / " + requested);
            // .NET expands an 8.3 TEMP path. Keep the registered junction name
            // distinct from its target when comparing the normalized spelling.
            if (reason == "ok" && result.Directory != Path.GetFullPath(registered).TrimEnd('\\'))
                throw new Exception("Setup must use the registered path: " + registered + ", got " + result.Directory);
            return result;
        }

        private static void Main(string[] args)
        {
            var installed = args[0];
            var alias = args[1];
            var other = args[2];
            var file = typeof(UpdateLocationTest).Assembly.Location;
            var root = Path.GetPathRoot(installed);
            var unusedCode = Guid.NewGuid().ToString("B").ToUpperInvariant();
            if (UpdateLocation.Check(unusedCode, installed).Reason != "missing-product")
                throw new Exception("An unknown product must never allow an update.");
            Expect(null, installed, "missing-directory");
            Expect(root, root, "invalid-directory");
            Expect("RiA", installed, "invalid-directory");
            Expect(file, file, "invalid-directory");
            Expect(installed + "-missing", installed, "invalid-directory");
            Expect(installed, root, "invalid-request");
            Expect(installed, file, "invalid-request");
            Expect(installed, "", "invalid-request");
            Expect(installed, other, "mismatch");
            Expect(other, alias, "mismatch");

            var initial = Expect(installed + @"\", alias, "ok");
            Expect(alias, installed, "ok");
            if (!Expect(installed, installed.ToUpperInvariant() + @"\.", "ok").SameTarget(initial))
                throw new Exception("The same target should remain valid after staging.");

            Directory.Move(installed, installed + "-old");
            Directory.CreateDirectory(installed);
            if (Expect(installed, alias, "ok").SameTarget(initial))
                throw new Exception("Setup must detect a directory replaced during staging.");
        }
    }
}
