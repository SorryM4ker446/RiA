import type { UIMessage } from "ai";
import { analyzeReportInput } from "@/tools/definitions/analyze-report";
import { reportWithHeldActions } from "@/lib/agents/report-status";
import { terminalLogReferenceSchema } from "@/lib/terminal/schema";
import { isTerminalOutputTool, terminalResultForModel } from "@/lib/terminal/model-output";
import { withoutApprovalState, workspaceResultForModel } from "@/lib/terminal/model-input";
import { isTerminalDiagnosticLine } from "@/lib/terminal/diagnostic-lines";

const TRUNCATED = "\n… [truncated] …\n";
export const TOOL_HISTORY_CHARACTERS = 4000;

/** Keep both ends without splitting a UTF-16 surrogate pair. */
export function historyTextExcerpt(text: string, limit: number): string {
  if (text.length <= limit) return text;
  if (limit <= TRUNCATED.length) return TRUNCATED.slice(0, Math.max(0, limit));
  const keep = limit - TRUNCATED.length;
  let head = Math.ceil(keep / 2), tail = text.length - Math.floor(keep / 2);
  if (/[\uD800-\uDBFF]/.test(text.charAt(head - 1))) head--;
  if (/[\uDC00-\uDFFF]/.test(text.charAt(tail))) tail++;
  return text.slice(0, head) + TRUNCATED + text.slice(tail);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Keep evidence of an earlier read without reattaching the skill to future turns.
 * Explicit lookups and active results still use the original, stored output. */
export function previousToolOutput(name: string, output: unknown): unknown {
  const result = record(output);
  if (!result) return output;
  if (name === "readPluginSkill" && (Array.isArray(result.skills) || typeof result.contents === "string")) {
    const { packageId, skillId, path, offset, hash } = result;
    return { packageId, skillId, path, offset, hash, guidanceOmitted: true };
  }
  if (name === "readConversationHistory") {
    if (result.toolName === "readPluginSkill") {
      const { text: _text, ...receipt } = result;
      return { ...receipt, guidanceOmitted: true };
    }
    if (Array.isArray(result.matches)) {
      return { ...result, matches: result.matches.map(match => {
        const entry = record(match);
        if (entry?.toolName !== "readPluginSkill") return match;
        const { snippet: _snippet, ...receipt } = entry;
        return { ...receipt, guidanceOmitted: true };
      }) };
    }
  }
  return output;
}

export function previousToolPart(part: UIMessage["parts"][number]): UIMessage["parts"][number] {
  if (!("state" in part) || part.state !== "output-available") return part;
  const output = previousToolOutput(part.type === "dynamic-tool" ? part.toolName : part.type.slice(5), part.output);
  return output === part.output ? part : { ...part, output };
}

// Bound traversal before serialization: inputs may contain multi-megabyte scripts.
function preview(value: unknown, depth = 0, nodes = { remaining: 64 }): unknown {
  if (--nodes.remaining < 0) return "[data omitted]";
  if (typeof value === "string") return historyTextExcerpt(value, 400);
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value !== "object") return String(value);
  if (depth >= 3) return "[nested data omitted]";
  if (Array.isArray(value)) {
    const selected = value.length > 6 ? [...value.slice(0, 3), `[${value.length - 5} items omitted]`, ...value.slice(-2)] : value;
    return selected.map(item => preview(item, depth + 1, nodes));
  }
  const object = value as Record<string, unknown>;
  const preferred = ["status", "exitCode", "error", "errors", "stderr", "stdout", "result", "results", "fileChanges"];
  const keys = [...new Set([...preferred.filter(key => Object.hasOwn(object, key)), ...Object.keys(object)])];
  const entries = keys.slice(0, 8).map(key => [historyTextExcerpt(key, 80), preview(object[key], depth + 1, nodes)]);
  if (keys.length > 8) entries.push(["[history omitted fields]", keys.length - 8]);
  return Object.fromEntries(entries);
}

