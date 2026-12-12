import assert from "node:assert/strict";
import { test } from "node:test";
import { planRestoreHunks, planTextRestore } from "@/lib/project-files/restore-hunks";
import { decodeProjectText } from "@/lib/project-files/text";

test("restoring selected changes keeps neighboring edits and uses original line positions", () => {
  const plan = planRestoreHunks("first\nextra\nkeep\nmanual\nend\n", "old\nkeep\noriginal\nend\nlast\n");
  assert.deepEqual(plan.hunks, [
    { id: 0, diff: "@@ -1,3 +1,2 @@\n-first\n-extra\n+old\n keep" },
    { id: 1, diff: "@@ -3,3 +2,3 @@\n keep\n-manual\n+original\n end" },
    { id: 2, diff: "@@ -5,1 +4,2 @@\n end\n+last" },
  ]);
  assert.equal(plan.apply([2, 0]), "old\nkeep\nmanual\nend\nlast\n");
  assert.equal(plan.apply([1]), "first\nextra\nkeep\noriginal\nend\n");
  for (const ids of [[-1], [3], [0, 0], [0.5], [NaN]]) assert.throws(() => plan.apply(ids), RangeError);
});

test("empty files, blank lines and unterminated final lines have distinct previews", () => {
  assert.deepEqual(planRestoreHunks("", "").hunks, []);
  assert.equal(planRestoreHunks("", "\n").hunks[0].diff, "@@ -0,0 +1,1 @@\n+");
  assert.equal(planRestoreHunks("\n", "").hunks[0].diff, "@@ -1,1 +0,0 @@\n-");
  const add = planRestoreHunks("🌿", "🌿\n");
  assert.equal(add.hunks[0].diff, "@@ -1,1 +1,1 @@\n-🌿\n\\ No newline at end of file\n+🌿");
  assert.equal(add.apply([0]), "🌿\n");
  const remove = planRestoreHunks("a\nz\n", "a\nz");
  assert.equal(remove.hunks[0].diff, "@@ -1,2 +1,2 @@\n a\n-z\n+z\n\\ No newline at end of file");
  assert.equal(remove.apply([0]), "a\nz");
});

test("impractical or incomplete previews fail closed even when the changes are far apart", () => {
  const oversized = "x".repeat(2 * 1024 * 1024 + 1);
  assert.throws(() => planRestoreHunks(oversized, oversized), RangeError);
  assert.throws(() => planRestoreHunks("", "\n".repeat(50_001)), RangeError);
  assert.throws(() => planRestoreHunks("z".repeat(60_000), ""), RangeError);
  assert.throws(() => planRestoreHunks("x\n".repeat(600), "y\n".repeat(600)), RangeError);
  assert.throws(() => planRestoreHunks("x\nsame\n".repeat(101), "y\nsame\n".repeat(101)), RangeError);
  const middle = "same\n".repeat(40_000);
  const plan = planRestoreHunks("x\n" + middle + "z", "X\n" + middle + "Z");
  assert.equal(plan.hunks.length, 2);
  assert.equal(plan.apply([1]), "x\n" + middle + "Z");
});

test("terminal diffs support larger complete previews and paired lines without joining unterminated text", () => {
  const plan = (current: string, baseline: string) =>
    planTextRestore(decodeProjectText(Buffer.from(current)), decodeProjectText(Buffer.from(baseline)));
  const large = plan(("x".repeat(60) + "\n").repeat(600), ("y".repeat(60) + "\n").repeat(600));
  assert.ok(large.hunks[0].diff.length > 60_000);
  assert.equal(large.hunks[0].lines?.length, 600);
  assert.equal(plan("x\nsame\n".repeat(120), "y\nsame\n".repeat(120)).hunks.length, 120);
  const extra = plan("here\n", "there\nthen\nlast\n");
  assert.equal(extra.apply([extra.hunks[0].lines![2].id]).toString(), "here\nlast\n");
  const joined = plan("here", "there\nlast\n");
  assert.throws(() => joined.apply([joined.hunks[0].lines![1].id]), RangeError);
  assert.equal(joined.apply([0]).toString(), "there\nlast\n");
  assert.throws(() => plan("x".repeat(145000), "y".repeat(145000)), RangeError);
});

