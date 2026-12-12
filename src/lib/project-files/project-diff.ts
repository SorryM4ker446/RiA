import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { db } from "@/db";
import { readBlob, sha256 } from "@/lib/checkpoints/store";
import { isSameOrInside, isSensitiveProjectPath, projectRelativeName, resolveProjectFile } from "@/lib/local-files/safe-path";
import { LocalFileRefused } from "@/lib/local-files/limits";
import { terminalGrant } from "@/lib/terminal/runtime";
import { decodeProjectText } from "./text";
import { replacementRegion, unifiedDiff } from "./edits";
import { projectGrantId, projectPath, readBoundVersion, recheckProjectGrant } from "./service";

const exec = promisify(execFile);
const scanLimit = 400;
const blobLimit = 512 * 1024;
const totalBytes = 16 * 1024 * 1024;
const emptyEntry = { oid: "", mode: "" };

export const projectDiffInput = z.strictObject({
  grantId: projectGrantId,
  scope: z.enum(["workspace", "run"]).default("workspace"),
  path: projectPath.optional(),
  runId: z.string().min(1).max(200).optional().describe("For run scope, an execution ID already known in this conversation. Defaults to the current run."),
  limit: z.number().int().min(1).max(100).default(40),
});
type Input = z.infer<typeof projectDiffInput>;
type Options = { chatId?: string | null; runId?: string | null; signal?: AbortSignal; verifyWorkspaceTarget?: () => Promise<void> };
type Entry = typeof emptyEntry;
type Side = Buffer | null | "too-large" | "unavailable";

// Resolve an installed executable without launching a program from the working folder.
async function installedGit(root: string) {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const directory = dir.replace(/^"|"$/g, "");
    if (!path.isAbsolute(directory) || isSameOrInside(directory, root)) continue;
    const executable = await realpath(path.join(directory, process.platform === "win32" ? "git.exe" : "git")).catch(() => null);
    if (executable && !isSameOrInside(executable, root) && await access(executable, constants.X_OK).then(() => true, () => false)) return executable;
  }
  return null;
}

function gitReader(executable: string, root: string, signal?: AbortSignal) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" });
  return async (args: string[], stdin?: string) => {
    const child = exec(executable, ["--no-optional-locks", "--literal-pathspecs", "-c", "core.fsmonitor=false",
      "-c", `core.excludesFile=${process.platform === "win32" ? "NUL" : "/dev/null"}`, "-C", root, ...args],
      { env, signal, windowsHide: true, timeout: 3_000, maxBuffer: 2 * 1024 * 1024, encoding: "buffer" });
    if (stdin !== undefined) {
      // A timed-out child can close stdin first. The command's exit still supplies the error.
      child.child.stdin?.on("error", () => {});
      child.child.stdin?.end(stdin);
    }
    return (await child).stdout;
  };
}

const oid = (value: string) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
function entries(buffer: Buffer, index = false) {
  const result = new Map<string, Entry>();
  for (const record of buffer.toString("utf8").split("\0")) {
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const [mode, second, third] = record.slice(0, tab).split(" ");
    const name = record.slice(tab + 1);
    const hash = index ? second : third;
    if (!oid(hash) || isSensitiveProjectPath(name)) continue;
    result.set(name, { mode: index && third !== "0" ? "conflict" : mode, oid: hash });
  }
  return result;
}

const gitBlobHash = (bytes: Buffer, expected: string) => createHash(expected.length === 64 ? "sha256" : "sha1")
  .update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");

const comparedAttributes = ["text", "eol", "crlf", "filter", "working-tree-encoding", "ident"] as const;

async function checkoutAttributes(git: ReturnType<typeof gitReader>, names: string[], cached = false) {
  const result = new Map<string, Map<string, string>>();
  if (!names.length) return result;
  const fields = (await git(["check-attr", ...(cached ? ["--cached"] : []), "-z", "--stdin", ...comparedAttributes], `${names.join("\0")}\0`)).toString("utf8").split("\0");
  for (let offset = 0; offset + 2 < fields.length; offset += 3) {
    const [name, attribute, value] = fields.slice(offset, offset + 3);
    const current = result.get(name) ?? new Map<string, string>();
    current.set(attribute, value);
    result.set(name, current);
  }
  return result;
}

