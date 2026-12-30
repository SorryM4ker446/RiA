import { InvalidToolInputError, type ModelMessage, type ToolSet, type UIMessage } from "ai";
import type { StepHarness } from "@/lib/agent/step-harness";
import { progressWindow, type ToolStep } from "@/lib/agent/tool-progress";
import { calculationReminder, differentConditions, prepareReportNotice, repeatedReportReminder, reportFollowUp, reportLiteral, reportNoticeBudget, type ReportPreview } from "@/lib/agents/report-context";
import { estimateTextTokens } from "@/lib/models/input-size";
import { ApiError } from "@/lib/server/api-error";
import { toolLoadingOf } from "@/tools/deferred";
import { planReminder } from "@/tools/definitions/update-plan";
import { completedToolName, skippedToolCall } from "./tool-outcome";
import type { createStepContext } from "./step-context";

type Context = Pick<ReturnType<typeof createStepContext>, "report" | "visibleReportEvidence" | "setStepNotes">;

function correctableScan(step?: ToolStep) {
  if (step?.toolCalls.length !== 1 || step.toolResults.length) return;
  const [call] = step.toolCalls;
  const id = (call.input as { id?: unknown } | undefined)?.id;
  if (call.toolName !== "analyzeReport" || !call.toolCallId || typeof id !== "string" || !id) return;
  const errors = step.content?.filter(part => part.type === "tool-error");
  if (errors?.length !== 1 || errors[0].toolCallId !== call.toolCallId) return;
  // The SDK keeps the typed input error on the call, but an execution
  // failure on the result. An unavailable source is not a rejected query.
  const error = errors[0].error;
  if (call.invalid ? InvalidToolInputError.isInstance(call.error) && call.error.toolName === call.toolName
    : error instanceof ApiError && error.code === "VALIDATION_ERROR"
      && (error.details as { reason?: unknown } | undefined)?.reason === "invalid-report-extract") {
    return { id, toolCallId: call.toolCallId };
  }
}

function reportExpectation(step?: ToolStep) {
  if (!step?.toolCalls.length || step.toolCalls.some(call => call.invalid || !call.toolCallId || call.toolName !== "analyzeReport")) return;
  const final = step.toolResults.filter(item => !item.preliminary);
  if (final.length !== step.toolCalls.length || step.content?.some(part => part.type === "tool-error")) return;
  const results = new Map(final.map(item => [item.toolCallId, item.output]));
  for (const call of step.toolCalls) {
    const input = call.input as { id?: string; operation?: string; exactReply?: boolean } | undefined;
    const output = results.get(call.toolCallId) as { id?: string; operation?: string; status?: string; answer?: unknown; error?: unknown; skipped?: unknown } | undefined;
    results.delete(call.toolCallId);
    if (!input?.id || !input.operation || output?.id !== input.id || output.operation !== input.operation
      || output.status !== "done" || output.error || output.skipped) return;
    if (step.toolCalls.length === 1 && typeof output.answer === "string" && output.answer.trim()) {
      return { value: output.answer, exact: input.exactReply === true, literal: input.operation === "select" };
    }
    if (output.answer !== null) return;
  }
  // Only a complete set of inconclusive scans establishes that no value
  // was obtained. A parallel component cannot constrain a combined answer.
  return null;
}

// Check the calculated value in the final answer, without treating a
// candidate supplied to the scanner as an instruction about presentation.
function consistentValue(text: string, { value, literal }: NonNullable<ReturnType<typeof reportExpectation>>) {
  if (!/^[+-]?\d+(?:\.\d+)?$/.test(value)) {
    const left = /^\w/.test(value) ? "(?<!\\w)" : "";
    const right = /\w$/.test(value) ? "(?!\\w)" : "";
    return new RegExp(left + reportLiteral(value) + right, "u").test(text);
  }
  // Compare whole decimal tokens without rounding. Prose with no figure
  // (e.g. a count expressed in words) has no mechanically comparable claim.
  const decimal = (n: string) => n.replace(/^−/, "-").replace(/^\+/, "").replaceAll(",", "").replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
  const expected = literal ? value : decimal(value);
  let comparable = false;
  for (const [token] of text.matchAll(/[+\-−]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?/g)) {
    if ((literal ? token : decimal(token)) === expected) return true;
    comparable = true;
  }
  return comparable || literal ? false : undefined;
}

