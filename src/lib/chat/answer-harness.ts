import type { ModelMessage, ToolSet, UIMessage } from "ai";
import type { StepHarness } from "@/lib/agent/step-harness";
import { progressWindow, type ToolStep } from "@/lib/agent/tool-progress";
import { calculationReminder, differentConditions, prepareReportNotice, repeatedReportReminder, reportFollowUp, reportNoticeBudget, type ReportPreview } from "@/lib/agents/report-context";
import { estimateTextTokens } from "@/lib/models/input-size";
import { toolLoadingOf } from "@/tools/deferred";
import { planReminder } from "@/tools/definitions/update-plan";
import { reportAnswerExpectation } from "./finish-reason";
import { completedToolName, skippedToolCall } from "./tool-outcome";
import type { createStepContext } from "./step-context";

type Context = Pick<ReturnType<typeof createStepContext>, "report" | "visibleReportEvidence" | "setStepNotes">;

function singleReportExpectation(step?: ToolStep) {
  const call = step?.toolCalls.length === 1 ? step.toolCalls[0] : undefined;
  if (!step || !call || call.invalid || call.toolName !== "analyzeReport") return;
  const final = step.toolResults.filter(item => !item.preliminary);
  if (final.length !== 1 || final[0].toolCallId !== call.toolCallId) return;
  const input = call.input as { id?: string; operation?: string; verify?: string } | undefined;
  const output = final[0].output as { id?: string; operation?: string; status?: string; answer?: unknown; error?: unknown; skipped?: unknown } | undefined;
  if (!input?.id || !input.operation || output?.id !== input.id || output.operation !== input.operation
    || output.status !== "done" || output.error || output.skipped) return;
  if (output.answer === null || typeof input.verify === "string") return reportAnswerExpectation(output);
}

// Compare only complete visible receipts. Field names come from the strict
// tool schema. Do not replay old answers or present a query change as a fault.
function comparisonNote(activity: ReturnType<Context["visibleReportEvidence"]>, parallel: boolean) {
  if (activity.repeatedId) return "";
  if (activity.comparison) {
    const { earlier, current } = activity.comparison;
    const fields = differentConditions(earlier.query, current.query);
    if (fields.length) {
      const result = earlier.answer === current.answer ? "The values agree" : "The values differ";
      return `[RiA: ${result} across scans with different ${fields.join(", ")}. Check which conditions apply to each requested part. A component alone cannot verify a combined answer.]`;
    }
  }
  if (parallel || activity.calculated.size > 1) {
    return "[RiA: Check each result against its own source and conditions. Separate matches cannot verify a combined answer. Preserve the requested order and check for gaps or overlap. An inconclusive scan supplies no value.]";
  }
  return "";
}

/** Rebuild only the completed suffix of this server-restored reply. The SDK
 * executes approved calls before step zero, outside the normal step list.
 * Preserve batch boundaries and discard partial, denied or ambiguous batches. */
export function approvalProgress(message: UIMessage, outputs: ReadonlyMap<string, unknown>, afterTools: number) {
  if (message.role !== "assistant" || !outputs.size) return;
  const steps: ToolStep[] = [];
  const seen = new Set<string>();
  let toolCalls: ToolStep["toolCalls"][number][] = [], toolResults: ToolStep["toolResults"][number][] = [];
  let index = 0, resumed = false;
  const flush = () => {
    if (!toolCalls.length || toolCalls.length !== toolResults.length) {
      steps.length = 0;
      resumed = false;
    } else {
      steps.push({ toolCalls, toolResults });
      if (steps.length > progressWindow) steps.shift();
    }
    toolCalls = [];
    toolResults = [];
  };
  for (const part of message.parts) {
    if (part.type === "step-start") { flush(); continue; }
    if (!("toolCallId" in part)) continue;
    const { toolCallId, input } = part;
    if (seen.has(toolCallId)) return;
    seen.add(toolCallId);
    const toolName = part.type === "dynamic-tool" ? part.toolName : part.type.slice(5);
    toolCalls.push({ toolCallId, toolName, input });
    if (++index <= afterTools) continue;
    if (part.state === "approval-responded" && part.approval.approved && outputs.has(toolCallId)) {
      const output = outputs.get(toolCallId);
      if (output === undefined || skippedToolCall({ state: "output-available", output })) continue;
      toolResults.push({ toolCallId, output });
      resumed = true;
    } else if (part.state === "output-available" && completedToolName(part) && part.output !== undefined) {
      toolResults.push({ toolCallId, output: part.output });
    }
  }
  flush();
  return resumed && steps.length ? steps : undefined;
}

/** Only a full lookup delivers both the report and its pending actions.
 * Search results and JSON fragments still need the background notice. */
