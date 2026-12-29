import type { ModelMessage, UIMessage } from "ai";
import { readMessageNotice } from "@/lib/chat/invocation-schema";
import { readWorkspaceReferences } from "@/lib/project-files/reference-schema";
import { workspacePathKey } from "@/lib/project-files/relative-name";
import type { ParentContext, ParentFileLine, ParentRecord } from "./context-info";

export type { ParentContext } from "./context-info";

/** A projection needs the current scope and document versions, never the executor. */
export type ParentContextAccess = {
  workspace: { id: string } | null;
  directoryScope?: { relativePath: string };
  allows: (tool: { id: string }) => boolean;
  bindDocuments: (sources: { documentId: string; contentHash: string }[]) => Promise<ReadonlyMap<string, string>>;
};

const credentialName = /api[-_ ]?key|token|secret|password|passwd|approval[-_ ]?(?:id|token|code)|密码|密钥|令牌|审批凭证/;
// Consume escaped delimiters and truncated quoted values as one secret.
const quotedValue = /(["'\x60])(?:\\[\s\S]|(?!\1)[^\\])*(?:\1|\\?$)/;
const scheme = /(?:basic|bearer|token|api[-_]?key)\s+/;
const quotedCredential = new RegExp(String.raw`(?:authorization|cookie|${credentialName.source})["'\x60]?\s*[:=：]\s*(?:${scheme.source})?${quotedValue.source}`, "gi");
const plainCredential = new RegExp(String.raw`(?:${credentialName.source})["'\x60]?\s*[:=：]\s*(?:${scheme.source})?[^\s,;，；。]+`, "gi");
const authorizationValue = new RegExp(String.raw`\bauthorization["']?\s*[:=：]\s*(?:${scheme.source}[^\s,;，；。]+|[^\s,;，；。]+(?=[,;，；。]|$))`, "gim");

// Preserve adjacent constraints when removing recognizable credentials.
export function referenceText(value: string) {
  return value
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi, "[redacted]")
    .replace(quotedCredential, "[redacted]")
    .replace(authorizationValue, "[redacted]")
    .replace(/(?:(?:^|["'\x60{,])[ \t]*(?:proxy-)?authorization["']?\s*[:=：]|\bauthorization\s*=)[^\r\n]*/gim, "[redacted]")
    .replace(/(?:set-)?cookie["']?\s*[:=：][^\r\n;；。]*(?:[;；][ \t]*[^\s;；=]+[ \t]*=[^\r\n;；。]*)*/gi, "[redacted]")
    .replace(plainCredential, "[redacted]")
    .replace(/\bbearer\s+[\w.~+/=-]+|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{8,}/gi, "[redacted]")
    .replace(/:\/\/[^/\s]+:[^/\s]+@/g, "://[redacted]@");
}

function readRecord(name: string, input: unknown, output: unknown): ParentRecord | undefined {
  if (!input || typeof input !== "object" || !output || typeof output !== "object") return;
  const args = input as Record<string, unknown>, result = output as Record<string, unknown>;
  if (name === "readProjectFile" && typeof result.grantId === "string" && args.grantId === result.grantId
    && typeof result.path === "string" && typeof result.hash === "string" && Array.isArray(result.lines)) {
    const path = result.path.replaceAll("\\", "/");
    if (typeof args.path !== "string" || workspacePathKey(args.path) !== path || /(^|\/)\.{0,2}(\/|$)|[:\0]/.test(path)) return;
    const lines = result.lines.flatMap<ParentFileLine>(item => {
      if (!Number.isInteger(item?.line) || typeof item.text !== "string") return [];
      const line: ParentFileLine = { line: item.line, text: item.text };
      if (Number.isSafeInteger(item.startColumn) && item.startColumn > 0) line.startColumn = item.startColumn;
      if (item.truncated === true) {
        line.truncated = true;
        if (Number.isSafeInteger(item.nextColumn) && item.nextColumn > (line.startColumn ?? 1)) line.nextColumn = item.nextColumn;
      }
      return [line];
    });
    if (!lines.length || lines.some(line => /-----(?:BEGIN|END) .*PRIVATE KEY/i.test(line.text))) return;
    const clean = referenceText(lines.map(item => item.text).join("\n")).split("\n");
    if (clean.length !== lines.length) return;
    return { kind: name, grantId: result.grantId, path, hash: result.hash,
      lines: lines.map((line, index) => ({ ...line, text: clean[index] })) };
  }
  if (name === "readDocument" && typeof result.documentId === "string" && args.documentId === result.documentId
    && typeof result.contentHash === "string" && typeof result.offset === "number" && typeof result.text === "string") {
    return { kind: name, documentId: result.documentId, contentHash: result.contentHash, offset: result.offset, text: referenceText(result.text) };
  }
}

/** Intersect the accepted step with original UI text. Projected user messages
 * can also hold attachments, saved request data, scoped rules and notices. */
export function captureParentContext(params: {
  chatId: string; runId: string | null; original: readonly UIMessage[]; updates: readonly string[];
  historyGap?: { text: string; requests?: readonly string[] };
  fitted: { messages: ModelMessage[]; summary: string; requests: readonly { text?: string; appliedUserUpdate?: number }[] };
  textOnlySummary: boolean;
}): ParentContext {
  const { chatId, runId, fitted, original, updates, historyGap } = params;
  const allowed = { user: new Set<string>(), assistant: new Set<string>() };
  let mixed = !!fitted.summary && !params.textOnlySummary;
  for (const message of original) {
    if (message.role === "system") continue;
    if (readMessageNotice(message.metadata)) { mixed = true; continue; }
    if (readWorkspaceReferences(message.metadata)?.length || (message.metadata as { resumeRunId?: string } | undefined)?.resumeRunId
      || message.parts.some(part => part.type === "file" || part.type === "dynamic-tool" || part.type.startsWith("tool-"))) mixed = true;
    if (message.role === "assistant" && mixed) continue;
    for (const part of message.parts) if (part.type === "text") allowed[message.role].add(part.text);
  }
  const records: ParentRecord[] = [];
  const pending = new Map<string, { name: string; input: unknown }>();
  for (const message of fitted.messages) {
    if (message.role === "system") continue;
    const parts = typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
    // A replayed turn keeps applied steering in separate text parts. Pin
    // the whole visible request when summarizing, including every revision.
    if (message.role === "user") {
      const text = parts.flatMap(part => part.type === "text" && allowed.user.has(part.text) && part.text.trim()
        ? [referenceText(part.text)] : []).join("\n");
      if (text) records.push({ kind: "user", text });
      continue;
    }
    for (const part of parts) {
      if (part.type === "text" && message.role === "assistant" && allowed.assistant.has(part.text) && part.text.trim()) {
        records.push({ kind: "assistant", text: referenceText(part.text) });
      } else if (part.type === "tool-call") {
        pending.set(part.toolCallId, { name: part.toolName, input: part.input });
      } else if (part.type === "tool-result") {
        const call = pending.get(part.toolCallId);
        pending.delete(part.toolCallId);
        if (call?.name !== part.toolName || part.output.type !== "json") continue;
        const record = readRecord(call.name, call.input, part.output.value);
        if (record) records.push(record);
      }
    }
  }
  const excerpts = fitted.requests.flatMap(entry => entry.text
    ? [(entry.appliedUserUpdate ? "Earlier user correction: " : "Earlier user request: ") + referenceText(entry.text)] : []);
  let incompleteRequest = false;
  if (historyGap && historyGap.requests?.length !== 0) {
    const block = historyGap.text.trim();
    const visible = fitted.messages.some(message => message.role === "user" && (typeof message.content === "string"
      ? message.content.includes(block) : message.content.some(part => part.type === "text" && part.text.includes(block))));
    if (!visible || !historyGap.requests) incompleteRequest = true;
    else for (const text of historyGap.requests) excerpts.push("Earlier user request: " + referenceText(text));
  }
  return { chatId, runId, records, updates: updates.map(referenceText), excerpts: excerpts.join("\n"), incompleteRequest,
    summary: params.textOnlySummary ? referenceText(fitted.summary) : "",
    omittedSummary: !!fitted.summary && !params.textOnlySummary };
}

/** Emit inert, paired observations with paths relative to the child's root.
 * No SDK tool or approval parts are replayed in the task. */
export async function eligibleContext(snapshot: ParentContext, delegation: ParentContextAccess, tools: object) {
  const directory = delegation.directoryScope?.relativePath.replaceAll("\\", "/");
  const permits = (id: string) => Object.hasOwn(tools, id) && delegation.allows({ id });
  const documents = permits("readDocument") ? await delegation.bindDocuments(snapshot.records.flatMap(item =>
    item.kind === "readDocument" ? [{ documentId: item.documentId, contentHash: item.contentHash }] : [])) : undefined;
  const records: string[] = [];
  const required: string[] = [];
  if (snapshot.excerpts) required.push(snapshot.excerpts);
  for (const item of snapshot.records) {
    switch (item.kind) {
      case "user":
        records.push("user: " + item.text);
        required.push(item.text);
        break;
      case "assistant":
        if (!directory) records.push("assistant: " + item.text);
        break;
      case "readProjectFile": {
        if (!permits(item.kind) || item.grantId !== delegation.workspace?.id || (directory && !item.path.startsWith(directory + "/"))) break;
        const path = directory ? item.path.slice(directory.length + 1) : item.path;
        records.push(JSON.stringify({ tool: item.kind, input: { path }, result: { hash: item.hash, lines: item.lines } }));
        break;
      }
      case "readDocument":
        if (documents?.has(item.documentId) && documents.get(item.documentId) === item.contentHash) records.push(JSON.stringify({ tool: item.kind, input: { documentId: item.documentId, offset: item.offset },
          result: { contentHash: item.contentHash, text: item.text } }));
    }
  }
  const summary = directory ? "" : snapshot.summary;
  if (summary) required.push(summary);
  const updates = snapshot.updates.map(text => "user update: " + text);
  return { records, summary, excerpts: snapshot.excerpts, updates, required: [...required, ...snapshot.updates],
    omittedSummary: snapshot.omittedSummary || (!!directory && !!snapshot.summary) };
}
