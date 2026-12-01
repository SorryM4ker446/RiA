import assert from "node:assert/strict";
import { test } from "node:test";
import { createTerminalOutputReview } from "@/lib/terminal/native-output";

function review(command: string, stdout: string, stderr = "", exitCode = 0) {
  const capture = createTerminalOutputReview(command);
  // Native process chunks can end anywhere, including in the middle of a footer line.
  for (let i = 0; i < stdout.length; i += 13) capture.append("stdout", stdout.slice(i, i + 13));
  if (stderr) capture.append("stderr", stderr);
  return capture.finish(exitCode);
}

test("pytest reports the exact invocation and counts from quiet and normal footers", () => {
  for (const footer of ["1 passed, 1 deselected in 0.01s", "================ 1 passed, 1 deselected in 0.01s ================"]) {
    assert.deepEqual(review("python -m pytest -q test_sample.py -k test_pass", `.  [100%]\r\n${footer}\r\n\r\n`), {
      testSummary: { runner: "pytest", stream: "stdout", scope: "invocation", line: 2,
        counts: { passed: 1, failed: 0, skipped: 0, deselected: 1 } },
    });
  }
  assert.deepEqual(review("pytest -q", "2 deselected in 0.00s"), {});
  assert.deepEqual(review("pytest -q", "2 skipped in 0.10s"), {});
  assert.deepEqual(review("pytest -q", "1 passed, 1 error in 0.12s"), { outputReportsFailure: true });
  assert.deepEqual(review("pytest -q", "1 passed in 0.01s", "unresolved diagnostic"), {});
  assert.deepEqual(review("pytest -q", "1 passed in 0.01s", "", 1), {});
  assert.deepEqual(review("pytest -q", "1 passed in 0.01s\nunfinished"), {});
  assert.deepEqual(review("pytest -q", `${"a".repeat(4_000)}1 passed in 0.01s`), {});
  assert.equal(review("pytest -q", "123456789012\r\nprogress\rdone\r\n1 passed in 0.01s").testSummary?.line, 4);
});

test("Go recognizes one package result and keeps recursive, selected and empty runs scoped", () => {
  for (const footer of ["ok  \tria.probe\t0.321s", "ok  \tria.probe\t(cached)"]) {
    assert.deepEqual(review("go test .", footer), { testSummary: { runner: "go", stream: "stdout", scope: "package", package: "ria.probe", line: 1 } });
  }
  assert.deepEqual(review("go test . -run Absent", "ok  \tria.probe\t0.402s [no tests to run]"), {});
  assert.deepEqual(review("go test .", "?   \tria.probe\t[no test files]"), {});
  assert.deepEqual(review("go test ./...", "ok   ria.probe    0.3s\nok   ria.probe/next    0.2s"), {});
  assert.deepEqual(review("go test ./...", "FAIL ria.probe   0.3s\nok   ria.probe/next    0.2s\nFAIL"), { outputReportsFailure: true });
  assert.equal(review("go test -v .", "=== RUN   TestHistory\nFAIL\n--- PASS: TestHistory (0.00s)\nPASS\nok  ria.probe 0.3s").testSummary?.runner, "go");
  assert.equal(review("go test -v .", "FAIL fake.report 0.3s\nPASS\nok  ria.probe 0.3s").testSummary?.runner, "go");
});

const nodeFooter = ["tests 2", "suites 0", "pass 1", "fail 0", "cancelled 0", "skipped 1", "todo 0", "duration_ms 52.7136"];
const nodeOutput = (prefix: string) => nodeFooter.map(line => `${prefix} ${line}`).join("\n");

test("Node accepts complete spec and TAP summaries and keeps skips in the counts", () => {
  for (const prefix of ["ℹ", "#"]) {
    assert.deepEqual(review("node --test sample.test.cjs", nodeOutput(prefix)), { testSummary: {
      runner: "node", stream: "stdout", scope: "invocation", line: 8, counts: { passed: 1, failed: 0, cancelled: 0, skipped: 1, todo: 0 },
    } });
  }
  assert.equal(review(String.raw`& 'C:\Program Files\nodejs\node.exe' --test sample.test.cjs`, nodeOutput("#")).testSummary?.runner, "node");
  for (const stdout of [nodeOutput("#").split("\n").slice(2).join("\n"), nodeOutput("#").replace("tests 2", "tests 3"),
    nodeOutput("#").replace("pass 1", "pass 0").replace("skipped 1", "skipped 2"), nodeOutput("#").replace("\n# fail", "\n\n# fail")]) {
    assert.deepEqual(review("node --test sample.test.cjs", stdout), {});
  }
  const cancelled = nodeOutput("#").replace("pass 1", "pass 0").replace("cancelled 0", "cancelled 1");
  assert.deepEqual(review("node --test", cancelled), { outputReportsFailure: true });
});

