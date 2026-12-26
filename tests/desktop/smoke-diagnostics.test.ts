import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import { printDesktopSmokeDiagnostics } from "../../scripts/smoke-desktop-diagnostics.mjs";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function smokeFixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "ria-smoke-diagnostics-"));
  t.after(() => {
    if (resolve(dirname(root)) !== resolve(tmpdir())) throw new Error("Unexpected test directory");
    rmSync(root, { recursive: true, force: true });
  });
  for (const folder of ["scripts", "tests/helpers", "electron-dist"]) {
    mkdirSync(join(root, folder), { recursive: true });
  }
  writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module", version: "0.1.2" }));
  for (const script of ["smoke-desktop.mjs", "smoke-desktop-diagnostics.mjs"]) {
    copyFileSync(join(repositoryRoot, "scripts", script), join(root, "scripts", script));
  }
  writeFileSync(join(root, "scripts", "resolve-installed-electron.mjs"), "export const resolveInstalledElectron = () => process.execPath;");
  writeFileSync(join(root, "tests", "helpers", "document-fixtures.ts"), "export const textPdf = () => Buffer.from('fixture'); export const wordTableDocument = async () => Buffer.from('fixture'); export const scannedPdf = async () => Buffer.from('fixture');");
  const run = (...flags: string[]) => spawnSync(process.execPath, [join(root, "scripts", "smoke-desktop.mjs"), ...flags], {
    cwd: repositoryRoot, encoding: "utf8", windowsHide: true, timeout: 10_000,
  });
  return { root, run };
}

test("desktop smoke checks the runtime selected for the launch", t => {
  const { root, run } = smokeFixture(t);
  writeFileSync(join(root, "electron-dist", "main.js"), `
    import { mkdirSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    if (process.env.DESKTOP_FORCE_PACKAGED !== '0' || process.env.DESKTOP_RUNTIME_DIR) process.exit(2);
    const logs = join(process.env.DESKTOP_DATA_DIR, 'logs');
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, 'desktop.log'), 'Desktop Electron smoke test passed');
  `);
  const dev = run("--development");
  assert.ifError(dev.error);
  assert.equal(dev.status, 0, dev.stderr);
  assert.match(dev.stdout, /Electron desktop smoke test passed/);
  const standalone = run();
  assert.equal(standalone.status, 1);
  assert.match(standalone.stderr, /desktop:build/);
  mkdirSync(join(root, ".desktop-runtime"));
  writeFileSync(join(root, ".desktop-runtime", "server.js"), "");
  const packaged = run("--packaged");
  assert.equal(packaged.status, 1);
  assert.match(packaged.stderr, /RiA-win32-x64[\\/]resources[\\/]\.desktop-runtime[\\/]server\.js/);
  const conflict = run("--packaged", "--development");
  assert.equal(conflict.status, 1);
  assert.match(conflict.stderr, /Choose either/);
});

test("a failed desktop child prints its application error and retains failure evidence", t => {
  const { root, run } = smokeFixture(t);
  mkdirSync(join(root, ".desktop-runtime"));
  writeFileSync(join(root, ".desktop-runtime", "server.js"), "");
  writeFileSync(join(root, "electron-dist", "main.js"), `
    import { mkdirSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    if (!process.argv.includes('--user-data-dir=' + process.env.DESKTOP_USER_DATA_DIR)) {
      throw new Error('Smoke profile missing at process startup');
    }
    const logs = join(process.env.DESKTOP_USER_DATA_DIR, 'data', 'logs');
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, 'desktop.log'), '[ERROR] Renderer bridge regression fixture');
    process.exit(1);
  `);
  const result = run();
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Renderer bridge regression fixture/);
  const runs = readdirSync(join(root, ".desktop-data", "test"));
  assert.equal(runs.length, 1);
  assert.match(readFileSync(join(root, ".desktop-data", "test", runs[0], "data", "logs", "desktop.log"), "utf8"), /Renderer bridge/);
});

test("desktop failure output is bounded and excludes private profile files", () => {
  const root = mkdtempSync(join(tmpdir(), "ria-smoke-log-tail-"));
  try {
    mkdirSync(join(root, "data", "logs"), { recursive: true });
    writeFileSync(join(root, "data", "logs", "desktop.log"), "old line\n".repeat(10_000) + "[ERROR] final failure");
    writeFileSync(join(root, "data", "settings.json"), "private-profile-fixture");
    const output: string[] = [];
    printDesktopSmokeDiagnostics(root, line => output.push(line));
    assert.match(output.join("\n"), /final failure/);
    assert.ok(Buffer.byteLength(output.join("\n")) < 33 * 1024);
    assert.ok(!output.join("\n").includes("private-profile-fixture"));
    printDesktopSmokeDiagnostics(join(root, "missing"), line => output.push(line));
    assert.match(output.at(-1)!, /log unavailable/);
  } finally {
    if (resolve(dirname(root)) !== resolve(tmpdir())) throw new Error("Unexpected test directory");
    rmSync(root, { recursive: true, force: true });
  }
});
