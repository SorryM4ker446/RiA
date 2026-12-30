import { randomUUID } from "node:crypto";
import { opendir } from "node:fs/promises";
import path from "node:path";
import { LOCAL_FILE_LIMITS, LocalFileRefused } from "@/lib/local-files/limits";
import type { DelegatedDirectory } from "@/lib/local-files/delegated-directory";
import { isSensitiveProjectPath, resolveProjectDirectory, resolveProjectFile } from "@/lib/local-files/safe-path";
import { t } from "@/lib/locale";
import { ApiError } from "@/lib/server/api-error";
import { regexMatches } from "./ripgrep";
import type { SearchQuery } from "./discovery";
import { readBoundVersion } from "./service";
import { contentHash, decodeProjectText } from "./text";

const searchBytes = 32 * 1024 * 1024;
const batchBytes = 4 * 1024 * 1024;
const batchFiles = 128;
const ignoredDirectories = new Set(["node_modules", ".next", ".venv", "__pycache__"]);
const cursorLifetimeMs = 120_000;
const maxIdleSearches = 8;

type Grant = { id: string; realPath: string; updatedAt: Date };
type Directory = Awaited<ReturnType<typeof resolveProjectDirectory>>;
type File = Awaited<ReturnType<typeof resolveProjectFile>>;
type SearchHit = { path: string; line?: number; column?: number; snippet?: string; hash?: string };
type Window = { scanned: number; bytes: number; deadline: number; signal?: AbortSignal; checkAccess?: () => Promise<void> };

const pause = Symbol("search window exhausted");
const changed = () => new ApiError({ code: "CONFLICT", message: t("server.projectBrowse.searchRestart") });

async function verifyDirectory(grant: Grant, expected: Directory) {
  const current = await resolveProjectDirectory(grant, expected.relativePath).catch(() => { throw changed(); });
  if (current.absolutePath !== expected.absolutePath || current.version !== expected.version) throw changed();
}

// Fold each code point separately so case expansion cannot change the width of ?.
function nameCharacters(value: string) {
  return process.platform === "win32" ? Array.from(value, char => char.toLowerCase()) : Array.from(value);
}

