import { cargoProgress, createRunnerReport, runnerLineReportsFailure, type OutputLine } from "./native-test-formats";
import { buildLineReportsFailure, buildSummaryLine } from "./native-build-formats";
import type { TerminalBuildSummary, TerminalTestRunner, TerminalTestSummary } from "./schema";

type Stream = TerminalTestSummary["stream"];
type Invocation = { runner?: TerminalTestRunner; build?: TerminalBuildSummary["runner"]; singlePackage?: true };
const wordCharacters = String.raw`\p{L}\p{M}\p{N}_./\\:=,+@%\-`;
const commandWord = `[${wordCharacters}]+|'[${wordCharacters} ]+'|"[${wordCharacters} ]+"`;
const literalCommand = new RegExp(`^(?:${commandWord})(?:[ \\t]+(?:${commandWord}))*$`, "u");
const commandWords = new RegExp(commandWord, "gu");
const commandName = (value: string) => value.toLowerCase().split(/[/\\]/).at(-1)?.replace(/\.(?:exe|cmd|bat|ps1)$/, "");

// Only recognize a direct invocation with literal arguments. Shell wrappers and
// scripts can run additional work, change the exit code or print their own footer.
function terminalInvocation(command: string): Invocation | undefined {
  const body = command.trim().replace(/^&[ \t]+/, "");
  if (!literalCommand.test(body) || /[\r\n]/.test(command)) return;
  const words = body.match(commandWords);
  if (!words || words.some(word => word.startsWith("@"))) return;
  const [program, ...args] = words.map(arg => arg.replace(/^["']|["']$/g, ""));
  let executable = commandName(program);
  if (executable === "npx" || (executable === "npm" && args[0] === "exec" && args[1] === "--")) {
    if (executable === "npm") args.splice(0, 2);
    if (args[0] === "--no-install") args.shift();
    if (!/^(?:jest|vitest|playwright)$/.test(args[0] ?? "")) return;
    executable = args.shift();
  }
  if (executable === "pytest") return { runner: "pytest" };
  if (/^(?:python(?:3(?:\.\d+)?)?|py)$/.test(executable ?? "") && args[0] === "-m" && (args[1] === "pytest" || args[1] === "unittest")) return { runner: args[1] };
  if (executable === "node" && args[0] === "--test") return { runner: "node" };
  if (executable === "node" && args[0]) {
    const cli = /(?:^|\/)node_modules\/(jest\/bin\/jest\.js|vitest\/vitest\.mjs|(?:@playwright\/test|playwright)\/cli\.js)$/.exec(args[0].replaceAll("\\", "/"));
    if (cli) {
      executable = cli[1].startsWith("jest/") ? "jest" : cli[1].startsWith("vitest/") ? "vitest" : "playwright";
      args.shift();
    }
  }
  if (executable === "jest") return { runner: "jest" };
  if (executable === "vitest" && (args[0] === "run" || args.includes("--run"))) return { runner: "vitest" };
  if (executable === "playwright" && args[0] === "test") return { runner: "playwright" };
  if (executable === "cargo" && args[0] === "test") return { runner: "cargo" };
  if (executable === "cargo" && args[0] === "build") return { build: "cargo" };
  if (executable === "ctest" && !args.includes("--build-and-test") && !args.includes("-S") && !args.includes("-SP")) return { runner: "ctest" };
  if (executable === "dotnet" && args[0] === "test") return { runner: "dotnet" };
  if (executable === "dotnet" && args[0] === "build" && !args.some(arg => /^(?:[-/](?:t|target)[:=]?|--target(?:=|$))/i.test(arg))) return { build: "dotnet" };
  if (executable === "mvn" || executable === "mvnw") {
    const checksTests = args.some(arg => ["test", "package", "verify", "install"].includes(arg));
    const builds = args.some(arg => ["compile", "package", "verify", "install"].includes(arg));
    if (checksTests || builds) return { ...(checksTests ? { runner: "maven" } : {}), ...(builds ? { build: "maven" } : {}) };
  }
  if ((executable === "gradle" || executable === "gradlew") && !args.some(arg => /^(?:-m|--dry-run|--task-graph)(?:=|$)/.test(arg)) &&
    args.some(arg => /(?:^|:)(?:assemble|build|compileJava|jar)$/.test(arg))) return { build: "gradle" };
  if (executable === "ant" && (args.length === 0 || args.some(arg => /^(?:build|compile|dist|jar|package)$/.test(arg)))) return { build: "ant" };
  if (executable !== "go" || args[0] !== "test") return;
  const selectors = args.slice(1).filter(arg => !/^(?:-v|-count=\d+)$/.test(arg));
  const singlePackage = selectors.length === 0 || (selectors.length === 1 && /^[\w./-]+$/.test(selectors[0]) &&
    !selectors[0].startsWith("-") && !selectors[0].includes("...") && !selectors[0].endsWith(".go") &&
    !["all", "std", "cmd"].includes(selectors[0]));
  return { runner: "go", ...(singlePackage ? { singlePackage: true } : {}) };
}

function pytestCounts(line: string) {
  const body = /^=+\s+(.+?)\s+=+$/.exec(line)?.[1] ?? line;
  const footer = /^((?:\d+ (?:passed|failed|errors?|skipped|xfailed|xpassed|deselected|warnings?))(?:, \d+ (?:passed|failed|errors?|skipped|xfailed|xpassed|deselected|warnings?))*) in \d+(?:\.\d+)?s(?: \([^()]+\))?$/.exec(body);
  if (!footer) return;
  const counts = new Map<string, number>();
  for (const item of footer[1].split(", ")) {
    const [count, status] = item.split(" ");
    const number = Number(count);
    if (counts.has(status) || !Number.isSafeInteger(number)) return;
    counts.set(status, number);
  }
  const count = (status: string) => counts.get(status) ?? 0;
  return { passed: count("passed"), failed: count("failed") + count("error") + count("errors"), skipped: count("skipped"),
    deselected: count("deselected"), ...(count("xfailed") ? { xfailed: count("xfailed") } : {}), ...(count("xpassed") ? { xpassed: count("xpassed") } : {}) };
}

const nodeCount = /^([ℹ#])\s+(tests|suites|pass|fail|cancelled|skipped|todo) (\d+)$/;
const goPackageFailure = /^FAIL\s+\S+\s+(?:\d+(?:\.\d+)?s|\[[^\]]+\])$/;

function nodeCounts(lines: readonly string[]) {
  const duration = /^([ℹ#])\s+duration_ms \d+(?:\.\d+)?$/.exec(lines.at(-1) ?? "");
  if (!duration || lines.length < 8) return;
  const fields = ["tests", "suites", "pass", "fail", "cancelled", "skipped", "todo"];
  const counts = lines.slice(-8, -1).map((line, i) => {
    const match = nodeCount.exec(line);
    return match?.[1] === duration[1] && match[2] === fields[i] ? Number(match[3]) : NaN;
  });
  const [tests, , passed, failed, cancelled, skipped, todo] = counts;
  if (!counts.every(Number.isSafeInteger) || tests !== passed + failed + cancelled + skipped + todo) return;
  return { passed, failed, cancelled, skipped, todo };
}

/** Retain only complete footer lines and explicit failure signals during capture. */
export function createTerminalOutputReview(command: string) {
  const invocation = terminalInvocation(command);
  const report = createRunnerReport(invocation?.runner);
  const reportStream: Stream = invocation?.runner === "jest" || invocation?.runner === "unittest" || invocation?.build === "cargo" ? "stderr" : "stdout";
  const footer: OutputLine[] = [];
  const partial = { stdout: "" as string | null, stderr: "" as string | null };
  const afterCarriageReturn = { stdout: false, stderr: false };
  const maxLine = 2_048;
  let reportLines = 0, cargoTargets = 0, failed = false, hasOtherOutput = false;

  function finishLine(stream: "stdout" | "stderr") {
    const line = partial[stream]?.trim();
    partial[stream] = "";
    if (!invocation) return;
    if (line && ((invocation.runner && runnerLineReportsFailure(invocation.runner, line)) ||
      (invocation.build && buildLineReportsFailure(invocation.build, line)))) failed = true;
    if (stream !== reportStream) {
      if (line && invocation.runner === "cargo" && cargoProgress(line)) {
        if (/^(?:Running |Doc-tests )/.test(line)) cargoTargets++;
      } else if (line !== "") hasOtherOutput = true;
      return;
    }
    reportLines++;
    if (line === "") return;
    // An overlong line still occupies a footer position and cannot match a summary.
    const entry = { text: line ?? "", line: reportLines };
    footer.push(entry);
    if (footer.length > 12) footer.shift();
    report.observe(entry);
  }

  function append(stream: "stdout" | "stderr", chunk: string) {
    if (!chunk) return;
    // Use the same CR, LF and CRLF boundaries as the saved log reader.
    const separator = /\r\n?|\n/g;
    let start = afterCarriageReturn[stream] && chunk.startsWith("\n") ? 1 : 0;
    afterCarriageReturn[stream] = chunk.endsWith("\r");
    while (start < chunk.length) {
      separator.lastIndex = start;
      const newline = separator.exec(chunk);
      const end = newline?.index ?? chunk.length;
      const previous = partial[stream];
      if (previous !== null) partial[stream] = previous.length + end - start > maxLine ? null : previous + chunk.slice(start, end);
      if (!newline) break;
      finishLine(stream);
      start = separator.lastIndex;
    }
  }

  function finish(exitCode: number | null) {
    for (const stream of ["stdout", "stderr"] as const) if (partial[stream] !== "") finishLine(stream);
    const runner = invocation?.runner;
    const footerLine = footer.at(-1)?.line ?? 0;
    const finalLine = footer.at(-1)?.text ?? "";
    const lastEight = footer.slice(-8);
    const native = report.footer(footer, cargoTargets);
    // Test bodies can print counters verbatim. They count as runner evidence
    // only when the reporter actually closes with a recognized summary.
    const counts = runner === "pytest" ? pytestCounts(finalLine) : runner === "node" ?
      (lastEight.every(({ line }, i) => line === footerLine - lastEight.length + 1 + i) ? nodeCounts(lastEight.map(entry => entry.text)) : undefined) : native?.counts;
    const summaryFailed = runner === "go"
      ? goPackageFailure.test(finalLine) || (finalLine === "FAIL" && footer.some(({ text }) => goPackageFailure.test(text)))
      : counts && (counts.failed > 0 || ("cancelled" in counts && counts.cancelled));
    const result: { outputReportsFailure?: true; testSummary?: TerminalTestSummary; buildSummary?: TerminalBuildSummary } =
      failed || summaryFailed ? { outputReportsFailure: true } : {};
    // CTest can write diagnostics to stderr. unittest writes its report to stderr
    // while test code can write ordinary output to stdout.
    if (result.outputReportsFailure || (hasOtherOutput && runner !== "ctest" && runner !== "unittest") || exitCode !== 0 || !invocation) return result;
    if (invocation.build) {
      const line = buildSummaryLine(invocation.build, footer);
      if (line) result.buildSummary = { runner: invocation.build, stream: reportStream, line, scope: "build" };
    }
    if (!invocation.runner) return result;
    const common = { runner: invocation.runner, stream: reportStream, line: footerLine };
    if (invocation.runner === "go") {
      const match = invocation.singlePackage && /^ok\s+(\S+)\s+(?:\(cached\)|\d+(?:\.\d+)?s)$/.exec(finalLine);
      // A single-package invocation reports exactly one package status.
      if (match && !footer.slice(0, -1).some(({ text }) => /^(?:ok|\?)\s+/.test(text))) result.testSummary = { ...common, scope: "package", package: match[1] };
      return result;
    }
    if (counts && Number.isSafeInteger(counts.passed) && counts.passed > 0) {
      result.testSummary = { ...common, line: native?.line ?? footerLine, scope: "invocation", counts };
    }
    return result;
  }

  return { append, finish };
}
