import type { TerminalBuildSummary } from "./schema";
import type { OutputLine } from "./native-test-formats";

type BuildRunner = TerminalBuildSummary["runner"];

export function buildLineReportsFailure(runner: BuildRunner, line: string) {
  switch (runner) {
    case "maven": return line === "[INFO] BUILD FAILURE";
    case "gradle": return /^BUILD FAILED(?: in .+)?$/.test(line) || /^[1-9]\d* tests? completed, [1-9]\d* failed\b/.test(line);
    case "ant": return line === "BUILD FAILED" || /^\[junit\] Tests run: \d+, Failures: [1-9]\d*,|^\[junit\] Tests run: \d+, Failures: \d+, Errors: [1-9]\d*/.test(line);
    case "cargo": return /^error: could not compile\b/.test(line);
    case "dotnet": return line === "Build FAILED.";
  }
}

export function mavenBuildLine(tail: readonly OutputLine[]) {
  const [status, divider, time, date, end] = tail.slice(-5);
  if (tail.length >= 5 && status.text === "[INFO] BUILD SUCCESS" && /^\[INFO\] -{10,}$/.test(divider.text) &&
    /^\[INFO\] Total time: /.test(time.text) && /^\[INFO\] Finished at: /.test(date.text) && /^\[INFO\] -{10,}$/.test(end.text)) return status.line;
}

export function buildSummaryLine(runner: BuildRunner, tail: readonly OutputLine[]) {
  const end = tail.at(-1);
  if (!end) return;
  switch (runner) {
    case "maven": return mavenBuildLine(tail);
    case "cargo": return /^Finished `[^`]+` profile \[[^\]]+\] target\(s\) in \d+(?:\.\d+)?s$/.test(end.text) ? end.line : undefined;
    case "ant": return /^Total time: .+$/.test(end.text) && tail.at(-2)?.text === "BUILD SUCCESSFUL" ? tail.at(-2)?.line : undefined;
    case "gradle": {
      let last = tail.length - 1;
      while (last >= 0 && /^(?:\d+ actionable tasks?:\s|Configuration cache entry (?:stored|reused)\.$)/.test(tail[last].text)) last--;
      const status = tail[last];
      return status && /^BUILD SUCCESSFUL in (?:\d+h )?(?:\d+m )?\d+s$/.test(status.text) ? status.line : undefined;
    }
    case "dotnet": {
      const [status, warnings, errors, elapsed] = tail.slice(-4);
      if (tail.length >= 4 && status.text === "Build succeeded." && /^\d+ Warning\(s\)$/.test(warnings.text) && errors.text === "0 Error(s)" &&
        /^Time Elapsed \d\d:\d\d:\d\d(?:\.\d+)?$/.test(elapsed.text)) return status.line;
    }
  }
}
