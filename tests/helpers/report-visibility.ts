import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { reportWithHeldActions } from "../../src/lib/agents/report-status.ts";

// Loaded directly by the isolated server's Node preload as well as Playwright.
// Only the synthetic report tests opt in. No messages or tool text leave the
// request handler, even in the service's temporary observation file.
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
type Proof = { key: string; length: number; hash: string };
type Watch = { hash: string; length: number };
export type ReportVisibility = Proof[];

function evidence(tool: string, call: string, result: Record<string, unknown>, input: Record<string, unknown>) {
  const kind = tool === "analyzeReport" ? "examples"
    : Array.isArray(result.matches) ? "matches" : typeof result.fragment === "string" ? "fragment" : "report";
  // A shortened search may repeat the literal or leave it on the paired call.
  if (kind === "matches" && result.search !== undefined && result.search !== input.search) return;
  const compact = kind === "examples" && result.examples === undefined && isDeepStrictEqual(result.criteria, input);
  if (kind === "examples") {
    // An ambiguous selection or invalid sum can still show source passages.
    // A missing answer must not match the explicit null from that replay.
    const examplesOnly = result.answer === null && Array.isArray(result.examples) && result.examples.length > 0;
    if (result.answerOmitted || !result.scope || (typeof result.answer !== "string" && !examplesOnly)) return;
  }
  const raw = compact ? [] : result[kind];
  if ((!Array.isArray(raw) && typeof raw !== "string") || (!raw.length && kind !== "examples")) return;
  // Different queries can return identical passages under a reused call ID.
  // Bind the input and stable receipt fields, excluding continuation cursors
  // that change when a page is shortened.
  const query = Object.fromEntries(Object.keys(input).sort().map(key => [key, input[key]]));
  const calculation = kind === "examples" ? [result.operation, result.answer, result.scope, result.verification] : undefined;
  return { key: digest([tool, call, result.id, kind, query, result.offset, result.searchOffset,
    result.error || null, result.notRunCount, result.notRun, calculation]), raw };
}

// Shortened pages contain a prefix of the original fragment or matches.
// Reconcile with the exact read before crediting any of its visible passages.
export function visibleLength(visible: ReportVisibility, tool: string, call: string, result: Record<string, unknown>, input: Record<string, unknown>) {
  const item = evidence(tool, call, result, input);
  if (!item) return;
  // A compact calculation still proves its scalar with zero examples. A
  // longer matching copy elsewhere in the same request can also prove rows.
  let longest: number | undefined;
  for (const entry of visible) {
    if (entry.key !== item.key || entry.length > item.raw.length || (longest !== undefined && entry.length <= longest)) continue;
    if (digest(item.raw.slice(0, entry.length)) !== entry.hash) continue;
    longest = entry.length;
    if (longest === item.raw.length) break;
  }
  return longest;
}

function parse(text: string) {
  try { return JSON.parse(text); } catch { return undefined; }
}

function receipts(body: unknown, question: Watch): ReportVisibility | undefined {
  const messages = (body as { messages?: unknown })?.messages;
  if (!Array.isArray(messages)) return;
  // DeepSeek joins the request context and question with a newline. The
  // OpenRouter adapter keeps individual text parts when there is context.
  const matches = (text: unknown) => typeof text === "string" && (text.length === question.length
    || text.at(-question.length - 1) === "\n") && digest(text.slice(-question.length)) === question.hash;
  let index = messages.length - 1;
  for (; index >= 0; index--) {
    const m = messages[index];
    if (m?.role === "user" && (Array.isArray(m.content)
      ? m.content.some((p: { type: string; text: string }) => p?.type === "text" && matches(p.text)) : matches(m.content))) break;
  }
  if (index < 0) return;
  const result: Proof[] = [];
  const pending = new Map<string, { name: string; input: Record<string, unknown> }>();
  for (const message of messages.slice(index + 1)) {
    if (message?.role === "assistant") {
      pending.clear();
      if (message.tool_calls != null && !Array.isArray(message.tool_calls)) return;
      for (const call of message.tool_calls ?? []) {
        const name = call?.function?.name;
        if (name !== "checkSubagents" && name !== "analyzeReport") continue;
        const input = parse(call.function.arguments);
        if (typeof input?.id !== "string") continue;
        if (typeof call.id !== "string" || !call.id || pending.has(call.id)) return;
        pending.set(call.id, { name, input });
      }
    }
    if (message?.role !== "tool") continue;
    const key = message.tool_call_id;
    const request = pending.get(key);
    if (!request) continue;
    pending.delete(key);
    const content = message.content;
    if (typeof content !== "string") return;
    // Historical tool records end with one JSON line of retained evidence.
    const output = parse(content.startsWith("[Historical tool record;") ? content.split("\n").at(-1)! : content);
    if (output?.id !== request.input.id || output.status !== "done" || output.skipped === true || typeof output.skipped === "string" ||
      (output.error && !(request.name === "checkSubagents" && reportWithHeldActions(output)))) continue;
    const entry = evidence(request.name, key, output, request.input);
    if (entry) result.push({ key: entry.key, length: entry.raw.length, hash: digest(entry.raw) });
  }
  return result;
}

export function observeReportRequest(database: string, body: unknown, requestId: string | null) {
  const watch = database + ".report-watch";
  if (!existsSync(watch) || (body as { stream?: boolean })?.stream !== true) return;
  // Each scenario has its own isolated service. Overwrite even with an
  // unknown observation so an earlier successful lookup cannot survive a fold.
  const question = parse(readFileSync(watch, "utf8"));
  const proofs = question && requestId ? receipts(body, question) : undefined;
  writeFileSync(watch + ".latest", JSON.stringify(proofs ? { request: digest(requestId), proofs } : null));
}

export async function captureReportVisibility(database: string, question: string, ask: () => Promise<unknown>) {
  const watch = database + ".report-watch", latest = watch + ".latest";
  writeFileSync(watch, JSON.stringify({ hash: digest(question), length: question.length }), { flag: "wx" });
  try {
    rmSync(latest, { force: true });
    await ask();
    if (!existsSync(latest) || !existsSync(database)) return;
    const observed = parse(readFileSync(latest, "utf8"));
    if (!Array.isArray(observed?.proofs) || !observed.proofs.every(p => typeof p?.key === "string" && typeof p.hash === "string"
      && Number.isSafeInteger(p.length) && p.length >= 0)) return;
    // A later refusal may never reach fetch. Only accept a matching final
    // chat request, after the isolated service has settled it successfully.
    const db = new DatabaseSync(database, { readOnly: true, timeout: 5000 });
    try {
      const row = db.prepare("SELECT id, status FROM model_requests WHERE source = 'chat' ORDER BY rowid DESC LIMIT 1").get();
      if (row?.status === "success" && digest(row.id) === observed.request) return observed.proofs as ReportVisibility;
    } finally { db.close(); }
  } finally {
    rmSync(watch, { force: true });
    rmSync(latest, { force: true });
  }
}
