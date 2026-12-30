import { opendir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { z } from "zod";
import { isBlockedLocation, isNetworkLocation, isSameOrInside, isSensitiveProjectPath, resolveGrant } from "@/lib/local-files/safe-path";
import { ApiError } from "@/lib/server/api-error";
import { t } from "@/lib/locale";
import { externalFileId, externalFileTarget, filePathKey } from "./external-target";
import { ASK_LIMITS } from "@/tools/definitions/ask-user";
import { externalFileWorkspace } from "./external";
import { externalDiscoveryInput } from "./inputs/external";

export { externalDiscoveryInput };

type Search = z.infer<typeof externalDiscoveryInput>;
const entriesLimit = 5_000, foldersLimit = 250, depthLimit = 3, resultLimit = ASK_LIMITS.options;
const skipFolders = new Set(["node_modules", "__pycache__", "target", "dist", "build"]);
const plain = (value: string) => value.normalize("NFKC").toLowerCase();

function directlyNamedDirectory(message: string, directory: string) {
  // Directory names must match the user's path, even when two different
  // names would normalize to the same filename search term.
  const spelling = (value: string) => process.platform === "win32" ? value.toLowerCase().replaceAll("\\", "/") : value;
  const value = spelling(directory);
  const text = spelling(message);
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const boundary = "[^\\p{L}\\p{N}\\p{M}_:/.-]";
  // A space inside a quoted path is part of the directory name.
  const pattern = new RegExp(`(^|${boundary})${escaped}/*(?=$|${boundary})`, "gu");
  for (const match of text.matchAll(pattern)) {
    const opening = match[1];
    if (!/[\p{Quotation_Mark}`]/u.test(opening)) return true;
    const closing = text[match.index + match[0].length] ?? "";
    if (/["'`]/.test(opening) ? closing === opening : /\p{Quotation_Mark}/u.test(closing)) return true;
  }
  return false;
}

/** Scheduling and traversal use the same single root. An omitted scope never expands. */
export function discoveryRoot({ directory, location }: Search) {
  if (location && directory !== undefined) return;
  const root = location
    ? process.env[`RIA_USER_${location.toUpperCase()}`] || path.join(homedir(), location[0].toUpperCase() + location.slice(1))
    : directory;
  // realpath removes trailing separators. Keep relative paths and dot segments
  // intact until requestedRoot has rejected them.
  return root?.replace(process.platform === "win32" ? /[\\/]+$/ : /\/+$/, "");
}

const invalidScope = () => new ApiError({ code: "VALIDATION_ERROR", message: t("server.externalFile.discoveryScope") });

function requestedRoot(input: Search, userText: string) {
  const name = plain(input.name);
  if (name.replace(/[^\p{L}\p{N}]/gu, "").length < 2 || /[\\/:*?\[\]<>|\x00-\x1f]/.test(input.name) || !plain(userText).includes(name)) {
    throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.externalFile.discoveryName") });
  }
  const root = discoveryRoot(input);
  if (!root || (input.directory && !directlyNamedDirectory(userText, root))
    || !path.isAbsolute(root) || isNetworkLocation(root.replaceAll("\\", "/"))
    || /(?:^|[\\/])\.{1,2}(?:[\\/]|$)/.test(root)) throw invalidScope();
  return root;
}

// Confirmation is per search, even when an absolute path occurs in the request.
// A named folder may move after restart. Bind its path without disclosing it.
export function bindDiscovery(raw: unknown, request: string) {
  const parsed = externalDiscoveryInput.safeParse(raw);
  if (!parsed.success) throw invalidScope();
  const root = requestedRoot(parsed.data, request);
  if (parsed.data.binding) verifyDiscovery(parsed.data);
  else Object.assign(raw as object, { binding: { rootId: externalFileId(root) } });
}

export function verifyDiscovery(raw: unknown) {
  const input = externalDiscoveryInput.safeParse(raw).data;
  const root = input && discoveryRoot(input);
  if (!root || input?.binding?.rootId !== externalFileId(root)) {
    throw new ApiError({ code: "CONFLICT", message: t("server.externalFile.discoveryChanged") });
  }
}

/** Walk only directory entries under the one confirmed folder. */
export async function findExternalProjectFiles(input: Search, chatId: string | null | undefined,
  userText: string, signal?: AbortSignal) {
  if (!chatId) throw new ApiError({ code: "FORBIDDEN", message: t("server.workspace.notChosen") });
  const supplied = requestedRoot(input, userText);
  verifyDiscovery(input);
  const workspace = await externalFileWorkspace(chatId);
  const name = plain(input.name);
  const locations = [input.location ?? supplied];
  signal?.throwIfAborted();
  const granted = await resolveGrant({ path: supplied, label: "" }).catch(() => null);
  signal?.throwIfAborted();
  if (!granted || granted.isFile || filePathKey(granted.realPath) !== filePathKey(supplied)
    || isNetworkLocation(granted.realPath.replaceAll("\\", "/")) || isSensitiveProjectPath(granted.realPath.replaceAll("\\", "/"))
    || (workspace && isSameOrInside(granted.realPath, workspace.path))) {
    return { status: "unavailable", locations, candidates: [] };
  }
  const root = granted.realPath;
  const queue = [{ folder: root, depth: 0 }];
  const matches = new Map<string, { name: string; path: string; rank: number }>();
  let visited = 0, foldersRead = 0, limited = false;
  for (const { folder, depth } of queue) {
    signal?.throwIfAborted();
    if (visited >= entriesLimit || foldersRead >= foldersLimit || matches.size > resultLimit) { limited = true; break; }
    foldersRead++;
    const canonical = await realpath(folder).catch(() => null);
    signal?.throwIfAborted();
    if (!canonical || filePathKey(canonical) !== filePathKey(folder) || isBlockedLocation(canonical)) { limited = true; continue; }
    try {
      for await (const item of await opendir(folder)) {
        signal?.throwIfAborted();
        if (++visited > entriesLimit) { limited = true; break; }
        if (item.name.startsWith(".") || item.isSymbolicLink()) continue;
        const candidate = path.join(folder, item.name);
        if ((workspace && isSameOrInside(candidate, workspace.path)) || isSensitiveProjectPath(candidate.replaceAll("\\", "/"))) continue;
        if (item.isDirectory() && !skipFolders.has(item.name.toLowerCase()) && !isBlockedLocation(candidate)) {
          if (depth < depthLimit) queue.push({ folder: candidate, depth: depth + 1 });
          else limited = true;
          continue;
        }
        if (!item.isFile() || !plain(item.name).includes(name)) continue;
        const target = await externalFileTarget(candidate).catch(() => null);
        signal?.throwIfAborted();
        if (!target || !isSameOrInside(target.absolute, root)) continue;
        const rank = plain(item.name) === name ? 2 : plain(path.parse(item.name).name) === name ? 1 : 0;
        matches.set(filePathKey(target.absolute), { name: target.name, path: target.absolute, rank });
        if (matches.size > resultLimit) { limited = true; break; }
      }
    } catch { signal?.throwIfAborted(); limited = true; }
  }
  const candidates = [...matches.values()].sort((a, b) => b.rank - a.rank || a.path.localeCompare(b.path)).slice(0, resultLimit).map(({ name, path }) => ({ name, path }));
  return { status: limited ? "incomplete" : candidates.length === 1 ? "found" : candidates.length ? "ambiguous" : "not-found",
    locations, candidates };
}
