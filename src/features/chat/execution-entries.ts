import { t } from "@/lib/locale";
import type { UIMessage } from "ai";
import type { RunView } from "@/lib/agent/runs";
import { isToolPart, readText } from "./page-utils";

export function executionEntries(runs: RunView[], messages: UIMessage[]) {
  const assistants = messages.filter(message => message.role === "assistant");
  const byRun = new Map<string, UIMessage>();
  const byMessage = new Map(assistants.map(message => [message.id, message]));
  const goals = new Map<string, string>();
  let question = "";
  for (const message of messages) {
    if (message.role === "user") question = readText(message);
    if (message.role !== "assistant") continue;
    goals.set(message.id, question || readText(message) || t("ui.chat.execution-entries.toolAndSourceDetails"));
    const metadata = message.metadata as { runId?: string; runIds?: string[] } | undefined;
    for (const id of [...(metadata?.runIds ?? []), ...(metadata?.runId ? [metadata.runId] : [])]) byRun.set(id, message);
  }
  type Entry = { key: string; run?: RunView; message?: UIMessage; messageId?: string; goal: string; stages: number; resumeRunId?: string };
  const entries: Entry[] = [];
  const grouped = new Map<string, Entry>();
  const attached = new Set<string>();
  for (const stage of [...runs].sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? ""))) {
    // Approval continuations share an answer, but each model run owns its call IDs.
    const run = { ...stage, steps: stage.steps.map(step => ({ ...step, runId: stage.id })) };
    const message = byRun.get(run.id) ?? (run.messageId ? byMessage.get(run.messageId) : undefined);
    const metadata = message?.metadata as { runIds?: string[] } | undefined;
    const requestKey = metadata?.runIds?.[0] ?? run.id;
    const messageId = message?.id ?? run.messageId;
    const groupKey = messageId ? `message:${messageId}` : run.id;
    if (messageId) attached.add(messageId);
    const entry = grouped.get(groupKey);
    if (entry?.run) {
      // The message may be outside the loaded page. Keep the links from each
      // stage even while its full details are loading or unavailable.
      const usageIds = new Set([...(run.usageIds ?? []), run.id, ...(entry.run.usageIds ?? []), entry.run.id]);
      entry.run = { ...entry.run, usageIds: [...usageIds], steps: [...run.steps, ...entry.run.steps] };
      if (run.canResume) entry.resumeRunId ??= run.id;
      entry.key = requestKey;
      entry.stages++;
    } else {
      const next = { key: requestKey, run, message, messageId, goal: run.goal, stages: 1, ...(run.canResume ? { resumeRunId: run.id } : {}) };
      grouped.set(groupKey, next);
      entries.push(next);
    }
  }
  for (const message of [...assistants].reverse()) {
    if (attached.has(message.id) || !(message.parts.some(isToolPart) || Boolean(message.metadata))) continue;
    const metadata = message.metadata as { runId?: string; runIds?: string[] } | undefined;
    entries.push({ key: metadata?.runIds?.[0] ?? metadata?.runId ?? `message:${message.id}`, message, messageId: message.id, goal: goals.get(message.id)!, stages: 0 });
  }
  return entries;
}
