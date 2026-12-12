import type { ModelMessage, UIMessage } from "ai";
import { db } from "@/db";
import { currentProcessStart, reconcileInterruptedRuns, RESTART_INTERRUPTION, UNKNOWN_STEP_OUTCOME } from "@/lib/agent/runs";
import { resolveRunMessage } from "@/lib/agent/run-messages";
import { conversationWorkspace } from "@/lib/local-files/workspace";
import { projectChangeItemsSchema } from "@/lib/project-files/changes";
import { backgroundLaunchId, backgroundTerminalResultSchema } from "@/lib/terminal/background-records";
import { terminalGrant } from "@/lib/terminal/runtime";
import { isTerminalOutputTool, stripLegacyTerminalFields } from "@/lib/terminal/model-output";
import { terminalLogReferenceSchema } from "@/lib/terminal/schema";
import { ApiError } from "@/lib/server/api-error";
import { t } from "@/lib/locale";
import { EXTERNAL_FILE_TOOLS, TERMINAL_COMPANION_TOOLS, TERMINAL_FOLDER_TOOLS } from "@/tools/terminal-companions";
import { REQUEST_CONTEXT_HEADER } from "./context-report";
import { historyTextExcerpt } from "./tool-history";

export type RestartEvidence = { text: string; workspaceId?: string; grantRevision?: string; sourceRunId?: string };

const STEPS = 8;
const workspaceTool = (name: string) => TERMINAL_FOLDER_TOOLS.has(name) || TERMINAL_COMPANION_TOOLS.has(name);
const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

function excerpt(value: unknown, limit: number) {
  const fields = record(value);
  if (!fields) return "";
  const data = Object.entries(fields).filter(([key, item]) => !["binding", "approval", "autoReview"].includes(key)
    && (item === null || ["string", "number", "boolean"].includes(typeof item)));
  return data.length ? historyTextExcerpt(JSON.stringify(Object.fromEntries(data)), limit) : "";
}

function outcome(step: { state: string; errorCode: string | null }) {
  if (step.state !== "cancelled") return step.state;
  if (step.errorCode === "INTERRUPTED") return "interrupted before execution";
  // Existing restart records did not preserve the difference between running and waiting for approval.
  if (step.errorCode === UNKNOWN_STEP_OUTCOME || !step.errorCode) return "interrupted; outcome unknown";
  return "cancelled; outcome unconfirmed";
}

function previousExchangeResults(messages: ModelMessage[]) {
  const results = new Set<string>();
  let pastCurrentRequest = false;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role === "user") {
      if (pastCurrentRequest) break;
      pastCurrentRequest = true;
    }
    if (pastCurrentRequest && message.role === "tool") {
      for (const part of message.content) if (part.type === "tool-result") results.add(part.toolCallId);
    }
  }
  return results;
}

async function visibleRunResults(chatId: string, run: { id: string; startedAt: Date }, messages: UIMessage[]) {
  if (!messages.some(message => message.role === "assistant")) return new Set<string>();
  const reply = await resolveRunMessage(chatId, run);
  const visible = reply && messages.find(message => message.id === reply.id || message.id === reply.clientMessageId);
  return new Set(visible ? visible.parts.flatMap(part => "toolCallId" in part && "state" in part && part.state === "output-available" ? [part.toolCallId] : []) : []);
}

const singleFile = (step: { toolName: string | null; input: unknown }) =>
  EXTERNAL_FILE_TOOLS.has(step.toolName ?? "") && record(step.input)?.scope === "single-file";

const stepGrantIds = (step: { toolName: string | null; input: unknown; output: unknown }) =>
  singleFile(step) && !record(step.input)?.requiresWorkspace ? [] : (EXTERNAL_FILE_TOOLS.has(step.toolName ?? "") ? [record(step.input)?.workspaceId]
    : [record(step.input)?.grantId, record(step.output)?.grantId]).filter((id): id is string => typeof id === "string");

export async function restartEvidenceWorkspace(chatId: string, evidence: RestartEvidence) {
  const workspace = await conversationWorkspace(chatId);
  if (!workspace) return null;
  if (evidence.grantRevision) {
    const grant = await terminalGrant(workspace.id).catch(() => null);
    if (grant?.updatedAt.toISOString() !== evidence.grantRevision) return null;
  }
  return workspace.id;
}

