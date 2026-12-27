import { projectAccess } from "./file-access";
import { bindTerminalApproval, checkTerminalCommand, runTerminalCommand, stopTerminalCommand, verifyTerminalApproval } from "@/lib/terminal/runtime";
import { terminalGrant } from "@/lib/terminal/grant";
import { terminalModelOutput } from "@/lib/terminal/model-output";
import { terminalInputSchema, type TerminalInput } from "@/lib/terminal/schema";
import { readTerminalLog } from "@/lib/terminal/logs";
import { jsonSchema, zodSchema } from "ai";
import { implementBuiltin } from "./implement";

const modelInput = terminalInputSchema.omit({ binding: true, autoReview: true });

export const terminalTool = implementBuiltin("runTerminalCommand", {
  access: (_, root) => projectAccess(root, true),
  modelInputSchema: jsonSchema<TerminalInput>(() => zodSchema(modelInput).jsonSchema, { validate: async value => {
    // The model boundary strips approval state from new calls. The SDK also
    // validates a resumed approval here, with its original server binding.
    const parsed = terminalInputSchema.safeParse(value);
    // Bind before the SDK emits input-available, so the preview and saved
    // approval contain the same directory, permission revision and session ID.
    return parsed.success ? { success: true, value: await bindTerminalApproval(parsed.data) } : { success: false, error: parsed.error };
  } }),
  verifyApproval: async (input, { authorizeFolder, signal }) => {
    const command = terminalInputSchema.parse(input);
    await authorizeFolder(command.grantId);
    await verifyTerminalApproval(command, signal);
  },
  bindForApproval: async input => { await bindTerminalApproval(input); },
  // Long output reaches the model as its beginning and end, with the log to read the rest.
  modelOutput: async output => terminalModelOutput({ output }),
  reviewAction: input => ({ kind: "command", command: input.command, cwd: input.binding?.cwd ?? "",
    ...(input.binding?.workspaceRoot && input.binding.workspaceRoot !== input.binding.cwd ? { workspaceRoot: input.binding.workspaceRoot } : {}),
    ...(input.runInBackground || input.interactive ? { runInBackground: true } : {}), ...(input.interactive ? { interactive: true } : {}) }),
  execute: async ({ input, signal, runId, subagentId, unattended, chatId, verifyWorkspaceTarget, canStartStep }) => {
    const { command: _command, ...result } = await runTerminalCommand(input, signal, runId, { unattended, chatId, subagentId, verifyWorkspaceTarget, canStartStep });
    return result;
  },
});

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
