import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { compareDeliveryManifests, deliveryManifest, requireDeliveryMatch, type DeliveryGroup } from "../helpers/delivery-manifest";
import { createTempDirectory } from "../helpers/temp-directory";

const inputs = {
  source: ["src", "package.json"], tasks: ["tasks"], checker: ["checks"], observer: ["runner.ts"], build: ["runtime"],
};
const prebuild: DeliveryGroup[] = ["source", "tasks", "checker", "observer"];

function checkout(t: TestContext, eol = "\n") {
  const { root, remove } = createTempDirectory("ria-delivery-input-");
  t.after(remove);
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  for (const path of ["src/nested/code.ts", "package.json", "tasks/input.ts", "checks/verify.ts", "runner.ts"]) write(path, path + eol);
  write("tasks/cases.csv", "a,b\n");
  write("runtime/node_modules/dependency/index.js", "module.exports = 1;\n");
  return { root, write, capture: () => deliveryManifest(root, inputs) };
}

test("checkout line endings compare cleanly while the recorded files retain their exact byte hashes", async t => {
  const baseline = await checkout(t).capture();
  const copy = checkout(t, "\r\n");
  const actual = await copy.capture();
  assert.notEqual(baseline.sha256, actual.sha256);
  assert.notEqual(baseline.groups.checker.sha256, actual.groups.checker.sha256);
  assert.equal(compareDeliveryManifests(baseline, JSON.parse(JSON.stringify(actual))).status, "match");
  assert.deepEqual(await copy.capture(), actual);
  copy.write("tasks/cases.csv", "a,b\r\n");
  copy.write("runtime/node_modules/dependency/index.js", "module.exports = 1;\r\n");
  assert.deepEqual(compareDeliveryManifests(baseline, await copy.capture()), {
    status: "mismatch", differences: ["tasks changed tasks/cases.csv", "build changed runtime/node_modules/dependency/index.js"],
  });
});

test("a withdrawn source left in the isolated tree blocks the run before a paid request", async t => {
  const source = checkout(t), copy = checkout(t);
  const path = "src/nested/withdrawn.ts";
  source.write(path, "obsolete");
  copy.write(path, "obsolete");
  unlinkSync(join(source.root, path));
  const expected = await source.capture(), candidate = await copy.capture();
  let submitted = false;
  assert.throws(() => {
    requireDeliveryMatch(expected, candidate, prebuild);
    submitted = true;
  }, /source added src\/nested\/withdrawn.ts/);
  assert.equal(submitted, false);
  assert.deepEqual(compareDeliveryManifests(candidate, expected).differences, ["source removed " + path]);
  unlinkSync(join(copy.root, path));
  requireDeliveryMatch(expected, await copy.capture(), prebuild);
});

test("an older or damaged record cannot match, and a prebuild comparison still requires all selected inputs", async t => {
  const source = checkout(t), expected = await source.capture();
  const incomplete = await deliveryManifest(source.root, { ...inputs, build: [] });
  requireDeliveryMatch(expected, incomplete, prebuild);
  const missing = await deliveryManifest(source.root, { ...inputs, tasks: ["tasks", "missing.csv"] });
  assert.deepEqual(missing.groups.tasks.missing, ["missing.csv"]);
  const corrupted = structuredClone(expected);
  corrupted.groups.observer.files[0].bytes++;
  for (const record of [null, { version: 0 }, { ...expected, groups: {} }, corrupted, missing, incomplete]) {
    assert.equal(compareDeliveryManifests(record, record).status, "unknown");
    assert.throws(() => requireDeliveryMatch(record, record), /unknown/);
  }
  assert.throws(() => requireDeliveryMatch(expected, missing, prebuild), /unknown/);
  assert.equal(compareDeliveryManifests(expected, expected, []).status, "unknown");
});

test("capture is scoped to selected directories, skips private data and rejects links or paths outside them", async t => {
  const source = checkout(t);
  const before = await source.capture();
  for (const path of ["src/.env.local", "src/.git/index", "src/public/generated-videos/demo.mp4", "unrelated/local.ts"]) source.write(path, "ignored");
  assert.deepEqual(await source.capture(), before);
  for (const path of [".", "..", "src/../../escape", "/absolute", "C:\\absolute", "file:stream"]) {
    await assert.rejects(deliveryManifest(source.root, { ...inputs, source: [path] }), /relative delivery paths/);
  }
  const alias = join(source.root, "src", "outside");
  symlinkSync(join(source.root, "unrelated"), alias, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(source.capture(), /link/);
  await assert.rejects(deliveryManifest(source.root, { ...inputs, source: ["src/outside/local.ts"] }), /links/);
});