// Compare only complete visible receipts. Field names come from the strict
// tool schema. Do not replay old answers or present a query change as a fault.
function comparisonNote(activity: ReturnType<Context["visibleReportEvidence"]>, parallel: boolean) {
  if (activity.changedSelection) {
    const { fields, before, after } = activity.changedSelection;
    return `[RiA: After an inconclusive scan you changed ${fields.join(", ")} as well as extract (qualifying rows: ${before} → ${after}). Check this against the request. Restore any dropped conditions before relying on the result.]`;
  }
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
function checkedReportId(output: unknown) {
  const value = output as { id?: unknown; background?: unknown; status?: unknown; report?: unknown; notRun?: unknown } | null;
  return typeof value?.id === "string" && value.background === true && typeof value.status === "string"
    && value.status !== "running" && (typeof value.report === "string" || value.report === null)
    && Array.isArray(value.notRun) ? value.id : undefined;
}

export function checkedReports(messages: ModelMessage[]) {
  const last = messages.at(-1);
  return last?.role === "tool" ? last.content.flatMap(part => {
    if (part.type !== "tool-result" || part.toolName !== "checkSubagents" || part.output.type !== "json") return [];
    const id = checkedReportId(part.output.value);
    return id ? [id] : [];
  }) : [];
}

/** A report can finish during a lookup, before it ever appears in a notice.
 * Use receipts from this saved reply only, without marking them delivered. */
export function approvalReportIds(message: UIMessage) {
  if (message.role !== "assistant") return;
  const seen = new Set<string>(), ids = new Set<string>();
  for (const part of message.parts) {
    if (!("toolCallId" in part)) continue;
    if (!part.toolCallId || seen.has(part.toolCallId)) return;
    seen.add(part.toolCallId);
    if (part.type !== "tool-checkSubagents" || part.state !== "output-available" || !completedToolName(part)) continue;
    const id = checkedReportId(part.output);
    if (id && (part.input as { id?: unknown } | undefined)?.id === id) ids.add(id);
  }
  return ids;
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
  let rejectedScan: ReturnType<typeof correctableScan>;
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
      if (!activity.changedSelection && id && subagentReports.length && !subagentReports.some(item => item.id === id)) {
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
      const activity = recent.calculated.size || rejectedScan ? stepContext.visibleReportEvidence(history, announcedAt) : undefined;
      const failure = rejectedScan && tools?.analyzeReport && activity?.rejectedAfterRead;
      const retry = failure && rejectedScan && failure.id === rejectedScan.id && failure.toolCallId === rejectedScan.toolCallId;
      // Returning to an older scan can also undo the last step's filters.
      const review = !!activity?.changedSelection;
      const lookup = !!tools?.analyzeReport && (recent.started.size > 0 || recent.hasFragment || !!retry || review);
      // Previously delivered sources have no preview here. Only a fresh,
      // visible read of the same source can bring back its calculation.
      const part = last.content.length === 1 ? last.content[0] : undefined;
      const revisited = part?.type === "tool-result" && part.toolName === "checkSubagents"
        ? stepContext.visibleReportEvidence(history, announcedAt).revisited : undefined;
      // Give a changed selection priority over an optional tool offer.
      // A tool already discovered in visible history stays available
      // through the regular selector even if it cannot be added here.
      const allowance = reportNoticeBudget(inputTokens);
      const budget = allowance - (lookup && !review ? analysisTokens : 0);
      let hint = reportFollowUp(recent.hasFragment ? "fragment" : "calculated", lookup);
      const detail = revisited ? calculationReminder(revisited, budget - estimateTextTokens(hint)) : "";
      if (!detail && !lookup && !recent.hasFragment && !recent.calculated.size) return stepContext.setStepNotes(otherNotes);
      if (detail) hint += "\n" + detail;
      else if (lookup && !recent.hasFragment && !review) hint = reportFollowUp("read");
      if (retry) hint += "\n[RiA: The rejected scan supplied no value. If a calculation is still needed, correct the arguments before using analyzeReport again.]";
      if (recent.calculated.size && activity) {
        if (activity.repeatedId) hint = reportFollowUp("repeated");
        hint = reviewed(hint, budget, activity);
      }
      const cost = estimateTextTokens(hint);
      if (cost > budget) return stepContext.setStepNotes(otherNotes);
      offerAnalysis = lookup && cost + analysisTokens <= allowance;
      return stepContext.setStepNotes(withReports(hint), otherNotes);
    }
    const evidence = stepContext.visibleReportEvidence(history, announcedAt);
    const canScan = !answerOnly && !!tools?.analyzeReport && (subagentReports.some(item => item.analyzable)
      || evidence.started.size > 0 || evidence.hasFragment || evidence.calculated.size > 0);
    const activity = { ...evidence, answerOnly, analysisTokens: canScan ? analysisTokens : undefined };
    const { text: notice, condensed, offerLookup } = prepareReportNotice(subagentReports, stillRunning, inputTokens, readerTokens, activity.completed, activity);
    offerReportLookup = offerLookup;
    // A complete report needs no extra reader. Only charge the tools
    // this notice adds, while keeping the actual evidence intact.
    const available = reportNoticeBudget(inputTokens) - (offerLookup ? readerTokens : 0);
    offerAnalysis = canScan && estimateTextTokens(notice) + analysisTokens <= available;
    const reviewLimit = available - (offerAnalysis ? analysisTokens : 0);
    const guidance = reviewed(notice, reviewLimit, activity);
    // A deferred tool can be withdrawn even when the body stays verbatim.
    const optionalTools = offerLookup || (offerAnalysis && !!analysis);
    stepContext.setStepNotes(withReports(guidance), optionalTools || condensed !== guidance ? withReports(condensed) : undefined);
  }

  let expectedAnswer: ReturnType<typeof reportExpectation>;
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
    rejectedScan = input.first || changed ? undefined : correctableScan(previous);
    expectedAnswer = changed ? undefined : reportExpectation(previous);
    // Preparation and provider recovery can still fold earlier checks.
    // Keep the step boundary, then evaluate visibility at settlement.
    checkHistory = expectedAnswer ? stepMessages.slice() : undefined;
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
      if (expectedAnswer === undefined) return false;
      if (expectedAnswer === null) return true;
      if (expectedAnswer.exact) return expectedAnswer.value !== text || expectedAnswer.value !== transcript;
      // Earlier progress can join a final number into a different token. It
      // cannot contradict a final sentence without a comparable figure.
      const match = consistentValue(text, expectedAnswer);
      if (match === undefined || (match && (text === transcript || consistentValue(transcript, expectedAnswer)))) return false;
      return !checkHistory || !stepContext.visibleReportEvidence(checkHistory, announcedAt).multipleChecks;
    },
  };
}
