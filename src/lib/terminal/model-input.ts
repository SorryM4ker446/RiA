import type { LanguageModelV3Prompt } from "@ai-sdk/provider";
import { inspectionCommand, isLegacyInspection } from "./inspect-command";

function withoutApprovalState(input: unknown, history = false): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const savedInspection = history && "inspectTool" in input && "command" in input;
  if (!savedInspection && !Object.hasOwn(input, "binding") && !Object.hasOwn(input, "autoReview")) return input;
  const { binding, autoReview: _autoReview, ...command } = input as Record<string, unknown>;
  if ((savedInspection || binding) && command.inspectTool && (isLegacyInspection(command) ||
    command.command === inspectionCommand(command.inspectTool, command.inspectVariables))) delete command.command;
  return command;
}

const workspaceChanges = new Set(["editProjectFile", "editProjectFiles", "organizeProjectFile", "organizeExternalProjectFile"]);

/** Receipt ordering is local to delivery and the file summary. */
export function workspaceResultForModel<T extends Record<string, unknown>>(tool: string, value: T) {
  if (!workspaceChanges.has(tool) || !("startedAt" in value)) return value;
  const { startedAt: _start, ...result } = value;
  return result;
}

export function projectTerminalInputs(prompt: LanguageModelV3Prompt): LanguageModelV3Prompt {
  return prompt.map(message => message.role === "tool" ? {
    ...message,
    content: message.content.map(part => {
      if (part.type !== "tool-result" || part.output.type !== "json") return part;
      const value = part.output.value;
      if (!value || typeof value !== "object" || Array.isArray(value)) return part;
      const result = workspaceResultForModel(part.toolName, value);
      return result === value ? part : { ...part, output: { ...part.output, value: result } };
    }),
  } : message.role === "assistant" ? {
    ...message,
    content: message.content.map(part => {
      if (part.type !== "tool-call" || part.toolName !== "runTerminalCommand") return part;
      const input = withoutApprovalState(part.input, true);
      return input === part.input ? part : { ...part, input };
    }),
  } : message);
}

export function sanitizeTerminalToolCall<T extends { toolName: string; input: string }>(call: T): T {
  if (call.toolName !== "runTerminalCommand") return call;
  try {
    const input: unknown = JSON.parse(call.input);
    const command = withoutApprovalState(input);
    return command === input ? call : { ...call, input: JSON.stringify(command) };
  } catch {
    // Let the SDK report malformed tool input as usual.
    return call;
  }
}
