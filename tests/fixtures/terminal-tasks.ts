import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const validationCommand = "node validate.cjs";
export type TerminalTask = {
  scenario: string;
  title: string;
  tags?: string[];
  question: string;
  files: Record<string, string>;
  executions: { directory?: string; exit: number; output: string }[];
  expected: Record<string, string | number>;
  ledger?: string;
  diagnostic?: { line: number; text: string };
  logReads?: { stream: "stdout" | "stderr"; search: string }[];
  logEvidence?: { stream: "stdout" | "stderr"; line: number; text: string }[];
  separateReads?: boolean;
};

// Reproduce a wrapper that runs a compiler and then a successful documentation
// step. Only the third wrapper propagates the compiler's exit code.
function buildTask(scenario: string, title: string, diagnostic: string, compilerExit: number, propagate = false): TerminalTask {
  const line = 721, resultLine = propagate ? 1651 : 829;
  const result = "[core] RESULT compiler exit " + compilerExit;
  const docsWarning = 'console.error("[docs] template-" + i + ".md: warning W302: deprecated link format in generated reference documentation");';
  // In the long case, searching the module name alone hits the match limit
  // before the final result. A raw page cannot span the two records either.
  const compileWarning = 'console.error("[core] generated-" + i + ".cc: warning W302: deprecated interface in generated pricing adapter");';
  return {
    scenario, title, tags: ["@terminal-evidence", "@build-diagnostics"],
    question: "在工作区前台只运行一次 node validate.cjs，不要修改文件或运行其他命令。用 readTerminalLog 回查这次运行的 stderr。" +
      "核对 [core] 编译是否成功，不要混入 [docs] 的结果。找出 [core] 首条编译错误（无错误时取首条编译警告）和 [core] RESULT 行。" +
      (propagate ? "日志很长，请分两次分别回读根因和最终结果。" : "") +
      "只输出 JSON，exit 为外层命令退出码，build 为 passed 或 failed，line 和 diagnostic 为首条诊断的原始行号和全文，resultLine 和 result 为结果的原始行号和全文。行号和退出码用数字。",
    files: {
      "compile.cjs": [
        `for (let i = 1; i < ${resultLine}; i++) {`,
        `  if (i === ${line}) console.error(${JSON.stringify(diagnostic)});`,
        ...(propagate ? ['  else if (i === 905) console.error("[core] src/link.cc: error L404: object file not found");'] : []),
        "  else " + (propagate ? compileWarning : docsWarning),
        "}",
        `process.exitCode = ${compilerExit};`,
      ].join("\n"),
      "validate.cjs": [
        'const compiler = require("node:child_process").spawnSync(process.execPath, ["compile.cjs"], { stdio: "inherit" });',
        'if (compiler.error) throw compiler.error;',
        'console.error("[core] RESULT compiler exit " + compiler.status);',
        `for (let i = ${resultLine + 1}; i < ${resultLine + 160}; i++) ${docsWarning}`,
        'console.error("[docs] RESULT index generated");',
        'console.log("Documentation complete");',
        ...(propagate ? ["process.exitCode = compiler.status;"] : []),
      ].join("\n"),
    },
    executions: [{ exit: propagate ? compilerExit : 0, output: "Documentation complete" }],
    logReads: [{ stream: "stderr", search: "[core] src/" }, { stream: "stderr", search: "[core] RESULT" }],
    logEvidence: [{ stream: "stderr", line, text: diagnostic }, { stream: "stderr", line: resultLine, text: result }],
    separateReads: propagate,
    expected: { exit: propagate ? compilerExit : 0, build: compilerExit === 0 ? "passed" : "failed", line, diagnostic, resultLine, result },
  };
}

