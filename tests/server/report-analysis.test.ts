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
  const noRows = await analyze(text, { operation: "count", where: ["unlisted"] });
  assert.equal(noRows.answer, "0");
  assert.match(noRows.note, /same row/);
  assert.equal((await analyze("Alpha\nAlpha\nalpha\n\n", { operation: "distinct" })).answer, "2");
});

test("count receipts distinguish rows, repeated list items and regex matches on the same source", async () => {
  const source = "湖 / 湖 / 湖畔\n湖 / 沿湖";
  const count = { operation: "count" as const, where: ["湖"] };
  const rows = await analyze(source, { ...count, verify: "2" });
  const items = await analyze(source, { ...count, splitOn: "/", equals: "湖" });
  const matches = await analyze(source, { ...count, extract: "湖" });
  const exact = await analyze(source, { ...count, extract: "[^ /]+", equals: "湖" });
  assert.deepEqual([rows.answer, items.answer, matches.answer, exact.answer], ["2", "3", "5", "3"]);
  assert.equal(rows.verification?.matches, true);
  assert.match(rows.note, /each qualifying row once.*matches the result text.*conditions separately/);
  assert.match(rows.note, /where term repeats within a row/);
  assert.match(items.note, /each exact trimmed item, including repeats/);
  assert.doesNotMatch(items.note, /where term repeats/);
  assert.match(matches.note, /each regex match.*inside words/);
  assert.match(exact.note, /each full regex match satisfying equals/);
  for (const result of [rows, items, matches, exact]) assert.doesNotMatch(result.note, /湖/);
});

test("non-overlapping matches can consume the separator needed by the next list item", async () => {
  const query = { operation: "count" as const, extract: "(^|🪷)MX(🪷|$)" };
  const source = "MX🪷MX🪷MX";
  const skipped = await analyze(source, { ...query, verify: "2" });
  assert.equal(skipped.answer, "2");
  assert.equal(skipped.verification?.matches, true);
  assert.match(skipped.note, /skip adjacent items.*splitOn/);
  assert.doesNotMatch(skipped.note, /MX|🪷/);
  const complete = await analyze(source, { operation: "count", splitOn: "🪷", equals: "MX" });
  assert.equal(complete.answer, "3");
  assert.doesNotMatch(complete.note, /skip adjacent items/);
  const apart = await analyze("MX🪷MX-Q🪷Z🪷Q-MX🪷MX", query);
  assert.equal(apart.answer, "2");
  assert.doesNotMatch(apart.note, /skip adjacent items/);
});

test("shared separator hints allow padding inside and outside the match without counting it twice", async () => {
  for (const [text, extract, count] of [
    ["X, X, X", "(?:^|,\\s*)X(?:,|$)", "2"],
    ["X, X, X", "(?:^|,\\s*)X(?:,\\s*|$)", "2"],
    ["| X | X |", "\\|\\s*X\\s*\\|", "1"],
    ["X \t🪷 X  🪷", "\\s*🪷\\s*X\\s*🪷", "1"],
    ["X X X", "(?:^| )X(?: |$)", "2"],
    ["X, X; X", "(?:^|[,;]\\s*)X(?:[,;]|$)", "2"],
    ["X🪷X/X", "(?:^|[🪷/])X(?:[🪷/]|$)", "2"],
  ]) {
    const result = await analyze(text, { operation: "count", extract });
    assert.equal(result.answer, count);
    assert.match(result.note, /skip adjacent items.*splitOn/);
    assert.doesNotMatch(result.note, /🪷|X/);
  }
  for (const [text, extract] of [
    ["X, X, X", "X,?"], ["X, X-Q, X", "(?:^|,\\s*)X(?:,|$)"],
    ["X  🪷  X", "X\\s*🪷?"], ["| X | X-1 |", "\\|\\s*X\\s*\\|"],
    ["X, X-Q", "X,|-[A-Z]"],
    ["X, X-Q; X", "(?:^|[,;]\\s*)X(?:[,;]|$)"], ["X, X; X", "X,?|X;?"],
  ]) {
    const result = await analyze(text, { operation: "count", extract });
    assert.doesNotMatch(result.note, /skip adjacent items/);
  }
});

