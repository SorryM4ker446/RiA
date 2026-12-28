import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const validationCommand = "node validate.cjs";
export type TerminalTask = {
  scenario: string;
  title: string;
  question: string;
  files: Record<string, string>;
  executions: { directory?: string; exit: number; output: string }[];
  expected: Record<string, string | number>;
  ledger?: string;
  diagnostic?: { line: number; text: string };
};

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
];

export function prepareTerminalTask(folder: string, task: TerminalTask) {
  for (const [name, content] of Object.entries(task.files)) {
    const file = join(folder, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
}
