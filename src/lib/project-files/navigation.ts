import { createHash } from "node:crypto";
import { opendir } from "node:fs/promises";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { z } from "zod";
import { t } from "@/lib/locale";
import { LOCAL_FILE_LIMITS, LocalFileRefused } from "@/lib/local-files/limits";
import { readScopedProjectInstructions } from "@/lib/local-files/project-instructions";
import { isSensitiveProjectPath, resolveProjectDirectory, resolveProjectFile } from "@/lib/local-files/safe-path";
import { ApiError, type ApiErrorCode } from "@/lib/server/api-error";
import { terminalGrant } from "@/lib/terminal/runtime";
import { projectGrantId, projectPath, readBoundVersion, recheckProjectGrant } from "./service";
import { contentHash, decodeProjectText } from "./text";

const position = z.number().int().positive().max(LOCAL_FILE_LIMITS.fileBytes + 1);
export const navigateProjectCodeInput = z.strictObject({
  grantId: projectGrantId, path: projectPath,
  operation: z.enum(["definition", "references", "diagnostics"]),
  line: position.optional().describe("1-based line for definition or references."),
  column: position.optional().describe("1-based UTF-16 column on the symbol."),
  expectedHash: z.string().regex(/^[0-9a-f]{16}$/).optional().describe("Current target hash from search or read."),
}).refine(({ operation, line, column }) => operation === "diagnostics"
  ? line === undefined && column === undefined : line !== undefined && column !== undefined,
  "Supply both line and column for navigation and neither for file diagnostics.");

type Input = z.infer<typeof navigateProjectCodeInput>;
type Grant = Awaited<ReturnType<typeof terminalGrant>>;
type Directory = Awaited<ReturnType<typeof resolveProjectDirectory>>;
const sourceName = /\.(?:[cm]?ts|tsx)$/;
const configName = /^(?:tsconfig[^/]*|package)\.json$/i;
const excluded = new Set(["node_modules", ".next", ".venv", "__pycache__"]);
const entryPoint = path.join(/* turbopackIgnore: true */ process.cwd(), "src", "lib", "project-files", "typescript-worker.cjs");
const failure = (code: ApiErrorCode, reason: "position" | "config" | "unavailable" | "failed" | "changed" | "timeout" | "limit" | "busy" | "unsupported") =>
  new ApiError({ code, message: t(`server.navigation.${reason}`) });
const changed = () => failure("CONFLICT", "changed");
const limit = () => failure("PAYLOAD_TOO_LARGE", "limit");
const unavailable = () => failure("SERVICE_UNAVAILABLE", "unavailable");

const resultSchema = z.object({
  config: z.string().nullable(), partial: z.boolean(), truncated: z.boolean(),
  items: z.array(z.object({
    path: z.string(), line: position, column: position, endLine: position, endColumn: position,
    code: z.number().int().optional(), message: z.string().max(512).optional(), severity: z.string().max(16).optional(),
  })).max(80),
});

async function analyze(data: Pick<Input, "operation" | "path" | "line" | "column"> & { files: Record<string, string> },
  budget: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  let worker: Worker;
  try {
    worker = new Worker(entryPoint, { workerData: data, execArgv: [], env: {},
      resourceLimits: { maxOldGenerationSizeMb: 384, maxYoungGenerationSizeMb: 32 } });
  } catch { throw unavailable(); }
  try {
    const output = await new Promise<unknown>((resolve, reject) => {
      const abort = () => finish(signal?.reason ?? new DOMException("Aborted", "AbortError"));
      const timer = setTimeout(() => finish(failure("TIMEOUT", "timeout")), budget);
      function finish(error?: unknown, result?: unknown) {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (error) reject(error); else resolve(result);
      }
      worker.once("message", message => finish(undefined, message));
      worker.once("error", () => finish(unavailable()));
      worker.once("exit", () => finish(unavailable()));
      signal?.addEventListener("abort", abort, { once: true });
    });
    const error = z.object({ error: z.enum(["position", "config", "unavailable", "failed"]) }).safeParse(output);
    if (error.success) throw failure(error.data.error === "unavailable" ? "SERVICE_UNAVAILABLE" : "VALIDATION_ERROR", error.data.error);
    const result = resultSchema.safeParse(output);
    if (!result.success || (result.data.config && !Object.hasOwn(data.files, result.data.config)) ||
        result.data.items.some(item => !Object.hasOwn(data.files, item.path))) throw failure("SERVICE_UNAVAILABLE", "failed");
    return result.data;
  } finally { await worker.terminate(); }
}