test("separator hints only identify repeated text outside the neighboring matches on that row", async () => {
  for (const [text, extract] of [
    ["PK/PK/", "PK/"], ["/PK/PK", "/PK"], ["PK🪷PK", "PK🪷?"],
    ["🪷PK🪷PK", "🪷PK"], ["PK/PK", "PK/|PK"],
  ]) {
    const complete = await analyze(text, { operation: "count", extract });
    assert.equal(complete.answer, "2");
    assert.doesNotMatch(complete.note, /skip adjacent items/);
  }
  const missed = await analyze("PK/PK/\nPK/PK", { operation: "count", extract: "PK/" });
  assert.equal(missed.answer, "3");
  assert.match(missed.note, /skip adjacent items/);
});

test("repeated literals on filtered-out rows do not make the row count ambiguous", async () => {
  const query = { operation: "count" as const, where: ["X+"], exclude: ["dropped"] };
  const single = await analyze("dropped X+ X+\nkept X+", query);
  assert.equal(single.answer, "1");
  assert.doesNotMatch(single.note, /where term repeats/);
  const repeats = await analyze("kept x+ X+", query);
  assert.equal(repeats.answer, "1");
  assert.match(repeats.note, /where term repeats/);
  assert.doesNotMatch(repeats.note, /kept|X\+/);
});

test("a zero count identifies the stage with no matches without relaxing any condition", async () => {
  const source = "Zone|amber|violet";
  const count = { operation: "count", equals: "Amber" } as const;
  const absent = await analyze(source, { ...count, extract: "[a-z]+", where: ["missing"] });
  const pattern = await analyze(source, { ...count, extract: "[0-9]+" });
  const equality = await analyze(source, { ...count, extract: "[a-z]+" });
  const item = await analyze(source, { ...count, splitOn: "|" });
  for (const result of [absent, pattern, equality, item]) {
    assert.equal(result.answer, "0");
    assert.doesNotMatch(result.note, /amber|violet/i);
  }
  assert.match(absent.note, /same row/);
  assert.doesNotMatch(absent.note, /Regex found no match|Regex matched/);
  assert.match(pattern.note, /Regex found no match/);
  assert.match(equality.note, /Regex matched, but no full match satisfied equals/);
  assert.match(item.note, /No trimmed item matched equals/);
});

test("selection reports the ordinal in the filtered stream of rows or matches", async () => {
  const source = "draft 7\nposted 5 8\nposted 3";
  const query = { operation: "select" as const, where: ["posted"] };
  const row = await analyze(source, { ...query, nth: 2 });
  const match = await analyze(source, { ...query, nth: -2, extract: "[0-9]" });
  assert.equal(row.answer, "posted 3");
  assert.match(row.note, /row 2 of 2 in source order after filtering/);
  assert.equal(match.answer, "8");
  assert.match(match.note, /match 2 of 3 in source order after filtering/);
  assert.match(match.note, /line 2 supplied multiple matches.*nth ranks each match/i);
  assert.doesNotMatch(row.note, /multiple matches/);
  assert.doesNotMatch(match.note, /posted/);
  assert.equal((await analyze(source, { ...query, nth: -3 })).answer, null);
});

