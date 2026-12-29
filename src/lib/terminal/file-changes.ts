import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import path from "node:path";
import { isSameOrInside } from "@/lib/local-files/safe-path";
import { projectFileVersionHash } from "@/lib/project-files/text";
import { workspacePathKey } from "@/lib/project-files/relative-name";
import type { TerminalFileChange, TerminalFileChanges, TerminalSessionView } from "./schema";

const ignored = new Set([".git", "node_modules", ".next", ".venv", "__pycache__"]);
/**
 * entries and durationMs bound one walk; readBytes bounds what one walk reads
 * (a file already seen unchanged is not read again); lineBytes is the largest
 * file whose lines are counted; changes is how many are listed in a result.
 */
export const FILE_SNAPSHOT_LIMITS = { entries: 100_000, readBytes: 1024 * 1024 * 1024, lineBytes: 8 * 1024 * 1024, durationMs: 10_000, changes: 100 } as const;
const limits = FILE_SNAPSHOT_LIMITS;

/** Metadata and content hash observed during a walk. */
type FileVersion = { bytes: number; lines?: number; hash?: string; modified: number; changed: number };
export type FileSnapshot = { files: Map<string, FileVersion>; complete: boolean; resolvedCheckPath?: string };
type FileDifference = { path: string; kind: TerminalFileChange["kind"]; before?: FileVersion; after?: FileVersion };

/*
 * What the last walk of each folder found, so the next walk reads only files
 * whose size or times changed: a folder is read in full once (when it is chosen
 * as a workspace, or by its first command) and after that each walk is mostly
 * metadata. Held in memory for the few folders in use; a restart starts over.
 */
const MAX_CACHED_ROOTS = 4;
type Store = { caches: Map<string, Map<string, FileVersion>>; queues: Map<string, Promise<unknown>> };
const store = () => ((globalThis as { __riaFileSnapshots?: Store }).__riaFileSnapshots ??= { caches: new Map(), queues: new Map() });

function cacheFor(root: string) {
  const { caches } = store();
  const found = caches.get(root) ?? new Map<string, FileVersion>();
  caches.delete(root); caches.set(root, found);
  while (caches.size > MAX_CACHED_ROOTS) caches.delete(caches.keys().next().value!);
  return found;
}

/** Walks of one folder run one at a time, so a command's walk reuses what the walk before it read. */
async function inOrder<T>(root: string, work: () => Promise<T>): Promise<T> {
  const { queues } = store();
  const run = (queues.get(root) ?? Promise.resolve()).catch(() => {}).then(work);
  queues.set(root, run);
  try { return await run; } finally { if (queues.get(root) === run) queues.delete(root); }
}

/** Forgets what was seen in a folder whose access ended. */
export function forgetFileSnapshot(root: string) { store().caches.delete(root); }

/** Reads a folder ahead of its first command, so that command starts without waiting on a full read. */
export function warmFileSnapshot(root: string) {
  void captureFileSnapshot(root).catch(() => {});
}

const countLines = (bytes: Buffer) => {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (!text.includes("\0")) return text ? text.split("\n").length - Number(text.endsWith("\n")) : 0;
  } catch { /* Binary files have a size summary rather than a line count. */ }
  return undefined;
};

/** Observes the working tree without following junctions or saving copies. */
export async function captureFileSnapshot(root: string, verifyFile?: string): Promise<FileSnapshot> {
  return inOrder(root, async () => {
    const snapshot = await walk(root);
    if (process.platform === "win32" && verifyFile && snapshot.complete) {
      // Only the filesystem can settle a case mismatch. Keep distinct names
      // separate in case-sensitive folders and never follow an unlisted alias.
      const name = workspacePathKey(verifyFile);
      if (!snapshot.files.has(name)) {
        const folded = name.toLowerCase();
        for (const entry of snapshot.files.keys()) {
          if (entry.toLowerCase() !== folded) continue;
          const resolved = await realpath(path.join(root, name)).catch(() => undefined);
          const actual = resolved && path.relative(root, resolved).replaceAll("\\", "/");
          if (actual && actual.toLowerCase() === folded && snapshot.files.has(actual)) snapshot.resolvedCheckPath = actual;
          break;
        }
      }
    }
    return snapshot;
  });
}

