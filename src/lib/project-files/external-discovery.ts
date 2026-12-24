import { opendir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { isBlockedLocation, isNetworkLocation, isSameOrInside, isSensitiveProjectPath, resolveGrant } from "@/lib/local-files/safe-path";
import { ApiError } from "@/lib/server/api-error";
import { t } from "@/lib/locale";
import { externalFileTarget, filePathKey } from "./external-target";
import { ASK_LIMITS } from "@/tools/definitions/ask-user";
import { externalFileWorkspace } from "./external";

const places = ["desktop", "documents", "downloads"] as const;
const placeWords = {
  desktop: /桌面|\bdesktop\b/i, documents: /文档(?:目录|文件夹|里|中|下)|我的文档|\bdocuments\b/i,
  downloads: /下载(?:目录|文件夹|里|中|下)|\bdownloads\b/i,
};
const entriesLimit = 5_000, foldersLimit = 250, depthLimit = 3, resultLimit = ASK_LIMITS.options;
const skipFolders = new Set(["node_modules", "__pycache__", "target", "dist", "build"]);
const plain = (value: string) => value.normalize("NFKC").toLowerCase();
const compact = (value: string) => plain(value).replace(/[^\p{L}\p{N}]/gu, "");

export const externalDiscoveryInput = z.strictObject({
  name: z.string().trim().min(2).max(180).describe("A filename or distinctive literal fragment in the user's message. Keep its original language and omit glob characters."),
  location: z.enum(places).optional().describe("Use a named folder only when the user named it. Otherwise leave this out."),
  directory: z.string().trim().max(4000).optional().describe("Exact absolute local directory only when the user supplied that directory. Omit with a named folder."),
});

function directlyNamedDirectory(message: string, directory: string) {
  // Directory names must match the user's path, even when two different
  // names would normalize to the same filename search term.
  const spelling = (value: string) => process.platform === "win32" ? value.toLowerCase().replaceAll("\\", "/") : value;
  const value = spelling(directory).replace(/\/+$/, "");
  const text = spelling(message);
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const boundary = "[^\\p{L}\\p{N}\\p{M}_:/.-]";
  return !!value && new RegExp(`(?:^|${boundary})${escaped}/?(?=$|${boundary})`, "u").test(text);
}

/** Resolve names from the current user's request. This walks directory entries, never file contents. */
export function discoveryRoots(input: z.infer<typeof externalDiscoveryInput>, named: readonly typeof places[number][] = places) {
  return input.directory ? [input.directory] : (input.location ? [input.location] : named.length ? named : places).map(place =>
    process.env[`RIA_USER_${place.toUpperCase()}`] || path.join(homedir(), place[0].toUpperCase() + place.slice(1)));
}

export async function findExternalProjectFiles(input: z.infer<typeof externalDiscoveryInput>, chatId: string | null | undefined,
  userText: string, signal?: AbortSignal) {
  if (!chatId) throw new ApiError({ code: "FORBIDDEN", message: t("server.workspace.notChosen") });
  const workspace = await externalFileWorkspace(chatId);
  const name = compact(input.name);
  if (name.length < 2 || /[\\/:*?\[\]<>|\x00-\x1f]/.test(input.name) || !compact(userText).includes(name)) {
    throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.externalFile.discoveryName") });
  }
  const named = places.filter(place => placeWords[place].test(userText));
  if ((input.location && !named.includes(input.location)) || (input.directory && (input.location || !directlyNamedDirectory(userText, input.directory)))) {
    throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.externalFile.discoveryScope") });
  }
  const requestedRoots = discoveryRoots(input, named);
  const queue: { root: string; folder: string; depth: number }[] = [];
  const seen = new Set<string>();
  for (const supplied of requestedRoots) {
    signal?.throwIfAborted();
    if (!path.isAbsolute(supplied) || isNetworkLocation(supplied.replaceAll("\\", "/")) || /(?:^|[\\/])\.{1,2}(?:[\\/]|$)/.test(supplied)) continue;
    const granted = await resolveGrant({ path: supplied, label: "" }).catch(() => null);
    if (!granted || granted.isFile || (input.directory && filePathKey(granted.realPath) !== filePathKey(supplied)) ||
      isNetworkLocation(granted.realPath.replaceAll("\\", "/")) || isSensitiveProjectPath(granted.realPath.replaceAll("\\", "/"))) continue;
    const key = filePathKey(granted.realPath);
    if (seen.has(key) || (workspace && isSameOrInside(granted.realPath, workspace.path))) continue;
    seen.add(key);
    queue.push({ root: granted.realPath, folder: granted.realPath, depth: 0 });
  }

  const matches = new Map<string, { name: string; path: string; rank: number }>();
  let visited = 0, foldersRead = 0, limited = false;
  for (const { folder, depth, root } of queue) {
    signal?.throwIfAborted();
    if (visited >= entriesLimit || foldersRead >= foldersLimit || matches.size > resultLimit) { limited = true; break; }
    foldersRead++;
    const canonical = await realpath(folder).catch(() => null);
    if (!canonical || filePathKey(canonical) !== filePathKey(folder) || isBlockedLocation(canonical)) { limited = true; continue; }
    try {
      for await (const item of await opendir(folder)) {
        signal?.throwIfAborted();
        if (++visited > entriesLimit) { limited = true; break; }
        if (item.name.startsWith(".") || item.isSymbolicLink()) continue;
        const candidate = path.join(folder, item.name);
        if ((workspace && isSameOrInside(candidate, workspace.path)) || isSensitiveProjectPath(candidate.replaceAll("\\", "/"))) continue;
        if (item.isDirectory() && !skipFolders.has(item.name.toLowerCase()) && !isBlockedLocation(candidate)) {
          if (depth < depthLimit) queue.push({ root, folder: candidate, depth: depth + 1 });
          else limited = true;
          continue;
        }
        if (!item.isFile() || !compact(item.name).includes(name)) continue;
        const target = await externalFileTarget(candidate).catch(() => null);
        if (!target || !isSameOrInside(target.absolute, root)) continue;
        const rank = plain(item.name) === plain(input.name) ? 2 : compact(path.parse(item.name).name) === name ? 1 : 0;
        matches.set(filePathKey(target.absolute), { name: target.name, path: target.absolute, rank });
        if (matches.size > resultLimit) { limited = true; break; }
      }
    } catch { signal?.throwIfAborted(); limited = true; }
  }
  const candidates = [...matches.values()].sort((a, b) => b.rank - a.rank || a.path.localeCompare(b.path)).slice(0, resultLimit).map(({ name, path }) => ({ name, path }));
  return { status: limited ? "incomplete" : candidates.length === 1 ? "found" : candidates.length ? "ambiguous" : queue.length ? "not-found" : "unavailable",
    locations: input.directory ? [input.directory] : input.location ? [input.location] : named.length ? named : [...places], candidates };
}