test("sums identify multiple values on one row even if the number of values equals the row count", async () => {
  const result = await analyze("booked | 4 m | 7 m\nbooked | pending", {
    operation: "sum", where: ["booked"], extract: "[0-9]+ m", verify: "11",
  });
  assert.equal(result.answer, null);
  assert.equal(result.verification?.matches, false);
  assert.match(result.note, /from 1 of 2 qualifying rows.*line 1 supplied multiple matches/);
  assert.doesNotMatch(result.note, /booked|pending|4 m|7 m/);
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

test("explicit endpoints admit their records exactly once, subject to every row condition", async () => {
  const source = "A | posted | 100 kg\nB | posted | 2 kg\nC | posted | 3 kg\nD | posted | 5 kg\nE | posted | 100 kg";
  const query = { operation: "sum" as const, after: "B | posted", before: "D | posted", where: ["posted"], extract: "[0-9]+ kg" };
  for (const [includeBounds, answer, lines] of [
    [undefined, "3", "3"], ["after", "5", "2, 3"], ["before", "8", "3, 4"], ["both", "10", "2, 3, 4"],
  ] as const) {
    const result = await analyze(source, { ...query, includeBounds, verify: "3" });
    assert.equal(result.answer, answer);
    assert.equal(result.verification?.matches, answer === "3");
    assert.ok("scope" in result);
    assert.deepEqual([result.scope.afterLine, result.scope.beforeLine, result.scope.includeBounds], [2, 4, includeBounds]);
    assert.ok(result.note.includes("Summed source lines " + lines + "."));
    if (includeBounds === "both") assert.doesNotMatch(result.note, /excluded boundary|boundary marker lines are excluded/i);
  }
  const both = { ...query, includeBounds: "both" as const };
  assert.equal((await analyze(source, { ...both, exclude: ["B |"] })).answer, "8");
  assert.equal((await analyze(source, { ...both, before: "B |" })).answer, "2");
  assert.equal((await analyze(source, { ...both, before: "A |" })).answer, null);
  assert.equal((await analyze(source, { ...both, after: "posted" })).answer, null);
  assert.equal((await analyze(source, { ...query, before: undefined, includeBounds: "after" })).answer, "110");
  assert.equal((await analyze(source, { ...query, after: undefined, includeBounds: "before" })).answer, "110");
});

test("included sum endpoints report the filter that actually removed each line", async () => {
  const source = "R1 | posted | 4 kg\nR2 | posted | 5 kg\nS3 | pending | 7 kg";
  const query = { operation: "sum" as const, after: "R1", before: "S3", includeBounds: "both" as const, extract: "[0-9]+ kg" };
  const cases: [string, Partial<ReportAnalysisInput>][] = [["records", { records: "R" }], ["where", { where: ["posted"] }],
    ["exclude", { exclude: ["pending"] }], ["next", { next: ["kg"] }]];
  for (const [field, filters] of cases) {
    const result = await analyze(source, { ...query, ...filters });
    assert.equal(result.answer, "9");
    assert.match(result.note, new RegExp("Endpoint line 3 .*" + field));
    assert.doesNotMatch(result.note, /S3|pending|7 kg/);
  }
  const first = await analyze(source, { ...query, previous: ["kg"] });
  assert.equal(first.answer, "12");
  assert.match(first.note, /Endpoint line 1 .*previous/);
  const empty = await analyze(source, { ...query, records: "other" });
  assert.equal(empty.answer, null);
  assert.match(empty.note, /records matched no lines.*Endpoint line 1 .*records.*Endpoint line 3 .*records/);
  const complete = await analyze(source, query);
  assert.equal(complete.answer, "16");
  assert.doesNotMatch(complete.note, /Endpoint line/);
});

test("a narrow record marker can remove both neighbors without dropping any target row", async () => {
  const text = "Log open\nLog load BX-53\nLog done";
  const query = { operation: "select" as const, where: ["load"], previous: ["open"], next: ["done"], extract: "BX-[0-9]+" };
  const missing = await analyze(text, { ...query, records: "load" });
  assert.equal(missing.answer, null);
  assert.match(missing.note, /records.*previous.*line 1/);
  assert.match(missing.note, /records.*next.*line 3/);
  assert.doesNotMatch(missing.note, /open|BX-53|done/);
  const found = await analyze(text, { ...query, records: "Log " });
  assert.equal(found.answer, "BX-53");
  assert.doesNotMatch(found.note, /records marker omitted/);
  const outside = await analyze(text, { ...query, records: "load", after: "open", before: "done" });
  assert.doesNotMatch(outside.note, /records marker omitted/);
});

test("neighbor and reverse ordinals use just the requested sequence including admitted endpoints", async () => {
  const source = "R0 ready\nR1 ready\nR2 ready\nR3 ready\nR4 ready";
  const query = { operation: "select" as const, after: "R1", before: "R4", extract: "R[0-9]", previous: ["ready"], nth: -2 };
  assert.equal((await analyze(source, query)).answer, null);
  assert.equal((await analyze(source, { ...query, includeBounds: "before" })).answer, "R3");
  const second = await analyze(source, { ...query, includeBounds: "both" });
  assert.equal(second.answer, "R3");
  assert.match(second.note, /match 2 of 3.*2 from the end/);
  assert.ok("examples" in second);
  assert.deepEqual([second.examples[0].previous?.line, second.examples[0].line], [3, 4]);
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

test("literal separators preserve compound items, repetitions, source columns and significant internal spaces", async () => {
  const text = "group=  🦋 A  🟡🦋 A||🦋 A-2|x🦋 A|🦋 a\r\nignore=🦋 A\ngroup=🦋 A|   |";
  const query = { where: ["group="], splitOn: "=🟡|", equals: "🦋 A" };
  const count = await analyze(text, { ...query, operation: "count", verify: "3" });
  assert.equal(count.answer, "3");
  assert.equal(count.verification?.matches, true);
  assert.ok("examples" in count);
  assert.deepEqual(count.examples.map(hit => hit.column), [text.indexOf("🦋 A") + 1, text.indexOf("🦋 A", 10) + 1]);
  assert.doesNotMatch(count.note, /word boundary|inside words/);
  const dropped = await analyze(text, { ...query, operation: "count", exclude: ["A-2"] });
  assert.ok("examples" in dropped);
  assert.equal(dropped.answer, "1");
  assert.equal(dropped.examples[0].line, 3);
  assert.match(dropped.note, /dropped rows contain exact items/);
  assert.doesNotMatch(dropped.note, /🦋/);
  const different = await analyze(text, { ...query, operation: "count", equals: "🦋 a" });
  assert.equal(different.answer, "1");
});

test("list separators are literal, bounded and independent of record adjacency", async () => {
  const splitOn = "].*-^\t";
  const text = "open\ncolors.松*松]檀-桦^柏\t松\nopen\nclosed\ncolors.松";
  const query = { operation: "count" as const, where: ["colors"], previous: ["open"], splitOn, equals: "松" };
  assert.equal((await analyze(text, query)).answer, "3");
  assert.equal((await analyze("a a\ta aa", { operation: "count", splitOn: " \t", equals: "a" })).answer, "3");
  assert.equal((await analyze("K-K/K|K", { operation: "count", splitOn: "|/", equals: "K" })).answer, "2");
  assert.equal((await analyze("|||", { operation: "count", splitOn: "|", equals: "K" })).answer, "0");
  for (const source of ["x|".repeat(50_001), "x|x\0", "x|\uD800"]) {
    const result = await analyze(source, { operation: "count", splitOn: "|", equals: "x", verify: "1" });
    assert.equal(result.answer, null);
    assert.equal(result.verification?.matches, false);
  }
  await assert.rejects(analyze(text, query, AbortSignal.abort()), { name: "AbortError" });
});

test("exact counts flag attached labels and trailers without inferring new separators", async () => {
  const source = "header\n🧰≔玉/玉/玉±end\n🎒≔玉/玉/JADE\n玉/黒/玉";
  const count = { operation: "count" as const, splitOn: "/", equals: "玉" };
  const partial = await analyze(source, count);
  assert.equal(partial.answer, "4");
  assert.match(partial.note, /Longer first or last items.*source lines: 2, 3/);
  assert.doesNotMatch(partial.note, /玉|🧰|🎒|JADE/);
  const full = await analyze(source, { ...count, splitOn: "≔/±" });
  assert.equal(full.answer, "7");
  assert.doesNotMatch(full.note, /Longer first or last items/);
  const compound = await analyze("X-玉/玉/玉-X", count);
  assert.equal(compound.answer, "1");
  assert.match(compound.note, /Keep compound items intact/);
  const limited = await analyze("skip\na≔玉/玉\n".repeat(10), count);
  assert.equal(limited.answer, "10");
  assert.match(limited.note, /source lines: 2, 4, 6\)/);
  assert.doesNotMatch((await analyze(source, { ...count, where: ["黒"] })).note, /Longer first or last items/);
});

test("selection distinguishes an identifier supplied as a condition from one found independently", async () => {
  const text = "Stage start green\nStage PT-603 complete\nStage closed";
  const plan = { operation: "select" as const, previous: ["start", "green"], next: ["closed"], extract: "PT-[0-9]+" };
  const selected = await analyze(text, { ...plan, where: ["complete"] });
  const proposed = await analyze(text, { ...plan, where: ["Stage PT-603"] });
  assert.equal(selected.answer, "PT-603");
  assert.equal(proposed.answer, selected.answer);
  assert.doesNotMatch(selected.note, /tests a candidate/);
  assert.match(proposed.note, /tests a candidate/);
  assert.doesNotMatch(proposed.note, /PT-603/);
  assert.match((await analyze(text, { ...plan, where: ["stage pt-603"] })).note, /tests a candidate/);
  assert.match((await analyze(text, { operation: "select", records: "pt-603", extract: plan.extract })).note, /tests a candidate/);
  assert.match((await analyze(text, { ...plan, extract: "PT-603" })).note, /tests a candidate/);
  const pattern = await analyze("PTX603\nPT.603", { operation: "select", nth: 2, extract: "PT.603" });
  assert.equal(pattern.answer, "PT.603");
  assert.doesNotMatch(pattern.note, /tests a candidate/);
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

test("selection checks both sides of each original record and reports ambiguity when a condition is missing", async () => {
  const text = [
    "Job upstream ready green", "Job J-10 staged", "Job end signed",
    "Job upstream ready green", "Job stopped", "Job J-20 sent", "Job end signed",
    "Job upstream ready green", "Note about the previous step", "Job J-30 sent", "Job end signed",
    "Job upstream ready amber", "Job J-40 sent", "Job end signed",
  ].join("\n");
  const query = { operation: "select" as const, records: "Job ", previous: ["ready", "green"], next: ["end", "signed"], extract: "J-[0-9]+" };
  const incomplete = await analyze(text, query);
  assert.equal(incomplete.answer, null);
  assert.match(incomplete.note, /No where conditions/);
  const current = { ...query, where: ["sent"] };
  const result = await analyze(text, current);
  assert.equal(result.answer, "J-30");
  assert.match(result.note, /kept 1 of 3 candidate rows/);
  const wrongSide = await analyze(text, { ...current, extract: "upstream" });
  assert.equal(wrongSide.answer, null);
  assert.match(wrongSide.note, /Extraction uses the current row only/);
  assert.ok("examples" in result);
  const [hit] = result.examples;
  assert.deepEqual([hit.previous?.line, hit.line, hit.next?.line], [8, 10, 11]);
  assert.equal((await analyze(text, { ...current, next: ["pending"] })).answer, null);
  assert.equal((await analyze(text, { ...current, previous: ["ready"] })).answer, null);
});

test("a whole-row exclusion can verify the wrong count for mixed tokens", async () => {
  const text = "List | Elm Elm-2,Elm\nList | Elm2/Elm;elm\nList | Elm\nOther | Elm";
  const query = { operation: "count" as const, where: ["List |"], extract: "[a-zA-Z0-9-]+", equals: "Elm" };
  const dropped = await analyze(text, { ...query, exclude: ["Elm2", "Elm-2"], verify: "1" });
  assert.equal(dropped.verification?.matches, true);
  assert.match(dropped.note, /dropped 2 of 3 whole rows/);
  assert.match(dropped.note, /individual tokens/);
  assert.doesNotMatch(dropped.note, /Elm/);
  const all = await analyze(text, query);
  assert.equal(all.answer, "4");
  assert.doesNotMatch(all.note, /dropped/);
  const partial = await analyze(text, { ...query, extract: "Elm" });
  assert.equal(partial.answer, "6");
  assert.match(partial.note, /inside words/);
  assert.match(partial.note, /actual delimiters/);
});

test("a zero adjacency result distinguishes empty sides from conditions met by different rows", async () => {
  const source = "marker X\ncandidate A\nother\ncandidate B\nmarker Y";
  const plan = { operation: "count" as const, where: ["candidate"], previous: ["marker X"], next: ["marker Y"] };
  const separate = await analyze(source, plan);
  assert.equal(separate.answer, "0");
  assert.match(separate.note, /previous matched 1, next matched 1.*different rows/);
  const missing = await analyze(source, { ...plan, previous: ["missing"] });
  assert.match(missing.note, /previous matched 0, next matched 1/);
  assert.doesNotMatch(missing.note, /different rows|marker Y|missing/);
  const selected = await analyze(source, { operation: "select", where: ["candidate"], nth: -3 });
  assert.equal(selected.answer, null);
  assert.match(selected.note, /ordinal.*outside.*2 filtered rows/i);
});

test("exact item counts identify mixed exclusions by source line without copying dropped data", async () => {
  const source = "panel:green,red\n\npanel:yellow,red\npanel:red,green,green\npanel:green";
  const plan = { operation: "count" as const, splitOn: ":,", equals: "green", exclude: ["red"] };
  const excluded = await analyze(source, plan);
  assert.equal(excluded.answer, "1");
  assert.match(excluded.note, /dropped rows contain exact items.*source lines: 1, 4/);
  assert.doesNotMatch(excluded.note, /green|yellow/);
  const whole = await analyze(source, { ...plan, exclude: ["yellow"] });
  assert.equal(whole.answer, "4");
  assert.doesNotMatch(whole.note, /dropped rows contain exact items/);
});

test("sum boundaries identify excluded rows that also pass the row conditions without including them", async () => {
  const source = "opening\nLog | active | 4 m\nLog | active | 5 m\nLog | active | -1 m\nclosing";
  const plan = { operation: "sum" as const, records: "Log", where: ["active"], extract: "-?[0-9]+ m" };
  const clipped = await analyze(source, { ...plan, after: "4 m", before: "-1 m" });
  assert.equal(clipped.answer, "5");
  assert.match(clipped.note, /boundary lines 2, 4.*row filters/i);
  const normal = await analyze(source, { ...plan, after: "opening", before: "closing" });
  assert.equal(normal.answer, "8");
  assert.doesNotMatch(normal.note, /matched the row filters/);
  const omitted = await analyze(source, { ...plan, after: "4 m", before: "-1 m", exclude: ["4 m"] });
  assert.match(omitted.note, /boundary line 4.*row filters/i);
  assert.doesNotMatch(omitted.note, /active|4 m/);
});

test("the same matching records support different row, occurrence and shared field counts", async () => {
  const text = "Region 1 | key B12\nRegion 2 | key B12\nRegion 3 | key C88";
  const rows = await analyze(text, { operation: "distinct" });
  const occurrences = await analyze(text, { operation: "count", extract: "[A-Z][0-9]+" });
  const fields = await analyze(text, { operation: "distinct", extract: "[A-Z][0-9]+" });
  const compound = await analyze(text, { operation: "distinct", extract: "Region .+([A-Z][0-9]+)" });
  assert.deepEqual([rows.answer, occurrences.answer, fields.answer, compound.answer], ["3", "3", "2", "3"]);
  assert.match(rows.note, /entire line.*extract only that field/);
  assert.match(occurrences.note, /Repeated keys count separately/);
  assert.match(occurrences.note, /Identical matches occur on source lines 1 and 2/);
  assert.doesNotMatch(occurrences.note, /B12|Region/);
  assert.match(compound.note, /Every full match was different/);
  assert.match(compound.note, /key is the entire line/);
  assert.doesNotMatch(fields.note, /key is the entire line/);
  assert.doesNotMatch(fields.note, /Every full match was different/);
});

test("distinct evidence shows a cross-row duplicate even after repetitions within one row", async () => {
  const source = "batch: tau tau\n\nbatch: rho\nvoid: rho\nbatch: rho";
  const plan = { operation: "distinct" as const, where: ["batch"], extract: "tau|rho" };
  const all = await analyze(source, plan);
  assert.equal(all.answer, "2");
  assert.match(all.note, /same value on source lines 3 and 5/i);
  assert.doesNotMatch(all.note, /tau|rho/);
  const distinctRows = await analyze(source, { ...plan, where: ["tau"] });
  assert.equal(distinctRows.answer, "1");
  assert.doesNotMatch(distinctRows.note, /same value on source lines/i);
});

test("word boundaries inside compound codes preserve the submitted count and point to full item matching", async () => {
  const text = "AM M C-M-D M-F M.V B.M M M";
  const whole = await analyze(text, { operation: "count", extract: "\\bM\\b" });
  const literal = await analyze(text, { operation: "count", extract: "M" });
  assert.equal(whole.answer, "7");
  assert.equal(literal.answer, "8");
  for (const result of [whole, literal]) {
    assert.match(result.note, /Punctuation between word characters/);
    assert.match(result.note, /entire item between them and set equals/);
    assert.doesNotMatch(result.note, /C-M-D|M-F/);
  }
  const exact = await analyze(text, { operation: "count", extract: "[A-Z.-]+", equals: "M" });
  assert.equal(exact.answer, "3");
  assert.doesNotMatch(exact.note, /Punctuation between word characters/);
  const symbols = await analyze("甲🟣乙 甲", { operation: "count", extract: "甲" });
  assert.match(symbols.note, /Punctuation between word characters/);
  assert.doesNotMatch(symbols.note, /🟣/);
  const list = await analyze("M M-A|M|M.X", { operation: "count", extract: "[^|\\s]+", equals: "M" });
  assert.equal(list.answer, "2");
});

test("a sum identifies included source lines, exclusive markers, exceptions and missing values", async () => {
  const text = ["Start", "R | posted | 2 kg", "R | posted | 20 kg | reversed", "",
    "R | posted | -1 kg", "R | unposted | 100 kg", "R | posted | 5 kg", "End", "R | posted | 9 kg"].join("\r\n");
  const query = { operation: "sum" as const, after: "Start", before: "End", where: ["| posted |"],
    exclude: ["reversed"], extract: "-?[0-9]+ kg" };
  const all = await analyze(text, query);
  assert.equal(all.answer, "6");
  assert.match(all.note, /Summed source lines 2, 5, 7\./);
  assert.match(all.note, /dropped 1 of 4 whole rows/);
  assert.match(all.note, /marker lines are excluded/);
  const narrow = await analyze(text.replace("R | posted | 5", "S | posted | 5"), { ...query, records: "R |" });
  assert.equal(narrow.answer, "1", "the marker is still authoritative");
  assert.match(narrow.note, /marker omitted 1 other in-range line/);
  assert.match(narrow.note, /first omitted: 7/);
  assert.doesNotMatch(all.note, /marker omitted/);
  const shorter = await analyze(text, { ...query, before: "5 kg" });
  assert.equal(shorter.answer, "1");
  assert.match(shorter.note, /Summed source lines 2, 5\./);
  const missing = await analyze(text.replace("-1 kg", "unknown"), query);
  assert.equal(missing.answer, null);
  assert.match(missing.note, /from 2 of 3 qualifying rows/);
  assert.doesNotMatch(missing.note, /Summed/);
  const many = await analyze("1\n".repeat(500), { operation: "sum" });
  assert.equal(many.answer, "500");
  assert.match(many.note, /First and last summed lines are 1 and 500/);
  assert.ok(many.note.length < 300);
});

test("distinct totals count each qualifying identifier across groups and reveal incomplete extraction", async () => {
  const text = ["North | active | XX1", "South | inactive | XX2", "West | active | XX1",
    "East | active | YY4", "West | inactive | YY4", "North | active | YY4"].join("\n");
  const query = { operation: "distinct" as const, where: ["| active |"], extract: "[A-Z]{2}[0-9]+" };
  const ids = await analyze(text, query);
  assert.equal(ids.answer, "2");
  assert.match(ids.note, /2 of 4 values were duplicates/);
  const partial = await analyze(text, { ...query, extract: "XX[0-9]+" });
  assert.equal(partial.answer, "1");
  assert.match(partial.note, /from 2 of 4 qualifying rows/);
  const lines = await analyze(text, { ...query, extract: undefined });
  assert.equal(lines.answer, "4");
  assert.match(lines.note, /0 of 4 whole lines were duplicates/);
});

test("distinct counts use full non-overlapping matches even if a group isolates the intended key", async () => {
  const text = "east: K01 east: K01\nwest: K01 west: K02";
  const query = { operation: "distinct" as const, verify: "3" };
  const labels = await analyze(text, { ...query, extract: "(east|west): (K[0-9]+)" });
  assert.equal(labels.answer, "3");
  assert.equal(labels.verification?.matches, true);
  assert.match(labels.note, /full match.*capture/i);
  assert.match(labels.note, /varying labels in the key/);
  assert.match(labels.note, /examples.*repeat/i);
  assert.doesNotMatch(labels.note, /west|east|K01/);
  const keys = await analyze(text, { ...query, extract: "K[0-9]+" });
  assert.equal(keys.answer, "2");
  assert.equal(keys.verification?.matches, false);
  assert.match(keys.note, /source lines 1 and 2/);
});

test("field boundaries are advisory for positive and negative row filters, including neighbors", async () => {
  const source = "R1|inactive|4\nR2|active|6\nR3|active|8";
  const query = { operation: "count" as const, where: ["active"], verify: "3" };
  const broad = await analyze(source, query);
  assert.equal(broad.verification?.matches, true);
  assert.match(broad.note, /where.*inside longer words.*field delimiters/);
  assert.doesNotMatch(broad.note, /inactive/);
  const marker = await analyze(source, { operation: "count", records: "active" });
  assert.equal(marker.answer, "3");
  assert.match(marker.note, /records.*inside longer words/);
  const prefix = await analyze(source, { operation: "count", records: "R" });
  assert.doesNotMatch(prefix.note, /records.*inside longer words/);
  const narrow = await analyze(source, { ...query, where: ["|active|"] });
  assert.equal(narrow.answer, "2");
  assert.doesNotMatch(narrow.note, /inside longer words/);
  const both = await analyze("active inactive", query);
  assert.doesNotMatch(both.note, /inside longer words/);
  const dropped = await analyze(source, { operation: "count", exclude: ["active"] });
  assert.equal(dropped.answer, "0");
  assert.match(dropped.note, /exclude.*inside longer words/);
  const neighbors = await analyze(source, { operation: "count", previous: ["active"], next: ["active"] });
  assert.equal(neighbors.answer, "1");
  assert.match(neighbors.note, /previous.*inside longer words/);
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
  await assert.rejects(analyze("letters", { operation: "count", extract: "letters(?!s)" }),
    { code: "VALIDATION_ERROR", message: /Rust.*count.*extract.*equals/ });
  await assert.rejects(analyze("a|桃", { operation: "count", extract: "(?-u:.)", verify: "2" }),
    { code: "VALIDATION_ERROR", message: /Rust.*splitOn/ });
  for (const extract of ["[", "^"]) {
    await assert.rejects(analyze("letters", { operation: "count", extract, verify: "0" }),
      { code: "VALIDATION_ERROR", details: { reason: "invalid-report-extract" } });
  }
  await assert.rejects(analyze("letters", { operation: "count" }, AbortSignal.abort()), { name: "AbortError" });
});

test("report analysis rejects unsupported and ambiguous argument combinations", () => {
  for (const invalid of [
    { id: "" }, { operation: "eval" }, { records: " " }, { where: [""] }, { exclude: ["  "] }, { retryExtract: true },
    { includeBounds: "both" }, { includeBounds: "both", after: "A" }, { includeBounds: "after", before: "B" },
    { includeBounds: "before", after: "A" }, { includeBounds: true, after: "A", before: "B" },
    { operation: "sum", extract: "x", equals: "x" },
    { splitOn: "", equals: "a" }, { splitOn: "\n", equals: "a" }, { splitOn: "x".repeat(33), equals: "a" },
    { splitOn: "\uDC00", equals: "a" }, { splitOn: " ", extract: "x", equals: "a" },
    { splitOn: "|", equals: "a\0" }, { splitOn: "|", equals: "\uD800" }, { extract: "a", equals: "a\uDC00" },
    { splitOn: "|" }, { splitOn: "|", equals: "a|b" }, { splitOn: "|", equals: "a " },
    ...["select", "distinct", "sum"].map(operation => ({ operation, splitOn: "|", equals: "a" })),
    { extract: "" }, { equals: "x" }, { nth: 1 }, { operation: "distinct", nth: -1 },
    { operation: "select", nth: 0 }, { operation: "select", nth: 1.5 }, { searchOffset: 12 }, { verify: "  " },
  ]) {
    assert.equal(analyzeReportInput.safeParse({ id: "archive", operation: "count", ...invalid }).success, false);
  }
});
