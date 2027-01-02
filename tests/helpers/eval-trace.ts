import { DatabaseSync } from "node:sqlite";
import { charges, requestLog } from "./real-budget";
import { savedFinalStepText } from "../../src/lib/ai/answer-text";
import { ASSISTANT_TOOL_MESSAGE_PREFIX, decodePersistedAssistantToolMessage, decodePersistedUserMessage, type PersistedAssistantToolItem } from "../../src/lib/ai/ui-message";
import { skippedToolCall } from "../../src/lib/chat/tool-outcome";
import { generatedImageReceipt, type GenerateImageInput } from "../../src/tools/definitions/generate-image";
import { backgroundTerminalResultSchema } from "../../src/lib/terminal/schema";
import { linkDestination, parseContent, plainText, type DocumentNode } from "../../src/lib/document-processor/ast";
import type { SearchKnowledgeOutput } from "../../src/tools/definitions/search-knowledge";

export type Step = { toolName: string | null; toolCallId?: string; state: string; input?: unknown; output?: unknown; errorCode?: string };
export type Run = { id: string; status: string; steps: Step[]; stopReason?: string };

const reasons = new Set([
  "output-limit", "content-filter", "empty-report", "provider-error", "persistence-error", "awaiting-approval",
  "awaiting-verification", "awaiting-subagents", "operation-denied", "unfinished-tools", "stopped-by-user", "interrupted-by-restart",
  "context-limit", "deadline-exceeded", "step-budget", "failure-budget", "cost-budget",
]);
const reason = (value: unknown) => value ? (reasons.has(String(value)) ? String(value) : "other") : null;

function read<T>(file: string, inspect: (database: DatabaseSync) => T) {
  const database = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
  try {
    database.exec("BEGIN");
    return inspect(database);
  } finally { database.close(); }
}

export type Submission = { chatId: string; id: string; runId?: string; usageId?: string };

// A scheduled task creates its own message ID. Do not mistake an automatic
// notice or another submission in the same history for that prompt.
export function taskPromptId(messages: { role: string; content: string; clientMessageId: string }[], prompt: string) {
  const matches = messages.filter(message => {
    if (message.role !== "user") return false;
    const saved = decodePersistedUserMessage(message.content);
    return !saved?.notice && (saved?.text ?? message.content) === prompt;
  });
  return matches.length === 1 ? matches[0].clientMessageId : undefined;
}

// Workspace locks can serialize tools the model requested together. Only a
// later model step could have used the result of an earlier call.
export function modelOrder(turn?: { savedContent: string }) {
  const steps = turn && decodePersistedAssistantToolMessage(turn.savedContent)?.steps;
  return (call?: { toolCallId: string }) => call ? steps?.findIndex(step => step.calls.includes(call.toolCallId)) ?? -1 : -1;
}

// An output can explain why no image was made. Keep the prompt and references
// on the same call as the generated asset, including after a skipped attempt.
export function pictureCalls(saved: PersistedAssistantToolItem[]) {
  const calls = saved.filter(call => call.toolName === "generateImage" && !call.dynamic);
  const generated = calls.flatMap(call => {
    if (call.state !== "output-available" || skippedToolCall(call)) return [];
    const receipt = generatedImageReceipt(call.output);
    return receipt ? [{ mediaId: receipt.mediaId, input: call.input as GenerateImageInput | undefined }] : [];
  });
  return { calls, generated, waited: calls.some(call => call.state === "approval-requested") };
}

export function pictureStorage(picture: ReturnType<typeof pictureCalls>["generated"][number] | undefined,
  chatId: string, detail?: { id?: string; kind?: string; sourceChat?: { id: string }; generation?: { type: string; inputImages: { assetId: string }[] } },
  original?: string) {
  const stored = !!picture && detail?.id === picture.mediaId && detail.kind === "generated-image" && detail.sourceChat?.id === chatId;
  const builtOnFirst = !!original && stored && picture.mediaId !== original && picture.input?.operation === "edit"
    && Array.isArray(picture.input.referenceImages) && picture.input.referenceImages.includes(original)
    && detail.generation?.type === "image" && Array.isArray(detail.generation.inputImages)
    && detail.generation.inputImages.some(image => image.assetId === original);
  return { stored, builtOnFirst };
}

export function travelPolicyDeadline(text: string) {
  // The unit closes the number on the right. Exclude suffixes of larger
  // numerals, decimals, fractions, ranges and exponents on the left.
  const deadline = /(?<![\p{N}零一二三四五六七八九十百千万亿兆两兩壹贰貳叁參肆伍陆陸柒捌玖拾佰仟萬億](?:[点點+~–—至到/⁄]|[eE]\+?|分之)?)(?<![负負.−-])(?:一?十|10)个工作日/u;
  return text.normalize("NFKC").split(/\n{2,}/).some(block => deadline.test(block.replace(/\s+/gu, "")));
}

