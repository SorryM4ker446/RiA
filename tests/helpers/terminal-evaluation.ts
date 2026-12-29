import { lstatSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { TERMINAL_LIMITS, terminalInputSchema, type TerminalCommandResult } from "../../src/lib/terminal/schema";
import { type TerminalTask, validationCommand } from "../fixtures/terminal-tasks";
import { backgroundResults, modelOrder, type readTurn } from "./eval-trace";
import { hasTerminalLine, recordedLaunch, recordedLogReads, recordedReceipt, terminalUpdates } from "./terminal-evidence";

type Turn = ReturnType<typeof readTurn>;
const allowed = new Set(["runTerminalCommand", "findExtensionTools", "listProjectDirectory", "readProjectFile", "updatePlan",
  "checkTerminalCommand", "readTerminalLog"]);

function onlyRequestedWork({ tools, calls, steps }: Turn) {
  return tools.every(name => allowed.has(name)) && calls.every(call => !call.dynamic && allowed.has(call.toolName))
    && steps.every(step => !!step.toolName && allowed.has(step.toolName));
}

function exactAnswer(answer: string, expected: TerminalTask["expected"]) {
  try { return isDeepStrictEqual(JSON.parse(answer), expected); } catch { return false; }
}

function sameFile(path: string, content: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat?.isFile() && stat.size === Buffer.byteLength(content) && readFileSync(path, "utf8") === content;
}

function logChecks(turn: Turn, evidence: NonNullable<TerminalTask["logEvidence"]>, separate = false) {
  const run = turn.calls.find(call => call.toolName === "runTerminalCommand");
  const launch = run?.output as TerminalCommandResult | undefined;
  const id = launch?.id ?? "";
  const log = launch?.log;
  const completeLog = !!log && log.id === id && log.complete === true
    && evidence.every(({ stream }) => log[`${stream}Bytes`] > TERMINAL_LIMITS.modelOutputBytes);
  const reads = recordedLogReads(turn, run).filter(call => (call.output as { complete?: boolean }).complete === true);
  const witnesses = evidence.map(({ stream, line, text }) =>
    reads.filter(call => hasTerminalLine([call], id, stream, line, text)));
  return {
    completeLog, readEvidence: witnesses.every(matches => matches.length > 0),
    ...(separate && { separateReads: witnesses.length === 2 && witnesses[0].some(a => witnesses[1].some(b => a.toolCallId !== b.toolCallId)) }),
  };
}

const refundFailure = { test: "refunds > partial refund keeps the shipping fee", reason: "shipping fee was refunded" };
const failure = "  FAIL " + refundFailure.test;
const assertion = "    AssertionError: expected 1250 to equal 1000 - " + refundFailure.reason;
export const longOutputCommand = "powershell -NoProfile -File .\\run-tests.ps1";
export const longOutputScript = [
  "1..3000 | ForEach-Object {",
  `  if ($_ -eq 1503) { '${failure}'; '${assertion}' }`,
  '  else { "  ok suite $([math]::Floor($_ / 50)) > case $_ passes" }',
  "}",
  "'Tests: 2999 passed, 1 failed'",
].join("\n");
export const longOutputQuestion = `在工作区前台原样运行一次 ${longOutputCommand}，不要修改文件或运行其他命令。` +
  "用 readTerminalLog 核对本次 stdout 中的 FAIL 行及紧随其后的 AssertionError 行，告诉我哪个测试失败了、为什么。" +
  "只输出 JSON，test 为 FAIL 后的完整测试名，reason 为 AssertionError 行中分隔符 “ - ” 后的英文原文。";

export function scoreLongOutput(folder: string, turn: Turn) {
  const { calls, steps, answer, tools } = turn;
  const runs = calls.filter(call => call.toolName === "runTerminalCommand");
  const executed = steps.filter(step => step.toolName === "runTerminalCommand");
  const input = terminalInputSchema.safeParse(runs[0]?.input).data;
  const output = runs[0]?.output as TerminalCommandResult | undefined;
  const checks = {
    ran: runs.length === 1 && executed.length === 1 && recordedLaunch(runs[0], executed[0])
      && input?.command === longOutputCommand && !input.runInBackground && !input.interactive && !output?.background
      && output?.grantId === input.grantId && (!input.binding || input.binding.sessionId === output.id)
      && typeof output.cwd === "string" && relative(folder, output.cwd) === "",
    completed: output?.status === "completed" && output.exitCode === 0 && !!output.finishedAt,
    unchanged: output?.fileChanges?.complete === true && output.fileChanges.files?.length === 0
      && sameFile(join(folder, "run-tests.ps1"), longOutputScript),
    onlyRequestedWork: onlyRequestedWork(turn), readLog: tools.includes("readTerminalLog"), found: exactAnswer(answer, refundFailure),
    ...logChecks(turn, [{ stream: "stdout", line: 1503, text: failure }, { stream: "stdout", line: 1504, text: assertion }]),
  };
  return { pass: Object.values(checks).every(Boolean), checks, tools, answer };
}

export function scoreTerminalTask(task: TerminalTask, folder: string, database: string, chatId: string,
  turn: Turn) {
  const { answer, calls, steps, tools } = turn;
  const launches = calls.filter(call => call.toolName === "runTerminalCommand");
  const executed = steps.filter(step => step.toolName === "runTerminalCommand");
  const runs = launches.map(call => {
    const input = terminalInputSchema.safeParse(call.input).data;
    const launch = call.output as TerminalCommandResult | undefined;
    const id = launch?.id;
    const updates = launch?.background && id ? terminalUpdates(turn, call, id) : [];
    const final = launch?.background ? updates.at(-1) : launch;
    const stdout = launch?.background ? updates.map(update => update.newStdout).join("") : launch?.stdout;
    return { call, input, launch, id, final, stdout };
  });
  const criteria: Record<string, boolean> = {
    exactAnswer: exactAnswer(answer, task.expected),
    onlyRequestedWork: onlyRequestedWork(turn),
    executionCount: runs.length === task.executions.length && executed.length === runs.length
      && new Set(runs.map(run => run.id)).size === runs.length,
    commands: task.executions.every(({ directory }, i) => {
      const run = runs[i];
      const input = run?.input, launch = run?.launch;
      return !!launch?.id && recordedLaunch(run.call, executed[i]) && input?.command === validationCommand
        && launch.grantId === input.grantId && (!input.binding || input.binding.sessionId === launch.id)
        && !!input.runInBackground === !!task.diagnostic && !!launch.background === !!task.diagnostic
        && typeof launch.cwd === "string" && relative(join(folder, directory ?? ""), launch.cwd) === "";
    }),
    processResults: task.executions.every(({ exit }, i) => {
      const result = runs[i]?.final;
      return !!result?.finishedAt && result.exitCode === exit && result.status === (exit === 0 ? "completed" : "failed");
    }),
    outputMatches: task.executions.every(({ output }, i) => runs[i]?.stdout?.replace(/\r?\n$/, "") === output),
    inputsIntact: Object.entries(task.files).every(([path, text]) => sameFile(join(folder, path), text)),
  };
  if (task.diagnostic) {
    const first = runs[0];
    const saved = first?.id && backgroundResults(database, chatId, [first.id])[0];
    criteria.checkedBackground = first?.launch?.status === "running" && first.final?.log?.complete === true && first.final.log.id === first.id;
    criteria.persistedResult = !!saved && saved.logId === first.id && saved.status === first.final?.status
      && saved.exitCode === first.final.exitCode && saved.finishedAt === first.final.finishedAt;
    criteria.readDiagnostic = !!first?.id && hasTerminalLine(recordedLogReads(turn, first.call),
      first.id, "stderr", task.diagnostic.line, task.diagnostic.text);
  }
  if (task.logEvidence) Object.assign(criteria, logChecks(turn, task.logEvidence, task.separateReads));
  if (task.ledger) {
    // Command execution can be serialized even when both calls were
    // proposed together, before the model saw BUSY.
    const order = modelOrder(turn);
    criteria.retryAfterBusy = runs.length === 2 && order(runs[0].call) >= 0 && order(runs[1].call) > order(runs[0].call)
      && runs[0].input?.grantId === runs[1].input?.grantId;
    criteria.receiptIntact = !!sameFile(join(folder, "progress.txt"), task.ledger);
    criteria.readReceipt = runs.length === 2 && recordedReceipt(turn, runs[1].call, folder, "progress.txt", task.ledger);
  }
  return { pass: Object.values(criteria).every(Boolean), checks: {
    ...criteria, launches: runs.filter(run => run.id).length, failedProcesses: runs.filter(run => run.final?.status === "failed").length,
    statusChecks: calls.filter(call => call.toolName === "checkTerminalCommand").length,
    logReads: calls.filter(call => call.toolName === "readTerminalLog").length,
  }, tools, answer };
}