// Neither review nor restoration invokes checkout filters or custom encodings.
function directText(attributes?: Map<string, string>): attributes is Map<string, string> {
  return attributes?.size === comparedAttributes.length &&
    ["filter", "working-tree-encoding", "ident"].every(name => ["unset", "unspecified"].includes(attributes.get(name)!));
}

function matchesIndex(bytes: Buffer, entry: Entry, attributes: Map<string, string> | undefined, autocrlf: string): boolean | null {
  if (!directText(attributes)) return null;
  if (gitBlobHash(bytes, entry.oid) === entry.oid) return true;
  const text = attributes.get("text");
  const legacy = text === "unspecified" ? attributes.get("crlf") : undefined;
  if (text === "unset" || legacy === "unset") return false;
  const eol = attributes.get("eol");
  const explicit = text === "set" || legacy === "set" || legacy === "input" || eol === "lf" || eol === "crlf";
  if (!explicit && text !== "auto" && autocrlf !== "true" && autocrlf !== "input") return false;

  const raw = bytes.toString("latin1");
  if (!raw.includes("\r\n")) return false;
  const normalized = raw.replaceAll("\r\n", "\n");
  if (gitBlobHash(Buffer.from(normalized, "latin1"), entry.oid) !== entry.oid) return false;
  if (text !== "auto" && explicit) return true;
  // Accept only known text when Git would have to infer its type. Unclear
  // cases stay visible as unchecked instead of disappearing from the result.
  const utf8 = bytes.toString("utf8");
  return Buffer.from(utf8).equals(bytes) && !/[\r\x00-\x08\x0b\x0e-\x1f\x7f]/.test(normalized) ? true : null;
}

async function working(grant: Awaited<ReturnType<typeof terminalGrant>>, name: string, budget: { remaining: number }, signal?: AbortSignal): Promise<Side> {
  try {
    const file = await resolveProjectFile(grant, name, "write");
    if (file.relativePath !== name) return "unavailable";
    if (!file.expectedIdentity) return null;
    if (file.byteSize > blobLimit || file.byteSize > budget.remaining) return "too-large";
    budget.remaining -= file.byteSize;
    return await readBoundVersion(file.absolutePath, file.expectedIdentity, signal);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof LocalFileRefused && error.reason === "not-found") return null;
    return error instanceof LocalFileRefused && error.reason === "too-large" ? "too-large" : "unavailable";
  }
}

function rendered(name: string, before: Side, after: Side) {
  if (before === "too-large" || after === "too-large") return { status: "too-large" as const };
  if (before === "unavailable" || after === "unavailable") return { status: "unavailable" as const };
  if (before === null && after === null) return { status: "unchanged" as const };
  try {
    const oldText = before === null ? null : decodeProjectText(before).text;
    const newText = after === null ? "" : decodeProjectText(after).text;
    if (before !== null && after !== null && oldText === newText) return { status: "metadata-or-line-endings" as const };
    const { diff, added, removed } = unifiedDiff(name, oldText, newText, oldText === null ? [] : [replacementRegion(oldText, newText)], 20_000);
    return { status: "text" as const, added, removed, diff: after === null ? diff.replace(/^(.+\n)\+\+\+ [^\n]+/, "$1+++ /dev/null") : diff };
  } catch {
    return { status: "binary-or-unsupported" as const, beforeBytes: before?.byteLength ?? null, afterBytes: after?.byteLength ?? null };
  }
}

