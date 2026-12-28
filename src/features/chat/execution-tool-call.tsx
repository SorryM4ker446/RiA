"use client";

import { useState } from "react";
import { readToolError } from "@/lib/ai/ui-message";
import { ChevronRight } from "lucide-react";
import { t, tf, localizeMessage } from "@/lib/locale";
import { useLocale } from "@/lib/locale/client";
import { Button } from "@/components/ui/button";
import { useSubagentViews } from "./subagent-card";
import { reportWarning, subagentOutcome, subagentView, type SubagentOutcome } from "./turn-outcomes";
import { toolStepState } from "@/lib/chat/tool-outcome";
import { TerminalResult, terminalStatusLabels } from "./terminal-result";
import { DiffText } from "./diff-text";
import { formatToolState, safeJson } from "./page-utils";
import { executionGuidance } from "@/lib/execution-messages";
import type { ExecutionCall } from "./execution-calls";
import { ProjectChangeResult, ProjectDiffResult } from "./project-change-result";
import { terminalOutputEvidenceSchema } from "@/lib/terminal/schema";
import { WORKSPACE_FILE_TOOLS } from "@/tools/terminal-companions";

const fileRefusals = new Set(["CONFLICT", "VALIDATION_ERROR", "FORBIDDEN", "NOT_FOUND", "PAYLOAD_TOO_LARGE", "UNSUPPORTED_MEDIA_TYPE"]);

function TerminalOutputMatch({ output }: { output: unknown }) {
  const result = output as { outputEvidence?: unknown; status?: keyof ReturnType<typeof terminalStatusLabels>; exitCode?: unknown } | null;
  const evidence = terminalOutputEvidenceSchema.safeParse(result?.outputEvidence).data;
  if (!evidence) return null;
  const status = result?.status ? terminalStatusLabels()[result.status] : undefined;
  return <div className="flex min-w-0 flex-col gap-1">
    {status ? <p className="text-muted-foreground">{tf("ui.chat.terminal-result.checkedStatus", { status })}{typeof result?.exitCode === "number" ? ` · ${t("ui.chat.terminal-result.exitCode")}${result.exitCode}` : ""}</p> : null}
    {evidence.outcome === "matched" ? <>
      <p className="break-words">{tf("ui.chat.terminal-result.matchedLine", { stream: evidence.stream, line: evidence.line })}</p>
      <pre className="execution-code chat-list-scroll">{evidence.text}</pre>
    </> : <p>{t(`ui.chat.terminal-result.outputWait.${evidence.outcome}`)}</p>}
  </div>;
}

/** A sub-agent's result as it reads: its report, what it could not do, and how it ended. */
function SubagentResult({ output }: { output: SubagentOutcome }) {
  const { report, notRun } = output;
  const warning = reportWarning(output.error ?? undefined) ?? localizeMessage(output.error ?? "");
  return <div className="flex min-w-0 flex-col gap-2">
    {output.status === "failed" ? <p className="break-words leading-5 text-destructive">{tf("ui.chat.subagent.failed", { error: warning })}</p>
      : output.error ? <p className="break-words leading-5 text-warning">{warning}</p> : null}
    {report ? <div className="flex min-w-0 flex-col gap-1">
      <p className="text-[11px] text-muted-foreground">{t("ui.chat.subagent.report")}</p>
      <p className="whitespace-pre-wrap break-words font-normal leading-5">{report}</p>
    </div> : null}
    {notRun.length ? <div className="flex min-w-0 flex-col gap-1">
      <p className="text-[11px] text-muted-foreground">{tf("ui.chat.subagent.notRun", { count: notRun.length })}</p>
      <ul className="flex min-w-0 flex-col gap-0.5 pl-4">{notRun.map((item, index) => <li className="list-disc break-words font-normal leading-5" key={index}>{localizeMessage(item.tool)}</li>)}</ul>
    </div> : null}
  </div>;
}

