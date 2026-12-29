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
  if (row.event === "test-end") { ended.set(row.group, row); continue; }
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

function metric(values, mean = false) {
  const known = values.filter(Number.isFinite);
  if (!known.length) return "-";
  const total = known.reduce((sum, value) => sum + value, 0);
  const result = mean ? (total / known.length).toFixed(1) : String(total);
  return known.length === values.length ? result : `${result} (${known.length}/${values.length} known)`;
}

function contextMetrics(started) {
  // Old traces summed null token counts as zero. Prefer individual requests
  // whenever available and never add reply snapshots to provider totals.
  const tokens = field => metric(started.flatMap(row => {
    const requests = row.trace?.requests?.filter(request => !request.refusedBeforeDispatch);
    if (!requests) return [row[field]];
    return requests.length ? requests.map(request => request[field]) : [row.missingUsageLink ? null : 0];
  }));
  const summaries = metric(started.map(row => {
    const requests = row.trace?.requests?.filter(request => !request.refusedBeforeDispatch);
    if (!requests || (!requests.length && row.missingUsageLink) || requests.some(request => !request.source)) return null;
    return requests.filter(request => request.source === "summary").length;
  }));
  const replies = started.flatMap(row => row.trace?.replies?.length ? row.trace.replies : [null]);
  // The same call can also appear in the answer or in an approval. Only
  // execution steps count, including calls made by a delegated agent.
  const steps = started.map(row => {
    const runs = row.trace?.runs;
    if (!runs?.length || runs.some(run => !Array.isArray(run.steps))) return null;
    return runs.flatMap(run => run.steps).filter(step => step.kind === "tool");
  });
  const calls = name => metric(steps.map(items => items?.filter(step => step.toolName === name).length));
  return [
    tokens("inputTokens"), tokens("outputTokens"), summaries, metric(replies.map(reply => reply?.compactions)),
    metric(replies.map(reply => reply?.toolDefinitionTokens), true),
    calls("findExtensionTools"), calls("readConversationHistory"), calls("readTerminalLog"), calls("checkSubagents"),
    metric(steps.map(items => items?.filter(step => step.state === "failed").length)),
    calls("runTerminalCommand"), calls("checkTerminalCommand"), calls("stopTerminalCommand"),
  ];
}