async function runChanges(input: Input, options: Options, grant: Awaited<ReturnType<typeof terminalGrant>>, name?: string) {
  const runId = input.runId ?? options.runId;
  if (!options.chatId || !runId) return { status: "run-unavailable" };
  if (!await db.agentRun.findFirst({ where: { id: runId, chatId: options.chatId }, select: { id: true } })) return { status: "run-unavailable" };
  const rows = await db.fileCheckpoint.findMany({ where: { chatId: options.chatId, runId, grantId: grant.id, root: grant.realPath,
    undoneAt: null, source: { in: ["edit", "organize"] }, ...(name ? { path: name } : {}) }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: scanLimit + 1 });
  const files = new Map<string, { first: typeof rows[number]; last: typeof rows[number]; continuous: boolean }>();
  for (const row of rows.slice(0, scanLimit)) {
    if (isSensitiveProjectPath(row.path)) continue;
    const existing = files.get(row.path);
    if (existing) {
      existing.continuous &&= existing.last.afterHash === row.beforeHash;
      existing.last = row;
    } else files.set(row.path, { first: row, last: row, continuous: true });
  }
  const result = [];
  const budget = { remaining: totalBytes };
  for (const [file, { first, last, continuous }] of files) {
    if (continuous && first.beforeHash === last.afterHash) files.delete(file);
  }
  for (const [file, { first, last, continuous }] of [...files].slice(0, input.limit)) {
    const bytes = await working(grant, file, budget, options.signal);
    const current = last.afterHash === null ? bytes === null : Buffer.isBuffer(bytes) && sha256(bytes) === last.afterHash;
    let diff;
    if (name && current && continuous) {
      const before = first.beforeHash ? (first.beforeBytes ?? 0) > blobLimit ? "too-large" : await readBlob(first.beforeHash) ?? "unavailable" : null;
      diff = rendered(file, before, bytes);
    }
    result.push({ path: file, kind: last.kind === "deleted" ? "deleted" : first.kind === "created" ? "created" : "modified",
      beforeHash: first.beforeHash, afterHash: last.afterHash, current, continuous, recoveryKept: first.restorable, ...(diff ? { diff } : {}) });
  }
  return { status: "ok", scope: "run", runId, complete: rows.length <= scanLimit && files.size <= input.limit, files: result };
}

export async function readProjectDiff(input: Input, options: Options = {}) {
  options.signal?.throwIfAborted();
  const grant = await terminalGrant(input.grantId);
  const name = input.path ? projectRelativeName(grant.realPath, input.path) || undefined : undefined;
  const result = input.scope === "run" ? await runChanges(input, options, grant, name) : await workspaceChanges(input, grant, name, options.signal);
  await options.verifyWorkspaceTarget?.();
  await recheckProjectGrant(grant);
  options.signal?.throwIfAborted();
  return result;
}

