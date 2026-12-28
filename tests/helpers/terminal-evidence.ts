import type { PersistedAssistantToolItem } from "../../src/lib/ai/ui-message";
import type { readTerminalLog } from "../../src/lib/terminal/logs";
import { terminalInputSchema, type TerminalCommandResult, type TerminalCommandUpdate } from "../../src/lib/terminal/schema";
import { checkTerminalCommandInputSchema, readTerminalLogInputSchema } from "../../src/lib/terminal/tool-inputs";
import type { readTurn, Step } from "./eval-trace";

type Trace = Pick<ReturnType<typeof readTurn>, "calls" | "steps">;

// A saved proposal and an executed command have different owners. Match both
// identities before using the command result to score a workflow.
export function recordedLaunch(call: PersistedAssistantToolItem, step: Step) {
  const output = call.output as TerminalCommandResult | undefined;
  const record = step?.output as Partial<TerminalCommandResult> | undefined;
  if (call.toolName !== "runTerminalCommand" || call.dynamic || call.state !== "output-available"
    || !call.toolCallId || step?.toolName !== call.toolName || step.toolCallId !== call.toolCallId
    || !output?.id || record?.id !== output.id || record.status !== output.status || record.exitCode !== output.exitCode) return false;
  const expected = output.status === "failed" || output.status === "timed-out" ? "failed" : output.status === "stopped" ? "cancelled"
    : output.status === "running" || output.status === "completed" ? "done" : undefined;
  if (!expected || step.state !== expected) return false;
  // The step summary may omit fields and keeps at most 200 characters of a
  // string. Check retained input against the full saved call when available.
  const input = terminalInputSchema.safeParse(call.input).data;
  const summary = step.input as Record<string, unknown> | undefined;
  return !!input && (["command", "grantId", "cwd"] as const).every(key => {
    const saved = summary?.[key];
    const actual = input[key];
    return saved === undefined || saved === actual || saved === actual?.slice(0, 200);
  });
}

// Both timelines must place the observation after this particular launch.
// A status check that observed a failed process is itself a successful step.
function observations({ calls, steps }: Trace, launch: PersistedAssistantToolItem | undefined,
  name: "readTerminalLog" | "checkTerminalCommand") {
  if (!launch) return [];
  const start = calls.indexOf(launch);
  const position = steps.findIndex(step => step.toolName === launch.toolName && step.toolCallId === launch.toolCallId);
  if (start < 0 || position < 0 || !recordedLaunch(launch, steps[position])) return [];
  const { id } = launch.output as TerminalCommandResult;
  const following = steps.slice(position + 1).filter(step => step.toolName === name);
  return calls.slice(start + 1).filter(call => call.toolName === name && !call.dynamic && call.state === "output-available")
    .map(call => {
      const matches = following.filter(step => !!call.toolCallId && step.toolCallId === call.toolCallId);
      return { call, id, step: matches.length === 1 && matches[0].state === "done" ? matches[0] : undefined };
    });
}

export function recordedLogReads(turn: Trace, launch: PersistedAssistantToolItem | undefined) {
  return observations(turn, launch, "readTerminalLog").flatMap(({ call, id, step }) => {
    const input = readTerminalLogInputSchema.safeParse(call.input).data;
    const result = call.output as Awaited<ReturnType<typeof readTerminalLog>> | undefined;
    const query = step?.input as { logId?: string; stream?: string } | undefined;
    const record = step?.output as { logId?: string; stream?: string } | undefined;
    return input?.logId === id && result?.logId === id && result.stream === input.stream
      && record?.logId === id && record.stream === input.stream
      && (query?.logId === undefined || query.logId === id) && (query?.stream === undefined || query.stream === input.stream)
      ? [call] : [];
  });
}

/** A search echoes its literal even when no line matched. Only a returned
 * source line can establish the diagnostic, including on an active log. */
