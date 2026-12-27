import { z } from "zod";
import { terminalOutputConditionSchema } from "./schema";

/**
 * Full output of commands that exceeded the in-memory capture. Logs live beside
 * the local database, owned by the command's folder grant and run: they are
 * readable only while that folder keeps terminal access, are removed when
 * their run is deleted or they expire, and are not part of workspace backups.
 */
export const TERMINAL_LOG_LIMITS = {
  bytesPerCommand: 64 * 1024 * 1024,
  totalBytes: 512 * 1024 * 1024,
  retentionMs: 7 * 86_400_000,
  readLines: 400,
  readBytes: 48 * 1024,
  lineCharacters: 2000,
  searchMatches: 50,
};

export const readTerminalLogInputSchema = z.strictObject({
  logId: z.uuid().describe("The id of a terminal log referenced by an earlier runTerminalCommand result."),
  stream: z.enum(["stdout", "stderr"]).default("stdout"),
  startLine: z.number().int().min(1).default(1).describe("First 1-based line to return."),
  startColumn: z.number().int().min(1).max(TERMINAL_LOG_LIMITS.bytesPerCommand + 1).optional()
    .describe("Optional 1-based UTF-16 column on startLine. Pass the column from checkTerminalCommand to read a match in a long line."),
  lineCount: z.number().int().min(1).max(TERMINAL_LOG_LIMITS.readLines).default(200).describe(`Lines to return; with search, the most matching lines to return (at most ${TERMINAL_LOG_LIMITS.searchMatches}).`),
  search: z.string().min(1).max(200).optional().describe("Case-insensitive text to find; returns matching line numbers from startLine instead of a range."),
  diagnostics: z.literal(true).optional().describe("Locate candidate diagnostic and summary lines with their original numbers. Read nearby unfiltered lines to check what they refer to."),
  tail: z.literal(true).optional().describe("Read the last lineCount saved lines. Omit search, diagnostics and startLine."),
}).refine(input => [input.search, input.diagnostics, input.tail].filter(Boolean).length <= 1 && (!input.tail || input.startLine === 1),
  "Choose at most one of search, diagnostics and tail. A tail read cannot specify a starting line.")
  .refine(input => input.startColumn === undefined || !(input.search || input.diagnostics || input.tail), "Use startColumn with an unfiltered range.");
export type ReadTerminalLogInput = z.infer<typeof readTerminalLogInputSchema>;

const commandIdSchema = z.uuid().describe("The command's id: the id field of runTerminalCommand's result, as listed in the request context for background commands.");

export const checkTerminalCommandInputSchema = z.strictObject({
  id: commandIdSchema,
  waitSeconds: z.number().int().min(0).max(600).optional()
    .describe("Optional. Wait up to this many seconds for the command to end or for waitForOutput to match. Omit or pass 0 to check immediately."),
  waitForOutput: terminalOutputConditionSchema.optional().describe("Optional. Wait for this literal, case-sensitive text on one saved output stream, or until the command exits. Returns the source line and column that readTerminalLog can retrieve."),
});
export type CheckTerminalCommandInput = z.infer<typeof checkTerminalCommandInputSchema>;

export const stopTerminalCommandInputSchema = z.strictObject({ id: commandIdSchema });
export type StopTerminalCommandInput = z.infer<typeof stopTerminalCommandInputSchema>;
