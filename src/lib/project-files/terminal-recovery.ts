import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { readFileRecoveryMetadata } from "@/lib/checkpoints/file-metadata";
import { pruneCheckpointsSoon } from "@/lib/checkpoints/prune";
import { chmod, stat, writeFile } from "node:fs/promises";
import { z } from "zod";
import { db } from "@/db";
import { decodePersistedAssistantToolMessage } from "@/lib/ai/ui-message";
import { commitFile } from "@/lib/checkpoints/commit";
import { pinBlobs, putBlob, readBlob, sha256 } from "@/lib/checkpoints/store";
import { withFileWriteLock } from "@/lib/local-files/file-writes";
import { LocalFileRefused } from "@/lib/local-files/limits";
import { projectRelativeName, resolveProjectDirectory, resolveProjectFile } from "@/lib/local-files/safe-path";
import { collectEditedFiles } from "@/lib/terminal/file-change-summary";
import { isTerminalOutputTool } from "@/lib/terminal/model-output";
import { terminalGrant } from "@/lib/terminal/runtime";
import { readRestoreIndex } from "./project-diff";
import { planRestoreHunks, planTextRestore, type RestoreHunk } from "./restore-hunks";
import { projectGrantId, readBoundVersion, recheckProjectGrant } from "./service";
import { decodeProjectText } from "./text";

const fileRef = {
  runIds: z.array(z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/)).min(1).max(100),
  grantId: projectGrantId, path: z.string().min(1).max(4000),
};
export const terminalRecoveryInput = z.discriminatedUnion("action", [
  z.strictObject({ ...fileRef, action: z.literal("preview") }),
  z.strictObject({ ...fileRef, action: z.enum(["undo", "redo"]), token: z.uuid() }),
  z.strictObject({ ...fileRef, action: z.literal("apply"), version: z.string().regex(/^[a-f0-9]{64}$/),
    hunkIds: z.array(z.number().int().nonnegative()).min(1).max(4352).refine(ids => new Set(ids).size === ids.length) }),
]);
type Input = z.infer<typeof terminalRecoveryInput>;
type Grant = Awaited<ReturnType<typeof terminalGrant>>;
export type TerminalRecoveryResult = {
  status: "ready" | "applied" | "changed" | "no-git" | "untracked" | "unsupported" | "git-unavailable"
    | "deleted" | "unchanged" | "unavailable" | "unverified"
    | "undone" | "redone" | "not-kept";
  history?: { action: "undo" | "redo"; token: string; recreate: boolean; other?: { action: "undo" | "redo"; recreate: boolean } };
  recreate?: boolean;
  baseline?: "index" | "checkpoint";
  checkpointAt?: string;
  staged?: boolean;
  hunks?: RestoreHunk[];
  version?: string;
};

const maxBytes = 2 * 1024 * 1024;
const historyLimit = 32;
const recoveryMetadata = z.object({
  token: z.uuid(), parent: z.string(), revision: z.string(), identity: z.string().nullable(),
  earlier: z.array(z.string()).max(historyLimit - 1).optional(), cursor: z.number().int().min(0).max(historyLimit).optional(),
});
class StalePreview extends Error {}

// A command only observed the change. Require the stored result for this
// conversation and folder, independently of the client's list of files.
async function observation(chatId: string, grant: Grant, input: Input) {
  const run = await db.agentRun.findFirst({
    where: { id: { in: input.runIds }, chatId, chat: { workspaceGrantId: grant.id } },
    orderBy: { startedAt: "desc" }, select: { id: true },
  });
  if (!run) return null;
  const messages = await db.message.findMany({
    where: { chatId, role: "assistant", content: { contains: run.id } },
    select: { id: true, content: true, createdAt: true }, orderBy: { createdAt: "desc" }, take: 10,
  });
  for (const message of messages) {
    const payload = decodePersistedAssistantToolMessage(message.content);
    if (!payload || (payload.runId !== run.id && !payload.runIds?.includes(run.id))) continue;
    for (const tool of [...payload.tools].reverse()) {
      if (!isTerminalOutputTool(tool.toolName)) continue;
      const { files } = collectEditedFiles([{ ...tool, type: "tool-" + tool.toolName }]);
      const observed = files.find(file => file.path === input.path && file.grantId === grant.id && file.cwd === grant.realPath);
      if (!observed) continue;
      // An assistant row can predate the command when an approval resumed it.
      const time = (tool.output as { startedAt?: unknown }).startedAt;
      const date = typeof time === "string" ? new Date(time) : message.createdAt;
      return { runId: run.id, deleted: observed.kind === "deleted", id: message.id, content: message.content,
        startedAt: Number.isFinite(date.getTime()) ? date : message.createdAt };
    }
  }
  return null;
}