// Match the exact version and passage returned in this answer's tool history.
// An ordinary chat citation also needs the original filename as its label.
export function knowledgeCitations(calls: { toolName: string; state: string; output?: unknown }[], filename: string, answer: string) {
  const urls = calls.flatMap(call => {
    if (call.toolName !== "searchKnowledge" || call.state !== "output-available") return [];
    const output = call.output as SearchKnowledgeOutput | undefined;
    return (output?.results ?? []).flatMap(hit =>
      hit.source === "document" && hit.title === filename && hit.url ? [hit.url] : []);
  });
  const tree = parseContent(answer, "markdown");
  // Join inline formatting without inserting link destinations into the
  // answer. Keep block boundaries so separate paragraphs cannot form a count.
  const labels: string[] = [], prose: string[] = [];
  // GFM uses the first definition anywhere in the document, but only
  // displays footnotes reachable from the rendered body.
  const footnotes = new Map<string, DocumentNode[]>(), referenced = new Set<string>();
  function index(node: DocumentNode) {
    if (node.type === "footnoteDefinition") {
      const id = node.identifier.toUpperCase();
      if (!footnotes.has(id)) footnotes.set(id, node.children);
    }
    if ("children" in node) node.children.forEach(index);
  }
  function visit(node: DocumentNode) {
    if (node.type === "footnoteDefinition") return;
    if (node.type === "footnoteReference") referenced.add(node.identifier.toUpperCase());
    if (node.type === "text" || node.type === "inlineCode" || node.type === "code") prose.push(node.value);
    if (node.type === "break") prose.push("\n");
    if (node.type === "link" || node.type === "linkReference") {
      const url = linkDestination(node, tree);
      if (url && urls.includes(url)) labels.push(node.children.map(child => plainText(child, tree)).join(""));
    }
    if ("children" in node) node.children.forEach(visit);
    if (node.type === "paragraph" || node.type === "heading" || node.type === "tableCell" || node.type === "code") prose.push("\n\n");
  }
  index(tree.root);
  visit(tree.root);
  // Set iteration includes newly referenced notes and terminates on cycles.
  for (const id of referenced) footnotes.get(id)?.forEach(visit);
  return { urls, text: prose.join(""), checks: { sourceReturned: urls.length > 0, sourceLinked: labels.length > 0, cited: labels.includes(filename) } };
}

/** Score returned search cursors separately from starts, replays and guesses.
 * Both offset families are numeric, but only a search can issue a search cursor. */
export function reportSearchMetrics(searches: {
  id?: string; query?: { search?: string; searchOffset?: number };
  matches?: { matchStart?: number }[]; more?: boolean; nextSearchOffset?: number; shownReportMatches?: number;
}[]) {
  const issued = new Set<string>(), consumed = new Set<string>(), seen = new Set<string>();
  let repeatedContinuations = 0, unsupportedOffsets = 0;
  for (const page of searches) {
    const term = page.query?.search?.trim();
    if (!page.id || !term) continue;
    const key = (position: number) => JSON.stringify([page.id, term, position]);
    const start = page.query?.searchOffset ?? 0;
    const here = key(start);
    seen.add(JSON.stringify([page.id, term.toLowerCase(), start]));
    if (start > 0) {
      if (!issued.has(here) || page.matches?.[0]?.matchStart !== start) unsupportedOffsets++;
      else if (consumed.has(here)) repeatedContinuations++;
      else consumed.add(here);
    }
    const omitted = page.shownReportMatches === undefined ? undefined : page.matches?.[page.shownReportMatches]?.matchStart;
    const next = omitted ?? (page.more ? page.nextSearchOffset : undefined);
    if (next !== undefined && next > start) issued.add(key(next));
  }
  return { continuedSearches: consumed.size, repeatedContinuations, unsupportedOffsets, repeatedSearches: searches.length - seen.size };
}

export function pendingBackgroundReports(file: string, chatId: string) {
  return read(file, db => Boolean(db.prepare(`SELECT 1 FROM subagent_runs WHERE chatId = ? AND background
    AND (status = 'running' OR (status IN ('done','failed') AND NOT delivered)) LIMIT 1`).get(chatId)));
}

export function reportsDelivered(file: string, chatId: string, ids: string[]) {
  return read(file, db => {
    const rows = db.prepare("SELECT id, status, delivered FROM subagent_runs WHERE chatId = ? AND background").all(chatId);
    const delivered = new Set(rows.filter(row => row.status === "done" && row.delivered === 1).map(row => row.id));
    return ids.length > 0 && new Set(ids).size === ids.length && rows.length === ids.length && ids.every(id => delivered.has(id));
  });
}

