import type { ModelMessage, ToolSet } from "ai";
import type { StepHarness } from "@/lib/agent/step-harness";
import type { ToolStep } from "@/lib/agent/tool-progress";
import { prepareReportNotice, reportNoticeBudget, REPORT_CHECK, type ReportPreview } from "@/lib/agents/report-context";
import { estimateTextTokens } from "@/lib/models/input-size";
import { toolLoadingOf } from "@/tools/deferred";
import { planReminder } from "@/tools/definitions/update-plan";
import { reportAnswerExpectation } from "./finish-reason";
import type { createStepContext } from "./step-context";

type Context = Pick<ReturnType<typeof createStepContext>, "report" | "visibleReportEvidence" | "setStepNotes">;

/** A full lookup already delivered the status and pending actions. A
 * snippet search still needs the background report's notice. */
export function checkedReports(messages: ModelMessage[]) {
  const last = messages.at(-1);
  return last?.role === "tool" ? last.content.flatMap(part => {
    if (part.type !== "tool-result" || part.toolName !== "checkSubagents" || part.output.type !== "json") return [];
    const value = part.output.value as { id?: string; background?: boolean; status?: string; matches?: unknown[] } | null;
    return value?.id && value.background && value.status !== "running" && !value.matches ? [value.id] : [];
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
    if (!subagentReports.length) {
      // A lookup of a previously delivered report has no new background
      // notice. Offer the calculator for the next step on the same budget.
      const last = history.at(-1);
      offerAnalysis = !answerOnly && !!tools?.analyzeReport && last?.role === "tool" && last.content.some(part => part.type === "tool-result"
        && part.toolName === "checkSubagents") && estimateTextTokens(REPORT_CHECK) + analysisTokens + readerTokens <= reportNoticeBudget(inputTokens)
        && stepContext.visibleReportEvidence(history, Math.max(announcedAt, history.length - 2)).started.size > 0;
      return offerAnalysis ? stepContext.setStepNotes(withReports(REPORT_CHECK), otherNotes) : stepContext.setStepNotes(otherNotes);
    }
    const activity = { ...stepContext.visibleReportEvidence(history, announcedAt), answerOnly };
    const { text: notice, offerLookup } = prepareReportNotice(subagentReports, stillRunning, inputTokens, readerTokens, activity.completed, activity);
    offerReportLookup = offerLookup;
    // Spend only room left after the reader and the actual evidence. The
    // analyzer remains discoverable if its schema would crowd either out.
    offerAnalysis = !answerOnly && !!analysis && estimateTextTokens(notice) + readerTokens + analysisTokens <= reportNoticeBudget(inputTokens);
    // Condensing can precede a fold that removes the evidence itself.
    const receipts = prepareReportNotice(subagentReports, stillRunning, 0, 0, undefined, activity).text;
    stepContext.setStepNotes(withReports(notice), estimateTextTokens(receipts) < estimateTextTokens(notice) ? withReports(receipts) : undefined);
  }

  let expectedAnswer: string | null | undefined;
  function beforeStep(progress: ReturnType<StepHarness["startLoop"]>, stepMessages: ModelMessage[], input: {
    first: boolean; previous?: ToolStep; revised: boolean; instructions: string[];
    reports?: { previews: ReportPreview[]; running: number } | null;
  }) {
    const { previous, reports } = input;
    const changed = input.revised || !!reports?.previews.length;
    if (reports) {
      subagentReports.push(...reports.previews);
      stillRunning = reports.running;
    }
    if (changed) announcedAt = stepMessages.length;
    // Only a single, matched calculation constrains the next scalar answer.
    const call = !changed && previous?.toolCalls.length === 1 ? previous.toolCalls[0] : undefined;
    const result = call?.toolName === "analyzeReport"
      ? previous?.toolResults.find(item => !item.preliminary && item.toolCallId === call.toolCallId) : undefined;
    expectedAnswer = result ? reportAnswerExpectation(result.output) : undefined;
    const updates: ModelMessage[] = input.instructions.map(content => ({ role: "user", content }));
    const reminder = tools && "updatePlan" in tools ? planReminder(stepMessages) : null;
    const notes: ModelMessage[] = reminder ? [{ role: "user", content: [{ type: "text", text: reminder }] }] : [];
    if (updates.length) notes.push({ role: "user", content: [{ type: "text", text:
      "[RiA: The user updated this task while it ran. The following messages are in order. Reconsider the plan, pending actions, approvals and delegated work. Check effects already started before proceeding. Do not reuse earlier approvals or repeat completed actions.]" }] });
    const advice = progress.beforeStep(changed ? undefined : previous);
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
      return expectedAnswer !== undefined && (expectedAnswer !== text || expectedAnswer !== transcript);
    },
  };
}