export function checkedReports(messages: ModelMessage[]) {
  const last = messages.at(-1);
  return last?.role === "tool" ? last.content.flatMap(part => {
    if (part.type !== "tool-result" || part.toolName !== "checkSubagents" || part.output.type !== "json") return [];
    const value = part.output.value as { id?: string; background?: boolean; status?: string; notRun?: unknown[] } | null;
    return value?.id && value.background && value.status !== "running" && Array.isArray(value.notRun) ? [value.id] : [];
  }) : [];
}

/** Conversation-specific evidence and instructions. Nothing here reads
 * pending jobs, consumes a report or decides if execution may continue. */
export function createAnswerHarness(harness: StepHarness, stepContext: Context, tools?: ToolSet, chosenTool?: string | null) {
  const toolDefinitions = harness.definitions;
  const reader = toolLoadingOf(tools)?.deferred.has("checkSubagents")
    ? toolDefinitions?.find(tool => tool.name === "checkSubagents") : undefined;
  const readerTokens = reader ? estimateTextTokens(JSON.stringify(reader)) + 1 : 0;
  const analysis = toolLoadingOf(tools)?.deferred.has("analyzeReport")
    ? toolDefinitions?.find(tool => tool.name === "analyzeReport") : undefined;
  const analysisTokens = analysis ? estimateTextTokens(JSON.stringify(analysis)) + 1 : 0;
  let offerReportLookup = false;
  let offerAnalysis = false;
  const offerOptions = (first: boolean) => ({
    only: first && chosenTool ? [chosenTool] : undefined,
    include(expandedNotes: boolean, resumingReport: boolean) {
      const include: string[] = [];
      if (reader && (resumingReport || (expandedNotes && offerReportLookup))) include.push(reader.name);
      if (analysis && expandedNotes && offerAnalysis) include.push(analysis.name);
      return include;
    },
  });
  const subagentReports: ReportPreview[] = [];
  let announcedAt = 0;
  let stillRunning = 0;
  let otherNotes: ModelMessage[] = [];
  let answerOnly = false;
  function refreshStepNotes(history: ModelMessage[]) {
    const { budget, usageCalibration } = stepContext.report;
    const inputTokens = budget.inputTokens / Math.max(1, usageCalibration);
    const withReports = (text: string): ModelMessage[] => [{ role: "user", content: [{ type: "text", text }] }, ...otherNotes];
    const last = history.at(-1);
    const reportTools = last?.role === "tool" ? last.content.flatMap(part => part.type === "tool-result"
      && (part.toolName === "checkSubagents" || part.toolName === "analyzeReport") ? [part.toolName] : []) : [];
    const reviewed = (text: string, budget: number, activity: ReturnType<Context["visibleReportEvidence"]>) => {
      if (answerOnly || !activity.calculated.size) return text;
      // A new notice may concern another report entirely. Preserve its
      // receipts and use only spare room for the current source's reminder.
      const id = activity.repeatedId ?? activity.revisited?.query.id;
      let note = "";
      if (id && subagentReports.length && !subagentReports.some(item => item.id === id)) {
        note = activity.revisited ? calculationReminder(activity.revisited, budget - estimateTextTokens(text)) : repeatedReportReminder(id);
      } else if (reportTools.includes("analyzeReport")) {
        note = comparisonNote(activity, reportTools.length > 1);
      }
      const combined = text + "\n" + note;
      return note && estimateTextTokens(combined) <= budget ? combined : text;
    };
    if (!subagentReports.length) {
      // A previously delivered report has no new notice. Give the same
      // guidance only while the latest complete receipt is still visible.
      offerAnalysis = false;
      if (answerOnly || last?.role !== "tool" || !reportTools.length) return stepContext.setStepNotes(otherNotes);
      const recent = stepContext.visibleReportEvidence(history, Math.max(announcedAt, history.length - 2));
      const lookup = !!tools?.analyzeReport && (recent.started.size > 0 || recent.hasFragment);
      // Previously delivered sources have no preview here. Only a fresh,
      // visible read of the same source can bring back its calculation.
      const part = last.content.length === 1 ? last.content[0] : undefined;
      const revisited = part?.type === "tool-result" && part.toolName === "checkSubagents"
        ? stepContext.visibleReportEvidence(history, announcedAt).revisited : undefined;
      // Without previews this hint adds only the analyzer. A restored
      // search pays for its own reader when fitting the history.
      const budget = reportNoticeBudget(inputTokens) - (lookup ? analysisTokens : 0);
      let hint = reportFollowUp(recent.hasFragment ? "fragment" : "calculated", lookup);
      const detail = revisited ? calculationReminder(revisited, budget - estimateTextTokens(hint)) : "";
      if (!detail && !lookup && !recent.hasFragment && !recent.calculated.size) return stepContext.setStepNotes(otherNotes);
      if (detail) hint += "\n" + detail;
      else if (lookup && !recent.hasFragment) hint = reportFollowUp("read");
      if (recent.calculated.size) {
        const activity = stepContext.visibleReportEvidence(history, announcedAt);
        hint = activity.repeatedId ? reportFollowUp("repeated") : reviewed(hint, budget, activity);
      }
      if (estimateTextTokens(hint) > budget) return stepContext.setStepNotes(otherNotes);
      offerAnalysis = lookup;
      return stepContext.setStepNotes(withReports(hint), otherNotes);
    }
    const evidence = stepContext.visibleReportEvidence(history, announcedAt);
    const canScan = !answerOnly && !!tools?.analyzeReport && (subagentReports.some(item => item.analyzable)
      || evidence.started.size > 0 || evidence.hasFragment || evidence.calculated.size > 0);
    const activity = { ...evidence, answerOnly, analysisTokens: canScan ? analysisTokens : undefined };
    const { text: notice, offerLookup } = prepareReportNotice(subagentReports, stillRunning, inputTokens, readerTokens, activity.completed, activity);
    offerReportLookup = offerLookup;
    // A complete report needs no extra reader. Only charge the tools
    // this notice adds, while keeping the actual evidence intact.
    const available = reportNoticeBudget(inputTokens) - (offerLookup ? readerTokens : 0);
    offerAnalysis = canScan && estimateTextTokens(notice) + analysisTokens <= available;
    const reviewLimit = available - (offerAnalysis ? analysisTokens : 0);
    const guidance = reviewed(notice, reviewLimit, activity);
    // Condensing can precede a fold that removes the evidence itself.
    const receipts = prepareReportNotice(subagentReports, stillRunning, 0, 0, undefined, activity).text;
    stepContext.setStepNotes(withReports(guidance), estimateTextTokens(receipts) < estimateTextTokens(guidance) ? withReports(receipts) : undefined);
  }

  let expectedAnswer: string | null | undefined;
  let checkHistory: ModelMessage[] | undefined;
  function beforeStep(progress: ReturnType<StepHarness["startLoop"]>, stepMessages: ModelMessage[], input: {
    first: boolean; previous?: ToolStep; resumed?: readonly ToolStep[]; revised: boolean; instructions: string[];
    reports?: { previews: ReportPreview[]; running: number; replayed?: boolean } | null;
  }) {
    const { previous, reports } = input;
    const changed = input.revised || (!!reports?.previews.length && !reports.replayed);
    if (reports) {
      subagentReports.push(...reports.previews);
      stillRunning = reports.running;
    }
    if (input.first || changed) announcedAt = stepMessages.length;
    // Only a single, matched calculation constrains the next scalar answer.
    expectedAnswer = changed ? undefined : singleReportExpectation(previous);
    // Preparation and provider recovery can still fold earlier checks.
    // Keep the step boundary, then evaluate visibility at settlement.
    checkHistory = typeof expectedAnswer === "string" ? stepMessages.slice() : undefined;
    const updates: ModelMessage[] = input.instructions.map(content => ({ role: "user", content }));
    const reminder = tools && "updatePlan" in tools ? planReminder(stepMessages) : null;
    const notes: ModelMessage[] = reminder ? [{ role: "user", content: [{ type: "text", text: reminder }] }] : [];
    if (updates.length) notes.push({ role: "user", content: [{ type: "text", text:
      "[RiA: The user updated this task while it ran. The following messages are in order. Reconsider the plan, pending actions, approvals and delegated work. Check effects already started before proceeding. Do not reuse earlier approvals or repeat completed actions.]" }] });
    const resumed = !changed && !previous ? input.resumed : undefined;
    const advice = progress.beforeStep(changed ? undefined : previous ?? resumed?.at(-1), resumed?.slice(0, -1));
    otherNotes = [...notes, ...advice, ...updates];
    answerOnly = progress.finalAnswerOnly;
    refreshStepNotes(stepMessages);
    return progress.select(updates.length ? [...stepMessages, ...updates] : stepMessages, offerOptions(input.first && !updates.length));
  }
  return {
    beforeStep, refreshStepNotes, subagentReports,
    initialOffer: (history: ModelMessage[]) => harness.select(history, offerOptions(true)),
    canRevise(reason: unknown, interruptedText: boolean, calls: readonly { invalid?: boolean; providerExecuted?: boolean }[]) {
      if (reason === "stop" || (reason === "length" && interruptedText)) return true;
      // A provider may attempt tools despite a text-only offer. Yield to
      // an update only when the entire batch was rejected locally.
      return answerOnly && reason === "tool-calls" && calls.length > 0
        && calls.every(call => call.invalid && !call.providerExecuted);
    },
    conflictsWithAnswer(text: string, transcript: string) {
      if (expectedAnswer === undefined || (expectedAnswer === text && expectedAnswer === transcript)) return false;
      return !checkHistory || !stepContext.visibleReportEvidence(checkHistory, announcedAt).multipleChecks;
    },
  };
}
