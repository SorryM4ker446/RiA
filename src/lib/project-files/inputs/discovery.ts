import { z } from "zod";
import { LOCAL_FILE_LIMITS } from "@/lib/local-files/limits";
import { workspacePathKey } from "../relative-name";
import { projectGrantId, projectPath } from "./file";

const scope = { grantId: projectGrantId, directory: projectPath.default(".") };
export const scanLimit = LOCAL_FILE_LIMITS.filesPerWalk;

export const listProjectDirectoryInput = z.strictObject({
  ...scope,
  limit: z.number().int().min(1).max(200).default(60),
  offset: z.number().int().min(0).max(scanLimit - 1).default(0).describe("The previous page's nextOffset."),
  expectedVersion: z.string().min(1).max(200).optional().describe("Directory version from the previous page."),
}).refine(input => !input.offset || input.expectedVersion !== undefined, "Supply the previous page's version for a nonzero offset.");

const pathGlob = z.string().min(1).max(500).regex(/^[^:\x00-\x1f]+$/)
  .refine(value => value.split(/[/\\]/).every(part => part && part !== "." && part !== ".."),
    "Use a relative glob without empty, . or .. segments.");

export const searchProjectFilesInput = z.strictObject({
  ...scope,
  exampleOnly: z.boolean().optional().describe("When one example suffices, read a matching source with readProjectFile. Never use for coverage or absence."),
  namePattern: z.string().min(1).max(200).regex(/^[^:/\\\x00-\x1f]+$/).optional().describe("File name filter. * matches any sequence and ? one character. Specify a directory separately."),
  extensions: z.array(z.string().regex(/^\.?[\w-]{1,24}$/)).min(1).max(10).optional().describe("File type filters such as ts or .md."),
  includeGlob: pathGlob.optional().describe("Relative to directory, e.g. src/**/*.ts. * and ? match within a segment, ** matches zero or more segments."),
  excludeGlob: pathGlob.optional().describe("Relative path glob to exclude, e.g. **/*.test.ts. Exclusion overrides all other filters."),
  literal: z.string().min(1).max(240).regex(/^[^\r\n\u0000]+$/).refine(value => !/[\uD800-\uDFFF]/u.test(value)).optional().describe("Single-line search text. Exact unless regex is true."),
  regex: z.boolean().optional().describe("Interpret literal as a ripgrep regular expression. Use ^ and $ for line anchors. No whole-input anchors, look-around or backreferences."),
  limit: z.number().int().min(1).max(100).default(40),
  cursor: z.uuid().optional().describe("To continue an earlier search, pass its nextCursor with the same grantId and no search filters.")
}).refine(input => {
  const hasFilters = !!(input.namePattern || input.literal || input.extensions || input.includeGlob || input.excludeGlob);
  return input.cursor ? !hasFilters && input.regex === undefined && input.exampleOnly === undefined && workspacePathKey(input.directory) === "." : hasFilters && (!input.regex || !!input.literal);
}, "Supply file filters or text (required for regex), or continue with a cursor and no filters.");

export type SearchQuery = z.infer<typeof searchProjectFilesInput>;

export const navigationPosition = z.number().int().positive().max(LOCAL_FILE_LIMITS.fileBytes + 1);
export const navigateProjectCodeInput = z.strictObject({
  grantId: projectGrantId, path: projectPath,
  operation: z.enum(["definition", "references", "diagnostics"]),
  line: navigationPosition.optional().describe("1-based line for definition or references."),
  column: navigationPosition.optional().describe("1-based UTF-16 column on the symbol."),
  expectedHash: z.string().regex(/^[0-9a-f]{16}$/).optional().describe("Current target hash from search or read."),
}).refine(({ operation, line, column }) => operation === "diagnostics"
  ? line === undefined && column === undefined : line !== undefined && column !== undefined,
  "Supply both line and column for navigation and neither for file diagnostics.");

export const projectDiffInput = z.strictObject({
  grantId: projectGrantId,
  scope: z.enum(["workspace", "run"]).default("workspace"),
  path: projectPath.optional(),
  runId: z.string().min(1).max(200).optional().describe("For run scope, an execution ID already known in this conversation. Defaults to the current run."),
  limit: z.number().int().min(1).max(100).default(40),
});
