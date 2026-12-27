import { askUserInput, readAnswer, type AskUserOutput } from "@/tools/definitions/ask-user";
import type { ToolPart } from "./page-utils";
import type { SubagentView } from "./subagent-card";
import { t } from "@/lib/locale";
import { readTaskContextInfo } from "@/lib/agents/context-info";
import { isBudgetRefusal } from "@/lib/agent/run-budget";
import type { Completion } from "@/lib/chat/finish-reason";

function specificWarning(reason?: string) {
  if (isBudgetRefusal(reason)) return t("execution.guidance.budget");
  switch (reason) {
    case "context-limit": return t("errors.contextLimit");
    case "output-limit": return t("chat.delivery.truncated");
    case "content-filter": return t("chat.delivery.filtered");
    case "empty-report": return t("chat.delivery.empty");
    case "operation-denied": return t("chat.delivery.blocked");
    case "awaiting-verification": return t("chat.delivery.unverified");
    case "persistence-error": return t("lib.chat.saveFailed");
    case "run-budget-unreadable": return t("execution.guidance.other");
    case "run-missing": case "run-mismatch": case "run-cancelled": case "run-paused":
    case "run-failed": case "run-succeeded": case "step-closed": return t("server.conversation.changed");
  }
}

export function reportWarning(reason?: string) {
  if (reason === "provider-error" || reason === "unfinished-tools") return t("chat.delivery.incomplete");
  return specificWarning(reason);
}

/** Tool feedback already explains an interruption or a pending check.
 * A specific reason for ending early still belongs with the reply. */
export function deliveryWarning(completion: Completion | undefined, hasToolFeedback: boolean) {
  if (!completion) return;
  const { delivery, reason } = completion;
  if (hasToolFeedback) return delivery === "incomplete" ? specificWarning(reason) : undefined;
  if (delivery === "blocked" || delivery === "incomplete" || (delivery === "unverified" && reason !== "awaiting-subagents")) {
    return reportWarning(reason) ?? t(`chat.delivery.${delivery}`);
  }
}

type Call = { toolCallId: string; state: string; output?: unknown };
export type SubagentOutcome = Pick<SubagentView, "status" | "report" | "error" | "notRun" | "contextInfo">;

function subagentReceipt(output: unknown): (SubagentOutcome & { id: string }) | undefined {
  if (!output || typeof output !== "object") return;
  const { id, status, report, error, notRun, contextInfo } = output as Record<string, unknown>;
  if (typeof id !== "string" || !id) return;
  if (status !== "running" && status !== "done" && status !== "failed" && status !== "stopped" && status !== "interrupted") return;
  return {
    id, status, ...(contextInfo && typeof contextInfo === "object" ? { contextInfo: readTaskContextInfo(contextInfo) } : {}),
    report: typeof report === "string" ? report : null,
    error: typeof error === "string" ? error : null,
    notRun: Array.isArray(notRun) ? notRun.flatMap(item => typeof item?.tool === "string" ? [{ tool: item.tool }] : []) : [],
  };
}

/** Completion notices update status before the saved report has been read. */
export function subagentOutcome(output: unknown, view?: SubagentView): SubagentOutcome | undefined {
  const receipt = subagentReceipt(output);
  if (!view || (receipt && receipt.id !== view.id)) return receipt;
  if (view.finishedAt || !receipt || receipt.status !== view.status || view.status === "running") return view;
  const contextInfo = receipt.contextInfo ?? view.contextInfo;
  return {
    status: view.status,
    ...(contextInfo && { contextInfo }),
    report: view.report ?? receipt.report,
    error: view.error ?? receipt.error,
    notRun: view.notRun.length ? view.notRun : receipt.notRun,
  };
}

/** The launch receipt is unambiguous even when the provider reuses call IDs. */
export function subagentView(part: Call, views: readonly SubagentView[], runId?: string) {
  const receipt = part.output as { id?: unknown; status?: unknown } | undefined;
  const matches = views.filter(view => view.toolCallId === part.toolCallId);
  if (typeof receipt?.id === "string") {
    const view = matches.find(item => item.id === receipt.id);
    // A list read started before the foreground tool returned can still say running.
    return view?.status === "running" && receipt.status && receipt.status !== "running" ? undefined : view;
  }
  // Until a receipt exists, calls in earlier approval runs are ambiguous.
  if (!runId) return;
  const linked = matches.filter(view => view.runId === runId);
  return linked.length === 1 ? linked[0] : undefined;
}

export function hasSubagentResult(part: Call & { type?: string }, views: readonly SubagentView[] = [], runId?: string) {
  if (part.type !== "tool-runSubagent") return false;
  if (subagentView(part, views, runId)) return true;
  return part.state === "output-available" && Boolean(subagentReceipt(part.output));
}

/** The approval dock owns pending questions. Only actual decisions belong
 * in the transcript, including a decision made before an execution error. */
export function questionRecords(parts: readonly ToolPart[]) {
  const records = new Map<string, { key: string; question: string; answer: string[] | null }>();
  for (const part of parts) {
    if (part.type !== "tool-askUser" || part.state === "approval-requested" || part.state === "input-streaming") continue;
    const input = askUserInput.safeParse(part.input);
    if (!input.success) continue;
    const approval = "approval" in part ? part.approval : undefined;
    const skipped = part.state === "output-denied" || approval?.approved === false;
    const decision = approval?.approved ? readAnswer(input.data, approval.reason) : null;
    const output = part.state === "output-available" ? part.output as AskUserOutput | undefined : undefined;
    input.data.questions.forEach(({ question }, index) => {
      const given = decision?.answers[index] ?? output?.answers?.[index];
      if (!skipped && (!given || given.question !== question || !Array.isArray(given.selected)
        || !given.selected.every(label => typeof label === "string") || (given.other !== undefined && typeof given.other !== "string")
        || (!given.selected.length && !given.other))) return;
      const answer = !skipped && given ? [...given.selected, ...(given.other ? [given.other] : [])] : null;
      const key = JSON.stringify([part.toolCallId, index, question, answer]);
      records.set(key, { key, question, answer });
    });
  }
  return [...records.values()];
}