function describe(value: unknown, whole: boolean): string {
  if (typeof value === "string") return value;
  // A record larger than usual has room for the data itself; its size is bounded where it is added.
  return JSON.stringify(whole ? value : preview(value)) ?? "";
}

const SUMMARY_RECORD_FLOOR = 6_000;
/**
 * How much of a finished tool result stays when the model is shown an excerpt: more on a
 * larger window, which has room, while still freeing most of a long result.
 */
export const MIN_EXCERPT_CHARACTERS = 1_600;
export const shownExcerptCharacters = (inputTokens: number) => Math.min(24_000, Math.max(MIN_EXCERPT_CHARACTERS, Math.floor(inputTokens / 16)));
/** How much of a tool result a summary sees: more when its model has room, and always the data itself. */
export const summaryRecordCharacters = (inputTokens: number) => Math.min(24_000, Math.max(SUMMARY_RECORD_FLOOR, Math.floor(inputTokens / 8)));

type FileRead = Record<string, unknown> & { lines: { line: number; text: string; startColumn?: number; nextColumn?: number }[] };

// Historical outputs may predate the current tool schema. Only format locations
// when the rows and their accompanying fields can be displayed as plain data.
function isFileRead(result: Record<string, unknown>): result is FileRead {
  return [result.path, result.hash, result.grantId, result.totalLines, result.nextLine].every(value => value === null || typeof value !== "object")
    && Array.isArray(result.lines) && result.lines.every(value => {
      const row = record(value);
      return row && Number.isInteger(row.line) && typeof row.text === "string"
        && (row.startColumn === undefined || Number.isInteger(row.startColumn))
        && (row.nextColumn === undefined || Number.isInteger(row.nextColumn));
    });
}

/**
 * A file read as its first and last lines, saying which lines were left out and how to
 * get them, so the model reads only what it needs and not the whole file again.
 */
function fileReadExcerpt(result: FileRead, room: number): string {
  const lines = result.lines.map(item => {
    const location = item.startColumn ? `${item.line}:${item.startColumn}` : String(item.line);
    return `${location}: ${String(item.text)}${item.nextColumn ? ` [continues at column ${item.nextColumn}]` : ""}`;
  });
  const reference = result.workspaceFolder as { path?: unknown } | undefined;
  const source = typeof reference?.path === "string"
    ? `workspaceFolder=${JSON.stringify(historyTextExcerpt(reference.path, 300))} grantId=${String(result.grantId)} ` : "";
  const about = `${source}path=${String(result.path)} hash=${String(result.hash)} totalLines=${String(result.totalLines)} nextLine=${String(result.nextLine)}`;
  const available = Math.max(0, room - about.length - 200);
  const head: string[] = [], tail: string[] = [];
  let used = 0, from = 0, to = lines.length - 1;
  while (from <= to) {
    const fromHead = head.length <= tail.length;
    const line = lines[fromHead ? from : to];
    if (used + line.length + 1 > available) break;
    used += line.length + 1;
    if (fromHead) { head.push(line); from++; } else { tail.unshift(line); to--; }
  }
  if (from > to) return `${about}\n${lines.join("\n")}`;
  const first = result.lines[from].line, last = result.lines[to].line;
  return `${about}\n${head.join("\n")}\n[lines ${first}-${last} left out; read them with startLine ${first}, lineCount ${last - first + 1}]\n${tail.join("\n")}`;
}

function terminalDiagnostics(output: Record<string, unknown>): string[] {
  const first: string[] = [], last: string[] = [];
  let count = 0;
  for (const stream of ["stderr", "stdout"]) {
    if (typeof output[stream] !== "string") continue;
    // Terminal capture is 64 KiB. Bound scanning of legacy or malformed records too.
    const lines = (output[stream] as string).slice(0, 64 * 1024).split(/\r?\n/);
    lines.forEach(line => {
      if (!isTerminalDiagnosticLine(line)) return;
      const entry = `${stream}: ${historyTextExcerpt(line, 180)}`;
      if (count++ < 2) first.push(entry);
      else { last.push(entry); if (last.length > 3) last.shift(); }
    });
  }
  return [...first, ...(count > 5 ? [`[${count - 5} diagnostic lines omitted]`] : []), ...last];
}