async function baselineFor(chatId: string, grant: Grant, name: string, observedAt: Date, signal?: AbortSignal) {
  const index = await readRestoreIndex(grant.realPath, name, signal);
  if (index.status === "ok") return { ...index, baseline: "index" as const, checkpointAt: undefined };
  if (index.status === "unsupported") return index;
  // Only previously retained file-tool bytes are eligible. There is no
  // implication that these were the bytes just before the command.
  const candidates = await db.fileCheckpoint.findMany({
    where: { chatId, grantId: grant.id, root: grant.realPath, path: name, source: { in: ["edit", "organize"] },
      createdAt: { lte: observedAt }, beforeHash: { not: null }, beforeBytes: { lte: maxBytes }, restorable: true, undoneAt: null },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true, beforeHash: true, createdAt: true }, take: 8,
  });
  for (const row of candidates) {
    signal?.throwIfAborted();
    if (!row.beforeHash) continue;
    const bytes = await readBlob(row.beforeHash);
    if (!bytes || bytes.length > maxBytes) continue;
    return { status: "ok" as const, baseline: "checkpoint" as const, bytes, version: row.id + ":" + row.beforeHash,
      checkpointAt: row.createdAt.toISOString(), staged: undefined };
  }
  return index;
}

export async function recoverTerminalFile(chatId: string, input: Input, signal?: AbortSignal): Promise<TerminalRecoveryResult> {
  const preview = input.action === "preview";
  const stale = { status: "changed" as const };
  try {
    signal?.throwIfAborted();
    const grant = await terminalGrant(input.grantId);
    const name = projectRelativeName(grant.realPath, input.path);
    if (name !== input.path || !name) return { status: "unavailable" };
    const source = await observation(chatId, grant, input);
    if (!source) return { status: "unavailable" };
    const target = await resolveProjectFile(grant, name, "write");
    if (target.relativePath !== name) return { status: "unavailable" };
    const { absolutePath } = target;
    const directory = () => resolveProjectDirectory(grant, posix.dirname(name));
    const parent = (await directory()).identity;
    const scope = { chatId, runId: source.runId, root: grant.realPath, grantId: grant.id, path: name, source: "terminal-recovery" };
    const latest = () => db.fileCheckpoint.findFirst({ where: scope, orderBy: [{ createdAt: "desc" }, { id: "desc" }] });
    const verify = async () => {
      signal?.throwIfAborted();
      await recheckProjectGrant(grant);
      // A resumed reply can replace the terminal result without changing the message ID.
      const link = await db.message.findFirst({ where: { id: source.id, chatId, role: "assistant", content: source.content,
        chat: { workspaceGrantId: grant.id } }, select: { id: true } });
      const current = await resolveProjectFile(grant, name, "write");
      if (!link || (await directory()).identity !== parent || current.absolutePath !== absolutePath || current.relativePath !== name) throw new StalePreview();
      return current;
    };

    const work = async (): Promise<TerminalRecoveryResult> => {
      const file = await verify();
      if (file.byteSize > maxBytes) return { status: "unsupported" };
      const bytes = file.expectedIdentity ? await readBoundVersion(absolutePath, file.expectedIdentity, signal, () => new StalePreview()) : null;
      const hash = bytes && sha256(bytes);
      const row = await latest();
      const saved = recoveryMetadata.safeParse(row?.fileMetadata).data;
      const revision = grant.updatedAt.toISOString();
      // The newest checkpoint owns the cursor. Earlier rows carry the inverse
      // blobs for their own direction under the normal checkpoint pruning rules.
      // Pre-existing records without a cursor are single-step histories.
      const chain = row && saved && saved.revision === revision && saved.parent === parent
        && saved.identity === (file.expectedIdentity ?? null) ? [...(saved.earlier ?? []), row.id] : [];
      const cursor = chain.length ? saved?.cursor ?? (row?.undoneAt ? 0 : 1) : 0;
      async function candidate(action: "undo" | "redo", at: number, current: string | null) {
        const undo = action === "undo";
        const id = chain[undo ? at - 1 : at];
        if (!id) return;
        const target = await db.fileCheckpoint.findFirst({ where: { ...scope, id } });
        if (!target || !!target.undoneAt === undo || (undo ? target.afterHash : target.beforeHash) !== current
          || (undo && !target.restorable)) return;
        const digest = undo ? target.beforeHash : target.afterHash;
        const reverse = digest ? await readBlob(digest) : null;
        const recreate = target.kind === "created";
        if (!reverse && !(undo && recreate && !digest)) return;
        return { target, digest, reverse, entry: { action, recreate } };
      }
      const undo = await candidate("undo", cursor, hash);
      const redo = await candidate("redo", cursor, hash);
      const history = saved && (redo || undo) ? { token: saved.token, ...(redo ?? undo)!.entry,
        ...(undo && redo ? { other: undo.entry } : {}) } : undefined;
      const transition = input.action === "undo" ? undo : input.action === "redo" ? redo : undefined;

      async function publish(next: Buffer | null, validate: () => Promise<void>): Promise<TerminalRecoveryResult> {
        using _content = await pinBlobs([hash, transition?.digest]);
        // Retain the inverse before every transition. Pruning only protects the
        // direction that is currently available.
        if (bytes && hash) {
          try {
            await putBlob(bytes, hash);
            if (!(await readBlob(hash))?.equals(bytes)) return { status: "not-kept" };
          } catch { return { status: "not-kept" }; }
        }
        const expectedMetadata = next ? undefined : await readFileRecoveryMetadata(absolutePath).catch(() => null);
        if (expectedMetadata === null) return { status: "unsupported" };
        const check = async () => {
          await validate();
          const last = await latest();
          if (last?.id !== row?.id || last?.undoneAt?.getTime() !== row?.undoneAt?.getTime()
            || recoveryMetadata.safeParse(last?.fileMetadata).data?.token !== saved?.token) throw new StalePreview();
          await verify();
        };
        const result = await commitFile(absolutePath, hash, next && {
          hash: sha256(next),
          write: async temporary => {
            const mode = bytes && process.platform !== "win32" ? (await stat(absolutePath)).mode : undefined;
            await writeFile(temporary, next, { flag: "wx", mode: 0o600 });
            if (mode !== undefined) await chmod(temporary, mode);
            return true;
          },
        }, { fileVersion: file.expectedIdentity, preserveWindowsMetadata: true, respectReadOnly: true,
          signal, expectedMetadata, verifyBeforeClaim: check, verifyBeforePublish: check });
        if (result.status === "changed" && result.retainedOriginal) return { status: "unverified" };
        if (result.status !== "done") return stale;
        const token = randomUUID();
        const fileMetadata = { identity: result.publishedVersion ?? null, parent, revision, token };
        const position = cursor + (input.action === "undo" ? -1 : 1);
        const nextHash = next && sha256(next);
        let other: NonNullable<TerminalRecoveryResult["history"]>["other"];
        try {
          const after = await verify();
          if (after.expectedIdentity !== result.publishedVersion || !!next !== !!after.expectedIdentity) throw new StalePreview();
          if (input.action === "apply" && next) {
            const earlier = undo ? chain.slice(0, cursor).slice(1 - historyLimit) : [];
            await db.fileCheckpoint.create({ data: { ...scope, kind: bytes ? "modified" : "created",
              fileMetadata: { ...fileMetadata, earlier, cursor: earlier.length + 1 },
              beforeHash: hash, beforeBytes: bytes?.length, afterHash: nextHash, afterBytes: next.length } });
          } else {
            if (!row || !transition) throw new StalePreview();
            const { target, entry } = transition;
            other = (await candidate(entry.action, position, nextHash))?.entry;
            await db.$transaction(async tx => {
              const updated = await tx.fileCheckpoint.updateMany({ where: { ...scope, id: target.id, undoneAt: target.undoneAt },
                data: { undoneAt: entry.action === "undo" ? new Date() : null, restorable: true, reason: null } });
              if (updated.count !== 1) throw new StalePreview();
              await tx.fileCheckpoint.update({ where: { id: row.id },
                data: { fileMetadata: { ...fileMetadata, earlier: chain.slice(0, -1), cursor: position } } });
            });
          }
        } catch {
          return { status: await result.revert().catch(() => false) ? "not-kept" : "unverified" };
        }
        await result.finish();
        pruneCheckpointsSoon();
        return { status: input.action === "undo" ? "undone" : input.action === "redo" ? "redone" : "applied",
          history: { token, action: input.action === "undo" ? "redo" : "undo", recreate: !bytes || !next, ...(other ? { other } : {}) } };
      }

      if (input.action !== "preview" && input.action !== "apply") {
        if (!transition || input.token !== history?.token) return stale;
        return publish(transition.reverse, async () => {
          if (transition.digest && !(await readBlob(transition.digest))) throw new StalePreview();
        });
      }
      if (!bytes && !source.deleted) return preview ? { status: "deleted" } : stale;
      const baseline = await baselineFor(chatId, grant, name, source.startedAt, signal);
      if (baseline.status !== "ok") return preview ? { status: bytes ? baseline.status : "deleted", history } : stale;
      const info = { baseline: baseline.baseline, staged: baseline.staged, checkpointAt: baseline.checkpointAt, history, recreate: !bytes };
      const buildPlan = () => {
        const original = decodeProjectText(baseline.bytes);
        if (bytes) return planTextRestore(decodeProjectText(bytes), original);
        const { hunks } = planRestoreHunks("", original.text.replaceAll("\r\n", "\n"));
        return { hunks: hunks.length ? hunks : [{ id: 0, diff: "@@ -0,0 +0,0 @@" }], apply: () => baseline.bytes };
      };
      let plan;
      try { plan = buildPlan(); } catch (error) {
        if (error instanceof RangeError || error instanceof LocalFileRefused) return { status: "unsupported", history };
        throw error;
      }
      const version = sha256(Buffer.from(JSON.stringify([source.id, sha256(Buffer.from(source.content)), source.runId, grant.id, revision, name, parent,
        file.expectedIdentity, saved?.token, hash, baseline.baseline, baseline.version, sha256(baseline.bytes), plan.hunks])));
      if (input.action === "preview") {
        if ((await verify()).expectedIdentity !== file.expectedIdentity) return stale;
        return plan.hunks.length ? { status: "ready", ...info, version, hunks: plan.hunks } : { status: "unchanged", ...info };
      }
      if (input.version !== version) return stale;
      const valid = new Set<number>();
      for (const hunk of plan.hunks as RestoreHunk[]) {
        valid.add(hunk.id);
        if (!input.hunkIds.includes(hunk.id)) for (const line of hunk.lines ?? []) valid.add(line.id);
      }
      if (input.hunkIds.some(id => !valid.has(id))) return stale;
      const next = plan.apply(input.hunkIds);
      if (bytes?.equals(next) || next.length > maxBytes) return { status: "unsupported" };
      return publish(next, async () => {
        const check = await baselineFor(chatId, grant, name, source.startedAt, signal);
        if (check.status !== "ok" || check.version !== baseline.version || !check.bytes.equals(baseline.bytes)) throw new StalePreview();
      });
    };
    return await (preview ? work() : withFileWriteLock(absolutePath, work, signal));
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof StalePreview) return stale;
    if (error instanceof RangeError || error instanceof LocalFileRefused && ["too-large", "not-text"].includes(error.reason)) return { status: "unsupported" };
    if (error instanceof LocalFileRefused && error.reason === "not-found") return preview ? { status: "deleted" } : stale;
    if (error instanceof LocalFileRefused) return { status: "unavailable" };
    throw error;
  }
}
