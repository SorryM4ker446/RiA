import assert from "node:assert/strict";
import { test } from "node:test";
import { analyzeReport } from "@/lib/agents/report-analysis";
import { analyzeReportInput, type ReportAnalysisInput } from "@/tools/definitions/analyze-report";

function analyze(text: string, query: Omit<ReportAnalysisInput, "id">, signal?: AbortSignal) {
  return analyzeReport(text, analyzeReportInput.parse({ id: "archive", ...query }), signal);
}

test("record filters require all literals on one line, apply every exclusion and count a row once", async () => {
  const text = [
    "LOT [+] green A.B A.B", "lot [+] green", "lot [+] a.b", "lot [+] green axb",
    "lot [+] a.b green void", "lot [+] a.b green DRAFT", "other green a.b",
    "  ", "", "Lot [+] a.b GREEN",
  ].join("\r\n");
  const checked = await analyze(text, {
    operation: "count", records: "lot [+]", where: ["green", "A.B"], exclude: ["draft", "VOID"], verify: "2",
  });
  assert.equal(checked.answer, "2");
  assert.equal(checked.verification?.matches, true);
  assert.equal((await analyze(text, { operation: "count" })).answer, "8");
  assert.equal((await analyze(text, { operation: "count", where: ["unlisted"] })).answer, "0");
  assert.equal((await analyze("Alpha\nAlpha\nalpha\n\n", { operation: "distinct" })).answer, "2");
});

test("sum extracts a single labelled field per selected record and preserves decimal precision", async () => {
  const lines = [
    "Item 9 | cost 9007199254740993.01 | tax 300",
    "Item 1 | cost 1000 | cancelled",
    "Item 2 | cost -0.02 | tax 1",
    "Item 3 | cost +0.001 | tax 2",
  ].join("\r\n");
  const summed = await analyze(lines, { operation: "sum", records: "Item", exclude: ["cancelled"],
    extract: "cost [+-]?[0-9.]+", verify: "9007199254740992.991" });
  assert.equal(summed.answer, "9007199254740992.991");
  assert.equal(summed.verification?.matches, true);
  assert.ok("scope" in summed);
  assert.equal(summed.scope.qualifyingLines, 3);
  for (const [text, expected] of [["1.30\n-1.3", "0"], ["量：0.1\n量：0.2", "0.3"], ["-8.1\n-0.02", "-8.12"]]) {
    assert.equal((await analyze(text, { operation: "sum" })).answer, expected);
  }
});

test("a numeric field with a trailing unit must be complete and consistent across the selection", async () => {
  const query = { operation: "sum" as const, extract: "[+-]?[0-9.]+ \\p{L}+" };
  const result = await analyze("red | 1.50 kg\nblue | -0.25 kg", query);
  assert.equal(result.answer, "1.25");
  assert.ok("scope" in result && "unit" in result.scope);
  assert.equal(result.scope.unit, "kg");
  for (const text of ["4 m\n8 cm", "8 min\n6", "3 kWh\n4 KWh", "3 g\n4 g2", "7 d\n+5 d-3 d"]) {
    assert.equal((await analyze(text, query)).answer, null, text);
  }
  assert.equal((await analyze("6 min", { operation: "sum", extract: "\\d+" })).answer, null);
});

test("missing record markers and ambiguous sections report which literal needs revision", async () => {
  const text = "start\nlog north\nlog south\nend";
  const query = { operation: "count" as const, where: ["north"] };
  const invalid = await analyze(text, { ...query, records: "absent" });
  assert.equal(invalid.answer, null);
  assert.match(invalid.note, /Omit records/);
  const repeated = await analyze(text, { ...query, after: "log" });
  assert.equal(repeated.answer, null);
  assert.match(repeated.note, /after and before/);
  assert.equal((await analyze(text, query)).answer, "1");
});

test("a partial field, ambiguous notation or a row without a value cannot verify a sum", async () => {
  for (const text of ["2\nmissing", "1 234", "1,200", "2.1e4", "0xFF", "−5", "- 5", "(5)", "5-", "１2", "1–8", "5%", ""]) {
    const result = await analyze(text, { operation: "sum", verify: "5" });
    assert.equal(result.answer, null, text);
    assert.equal(result.verification?.matches, false);
  }
  for (const [text, extract] of [["4\n5 6\nmissing", "\\d+"], ["label -5", "\\d+"], ["1e6", "e6"],
    ["rate=2-5", "rate=2"], ["count: 1\u202f234", "1"], ["rate=1.7", "rate=1"], ["-0.7", "7"]]) {
    assert.equal((await analyze(text, { operation: "sum", extract })).answer, null, text);
  }
});

