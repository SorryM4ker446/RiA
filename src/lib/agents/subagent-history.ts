import { createHash } from "node:crypto";
import type { ModelMessage } from "ai";
import { db } from "@/db";
import { prepareDelegation, type TaskRequest } from "./task-runtime";
import { t } from "@/lib/locale";
import { ApiError } from "@/lib/server/api-error";

export async function subagentScope(params: Pick<TaskRequest, "documentCollections" | "unattended" | "directory" | "access" | "tools" | "parentCapabilities" | "context" | "toolIds"> & { chatId: string }) {
  const delegation = await prepareDelegation(params);
  const grantId = delegation.workspace?.id ?? null;
  const directory = delegation.directoryScope;
  // Preserve old whole-workspace digests. A follow-up gets fresh tool rights,
  // but must never import reports from another directory or its predecessor.
  const scopeHash = createHash("sha256").update(JSON.stringify({
    grantId, collections: params.documentCollections ? [...new Set(params.documentCollections)].sort() : null,
    unattended: !!params.unattended,
    directory: directory && [directory.relativePath, directory.identity, directory.grantRevision],
  })).digest("hex");
  return { scopeHash, delegation };
}

// Reconstruct the history from the original records. Never persist another copy
// of tool payloads, model reasoning, pixels or the user's approval decisions.
const MAX_TURNS = 8;
const MAX_CHARS = 24_000;
function excerpt(text: string, limit: number) {
  if (text.length <= limit) return text;
  const mark = "\n[excerpt omitted]\n";
  const half = Math.floor((limit - mark.length) / 2);
  return text.slice(0, half).replace(/[\uD800-\uDBFF]$/, "") + mark + text.slice(-half).replace(/^[\uDC00-\uDFFF]/, "");
}

function readTurn(chatId: string, id: string) {
  return db.subagentRun.findFirst({ where: { id, chatId }, select: {
    id: true, background: true, delivered: true, previousId: true, status: true, scopeHash: true, task: true, report: true, error: true, toolCallId: true, runId: true, toolCalls: true,
  } });
}

export async function subagentHistory(chatId: string, previousId: string, scopeHash: string,
  visible?: (row: { id: string; background: boolean; delivered: boolean }) => boolean) {
  const messages: ModelMessage[] = [];
  const omitted = "[Older sub-agent turns omitted.]\n";
  let remaining = MAX_CHARS - omitted.length;
  let id: string | null = previousId;
  for (let turn = 0; id && turn < MAX_TURNS && remaining >= 1_000; turn++) {
    const row = await readTurn(chatId, id);
    if (!row) throw new ApiError({ code: "NOT_FOUND", message: t("server.subagent.notFound") });
    if (row.status !== "done" || !row.report || row.scopeHash !== scopeHash || (visible && !visible(row))) {
      throw new ApiError({ code: "CONFLICT", message: t("server.subagent.unavailableHistory") });
    }
    // Keep the names and disposition of recent actions for orientation, never
    // their arguments or results. Re-read evidence with today's permissions.
    const actions = row.runId && row.toolCalls ? await db.agentStep.findMany({
      where: { runId: row.runId, run: { chatId }, parentToolCallId: row.toolCallId },
      select: { toolName: true, state: true }, orderBy: { position: "desc" }, take: 12,
    }) : [];
    const history = JSON.stringify({ ...(row.error ? { unverified: true } : {}), totalCalls: row.toolCalls, recentActions: actions.reverse() });
    const brief = excerpt(row.task, Math.min(Math.floor(remaining / 3), 6_000));
    const report = excerpt(row.report, Math.min(Math.floor(remaining / 2), 9_000));
    const answer = report + "\n[Previous activity] " + excerpt(history, Math.floor(remaining / 8));
    messages.unshift({ role: "user", content: brief }, { role: "assistant", content: answer });
    remaining -= brief.length + answer.length;
    id = row.previousId;
  }
  if (id && messages[0]?.role === "user") messages[0].content = omitted + messages[0].content;
  return messages;
}
