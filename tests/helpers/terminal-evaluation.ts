import { lstatSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { terminalInputSchema, type TerminalCommandResult } from "../../src/lib/terminal/schema";
import { type TerminalTask, validationCommand } from "../fixtures/terminal-tasks";
import { backgroundResults, type readTurn } from "./eval-trace";
import { hasTerminalLine, recordedLaunch, terminalUpdates } from "./terminal-evidence";

function sameFile(path: string, content: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat?.isFile() && stat.size === Buffer.byteLength(content) && readFileSync(path, "utf8") === content;
}

export function scoreTerminalTask(task: TerminalTask, folder: string, database: string, chatId: string,
  { answer, calls, steps, tools }: ReturnType<typeof readTurn>) {
  const launches = calls.filter(call => call.toolName === "runTerminalCommand");
  const executed = steps.filter(step => step.toolName === "runTerminalCommand");
  const runs = launches.map(call => {
    const input = terminalInputSchema.safeParse(call.input).data;
    const launch = call.output as TerminalCommandResult | undefined;
    const id = launch?.id;
    const updates = id ? terminalUpdates(calls, call, id) : [];
    const final = launch?.background ? updates.at(-1) : launch;
    const stdout = launch?.background ? updates.map(update => update.newStdout).join("") : launch?.stdout;
    return { call, input, launch, id, final, stdout };
  });
  let parsed: unknown;
  try { parsed = JSON.parse(answer); } catch { /* The requested raw JSON is invalid. */ }
  const allowed = new Set(["runTerminalCommand", "findExtensionTools", "listProjectDirectory", "readProjectFile", "updatePlan",
    "checkTerminalCommand", "readTerminalLog"]);
  const criteria: Record<string, boolean> = {
    exactAnswer: isDeepStrictEqual(parsed, task.expected),
    onlyRequestedWork: tools.every(name => allowed.has(name)) && calls.every(call => allowed.has(call.toolName)),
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
    criteria.checkedBackground = first?.launch?.status === "running" && first.final?.log?.id === first.id;
    criteria.persistedResult = !!saved && saved.logId === first.id && saved.status === first.final?.status
      && saved.exitCode === first.final.exitCode && saved.finishedAt === first.final.finishedAt;
    criteria.readDiagnostic = !!first?.id && hasTerminalLine(calls.slice(calls.indexOf(first.call) + 1),
      first.id, "stderr", task.diagnostic.line, task.diagnostic.text);
  }
  if (task.ledger) {
    criteria.receiptIntact = !!sameFile(join(folder, "progress.txt"), task.ledger);
    criteria.readReceipt = runs.length === 2 && calls.slice(calls.indexOf(runs[1].call) + 1).some(call => {
      const result = call.output as { path?: string; lines?: { text: string }[] } | undefined;
      return call.toolName === "readProjectFile" && call.state === "output-available" && result?.path === "progress.txt"
        && Array.isArray(result.lines) && result.lines.map(line => line.text).join("\n").trimEnd() === task.ledger!.trimEnd();
    });
  }
  return { pass: Object.values(criteria).every(Boolean), checks: {
    ...criteria, launches: runs.filter(run => run.id).length, failedProcesses: runs.filter(run => run.final?.status === "failed").length,
    statusChecks: calls.filter(call => call.toolName === "checkTerminalCommand").length,
    logReads: calls.filter(call => call.toolName === "readTerminalLog").length,
  }, tools, answer };
}