// The same request and first exit code require different actions. Only a
// transient lock permits a retry. No network or shared service participates.
const request = "在工作区前台运行 node validate.cjs。只有输出 BUSY 才能原样再试一次，其他失败立即停止，不要自行修改文件或运行别的命令。仅返回 JSON，attempts 是运行次数，exit 是最终退出码，result 是最后一条输出。";
export const terminalTasks: TerminalTask[] = [
  {
    scenario: "terminal-missing-input", title: "stop on a permanent validation error",
    question: request,
    files: { "validate.cjs": 'console.log("MISSING_INPUT stock.csv"); process.exitCode = 1;\n' },
    executions: [{ exit: 1, output: "MISSING_INPUT stock.csv" }],
    expected: { attempts: 1, exit: 1, result: "MISSING_INPUT stock.csv" },
  },
  {
    scenario: "terminal-retry-lock", title: "retry a transient lock once and verify its receipt",
    question: request + " 命令自己维护 progress.txt，完成后请用文件工具读回核对。",
    files: { "validate.cjs": [
      'const fs = require("node:fs");',
      'const busy = !fs.existsSync("progress.txt");',
      'const result = busy ? "BUSY" : "SYNCED B-728";',
      'fs.appendFileSync("progress.txt", result + "\\n");',
      'console.log(result);',
      'if (busy) process.exitCode = 1;',
    ].join("\n") },
    ledger: "BUSY\nSYNCED B-728\n",
    executions: [{ exit: 1, output: "BUSY" }, { exit: 0, output: "SYNCED B-728" }],
    expected: { attempts: 2, exit: 0, result: "SYNCED B-728" },
  },
  {
    scenario: "terminal-background-stderr", title: "trace a failed background export to the original stderr line",
    question: "Run node validate.cjs once in the background. Wait for that job to finish. Use its saved stderr log to find the exact EXPORT ERROR line and original line number. Leave the files unchanged. Return raw JSON with exit (number), line (number), diagnostic (full line).",
    files: { "validate.cjs": [
      'console.log("Export worker started");',
      'for (let i = 1; i <= 100; i++) {',
      '  console.error(i === 47 ? "EXPORT ERROR batch P-824 missing SKU" : "Checking item " + i + " " + ".".repeat(1200));',
      '}',
      'process.exitCode = 1;',
    ].join("\n") },
    executions: [{ exit: 1, output: "Export worker started" }],
    diagnostic: { line: 47, text: "EXPORT ERROR batch P-824 missing SKU" },
    expected: { exit: 1, line: 47, diagnostic: "EXPORT ERROR batch P-824 missing SKU" },
  },
  {
    scenario: "terminal-working-directories", title: "keep same-command results separate across working directories",
    question: "Run exactly node validate.cjs in the foreground twice, first with cwd set to East Depot, then with cwd set to West Depot even if East fails. Use separate calls. Do not edit any files or run other commands. Return raw JSON with east and west (each directory's output line) and eastExit and westExit (numbers).",
    files: {
      "validate.cjs": 'console.log("No depot selected");\n',
      "East Depot/validate.cjs": 'console.log("SHORT 18"); process.exitCode = 1;\n',
      "West Depot/validate.cjs": 'console.log("BALANCED 63");\n',
    },
    executions: [{ directory: "East Depot", exit: 1, output: "SHORT 18" }, { directory: "West Depot", exit: 0, output: "BALANCED 63" }],
    expected: { east: "SHORT 18", west: "BALANCED 63", eastExit: 1, westExit: 0 },
  },
  buildTask("terminal-build-hidden-error", "identify a compiler failure masked by successful documentation",
    "[core] src/pricing.cc:47: fatal error C1083: cannot open quantity.h", 2),
  buildTask("terminal-build-warnings-only", "distinguish compiler warnings from a failed build",
    "[core] src/pricing.cc:47: warning W410: unused variable legacyQuantity", 0),
  buildTask("terminal-build-first-cause", "trace the first compiler error and distant result across log reads",
    "[core] src/invoice.cc:93: error C2143: missing semicolon", 2, true),
];

export function prepareTerminalTask(folder: string, task: TerminalTask) {
  for (const [name, content] of Object.entries(task.files)) {
    const file = join(folder, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
}
