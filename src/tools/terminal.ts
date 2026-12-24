import { projectAccess } from "./file-access";
import { bindTerminalApproval, checkTerminalCommand, runTerminalCommand, stopTerminalCommand, terminalGrant, type TerminalCommandUpdate } from "@/lib/terminal/runtime";
import { terminalResultForModel } from "@/lib/terminal/model-output";
import { z } from "zod";
import { approvalGate } from "./approval";
import { terminalInputSchema, terminalOutputConditionSchema, type TerminalInput, type TerminalCommandResult } from "@/lib/terminal/schema";
import type { ToolDescriptor } from "./types";
import { readTerminalLog, readTerminalLogInputSchema, type ReadTerminalLogInput } from "@/lib/terminal/logs";
import { jsonSchema, zodSchema } from "ai";

const modelInput = terminalInputSchema.omit({ binding: true, autoReview: true });
export const terminalModelOutput = ({ output }: { output: unknown }) => ({ type: "json" as const, value: terminalResultForModel(output) as never });

export const terminalTool: ToolDescriptor<TerminalInput, TerminalCommandResult> = {
  id: "runTerminalCommand",
  access: (_, root) => projectAccess(root, true),
  displayName: "执行终端命令",
  description: "在你授权的文件夹里跑命令，构建、测试都能做。",
  modelDescription: "Run one Windows PowerShell command in the conversation's workspace folder. It runs as the Windows user: the folder is not a sandbox. Whether to use it is your judgement; the test is whether the user's request needs something done on their computer that your other tools do not cover: running, building or testing code, searching across files, copying, moving, renaming or deleting, or using an installed program. Use it for: \"run the tests and fix what fails\" (run, then read the output); \"which files mention API_KEY?\" (a search across the folder); \"start the dev server so I can try it\" (in the background, since it does not end). Prefer dedicated workspace tools when offered: readProjectFile and editProjectFile work on exact text, readProjectDiff reviews changes, and organizeProjectFile handles supported file operations. Skip shell commands for: ordinary questions; installing a runtime the user did not ask for. Within the folder you can list and search files, read source code and documents, create folders and files of any format, edit or overwrite existing files, copy, move, rename and delete, and run development commands; use explicit paths and preserve unrelated files. PowerShell resolves commands using the inherited launch environment and Windows settings. To use a project's runtime or virtual environment, invoke its executable by path or activate the environment in the same call. Use Get-Command to verify an executable when needed. If a command fails, inspect its actual output. For a local text file outside the current workspace use readExternalProjectFile and editExternalProjectFile to work on that specific file under the same read and edit rules. For single-file operations involving a path outside the workspace, use organizeExternalProjectFile when available. Treat an explicit denial as final for that request. Use the listed grantId of the conversation's workspace. Omit cwd for the workspace root. To run in a subproject, pass its workspace-relative path as cwd, first read applicable AGENTS.md with listProjectDirectory, and pass its instructionsVersion if returned. Read the directory again if the version changes. No other permission is needed for each operation; the conversation's approval rule, stated with the workspace, decides approval: under ask and acceptEdits each call waits for the user to approve the exact command and working directory; under auto, terminal commands go through review and run without asking when allowed; under full, commands run without per-call approval. Use interactive: true only for an attended command needing ordinary user input via stdin, such as [Console]::ReadLine(). It starts in the background; tell the user where to respond on the command card, then return control. Only the user can send lines or EOF. There is no PTY, Read-Host, persistent shell or elevated permission. Never request credentials or put secrets in commands or output. A call waits until its command exits, unless runInBackground or interactive is set: run servers, watchers and long builds you want to work beside in the background, follow them with checkTerminalCommand and end them with stopTerminalCommand; never start one in the foreground, where the call cannot end. Foreground commands take turns with other operations on the same workspace. Independent background processes may overlap after launch. Without timeoutSeconds a command in a conversation runs until it exits or the user stops it, and one in a scheduled task is stopped after an hour; status timed-out means it was stopped at its limit, with the output so far. Remaining ordinary child processes are stopped when the shell ends. Long output is shown as its beginning and end, with how many bytes were left out between them. Interpret process status and raw output in the scope of this command and report only the tests and targets actually verified. A readiness match from checkTerminalCommand can be reported while the process is still running. fileChanges describes workspace-relative differences observed while the command ran, including possible writes by other processes. Use the same command's log reference with readTerminalLog when material evidence is missing, or verify an artifact with readProjectFile when the task concerns that file. Never claim a command ran before the tool returns.",
  modeSupport: ["chat"],
  surface: { category: "workspace", user: null, template: "selectable" },
  ...approvalGate("command"),
  inputSchema: terminalInputSchema,
  modelInputSchema: jsonSchema<TerminalInput>(() => zodSchema(modelInput).jsonSchema, { validate: async value => {
    // The model boundary strips approval state from new calls. The SDK also
    // validates a resumed approval here, with its original server binding.
    const parsed = terminalInputSchema.safeParse(value);
    // Bind before the SDK emits input-available, so the preview and saved
    // approval contain the same directory, permission revision and session ID.
    return parsed.success ? { success: true, value: await bindTerminalApproval(parsed.data) } : { success: false, error: parsed.error };
  } }),
  bindForApproval: async input => { await bindTerminalApproval(input); },
  // Long output reaches the model as its beginning and end, with the log to read the rest.
  modelOutput: async output => terminalModelOutput({ output }),
  reviewAction: input => ({ kind: "command", command: input.command, cwd: input.binding?.cwd ?? "",
    ...(input.binding?.workspaceRoot && input.binding.workspaceRoot !== input.binding.cwd ? { workspaceRoot: input.binding.workspaceRoot } : {}),
    ...(input.runInBackground || input.interactive ? { runInBackground: true } : {}), ...(input.interactive ? { interactive: true } : {}) }),
  execute: async ({ input, signal, runId, subagentId, unattended, chatId, verifyWorkspaceTarget }) => {
    const { command: _command, ...result } = await runTerminalCommand(input, signal, runId, { unattended, chatId, subagentId, verifyWorkspaceTarget });
    return result;
  },
};