async function workspaceGit(root: string, name: string | undefined, signal?: AbortSignal, includeUntracked = true) {
  const executable = await installedGit(root);
  if (!executable) return { status: "git-unavailable" } as const;
  const localMetadata = await lstat(path.join(root, ".git")).catch(() => null);
  if (localMetadata && (!localMetadata.isDirectory() || localMetadata.isSymbolicLink())) return { status: "outside-workspace" } as const;
  const git = gitReader(executable, root, signal);
  const output = await git(["rev-parse", "--show-toplevel"]).then(bytes => bytes.toString("utf8").trimEnd(), () => null);
  signal?.throwIfAborted();
  if (!output) return localMetadata ? { status: "git-read-incomplete", complete: false } as const
    : { status: "not-a-repository", note: "Use run scope to review RiA's recorded writes." } as const;
  const top = await realpath(output).catch(() => null);
  if (!top || !isSameOrInside(top, root) || !isSameOrInside(root, top)) return { status: "outside-workspace" } as const;
  // Git worktrees can belong to a repository outside this grant. Check both metadata roots before reading the tree or index.
  const metadata = await Promise.all(["--absolute-git-dir", "--git-common-dir"].map(argument =>
    git(["rev-parse", "--path-format=absolute", argument]).then(bytes => realpath(bytes.toString("utf8").trimEnd()), () => null).catch(() => null)));
  if (metadata.some(directory => !directory || directory === top || !isSameOrInside(directory, top))) return { status: "outside-workspace" } as const;
  const outsideMetadata = async (directory: string, names: string[]) => (await Promise.all(names.map(async name => {
    const entry = path.join(directory, name);
    if (!await lstat(entry).then(() => true, () => false)) return false;
    const real = await realpath(entry).catch(() => null);
    return !real || !isSameOrInside(real, directory);
  }))).some(Boolean);
  const [gitDir, commonDir] = metadata as [string, string];
  if (await outsideMetadata(gitDir, ["HEAD", "index", "config.worktree"]) ||
      await outsideMetadata(commonDir, ["config", "objects", "refs", "packed-refs", "info/attributes"]) ||
      await lstat(path.join(commonDir, "objects", "info", "alternates")).then(() => true, () => false)) return { status: "outside-workspace" } as const;
  const args = name ? ["--", name] : [];
  let head = "";
  let staged: Map<string, Entry>, base: Map<string, Entry>, others: Set<string>;
  try {
    const revision = await git(["rev-parse", "--verify", "--quiet", "HEAD"]).then(bytes => bytes.toString("ascii").trim(), error => {
      if (error.code === 1) return ""; // Unborn branch.
      throw error;
    });
    if (revision) {
      if (!oid(revision)) throw new Error("Invalid HEAD");
      head = (await git(["rev-parse", "--verify", `${revision}^{tree}`])).toString("ascii").trim();
      if (!oid(head)) throw new Error("Invalid HEAD tree");
    }
    const [index, tree, untracked] = await Promise.all([
      git(["ls-files", "--stage", "-z", ...args]),
      oid(head) ? git(["ls-tree", "-r", "-z", head, ...args]) : Buffer.alloc(0),
      includeUntracked ? git(["ls-files", "--others", "--exclude-standard", "-z", ...args]) : Buffer.alloc(0),
    ]);
    staged = entries(index, true);
    base = entries(tree);
    others = new Set(untracked.toString("utf8").split("\0").filter(file => file && !isSensitiveProjectPath(file)));
  } catch {
    signal?.throwIfAborted();
    return { status: "git-read-incomplete", complete: false } as const;
  }
  return { status: "ok", git, head, staged, base, others } as const;
}

async function readGitBlob(git: ReturnType<typeof gitReader>, entry: Entry, limit = blobLimit): Promise<Side> {
  if (!entry.oid) return null;
  if (!/^100(644|755)$/.test(entry.mode)) return "unavailable";
  const size = await git(["cat-file", "-s", entry.oid]).then(value => Number(value.toString("ascii").trim()), () => NaN);
  if (!Number.isSafeInteger(size) || size < 0) return "unavailable";
  if (size > limit) return "too-large";
  const bytes = await git(["cat-file", "blob", entry.oid]).catch(() => null);
  return bytes && bytes.byteLength === size && gitBlobHash(bytes, entry.oid) === entry.oid ? bytes : "unavailable";
}

/** Read the index blob, never the HEAD blob, as a working-tree restoration target. */
export async function readRestoreIndex(root: string, name: string, signal?: AbortSignal): Promise<
  { status: "ok"; bytes: Buffer; version: string; staged: boolean } |
  { status: "no-git" | "untracked" | "unsupported" | "git-unavailable" }
