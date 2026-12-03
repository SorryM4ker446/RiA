import assert from "node:assert/strict";
import childProcess, { ChildProcess } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { ApiError } from "@/lib/server/api-error";

test("a Windows file metadata timeout remains distinct from a file access failure", async () => {
  const timedOut = Object.assign(new Error("metadata process timed out"), { code: null, killed: true, signal: "SIGTERM" });
  const refused = Object.assign(new Error("access denied"), { code: 1, killed: false, signal: null });
  let failure: Error = timedOut;
  const originalExecFile = childProcess.execFile;
  // A plain replacement avoids inheriting execFile's native promisify override.
  childProcess.execFile = ((_file: string, _args: string[], _options: unknown, callback: (error: Error) => void) => {
    callback(failure);
    return new ChildProcess();
  }) as typeof childProcess.execFile;
  syncBuiltinESMExports();
  try {
    const { readWindowsFileMetadata } = await import("@/lib/local-files/windows-file-security");
    await assert.rejects(readWindowsFileMetadata("C:/example.txt"), (error: Error) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.cause, timedOut);
      assert.equal(error.code, "TIMEOUT");
      return true;
    });

    failure = refused;
    await assert.rejects(readWindowsFileMetadata("C:/example.txt"), { code: "EACCES", cause: refused });
  } finally {
    childProcess.execFile = originalExecFile;
    syncBuiltinESMExports();
  }
});