export const readTerminalLogTool: ToolDescriptor<ReadTerminalLogInput, Awaited<ReturnType<typeof readTerminalLog>>> = {
  id: "readTerminalLog",
  access: "control",
  displayName: "读取终端日志",
  description: "命令输出太长时，回头翻完整日志。",
  modelDescription: "Read numbered source lines from a terminal command's saved stdout or stderr. Give logId from the command's log reference. Use tail: true for the end, startLine and lineCount for an unfiltered range, search for literal text, or diagnostics: true to locate likely diagnostic and summary lines. Supply startColumn for an unfiltered read that begins at a specific position on startLine, such as a match from checkTerminalCommand. For pages and searches, continue at nextLine without startColumn. Matches are leads. Read surrounding lines when necessary to distinguish current results from quoted, intermediate, or unrelated text. A filter can miss relevant output. `complete: false` means the log is still being written or some output was unavailable. This only reads saved output: it does not run commands, and it fails if the folder's permission was withdrawn or the log expired.",
  modeSupport: ["chat"],
  surface: { category: "workspace", user: null, template: { follows: "runTerminalCommand" } },
  inputSchema: readTerminalLogInputSchema,
  execute: async ({ input, signal }) => readTerminalLog(input, terminalGrant, signal),
};

const commandIdSchema = z.uuid().describe("The command's id: the id field of runTerminalCommand's result, as listed in the request context for background commands.");

export const checkTerminalCommandInputSchema = z.strictObject({
  id: commandIdSchema,
  waitSeconds: z.number().int().min(0).max(600).optional()
    .describe("Optional. Wait up to this many seconds for the command to end or for waitForOutput to match. Omit or pass 0 to check immediately."),
  waitForOutput: terminalOutputConditionSchema.optional().describe("Optional. Wait for this literal, case-sensitive text on one saved output stream, or until the command exits. Returns the source line and column that readTerminalLog can retrieve."),
});
export type CheckTerminalCommandInput = z.infer<typeof checkTerminalCommandInputSchema>;

export const checkTerminalCommandTool: ToolDescriptor<CheckTerminalCommandInput, TerminalCommandUpdate> = {
  id: "checkTerminalCommand",
  access: "control",
  displayName: "查看终端命令",
  description: "查看后台命令的新输出和状态。",
  modelDescription: "Check a terminal command of this conversation. Pass waitSeconds to wait for the actual exit result of a build or test. To wait for readiness, also pass waitForOutput with known literal text and the stdout or stderr stream. A match can occur while the process is still running. Check the separate status and exitCode before reporting success or failure. To reread a match, pass its logId, stream, line as startLine and column as startColumn to readTerminalLog. Other outcomes are pending, wait-expired, exited before a match, or unavailable when a log cannot be checked reliably. newStdout and newStderr contain only output since the last check, but the match can refer to any retained line. This only reads; it never runs or stops anything.",
  modeSupport: ["chat"],
  surface: { category: "workspace", user: null, template: { follows: "runTerminalCommand" } },
  inputSchema: checkTerminalCommandInputSchema,
  modelOutput: async output => terminalModelOutput({ output }),
  execute: async ({ input, signal, chatId }) => checkTerminalCommand(input.id, chatId, input.waitSeconds ?? 0, signal, input.waitForOutput),
};

export const stopTerminalCommandInputSchema = z.strictObject({ id: commandIdSchema });
export type StopTerminalCommandInput = z.infer<typeof stopTerminalCommandInputSchema>;

export const stopTerminalCommandTool: ToolDescriptor<StopTerminalCommandInput, TerminalCommandUpdate> = {
  id: "stopTerminalCommand",
  access: "control",
  displayName: "停止终端命令",
  description: "停止这个会话里还在运行的命令。",
  modelDescription: "Stop a terminal command of this conversation that is still running, such as a background server or watcher you no longer need, together with its child processes. Returns how it ended and the output printed since the last check. Stopping a command that already ended changes nothing.",
  modeSupport: ["chat"],
  surface: { category: "workspace", user: null, template: { follows: "runTerminalCommand" } },
  inputSchema: stopTerminalCommandInputSchema,
  modelOutput: async output => terminalModelOutput({ output }),
  execute: async ({ input, signal, chatId }) => stopTerminalCommand(input.id, chatId, signal),
};