test("long neighbor evidence stays on the matching text and locates separated terms", async () => {
  const preceding = "entry " + "🪴".repeat(450) + "open " + "x".repeat(340) + "remote";
  const following = "entry " + "x".repeat(850) + "confirmed";
  const result = await analyze([preceding, "entry chosen", following].join("\n"), {
    operation: "select", records: "entry", previous: ["remote", "open"], next: ["confirmed"], where: ["chosen"],
  });
  assert.ok("examples" in result);
  const { previous, next } = result.examples[0];
  assert.ok(previous && next && "matchColumns" in previous);
  assert.deepEqual(previous.matchColumns, [preceding.indexOf("remote") + 1, preceding.indexOf("open") + 1]);
  assert.match(previous.text, /open/);
  assert.match(next.text, /confirmed/);
  assert.equal(next.text, following.slice(next.start, next.start + next.text.length));
});

test("source boundaries must be unique and ordered, with both endpoints excluded", async () => {
  const text = ["entry old", "entry OPEN", "entry mid", "entry close", "entry new"].join("\n");
  const query = { operation: "count", records: "entry", after: "open", before: "CLOSE" } as const;
  assert.equal((await analyze(text, query)).answer, "1");
  for (const scope of [{ after: "missing" }, { before: "entry" }, { after: "new" }, { after: "CLOSE" }]) {
    const result = await analyze(text, { ...query, ...scope, verify: "0" });
    assert.equal(result.answer, null);
    assert.equal(result.verification?.matches, false);
  }
});

test("case-insensitive filters match final and medial sigma consistently across record roles", async () => {
  const text = "start ΟΣ\nleft ΟΣ\ntarget ΟΣ\nright ΟΣ\nend ΟΣ";
  const query = {
    operation: "count" as const, records: "σ", after: "start οσ", before: "end οσ",
    previous: ["left οσ"], where: ["target οσ"], next: ["right οσ"],
  };
  assert.equal((await analyze(text, query)).answer, "1");
  assert.equal((await analyze(text, { ...query, exclude: ["σ"] })).answer, "0");
});

test("neighbors are adjacent source records before filtering, including excluded records", async () => {
  const text = [
    "tick 1: ready left", "tick 2: discarded", "tick 3: send", "tick 4: saved",
    "tick 5: ready left", "free commentary", "tick 6: send", "tick 7: saved",
    "tick 8: ready right", "tick 9: send", "tick 10: saved",
    "tick 11: ready left", "tick 12: send", "tick 13: lost", "tick 14: saved",
  ].join("\n");
  const selected = await analyze(text, {
    operation: "select", records: "tick", where: ["send"], exclude: ["discarded"],
    previous: ["READY", "left"], next: ["saved"], verify: "tick 3: send",
  });
  assert.equal(selected.answer, "tick 6: send");
  assert.equal(selected.verification?.matches, false);
  assert.ok("examples" in selected);
  const [entry] = selected.examples;
  assert.deepEqual([entry.previous?.line, entry.line, entry.next?.line], [5, 7, 8]);
});

test("an ordinal ranks only qualifying values within the requested range in source order", async () => {
  const text = "ref=20\nBEGIN\nref=81 ref=56\nref=02 cancelled\nref=19\nEND\nref=36";
  const query = { operation: "select" as const, records: "ref=", after: "begin", before: "end",
    exclude: ["cancelled"], extract: "ref=[0-9]+" };
  const second = await analyze(text, { ...query, nth: 2 });
  assert.equal(second.answer, "ref=56");
  assert.ok("scope" in second && "examples" in second);
  assert.deepEqual(second.scope, { afterLine: 2, beforeLine: 6, records: 3, qualifyingLines: 2, values: 3 });
  assert.deepEqual(second.examples.map(row => [row.line, row.column, row.value]), [[3, 8, "ref=56"]]);
  assert.equal((await analyze(text, { ...query, nth: -1 })).answer, "ref=19");
  assert.equal((await analyze(text, query)).answer, null);
  assert.equal((await analyze(text, { ...query, nth: 4 })).answer, null);
  assert.equal((await analyze(text, { ...query, nth: -4 })).answer, null);
  assert.equal((await analyze(text, { ...query, where: ["unknown"] })).answer, null);
});

