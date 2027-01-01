import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { observeExecutionDependencies } from "../helpers/execution-dependencies";

test("type paths and deferred services prompt review until the policy actually loads an executor", async t => {
  const root = mkdtempSync(join(tmpdir(), "ria-dependencies-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const src = join(root, "src");
  mkdirSync(src);
  writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: {
    moduleResolution: "bundler", paths: { "#project/*": ["./src/*"] },
  } }));
  const modules = {
    runtime: `import { choose } from "./policy"; export const run = () => choose(() => true);`,
    policy: `
      import { createRequire } from "node:module";
      import type { Row } from "./records";
      import { type ToolResolution } from "#project/schema";
      export type Result = ToolResolution & Row;
      const require = createRequire(import.meta.url);
      export const choose = permit => permit();
      export const locate = () => import.meta.resolve("./location");
      export const deferred = () => import("./executor");
      export const lookup = name => import(name);
      export const legacy = () => require("./storage.ts");
    `,
    schema: `export type { ToolResolution } from "./types";`,
    records: `export type Row = import("./database").Row;`,
    database: `export type Row = { id: string };`,
    types: `export type ToolResolution = ReturnType<typeof import("./inspector").inspect>;`,
    inspector: `export const inspect = () => null;`,
    location: `export const service = () => null;`,
    executor: `export const execute = () => null;`,
    storage: `export const read = () => null;`,
    bridge: `export { run } from "./runtime";`,
  };
  for (const [id, contents] of Object.entries(modules)) writeFileSync(join(src, id + ".ts"), contents);
  const observer = observeExecutionDependencies(root);
  t.after(observer.close);
  const check = () => observer.check({ runtime: ["runtime"], harness: ["policy"], services: ["inspector", "database", "executor", "storage", "location"],
    forbiddenLoads: [{ from: ["runtime"], to: ["executor", "inspector"], reason: "Execution crossed a boundary" }] });
  const load = (name: string) => import(pathToFileURL(join(src, name + ".ts")).href);
  assert.equal((await load("runtime")).run(), true);
  const policy = await load("policy");
  await load("inspector"); // An independent consumer does not make a type edge executable.
  const resolved = policy.locate();
  await load("location"); // Resolving a path is still harmless after a different caller loads it.
  assert.equal(policy.locate(), resolved);
  const { review, failures } = check();
  assert.deepEqual(failures, []);
  const notes = review.join("\n");
  assert.match(notes, /policy --import type--> schema --export type--> types --import\(\)\.type--> inspector/);
  assert.match(notes, /policy --import type--> records --import\(\)\.type--> database/);
  assert.match(notes, /policy --import\(\)--> executor/);
  assert.match(notes, /policy --require\(\)--> storage/);
  assert.match(notes, /policy --path resolution--> location/);
  assert.match(notes, /policy --import\(\)--> <computed module>/);

  // For a cached module the resolve hook cannot distinguish another path
  // lookup from a computed import of the same target.
  assert.equal((await policy.lookup("./location")).service(), null);
  assert.match(check().review.join("\n"), /policy --path resolution--> location/);
  await policy.deferred();
  assert.match(check().failures.join("\n"), /Harness loaded.*policy --import\(\)--> executor/);
  assert.match(check().failures.join("\n"), /Execution crossed a boundary: runtime --import--> policy --import\(\)--> executor/);
  policy.legacy();
  assert.match(check().failures.join("\n"), /Harness loaded.*policy --require\(\)--> storage/);
  await policy.lookup("node:sqlite");
  assert.match(check().failures.join("\n"), /Harness loaded.*policy --observed load--> node:sqlite/);
  await policy.lookup("./bridge");
  assert.match(check().failures.join("\n"), /load cycle.*runtime --import--> policy --observed load--> bridge --export--> runtime/);
});
