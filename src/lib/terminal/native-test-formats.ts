import type { TerminalTestCounts, TerminalTestRunner } from "./schema";
import { mavenBuildLine } from "./native-build-formats";

export type OutputLine = { text: string; line: number };
type Footer = { counts: TerminalTestCounts; line: number };

function readTallies(text: string, separator: string, allowed: readonly string[]) {
  const counts = new Map<string, number>();
  for (const entry of text.split(separator)) {
    const match = /^(\d+) ([a-z ]+)$/.exec(entry);
    if (!match || !allowed.includes(match[2]) || counts.has(match[2]) || !Number.isSafeInteger(Number(match[1]))) return;
    counts.set(match[2], Number(match[1]));
  }
  return counts;
}

function groupedCounts(text: string, runner: "jest" | "vitest") {
  const match = (runner === "jest" ? /^(.+), (\d+) total$/ : /^(.+) \((\d+)\)$/).exec(text);
  if (!match) return;
  const counts = readTallies(match[1], runner === "jest" ? ", " : " | ", ["passed", "failed", "skipped", "todo"]);
  if (!counts || [...counts.values()].reduce((a, b) => a + b, 0) !== Number(match[2])) return;
  return { passed: counts.get("passed") ?? 0, failed: counts.get("failed") ?? 0,
    skipped: counts.get("skipped") ?? 0, ...(counts.has("todo") ? { todo: counts.get("todo") } : {}) };
}

function jestFooter(tail: readonly OutputLine[]): Footer | undefined {
  const [suites, tests, snapshots, time, end] = tail.slice(-5);
  if (tail.length < 5 || !/^Ran all test suites(?: .*?)?\.$/.test(end.text) || !/^Time:\s+/.test(time.text) ||
    !/^Snapshots:\s+/.test(snapshots.text)) return;
  const suiteCounts = groupedCounts(suites.text.replace(/^Test Suites:\s+/, ""), "jest");
  if (!suites.text.startsWith("Test Suites:") || !suiteCounts?.passed || suiteCounts.failed || !tests.text.startsWith("Tests:")) return;
  const counts = groupedCounts(tests.text.replace(/^Tests:\s+/, ""), "jest");
  if (counts) return { counts, line: tests.line };
}

function vitestFooter(tail: readonly OutputLine[]): Footer | undefined {
  const [files, tests, start, duration] = tail.slice(-4);
  if (tail.length < 4 || !/^Start at\s+\d\d:\d\d:\d\d$/.test(start.text) || !/^Duration\s+\d/.test(duration.text) ||
    !/^Test Files\s+/.test(files.text) || !/^Tests\s+/.test(tests.text)) return;
  const fileCounts = groupedCounts(files.text.replace(/^Test Files\s+/, ""), "vitest");
  const counts = groupedCounts(tests.text.replace(/^Tests\s+/, ""), "vitest");
  if (fileCounts?.passed && !fileCounts.failed && counts) return { counts, line: tests.line };
}

function unittestFooter(tail: readonly OutputLine[]): Footer | undefined {
  const [divider, run, end] = tail.slice(-3);
  if (tail.length < 3 || !/^-{20,}$/.test(divider.text)) return;
  const total = Number(/^Ran (\d+) tests? in \d+(?:\.\d+)?s$/.exec(run.text)?.[1]);
  const status = /^(OK|FAILED)(?: \(([^()]+)\))?$/.exec(end.text);
  if (!Number.isSafeInteger(total) || !status) return;
  const entries = status[2]?.split(", ") ?? [];
  const options = new Map(entries.map(item => item.split("=") as [string, string]));
  if (entries.length !== options.size || [...options].some(([key, value]) =>
    !["skipped", "expected failures", "failures", "errors", "unexpected successes"].includes(key)
    || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))) return;
  const skipped = Number(options.get("skipped") ?? 0);
  const xfailed = Number(options.get("expected failures") ?? 0);
  const failed = Number(options.get("failures") ?? 0) + Number(options.get("errors") ?? 0) + Number(options.get("unexpected successes") ?? 0);
  const passed = total - skipped - xfailed - failed;
  if (passed < 0 || (status[1] === "FAILED") !== (failed > 0)) return;
  return { counts: { passed, failed, skipped, ...(xfailed ? { xfailed } : {}) }, line: end.line };
}