export function backgroundResults(file: string, chatId: string, ids: string[]) {
  return read(file, db => {
    const query = db.prepare(`SELECT b.result FROM background_terminal_commands b
      JOIN agent_runs r ON r.id = b.runId WHERE r.chatId = ? AND b.id = ?`);
    return ids.map(id => {
      const result = query.get(chatId, id)?.result;
      if (typeof result !== "string") return null;
      const saved = backgroundTerminalResultSchema.parse(JSON.parse(result));
      return { status: saved.status, exitCode: saved.exitCode, finishedAt: saved.finishedAt, logId: saved.log?.id };
    });
  });
}

// Scoring and accounting must accept the same reply, including every run
// that contributed to a continuation. A later report can start another turn.
function savedReply(db: DatabaseSync, { chatId, id, runId, usageId }: Submission, before?: ReturnType<typeof beginTrace>) {
  const missing = { error: "No saved answer for the evaluation request" };
  const row = db.prepare(`SELECT role, content, status FROM messages WHERE chatId = ? AND rowid > (
    SELECT rowid FROM messages WHERE chatId = ? AND role = 'user' AND clientMessageId = ?
  ) AND role IN ('user','assistant') ORDER BY rowid LIMIT 1`).get(chatId, chatId, id);
  if (row?.role !== "assistant") return missing;
  const savedContent = String(row.content);
  const reply = decodePersistedAssistantToolMessage(savedContent);
  const runIds = new Set(reply?.runIds?.length ? reply.runIds : reply?.runId ? [reply.runId] : []);
  // Only a tool-free turn has a separate usage ID. Never combine a saved
  // run with a second charge identity supplied by a damaged envelope.
  if ((!reply && savedContent.startsWith(ASSISTANT_TOOL_MESSAGE_PREFIX))
    || (reply?.runIds?.length && reply.runIds.at(-1) !== reply.runId)
    || (runIds.size && reply?.usageId) || (runId && !runIds.has(runId)) || (usageId && reply?.usageId !== usageId)) return missing;
  if (runIds.size) {
    // Each continuation appends a newly created run. A reversed chain would
    // attribute the final disposition and cost to the wrong execution.
    const linked = db.prepare("SELECT rowid FROM agent_runs WHERE chatId = ? AND id = ? AND rowid > ?");
    let previous = before?.run ?? 0;
    for (const linkedId of runIds) {
      const run = linked.get(chatId, linkedId, previous);
      if (!run) return { error: "Saved answer links a missing execution or an out-of-order continuation" };
      previous = run.rowid;
    }
  }
  // Whole-turn format checks use the original text, without display separators.
  // A missing final body must stay empty even when progress was visible.
  const answer = reply?.text ?? savedContent;
  return { savedContent, reply, runIds, status: row.status, answer, finalAnswer: reply ? savedFinalStepText(reply) : answer };
}

export function readTurn(file: string, submission: Submission, before?: ReturnType<typeof beginTrace>) {
  return read(file, db => {
    const row = savedReply(db, submission, before);
    if ("error" in row) throw new Error(row.error);
    const { savedContent, reply, runIds } = row;
    const calls = reply?.tools ?? [];
    const steps: Step[] = [];
    for (const id of runIds) {
      for (const step of db.prepare(`SELECT toolName, toolCallId, state, input, output, errorCode FROM agent_steps
        WHERE runId = ? AND toolName IS NOT NULL ORDER BY position`).all(id)) {
        steps.push({ toolName: String(step.toolName), toolCallId: step.toolCallId as string, state: String(step.state), errorCode: step.errorCode as string,
          input: JSON.parse(String(step.input)), output: JSON.parse(String(step.output)) });
      }
    }
    const pending = calls.filter(call => call.state === "approval-requested").map(call => call.toolName);
    return { answer: row.answer, finalAnswer: row.finalAnswer, calls, steps, savedContent, runIds,
      tools: [...steps.map(step => step.toolName!), ...pending] };
  });
}

// Insert boundaries exclude previous attempts. A missing reply still needs an
// explicit execution identity, since other tasks can run in the same chat.
export function beginTrace(file: string) {
  return read(file, db => db.prepare(`SELECT
    COALESCE((SELECT max(rowid) FROM agent_runs), 0) AS run,
    COALESCE((SELECT max(rowid) FROM model_requests), 0) AS request`).get()!);
}