test("mixed line endings preserve unselected bytes and apply replacements with the original file's encoding", () => {
  const before = "手动\r\nkeep\nscript\r\nscript2\nkeep\r\nend";
  const baseline = decodeProjectText(Buffer.from("old\nkeep\r\none\ntwo\r\nthree\nkeep\nend\n"));
  for (const encode of [
    (s: string) => Buffer.from(s),
    (s: string) => Buffer.from("\uFEFF" + s),
    (s: string) => Buffer.from("\uFEFF" + s, "utf16le"),
    (s: string) => Buffer.from("\uFEFF" + s, "utf16le").swap16(),
  ]) {
    const plan = planTextRestore(decodeProjectText(encode(before)), baseline);
    assert.equal(plan.hunks.length, 3);
    for (const { diff } of plan.hunks) assert.ok(!diff.includes("\r"));
    assert.deepEqual(plan.apply([]), encode(before));
    assert.deepEqual(plan.apply([1]), encode("手动\r\nkeep\none\r\ntwo\nthree\nkeep\r\nend"));
    assert.deepEqual(plan.apply([2, 0]), encode("old\r\nkeep\nscript\r\nscript2\nkeep\r\nend\r\n"));
    assert.deepEqual(plan.apply([0, 1, 2]), encode("old\r\nkeep\none\r\ntwo\nthree\nkeep\r\nend\r\n"));
    assert.throws(() => plan.apply([0, 0]), RangeError);
  }
});

test("text comparison ignores CRLF vs LF but distinguishes the final newline and handles inserted lines", () => {
  const plan = (current: string, baseline: string) =>
    planTextRestore(decodeProjectText(Buffer.from(current)), decodeProjectText(Buffer.from(baseline)));
  assert.deepEqual(plan("a\r\nb\nc\r\n", "a\nb\r\nc\n").hunks, []);
  assert.deepEqual(plan("a\r\nb\nc\r\n", "a\nb\nc\n").hunks, []);
  assert.equal(plan("a\nb\n", "a\r\nb\nc\r\n").apply([0]).toString(), "a\nb\nc\n");
  assert.equal(plan("a\r\nb\r\n", "a\nb\r\nc\n").apply([0]).toString(), "a\r\nb\r\nc\r\n");
  assert.equal(plan("a\r\nb\n", "first\na\nmid\nb\nlast\n").apply([0, 1, 2]).toString(), "first\r\na\r\nmid\r\nb\nlast\n");
  assert.equal(plan("a\r\nb\n", "a\nb").apply([0]).toString(), "a\r\nb");
  assert.equal(plan("", "a\r\nb\n").apply([0]).toString(), "a\r\nb\n");
  assert.equal(plan("a", "a\r\n").apply([0]).toString(), "a\r\n");
});

test("a small change between distant edits stays selectable above 512 KiB", () => {
  const middle = "x".repeat(63).concat("\r\n").repeat(25_000);
  const before = Buffer.from("keep\n" + middle + "script\r\n");
  const baseline = Buffer.from("before\n" + middle + "old\n");
  const plan = planTextRestore(decodeProjectText(before), decodeProjectText(baseline));
  assert.equal(plan.hunks.length, 2);
  assert.deepEqual(plan.apply([1]), Buffer.from("keep\n" + middle + "old\r\n"));
});

test("varied edits on repeated lines produce stable previews whose selected changes replay exactly", () => {
  // A seeded generator keeps failures reproducible, including ambiguous line alignments.
  let seed = 423;
  function pick(n: number) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * n);
  }
  const makeText = () => Array.from({ length: pick(28) }, () => ["", "a", "a", "甲", "+", "-", "🪁"][pick(7)] + "\n").join("");
  for (let trial = 0; trial < 300; trial++) {
    const current = makeText(), baseline = makeText();
    const plan = planRestoreHunks(current, baseline);
    assert.deepEqual(plan.hunks, planRestoreHunks(current, baseline).hunks);
    assert.equal(plan.apply([]), current);
    assert.equal(plan.apply(plan.hunks.map(hunk => hunk.id)), baseline);

    // Use just the displayed text and its original line numbers as an independent oracle.
    const selected = plan.hunks.filter(() => pick(2)).reverse();
    const lines = current.split("\n");
    for (const { diff } of selected) {
      const [header, ...body] = diff.split("\n");
      const match = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/.exec(header)!;
      const offset = Number(match[1]) - Number(match[2] !== "0");
      const remove = body.filter(line => line[0] !== "+").map(line => line.slice(1));
      const add = body.filter(line => line[0] !== "-").map(line => line.slice(1));
      assert.equal(remove.length, Number(match[2]));
      assert.equal(add.length, Number(match[4]));
      assert.deepEqual(lines.splice(offset, remove.length, ...add), remove);
    }
    assert.equal(plan.apply(selected.map(hunk => hunk.id)), lines.join("\n"));
  }
});
