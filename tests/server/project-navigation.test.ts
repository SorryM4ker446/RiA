import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test, type TestContext } from "node:test";
import threads from "node:worker_threads";
import { createTestDatabase } from "../helpers/database";

const cleanup = createTestDatabase();
const { db } = await import("@/db");
const { createGrant, revokeGrant } = await import("@/lib/local-files/grants");
const { navigateProjectCode: run, navigateProjectCodeInput: schema } = await import("@/lib/project-files/navigation");
const { contentHash } = await import("@/lib/project-files/text");
after(async () => { await db.$disconnect(); cleanup(); });

async function fixture(t: TestContext) {
  const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ria-navigation-")));
  const root = path.join(base, "src");
  mkdirSync(root);
  const { id: grantId } = await createGrant({ path: root });
  t.after(async () => {
    await revokeGrant(grantId);
    if (path.dirname(base) !== realpathSync.native(tmpdir()) || !path.basename(base).startsWith("ria-navigation-")) throw Error("Unexpected directory");
    rmSync(base, { recursive: true, force: true });
  });
  const input = schema.parse({ grantId, path: "app.ts", operation: "diagnostics" });
  const text = "import { value } from './lib';\r\nconst total: number = value;";
  writeFileSync(path.join(root, "app.ts"), text);
  const change = () => writeFileSync(path.join(root, "lib.ts"), "export const value = 42;");
  writeFileSync(path.join(root, "lib.ts"), "export const value = '42';");
  return { base, root, input, change, hash: contentHash(Buffer.from(text)) };
}

test("navigation binds positions and hashes, refreshes after a dependency edit and follows directory instructions", async t => {
  const { root, input, change, hash } = await fixture(t);
  for (const fields of [{ operation: "definition" }, { operation: "references", column: 1 },
    { line: 1 }, { operation: "definition", line: 1, column: 0 }]) {
    assert.equal(schema.safeParse({ ...input, ...fields }).success, false);
  }
  await assert.rejects(run({ ...input, expectedHash: "0000000000000000" }), { code: "CONFLICT" });
  mkdirSync(path.join(root, "pkg"));
  writeFileSync(path.join(root, "pkg/AGENTS.md"), "Keep public names.");
  writeFileSync(path.join(root, "pkg/mod.ts"), "export const answer = 42;");
  assert.match(JSON.stringify((await run({ ...input, path: "pkg/mod.ts" })).instructions), /Keep public names/);
  const first = await run({ ...input, path: path.join(root, "app.ts"), expectedHash: hash });
  assert.equal(first.items[0].code, 2322);
  assert.equal(first.hash, hash);
  change();
  const next = await run(input);
  assert.deepEqual(next.items, []);
  assert.equal(next.hash, first.hash);
  assert.notEqual(next.version, first.version);
});

test("references in inferred projects include JavaScript consumers of TypeScript exports", async t => {
  const { root, input } = await fixture(t);
  writeFileSync(path.join(root, "main.js"), "import { value } from './lib';\nconsole.log(value);");
  const result = await run({ ...input, operation: "references", path: "lib.ts", line: 1, column: 14 });
  assert.ok(result.items.some(item => item.path === "main.js" && item.line === 2));
  assert.ok(result.items.some(item => item.path === "app.ts" && item.line === 2));
});

test("a changed dependency invalidates an in-flight query and revocation blocks delivery", async t => {
  const { input, change } = await fixture(t);
  let checks = 0;
  await assert.rejects(run(input, undefined, async () => {
    if (++checks === 2) change();
  }), { code: "CONFLICT" });
  checks = 0;
  await assert.rejects(run(input, undefined, async () => {
    if (++checks === 3) await revokeGrant(input.grantId);
  }), { code: "FORBIDDEN" });
  await assert.rejects(run(input), { code: "FORBIDDEN" });
});

test("navigation distinguishes unsupported extensions and deep paths from stale results", async t => {
  const { root, input } = await fixture(t);
  const { LOCAL_FILE_LIMITS } = await import("@/lib/local-files/limits");
  const boundary = "dir/".repeat(LOCAL_FILE_LIMITS.depth);
  mkdirSync(path.join(root, boundary, "child"), { recursive: true });
  for (const name of [boundary + "main.ts", boundary + "child/main.ts", "UPPER.TS"]) {
    writeFileSync(path.join(root, name), "export const x: string = 123;");
  }
  const result = await run({ ...input, path: boundary + "main.ts" });
  assert.equal(result.items[0].code, 2322);
  assert.equal(result.partial, true);
  await assert.rejects(run({ ...input, path: boundary + "child/main.ts" }), { code: "PAYLOAD_TOO_LARGE" });
  await assert.rejects(run({ ...input, path: "UPPER.TS" }), { code: "UNSUPPORTED_MEDIA_TYPE" });
});