export function ExecutionToolCall({ runId, call, isLatest, waiting, onReviewApproval, nested = false }: {
  runId?: string; call: ExecutionCall; isLatest: boolean; waiting: boolean; onReviewApproval: () => void; nested?: boolean;
}) {
  useLocale();
  const { part, step } = call;
  const toolError = part?.state === "output-error" && part.errorText ? readToolError(part.errorText) : null;
  const terminal = part?.type === "tool-runTerminalCommand";
  const toolId = part?.type.replace(/^tool-/, "") ?? step?.toolName;
  const fileGuidance = toolError && toolId && WORKSPACE_FILE_TOOLS.has(toolId) && step?.errorCode && fileRefusals.has(step.errorCode);
  const subagent = toolId === "runSubagent";
  const views = useSubagentViews(subagent);
  const launch = part ?? (step?.toolCallId ? { toolCallId: step.toolCallId, state: step.state, output: step.output } : null);
  const view = subagent && launch ? subagentView(launch, views, step?.runId ?? runId) : undefined;
  const result = subagent ? subagentOutcome(part?.state === "output-available" ? part.output : undefined, view) : undefined;
  const batch = toolId === "editProjectFiles";
  const organize = toolId === "organizeProjectFile" || toolId === "organizeExternalProjectFile";
  const projectDiff = toolId === "readProjectDiff";
  const changeOutput = batch || organize ? (part?.state === "output-available" ? part.output : step?.output) : null;
  // Edits show the diff that was approved or written rather than their raw arguments.
  const editSource = part && (part.type === "tool-editProjectFile" || part.type === "tool-editExternalProjectFile" || batch)
    ? (part.state === "output-available" && !batch ? part.output : (part.input as { binding?: unknown } | undefined)?.binding) as { cwd?: unknown; path?: unknown; diff?: unknown } | undefined : undefined;
  const edit = typeof editSource?.diff === "string" ? { path: String(editSource.path ?? ""), diff: editSource.diff } : null;
  const fileRead = part?.type === "tool-readProjectFile" && part.state === "output-available"
    ? part.output as { path?: unknown; workspaceFolder?: { path?: unknown } } | undefined : undefined;
  const referencePath = fileRead?.workspaceFolder?.path;
  const pendingApproval = part?.state === "approval-requested" && "approval" in part && part.approval;
  const executing = part?.state === "input-available" || (part?.state === "approval-responded" && "approval" in part && !!part.approval?.approved);
  const stoppedStep = step && ["cancelled", "failed", "denied"].includes(step.state) && part?.state !== "output-available";
  // A command started in the background returned while it kept running; its card follows it live.
  const startedInBackground = terminal && part?.state === "output-available" && !!part.output && typeof part.output === "object"
    && (part.output as { background?: unknown; status?: unknown }).background === true && (part.output as { status?: unknown }).status === "running";
  // A call opens while it awaits approval or runs, and closes again once it settles.
  const defaultExpanded = !!pendingApproval || !!(isLatest && (executing || startedInBackground) && !stoppedStep);
  // Saved summaries can arrive before full details. Only an explicit user
  // choice should override the default when those details become available.
  const [expanded, setExpanded] = useState<boolean>();
  // A command that ran but did not succeed says how it ended, so a folded call
  // reads "stopped" rather than "finished" (the call itself did return).
  const terminalStatus = terminal && part?.state === "output-available" && part.output && typeof part.output === "object" && "status" in part.output ? String(part.output.status) : "";
  const outputState = part?.state === "output-available" ? toolStepState(toolId ?? "", part.output) : undefined;
  const state = result?.status === "running" ? t("runs.step.running")
    : result?.status === "done" && (result.error || result.notRun.length) ? t("tasks.state.unverified")
    : result?.status === "failed" || result?.status === "interrupted" || result?.status === "stopped" || result?.status === "done" ? t(`chat.subagent.${result.status}`)
    : step?.errorCode === "OUTCOME_UNKNOWN" ? t("runs.step.outcomeUnknown")
    : step?.errorCode === "INTERRUPTED" ? t("runs.step.interruptedBeforeExecution")
    : startedInBackground ? t("ui.chat.terminal-result.startedInBackground")
    : ["stopped", "failed", "timed-out"].includes(terminalStatus) ? terminalStatusLabels()[terminalStatus as "stopped" | "failed" | "timed-out"]
    : outputState && outputState !== "done" ? t(`runs.step.${outputState}`)
    : part && !stoppedStep ? formatToolState(part.state).label
    : step?.state === "done" ? formatToolState("output-available").label : step ? t(`runs.step.${step.state}`) : "";
  const toolName = part?.type.replace(/^tool-/, "") ?? step?.toolName ?? step?.kind ?? "";
  // What the Auto rule's review decided, when the call went through one.
  const reviewed = (part?.input as { autoReview?: { decision?: unknown; reason?: unknown } } | undefined)?.autoReview;
  const autoReview = reviewed && (reviewed.decision === "allow" || reviewed.decision === "ask") ? { decision: reviewed.decision, reason: typeof reviewed.reason === "string" ? reviewed.reason.trim() : "" } : null;
  const subagentTitle = subagent && part?.input && typeof part.input === "object" && typeof (part.input as { title?: unknown }).title === "string" ? (part.input as { title: string }).title : "";
  // A step recorded without its message part (a sub-agent's own call) still reads by the tool's name.
  const builtinName = t(`tools.${toolName}.displayName` as Parameters<typeof t>[0]) ?? t(`tools.${toolName}.name` as Parameters<typeof t>[0]) ?? toolName;
  const name = view?.title || subagentTitle ? tf("ui.chat.subagent.name", { title: view?.title || subagentTitle })
    : localizeMessage(part?.title ?? (toolName === "runTerminalCommand" ? t("ui.chat.approval-dock.runTerminalCommand") : part ? toolName : builtinName));

  return <details className="execution-disclosure text-xs" data-call-id={part?.toolCallId ?? step?.toolCallId ?? step?.id}
    open={expanded ?? defaultExpanded}>
    <summary onClick={event => {
      event.preventDefault();
      setExpanded(current => !(current ?? defaultExpanded));
    }}><ChevronRight aria-hidden="true" /><span className="min-w-0 truncate">{tf("chat.messages.toolDetails", { name, state, extra: "" })}</span></summary>
    <div className="flex min-w-0 flex-col gap-2 py-2">
      {result ? <SubagentResult output={result} /> : null}
      {changeOutput ? <ProjectChangeResult output={changeOutput} /> : null}
      {part ? <>
        {autoReview ? <p className="text-[11px] text-muted-foreground">{autoReview.decision === "allow"
          ? tf("ui.chat.execution-tool-call.autoReviewAllowed", { reason: autoReview.reason })
          : autoReview.reason ? tf("ui.chat.approval-dock.autoReviewAsked", { reason: autoReview.reason }) : t("ui.chat.approval-dock.autoReviewFailed")}</p> : null}
        {terminal ? <TerminalResult input={part.input} output={part.state === "output-available" ? part.output : undefined} active={!!executing} /> : null}
        {edit ? <div className="flex min-w-0 flex-col gap-1">
          <p className="break-all text-[11px] text-muted-foreground">{typeof editSource?.cwd === "string"
            ? tf("ui.chat.workspace.fileSource", { folder: editSource.cwd, file: edit.path })
            : `${t("ui.chat.approval-dock.file")}${edit.path}`}</p>
          <pre aria-label={t("ui.chat.approval-dock.changesAwaitingApproval")} className="execution-code chat-list-scroll"><DiffText diff={edit.diff} /></pre>
        </div> : null}
        {!terminal && !edit && !subagent && part.input !== undefined ? <div className="flex min-w-0 flex-col gap-1">
          <p className="text-[11px] text-muted-foreground">{t("ui.chat.execution-turn-details.inputParameters")}</p>
          <pre className="execution-code chat-list-scroll">{safeJson(part.input && typeof part.input === "object" && "arguments" in part.input && ("binding" in part.input || "autoReview" in part.input) ? part.input.arguments : part.input)}</pre>
        </div> : null}
        {pendingApproval ? <Button disabled={!isLatest || !!stoppedStep} onClick={onReviewApproval} size="sm" type="button" variant="outline" className="w-fit">{t("ui.chat.execution-turn-details.returnToChatToApprove")}</Button> : null}
        {!terminal && !edit && !subagent && !changeOutput && part.state === "output-available" && part.output !== undefined ? <div className="flex min-w-0 flex-col gap-1">
          <p className="text-[11px] text-muted-foreground">{t("ui.chat.execution-turn-details.executionResult")}</p>
          {typeof referencePath === "string" && typeof fileRead?.path === "string" ? <p className="break-all text-[11px] text-muted-foreground">
            {tf("ui.chat.workspace.fileSource", { folder: referencePath, file: fileRead.path })}
          </p> : null}
          {toolId === "checkTerminalCommand" ? <TerminalOutputMatch output={part.output} /> : null}
          {projectDiff ? <ProjectDiffResult output={part.output} />
            : <pre className="execution-code chat-list-scroll">{safeJson(part.output)}</pre>}
        </div> : null}
        {toolError ? <p className="break-words leading-5 text-destructive">{toolError}</p> : null}
      </> : <>
        {/* A sub-agent's own call is only ever recorded as a step; there are no fuller details to wait for. */}
        {nested ? null : <p role="status" className="leading-5 text-muted-foreground">{t(waiting ? "ui.chat.run-records.waitingForDetails" : "ui.chat.run-records.detailsUnavailable")}</p>}
        {step?.input != null || step?.output != null ? <>
          <p className="text-[11px] text-muted-foreground">{t("ui.chat.run-records.savedStepSummary")}</p>
          <pre className="execution-code chat-list-scroll">{safeJson({ input: step?.input, output: step?.output })}</pre>
        </> : null}
      </>}
      {step?.errorCode && !fileGuidance ? <p className="break-words leading-5 text-destructive">{step.errorCode === "OUTCOME_UNKNOWN"
        ? t("runs.step.outcomeUnknownGuidance") : executionGuidance(step.errorCode)}</p> : null}
      {call.children?.length ? <section className="execution-subagent-steps flex min-w-0 flex-col gap-1 border-l border-border pl-3" aria-label={t("ui.chat.subagent.steps")}>
        <p className="text-[11px] text-muted-foreground">{tf("ui.chat.subagent.stepCount", { count: call.children.length })}</p>
        {call.children.map(child => <ExecutionToolCall key={child.key} call={child} isLatest={isLatest} waiting={waiting} onReviewApproval={onReviewApproval} nested />)}
      </section> : null}
    </div>
  </details>;
}