export function executionTrace(file: string, before: ReturnType<typeof beginTrace>, submissions: Submission[], retainReportAnswer = false) {
  return read(file, db => {
    const records = submissions.map(item => {
      const row = savedReply(db, item, before);
      return "error" in row ? undefined : row;
    });
    const linked = submissions.flatMap(({ chatId, runId }, index) => {
      const ids = records[index]?.runIds ?? (runId ? [runId] : []);
      return [...ids].map(id => ({ chatId, id }));
    });
    const runs = db.prepare(`SELECT id, status, stopReason, maxSteps, maxFailures, deadlineMs, maxCostUsd
      FROM agent_runs WHERE rowid > ? AND (chatId, id) IN (
        SELECT json_extract(value, '$.chatId'), json_extract(value, '$.id') FROM json_each(?)
      ) ORDER BY rowid`).all(before.run, JSON.stringify(linked)).map(run => ({
        ...run, id: String(run.id), status: String(run.status),
        // Reasons may also be arbitrary text supplied to a stop request.
        stopReason: reason(run.stopReason),
        steps: db.prepare(`SELECT position, kind, toolName, state, parentToolCallId IS NOT NULL AS delegated, errorCode
          FROM agent_steps WHERE runId = ? ORDER BY position`).all(run.id),
        agents: db.prepare(`SELECT background, status, delivered, toolCalls FROM subagent_runs WHERE runId = ? ORDER BY rowid`).all(run.id),
      }));
    const current = new Set(runs.map(run => run.id));
    const replies = records.map((row, index) => {
        const reply = row?.reply;
        if (!reply) {
          const { runId, usageId } = submissions[index];
          return { status: row?.status ?? "missing", runId, usageId: runId ? undefined : usageId };
        }
        const budget = reply.contextBudget;
        return {
          runId: reply.runId, usageId: reply.usageId, status: row.status,
          model: reply.modelLabel, answeredBy: reply.answeredBy,
          completion: reply.completion && { ...reply.completion, reason: reason(reply.completion.reason) },
          unavailable: reply.unavailableTools, budget: budget?.budget, compactions: budget?.compactions,
          degraded: budget?.degraded, overflowRecoveries: budget?.overflowRecoveries,
          history: budget?.history, lastFold: budget?.lastFold, excerptedToolResults: budget?.excerptedToolResults,
          // One snapshot per saved reply. The request ledger owns cumulative usage.
          estimatedInputTokens: budget?.estimatedInputTokens,
          measuredInputTokens: budget?.measuredInputTokens || undefined,
          toolDefinitionTokens: budget?.breakdown && budget.breakdown.tools + budget.breakdown.extensionTools,
          extensionToolTokens: budget?.breakdown?.extensionTools,
          approvals: reply.tools.filter(tool => tool.approval || tool.state === "approval-requested")
            .map(tool => ({ tool: tool.toolName, state: tool.state, approved: tool.approval?.approved })),
        };
      });
    const stages = new Set([...runs.map(run => run.id), ...replies.map(reply => reply.usageId)].filter(Boolean));
    const observed = db.prepare(`SELECT id, usageId, modelProvider, modelId, source, status, fallback, errorCode, costSource,
      inputTokens, outputTokens, durationMs, costUsd FROM model_requests WHERE rowid > ? ORDER BY rowid`)
      .all(before.request);
    const ledger = charges(requestLog(file));
    const requests = observed.filter(row => row.usageId != null && stages.has(String(row.usageId))).map(row => {
      const sent = [...ledger.requests.values()].filter(item => item.requestId === row.id);
      return Object.assign(row, { transport: sent.length ? sent : undefined,
        refusedBeforeDispatch: row.costUsd === null && ledger.refused.has(String(row.id)) ? true : undefined });
    });
    // Calls without a usage link cannot be attributed by time alone.
    const unattributedRequests = observed.filter(row => row.usageId == null &&
      (row.costUsd !== null || !ledger.refused.has(String(row.id)))).length;
    const dispatched = requests.filter(row => !row.refusedBeforeDispatch);
    // A task can time out before its conversation or prompt ID is known.
    // Flag the incomplete measurement without claiming other stages' bills.
    const missingUsageLink = (!submissions.length && observed.length > 0)
      || replies.some(reply => reply.runId ? !current.has(reply.runId) : !reply.usageId);
    const totalTokens = (field: "inputTokens" | "outputTokens") => !missingUsageLink && dispatched.every(row => Number.isFinite(row[field]))
      ? dispatched.reduce((sum, row) => sum + Number(row[field]), 0) : null;
    const last = replies.at(-1)?.status === "missing" ? undefined : records.at(-1);
    return {
      reportAnswer: retainReportAnswer && last ? { answer: last.answer, finalAnswer: last.finalAnswer } : undefined,
      trace: { runs, replies, requests }, unattributedRequests, missingUsageLink,
      requests: dispatched.length, unknownCostRequests: dispatched.filter(row => row.costUsd === null).length,
      costUsd: dispatched.reduce((sum, row) => sum + Number(row.costUsd), 0),
      inputTokens: totalTokens("inputTokens"), outputTokens: totalTokens("outputTokens"),
    };
  });
}
