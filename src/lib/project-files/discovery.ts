import { opendir } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { LOCAL_FILE_LIMITS } from "@/lib/local-files/limits";
import { isSensitiveProjectPath, resolveProjectDirectory } from "@/lib/local-files/safe-path";
import type { DelegatedDirectory } from "@/lib/local-files/delegated-directory";
import { ApiError } from "@/lib/server/api-error";
import { t } from "@/lib/locale";
import { readScopedProjectInstructions } from "@/lib/local-files/project-instructions";
import { ProjectSearch, resumeSearch, saveSearch } from "./search";
import { projectGrant, projectGrantId, projectPath, recheckProjectGrant } from "./service";

const scope = { grantId: projectGrantId, directory: projectPath.default(".") };
const scanLimit = LOCAL_FILE_LIMITS.filesPerWalk;
const inFolder = (directory: string, name: string) => directory === "." ? name : `${directory}/${name}`;
const changed = () => new ApiError({ code: "CONFLICT", message: t("server.projectBrowse.directoryChanged") });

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
  return input.cursor ? !hasFilters && input.regex === undefined && input.directory === "." : hasFilters && (!input.regex || !!input.literal);
}, "Supply file filters or text (required for regex), or continue with a cursor and no filters.");

export type SearchQuery = z.infer<typeof searchProjectFilesInput>;
type WorkspaceCheck = { signal?: AbortSignal; verifyWorkspace?: () => Promise<void>; directoryScope?: DelegatedDirectory };
type ProjectDirectory = Awaited<ReturnType<typeof resolveProjectDirectory>>;

async function verifyDirectory(grant: { realPath: string }, directory: ProjectDirectory) {
  const current = await resolveProjectDirectory(grant, directory.relativePath).catch(() => { throw changed(); });
  if (current.absolutePath !== directory.absolutePath || current.version !== directory.version) throw changed();
}

export async function listProjectDirectory(input: z.infer<typeof listProjectDirectoryInput>, {
  signal, verifyWorkspace, acceptEntry, directoryScope,
}: WorkspaceCheck & { acceptEntry?: (name: string, kind: "file" | "directory" | "link") => boolean } = {}) {
  signal?.throwIfAborted();
  const grant = await projectGrant(input.grantId, directoryScope);
  const directory = await resolveProjectDirectory(grant, input.directory);
  const instructions = await readScopedProjectInstructions(grant, directory.relativePath, signal);
  if (input.expectedVersion && input.expectedVersion !== directory.version) throw changed();
  const started = performance.now();
  const entries: { name: string; path: string; kind: "file" | "directory" | "link" }[] = [];
  let scanned = 0, truncated = false;
  const dir = await opendir(directory.absolutePath);
  try {
    await verifyDirectory(grant, directory);
    for await (const entry of dir) {
      signal?.throwIfAborted();
      if (scanned++ >= scanLimit || performance.now() - started >= LOCAL_FILE_LIMITS.walkTimeoutMs) { truncated = true; break; }
      const relative = inFolder(directory.relativePath, entry.name);
      if (isSensitiveProjectPath(relative)) continue;
      const kind = entry.isSymbolicLink() ? "link" : entry.isDirectory() ? "directory" : entry.isFile() ? "file" : null;
      if (kind && (!acceptEntry || acceptEntry(entry.name, kind))) entries.push({ name: entry.name, path: relative, kind });
    }
  } finally { await dir.close().catch(error => { if (error.code !== "ERR_DIR_CLOSED") throw error; }); }
  await verifyDirectory(grant, directory);
  await verifyWorkspace?.();
  await recheckProjectGrant(grant, directoryScope);
  signal?.throwIfAborted();
  entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const end = input.offset + input.limit;
  const page = entries.slice(input.offset, end);
  return { grantId: grant.id, directory: directory.relativePath, version: directory.version, entries: page, ...(instructions ? { instructions } : {}),
    status: truncated ? "truncated" : page.length ? "ok" : "empty", nextOffset: !truncated && end < entries.length ? end : null };
}

export async function searchProjectFiles(input: SearchQuery, options: WorkspaceCheck & {
  chatId?: string | null; paginate?: boolean;
} = {}) {
  const { signal, verifyWorkspace, chatId = null, paginate = true, directoryScope } = options;
  signal?.throwIfAborted();
  const grant = await projectGrant(input.grantId, directoryScope);
  await verifyWorkspace?.();
  const checkAccess = async () => {
    await verifyWorkspace?.();
    await recheckProjectGrant(grant, directoryScope);
    signal?.throwIfAborted();
  };
  const search = input.cursor ? resumeSearch(input.cursor, grant, chatId, directoryScope)
    : new ProjectSearch(grant, await resolveProjectDirectory(grant, input.directory), chatId, input, directoryScope);
  let nextCursor: string | null = null;
  try {
    const { relativePath } = search.root;
    const instructions = await readScopedProjectInstructions(grant, relativePath, signal);
    const { matches, unavailable, skipped, more, found } = await search.page(input.limit, signal, checkAccess);
    await checkAccess();
    if (more && paginate) nextCursor = saveSearch(search);
    return { grantId: grant.id, directory: relativePath, matches, unavailable, skipped, nextCursor, ...(instructions ? { instructions } : {}),
      status: more ? "truncated" : unavailable || skipped ? "incomplete" : found ? "found" : "not-found" };
  } finally { if (!nextCursor) await search.close(); }
}
