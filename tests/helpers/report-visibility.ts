import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { reportWithHeldActions } from "../../src/lib/agents/report-status.ts";

// Loaded directly by the isolated server's Node preload as well as Playwright.
// Only the synthetic report tests opt in. No messages or tool text leave the
// request handler, even in the service's temporary observation file.
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
type Proof = { key: string; length: number; hash: string };
type Watch = { hash: string; length: number };
export type ReportVisibility = Proof[];

function evidence(tool: string, call: string, result: Record<string, unknown>) {
  const kind = tool === "analyzeReport" ? "examples"
    : Array.isArray(result.matches) ? "matches" : typeof result.fragment === "string" ? "fragment" : "report";
  const raw = result[kind];
  if ((!Array.isArray(raw) && typeof raw !== "string") || !raw.length) return;
  return { key: digest([tool, call, result.id, kind, result.offset, result.error || null, result.notRunCount, result.notRun]), raw };
}

// Shortened pages contain a prefix of the original fragment or matches.
// Reconcile with the exact read before crediting any of its visible passages.
export function visibleLength(visible: ReportVisibility, tool: string, call: string, result: Record<string, unknown>) {
  const item = evidence(tool, call, result);
  if (!item) return 0;
  for (const entry of visible) {
    if (item.key === entry.key && item.raw.length >= entry.length && digest(item.raw.slice(0, entry.length)) === entry.hash) {
      return entry.length;
    }
  }
  return 0;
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
  const pending = new Map<string, { name: string; id: string }>();
  for (const message of messages.slice(index + 1)) {
    if (message?.role === "assistant") {
      pending.clear();
      if (message.tool_calls != null && !Array.isArray(message.tool_calls)) return;
      for (const call of message.tool_calls ?? []) {
        const name = call?.function?.name;
        if (name !== "checkSubagents" && name !== "analyzeReport") continue;
        const id = parse(call.function.arguments)?.id;
        if (typeof id !== "string") continue;
        if (typeof call.id !== "string" || !call.id || pending.has(call.id)) return;
        pending.set(call.id, { name, id });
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
    if (output?.id !== request.id || output.status !== "done" ||
      (output.error && !(request.name === "checkSubagents" && reportWithHeldActions(output)))) continue;
    const entry = evidence(request.name, key, output);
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
      && Number.isSafeInteger(p.length) && p.length > 0)) return;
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