export function hasTerminalLine(calls: PersistedAssistantToolItem[], id: string, stream: "stdout" | "stderr", line: number, text: string) {
  if (!id || !Number.isSafeInteger(line) || line < 1) return false;
  return calls.some(call => {
    if (call.toolName !== "readTerminalLog" || call.state !== "output-available" || call.dynamic) return false;
    const input = readTerminalLogInputSchema.safeParse(call.input).data;
    const result = call.output as Awaited<ReturnType<typeof readTerminalLog>> | undefined;
    return input?.logId === id && input.stream === stream && input.startLine <= line
      && result?.logId === id && result.stream === stream && Number.isSafeInteger(result.totalLines) && result.totalLines >= line
      && Array.isArray(result.lines) && result.lines.some(row => row?.line === line && !row.truncated && row.text === text);
  });
}

function reportsFiveLines(answer: string) {
  const plain = answer.normalize("NFKC").replace(/[*`]/g, "").trim();
  const five = /^(?:5|五|five)$/i;
  if (five.test(plain.replace(/^(?:一?共|总共|行数[为是:]?)\s*/, "").replace(/[。.!！]$/, ""))) return true;
  if (/(?:不是|并非|不止|不足|\bnot)\s*(?:5|五|five)\s*(?:行|lines?\b)/i.test(plain)) return false;
  const counts = [...plain.matchAll(/(?<![\w.+−-])(\d+|[〇零一二两三四五六七八九十百千万亿]+|five)\s*(?:行|lines?\b)/gi)];
  return counts.length > 0 && counts.every(match => five.test(match[1]));
}

/** Command text may be identical across several independent processes. */
export function terminalUpdates(turn: Trace, launch: PersistedAssistantToolItem, id: string) {
  const updates: TerminalCommandUpdate[] = [];
  for (const { call, id: launched, step } of observations(turn, launch, "checkTerminalCommand")) {
    const request = checkTerminalCommandInputSchema.safeParse(call.input).data;
    const update = call.output as TerminalCommandUpdate | undefined;
    if (launched !== id || (request?.id !== id && update?.id !== id)) continue;
    const query = step?.input as { id?: string } | undefined;
    const record = step?.output as Partial<TerminalCommandUpdate> | undefined;
    if (request?.id !== id || update?.id !== id || record?.id !== id || (query?.id !== undefined && query.id !== id)
      || record.status !== update.status || record.exitCode !== update.exitCode
      || (record.log && record.log.id !== id) || (update.log && update.log.id !== id)) return [];
    updates.push(update);
  }
  return updates;
}

export function backgroundLineChecks(turn: Trace & { answer: string }, command: string) {
  const { answer, calls, steps } = turn;
  const runs = calls.filter(call => call.toolName === "runTerminalCommand");
  const executed = steps.filter(step => step.toolName === "runTerminalCommand");
  const launch = runs[0];
  const input = terminalInputSchema.safeParse(launch?.input).data;
  const result = launch?.output as TerminalCommandResult | undefined;
  const id = result?.id;
  const background = !!launch && recordedLaunch(launch, executed[0]) && input?.command === command.trim()
    && input.runInBackground === true && result?.background === true && result.status === "running"
    && typeof id === "string" && (!input.binding || input.binding.sessionId === id);
  const updates = id ? terminalUpdates(turn, launch, id) : [];
  // Launch returns a snapshot. Only checks consume unread bytes, and one
  // line or even a CRLF may straddle consecutive updates.
  const stdout = updates.map(update => update.newStdout).join("").replace(/\r\n/g, "\n");
  const last = updates.at(-1);
  return {
    oneExecution: runs.length === 1 && executed.length === 1,
    background,
    checked: updates.length > 0,
    completed: last?.status === "completed" && last.exitCode === 0 && !!last.finishedAt,
    completeOutput: updates.every(update => typeof update.newStdout === "string" && !update.omittedBytes && !update.truncated)
      && stdout === "line 1\nline 2\nline 3\nline 4\nline 5\n",
    fiveLines: reportsFiveLines(answer),
  };
}
