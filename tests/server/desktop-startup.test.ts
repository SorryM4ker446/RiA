import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { register } from "../../src/instrumentation";

test("desktop startup loads document services only when due and isolates a failed import", async t => {
  const previous = process.env;
  process.env = { ...previous, APP_RUNTIME: "desktop", NEXT_RUNTIME: "nodejs", NEXT_PHASE: "phase-development-server" };
  t.after(() => { process.env = previous; });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const errors: unknown[][] = [];
  const report = console.error;
  t.mock.method(console, "error", (...args: unknown[]) => {
    if (String(args[0]).startsWith("documents.")) errors.push(args);
    else report(...args);
  });

  // Only replace direct startup dependencies. No database or document route
  // should be needed to exercise the unattended startup sequence.
  const fixture = "data:text/javascript," + encodeURIComponent(`
    export const calls = [];
    export async function recoverModelAttempts() {}
    export async function pruneTerminalLogs() {}
    export async function pruneCheckpoints() {}
    export function startBackupMaintenance() {}
    export const startScheduler = () => ({ start: () => calls.push("scheduler") });
    export async function resumeDocumentOcr() { calls.push("ocr"); }
    export async function startKnowledgeFolderWatching() { calls.push("folders"); }
  `);
  const entry = new URL("../../src/instrumentation.ts", import.meta.url).href;
  const requested: string[] = [];
  const hook = registerHooks({
    resolve(name, context, nextResolve) {
      if (context.parentURL !== entry || !name.startsWith("@/lib/")) return nextResolve(name, context);
      if (name.startsWith("@/lib/documents/")) requested.push(name);
      if (name === "@/lib/documents/semantic") throw new Error("private path");
      return { url: fixture, shortCircuit: true };
    },
  });
  t.after(() => hook.deregister());
  const { calls } = await import(fixture);
  await register();
  assert.deepEqual(calls, ["scheduler"]);
  assert.deepEqual(requested, []);
  t.mock.timers.tick(5_000);
  await setImmediate();
  assert.deepEqual(errors, [["documents.index.warm.failed"]]);
  assert.deepEqual(requested, ["@/lib/documents/semantic"]);
  t.mock.timers.tick(3_000);
  await setImmediate();
  assert.deepEqual(requested, ["@/lib/documents/semantic", "@/lib/documents/ocr/runner"]);
  assert.deepEqual(calls, ["scheduler", "ocr"]);
  t.mock.timers.tick(2_000);
  await setImmediate();
  assert.deepEqual(requested, ["@/lib/documents/semantic", "@/lib/documents/ocr/runner", "@/lib/documents/folders/sync"]);
  assert.deepEqual(calls, ["scheduler", "ocr", "folders"]);
});
