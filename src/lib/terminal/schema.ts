import { z } from "zod";
import { autoReviewSchema } from "@/lib/approvals/auto-review-schema";
import { inspectionCommand, inspectionTarget, inspectionVariables } from "./inspect-command";
import { artifactPath, requiredFiles } from "@/lib/project-files/inputs/file";

// outputBytes bounds the in-memory capture; tailBytes of it keep each stream's latest output.
// There is no cap on commands running at once: each conversation and task may
// run as many as its work needs. Only finished records are retained and pruned.
// modelOutputBytes is what the model is sent of a command's output at first: its beginning and end. Compared
// with a real model on a test log whose one failure sat in the middle, 16 KiB found it every time and used about
// a quarter of the input, while 64 KiB hid the gap and the model reported no failure; the rest is in the log.
export const TERMINAL_LIMITS = { outputBytes: 64 * 1024, tailBytes: 8 * 1024, modelOutputBytes: 16 * 1024, retainedSessions: 32, retentionMs: 30 * 60_000 } as const;
export const terminalExcerptCharacters = 440;
/**
 * The longest a command may be given, and what a command in a run nobody is
 * watching gets when it names no time of its own. In a conversation the person
 * can stop a command, so none is imposed there; a scheduled task has no one to
 * stop a server or a hung process, so it is stopped after an hour.
 */
export const TERMINAL_MAX_TIMEOUT_SECONDS = 24 * 60 * 60;
export const TERMINAL_UNATTENDED_TIMEOUT_SECONDS = 60 * 60;
/** Where the complete output of a command that exceeded the capture was saved. */
export const terminalLogReferenceSchema = z.object({
  id: z.uuid(), stdoutBytes: z.number().int().nonnegative(), stderrBytes: z.number().int().nonnegative(),
  complete: z.boolean(), expiresAt: z.string(),
});
export type TerminalLogReference = z.infer<typeof terminalLogReferenceSchema>;

export const terminalBindingSchema = z.strictObject({
  interactive: z.literal(true).optional(),
  // Absent on pre-versioned history. The executable path stays server-side.
  shell: z.strictObject({ id: z.string().regex(/^[a-f0-9]{64}$/), label: z.string().min(1).max(100) }).optional(),
  sessionId: z.uuid(), grantId: z.string().min(1).max(200), revision: z.string().min(1), cwd: z.string().min(1).max(4000),
  workspaceRoot: z.string().min(1).max(4000).optional(), directoryIdentity: z.string().optional(),
  instructionsVersion: z.string().regex(/^[a-f0-9]{16}$/).nullable().optional(),
});
const terminalFields = z.strictObject({
  grantId: z.string().min(1).max(200).describe("grantId of the conversation's workspace folder."),
  cwd: z.string().trim().min(1).max(4000).optional().describe("Initial directory inside the workspace, as a relative or absolute path. Defaults to the workspace root."),
  instructionsVersion: z.string().regex(/^[a-f0-9]{16}$/).optional()
    .describe("Version from listProjectDirectory when the terminal directory has applicable scoped AGENTS.md instructions. Read and follow those instructions before running the command."),
  command: z.string().trim().min(1).refine(value => !value.includes("\0"), "NUL is not allowed").describe(
    "Supply exactly one of command or inspectTool. For execution, use PowerShell for this single invocation. When asked to execute a supplied command, copy it verbatim here. " +
    "Leave out wrappers, retry loops, output formatting and file writes unless explicitly requested. " +
    "For a script you are asked to write, include only the authorized operations.",
  ),
  timeoutSeconds: z.number().int().min(1).max(TERMINAL_MAX_TIMEOUT_SECONDS).optional()
    .describe("Optional. Stop the command after this many seconds and return what it printed so far with status timed-out. Set it for a command that may not exit on its own or may hang: a server, a watcher, a network call. Leave it out for builds and tests that end by themselves; in a conversation there is no limit, and a scheduled task stops a command after an hour."),
  interactive: z.boolean().optional()
    .describe("For a program that needs non-secret user input from a pipe. Runs in the background. Only the user can send lines or EOF on its terminal card. No TTY or Read-Host. Unavailable in unattended tasks."),
  runInBackground: z.boolean().optional()
    .describe("Optional. Start the command and return at once with its id while it keeps running: for a server, a watcher, or a long build or test run you want to keep working beside. Read what it printed with checkTerminalCommand (it can wait for the command to end), stop it with stopTerminalCommand; the next turn is told when it ends. Leave it out for commands whose result you need before going on."),
  inspectTool: inspectionTarget.optional(),
  inspectVariables: inspectionVariables,
  alternativeTo: z.uuid().optional().describe("Failed session ID when another read-only probe can answer the same question. Explain the limitation. Never for repairs or uncertain effects."),
  deliverables: requiredFiles.optional().describe("All workspace-relative files this command must produce. Check their contents. Report unexpected changes separately."),
  verifyFile: artifactPath
    .optional().describe("For a separate foreground validation of an existing artifact, give its workspace-relative path. Check the contents and print the full SHA-256 of the bytes tested on its own stdout line on success. RiA matches it against the unchanged file. This proves version identity only."),
  binding: terminalBindingSchema.optional(),
  autoReview: autoReviewSchema.optional(),
});
export const terminalModelInput = terminalFields.omit({ binding: true, autoReview: true }).partial({ command: true });
export const terminalInputSchema = terminalFields.refine(input => !input.verifyFile ||
  (!input.inspectTool && !input.interactive && !input.runInBackground), "File checks require a foreground validation command.")
  .refine(input => input.inspectTool === undefined ? input.inspectVariables === undefined :
    !input.interactive && !input.runInBackground && !input.deliverables && input.command === inspectionCommand(input.inspectTool, input.inspectVariables),
  "A tool inspection requires its exact foreground discovery command.");
