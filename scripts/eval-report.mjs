// node scripts/eval-report.mjs [.desktop-data/eval/latest.jsonl]
import { readFileSync } from "node:fs";

const file = process.argv[2] ?? ".desktop-data/eval/latest.jsonl";
const lines = readFileSync(file, "utf8").trimEnd().split("\n");
const attempts = new Map();
const ended = new Map();
const suites = new Map();
for (const [index, line] of lines.entries()) {
  if (!line.trim()) continue;
  let row;
  try {
    row = JSON.parse(line);
  } catch {
    if (index !== lines.length - 1) throw new Error(`Invalid JSON on line ${index + 1}`);
    console.warn("Incomplete final JSON line. Open attempts remain in the denominator.");
    break;
  }
  if (row.event === "suite") { suites.set(row.suiteId, row); continue; }
  if (row.event === "test-end") { ended.set(row.group, row.status); continue; }
  if (!row.event && row.scenario && typeof row.pass === "boolean") {
    // Old files cannot identify crashes, so report their observed rows separately.
    attempts.set(`legacy-${index}`, { ...row, started: true, status: row.pass ? "passed" : "failed" });
    continue;
  }
  if (!row.attemptId || !row.scenario || !row.group || !["planned", "started", "finished"].includes(row.event)
    || row.event === "finished" && !["passed", "failed", "timedOut", "interrupted"].includes(row.status)) {
    throw new Error(`Unexpected evaluation record on line ${index + 1}`);
  }
  const previous = attempts.get(row.attemptId);
  if (previous && (previous.scenario !== row.scenario || previous.group !== row.group || previous.status ||
    row.event === "planned" || (previous.started && row.event === "started"))) {
    throw new Error(`Conflicting attempt records on line ${index + 1}`);
  }
  attempts.set(row.attemptId, { ...previous, ...row, started: row.event !== "planned",
    planned: previous?.planned || row.event === "planned" });
}
if (!attempts.size) { console.error(`No results in ${file}`); process.exit(1); }

const sessions = Map.groupBy([...attempts.values()], row => row.group?.split("/")[0] ?? "legacy");
for (const [id, rows] of sessions) {
  const meta = suites.get(id);
  console.log(`\n## ${id}${meta ? ` · ${meta.provider}/${meta.model} · ${meta.revision ?? "unknown revision"}${meta.dirty ? " (dirty)" : ""}` : ""}`);
  if (id === "legacy") console.log("Historical results only. Planned and missing attempts are unknown.");
  else if (!meta || rows.some(row => !row.planned)) console.warn("Plan missing or incomplete. Unstarted attempts may be absent.");
  for (const row of rows) {
    const status = ended.get(row.group);
    if (!row.started) {
      row.status = "unstarted";
      row.failureType = status === "skipped" ? "skipped" : status === "failed" ? "setup-or-prior-failure" : "not-run";
    } else if (!row.status) {
      row.status = ["interrupted", "timedOut"].includes(status) ? status : "unsettled";
    }
  }
  console.log("| Scenario | Planned | Started | Passed/started | Failed | Timeout | Interrupted | Unsettled | Unstarted | Checks | Calls | Known USD | USD/success | Latency ms |");
  console.log("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  const scenarios = Map.groupBy(rows, row => row.scenario);
  scenarios.set("Total", rows);
  for (const [name, entries] of scenarios) {
    const started = entries.filter(row => row.started);
    const count = status => entries.filter(row => row.status === status).length;
    const checks = new Map();
    if (name !== "Total") for (const entry of started) {
      for (const [key, value] of Object.entries(entry.checks ?? {})) {
        if (typeof value !== "boolean" && typeof value !== "number") continue;
        if (!checks.has(key)) checks.set(key, []);
        checks.get(key).push(value);
      }
    }
    const detail = [...checks].map(([key, values]) => typeof values[0] === "boolean"
      ? `${key} ${values.filter(Boolean).length}/${values.length}`
      : `${key} avg ${(values.reduce((a, b) => a + b, 0) / values.length).toFixed(1)} / max ${Math.max(...values)}`);
    const elapsed = started.map(row => row.elapsedMs).filter(Number.isFinite).sort((a, b) => a - b);
    const quantile = fraction => elapsed[Math.ceil(fraction * elapsed.length) - 1];
    const latency = elapsed.length >= 20 ? `P50 ${quantile(0.5)}, P95 ${quantile(0.95)}` : elapsed.join(", ");
    const passed = count("passed");
    const known = started.reduce((sum, row) => sum + (row.costUsd ?? 0), 0);
    const unknown = started.filter(row => !Number.isFinite(row.costUsd) || row.unknownCostRequests > 0 || row.unattributedRequests > 0 || row.missingUsageLink).length;
    const calls = started.reduce((sum, row) => sum + (row.requests ?? 0), 0);
    console.log("| " + [name, !meta ? "?" : entries.filter(row => row.planned).length, started.length, `${passed}/${started.length}`,
      count("failed"), count("timedOut"), count("interrupted"), count("unsettled"), count("unstarted"),
      detail.join("; "), calls, known.toFixed(6) + (unknown ? ` (${unknown} incomplete)` : ""),
      passed && !unknown ? (known / passed).toFixed(6) : "-", latency].join(" | ") + " |");
  }
  const failures = Map.groupBy(rows.filter(row => row.failureType), row => row.failureType);
  if (failures.size) console.log("\nReasons " + [...failures].map(([key, group]) => `${key} ${group.length}`).join(", "));
}