const ctestStatus = /^(\d+)% tests passed, (\d+) tests? failed out of (\d+)$/;
const ctestTime = /^Total Test time \(real\) =\s+\d+(?:\.\d+)? sec$/;
const ctestTiming = /^.+\s+=\s+\d+(?:\.\d+)? sec\*proc \(\d+ tests?\)$/;
const ctestListItem = /^\d+\s+-\s+.+ \(([^)]+)\)$/;

function createCTestReport() {
  let summary: Footer | undefined;
  let section: "counts" | "timings" | "total" | "not-run" | "failed" = "counts";
  let rows = 0, notRun = 0, skipped = 0;

  function observe({ text, line }: OutputLine) {
    const match = ctestStatus.exec(text);
    if (match) {
      const [percentage, failed, total] = match.slice(1).map(Number);
      const passed = total - failed;
      const validPercentage = failed ? percentage < 100 : percentage === 100;
      summary = Number.isSafeInteger(total) && total > 0 && failed <= total && validPercentage
        ? { counts: { passed, failed }, line } : undefined;
      section = "counts";
      rows = notRun = skipped = 0;
      return;
    }
    if (!summary) return;
    if (section === "counts" || section === "timings") {
      if (section === "timings" && ctestTiming.test(text)) { rows++; return; }
      if (section === "counts" || rows > 0) {
        if (text === "Label Time Summary:" || text === "Subproject Time Summary:") {
          section = "timings";
          rows = 0;
          return;
        }
        if (ctestTime.test(text)) { section = "total"; return; }
      }
    } else {
      if (section === "total" && text === "The following tests did not run:") {
        section = "not-run";
        return;
      }
      if ((section === "total" || (section === "not-run" && notRun > 0)) && summary.counts.failed &&
          text === "The following tests FAILED:") {
        section = "failed";
        rows = 0;
        return;
      }
      const item = ctestListItem.exec(text);
      if (section === "not-run" && (item?.[1] === "Skipped" || item?.[1] === "Disabled")) {
        notRun++;
        // CTest's printed passed count includes runtime skips but excludes disabled tests.
        if (item[1] === "Skipped") skipped++;
        return;
      }
      if (section === "failed" && item && item[1] !== "Skipped" && item[1] !== "Disabled") { rows++; return; }
    }
    summary = undefined;
  }

  function footer(): Footer | undefined {
    if (!summary || skipped > summary.counts.passed ||
        !(section === "total" || (section === "not-run" && notRun > 0 && summary.counts.failed === 0) ||
          (section === "failed" && rows === summary.counts.failed))) return;
    const { passed, failed } = summary.counts;
    return { line: summary.line, counts: { passed: passed - skipped, failed, ...(notRun ? { skipped: notRun } : {}) } };
  }
  return { observe, footer };
}

const playwrightStatus = /^(\d+) (passed|failed|flaky|skipped|did not run|interrupted)(?: \([^()]+\))?$/;
const cargoStatus = /^test result: (ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored; (\d+) measured; (\d+) filtered out(?:; finished in \d+(?:\.\d+)?s)?$/;
const dotnetStatus = /^(Passed!|Failed!)\s+-\s+Failed:\s*(\d+),\s*Passed:\s*(\d+),\s*Skipped:\s*(\d+),\s*Total:\s*(\d+),\s*Duration:\s*.+?\s+-\s+.+\.dll\s+\([^)]+\)$/;
const mavenStatus = /^\[(?:INFO|ERROR|WARNING)\] Tests run: (\d+), Failures: (\d+), Errors: (\d+), Skipped: (\d+)$/;

export function runnerLineReportsFailure(runner: TerminalTestRunner, line: string) {
  switch (runner) {
    case "jest": return /^(?:Tests|Test Suites):\s+.*\b[1-9]\d* failed\b/.test(line);
    case "vitest": return /^(?:Tests|Test Files)\s+.*\b[1-9]\d* failed\b/.test(line);
    case "dotnet": return /^Failed!\s+-\s+Failed:\s*\d+,/.test(line) || line === "Test Run Aborted.";
    case "maven": {
      const counts = mavenStatus.exec(line);
      return /^\[INFO\] BUILD FAILURE$/.test(line) || Number(counts?.[2] ?? 0) + Number(counts?.[3] ?? 0) > 0;
    }
    default: return false;
  }
}

export function cargoProgress(line: string) {
  return /^(?:Compiling \S+ v\S+|Finished .+ target\(s\) in .+|Running (?:unittests |tests[\\/]|.+ \(.+\.exe\))|Doc-tests \S+)/.test(line);
}