test("only a direct runner's complete report qualifies as native test evidence", () => {
  for (const command of ["node custom.cjs", "npm test", "node --test && exit 0", "node --test | Out-Host", "node --test > test.log", "node --test $env:TEST_PATH", "node --test; echo done"]) {
    assert.deepEqual(review(command, nodeOutput("#")), {});
  }
  const stdout = `${"long progress\n".repeat(3_000)}\n# fail 1\n${"more progress\n".repeat(3_000)}\n${nodeOutput("#")}`;
  assert.equal(review("node --test", stdout).testSummary?.counts?.failed, 0);
  const failed = nodeOutput("#").replace("pass 1", "pass 0").replace("fail 0", "fail 1");
  assert.deepEqual(review("node --test", failed), { outputReportsFailure: true });
  assert.deepEqual(review("node --test", nodeOutput("#"), "BUILD FAILURE\n"), {});
  assert.equal(review("pytest -s -q", "1 failed in 0.01s\n.\n1 passed in 0.02s").testSummary?.counts?.passed, 1);
});

test("a command reading a historical report does not attribute its contents to the current run", () => {
  for (const command of ["Get-Content -LiteralPath ./report.txt", "cat ./report.txt"]) {
    for (const message of ["BUILD FAILED", "Tests: 18 passed, 1 failed", "# fail 1", "1 passed, 1 error in 0.12s"]) {
      assert.deepEqual(review(command, `Historical report\n${message}\nEnd of report\n`), {});
    }
  }
});

test("Playwright distinguishes printed status text from its final run tally", () => {
  const command = "playwright test";
  assert.equal(review(command, "Running 1 test using 1 worker\n1 failed\n  ok 1 history.spec.ts:1:1 › prints report\n\n  1 passed (1.1s)")
    .testSummary?.counts?.passed, 1);
  assert.deepEqual(review(command, "Running 1 test using 1 worker\n\n  1 failed (1.1s)"), { outputReportsFailure: true });
});

test("JavaScript reporters use the invocation's actual stream and account for skips and retries", () => {
  const jest = "Test Suites: 1 passed, 1 total\nTests:       1 skipped, 1 passed, 2 total\nSnapshots:   0 total\nTime:        0.33 s\nRan all test suites within paths \"jest.test.cjs\".";
  const vitest = "Test Files  1 passed (1)\n      Tests  1 passed | 1 skipped (2)\n   Start at  05:23:46\n   Duration  165ms (transform 49%, import 33%, tests 18%)";
  const playwright = "Running 3 tests using 1 worker\n\n  1 flaky\n    probe.spec.ts:8:3 › retry ──────\n  1 skipped\n  1 passed (381ms)";
  const cases = [
    ["npx --no-install jest --runInBand", "", jest, "jest", "stderr"],
    ["npm exec -- vitest run", vitest, "", "vitest", "stdout"],
    ["node ./node_modules/@playwright/test/cli.js test", playwright, "", "playwright", "stdout"],
  ] as const;
  for (const [command, stdout, stderr, runner, stream] of cases) {
    const summary = review(command, stdout, stderr).testSummary;
    assert.equal(summary?.runner, runner);
    assert.equal(summary?.stream, stream);
    assert.equal(summary?.counts?.passed, 1);
    assert.equal(summary?.counts?.skipped, 1);
    assert.equal(summary?.counts?.flaky, runner === "playwright" ? 1 : undefined);
  }
  assert.deepEqual(review("npm test", "", jest), {});
  assert.deepEqual(review("vitest run", vitest.replace("1 skipped (2)", "1 skipped (3)")), {});
  assert.deepEqual(review("playwright test", playwright.replace("1 skipped", "1 did not run")), {});
  assert.deepEqual(review("jest", "unreviewed output", jest), {});
});

