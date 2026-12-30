import { opendir } from "node:fs/promises";
import path from "node:path";
import type { z } from "zod";
import { LOCAL_FILE_LIMITS } from "@/lib/local-files/limits";
import { isSensitiveProjectPath, resolveProjectDirectory } from "@/lib/local-files/safe-path";
import type { DelegatedDirectory } from "@/lib/local-files/delegated-directory";
import { ApiError } from "@/lib/server/api-error";
import { t } from "@/lib/locale";
import { readScopedProjectInstructions } from "@/lib/local-files/project-instructions";
import { ProjectSearch, resumeSearch, saveSearch } from "./search";
import { projectGrant, recheckProjectGrant } from "./service";
import { listProjectDirectoryInput, scanLimit, type SearchQuery } from "./inputs/discovery";

export { listProjectDirectoryInput, searchProjectFilesInput, type SearchQuery } from "./inputs/discovery";

const inFolder = (directory: string, name: string) => directory === "." ? name : `${directory}/${name}`;
const changed = () => new ApiError({ code: "CONFLICT", message: t("server.projectBrowse.directoryChanged") });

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
      ...(search.exampleOnly ? { exampleOnly: true, grantRevision: grant.updatedAt.toISOString() } : {}),
      status: more ? "truncated" : unavailable || skipped ? "incomplete" : found ? "found" : "not-found" };
  } finally { if (!nextCursor) await search.close(); }
}
