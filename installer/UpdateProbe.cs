using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;

[assembly: DefaultDllImportSearchPaths(DllImportSearchPath.System32)]

namespace RiA.Installer
{
    internal static class UpdateProbe
    {
        private static int Main(string[] args)
        {
            if (args.Length != 1) return 1;
            var result = UpdateLocation.Check(SetupBuild.UpgradeCode, args[0]);
            var report = new JavaScriptSerializer().Serialize(new {
                reason = result.Reason, requested = result.Requested, registered = result.Registered,
                directory = result.Directory, detail = result.Detail,
                version = result.Version == null ? null : result.Version.ToString()
            });
            var bytes = Encoding.UTF8.GetBytes(report);
            using (var output = Console.OpenStandardOutput()) output.Write(bytes, 0, bytes.Length);
            return 0;
        }
    }
}