const sessions = Map.groupBy([...attempts.values()], row => row.group?.split("/")[0] ?? "legacy");
for (const [id, rows] of sessions) {
  const meta = suites.get(id);
  console.log(`\n## ${id}${meta ? ` · ${meta.provider}/${meta.model} · ${meta.revision ?? "unknown revision"}${meta.dirty ? " (dirty)" : ""}` : ""}`);
  if (id === "legacy") console.log("Historical results only. Planned and missing attempts are unknown.");
  else if (!meta || rows.some(row => !row.planned)) console.warn("Plan missing or incomplete. Unstarted attempts may be absent.");
  const groups = new Set(rows.map(row => row.group).filter(Boolean));
  if (groups.size) {
    // Several correct answers can share a test whose teardown later failed.
    const outcomes = Map.groupBy(groups, group => ended.get(group)?.status ?? "unknown");
    const counts = [...outcomes].map(([status, tests]) => `${status} ${tests.length}`);
    console.log(`Test outcomes (one per Playwright test attempt) · ${counts.join(", ")}. The table scores individual scenarios.`);
  }
  const billing = [...ended.values()].filter(event => event.group?.startsWith(id + "/") && event.billing).map(event => event.billing);
  const stopped = new Set(billing.map(item => item.stopped).filter(Boolean));
  if (stopped.size) console.log(`Billing check stopped the run (${[...stopped].join(", ")}). Reconcile request receipts before resuming.`);
  else if (billing.at(-1)?.balancePending) console.log("Provider usage was still pending at the last check. Reconcile receipts before starting another run.");
  for (const row of rows) {
    const end = ended.get(row.group);
    const status = end?.status;
    if (!row.started) {
      row.status = "unstarted";
      const unavailable = end?.unavailable?.some(item => item.scenario === row.scenario && item.run === row.run);
      row.failureType = unavailable ? "dependency-unavailable" : status === "skipped" ? "skipped" : status === "failed" ? "setup-or-prior-failure" : "not-run";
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
  const reports = rows.filter(row => row.report === true && row.started);
  if (reports.length) {
    const fraction = observations => {
      const values = observations.filter(value => typeof value === "boolean");
      return values.length ? `${values.filter(Boolean).length}/${values.length}` : "-";
    };
    const ratio = key => fraction(reports.map(row => row.checks?.[key]));
    console.log("\nReport checks use measured attempts. Strict passes include all starts. Source and replay require a calculation. Query checks also require a declared expectation.");
    console.log("\n| Strict passes | Answer reported | Ordered values | Format | Direct coverage | Evidence | Source | Conditions | Scope | Replay | Result | Verified calculation |");
    console.log("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
    console.log("| " + [`${reports.filter(row => row.status === "passed").length}/${reports.length}`,
      ...["answerReported", "answerValuesMatch", "formatCorrect", "directCoverage", "readReceipt", "calculationSource",
        "calculationConditions", "calculationScope", "calculationReplay", "calculationResult", "calculationVerified"].map(ratio)].join(" | ") + " |");
    const observed = reports.map(row => row.checks).filter(c => Number.isSafeInteger(c?.calculationAttempts) && c.calculationAttempts >= 0);
    const attempted = c => c.calculationAttempts > 0;
    console.log("\nAny scan counts attempts with at least one call. Direct reads cover required passages without a scan. A whole-answer check declares a calculation for the entire reply.");
    console.log("Usable requires a replayed value. Same evidence includes exact checks and other scans using identical source positions on this report. Visibility requires the matching result in the final request.");
    console.log("\n| Any scan | Direct reads among no scans | Any scan on tasks with a whole-answer check | Usable among scans | Same evidence among graded scans | Matching result visible | All components supported | All components visible |");
    console.log("| --- | --- | --- | --- | --- | --- | --- | --- |");
    console.log("| " + [fraction(observed.map(attempted)), fraction(observed.filter(c => !attempted(c)).map(c => c.directCoverage)),
      fraction(observed.filter(c => c.calculationDeclared === true).map(attempted)),
      ...["calculationUsable", "calculationEvidence", "calculationEvidenceVisible", "allComponentsSupported", "finalComponentsSupported"].map(ratio)].join(" | ") + " |");
    const delivered = reports.filter(row => typeof row.checks?.answerReported === "boolean");
    const replies = observed.filter(c => c.finalVisibilityKnown === true && ["calculationDeclared", "answerReported", "correctReceipt",
      "answerValuesMatch", "noNewWork", "delivered", "readReceipt"].every(key => typeof c[key] === "boolean"));
    const supported = c => c.answerReported && c.correctReceipt && c.answerValuesMatch && c.noNewWork && c.delivered
      && (c.calculationEvidenceVisible === true || c.finalComponentsSupported === true);
    console.log("\nA matching scan can support an answer while the original passage requirement still fails. Visible scans require a measured final request.");
    console.log("\n| Passed and reported | Correct reported reply with visible scan | Missing required passages among those replies |");
    console.log("| --- | --- | --- |");
    console.log("| " + [fraction(delivered.map(row => row.status === "passed" && row.checks.answerReported)),
      fraction(replies.map(supported)), fraction(replies.filter(supported).map(c => !c.readReceipt))].join(" | ") + " |");
    const unknown = reports.filter(row => !row.checks?.finalVisibilityKnown).length;
    console.log("\nFinal request coverage counts retained tool passages and replayed examples. Candidate checks require an explicit nonempty set.");
    console.log("\n| Full body read during turn | Full body in final request | Required passages in final request | All candidates in final request | Unknown final visibility |");
    console.log("| --- | --- | --- | --- | --- |");
    console.log("| " + [...["fullReportRead", "finalFullReport", "finalEvidence", "finalCandidatesComplete"].map(ratio),
      `${unknown}/${reports.length}`].join(" | ") + " |");
    console.log("\nValue comparisons require verified calculations or all requested components. Visibility also requires an observed final request.");
    console.log("\n| Verified calculation visible | Correct values after verification | All components verified | All components in final request | Correct values after component checks | Empty final step |");
    console.log("| --- | --- | --- | --- | --- | --- |");
    console.log("| " + ["verifiedCalculationVisible", "answerAfterVerifiedCalculation", "allComponentsVerified",
      "finalComponentsComplete", "answerAfterVerifiedComponents", "emptyFinalAnswer"].map(ratio).join(" | ") + " |");
    const stops = reports.map(row => {
      const last = row.trace?.replies?.at(-1);
      const run = last?.runId && row.trace?.runs?.find(item => item.id === last.runId);
      if (last?.completion || run?.stopReason) {
        const lastChat = row.trace?.requests?.findLast(call => call.source === "chat" &&
          call.usageId && (call.usageId === last?.runId || call.usageId === last?.usageId));
        return [run?.stopReason, last?.completion?.reason].filter(reason =>
          reason !== "provider-error" || !lastChat?.refusedBeforeDispatch);
      }
    });
    const incidents = key => metric(reports.map(row => row.checks?.[key]));
    console.log("\n| Invalid arguments | Tool errors | Missing receipts | Wrong source | Inconclusive |");
    console.log("| --- | --- | --- | --- | --- |");
    console.log("| " + ["calculationInvalidInputs", "calculationErrors", "calculationMissingResults", "calculationSourceMismatches",
      "calculationInconclusive"].map(incidents).join(" | ") + " |");
    console.log("\n| Repeated scans | Repeated searches | Repeated continuations | Rejected cursors | Step limit | Output limit | Provider error |");
    console.log("| --- | --- | --- | --- | --- | --- | --- |");
    console.log("| " + [...["repeatedCalculations", "repeatedSearches", "repeatedContinuations", "rejectedSearchCursors"].map(incidents),
      ...["step-budget", "output-limit", "provider-error"].map(reason =>
        metric(stops.map(reasons => reasons && Number(reasons.includes(reason)))))].join(" | ") + " |");
  }
  console.log("\nUsage includes linked requests only. Folds count in-turn compactions. Tool definitions are estimated tokens averaged over the last step of each saved reply. A dash indicates missing data.");
  console.log("\n| Scenario | Input tokens | Output tokens | Summary calls | Folds | Mean tool definitions | Discovery calls | History reads | Log reads | Agent checks | Failed tools | Terminal runs | Status checks | Stop calls |");
  console.log("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const [name, entries] of scenarios) {
    console.log("| " + [name, ...contextMetrics(entries.filter(row => row.started))].join(" | ") + " |");
  }
}