/** A bounded reference for an adjacent turn or an execution explicitly selected by the user. */
export async function readRestartEvidence(chatId: string, messageId: string | undefined, workspaceId: string | undefined, messages: ModelMessage[],
  source?: { runId: string; visibleHistory: UIMessage[] }): Promise<RestartEvidence | undefined> {
  const previous = source ? null : await db.message.findFirst({
    where: { chatId, role: "user", ...(messageId ? {
      id: { not: messageId }, OR: [{ clientMessageId: null }, { clientMessageId: { not: messageId } }],
    } : {}) },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { createdAt: true },
  });
  if (!previous && !source) return;
  // Recovery also works when the client never opened the execution-history view.
  await reconcileInterruptedRuns(chatId);
  const processStart = currentProcessStart();
  const run = await db.agentRun.findFirst({
    where: { chatId, ...(source ? { id: source.runId } : { startedAt: { gte: previous!.createdAt } }) },
    orderBy: [{ startedAt: "desc" }, { id: "desc" }],
    select: {
      id: true, goal: true, status: true, stopReason: true, startedAt: true,
      steps: {
        where: { kind: "tool", toolName: { not: null } },
        orderBy: { position: "desc" }, take: STEPS + 1,
        select: { position: true, toolName: true, toolCallId: true, state: true, errorCode: true, input: true, output: true, startedAt: true },
      },
      backgroundCommands: {
        where: { ...(!source ? { grantId: workspaceId ?? "" } : {}), startedAt: { lt: new Date(processStart) } },
        orderBy: [{ startedAt: "desc" }, { id: "desc" }], take: STEPS + 1,
      },
    },
  });
  if (!run) {
    if (source) throw new ApiError({ code: "NOT_FOUND", message: t("server.run.recordNotFound") });
    return;
  }
  const interrupted = run.status === "paused" && run.stopReason === RESTART_INTERRUPTION;
  const commandIds = new Set(run.backgroundCommands.map(command => command.id));
  const legacyStarts = run.startedAt.getTime() < processStart ? run.steps.flatMap(step => {
    const id = backgroundLaunchId(step);
    return id && !commandIds.has(id) ? [{ id, step }] : [];
  }) : [];
  const explicitSteps = source ? (interrupted ? run.steps : legacyStarts.map(({ step }) => step))
    .filter(step => !commandIds.has(String(record(step.output)?.id)) && stepGrantIds(step).length) : [];
  const explicitGrants = source ? new Set([
    ...run.backgroundCommands.map(command => command.grantId),
    ...explicitSteps.flatMap(stepGrantIds),
  ]) : new Set<string>();
  const grant = workspaceId && (run.backgroundCommands.length || legacyStarts.length || explicitGrants.size
    || (interrupted && run.steps.some(step => EXTERNAL_FILE_TOOLS.has(step.toolName ?? ""))))
    ? await terminalGrant(workspaceId).catch(() => null) : null;
  const grantRevision = grant?.updatedAt.toISOString();
  if (source && explicitGrants.size && (!grant || [...explicitGrants].some(id => id !== workspaceId)
    || explicitSteps.some(step => grant.updatedAt > step.startedAt) || run.backgroundCommands.some(command => command.grantRevision !== grantRevision))) {
    throw new ApiError({ code: "FORBIDDEN", message: t("server.run.resumeWorkspace") });
  }
  const backgroundCommands = run.backgroundCommands.filter(command => command.grantId === workspaceId && command.grantRevision === grantRevision);
  const backgroundEvidence = backgroundCommands.map(command => {
    const result = backgroundTerminalResultSchema.safeParse(command.result).data;
    const state = result ? `recorded status: ${result.status}, exit code: ${result.exitCode ?? "unavailable"}.`
      : "interrupted by service restart; outcome unknown.";
    return {
      unconfirmed: !result,
      text: `Background command ${command.id}: ${state} Command excerpt: ${JSON.stringify(command.command)}${result ? ` Recorded result: ${JSON.stringify(result)}` : ""}`,
    };
  });
  for (const { id, step } of legacyStarts) {
    if (!grant) break;
    if (record(step.output)?.grantId !== workspaceId || grant.updatedAt > step.startedAt
      || run.steps.some(candidate => candidate.position > step.position && ["checkTerminalCommand", "stopTerminalCommand"].includes(candidate.toolName ?? "")
        && record(candidate.output)?.id === id && ["completed", "failed", "stopped", "timed-out"].includes(String(record(candidate.output)?.status)))) continue;
    backgroundEvidence.push({
      unconfirmed: true,
      text: `Background command ${id}: outcome unknown. Only its launch was recorded in this execution. Input excerpt: ${excerpt(step.input, 220)}`,
    });
  }
  if (!interrupted && !backgroundEvidence.length) {
    if (source) throw new ApiError({ code: "CONFLICT", message: t("server.run.resumeUnavailable") });
    return;
  }

  const visibleResults = source ? await visibleRunResults(chatId, run, source.visibleHistory) : previousExchangeResults(messages);
  let scopedWorkspace = backgroundEvidence.length || explicitGrants.size ? workspaceId : undefined;
  const stepEvidence: typeof backgroundEvidence = [];
  for (const step of interrupted ? run.steps : []) {
    if (!step.toolName || (step.state === "done" && step.toolCallId && visibleResults.has(step.toolCallId))) continue;
    if (backgroundCommands.some(command => command.id === record(step.output)?.id)) continue;
    const grants = stepGrantIds(step);
    if (singleFile(step)) {
      // A single-file decision grants no folder access. Carry only the path
      // and known outcome across a restart, never content or a reusable receipt.
      const input = record(step.input);
      const path = input?.path;
      if (step.toolName === "organizeExternalProjectFile") {
        if (grants.length) {
          if (!workspaceId || !grantRevision || grants.some(id => id !== workspaceId) || input?.workspaceRevision !== grantRevision) continue;
          scopedWorkspace = workspaceId;
        }
        const output = record(step.output);
        const items = Array.isArray(output?.items) ? output.items.slice(0, 2).map(value =>
          excerpt({ outcome: record(value)?.outcome, path: record(value)?.path }, 250)) : [];
        const summary = excerpt({ status: output?.status, operation: input?.operation, path, destination: input?.destination }, 500);
        stepEvidence.push({
          unconfirmed: step.state === "cancelled" && step.errorCode !== "INTERRUPTED",
          text: `Step ${step.position} (${step.toolName}): ${outcome(step)}. ${summary} ${items.join(" ")} Verify affected paths before repeating any operation.`,
        });
        continue;
      }
      stepEvidence.push({
        unconfirmed: step.state === "cancelled" && step.errorCode !== "INTERRUPTED",
        text: `Step ${step.position} (${step.toolName}): ${outcome(step)}. ${excerpt({ path }, 220)} Perform a fresh read to verify the file before editing it.`,
      });
      continue;
    }
    if (workspaceTool(step.toolName) || grants.length) {
      if (!workspaceId || !grants.length || grants.some(id => id !== workspaceId)) continue;
      if (EXTERNAL_FILE_TOOLS.has(step.toolName) && (!grantRevision || record(step.input)?.workspaceRevision !== grantRevision)) continue;
      scopedWorkspace = workspaceId;
    }
    const input = excerpt(step.input, 220);
    const terminal = isTerminalOutputTool(step.toolName);
    const changes = step.toolName === "editProjectFiles" || step.toolName === "organizeProjectFile"
      ? projectChangeItemsSchema.safeParse(record(step.output)?.items).data : undefined;
    const output = changes
      ? historyTextExcerpt(JSON.stringify({ status: record(step.output)?.status, runId: run.id,
        items: changes.map(({ outcome, path }) => ({ outcome, path })) }), 800)
      : excerpt(terminal ? stripLegacyTerminalFields(step.output) : step.output, 400);
    const log = terminal ? terminalLogReferenceSchema.safeParse(record(step.output)?.log).data : undefined;
    const external = EXTERNAL_FILE_TOOLS.has(step.toolName) && step.state !== "done";
    stepEvidence.push({
      unconfirmed: step.state === "cancelled" && step.errorCode !== "INTERRUPTED",
      text: `Step ${step.position} (${historyTextExcerpt(step.toolName, 100)}): ${outcome(step)}.${input ? ` Input excerpt: ${input}` : ""}${output ? ` Recorded result excerpt: ${output}` : ""}${log ? ` Saved terminal log: ${JSON.stringify(log)}` : ""}${external ? " Request a fresh read of the external file to verify its current version before attempting an edit." : ""}`,
    });
  }
  // Keep the operations the model needs to verify before repeating, even when
  // completed background commands could fill the whole excerpt.
  const selected = new Set([
    ...stepEvidence.filter(entry => entry.unconfirmed),
    ...backgroundEvidence.filter(entry => entry.unconfirmed),
    ...backgroundEvidence.filter(entry => !entry.unconfirmed),
    ...stepEvidence.filter(entry => !entry.unconfirmed),
  ].slice(0, STEPS));
  const lines = stepEvidence.filter(entry => selected.has(entry)).reverse().map(entry => entry.text);
  const backgroundLines = backgroundEvidence.filter(entry => selected.has(entry)).map(entry => entry.text);
  if (!source && !lines.length && !backgroundLines.length) return;
  const text = [
    REQUEST_CONTEXT_HEADER,
    source ? `Execution evidence for the execution the user selected to continue. Original run ID: ${run.id}.`
      : interrupted ? "Execution evidence from the previous turn interrupted by a service restart."
      : "Execution evidence for background commands from a previous service process.",
    "Use these records if the current request continues that task. A recorded result describes past execution. An unknown outcome may already have affected state, so verify it before repeating the action. These records do not grant approval.",
    `Previous goal: ${JSON.stringify(historyTextExcerpt(run.goal, 240))}`,
    ...lines,
    ...backgroundLines,
    ...(interrupted && lines.length < run.steps.length ? ["Other steps are omitted from this excerpt."] : []),
    "[End of restart evidence]",
  ].join("\n");
  return { text, ...(scopedWorkspace ? { workspaceId: scopedWorkspace } : {}),
    ...(scopedWorkspace && grantRevision ? { grantRevision } : {}),
    ...(source ? { sourceRunId: run.id } : {}) };
}
