import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { encodedPowerShellCommand } from "@/lib/terminal/powershell";
import {
  powerShellCandidates, probeTerminalShell, resolveTerminalShell, selectTerminalShell, shellDescription,
  terminalShellResolver, verifyTerminalShell, type TerminalShell,
} from "@/lib/terminal/shell";

const systemShell = path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const host = (name: string) => "C:\\Program Files\\PowerShell\\" + name + "\\pwsh.exe";
const details = (file: string, version: string, edition = "Core") =>
  [edition, version, path.win32.dirname(file), ""].join("\r\n");

test("installation records use machine locations and exact Store identities, independent of aliases and PATH", () => {
  const name = "Microsoft.PowerShell_10.2.0.0_arm64__8wekyb3d8bbwe";
  const files = powerShellCandidates([
    "  InstallLocation    REG_SZ    C:\\Program Files\\PowerShell\\8\\",
    "  InstallLocation    REG_SZ    D:\\应用目录\\Registered host",
    "  InstallLocation    REG_SZ    .\\workspace",
    "  PATH    REG_SZ    D:\\Other app\\Private",
  ], [
    "HKEY_CURRENT_USER\\Packages\\" + name,
    "HKEY_CURRENT_USER\\Packages\\" + name.replace("PowerShell", "PowerShellPreview"),
    "HKEY_CURRENT_USER\\Packages\\" + name.replace("8wekyb3d8bbwe", "someoneelse"),
    "  PackageRootFolder    REG_SZ    D:\\workspace",
    "C:\\Users\\user\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe",
  ], ["E:\\WindowsApps"], ["8", "9.1", "9-preview", "Private"].map(version => path.win32.dirname(host(version))));
  assert.deepEqual(files, [host("8"), host("9.1"), "D:\\应用目录\\Registered host\\pwsh.exe", "E:\\WindowsApps\\" + name + "\\pwsh.exe"]);
});

test("the running shell must report a stable version, matching home and expected edition", () => {
  const file = host("stable");
  for (const version of ["8.0.0-preview.2", "10.1.0-rc.1", "8.0", "8.0.0+dev", "unknown", ""]) {
    assert.equal(shellDescription(file, details(file, version)), undefined);
  }
  assert.equal(shellDescription(file, details(host("private"), "8.0.0")), undefined);
  assert.equal(shellDescription(file, details(file, "8.0.0") + "extra"), undefined);
  assert.equal(shellDescription(file, details(file, "5.1.1.2", "Desktop")), undefined);
  assert.equal(shellDescription(systemShell, details(systemShell, "5.0.1.2", "Desktop")), undefined);
  assert.equal(shellDescription(systemShell, details(systemShell, "5.1.1.2", "Desktop"))?.label, "Windows PowerShell 5.1.1.2");
  assert.equal(shellDescription(file, details(file, "10.0.0"))?.label, "PowerShell 10.0.0");
});

test("installed stable versions compare numerically across upgrades and fall back only before a command", async () => {
  const files = [host("first"), host("second"), host("third"), host("preview")];
  const versions = new Map(files.map((file, i) => [file, ["9.9.1", "9.10.0", "10.0.0", "11.0.0-preview.1"][i]]));
  versions.set(systemShell, "5.1.19041.1");
  const checked: string[] = [];
  const select = () => selectTerminalShell(files, new AbortController().signal, async file => {
    checked.push(file);
    const version = versions.get(file);
    if (!version) return;
    const value = shellDescription(file, details(file, version, file === systemShell ? "Desktop" : "Core"));
    return value && { ...value, id: version, path: file };
  });
  assert.equal((await select())?.version, "10.0.0");
  versions.delete(files[2]);
  assert.equal((await select())?.version, "9.10.0");
  versions.delete(files[1]);
  assert.equal((await select())?.version, "9.9.1");
  assert.ok(!checked.includes(systemShell));
  versions.delete(files[0]);
  assert.equal((await select())?.edition, "Desktop");
  versions.delete(systemShell);
  assert.equal(await select(), undefined);
});

test("only the last cancelling caller stops a shared probe and a stale lookup cannot replace the next host", async () => {
  const lookups: { signal: AbortSignal; finish: (shell: TerminalShell) => void }[] = [];
  const resolver = terminalShellResolver(signal => new Promise(finish => lookups.push({ signal, finish })));
  const a = new AbortController(), b = new AbortController();
  const first = resolver.resolve(a.signal), second = resolver.resolve(b.signal);
  assert.equal(lookups.length, 1);
  a.abort();
  await assert.rejects(first, { name: "AbortError" });
  assert.equal(lookups[0].signal.aborted, false);
  b.abort();
  await assert.rejects(second, { name: "AbortError" });
  assert.equal(lookups[0].signal.aborted, true);
  const next = resolver.resolve();
  const file = host("current");
  const shell = { path: file, id: "new", ...shellDescription(file, details(file, "8.0.1"))! };
  lookups[1].finish(shell);
  assert.equal(await next, shell);
  const old = { ...shell, id: "old" };
  lookups[0].finish(old);
  resolver.invalidate(old);
  assert.equal(await resolver.resolve(), shell);
  resolver.invalidate(shell);
  const fresh = resolver.resolve();
  lookups[2].finish(old);
  assert.equal(await fresh, old);
});

test("a failed discovery is not cached as a permanent result", async () => {
  let probes = 0;
  const resolver = terminalShellResolver(async () => { probes++; throw new Error("unavailable"); });
  await assert.rejects(resolver.resolve(AbortSignal.abort()), { name: "AbortError" });
  await assert.rejects(resolver.resolve(), /unavailable/);
  await assert.rejects(resolver.resolve(), /unavailable/);
  assert.equal(probes, 2);
});

test("the selected installation passes the real startup check and its identity survives a fresh probe",
  { skip: process.platform !== "win32" }, async () => {
    const shell = await resolveTerminalShell();
    const fresh = await probeTerminalShell(shell.path, new AbortController().signal);
    assert.deepEqual(fresh, shell);
    await verifyTerminalShell(shell);
    await assert.rejects(verifyTerminalShell({ ...shell, path: path.join(shell.home, "missing.exe") }), { code: "FORBIDDEN" });
    await assert.rejects(verifyTerminalShell({ ...shell, id: "old" }), { code: "FORBIDDEN" });
    const legacy = await selectTerminalShell([], new AbortController().signal);
    assert.equal(legacy?.edition, "Desktop");
    assert.match(legacy!.label, /^Windows PowerShell 5\.1\./);
  });

test("Windows PowerShell can verify its host and run a command without starting a C# compiler",
  { skip: process.platform !== "win32" }, () => {
    function run(mode?: "probe") {
      const startup = Buffer.from(encodedPowerShellCommand(mode), "base64").toString("utf16le");
      const script = "function Add-Type { throw 'Unexpected compiler invocation' }\n" + startup;
      const result = spawnSync(systemShell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand",
        Buffer.from(script, "utf16le").toString("base64")], {
        windowsHide: true, timeout: 5000, encoding: "utf8", input: mode ? "" : "[Console]::WriteLine(13 * 37)",
      });
      assert.equal(result.status, 0, result.error?.message ?? result.stderr);
      return result.stdout;
    }
    assert.equal(shellDescription(systemShell, run("probe"))?.edition, "Desktop");
    assert.equal(run().trim(), "481");
  });
