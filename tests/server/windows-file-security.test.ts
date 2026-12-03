import assert from "node:assert/strict";
import childProcess, { ChildProcess } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import { ApiError } from "@/lib/server/api-error";

test("a timed-out file security request is not replayed and only that worker is replaced", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const metadata = { access: "sddl", label: "", streams: [] };
  let started!: (stdout: PassThrough) => void;
  const starting = new Promise<PassThrough>(resolve => { started = resolve; });
  let firstRequest!: () => void;
  const sent = new Promise<void>(resolve => { firstRequest = resolve; });
  let workers = 0;
  const operations: string[] = [];
  const originalSpawn = childProcess.spawn;
  childProcess.spawn = (() => {
    const workerNumber = ++workers;
    const child = new ChildProcess();
    const stdout = new PassThrough();
    if (workerNumber === 1) started(stdout);
    else stdout.write("ready\n");
    return Object.assign(child, {
      stdout,
      stdin: new Writable({ write(chunk, _encoding, done) {
        operations.push(JSON.parse(String(chunk)).operation);
        if (workerNumber === 1) firstRequest();
        else if (operations.length === 2) stdout.write('{"ok":false,"error":"access denied"}\n');
        else stdout.write(JSON.stringify({ ok: true, result: metadata }) + "\n");
        done();
      } }),
      kill: () => {
        stdout.end();
        child.emit("close", null, "SIGTERM");
        return true;
      },
    });
  }) as typeof childProcess.spawn;
  syncBuiltinESMExports();
  try {
    const { readWindowsFileMetadata } = await import("@/lib/local-files/windows-file-security");
    const deadline = assert.rejects(readWindowsFileMetadata("C:/example.txt"), (error: Error) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.code, "TIMEOUT");
      return true;
    });
    const stdout = await starting;
    t.mock.timers.tick(6_000);
    assert.deepEqual(operations, []);
    stdout.write("ready\n");
    await sent;
    const denied = assert.rejects(readWindowsFileMetadata("C:/denied.txt"), { code: "EACCES" });
    const next = readWindowsFileMetadata("C:/another.txt");
    t.mock.timers.tick(5_000);
    await deadline;
    await denied;
    assert.deepEqual(await next, metadata);
    assert.deepEqual(operations, ["read", "read", "read"]);
    assert.equal(workers, 2);
  } finally {
    childProcess.spawn = originalSpawn;
    syncBuiltinESMExports();
  }
});