export const terminalLineLimit = 4096;
export const terminalWriteSchema = z.strictObject({
  revision: z.number().int().nonnegative(),
  line: z.string().max(terminalLineLimit).refine(text => !/[\r\n\0]/.test(text)).nullable(),
});
export type TerminalWrite = z.infer<typeof terminalWriteSchema>;
export type TerminalInput = z.infer<typeof terminalInputSchema>;
const fileVersionSchema = z.object({
  bytes: z.number().nonnegative(), lines: z.number().int().nonnegative().optional(),
  hash: z.string().optional(), version: z.string().optional(),
});
export const terminalFileChangeSchema = z.object({
  path: z.string().min(1).max(4000),
  kind: z.enum(["created", "modified", "deleted"]),
  before: fileVersionSchema.nullable(), after: fileVersionSchema.nullable(),
});
export type TerminalFileChange = z.infer<typeof terminalFileChangeSchema>;
export const terminalFileChangesSchema = z.object({ files: z.array(terminalFileChangeSchema).max(100), complete: z.boolean() });
export type TerminalFileChanges = z.infer<typeof terminalFileChangesSchema>;
export const backgroundTerminalResultSchema = z.object({
  status: z.enum(["completed", "failed", "stopped", "timed-out"]),
  exitCode: z.number().int().nullable(),
  finishedAt: z.iso.datetime(),
  stdout: z.string(),
  stderr: z.string(),
  outputOmitted: z.boolean(),
  shell: z.string().max(100).optional(),
  cwd: z.string().optional(),
  log: terminalLogReferenceSchema.optional(),
  fileChanges: terminalFileChangesSchema.optional(),
  deliverables: requiredFiles.optional(),
});
export type BackgroundTerminalOutcome = Pick<z.infer<typeof backgroundTerminalResultSchema>, "status" | "exitCode" | "log" | "cwd"> & { command: string };
export type TerminalPathSource = "launch" | "machine" | "user" | "unknown";
export type TerminalVariableSource = {
  effective: "launch" | "machine" | "user" | "absent";
  empty: boolean; launch: boolean; user: boolean | null; machine: boolean | null;
};
type ToolResolutionMatch = {
  kind: string; command: string; target?: string;
  pathSource?: TerminalPathSource; locations?: string[]; possibleAppAlias?: boolean;
  /** Older inspections inferred a version manager from the path. */
  possibleManagerEntry?: boolean;
};
type CommandLookup = {
  name: string;
  selected: ToolResolutionMatch | null; shadowed: ToolResolutionMatch[]; moreMatches: boolean;
};
export type ToolResolution = (CommandLookup | { tools: CommandLookup[] }) & {
  scope: string; runtimeVersion: "not probed";
  configuration: "read" | "unavailable";
  variables: Record<string, TerminalVariableSource>;
  /** Older inspections also looked up project version declarations. */
  requirements?: { file: string; fields?: Record<string, string>; unavailable?: true; searchIncomplete?: true }[];
};
export type TerminalSessionView = {
  fileCheck?: { path: string; status: "matched"; hash: string; bytes: number }
    | { path: string; status: "unavailable" | "changed" | "digest-mismatch" };
  toolResolution?: ToolResolution;
  id: string; grantId: string; command: string; cwd: string; shell: string;
  /** File changes can be checked in a later reply without the launch binding. */
  grantRevision?: string;
  /** Paths in fileChanges are relative to this folder, or to cwd for old records. */
  workspaceRoot?: string;
  status: "running" | "completed" | "failed" | "stopped" | "timed-out";
  stdout: string; stderr: string; exitCode: number | null; truncated: boolean;
  startedAt: string; finishedAt: string | null;
  fileChanges?: TerminalFileChanges;
  /** Only a background exit can be checked without the original request. */
  deliverables?: string[];
  /** The time limit the command ran under, when it had one. */
  timeoutSeconds?: number;
  /** Started in the background: the call returned while the command kept running. */
  background?: true;
  /** A saved result without a live terminal session. */
  historical?: true;
  /** A single-use revision guards against retries and simultaneous sends. */
  stdin?: { revision: number; state: "open" | "sending" | "closed" };
  /** Present when a saved log is available. */
  log?: TerminalLogReference;
};
export const terminalOutputConditionSchema = z.strictObject({
  stream: z.enum(["stdout", "stderr"]).default("stdout"),
  text: z.string().min(1).max(200).refine(text => !!text.trim() && !/[\r\n\0]/.test(text), "Use a non-empty literal on one line."),
});
export type TerminalOutputCondition = z.infer<typeof terminalOutputConditionSchema>;
export const terminalOutputEvidenceSchema = z.discriminatedUnion("outcome", [
  z.object({ outcome: z.literal("matched"), logId: z.uuid(), stream: z.enum(["stdout", "stderr"]), line: z.number().int().positive(),
    column: z.number().int().positive().optional(), text: z.string() }),
  z.object({ outcome: z.enum(["pending", "wait-expired", "exited", "unavailable"]) }),
]);
export type TerminalOutputEvidence = z.infer<typeof terminalOutputEvidenceSchema>;
// The complete command belongs to the tool input and the live session view.
// Echoing it in each result duplicates large scripts throughout chat history.
export type TerminalCommandResult = Omit<TerminalSessionView, "command">;
/** Only the unread output is delivered by a status check or input write. */
export type TerminalCommandUpdate = Omit<TerminalCommandResult, "stdout" | "stderr"> & {
  newStdout: string; newStderr: string; omittedBytes?: number;
  /** Durable excerpts are never counted as new process output. */
  stdout?: string; stderr?: string;
  modelOutputOmitted?: true; outputEvidence?: TerminalOutputEvidence;
};
export const terminalRuntimeAllowed = () => ["desktop", "test"].includes(process.env.APP_RUNTIME ?? "") && (process.platform === "win32" || process.env.APP_RUNTIME === "test");
