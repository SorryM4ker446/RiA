import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compileWindowsCSharp } from "./desktop-package-hooks.mjs";

// A development server can be using the previous build while tests prepare
// another. Publish the assembly and digest in one same-volume rename.
if (process.platform === "win32") {
  const dir = fileURLToPath(new URL("../dist/terminal/", import.meta.url));
  const source = fileURLToPath(new URL("./StorePowerShell.cs", import.meta.url));
  mkdirSync(dir, { recursive: true });
  const temp = mkdtempSync(join(dir, "build-"));
  try {
    const dll = join(temp, "RiA.Terminal.dll");
    compileWindowsCSharp(["/platform:anycpu", "/target:library", "/out:" + dll, source]);
    const bytes = readFileSync(dll);
    const file = join(temp, "RiA.Terminal.json");
    writeFileSync(file, JSON.stringify({
      assembly: bytes.toString("base64"), sha256: createHash("sha256").update(bytes).digest("base64"),
    }));
    const target = join(dir, "RiA.Terminal.json");
    try {
      renameSync(file, target);
    } catch (error) {
      if (error.code !== "EPERM") throw error;
      // Windows rename cannot overwrite an open file. ReplaceFile respects
      // the loader's delete sharing and leaves existing readers on the old file.
      const shell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      const replace = "[IO.File]::Replace($env:RIA_NEW_RESOURCE, $env:RIA_RESOURCE, [NullString]::Value)";
      execFileSync(shell, ["-NoProfile", "-NonInteractive", "-Command", replace], {
        env: { ...process.env, RIA_NEW_RESOURCE: file, RIA_RESOURCE: target }, windowsHide: true, stdio: "inherit",
      });
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
