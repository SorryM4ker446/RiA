import { opendir } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { LOCAL_FILE_LIMITS, LocalFileRefused } from "@/lib/local-files/limits";
import { isSensitiveProjectPath, resolveProjectDirectory, resolveProjectFile } from "@/lib/local-files/safe-path";
import { terminalGrant } from "@/lib/terminal/runtime";
import { ApiError } from "@/lib/server/api-error";
import { t } from "@/lib/locale";
import { readScopedProjectInstructions } from "@/lib/local-files/project-instructions";
import { contentHash, decodeProjectText, lineAt, lineStarts } from "./text";
import { projectGrantId, projectPath, readBoundVersion, recheckProjectGrant } from "./service";

const scope = { grantId: projectGrantId, directory: projectPath.default(".") };
const scanLimit = LOCAL_FILE_LIMITS.filesPerWalk;
const searchBytes = 32 * 1024 * 1024;
const ignoredDirectories = new Set(["node_modules", ".next", ".venv", "__pycache__"]);
const inFolder = (directory: string, name: string) => directory === "." ? name : `${directory}/${name}`;
const changed = () => new ApiError({ code: "CONFLICT", message: t("server.projectBrowse.directoryChanged") });

export const listProjectDirectoryInput = z.strictObject({
  ...scope,
  limit: z.number().int().min(1).max(200).default(60),
  offset: z.number().int().min(0).max(scanLimit - 1).default(0).describe("The previous page's nextOffset."),
  expectedVersion: z.string().min(1).max(200).optional().describe("Directory version from the previous page."),
}).refine(input => !input.offset || input.expectedVersion !== undefined, "Supply the previous page's version for a nonzero offset.");

export const searchProjectFilesInput = z.strictObject({
  ...scope,
  namePattern: z.string().min(1).max(200).regex(/^[^:/\\\x00-\x1f]+$/).optional().describe("File name filter. * matches any sequence and ? one character. Specify a directory separately."),
  extensions: z.array(z.string().regex(/^\.?[\w-]{1,24}$/)).min(1).max(10).optional().describe("File type filters such as ts or .md."),
  literal: z.string().min(1).max(240).regex(/^[^\r\n]+$/).optional().describe("Exact single-line text to search. Combine with namePattern or extensions to narrow the search."),
  limit: z.number().int().min(1).max(100).default(40),
}).refine(input => input.namePattern !== undefined || input.literal !== undefined || input.extensions !== undefined, "Supply a name, file type, or literal text.");

// Wildcards match one basename. This avoids invoking a shell or interpreting a regular expression.
function matchesName(value: string, filter: string) {
  const name = process.platform === "win32" ? value.toLowerCase() : value;
  const pattern = process.platform === "win32" ? filter.toLowerCase() : filter;
  let character = 0, token = 0, star = -1, retry = 0;
  while (character < name.length) {
    if (pattern[token] === "*") { star = token++; retry = character; }
    else if (pattern[token] === "?" || pattern[token] === name[character]) { token++; character++; }
    else if (star !== -1) { token = star + 1; character = ++retry; }
    else return false;
  }
  while (pattern[token] === "*") token++;
  return token === pattern.length;
}

type WorkspaceCheck = { signal?: AbortSignal; verifyWorkspace?: () => Promise<void> };
type ProjectDirectory = Awaited<ReturnType<typeof resolveProjectDirectory>>;

async function verifyDirectory(grant: { realPath: string }, directory: ProjectDirectory) {
  const current = await resolveProjectDirectory(grant, directory.relativePath).catch(() => { throw changed(); });
  if (current.absolutePath !== directory.absolutePath || current.version !== directory.version) throw changed();
}

export async function listProjectDirectory(input: z.infer<typeof listProjectDirectoryInput>, { signal, verifyWorkspace }: WorkspaceCheck = {}) {
  signal?.throwIfAborted();
  const grant = await terminalGrant(input.grantId);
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
      if (kind) entries.push({ name: entry.name, path: relative, kind });
    }
  } finally { await dir.close().catch(error => { if (error.code !== "ERR_DIR_CLOSED") throw error; }); }
  await verifyDirectory(grant, directory);
  await verifyWorkspace?.();
  await recheckProjectGrant(grant);
  signal?.throwIfAborted();
  entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const end = input.offset + input.limit;
  const page = entries.slice(input.offset, end);
  return { grantId: grant.id, directory: directory.relativePath, version: directory.version, entries: page, ...(instructions ? { instructions } : {}),
    status: truncated ? "truncated" : page.length ? "ok" : "empty", nextOffset: !truncated && end < entries.length ? end : null };
}

