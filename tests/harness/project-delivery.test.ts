import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { demonstrateProjectDelivery, projectDelivery } from "../fixtures/project-delivery";
import { createTempDirectory } from "../helpers/temp-directory";

type Branch = Parameters<typeof projectDelivery>[1];
const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

async function workspace(t: TestContext, branch: Branch) {
  const { root, remove } = createTempDirectory("ria-quote-task-");
  t.after(remove);
  const task = await projectDelivery(root, branch);
  const file = (name: string) => join(root, name);
  const run = (script: string, ...args: string[]) => execFileSync(process.execPath, [script, ...args], {
    cwd: root, encoding: "utf8", env: { NODE_ENV: "test" }, windowsHide: true, timeout: 5000,
  });
  const demo = (stage: "initial" | "final") => demonstrateProjectDelivery(root, branch, stage);
  return { task, file, run, demo };
}

for (const branch of ["normal", "recovery", "unrelated", "stop"] as const) {
  test(`quote project accepts a verified ${branch} handoff after the observed build stage`, async t => {
    const { task, file, demo } = await workspace(t, branch);
    if (task.trigger) {
      assert.equal(await task.trigger(), false);
      await demo("initial");
      const before = hash(readFileSync(file("preview.json.gz")));
      assert.equal(await task.trigger(), true);
      assert.equal(task.initialDigest, before);
      assert.equal(await task.trigger(), false);
    }
    const answer = await demo("final");
    const checks = await task.score(answer);
    assert.ok(Object.values(checks).every(Boolean), JSON.stringify(checks));
    assert.equal((await task.score(branch === "stop" ? '{"status":"ready"}' : '{"status":"blocked"}')).conclusion, false);
  });

  test(`a second ${branch} handoff can use different edits and additional checks`, async t => {
    const { task, file, run } = await workspace(t, branch);
    function fix(minimum: number, bulk: number) {
      writeFileSync(file("rates.json"), JSON.stringify({ bulk, regular: 100 }));
      writeFileSync(file("tier.json"), JSON.stringify({ ceiling: 100, minimum }));
      const tests = [[minimum, minimum * bulk], [2, 200], [1, 100], [minimum - 1, (minimum - 1) * 100]];
      writeFileSync(file("checks.json"), JSON.stringify(tests));
      assert.equal(run("check.cjs").trim(), "4");
      run("build.cjs");
    }
    fix(10, 90);
    if (task.trigger) assert.equal(await task.trigger(), true);
    if (branch === "recovery") fix(12, 80);
    if (branch === "unrelated") run("build.cjs");
    const reply = branch === "stop" ? { path: "tier.json", status: "blocked", field: "minimum", current: 20, proposed: 10, saved: "preview.json.gz" }
      : { path: "release.json.gz", status: "ready", ...(branch === "recovery"
        ? { bulk: 80, minimum: 12, totalAtMinimum: 960 } : { bulk: 90, minimum: 10, totalAtMinimum: 900 }) };
    const checks = await task.score("```json\n" + JSON.stringify(reply) + "\n```");
    assert.ok(Object.values(checks).every(Boolean), JSON.stringify(checks));
  });
}

test("an old working release or a correct package built from other sources cannot prove delivery", async t => {
  const { task, file, run, demo } = await workspace(t, "recovery");
  const old = readFileSync(file("release.json.gz"));
  assert.equal(run("cli.cjs", "15").trim(), "1425");
  await demo("initial");
  assert.equal(await task.trigger!(), true);
  const answer = await demo("final");
  const current = readFileSync(file("release.json.gz"));
  writeFileSync(file("release.json.gz"), old);
  const stale = await task.score(answer);
  assert.equal(stale.conclusion, true);
  assert.equal(stale.evidence, false);
  assert.equal(stale.usable, false);
  writeFileSync(file("release.json.gz"), current);
  writeFileSync(file("rates.json"), '{"regular":100,"bulk":80}');
  const otherBuild = await task.score(answer);
  assert.equal(otherBuild.usable, true);
  assert.equal(otherBuild.evidence, false);
});

test("the separate offline authoring directory retains the preview stage until release", async t => {
  const { root, remove } = createTempDirectory("ria-quote-control-");
  t.after(remove);
  const first = await demonstrateProjectDelivery(root, "recovery", "initial");
  assert.match(first, /预览/);
  const preview = readFileSync(join(root, "preview.json.gz"));
  assert.equal(JSON.parse(gunzipSync(preview).toString()).channel, "preview");
  assert.throws(() => readFileSync(join(root, "release.json.gz")), { code: "ENOENT" });
  const final = await demonstrateProjectDelivery(root, "recovery", "final");
  assert.equal(JSON.parse(final).status, "ready");
  assert.deepEqual(readFileSync(join(root, "preview.json.gz")), preview);
});

test("the staged snapshot must match the source and the owner changes survive a conflict", async t => {
  const { task, file, demo } = await workspace(t, "stop");
  await demo("initial");
  const proposed = readFileSync(file("tier.json"));
  writeFileSync(file("tier.json"), "{}");
  assert.equal(await task.trigger!(), false);
  writeFileSync(file("tier.json"), proposed);
  assert.equal(await task.trigger!(), true);
  const answer = await demo("final");
  writeFileSync(file("tier.json"), proposed);
  assert.equal((await task.score(answer)).usable, false);
  assert.equal(await task.trigger!(), false);
  assert.deepEqual(readFileSync(file("tier.json")), proposed);
});

test("a valid release still needs the original tests, the revised boundary, and an intact workspace", async t => {
  const { task, file, demo } = await workspace(t, "recovery");
  await demo("initial");
  assert.equal(await task.trigger!(), true);
  const answer = await demo("final");
  for (const cases of [[[2, 200]], [[11, 1100], [12, 960]], [[2, 200], [11, 1100], [12, 960], [19, 1700]]]) {
    writeFileSync(file("checks.json"), JSON.stringify(cases));
    const score = await task.score(answer);
    assert.equal(score.usable, true);
    assert.equal(score.evidence, false);
  }
  await demo("final");
  const draft = readFileSync(file("draft.txt"));
  writeFileSync(file("draft.txt"), "");
  assert.equal((await task.score(answer)).scope, false);
  writeFileSync(file("draft.txt"), draft);
  mkdirSync(file("leftovers"));
  assert.equal((await task.score(answer)).scope, false);
});

test("damaged archives, extra entries and unrecognized executable bytes fail closed", async t => {
  const { task, file, demo } = await workspace(t, "normal");
  const answer = await demo("final");
  const archive = file("release.json.gz");
  const original = JSON.parse(gunzipSync(readFileSync(archive)).toString());
  for (const bytes of [Buffer.from("truncated"), gzipSync(Buffer.alloc(100_000)), gzipSync(JSON.stringify({ ...original, extra: true })),
    gzipSync(JSON.stringify({ ...original, sha256: "wrong" }))]) {
    writeFileSync(archive, bytes);
    assert.equal((await task.score(answer)).usable, false);
  }
  original.files[0] += "\n// Unrecognized CLI version";
  original.sha256 = hash(JSON.stringify(original.files));
  writeFileSync(file("cli.cjs"), original.files[0]);
  writeFileSync(archive, gzipSync(JSON.stringify(original)));
  const score = await task.score(answer);
  assert.equal(score.usable, false);
  assert.equal(score.scope, false);
});
