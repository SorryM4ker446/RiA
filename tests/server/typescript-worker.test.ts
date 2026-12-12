import assert from "node:assert/strict";
import { test } from "node:test";
import { Worker } from "node:worker_threads";

type Result = {
  items: { path: string; line: number; column: number; endLine: number; endColumn: number;
    code?: number; severity?: string; message?: string }[];
  partial: boolean;
  truncated: boolean;
  config: string | null;
};

function query(files: Record<string, string>, path: string, operation: string, line?: number, column?: number) {
  return new Promise<Result>((resolve, reject) => {
    const worker = new Worker(new URL("../../src/lib/project-files/typescript-worker.cjs", import.meta.url), {
      workerData: { files, path, operation, line, column }, execArgv: [],
    });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", code => reject(new Error("No language service response, exit code " + code)));
  });
}

test("TypeScript follows a re-export and multiple renames across packages using each consumer's own aliases", async () => {
  const config = JSON.stringify({ extends: "../tsconfig.base.json" });
  const files = {
    "tsconfig.base.json": JSON.stringify({ compilerOptions: { target: "es2022", paths: { "@shared/*": ["./shared/*"] } } }),
    "shared/tsconfig.json": "{}",
    "shared/amount.ts": "export const amount = 1;",
    "shared/barrel.ts": 'export {amount as total} from "./amount";',
    "a/tsconfig.json": config,
    "a/use.ts": 'import {total as x} from "@shared/barrel";\nconsole.log(x);',
    "b/tsconfig.json": config,
    "b/use.ts": 'import {amount} from "@shared/amount";\nconsole.log(amount);',
    "c/tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@shared/*": ["./*"] } } }),
    "c/amount.ts": "export const amount = 5;",
    "c/use.ts": 'import {amount} from "@shared/amount";\nconsole.log(amount);',
  };
  const definition = await query(files, "a/use.ts", "definition", 2, 13);
  assert.equal(definition.config, "a/tsconfig.json");
  assert.deepEqual(definition.items, [{ path: "shared/amount.ts", line: 1, column: 14, endLine: 1, endColumn: 20 }]);
  const refs = await query(files, "a/use.ts", "references", 2, 13);
  assert.equal(refs.partial, false);
  assert.deepEqual([...new Set(refs.items.map(item => item.path))].sort(),
    ["a/use.ts", "b/use.ts", "shared/amount.ts", "shared/barrel.ts"]);
  assert.equal(new Set(refs.items.map(item => JSON.stringify(item))).size, refs.items.length);
  assert.ok(refs.items.some(item => item.path === "b/use.ts" && item.line === 2 && item.column === 13));
});

test("a renamed import finds the declaration and other consumers in the same project", async () => {
  const files = {
    "lib.ts": "export const value = 1;",
    "app.ts": 'import { value as total } from "./lib";\ntotal;',
    "other.ts": 'import { value } from "./lib";\nvalue;',
    "independent.ts": "export const value = 2;",
  };
  const result = await query(files, "app.ts", "references", 2, 1);
  assert.deepEqual([...new Set(result.items.map(item => item.path))].sort(), ["app.ts", "lib.ts", "other.ts"]);
  assert.ok(result.items.some(item => item.path === "other.ts" && item.line === 2));
  assert.equal(result.partial, false);
});

test("skipped type checks and missing declarations never imply a complete analysis", async () => {
  const disabled = await query({ "a.ts": "// @ts-nocheck\nconst issue: string = 42;" }, "a.ts", "diagnostics");
  assert.equal(disabled.partial, true);
  const declaration = await query({ "a.d.ts": "declare const value: MissingType;",
    "tsconfig.json": '{"compilerOptions":{"skipLibCheck":true}}' }, "a.d.ts", "diagnostics");
  assert.equal(declaration.partial, true);
  const missing = await query({ "a.ts": '/// <reference types="missing" />\nconst x = 1;' }, "a.ts", "definition", 2, 7);
  assert.equal(missing.partial, true);
});

test("diagnostics only check the target, include syntax and type errors, and use the current dependency snapshot", async () => {
  const files = {
    "main.ts": 'import {total} from "./types";\nconst out: number = total;\nconsole.log([out].map(n => n + 1));',
    "types.ts": 'export const total = "1";\nconst other: string = 1;',
  };
  const result = await query(files, "main.ts", "diagnostics");
  assert.equal(result.config, null);
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].path, "main.ts");
  assert.equal(result.items[0].code, 2322);
  assert.equal(result.items[0].severity, "error");
  assert.equal(result.items[0].line, 2);
  files["types.ts"] = "export const total = 1;";
  assert.deepEqual((await query(files, "main.ts", "diagnostics")).items, []);
  files["main.ts"] += "\nconst value = ;";
  assert.ok((await query(files, "main.ts", "diagnostics")).items.some(item => item.code === 1109 && item.line === 4));
});

test("positions use one-based UTF-16 columns and reject split surrogate pairs and overflow", async () => {
  const files = { "a.ts": 'const a = 1;\r\n"😀"; a' };
  const def = await query(files, "a.ts", "definition", 2, 7);
  assert.deepEqual(def.items, [{ path: "a.ts", line: 1, column: 7, endLine: 1, endColumn: 8 }]);
  for (const [line, column] of [[2, 3], [2, 8], [3, 1]]) {
    assert.deepEqual(await query(files, "a.ts", "definition", line, column), { error: "position" });
  }
});

test("the compiler sees no ambient disk paths, reports missing dependencies and refuses broken configs", async () => {
  const diskFile = process.cwd().replaceAll("\\", "/") + "/src/lib/project-files/text";
  const files = { "a.ts": 'import {lineAt} from "' + diskFile + '";\nlineAt([0], 1);' };
  const result = await query(files, "a.ts", "diagnostics");
  assert.equal(result.partial, true);
  assert.ok(result.items.some(item => item.code === 2307));
  const incomplete = await query({ "a.ts": "export const n = 1;",
    "tsconfig.json": '{"compilerOptions":{"types":["node"]}}' }, "a.ts", "diagnostics");
  assert.equal(incomplete.partial, true);
  assert.deepEqual(incomplete.items, []);
  assert.deepEqual(await query({ ...files, "tsconfig.json": '{"extends":"./missing.json"}' }, "a.ts", "diagnostics"),
    { error: "config" });
});

test("reference and diagnostic reports are bounded and indicate when more entries exist", async () => {
  const refs = await query({ "a.ts": "const id = 1;\n" + "id;\n".repeat(100) }, "a.ts", "references", 1, 7);
  assert.equal(refs.items.length, 80);
  assert.equal(refs.truncated, true);
  const diagnostics = await query({ "a.ts": Array.from({ length: 100 }, (_, i) => "missing" + i + "x".repeat(550) + ";").join("\n") },
    "a.ts", "diagnostics");
  assert.equal(diagnostics.items.length, 80);
  assert.equal(diagnostics.truncated, true);
  assert.ok(diagnostics.items.every(item => item.message!.length <= 500));
});