test("unittest and CTest distinguish a completed run from no tests or a failure", () => {
  const separator = "----------------------------------------------------------------------";
  assert.deepEqual(review("python -m unittest", "", `${separator}\nRan 2 tests in 0.000s\n\nOK (skipped=1)`).testSummary?.counts,
    { passed: 1, failed: 0, skipped: 1 });
  assert.deepEqual(review("python -m unittest -v test_report.py", "test application output\n".repeat(400),
    `${separator}\nRan 3 tests in 0.001s\n\nOK (skipped=1)`).testSummary,
    { runner: "unittest", stream: "stderr", scope: "invocation", line: 4, counts: { passed: 2, failed: 0, skipped: 1 } });
  assert.deepEqual(review("python -m unittest", "", `${separator}\nRan 0 tests in 0.000s\nOK`), {});
  assert.deepEqual(review("python -m unittest", "", `${separator}\nRan 1 test in 0.000s\nFAILED (failures=1)`), { outputReportsFailure: true });
  assert.equal(review("python -m unittest", "", `FAILED (failures=1)\n.\n${separator}\nRan 1 test in 0.000s\nOK`)
    .testSummary?.counts?.passed, 1);
  assert.deepEqual(review("ctest -R smoke", "100% tests passed, 0 tests failed out of 2\n\nTotal Test time (real) =   0.31 sec").testSummary?.counts,
    { passed: 2, failed: 0 });
  assert.deepEqual(review("ctest -R absent", "", "No tests were found!!!"), {});
  assert.deepEqual(review("ctest", "0% tests passed, 1 tests failed out of 1", "Errors while running CTest"), {});
  assert.deepEqual(review("ctest", "100% tests passed, 0 tests failed out of 1\n\nTotal Test time (real) =   0.02 sec",
    "Errors while running CTest").testSummary?.counts, { passed: 1, failed: 0 });
  assert.deepEqual(review("ctest", "0% tests passed, 1 tests failed out of 1\n\nTotal Test time (real) =   0.02 sec\n\nThe following tests FAILED:\n  1 - example (Failed)",
    "Errors while running CTest"), { outputReportsFailure: true });
});

test("CTest retains complete summaries across long timing sections and failed-test lists", () => {
  const command = "ctest --output-on-failure";
  const time = "Total Test time (real) =   0.02 sec";
  const labels = ["Subproject Time Summary:", "cli = 0.02 sec*proc (1 test)", "Label Time Summary:",
    ...Array.from({ length: 100 }, (_, i) => `label ${i} = 0.02 sec*proc (1 test)`)];
  const failures = ["The following tests FAILED:", ...Array.from({ length: 100 }, (_, i) => `  ${i + 1} - example ${i} (Failed)`)];
  const skipped = ["The following tests did not run:", "1 - fixture (Skipped)", "2 - disabled (Disabled)"];
  const success = ["100% tests passed, 0 tests failed out of 2", ...labels, time, ...skipped];
  const failure = ["0% tests passed, 100 tests failed out of 100", ...labels, time, ...failures];
  assert.deepEqual(review(command, success.join("\n"), "Errors while running CTest").testSummary,
    { runner: "ctest", stream: "stdout", scope: "invocation", line: 1, counts: { passed: 1, failed: 0, skipped: 2 } });
  assert.deepEqual(review(command, failure.join("\n"), "", 8), { outputReportsFailure: true });
  assert.deepEqual(review(command, failure.slice(0, -1).join("\n")), {});
  assert.deepEqual(review(command, ["100% tests passed, 0 tests failed out of 1", ...labels, time, ...skipped].join("\n")), {});
  assert.deepEqual(review(command, ["100% tests passed, 0 tests failed out of 1", ...labels, "unexpected output", time].join("\n")), {});
  assert.deepEqual(review(command, [...success, "unexpected output"].join("\n")), {});
});