// No on-disk compiler host or shared program cache. Changes in dependencies,
// additions to a directory and changes of grant invalidate the entire result.
async function snapshot(grant: Grant, target: string, check: () => number, signal?: AbortSignal) {
  const files: Record<string, string> = Object.create(null);
  const versions = new Map<string, { identity: string; hash: string }>();
  const directories: Directory[] = [];
  let bytes = 0, scanned = 0, partial = false;
  async function collect(directory: Directory, depth: number) {
    directories.push(directory);
    const handle = await opendir(directory.absolutePath).catch(() => { throw changed(); });
    for await (const entry of handle) {
      check();
      if (++scanned > LOCAL_FILE_LIMITS.filesPerWalk) throw limit();
      const name = directory.relativePath === "." ? entry.name : directory.relativePath + "/" + entry.name;
      if (isSensitiveProjectPath(name) || excluded.has(entry.name.toLowerCase())) continue;
      if (entry.isSymbolicLink()) { partial = true; continue; }
      if (entry.isDirectory()) {
        if (depth >= LOCAL_FILE_LIMITS.depth) { partial = true; continue; }
        const child = await resolveProjectDirectory(grant, name);
        if (child.relativePath !== name) throw changed();
        await collect(child, depth + 1);
      } else if (entry.isFile()) {
        if (!sourceName.test(name) && !configName.test(entry.name)) {
          if (sourceName.test(name.toLowerCase())) partial = true;
          continue;
        }
        try {
          const file = await resolveProjectFile(grant, name, "read");
          if (file.relativePath !== name || !file.expectedIdentity) throw changed();
          bytes += file.byteSize;
          if (bytes > 32 * 1024 * 1024) throw limit();
          const buffer = await readBoundVersion(file.absolutePath, file.expectedIdentity, signal, changed);
          files[name] = decodeProjectText(buffer).text;
          versions.set(name, { identity: file.expectedIdentity, hash: contentHash(buffer) });
        } catch (error) {
          if (!(error instanceof LocalFileRefused) || name === target || configName.test(entry.name)) throw error;
          partial = true;
        }
      }
    }
  }
  try {
    await collect(await resolveProjectDirectory(grant, "."), 0);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof ApiError || error instanceof LocalFileRefused) throw error;
    throw changed();
  }
  const version = createHash("sha256");
  for (const name of [...versions.keys()].sort()) version.update(JSON.stringify([name, versions.get(name)!.hash]));
  async function verify() {
    for (const [name, { identity }] of versions) {
      check();
      const current = await resolveProjectFile(grant, name, "read").catch(() => { throw changed(); });
      if (current.relativePath !== name || current.expectedIdentity !== identity) throw changed();
    }
    for (const directory of directories) {
      check();
      const current = await resolveProjectDirectory(grant, directory.relativePath).catch(() => { throw changed(); });
      if (current.absolutePath !== directory.absolutePath || current.version !== directory.version) throw changed();
    }
  }
  return { files, versions, version: version.digest("hex").slice(0, 16), partial, verify };
}

let active = 0;
export async function navigateProjectCode(input: Input, signal?: AbortSignal, verifyWorkspace?: () => Promise<void>) {
  const until = performance.now() + LOCAL_FILE_LIMITS.walkTimeoutMs;
  function check() {
    signal?.throwIfAborted();
    const remaining = until - performance.now();
    if (remaining <= 0) throw failure("TIMEOUT", "timeout");
    return remaining;
  }
  check();
  if (active >= 2) throw failure("RATE_LIMITED", "busy");
  active++;
  try {
    await verifyWorkspace?.();
    const grant = await terminalGrant(input.grantId);
    const file = await resolveProjectFile(grant, input.path, "read");
    const name = file.relativePath;
    if (!sourceName.test(name) || name.split("/").some(segment => excluded.has(segment.toLowerCase()))) {
      throw failure("UNSUPPORTED_MEDIA_TYPE", "unsupported");
    }
    if (name.split("/").length - 1 > LOCAL_FILE_LIMITS.depth) throw limit();
    const data = await snapshot(grant, name, check, signal);
    const target = data.versions.get(name);
    if (!target || file.expectedIdentity !== target.identity || (input.expectedHash && target.hash !== input.expectedHash)) throw changed();
    await verifyWorkspace?.();
    await recheckProjectGrant(grant);
    const { operation, line, column } = input;
    const result = await analyze({ operation, line, column, path: name, files: data.files }, check(), signal);
    const instructions = await readScopedProjectInstructions(grant, path.posix.dirname(name), signal);
    await data.verify();
    await verifyWorkspace?.();
    await recheckProjectGrant(grant);
    const current = await resolveProjectFile(grant, input.path, "read").catch(() => { throw changed(); });
    if (current.relativePath !== name || current.expectedIdentity !== target.identity) throw changed();
    check();
    return { ...result, grantId: grant.id, path: name, operation: input.operation, hash: target.hash,
      version: data.version, partial: data.partial || result.partial, ...(instructions ? { instructions } : {}) };
  } finally { active--; }
}