/** Track announced runs and their results across arbitrarily long intervening output. */
export function createRunnerReport(runner: TerminalTestRunner | undefined) {
  if (runner === "ctest") return createCTestReport();
  let announced = 0, expected = -1, completed = 0, lastResult = 0, invalid = false, results = false;
  const aggregate = { passed: 0, failed: 0, skipped: 0, deselected: 0 };
  function add(line: number, counts: Partial<typeof aggregate>) {
    for (const key of Object.keys(aggregate) as (keyof typeof aggregate)[]) {
      aggregate[key] += counts[key] ?? 0;
      if (!Number.isSafeInteger(aggregate[key])) invalid = true;
    }
    completed++;
    lastResult = line;
  }
  function observe({ text, line }: OutputLine) {
    if (runner === "cargo") {
      const run = /^running (\d+) tests?$/.exec(text);
      if (run) {
        if (expected >= 0) invalid = true;
        expected = Number(run[1]);
        announced++;
        return;
      }
      const outcome = cargoStatus.exec(text);
      if (!outcome) return;
      const [passed, failed, skipped, measured, deselected] = outcome.slice(2).map(Number);
      if (expected !== passed + failed + skipped || measured) invalid = true;
      expected = -1;
      add(line, { passed, failed, skipped, deselected });
    } else if (runner === "playwright") {
      const run = /^Running (\d+) tests? using \d+ workers?$/.exec(text);
      if (run) {
        if (announced) invalid = true;
        announced = Number(run[1]);
      }
    } else if (runner === "dotnet") {
      if (/^Test run for .+\.dll \([^)]+\)$/.test(text)) announced++;
      const outcome = dotnetStatus.exec(text);
      if (outcome) {
        const [failed, passed, skipped, total] = outcome.slice(2).map(Number);
        if (total !== failed + passed + skipped || !total || completed >= announced) invalid = true;
        add(line, { passed, failed, skipped });
      }
    } else if (runner === "maven") {
      if (/^\[INFO\] Reactor Summary\b/.test(text)) invalid = true;
      if (text === "[INFO] Results:") { results = true; return; }
      if (!results || /^\[INFO\]\s*$/.test(text)) return;
      results = false;
      const outcome = mavenStatus.exec(text);
      if (!outcome) return;
      const [total, failures, errors, skipped] = outcome.slice(1).map(Number);
      if (total < failures + errors + skipped) invalid = true;
      add(line, { passed: total - failures - errors - skipped, failed: failures + errors, skipped });
    }
  }

  function footer(tail: readonly OutputLine[], cargoTargets: number): Footer | undefined {
    const end = tail.at(-1);
    if (!end || invalid) return;
    if (runner === "jest") return jestFooter(tail);
    if (runner === "vitest") return vitestFooter(tail);
    if (runner === "unittest") return unittestFooter(tail);
    if (runner === "cargo" && cargoTargets !== announced) return;
    if (runner === "cargo" || runner === "dotnet") {
      if (announced > 0 && completed === announced && lastResult === end.line) return { counts: aggregate, line: lastResult };
      return;
    }
    if (runner === "playwright" && / \([\d.]+(?:ms|s|m)(?: [\d.]+s)?\)$/.test(end.text)) {
      let first = tail.length;
      while (first > 0 && (playwrightStatus.test(tail[first - 1].text) || /:\d+:\d+ › .+\s─+$/.test(tail[first - 1].text))) first--;
      const tallies = tail.slice(first).filter(({ text }) => playwrightStatus.test(text));
      const counts = readTallies(tallies.map(({ text }) => text.replace(/ \([^()]+\)$/, "")).join(", "), ", ",
        ["passed", "failed", "flaky", "skipped", "did not run", "interrupted"]);
      if (counts && !counts.get("did not run") && [...counts.values()].reduce((a, b) => a + b, 0) === announced) {
        return { counts: { passed: counts.get("passed") ?? 0, failed: counts.get("failed") ?? 0, skipped: counts.get("skipped") ?? 0,
          flaky: counts.get("flaky") ?? 0, ...(counts.get("interrupted") ? { cancelled: counts.get("interrupted") } : {}) }, line: end.line };
      }
    }
    if (runner === "maven" && completed === 1 && mavenBuildLine(tail)) return { counts: aggregate, line: lastResult };
  }
  return { observe, footer };
}