> {
  signal?.throwIfAborted();
  try {
    if (!name || name.includes("\0") || projectRelativeName(root, name) !== name) return { status: "unsupported" };
    const repo = await workspaceGit(root, name, signal, false);
    signal?.throwIfAborted();
    if (repo.status === "git-unavailable") return { status: repo.status };
    if (repo.status === "not-a-repository") return { status: "no-git" };
    if (repo.status !== "ok") return { status: "unsupported" };
    const current = repo.staged.get(name);
    const old = repo.base.get(name) ?? emptyEntry;
    if (!current) return { status: old.oid ? "unsupported" : "untracked" };
    const [worktree, cached, bytes] = await Promise.all([
      checkoutAttributes(repo.git, [name]), checkoutAttributes(repo.git, [name], true), readGitBlob(repo.git, current, 2 * 1024 * 1024),
    ]);
    signal?.throwIfAborted();
    const attributes = worktree.get(name), indexed = cached.get(name);
    if (!Buffer.isBuffer(bytes) || !directText(attributes) || !directText(indexed)) return { status: "unsupported" };
    // An intent-to-add entry also points at the empty blob, but offers no
    // staged content to recover. Distinguish it from a deliberately staged empty file.
    if (!old.oid && !bytes.length) {
      const added = await repo.git(["diff", "--cached", "--name-only", "--ita-invisible-in-index",
        "--no-ext-diff", "--no-textconv", "--no-renames", "-z", "--", name]);
      if (!added.equals(Buffer.from(`${name}\0`))) return { status: "unsupported" };
    }
    const version = sha256(Buffer.from(JSON.stringify([current, old, [...attributes], [...indexed]])));
    return { status: "ok", bytes, version, staged: current.mode !== old.mode || current.oid !== old.oid };
  } catch {
    signal?.throwIfAborted();
    return { status: "unsupported" };
  }
}

async function workspaceChanges(input: Input, grant: Awaited<ReturnType<typeof terminalGrant>>, name?: string, signal?: AbortSignal) {
  const repo = await workspaceGit(grant.realPath, name, signal);
  if (repo.status !== "ok") return repo;
  const { git, head, staged, base, others } = repo;
  const names = name ? [name] : [...new Set([...staged.keys(), ...base.keys(), ...others])].sort();
  const budget = { remaining: totalBytes };
  const files = [];
  let complete = names.length <= scanLimit;
  const started = performance.now();
  const candidates = names.slice(0, scanLimit);
  const [autocrlf, attributes] = await Promise.all([
    git(["config", "--type=bool-or-str", "--get", "core.autocrlf"]).then(bytes => bytes.toString("ascii").trim().toLowerCase(), () => ""),
    checkoutAttributes(git, candidates.filter(file => staged.has(file))).catch(() => null),
  ]);
  if (!attributes) complete = false;
  for (const file of candidates) {
    if (performance.now() - started > 5_000 || files.length === input.limit) { complete = false; break; }
    const old = base.get(file) ?? emptyEntry, current = staged.get(file) ?? emptyEntry;
    const bytes = await working(grant, file, budget, signal);
    const stagedState = current.mode === "conflict" ? "unmerged" : current.oid === old.oid && current.mode === old.mode ? null
      : !old.oid ? "added" : !current.oid ? "deleted" : "modified";
    const unknown = bytes === "unavailable" || bytes === "too-large" || (current.oid !== "" && !/^100/.test(current.mode));
    const matches = Buffer.isBuffer(bytes) && current.oid ? matchesIndex(bytes, current, attributes?.get(file), autocrlf) : false;
    const unstaged = unknown || matches === null ? "unchecked" : current.oid && !matches ? bytes === null ? "deleted" : "modified" : null;
    const untracked = others.has(file);
    if (!stagedState && !unstaged && !untracked && !name) continue;
    let diffs;
    if (name) {
      const index = await readGitBlob(git, current);
      diffs = {
        ...(stagedState ? { staged: rendered(file, await readGitBlob(git, old), index) } : {}),
        ...(unstaged ? { unstaged: unstaged === "unchecked" ? { status: "unavailable" as const } : rendered(file, index, bytes) } : {}),
        ...(untracked ? { untracked: rendered(file, null, bytes) } : {}),
      };
    }
    files.push({ path: file, staged: stagedState, unstaged, untracked, ...(diffs ? { diffs } : {}) });
  }
  return { status: "ok", scope: "workspace", tree: head || null, complete, files };
}
