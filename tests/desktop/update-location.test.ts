import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, symlinkSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { buildUpdateProbe } from "../../scripts/desktop-package-hooks.mjs";
import { probeUpdateLocation } from "../../electron/update-location";
import { createTempDirectory } from "../helpers/temp-directory";

test("Windows update checks resolve aliases, retain the registered destination and reject replaced directories", { skip: process.platform !== "win32" }, () => {
  const { root, remove } = createTempDirectory("ria-update-location-");
  const installed = join(root, "RiA 自定义");
  const alias = join(root, "junction");
  const other = join(root, "other");
  const executable = join(root, "location.exe");
  const compiler = join(process.env.WINDIR!, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  const run = (command: string, args: string[]) => {
    const result = spawnSync(command, args, { encoding: "utf8", windowsHide: true });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stdout + result.stderr);
  };
  try {
    run(compiler, [
      "/nologo", "/codepage:65001", "/warnaserror+", "/platform:x64", "/out:" + executable,
      resolve("installer/UpdateLocation.cs"), resolve("tests/desktop/fixtures/UpdateLocationTest.cs"),
    ]);
    mkdirSync(installed);
    mkdirSync(other);
    symlinkSync(installed, alias, "junction");
    try {
      run(executable, [installed, alias, other]);
    } finally {
      unlinkSync(alias);
    }
  } finally {
    remove();
  }
});

test("the packaged probe reports a rejected location to the desktop without losing Unicode paths", { skip: process.platform !== "win32" }, async () => {
  const { root, remove } = createTempDirectory("ria-probe-");
  try {
    mkdirSync(join(root, "resources"));
    buildUpdateProbe({ buildPath: root });
    const requested = join(root, "不存在 的目录");
    const messages: string[] = [];
    const result = await probeUpdateLocation(join(root, "resources", "RiA.UpdateProbe.exe"), requested, {
      info: () => {}, error: () => {}, warn: message => messages.push(message),
    });
    // This system may or may not have RiA installed. Neither case can authorize a nonexistent folder.
    assert.notEqual(result.reason, "ok");
    assert.deepEqual(messages, ["Update location rejected"]);
  } finally {
    remove();
  }
});