test("Cargo and VSTest account for each run across a long output", () => {
  const rustA = "running 2 tests\ntest result: ok. 1 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.00s";
  const rustB = "running 0 tests\ntest result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 1 filtered out; finished in 0.00s";
  const progress = "Finished `test` profile [unoptimized + debuginfo] target(s) in 0.02s\nRunning unittests src/lib.rs (target/debug/test.exe)\nDoc-tests probe";
  assert.deepEqual(review("cargo test", `${rustA}\n${"test diagnostic\n".repeat(2_000)}${rustB}`, progress).testSummary?.counts,
    { passed: 1, failed: 0, skipped: 1, deselected: 1 });
  const echoedReport = rustA.replace("running 2 tests\n", "running 2 tests\ntest result: FAILED.\n");
  assert.equal(review("cargo test", `${echoedReport}\n${rustB}`, progress).testSummary?.counts?.passed, 1);
  const failed = rustA.replace("result: ok. 1 passed; 0 failed", "result: FAILED. 0 passed; 1 failed");
  assert.deepEqual(review("cargo test", `${failed}\n${rustB}`, progress), { outputReportsFailure: true });
  assert.deepEqual(review("cargo test", `custom harness output\n${rustA}`, progress), {});
  assert.deepEqual(review("cargo test", `${rustA}\nrunning 3 tests`, progress), {});
  assert.deepEqual(review("cargo test", rustB, progress), {});
  const host = "Test run for probe.dll (.NETCoreApp,Version=v8.0)\n";
  const end = "Passed!  - Failed: 0, Passed: 1, Skipped: 1, Total: 2, Duration: < 1 ms - probe.dll (net8.0)";
  assert.deepEqual(review("dotnet test", `${host}${end}\n${host}${end}`).testSummary?.counts,
    { failed: 0, passed: 2, skipped: 2, deselected: 0 });
  assert.deepEqual(review("dotnet test", `${host}${host}${end}`), {});
});

const mavenBuild = "[INFO] BUILD SUCCESS\n[INFO] ---------------------\n[INFO] Total time:  1.4 s\n[INFO] Finished at: 2026-11-29T05:25:58-08:00\n[INFO] ---------------------";

test("native build outcomes preserve build scope even when no tests ran", () => {
  const gradle = "BUILD SUCCESSFUL in 1m 2s\n1 actionable task: 1 up-to-date";
  const ant = "BUILD SUCCESSFUL\nTotal time: 0 seconds";
  const cargo = "Finished \u0060dev\u0060 profile [unoptimized + debuginfo] target(s) in 0.02s";
  const dotnet = "Build succeeded.\n    0 Warning(s)\n    0 Error(s)\nTime Elapsed 00:00:01.12";
  for (const [command, stdout, stderr, runner] of [
    ["gradlew.bat build --console=plain", gradle, "", "gradle"], ["ant build", ant, "", "ant"],
    ["cargo build", "", cargo, "cargo"], ["dotnet build", dotnet, "", "dotnet"], ["mvn package", mavenBuild, "", "maven"],
  ]) {
    const result = review(command, stdout, stderr);
    assert.equal(result.buildSummary?.runner, runner);
    assert.equal(result.buildSummary?.scope, "build");
    assert.equal(result.testSummary, undefined);
  }
  assert.deepEqual(review("gradle build --dry-run", gradle), {});
  assert.deepEqual(review("gradle test", gradle), {});
  assert.deepEqual(review("dotnet build -t:Restore", dotnet), {});
  assert.deepEqual(review("ant build", `[junit] Tests run: 2, Failures: 1, Errors: 0, Skipped: 0\n${ant}`), { outputReportsFailure: true });
});

test("Maven test results require aggregate Surefire counts, including when the build ignores failures", () => {
  const results = "[INFO] Results:\n[INFO]\n[WARNING] Tests run: 2, Failures: 0, Errors: 0, Skipped: 1\n[INFO]\n";
  assert.equal(review("mvn test", `${results}${mavenBuild}`).testSummary?.counts?.passed, 1);
  assert.equal(review("mvn package", `${results}${mavenBuild}`).buildSummary?.runner, "maven");
  assert.deepEqual(review("mvn test", `[INFO] Reactor Summary:\n${results}${results}${mavenBuild}`), {});
  assert.deepEqual(review("mvn test -Dmaven.test.failure.ignore=true", `${results.replace("Failures: 0", "Failures: 1")}${mavenBuild}`), { outputReportsFailure: true });
});