async function walk(root: string): Promise<FileSnapshot> {
  const snapshot: FileSnapshot = { files: new Map(), complete: true };
  const cache = cacheFor(root);
  let entries = 0, readBytes = 0;
  const deadline = Date.now() + limits.durationMs;
  async function read(absolute: string, version: FileVersion): Promise<boolean> {
    // Keep metadata when the content will not fit in the remaining budget.
    if (readBytes + version.bytes > limits.readBytes) return true;
    readBytes += version.bytes;
    if (version.bytes > limits.lineBytes) {
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(absolute, { end: version.bytes - 1 })) {
        if (Date.now() > deadline) return false;
        hash.update(chunk as Buffer);
      }
      version.hash = hash.digest("hex");
      const current = await lstat(absolute);
      return current.size === version.bytes && current.mtimeMs === version.modified && current.ctimeMs === version.changed;
    }
    const file = await open(absolute, "r");
    try {
      const buffer = Buffer.alloc(version.bytes + 1);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      const current = await file.stat();
      if (bytesRead !== version.bytes || current.size !== version.bytes || current.mtimeMs !== version.modified || current.ctimeMs !== version.changed) return false;
      const bytes = buffer.subarray(0, bytesRead);
      version.hash = createHash("sha256").update(bytes).digest("hex");
      version.lines = countLines(bytes);
      return true;
    } finally { await file.close(); }
  }
  async function visit(relative: string): Promise<void> {
    const directory = path.join(root, relative);
    if (!isSameOrInside(await realpath(directory), root)) { snapshot.complete = false; return; }
    const stream = await opendir(directory);
    for await (const entry of stream) {
      if (++entries > limits.entries || Date.now() > deadline) { snapshot.complete = false; return; }
      if (entry.isSymbolicLink() || ignored.has(entry.name)) continue;
      const name = path.posix.join(relative, entry.name);
      const absolute = path.join(root, name);
      try {
        if (entry.isDirectory()) { await visit(name); continue; }
        if (!entry.isFile()) continue;
        const info = await lstat(absolute);
        if (!info.isFile() || !isSameOrInside(await realpath(absolute), root)) { snapshot.complete = false; continue; }
        const seen = cache.get(name);
        const unchanged = seen && seen.bytes === info.size && seen.modified === info.mtimeMs && seen.changed === info.ctimeMs && seen.hash;
        if (unchanged) { snapshot.files.set(name, seen); continue; }
        const version: FileVersion = { bytes: info.size, modified: info.mtimeMs, changed: info.ctimeMs };
        if (!await read(absolute, version)) { snapshot.complete = false; continue; }
        snapshot.files.set(name, version);
        if (version.hash) cache.set(name, version);
      } catch { snapshot.complete = false; }
    }
  }
  try {
    if (await realpath(root) !== root) return { files: new Map(), complete: false };
    await visit("");
  } catch { snapshot.complete = false; }
  // A complete walk is the whole folder: files no longer there are forgotten.
  if (snapshot.complete) for (const name of [...cache.keys()]) if (!snapshot.files.has(name)) cache.delete(name);
  return snapshot;
}

/** Every file that differs between two walks, as far as both walks could tell. */
function snapshotDifferences(before: FileSnapshot, after: FileSnapshot) {
  const differences: FileDifference[] = [];
  let complete = before.complete && after.complete;
  for (const name of new Set([...before.files.keys(), ...after.files.keys()])) {
    const first = before.files.get(name), last = after.files.get(name);
    // A partial walk cannot establish that an unobserved file was absent.
    if ((!first && !before.complete) || (!last && !after.complete)) continue;
    // A walk may list a file without reading its bytes. Creation still
    // needs a version, and unchanged metadata alone cannot prove equality.
    if (last && (!last.hash || (first && !first.hash))) complete = false;
    const equal = first && last && (first.hash && last.hash ? first.hash === last.hash
      : first.bytes === last.bytes && first.modified === last.modified && first.changed === last.changed);
    if (equal) continue;
    differences.push({ path: name, kind: !first ? "created" : !last ? "deleted" : "modified", before: first, after: last });
  }
  return { differences, complete };
}

export function compareFileSnapshots(before: FileSnapshot, after: FileSnapshot): TerminalFileChanges {
  const version = (value: FileVersion | undefined) => value ? { bytes: value.bytes, ...(value.lines === undefined ? {} : { lines: value.lines }) } : null;
  const { differences, complete: comparedAll } = snapshotDifferences(before, after);
  const complete = comparedAll && differences.length <= limits.changes;
  const files = differences.slice(0, limits.changes).map(({ path, kind, before, after }) => {
    const result = version(after);
    return { path, kind, before: version(before), after: result && complete && after?.hash
      ? { ...result, hash: projectFileVersionHash(after.hash) }
      : result };
  });
  return { files, complete };
}

/** Bind a validator's digest to the bytes seen on both sides of its run.
 * Never open a path supplied by the command or infer a pass from its prose. */
export function checkArtifact(name: string, before: FileSnapshot, after: FileSnapshot,
  result: Pick<TerminalSessionView, "status" | "exitCode" | "stdout" | "truncated" | "fileChanges">): NonNullable<TerminalSessionView["fileCheck"]> {
  const requested = workspacePathKey(name);
  const path = before.resolvedCheckPath && before.resolvedCheckPath === after.resolvedCheckPath &&
    before.resolvedCheckPath.toLowerCase() === requested.toLowerCase() ? before.resolvedCheckPath : requested;
  const prior = before.files.get(path), current = after.files.get(path);
  if (result.status !== "completed" || result.exitCode !== 0 || result.truncated || !result.fileChanges?.complete ||
    !before.complete || !after.complete || !prior?.hash || !current?.hash || !current.bytes) return { path, status: "unavailable" };
  if (prior.hash !== current.hash || prior.bytes !== current.bytes || prior.modified !== current.modified ||
    prior.changed !== current.changed) return { path, status: "changed" };
  const digests = result.stdout.split(/\r?\n/).map(line => line.trim()).filter(line => /^[a-f0-9]{64}$/i.test(line));
  if (digests.length !== 1 || digests[0].toLowerCase() !== current.hash) return { path, status: "digest-mismatch" };
  return { path, status: "matched", bytes: current.bytes, hash: projectFileVersionHash(current.hash) };
}