function matchesName(value: string, filter: string) {
  const name = nameCharacters(value);
  const pattern = nameCharacters(filter);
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

// Track possible next segments instead of backtracking over combinations of **.
// A trailing ** also lets the walk prune an entire excluded subtree.
function pathFilter(glob?: string) {
  if (!glob) return;
  const parts = glob.split(/[/\\]/).filter((part, i, all) => part !== "**" || all[i - 1] !== "**");
  return (relative: string, directory: boolean, exclude: boolean) => {
    let states = new Set([0]);
    for (const name of relative.split("/")) {
      const next = new Set<number>();
      for (let i of states) {
        if (parts[i] === "**") {
          next.add(i);
          i++;
          if (i === parts.length) next.add(i);
        }
        if (parts[i] && matchesName(name, parts[i])) next.add(i + 1);
      }
      if (!next.size) return false;
      states = next;
    }
    if (!directory) return states.has(parts.length);
    return exclude ? parts.at(-1) === "**" && states.has(parts.length - 1) : [...states].some(i => i < parts.length);
  };
}

function* literalMatches(files: { text: string }[], literal: string) {
  for (const [file, { text }] of files.entries()) {
    for (let index = text.indexOf(literal); index !== -1; index = text.indexOf(literal, index + literal.length)) {
      yield { file, index, length: literal.length };
    }
  }
}

export class ProjectSearch {
  private window: Window = { scanned: 0, bytes: 0, deadline: 0 };
  private readonly directories: Directory[] = [];
  private readonly matches;
  private readonly extensions: Set<string>;
  private readonly include;
  private readonly exclude;
  private next?: SearchHit;
  private matchingFile?: File;
  private found = false;
  private unavailable = 0;
  private skipped = 0;

  constructor(readonly grant: Grant, readonly root: Directory, readonly owner: string | null,
    private readonly query: SearchQuery, readonly directoryScope?: DelegatedDirectory) {
    this.include = pathFilter(query.includeGlob);
    this.exclude = pathFilter(query.excludeGlob);
    this.extensions = new Set(query.extensions?.map(extension => extension.replace(/^\./, "").toLowerCase()));
    this.matches = this.findMatches();
  }

  get exampleOnly() { return this.query.exampleOnly; }

  private timeExpired() { return performance.now() >= this.window.deadline; }

  private async *walk(directory: Directory, depth = 0): AsyncGenerator<string | typeof pause> {
    const handle = await opendir(directory.absolutePath).catch(() => null);
    if (!handle) { this.unavailable++; return; }
    this.directories.push(directory);
    try {
      await verifyDirectory(this.grant, directory);
      for (;;) {
        this.window.signal?.throwIfAborted();
        if (this.window.scanned >= LOCAL_FILE_LIMITS.filesPerWalk || this.timeExpired()) yield pause;
        const entry = await handle.read().catch(() => {
          this.unavailable++;
          return null;
        });
        if (!entry) break;
        this.window.scanned++;
        const relative = directory.relativePath === "." ? entry.name : `${directory.relativePath}/${entry.name}`;
        if (entry.isSymbolicLink() || isSensitiveProjectPath(relative)) continue;
        if (this.include || this.exclude) {
          const local = this.root.relativePath === "." ? relative : relative.slice(this.root.relativePath.length + 1);
          if (this.include && !this.include(local, entry.isDirectory(), false)) continue;
          if (this.exclude?.(local, entry.isDirectory(), true)) continue;
        }
        if (entry.isDirectory()) {
          if (ignoredDirectories.has(entry.name.toLowerCase())) continue;
          if (depth === LOCAL_FILE_LIMITS.depth) { this.skipped++; continue; }
          const child = await resolveProjectDirectory(this.grant, relative).catch(() => null);
          if (child?.relativePath === relative) yield* this.walk(child, depth + 1);
          else this.unavailable++;
        } else if (entry.isFile()
          && (!this.query.namePattern || matchesName(entry.name, this.query.namePattern))
          && (!this.extensions.size || this.extensions.has(path.extname(entry.name).slice(1).toLowerCase()))) {
          yield relative;
        }
      }
      await verifyDirectory(this.grant, directory);
    } finally {
      this.directories.pop();
      await handle.close();
    }
  }

  private async locate(relative: string) {
    try {
      const file = await resolveProjectFile(this.grant, relative, "read");
      if (file.relativePath === relative) return file;
      this.unavailable++;
    } catch (error) {
      if (error instanceof LocalFileRefused && error.reason === "too-large") this.skipped++;
      else this.unavailable++;
    }
    return null;
  }

  private async read(file: File, signal?: AbortSignal) {
    try {
      const bytes = await readBoundVersion(file.absolutePath, file.expectedIdentity!, signal);
      const { text } = decodeProjectText(bytes);
      return { file, bytes, text };
    } catch (error) {
      if (!(error instanceof LocalFileRefused && error.reason === "not-text")) this.unavailable++;
      return null;
    }
  }

  private async verifyFile(file: File) {
    const current = await resolveProjectFile(this.grant, file.relativePath, "read").catch(() => { throw changed(); });
    if (current.absolutePath !== file.absolutePath || current.expectedIdentity !== file.expectedIdentity) throw changed();
  }

  private async *findMatches(): AsyncGenerator<SearchHit | typeof pause> {
    const walk = this.walk(this.root);
    const literal = this.query.literal;
    try {
      if (!literal) {
        for await (const entry of walk) yield entry === pause ? pause : { path: entry };
        return;
      }
      // Reject invalid expressions even if no file passes the path filters.
      if (this.query.regex) await regexMatches([], literal, LOCAL_FILE_LIMITS.walkTimeoutMs, this.window.signal);
      let done = false;
      while (!done) {
        const names: string[] = [];
        let boundary: Window | undefined;
        while (names.length < batchFiles) {
          const entry = await walk.next();
          if (entry.done) { done = true; break; }
          if (entry.value === pause) { boundary = this.window; break; }
          names.push(entry.value);
        }
        if (names.length && this.timeExpired()) yield pause;
        const files = (await Promise.all(names.map(name => this.locate(name)))).filter(file => file !== null);
        const filesWindow = this.window;
        for (let first = 0; first < files.length;) {
          this.window.signal?.throwIfAborted();
          const window = this.window;
          let end = first, bytes = 0;
          while (end < files.length) {
            const size = files[end].byteSize;
            if (window.bytes + bytes + size > searchBytes || (end > first && bytes + size > batchBytes)) break;
            bytes += size;
            end++;
          }
          if (end === first || this.timeExpired()) { yield pause; continue; }
          window.bytes += bytes;
          const batch = files.slice(first, end);
          // Candidate paths collected on a previous page may now name different files.
          if (filesWindow !== window) {
            await Promise.all(batch.map(file => this.verifyFile(file)));
          }
          await window.checkAccess?.();
          const read = await Promise.all(batch.map(file => this.read(file, window.signal)));
          window.signal?.throwIfAborted();
          first = end;
          const readable = read.filter(item => item !== null);
          if (!readable.length) continue;
          await window.checkAccess?.();
          let positions;
          if (this.query.regex) {
            const remaining = Math.ceil(window.deadline - performance.now());
            if (remaining > 0) {
              try {
                positions = await regexMatches(readable, literal, remaining, window.signal);
              } catch (error) {
                if (!(error instanceof ApiError && error.code === "TIMEOUT" && this.timeExpired())) throw error;
              }
            }
            // An exhausted page can defer this batch once. A timeout in the
            // dedicated window is terminal, even if the caller keeps paging.
            if (!positions) {
              yield pause;
              await this.window.checkAccess?.();
              await Promise.all(readable.map(item => this.verifyFile(item.file)));
              const budget = Math.ceil(this.window.deadline - performance.now());
              if (budget <= 0) throw new ApiError({ code: "TIMEOUT", message: t("server.projectBrowse.regexTimeout") });
              positions = await regexMatches(readable, literal, budget, this.window.signal);
            }
          } else positions = literalMatches(readable, literal);
          let line = 1, start = 0, lineEnd = -1, hash = "";
          for (const { file: number, index, length } of positions) {
            const { file, text, bytes } = readable[number];
            this.window.signal?.throwIfAborted();
            if (this.timeExpired()) yield pause;
            if (this.matchingFile !== file) {
              if (this.window !== window) await this.verifyFile(file);
              hash = contentHash(bytes);
              this.matchingFile = file;
              line = 1;
              start = 0;
              lineEnd = text.indexOf("\n");
            }
            while (lineEnd !== -1 && lineEnd < index) {
              line++;
              start = lineEnd + 1;
              lineEnd = text.indexOf("\n", start);
            }
            let from = Math.max(start, index - 40);
            let to = Math.min(lineEnd < 0 ? text.length : lineEnd, index + Math.min(length, 240) + 40);
            // Shrink context at split surrogate pairs without changing the UTF-16 match column.
            if (/[\uDC00-\uDFFF]/.test(text.charAt(from))) from++;
            if (/[\uDC00-\uDFFF]/.test(text.charAt(to))) to--;
            yield { path: file.relativePath, line, column: index - start + 1, hash, snippet: text.slice(from, to) };
          }
          this.matchingFile = undefined;
        }
        if (boundary === this.window) yield pause;
      }
    } finally { await walk.return(undefined); }
  }

  async page(limit: number, signal?: AbortSignal, checkAccess?: () => Promise<void>) {
    this.window = { scanned: 0, bytes: 0, deadline: performance.now() + LOCAL_FILE_LIMITS.walkTimeoutMs, signal, checkAccess };
    await this.verifyPage();
    if (this.matchingFile) await this.verifyFile(this.matchingFile);
    const matches: SearchHit[] = this.next ? [this.next] : [];
    this.next = undefined;
    let more = true;
    while (matches.length <= limit) {
      signal?.throwIfAborted();
      const next = await this.matches.next();
      if (next.done) { more = false; break; }
      if (next.value === pause) break;
      if (matches.length === limit) { this.next = next.value; break; }
      matches.push(next.value);
    }
    await this.verifyPage();
    this.found ||= matches.length > 0;
    return { matches, unavailable: this.unavailable, skipped: this.skipped, more, found: this.found };
  }

  private async verifyPage() {
    await verifyDirectory(this.grant, this.root);
    for (const directory of this.directories.slice(1)) await verifyDirectory(this.grant, directory);
  }

  async close() { await this.matches.return(undefined); }
}

const cursors = new Map<string, { search: ProjectSearch; expiresAt: number; timer: ReturnType<typeof setTimeout> }>();

function forget(cursor: string) {
  const value = cursors.get(cursor);
  if (!value) return;
  cursors.delete(cursor);
  clearTimeout(value.timer);
  return value.search;
}

function release(cursor: string) { void forget(cursor)?.close().catch(() => {}); }

export function saveSearch(search: ProjectSearch) {
  if (cursors.size >= maxIdleSearches) release(cursors.keys().next().value!);
  const cursor = randomUUID();
  const timer = setTimeout(() => release(cursor), cursorLifetimeMs);
  timer.unref();
  cursors.set(cursor, { search, expiresAt: performance.now() + cursorLifetimeMs, timer });
  return cursor;
}

export function resumeSearch(cursor: string, grant: Grant, owner: string | null, directoryScope?: DelegatedDirectory) {
  const entry = cursors.get(cursor);
  // The parent and its children share a chat and grant. Only the delegation
  // that started the walk can continue it or consume its cursor.
  if (!entry || entry.search.grant.id !== grant.id || entry.search.owner !== owner || entry.search.directoryScope !== directoryScope) throw changed();
  const { search, expiresAt } = entry;
  if (performance.now() >= expiresAt || search.grant.realPath !== grant.realPath || search.grant.updatedAt.getTime() !== grant.updatedAt.getTime()) {
    release(cursor);
    throw changed();
  }
  forget(cursor);
  return search;
}