test("whole extracted values preserve Unicode, case, and repeated occurrences within a record", async () => {
  const text = "keys 🟣東京 🟣Lima 🟣LIMA 🟣東京港\r\nskip 🟣Oslo\r\nKEYS 🟣東京 🟣東京";
  const query = { records: "keys", extract: "🟣\\p{L}+" };
  assert.equal((await analyze(text, { ...query, operation: "count" })).answer, "6");
  assert.equal((await analyze(text, { ...query, operation: "distinct" })).answer, "4");
  const exact = await analyze(text, { ...query, operation: "count", equals: "🟣東京", verify: "03" });
  assert.equal(exact.answer, "3");
  assert.equal(exact.verification?.matches, false);
  assert.equal((await analyze(text, { ...query, operation: "count", equals: "🟣Lima" })).answer, "1");
  assert.equal((await analyze("aaaaa AA", { operation: "count", extract: "aa" })).answer, "2");
});

test("substring counts surface word edges without imposing a delimiter on exact extracted values", async () => {
  const text = "jet jetpack 𐐀jet jet_9 🔵jet💠 jet\u0301\njet";
  const query = { operation: "count" as const, extract: "jet", equals: "jet" };
  const raw = await analyze(text, query);
  assert.ok("scope" in raw);
  assert.equal(raw.answer, "7");
  assert.equal(raw.scope.embeddedInWord, 4);
  assert.equal(raw.scope.separate, 3);
  assert.match(raw.note, /standalone/);
  const words = await analyze(text, { ...query, extract: "\\w+", verify: "3" });
  assert.ok("scope" in words);
  assert.equal(words.scope.embeddedInWord, undefined);
  assert.equal(words.verification?.matches, true);
});

test("distinct values cover the whole source even when examples would not fit", async () => {
  const text = Array.from({ length: 480 }, (_, i) => "scan " + "·".repeat(80) + " #" + (i % 143)).join("\n");
  const result = await analyze(text + "\nscan #999", { operation: "distinct", extract: "#[0-9]+", verify: "144" });
  assert.equal(result.answer, "144");
  assert.equal(result.verification?.matches, true);
  assert.ok("examples" in result && result.examples.length > 0 && result.examples.length < 144);
});

test("a witness points at the actual match inside a long line", async () => {
  const text = "🎲".repeat(750) + "code=EU34" + "🪶".repeat(250);
  const result = await analyze(text, { operation: "select", extract: "EU[0-9]+" });
  assert.ok("examples" in result);
  const [example] = result.examples;
  assert.ok(example.start > 0 && example.text.includes("code=EU34"));
  assert.equal(text.slice(example.start, example.start + example.text.length), example.text);
  assert.doesNotMatch(example.text, /[\uD800-\uDFFF]/u);
  const wide = await analyze(text + "x".repeat(256), { operation: "select", extract: "x+" });
  assert.ok("examples" in wide && wide.answer === "x".repeat(256));
  assert.ok(wide.examples[0].text.includes(wide.answer));
});

test("selection and verification preserve significant whitespace in a whole match", async () => {
  const query = { operation: "select" as const, extract: " [0-9]+" };
  const spaced = await analyze("🪶 007", { ...query, verify: "007" });
  assert.equal(spaced.answer, " 007");
  assert.equal(spaced.verification?.matches, false);
  assert.ok("examples" in spaced);
  assert.equal(spaced.examples[0].column, 3);
  assert.equal((await analyze("🪶 007", { ...query, verify: " 007" })).verification?.matches, true);
  assert.equal((await analyze("single", { operation: "count", verify: "1 " })).verification?.matches, false);
  assert.equal((await analyze("a b", { operation: "select", extract: " +" })).answer, null);
});

test("unscannable or oversized sources leave the answer unavailable instead of verifying a partial count", async () => {
  for (const text of ["A\0B", "X".repeat(600_000), "A\n".repeat(25_000)]) {
    const result = await analyze(text, { operation: "count", extract: "B", verify: "0" });
    assert.equal(result.answer, null);
    assert.equal(result.verification?.matches, false);
  }
});

test("invalid patterns, empty matches and cancellation cannot produce a verified count", async () => {
  for (const extract of ["[", "^"]) {
    await assert.rejects(analyze("letters", { operation: "count", extract, verify: "0" }), { code: "VALIDATION_ERROR" });
  }
  await assert.rejects(analyze("letters", { operation: "count" }, AbortSignal.abort()), { name: "AbortError" });
});

test("report analysis rejects unsupported and ambiguous argument combinations", () => {
  for (const invalid of [
    { id: "" }, { operation: "eval" }, { records: " " }, { where: [""] }, { exclude: ["  "] },
    { operation: "sum", extract: "x", equals: "x" },
    { extract: "" }, { equals: "x" }, { nth: 1 }, { operation: "distinct", nth: -1 },
    { operation: "select", nth: 0 }, { operation: "select", nth: 1.5 }, { searchOffset: 12 }, { verify: "  " },
  ]) {
    assert.equal(analyzeReportInput.safeParse({ id: "archive", operation: "count", ...invalid }).success, false);
  }
});