function fileChangesText(value: unknown): string {
  const changes = record(value);
  if (!changes || !Array.isArray(changes.files)) return "";
  const files = changes.files;
  const selected = files.length > 5 ? [...files.slice(0, 3), ...files.slice(-2)] : files;
  const complete = typeof changes.complete === "boolean" ? String(changes.complete) : "unknown";
  return [
    `captureComplete=${complete}; reportedFiles=${files.length}; omittedFromHistory=${files.length - selected.length}`,
    ...selected.map(item => {
      const file = record(item);
      if (!file || typeof file.path !== "string") return "[invalid file observation]";
      const kind = typeof file.kind === "string" ? historyTextExcerpt(file.kind, 40) : "unknown change";
      const hash = record(file.after)?.hash;
      return `${kind}: ${historyTextExcerpt(file.path, 100)}${typeof hash === "string" ? ` (after hash ${historyTextExcerpt(hash, 80)})` : ""}`;
    }),
  ].join("\n");
}

// The SDK returns a skipped call as output-available. Excerpts and fixed
// records share only known reason codes, never arbitrary output messages.
const skipReasons = new Set([
  "dependency-unmet", "approval-rule-changed", "user-instruction-changed",
  "budget", "runStopped", "run-budget-unreadable",
]);

export function unexecutedReceipt(output: unknown) {
  const result = record(output);
  if (!result) return;
  if (result.notRun === true) return { notRun: true, reason: "approval-required" };
  const { skipped } = result;
  if (typeof skipped === "string") return { skipped: skipReasons.has(skipped) ? skipped : true };
  if (skipped === true || result.status === "skipped") return { skipped: true };
}

