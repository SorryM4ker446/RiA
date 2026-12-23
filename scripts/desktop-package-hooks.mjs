import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { windowsInstallerConfig } from "./windows-installer-config.mjs";
import { join } from "node:path";

export const runtimeCacheDirectories = [join(".next", "cache"), join(".next", "server", "route-cache")];

/**
 * Image caches and scoped response caches are regenerable runtime artifacts.
 * Next.js without a build adapter retains immutable response seeds under
 * server/app and server/pages; those files and their metadata must stay intact.
 * Exclude runtime copies, whose hashed paths can exceed the Windows path budget.
 */
export function dropRuntimeCaches({ buildPath }) {
  for (const directory of runtimeCacheDirectories) {
    rmSync(join(buildPath, "resources", ".desktop-runtime", directory), {
      recursive: true,
      force: true,
    });
  }
}

// Build the same directory guard as Setup, without its installer or elevation code.
export function buildUpdateProbe({ buildPath }) {
  const compiler = join(process.env.SystemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  const source = fileURLToPath(new URL("../installer/", import.meta.url));
  const temp = mkdtempSync(join(tmpdir(), "ria-probe-"));
  try {
    const code = "{" + windowsInstallerConfig.upgradeCode.toUpperCase() + "}";
    const config = join(temp, "SetupBuild.cs");
    writeFileSync(config, 'namespace RiA.Installer { static class SetupBuild { public const string UpgradeCode = "' + code + '"; } }');
    execFileSync(compiler, [
      "/nologo", "/codepage:65001", "/warnaserror+", "/platform:x64", "/optimize+", "/target:exe", "/reference:System.Web.Extensions.dll",
      "/win32manifest:" + join(source, "Setup.manifest"), "/out:" + join(buildPath, "resources", "RiA.UpdateProbe.exe"),
      config, join(source, "UpdateProbe.cs"), join(source, "UpdateLocation.cs"),
    ], { windowsHide: true, stdio: "inherit" });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
