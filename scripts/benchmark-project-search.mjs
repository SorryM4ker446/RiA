// Run from the repository root with Node's server-test loader:
// node --import ./tests/helpers/register-typescript.ts scripts/benchmark-project-search.mjs
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { createTestDatabase } from "../tests/helpers/database";

const cleanup = createTestDatabase();
const { db } = await import("@/db");
const { createGrant } = await import("@/lib/local-files/grants");
const { searchProjectFiles, searchProjectFilesInput } = await import("@/lib/project-files/discovery");
const { ProjectSearch } = await import("@/lib/project-files/search");
const { contentHash } = await import("@/lib/project-files/text");

const parent = realpathSync.native(tmpdir());
const root = mkdtempSync(path.join(parent, "ria-search-benchmark-"));
const rounds = Number(process.argv[2] ?? 5);
const literal = "DispatchHold";
const sparse = [], small = [], dense = [];

function fixtures() {
  for (let pkg = 0; pkg < 9; pkg++) {
    const dir = "packages/p" + pkg;
    mkdirSync(path.join(root, dir, "src"), { recursive: true });
    for (let i = 0; i < 600; i++) {
      const name = dir + (i < 120 ? "/src/" : "/") + i + (i % 2 ? ".test.ts" : ".ts");
      const text = "// " + "x".repeat(1000) + "\n" + (i === 0 ? "😀 " + literal : "ready");
      writeFileSync(path.join(root, name), text);
      if (i === 0) sparse.push({ path: name, hash: contentHash(Buffer.from(text)), line: 2, column: 4 });
    }
  }
  mkdirSync(path.join(root, "small"));
  for (let i = 0; i < 8; i++) {
    const name = "small/" + i + ".ts";
    const text = ("😀 " + literal + "\n").repeat(i ? 0 : 200) + "ready";
    writeFileSync(path.join(root, name), text);
    const hash = contentHash(Buffer.from(text));
    if (!i) for (let line = 1; line <= 200; line++) dense.push({ path: name, hash, line, column: 4 });
    small.push({ path: name, hash, line: i ? 1 : 201, column: 1 });
  }
}

// Observe the union of concurrent operations per stage, avoiding a sum of overlapping durations.
let sample;
const proto = ProjectSearch.prototype;
function profile(method, key) {
  const fn = proto[method];
  let pending = 0, start;
  proto[method] = async function (...args) {
    if (!pending++) start = performance.now();
    try {
      const value = await fn.apply(this, args);
      if (method === "read" && value) {
        sample.files++;
        sample.bytes += value.bytes.length;
      }
      return value;
    } finally {
      if (!--pending) sample[key] += performance.now() - start;
    }
  };
}
profile("locate", "identityMs");
profile("read", "readMs");
const walk = proto.walk;
proto.walk = async function* (dir, depth = 0) {
  if (depth) return yield* walk.call(this, dir, depth);
  const iter = walk.call(this, dir);
  try {
    for (;;) {
      const start = performance.now();
      const next = await iter.next();
      sample.walkMs += performance.now() - start;
      if (next.done) break;
      yield next.value;
    }
  } finally { await iter.return(); }
};

const execFile = childProcess.execFile;
childProcess.execFile = function (file, ...args) {
  const start = performance.now();
  const child = execFile(file, ...args);
  if (/^rg(\.exe)?$/.test(path.basename(file))) {
    const current = sample;
    current.rg++;
    const spawned = performance.now();
    current.spawnMs += spawned - start;
    child.once("close", () => { current.rgIoMs += performance.now() - spawned; });
  }
  return child;
};
syncBuiltinESMExports();

async function run(grantId, filters, expected, files) {
  sample = { firstMs: 0, totalMs: 0, walkMs: 0, identityMs: 0, readMs: 0, spawnMs: 0, rgIoMs: 0,
    files: 0, bytes: 0, rg: 0, pages: 0, hits: 0 };
  const results = [];
  const start = performance.now();
  let cursor;
  do {
    const input = searchProjectFilesInput.parse({ grantId, limit: 40, ...(cursor ? { cursor } : filters) });
    const page = await searchProjectFiles(input);
    if (!sample.pages++) sample.firstMs = performance.now() - start;
    assert.equal(page.skipped + page.unavailable, 0);
    results.push(...page.matches);
    cursor = page.nextCursor;
  } while (cursor);
  sample.totalMs = performance.now() - start;
  sample.hits = results.length;
  assert.equal(sample.files, files, "Only open files matching the supplied path filters");
  const sort = (a, b) => a.path.localeCompare(b.path) || a.line - b.line;
  assert.deepEqual(results.map(({ path, hash, line, column }) => ({ path, hash, line, column })).sort(sort), expected.sort(sort));
  return sample;
}

try {
  assert.ok(Number.isSafeInteger(rounds) && rounds > 0 && rounds <= 50);
  fixtures();
  const grant = await createGrant({ path: root });
  const filtered = { directory: "packages", literal, includeGlob: "*/src/**/*.ts", excludeGlob: "**/*.test.ts" };
  const cases = [
    ["small", { directory: "small", literal: "ready" }, small, 8],
    ["dense", { directory: "small", literal }, dense, 8],
    ["sparse", { directory: "packages", literal }, sparse, 5400],
  ];
  // Allow the same benchmark to run against versions predating glob support.
  if (searchProjectFilesInput.safeParse({ ...filtered, grantId: grant.id }).success) {
    cases.push(["filtered", filtered, sparse, 540], ["regex", { ...filtered, literal: "Dispatch[H]old", regex: true }, sparse, 540]);
  }
  for (const [name, ...args] of cases) {
    console.log(name, "first", JSON.stringify(await run(grant.id, ...args)));
    const runs = [];
    for (let i = 0; i < rounds; i++) runs.push(await run(grant.id, ...args));
    const median = Object.fromEntries(Object.keys(sample).map(key => {
      const values = runs.map(row => row[key]).sort((a, b) => a - b);
      return [key, +((values[Math.floor((rounds - 1) / 2)] + values[Math.floor(rounds / 2)]) / 2).toFixed(3)];
    }));
    console.log(name, "median", JSON.stringify(median));
  }
} finally {
  childProcess.execFile = execFile;
  syncBuiltinESMExports();
  await db.$disconnect();
  if (path.dirname(root) !== parent || !path.basename(root).startsWith("ria-search-benchmark-")) throw Error("Unexpected fixture path");
  rmSync(root, { recursive: true, force: true });
  cleanup();
}