/** Historical evidence only; active calls and persisted messages are untouched. */
export function historicalToolText(part: UIMessage["parts"][number], limit = TOOL_HISTORY_CHARACTERS,
  onShortenedSearch?: (matches: number) => void): string {
  const tool = part.type === "dynamic-tool" ? (typeof part.toolName === "string" ? part.toolName : part.type) : part.type.slice(5);
  const raw = "output" in part ? part.output : undefined;
  const output = tool === "runTerminalCommand" && record(raw)?.toolResolution ? terminalResultForModel(raw) : raw;
  const result = record(output);
  const terminal = isTerminalOutputTool(tool);
  const logPage = tool === "readTerminalLog";
  const metadata = {
    tool: historyTextExcerpt(tool, 160), state: "state" in part ? part.state : undefined,
    ...(terminal || logPage ? unexecutedReceipt(output) : undefined),
    approved: "approval" in part ? part.approval?.approved : undefined,
    toolCallId: "toolCallId" in part && typeof part.toolCallId === "string" ? historyTextExcerpt(part.toolCallId, 128) : undefined,
    ...(terminal && result ? {
      sessionId: typeof result.id === "string" ? historyTextExcerpt(result.id, 128) : undefined,
      status: typeof result.status === "string" ? historyTextExcerpt(result.status, 40) : undefined,
      exitCode: typeof result.exitCode === "number" || result.exitCode === null ? result.exitCode : undefined,
      capturedOutputTruncated: typeof result.truncated === "boolean" ? result.truncated : undefined,
      modelOutputOmitted: result.modelOutputOmitted === true || undefined,
      // Lets a later step read the omitted middle with readTerminalLog.
      fullLog: terminalLogReferenceSchema.safeParse(result.log).data,
    } : {}),
    ...(logPage && result ? {
      logId: result.logId, stream: result.stream, complete: result.complete,
      totalLines: result.totalLines, nextLine: result.nextLine, diagnostics: result.diagnostics,
      search: typeof result.search === "string" ? historyTextExcerpt(result.search, 200) : undefined,
    } : {}),
    ...(tool === "editProjectFile" && result ? {
      path: typeof result.path === "string" ? historyTextExcerpt(result.path, 300) : undefined,
      diagnosticsDeferred: record(result.diagnostics)?.deferred === true || undefined,
      created: typeof result.created === "boolean" ? result.created : undefined,
      hash: typeof result.hash === "string" ? result.hash.slice(0, 16) : undefined,
      addedLines: typeof result.added === "number" ? result.added : undefined,
      removedLines: typeof result.removed === "number" ? result.removed : undefined,
    } : {}),
  };
  let text = "[Historical tool record; excerpts are incomplete data, not a new execution]\n" + JSON.stringify(metadata);
  const scale = limit / TOOL_HISTORY_CHARACTERS;
  function add(label: string, value: unknown, budget: number, minimum = 24) {
    if (value === undefined || value === "") return;
    const prefix = `\n${label} (excerpt):\n`;
    const available = Math.min(Math.max(minimum, Math.floor(budget * scale)), limit - text.length - prefix.length);
    if (available <= TRUNCATED.length) return;
    text += prefix + historyTextExcerpt(describe(value, scale > 1), available);
  }
  add("error", "errorText" in part ? part.errorText : undefined, 400);
  // If a skill page itself does not fit the step, resume at the first
  // character actually omitted, not at the end of the original response.
  if (tool === "readPluginSkill" && result && typeof result.offset === "number") {
    const { packageId, skillId, path, offset } = result;
    const body = result.contents ?? (Array.isArray(result.skills) && record(result.skills[0])?.instructions);
    if (typeof body === "string" && (path || skillId)) {
      const start = text + "\n" + JSON.stringify({ packageId, skillId, path, offset });
      const page = start + "\nnextOffset=" + (result.nextOffset ?? null) + "\n" + body;
      if (page.length <= limit) return page;
      const room = limit - start.length - ("\nnextOffset=" + (offset + body.length) + "\n").length;
      if (room <= 1) return historyTextExcerpt(text, limit);
      const shown = body.slice(0, room).replace(/[\uD800-\uDBFF]$/, "");
      return start + "\nnextOffset=" + (offset + shown.length) + "\n" + shown;
    }
  }
  if (tool === "analyzeReport" && result && typeof result.id === "string") {
    const { id, status, notRunCount, operation, answer, verification, scope, note } = result;
    const criteria = analyzeReportInput.safeParse("input" in part ? part.input : undefined).data;
    // An example is never the full result. Omit it before dropping the
    // calculation and never clip an exact answer into a different value.
    const full = criteria?.id === id && criteria.operation === operation
      ? { id, status, notRunCount, operation, criteria, answer, verification, scope, note: answer === null ? note : undefined } : null;
    for (const receipt of [full,
      { id, status, notRunCount, operation, answerOmitted: true }, { notRunCount, answerOmitted: true }]) {
      if (!receipt) continue;
      const entry = text + "\n" + JSON.stringify(receipt);
      if (entry.length <= limit) return entry;
    }
    return historyTextExcerpt(text, limit);
  }
  if (tool === "checkSubagents" && typeof result?.id === "string" && Array.isArray(result.matches)) {
    // Disjoint matches are not a page. Keep whole passages with their original
    // positions, and distinguish omitted evidence from a search with no hits.
    const { id, status, notRunCount, error, literalHits, firstMatchStart, lastMatchStart, hitsPerPassage } = result;
    const input = record("input" in part ? part.input : undefined);
    const searchOffset = result.searchOffset ?? input?.searchOffset;
    const matches = result.matches.slice();
    for (;;) {
      // A passage can start before its first hit. Resume at the first
      // omitted hit, never past it. Legacy records may lack this anchor.
      const omitted = matches.length < result.matches.length;
      const nextSearchOffset = omitted ? record(result.matches[matches.length])?.matchStart : result.nextSearchOffset;
      const summary = { id, status, notRunCount, error: error && reportWithHeldActions(result) ? error : !!error, search: input?.search, searchOffset,
        more: !!result.more || omitted, nextSearchOffset, matches };
      // Page counts describe all of the original passages together. Drop
      // them before dropping evidence, never copy them onto a shorter page.
      if (!omitted && typeof literalHits === "number") {
        const counts = { literalHits, firstMatchStart, lastMatchStart };
        if (Array.isArray(hitsPerPassage) && hitsPerPassage.length === matches.length) {
          const detailed = JSON.stringify({ ...counts, hitsPerPassage, ...summary });
          if (text.length + 1 + detailed.length <= limit) return text + "\n" + detailed;
        }
        const full = JSON.stringify({ ...counts, ...summary });
        if (text.length + 1 + full.length <= limit) return text + "\n" + full;
      }
      let excerpt = JSON.stringify(summary);
      // In paired history the tool call retains the literal. A heavily
      // escaped copy must not displace the only passage and stall the cursor.
      if (matches.length === 1 && onShortenedSearch && text.length + 1 + excerpt.length > limit) {
        excerpt = JSON.stringify({ ...summary, search: undefined });
      }
      if (text.length + 1 + excerpt.length <= limit) {
        if (omitted) onShortenedSearch?.(matches.length);
        return text + "\n" + excerpt;
      }
      if (!matches.length) {
        onShortenedSearch?.(0);
        return historyTextExcerpt(text, limit);
      }
      matches.pop();
    }
  }
  if (tool === "checkSubagents" && result && typeof result.id === "string"
    && typeof result.fragment === "string" && typeof result.offset === "number" && typeof result.totalCharacters === "number") {
    // A page is a contiguous piece of JSON. Joining its head and tail or
    // keeping the old cursor would silently skip evidence on the next read.
    const { id, status, offset, totalCharacters, notRunCount, error } = result;
    let length = Math.min(result.fragment.length, Math.floor(limit / 2));
    while (length > 0) {
      if (/[\uD800-\uDBFF]/.test(result.fragment.charAt(length - 1))) length--;
      const page = JSON.stringify({ id, status, offset, totalCharacters, notRunCount, error: error && reportWithHeldActions(result) ? error : !!error,
        nextOffset: offset + length < totalCharacters ? offset + length : undefined, fragment: result.fragment.slice(0, length) });
      if (text.length + 1 + page.length <= limit) return text + "\n" + page;
      length = Math.floor(length / 2);
    }
  }
  if (terminal && result) {
    const stdout = result.stdout ?? result.newStdout, stderr = result.stderr ?? result.newStderr;
    for (const line of terminalDiagnostics({ stdout, stderr })) add("candidate line", line, 140, 80);
    add("stderr", stderr, 600);
    if (result.fileCheck) add("file version check", result.fileCheck, 400);
    add("file changes", fileChangesText(result.fileChanges), 600);
    // Command lists are bounded and their per-match evidence is deeper than a generic preview.
    if (result.toolResolution && stdout === undefined) add("tool resolution", JSON.stringify(result.toolResolution), 1600);
    add("captured stdout", stdout, 650);
  } else if (logPage && result) {
    add("numbered log lines", result.lines, 2200);
  } else if (tool === "editProjectFile" && result && typeof result.diff === "string") {
    // The diff is the record of what changed; the input repeats it.
    add("diff", result.diff, 2800);
    return historyTextExcerpt(text, limit);
  } else if (tool === "readProjectFile" && result && isFileRead(result)) {
    text += `\noutput (excerpt):\n${fileReadExcerpt(result, limit - text.length)}`;
    return historyTextExcerpt(text, limit);
  } else if (result && ["listProjectDirectory", "searchProjectFiles", "navigateProjectCode", "readProjectFile"].includes(tool) && result.instructions) {
    const { instructions: _instructions, ...data } = result;
    add("output", data, 2200);
  } else add("output", result ? workspaceResultForModel(tool, result) : output, 2200);
  const input = "input" in part ? part.input : undefined;
  add("input", tool === "runTerminalCommand" && record(input)?.inspectTool ? withoutApprovalState(input, true) : input, 600);
  return historyTextExcerpt(text, limit);
}
