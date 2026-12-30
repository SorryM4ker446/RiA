import { projectAccess } from "./file-access";
import { bindTerminalApproval, checkTerminalCommand, runTerminalCommand, stopTerminalCommand, verifyTerminalApproval } from "@/lib/terminal/runtime";
import { terminalGrant } from "@/lib/terminal/grant";
import { resolveTerminalShell, type TerminalShell } from "@/lib/terminal/shell";
import { terminalModelOutput } from "@/lib/terminal/model-output";
import { terminalInputSchema, terminalModelInput as modelInput, type TerminalInput } from "@/lib/terminal/schema";
import { inspectionCommand } from "@/lib/terminal/inspect-command";
import { readTerminalLog } from "@/lib/terminal/logs";
import { jsonSchema, zodSchema } from "ai";
import { implementBuiltin } from "./implement";

function terminalInputForTurn(signal?: AbortSignal, expected?: TerminalShell) {
  return jsonSchema<TerminalInput>(() => zodSchema(modelInput).jsonSchema, { validate: async value => {
    // The model boundary strips approval state from new calls. The SDK also
    // validates a resumed approval here, with its original server binding.
    if (value && typeof value === "object" && "inspectTool" in value && !("binding" in value)) {
      if ("command" in value || "deliverables" in value) {
        return { success: false, error: new Error("Supply inspectTool without a command or deliverables.") };
      }
      const command = inspectionCommand(value.inspectTool, "inspectVariables" in value ? value.inspectVariables : undefined);
      if (command) value = { ...value, command };
    }
    const parsed = terminalInputSchema.safeParse(value);
    // Bind before the SDK emits input-available, so the preview and saved
    // approval contain the same directory, permission revision and session ID.
    return parsed.success ? { success: true, value: await bindTerminalApproval(parsed.data, signal, expected) } : { success: false, error: parsed.error };
  } });
}

export const terminalTool = implementBuiltin("runTerminalCommand", {
  access: (_, root) => projectAccess(root, true),
  modelInputSchema: terminalInputForTurn(),
  verifyApproval: async (input, { authorizeFolder, signal }) => {
    const command = terminalInputSchema.parse(input);
    await authorizeFolder(command.grantId);
    await verifyTerminalApproval(command, signal);
  },
  bindForApproval: async input => { await bindTerminalApproval(input); },
  // Long output reaches the model as its beginning and end, with the log to read the rest.
  modelOutput: async output => terminalModelOutput({ output }),
  reviewAction: input => ({ kind: "command", command: input.command, cwd: input.binding?.cwd ?? "",
    ...(input.binding?.shell ? { shell: input.binding.shell } : {}),
    ...(input.binding?.workspaceRoot && input.binding.workspaceRoot !== input.binding.cwd ? { workspaceRoot: input.binding.workspaceRoot } : {}),
    ...(input.runInBackground || input.interactive ? { runInBackground: true } : {}), ...(input.interactive ? { interactive: true } : {}) }),
  execute: async ({ input, signal, runId, subagentId, unattended, chatId, verifyWorkspaceTarget, canStartStep }) => {
    const { command: _command, ...result } = await runTerminalCommand(input, signal, runId, { unattended, chatId, subagentId, verifyWorkspaceTarget, canStartStep });
    return result;
  },
});

// Bind the description and validation to the same installation for this turn.
// A failed discovery must leave unrelated workspace tools usable.
export async function terminalForTurn(signal?: AbortSignal): Promise<typeof terminalTool> {
  let shell: TerminalShell;
  try { shell = await resolveTerminalShell(signal); }
  catch (error) {
    signal?.throwIfAborted();
    if (!(error instanceof Error) || !("code" in error) || error.code !== "SERVICE_UNAVAILABLE") throw error;
    return { ...terminalTool, modelDescription: "PowerShell is unavailable on this device. No terminal command can run.",
      bindForApproval: async () => { throw error; },
      modelInputSchema: jsonSchema<TerminalInput>(() => zodSchema(modelInput).jsonSchema,
        { validate: async () => ({ success: false, error }) }) };
  }
  const redirect = shell.edition === "Desktop"
    ? " With ErrorActionPreference=Stop, native stderr redirected by 2>&1 can interrupt a successful script." : "";
  return { ...terminalTool,
    modelDescription: `Interpreter: ${shell.label}.${redirect} ${terminalTool.modelDescription}`,
    modelInputSchema: terminalInputForTurn(signal, shell),
    bindForApproval: async input => { await bindTerminalApproval(input, signal, shell); },
  };
}

export const readTerminalLogTool = implementBuiltin("readTerminalLog", {
  access: "control",
  execute: async ({ input, signal }) => readTerminalLog(input, terminalGrant, signal),
});

export const checkTerminalCommandTool = implementBuiltin("checkTerminalCommand", {
  access: "control",
  modelOutput: async output => terminalModelOutput({ output }),
  execute: async ({ input, signal, chatId }) => checkTerminalCommand(input.id, chatId, input.waitSeconds ?? 0, signal, input.waitForOutput),
});

export const stopTerminalCommandTool = implementBuiltin("stopTerminalCommand", {
  access: "control",
  modelOutput: async output => terminalModelOutput({ output }),
  execute: async ({ input, signal, chatId }) => stopTerminalCommand(input.id, chatId, signal),
});