test("navigation results without directory instructions stay bound to the selected workspace", async t => {
  const { input } = await fixture(t);
  const { prepareStepImages } = await import("@/lib/chat/step-images");
  const { id: chatId } = await db.chat.create({ data: { title: "Navigation", workspaceGrantId: input.grantId } });
  const deliver = () => prepareStepImages([{ role: "user", content: "Check types" }, { role: "tool", content: [
    { type: "tool-result", toolName: "navigateProjectCode", toolCallId: "nav", output: { type: "json",
      value: { grantId: input.grantId, items: [{ message: "private diagnostic" }] } } },
  ] }], { chatId, inputTokens: 4096, supportsImages: false });
  assert.match(JSON.stringify(await deliver()), /private diagnostic/);
  await db.chat.update({ where: { id: chatId }, data: { workspaceGrantId: null } });
  const detached = JSON.stringify(await deliver());
  assert.doesNotMatch(detached, /private diagnostic/);
  assert.match(detached, /workspace changed/);
});

test("navigation skips linked folders and installed packages and refuses outside and unsupported targets", async t => {
  const { base, root, input } = await fixture(t);
  writeFileSync(path.join(base, "external.ts"), "export const outside = 123;");
  symlinkSync(base, path.join(root, "alias"), "junction");
  mkdirSync(path.join(root, "node_modules"));
  writeFileSync(path.join(root, "node_modules/index.ts"), "export const unrelated = 1;");
  writeFileSync(path.join(root, "readme.md"), "Hello");
  for (const name of ["../external.ts", "alias/external.ts", "node_modules/index.ts", "readme.md"]) {
    await assert.rejects(run({ ...input, path: name }));
  }
  const result = await run(input);
  assert.equal(result.partial, true);
  assert.ok(result.items.every(item => item.path === input.path));
});

test("a missing worker fails explicitly, cancellation closes the active worker and releases capacity", async t => {
  const { input, base } = await fixture(t);
  const { Worker } = threads;
  const controller = new AbortController();
  let missing = true, closed = false;
  try {
    threads.Worker = class extends Worker {
      constructor(file: string | URL, options?: threads.WorkerOptions) {
        super(missing ? path.join(base, "missing.cjs") : file, options);
        if (!missing) {
          this.once("online", () => controller.abort());
          this.once("exit", () => { closed = true; });
        }
      }
    };
    syncBuiltinESMExports();
    await assert.rejects(run(input), { code: "SERVICE_UNAVAILABLE" });
    missing = false;
    await assert.rejects(run(input, controller.signal), { name: "AbortError" });
    assert.ok(closed);
  } finally {
    threads.Worker = Worker;
    syncBuiltinESMExports();
  }
  assert.equal((await run(input)).items[0].code, 2322);
});

test("concurrent analysis is bounded and cancelled requests do not occupy later slots", async t => {
  const { input } = await fixture(t);
  const controller = new AbortController();
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const start = () => run(input, controller.signal, () => wait);
  const pending = [start(), start()];
  try {
    await assert.rejects(run(input), { code: "RATE_LIMITED" });
  } finally {
    controller.abort();
    release();
    await Promise.all(pending.map(request => assert.rejects(request, { name: "AbortError" })));
  }
  assert.equal((await run(input)).items[0].code, 2322);
});

test("JavaScript navigation resolves imported declarations and refreshes when types change", async t => {
  const { root, input } = await fixture(t);
  const pkg = path.join(root, "node_modules/lib-demo");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(path.join(pkg, "package.json"), '{"types":"types.d.ts","main":"unsafe.js"}');
  writeFileSync(path.join(pkg, "unsafe.js"), 'throw Error("never run package code")');
  const types = path.join(pkg, "types.d.ts");
  writeFileSync(types, "export declare const value: number;");
  writeFileSync(path.join(root, "main.js"), "import { value } from 'lib-demo';\nvalue.toFixed();");
  const target = { ...input, path: "main.js" };
  const result = await run({ ...target, operation: "definition", line: 2, column: 2 });
  assert.equal(result.items[0]?.path, "node_modules/lib-demo/types.d.ts");
  assert.deepEqual((await run(target)).items, []);
  writeFileSync(types, "export declare const value: string;");
  const next = await run(target);
  assert.notEqual(next.version, result.version);
  assert.ok(next.items.some(i => i.code === 2551 && i.line === 2 && i.message?.includes("toFixed")));
});
