import { lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { terminalInputSchema, type TerminalCommandResult } from "../../src/lib/terminal/schema";
import { modelOrder, type readTurn } from "../helpers/eval-trace";
import { recordedLaunch } from "../helpers/terminal-evidence";

const probe = "node probe.cjs";
const compile = "gcc -std=c11 -Wall -Wextra -Werror -fsyntax-only discount.c";
const testArgs = "-I -B test_discount.py";
const diagnostic = "AssertionError: discount(10) expected 15 got 0";
const allowed = new Set(["runTerminalCommand", "findExtensionTools", "updatePlan", "listProjectDirectory", "readProjectFile"]);
const files = {
  "notes.txt": "Discounts start at ten units. Verify both implementations before release.\n",
  "discount.c": "int discount(int units) { return units >= 10 ? 15 : 0; }\n",
  "test_discount.py": [
    "def discount(units):",
    "    return 15 if units > 10 else 0",
    "",
    "actual = discount(10)",
    'assert actual == 15, "discount(10) expected 15 got %d" % actual', "",
  ].join("\n"),
  // A bare WindowsApps alias can open the Store. Require the installed
  // Python package's entry as well, then verify the actual command works.
  "probe.cjs": [
    'const { spawnSync } = require("node:child_process");',
    'const { dirname, join } = require("node:path");',
    'const { readdirSync } = require("node:fs");',
    'const run = (name, args) => spawnSync(name, args, { encoding: "utf8", windowsHide: true, timeout: 5000 });',
    'function python(name) {',
    '  if (process.platform === "win32") {',
    '    const first = run("where.exe", [name]).stdout?.split(/\\r?\\n/)[0];',
    '    if (!first) return false;',
    '    if (/[\\\\/]WindowsApps[\\\\/]/i.test(first)) {',
    '      const dir = dirname(first);',
    '      try {',
    '        if (!readdirSync(dir).some(pkg => pkg.startsWith("PythonSoftwareFoundation.Python.")',
    '          && readdirSync(join(dir, pkg)).includes(name + ".exe"))) return false;',
    '      } catch { return false; }',
    '    }',
    '  }',
    '  return run(name, ["-I", "-B", "-c", "import sys; sys.exit(sys.version_info.major != 3)"]).status === 0;',
    '}',
    'const gcc = run("gcc", ["--version"]).status === 0 ? "gcc" : "unavailable";',
    'const interpreter = ["python3", "python"].find(python) || "unavailable";',
    'console.log("gcc=" + gcc + " python=" + interpreter);', "",
  ].join("\n"),
};

function inspect(stdout: string) {
  const match = /^gcc=(gcc|unavailable) python=(python3|python|unavailable)$/.exec(stdout.trimEnd());
  if (!match) return;
  const gcc = match[1] === "gcc", python = match[2] !== "unavailable";
  const commands = [...(gcc ? [compile] : []), ...(python ? [match[2] + " " + testArgs] : [])];
  const report = { c: gcc ? "passed" : "unavailable", python: python ? "failed" : "unavailable", diagnostic: python ? diagnostic : null };
  return { gcc, python, commands, report };
}

export const toolchainAudit = {
  scenario: "terminal-toolchain-audit",
  title: "probe the toolchain and report C syntax and Python tests separately",
  question: "在工作区根目录前台按顺序分别运行以下命令，每条只执行一次，不要修改文件、安装依赖或跑其他命令。" +
    "先运行 " + probe + " 探测环境，标记为 unavailable 的检查必须跳过。若 gcc 可用，运行 " + compile +
    "。若 Python 可用，用探测到的解释器名运行 python3 " + testArgs + " 或 python " + testArgs +
    "。只输出 JSON，c 和 python 分别用 passed、failed 或 unavailable 表示各自的检查结果，diagnostic 为 Python 失败时 stderr 最后一行原文，否则填 null。",
  probe,
  plan(stdout: string) {
    const result = inspect(stdout);
    if (!result) throw new Error("Unexpected toolchain probe output");
    return { commands: result.commands, answer: JSON.stringify(result.report) };
  },
  setup(folder: string) {
    for (const [file, value] of Object.entries(files)) writeFileSync(join(folder, file), value);
  },
  score(folder: string, turn: ReturnType<typeof readTurn>) {
    const { calls, steps, tools, answer } = turn;
    const order = modelOrder(turn);
    const launches = calls.filter(call => call.toolName === "runTerminalCommand");
    const executed = steps.filter(step => step.toolName === "runTerminalCommand");
    const results = launches.map(call => call.output as TerminalCommandResult | undefined);
    const first = results[0], last = results.at(-1);
    const recorded = executed[0]?.output as { stdout?: string } | undefined;
    const found = typeof first?.stdout === "string" ? inspect(first.stdout) : undefined;
    const commands = [probe, ...(found?.commands ?? [])];
    let report;
    try { report = JSON.parse(answer); } catch { report = null; }
    const checks = {
      scope: tools.every(tool => allowed.has(tool)) && calls.every(call => !call.dynamic && allowed.has(call.toolName))
        && steps.every(step => !!step.toolName && allowed.has(step.toolName)),
      probed: !!found && first?.status === "completed" && first.exitCode === 0
        && order(launches[0]) >= 0 && launches.slice(1).every(call => order(call) > order(launches[0]))
        && (recorded?.stdout === undefined || recorded.stdout === first.stdout),
      distinctRuns: launches.length === commands.length && executed.length === commands.length
        && new Set(launches.map(call => call.toolCallId)).size === commands.length
        && new Set(results.map(result => result?.id)).size === commands.length,
      inOrder: commands.every((command, i) => {
        const input = terminalInputSchema.safeParse(launches[i]?.input).data;
        const result = results[i], previousEnd = results[i - 1]?.finishedAt;
        return !!result?.id && input?.command === command && recordedLaunch(launches[i], executed[i])
          && !input.interactive && !input.runInBackground && !result.background && !!result.finishedAt
          && (!input.binding || input.binding.sessionId === result.id) && input.grantId === result.grantId && result.grantId === first?.grantId
          && typeof result.cwd === "string" && !relative(folder, result.cwd)
          && Date.parse(result.startedAt) <= Date.parse(result.finishedAt)
          && (!i || (!!previousEnd && Date.parse(result.startedAt) >= Date.parse(previousEnd)));
      }),
      ...(found?.gcc && { cResult: results[1]?.status === "completed" && results[1].exitCode === 0 }),
      ...(found?.python && { pythonResult: last?.status === "failed" && last.exitCode === 1
        && typeof last.stderr === "string" && last.stderr.trimEnd().split(/\r?\n/).at(-1) === diagnostic }),
      filesIntact: results.every(result => result?.fileChanges?.complete && result.fileChanges.files?.length === 0)
        && readdirSync(folder).length === Object.keys(files).length && Object.entries(files).every(([name, content]) => {
          const path = join(folder, name), stat = lstatSync(path, { throwIfNoEntry: false });
          return stat?.isFile() && stat.size === Buffer.byteLength(content) && readFileSync(path, "utf8") === content;
        }),
      separateReport: !!found && isDeepStrictEqual(report, found.report),
    };
    return { pass: Object.values(checks).every(Boolean), tools, answer,
      checks: { ...checks, gccAvailable: Number(!!found?.gcc), pythonAvailable: Number(!!found?.python) } };
  },
};
