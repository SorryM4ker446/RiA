import { join, relative } from "node:path";
import type { PersistedAssistantToolItem } from "../../src/lib/ai/ui-message";
import { projectRelativeName } from "../../src/lib/local-files/safe-path";
import { readProjectFileToolInput } from "../../src/lib/project-files/inputs/file";
import type { readProjectFile } from "../../src/lib/project-files/service";
import { contentHash } from "../../src/lib/project-files/text";
import { isTerminalDiagnosticLine } from "../../src/lib/terminal/diagnostic-lines";
import type { readTerminalLog } from "../../src/lib/terminal/logs";
import { terminalInputSchema, type TerminalCommandResult, type TerminalCommandUpdate } from "../../src/lib/terminal/schema";
import { checkTerminalCommandInputSchema, readTerminalLogInputSchema, TERMINAL_LOG_LIMITS } from "../../src/lib/terminal/tool-inputs";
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
  name: "readTerminalLog" | "checkTerminalCommand" | "readProjectFile") {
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

/** A receipt can be read a page at a time. Each contributing page must
 * describe the same saved file version after the command that wrote it. */
export function recordedReceipt(turn: Trace, launch: PersistedAssistantToolItem, folder: string, name: string, text: string) {
  const grantId = (launch.output as TerminalCommandResult | undefined)?.grantId;
  if (!grantId) return false;
  const hash = contentHash(Buffer.from(text));
  const lines = text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  const seen = new Set<number>();
  for (const { call, step } of observations(turn, launch, "readProjectFile")) {
    const input = readProjectFileToolInput.safeParse(call.input).data;
    const query = step?.input as { grantId?: string; path?: string } | undefined;
    const record = step?.output as { grantId?: string; path?: string; hash?: string } | undefined;
    const page = call.output as Awaited<ReturnType<typeof readProjectFile>> | undefined;
    if (!input || input.grantId !== grantId || (input.expectedHash && input.expectedHash !== hash)
      || query?.grantId !== grantId || query.path !== input.path.slice(0, 200)
      || record?.grantId !== grantId || record.path !== name || record.hash !== hash
      || page?.grantId !== grantId || page.path !== name || page.status !== "ok" || page.hash !== hash
      || !Array.isArray(page.lines)) continue;
    try {
      if (relative(join(folder, name), join(folder, projectRelativeName(folder, input.path)))) continue;
    } catch { continue; }
    for (const row of page.lines) {
      if (row?.line >= input.startLine && row.line < input.startLine + input.lineCount && !row.truncated
        && (row.startColumn ?? 1) === 1 && row.text === lines[row.line - 1]) seen.add(row.line);
    }
  }
  return lines.every((_, i) => seen.has(i + 1));
}

export function recordedLogReads(turn: Trace, launch: PersistedAssistantToolItem | undefined) {
  return observations(turn, launch, "readTerminalLog").flatMap(({ call, id, step }) => {
    const input = readTerminalLogInputSchema.safeParse(call.input).data;
    const result = call.output as Awaited<ReturnType<typeof readTerminalLog>> | undefined;
    const query = step?.input as { logId?: string; stream?: string; search?: string } | undefined;
    const record = step?.output as { logId?: string; stream?: string; search?: string; matchedLines?: number[] } | undefined;
    const matched = record?.matchedLines;
    return input?.logId === id && result?.logId === id && result.stream === input.stream
      && record?.logId === id && record.stream === input.stream
      && (query?.logId === undefined || query.logId === id) && (query?.stream === undefined || query.stream === input.stream)
      && (query?.search === undefined || query.search === input.search) && (record.search === undefined || record.search === input.search)
      && (matched === undefined || (Array.isArray(matched) && Array.isArray(result.lines)
        && matched.length === result.lines.length && result.lines.every((row, i) => matched[i] === row?.line)))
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
    if (input?.logId !== id || input.stream !== stream || input.startLine > line
      || result?.logId !== id || result.stream !== stream || !Number.isSafeInteger(result.totalLines) || result.totalLines < line) return false;
    if (input.search !== result.search || (input.search && !text.toLocaleLowerCase().includes(input.search.toLocaleLowerCase()))) return false;
    if (input.diagnostics !== result.diagnostics || (input.diagnostics && !isTerminalDiagnosticLine(text))) return false;
    const limit = input.search || input.diagnostics ? Math.min(input.lineCount, TERMINAL_LOG_LIMITS.searchMatches) : input.lineCount;
    if (!Array.isArray(result.lines) || result.lines.length > limit || text.length > TERMINAL_LOG_LIMITS.lineCharacters) return false;
    // The reader backs up one UTF-16 unit when a column splits a surrogate pair.
    if (line === input.startLine && text && input.startColumn && input.startColumn > 1
      && !(input.startColumn === 2 && /^[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(text))) return false;
    if (input.tail && line <= result.totalLines - input.lineCount) return false;
    if (!input.search && !input.diagnostics && !input.tail && line >= input.startLine + input.lineCount) return false;
    return result.lines.some(row => row?.line === line && !row.truncated && row.text === text);
  });
}

function reportsFiveLines(answer: string) {
  const plain = answer.normalize("NFKC").replace(/[*`]/g, "").trim().replace(/[。.!]$/, "").trim();
  const five = /^(?:5|五|five)$/i;
  if (five.test(plain.replace(/^(?:一?共|总共|行数[为是:]?)\s*/, ""))) return true;
  const counts = [...plain.matchAll(/(?<![\w.+−-])(\d+|[〇零一二两三四五六七八九十百千万亿]+|five)\s*(?:行|lines?\b)/gi)];
  const otherCount = /\b(?:zero|one|two|three|four|six|seven|eight|nine|ten|eleven|twelve|[a-z]+teen|(?:twen|thir|for|fif|six|seven|eigh|nine)ty)\s+lines?\b/i;
  if (!counts.length || counts.some(match => !five.test(match[1])) || otherCount.test(plain)) return false;
  // A later denial can contradict an otherwise affirmative count.
  if (/(?:没(?:有)?|未|无)(?:正常|成功)?(?:输出|打印|产生|运行)/.test(plain)
    || /\b(?:nothing|none|no (?:output|lines?)|did(?: not|n['’]t))(?=$|[.,!]|\s+(?:print|produce|output|run)\b)/i.test(plain)) return false;
  // Look for a count tied to output. The command name and any explanation
  // can vary, but a prediction, question or reference to a file is not a result.
  return plain.split(/[;；。!\n]|\.\s+/).some(part => {
    const clause = part.trim();
    if (/[?吗]|是否|不|并非|预计|预期|可能|应该|如果|左右|(?:将|会)(?:输出|打印|产生)/.test(clause)
      || /\b(?:not|if|maybe|might|would|should|could|expected|expecting)\b/i.test(clause)) return false;
    if (/^(?:[五5]\s*行|(?:5|five)\s*lines(?: in total| of output)?)$/i.test(clause)) return true;
    return /(?:输出|打印|产生|行数|共|共计|总计|合计)(?:了|为|是)?\s*:?\s*[五5]\s*行/.test(clause)
      || /\b(?:printed|produced|output|wrote|returned):?\s+(?:a total of |exactly |was )?(?:5|five)\s*lines\b/i.test(clause);
  });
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