type SearchHit = { path: string; line?: number; column?: number; snippet?: string; hash?: string };

export async function searchProjectFiles(input: z.infer<typeof searchProjectFilesInput>, { signal, verifyWorkspace }: WorkspaceCheck = {}) {
  signal?.throwIfAborted();
  const grant = await terminalGrant(input.grantId);
  const root = await resolveProjectDirectory(grant, input.directory);
  const instructions = await readScopedProjectInstructions(grant, root.relativePath, signal);
  const queue = [{ directory: root.relativePath, depth: 0 }];
  const extensions = new Set(input.extensions?.map(extension => extension.replace(/^\./, "").toLowerCase()));
  const matches: SearchHit[] = [];
  const started = performance.now();
  const ended = () => performance.now() - started >= LOCAL_FILE_LIMITS.walkTimeoutMs;
  let scanned = 0, bytes = 0, unavailable = 0, truncated = false;
  scan: for (const scope of queue) {
    signal?.throwIfAborted();
    if (ended()) { truncated = true; break; }
    try {
      const directory = scope.depth ? await resolveProjectDirectory(grant, scope.directory) : root;
      if (directory.relativePath !== scope.directory) { unavailable++; continue; }
      // Release the handle even if validation fails before iteration starts.
      const dir = await opendir(directory.absolutePath);
      try {
        await verifyDirectory(grant, directory);
        for await (const entry of dir) {
          signal?.throwIfAborted();
          if (scanned >= scanLimit || ended()) { truncated = true; break scan; }
          scanned++;
          const relative = inFolder(directory.relativePath, entry.name);
          if (entry.isSymbolicLink() || isSensitiveProjectPath(relative)) continue;
          if (entry.isDirectory()) {
            if (ignoredDirectories.has(entry.name.toLowerCase())) continue;
            if (scope.depth === LOCAL_FILE_LIMITS.depth) truncated = true;
            else queue.push({ directory: relative, depth: scope.depth + 1 });
            continue;
          }
          if (!entry.isFile() || (input.namePattern && !matchesName(entry.name, input.namePattern)) ||
            (extensions.size && !extensions.has(path.extname(entry.name).slice(1).toLowerCase()))) continue;
          if (!input.literal) matches.push({ path: relative });
          else {
            try {
              const target = await resolveProjectFile(grant, relative, "read");
              if (target.relativePath !== relative) { unavailable++; continue; }
              if (bytes + target.byteSize > searchBytes) { truncated = true; break scan; }
              // A version check can fail after the entire file has been read.
              bytes += target.byteSize;
              const content = await readBoundVersion(target.absolutePath, target.expectedIdentity!, signal);
              const { text } = decodeProjectText(content);
              let index = text.indexOf(input.literal);
              if (index === -1) continue;
              const starts = lineStarts(text);
              const hash = contentHash(content);
              for (; index !== -1; index = text.indexOf(input.literal, index + input.literal.length)) {
                signal?.throwIfAborted();
                if (matches.length > input.limit || ended()) { truncated = true; break scan; }
                const line = lineAt(starts, index);
                const start = Math.max(starts[line], index - 40);
                const end = Math.min(starts[line + 1] === undefined ? text.length : starts[line + 1] - 1, index + input.literal.length + 40);
                matches.push({ path: relative, line: line + 1, column: index - starts[line] + 1, snippet: text.slice(start, end), hash });
              }
            } catch (error) {
              signal?.throwIfAborted();
              if (error instanceof LocalFileRefused && error.reason === "too-large") truncated = true;
              else if (!(error instanceof LocalFileRefused && error.reason === "not-text")) unavailable++;
            }
          }
          if (matches.length > input.limit) { truncated = true; break scan; }
        }
      } finally { await dir.close().catch(error => { if (error.code !== "ERR_DIR_CLOSED") throw error; }); }
      await verifyDirectory(grant, directory);
    } catch {
      signal?.throwIfAborted();
      unavailable++;
    }
  }
  await verifyDirectory(grant, root);
  await verifyWorkspace?.();
  await recheckProjectGrant(grant);
  signal?.throwIfAborted();
  return { grantId: grant.id, directory: root.relativePath, matches: matches.slice(0, input.limit), unavailable, ...(instructions ? { instructions } : {}),
    status: truncated ? "truncated" : unavailable ? "incomplete" : matches.length ? "found" : "not-found" };
}
