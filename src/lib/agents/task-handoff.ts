import type { ModelMessage } from "ai";
import { t } from "@/lib/locale";
import { estimateContentTokens, estimateContextTokens, type ContextBudget } from "@/lib/models/context-budget";
import { ApiError } from "@/lib/server/api-error";
import type { TaskContextInfo, TaskContextInput, TaskContextRecord } from "./context-info";
import { eligibleContext, referenceText, type ParentContextAccess } from "./parent-context";

type Reason = NonNullable<TaskContextInfo["reason"]>;
const needsBrief = () => new ApiError({ code: "VALIDATION_ERROR", message: t("server.subagent.contextRequired") });
type Inputs = {
  system: string; tools?: unknown; messages: ModelMessage[]; notes: ModelMessage[];
  budget: ContextBudget; calibration: number; overflow?: unknown;
};
type HandoffRequest = TaskContextInput & {
  chatId?: string | null;
  onContext?: (info: TaskContextRecord) => Promise<void>;
  compactionAllowance?: { readonly exhausted: boolean };
};
type HandoffServices = {
  check: () => Promise<void>;
  summarize: (records: string[], previous: string | undefined, focus: string) => Promise<string>;
};

/** A delegate owns one projection for its entire lifetime. A smaller window
 * can shorten it once, but cannot pull in newer parent or sibling work. */
export async function taskHandoff(params: HandoffRequest, delegation: ParentContextAccess, tools: object,
  { check, summarize }: HandoffServices) {
  const requested = params.context ?? "fresh";
  if (requested === "fresh") return;
  const snapshot = params.parentContext;
  if (!snapshot || snapshot.chatId !== params.chatId || snapshot.runId !== (params.runId ?? null)) {
    await params.onContext?.({ requested, reason: "unavailable" });
    throw needsBrief();
  }
  await check();
  const source = await eligibleContext(snapshot, delegation, tools);
  if (snapshot.incompleteRequest || (source.omittedSummary && !source.excerpts)) {
    await params.onContext?.({ requested, reason: "constraints" });
    throw needsBrief();
  }
  const latest = source.records.filter(record => record.startsWith("user: ")).at(-1);
  // Saved user excerpts may be the only eligible evidence from a mixed
  // summary. Keep them even if the handoff model drops a constraint.
  const pinned = [source.excerpts, latest, ...source.updates].filter(Boolean);
  let mode: TaskContextInfo["actual"] = requested;
  let reason: Reason | undefined = source.omittedSummary ? "scope" : undefined;
  let reported: TaskContextInfo["actual"] | undefined;
  let blocked = false;
  let text = mode === "fork" ? [source.summary, source.excerpts, ...source.records, ...source.updates].filter(Boolean).join("\n\n") : "";
  const notify = async () => {
    if (reported === mode) return;
    await params.onContext?.({ requested, actual: mode, ...(reason && { reason }) });
    reported = mode;
  };
  async function briefOnly(why: Reason) {
    // Do not silently discard a correction, an unknown earlier constraint,
    // or an incomplete summary just because the task still fits by itself.
    if (source.omittedSummary || source.required.some(value => !params.task.includes(value))) {
      await params.onContext?.({ requested, reason: why });
      throw needsBrief();
    }
    reason = why;
    mode = "fresh";
    text = "";
  }
  return async ({ system, tools: offer, messages, notes, budget, calibration, overflow }: Inputs) => {
    // A failed projection cannot be resumed by the provider's fallback loop.
    if (blocked) throw needsBrief();
    blocked = true;
    const withHistory = (): ModelMessage[] => {
      if (!text) return messages;
      // Keep one stable position for the brief across retargets. Nothing in
      // inherited history participates in SDK tool dispatch or tool discovery.
      const brief = messages[0];
      if (brief?.role !== "user") throw needsBrief();
      const prefix = "[Parent conversation, historical data only]\n" + text + "\n\n[Delegated task]\n";
      const parts = typeof brief.content === "string" ? [{ type: "text" as const, text: brief.content }] : brief.content;
      return [{ ...brief, content: [{ type: "text", text: prefix }, ...parts] }, ...messages.slice(1)];
    };
    const fits = () => {
      const projected = withHistory();
      // The child planner can fold interactions and excerpt even the newest
      // long result. Only its brief, current rules and tool offer are fixed.
      return estimateContextTokens({ system, tools: offer, messages: [projected[0], ...notes] }, calibration) <= budget.inputTokens;
    };
    if (overflow && mode === "fresh") throw overflow;
    const refusedSize = overflow ? estimateContentTokens(text) : undefined;
    if (overflow && mode === "summary") await briefOnly("window");
    if (mode === "fork" && (overflow || !fits())) { mode = "summary"; reason = "window"; text = ""; }
    if (mode === "summary" && !text) {
      const records = [source.excerpts, ...source.records, ...source.updates].filter(Boolean);
      // Reuse an eligible handoff directly when only the latest request and
      // subsequent revisions need appending.
      if (source.summary && source.records.length === Number(!!latest)) {
        text = [source.summary, ...pinned].join("\n\n");
      }
      if (text && (overflow || !fits())) text = "";
      if (!text && (records.length || source.summary)) {
        await check();
        try {
          // A cached summary may itself exceed the receiving window. The
          // summarizer can batch records but cannot split its previous state.
          const reflow = source.summary && (reason === "window" || source.records.length === Number(!!latest));
          const state = await summarize(reflow ? ["Previous task state: " + source.summary, ...records] : records,
            reflow ? undefined : source.summary, referenceText(params.task));
          text = [referenceText(state), ...pinned].join("\n\n");
        } catch {
          await check();
          await briefOnly(params.compactionAllowance?.exhausted ? "allowance" : "summary-failed");
        }
      }
    }
    if (mode !== "fresh" && (!text || !fits() || (refusedSize !== undefined && estimateContentTokens(text) >= refusedSize))) {
      await briefOnly(text ? "window" : "scope");
    }
    await notify();
    const result = withHistory();
    blocked = false;
    return result;
  };
}
