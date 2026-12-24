import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { db } from "@/db";
import { localCacheDirectory } from "@/lib/local/data-directory";

/*
 * Content kept so a turn's file changes can be undone: one file per distinct
 * content, named by its SHA-256, beside the database (`checkpoints/blobs`).
 * The same content is stored once however many files or turns hold it, and
 * compressed when that saves space (`<hash>.gz`). What refers to a blob (a
 * checkpoint row) is recorded elsewhere;
 * this stores, reads, measures and prunes.
 */

export const CHECKPOINT_LIMITS = {
  /** Per side of a selectable text edit. */
  hunkBytes: 2 * 1024 * 1024,
  /** The largest file whose content is kept for undo or redo. */
  fileBytes: 64 * 1024 * 1024,
  /** All kept content together, unless the user set another limit. */
  totalBytes: 2 * 1024 * 1024 * 1024,
  /** How long a turn's changes stay undoable. */
  retentionMs: 14 * 24 * 60 * 60 * 1000,
} as const;
/** The limits the user can choose from, in MiB. */
export const CHECKPOINT_LIMIT_CHOICES_MB = [1024, 2048, 5120, 10240, 20480] as const;

export const checkpointRoot = () => join(localCacheDirectory("File checkpoints"), "checkpoints");
const blobRoot = () => join(checkpointRoot(), "blobs");
const blobPath = (hash: string, compressed: boolean) => join(blobRoot(), hash.slice(0, 2), compressed ? `${hash}.gz` : hash);
const isHash = (value: string) => /^[a-f0-9]{64}$/.test(value);

export const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const exists = (file: string) => stat(file).then(() => true, () => false);
const compress = promisify(gzip), decompress = promisify(gunzip);

type State = { counting?: Promise<number>; limit?: number;
  pins: Map<string, number>; deleting: Map<string, Promise<void>>; writing: Map<string, Promise<string>> };
const state = (): State => ((globalThis as { __riaCheckpointStore?: State }).__riaCheckpointStore ??= {
  pins: new Map(), deleting: new Map(), writing: new Map(),
});

/** Share content across paths until all publishers have recorded or abandoned their changes. */
export async function pinBlobs(values: (string | null | undefined)[]) {
  const { pins, deleting } = state();
  const hashes = new Set(values.filter((value): value is string => !!value));
  for (const hash of hashes) pins.set(hash, (pins.get(hash) ?? 0) + 1);
  // A prune that already claimed a hash finishes before a publisher checks for reuse.
  await Promise.all([...hashes].map(hash => deleting.get(hash)));
  return { [Symbol.dispose]() {
    for (const hash of hashes) {
      const remaining = pins.get(hash)! - 1;
      if (remaining) pins.set(hash, remaining);
      else pins.delete(hash);
    }
    hashes.clear();
  } };
}

/** Only the single prune pass may reserve unpinned content for rechecking and removal. */
export async function pruneUnpinned(hashes: string[], work: (available: string[]) => Promise<void>) {
  const { pins, deleting } = state();
  const available = hashes.filter(hash => !pins.has(hash));
  if (!available.length) return;
  let release!: () => void;
  const done = new Promise<void>(resolve => { release = resolve; });
  for (const hash of available) deleting.set(hash, done);
  try { await work(available); }
  finally {
    for (const hash of available) deleting.delete(hash);
    release();
  }
}

export async function storeUsage(): Promise<number> {
  const current = state();
  // Invalidate on mutation. A scan racing a publication must not overwrite a newer count.
  current.counting ??= listBlobs().then(blobs => blobs.reduce((sum, blob) => sum + blob.bytes, 0));
  return current.counting;
}

/** The limit the user chose, or the default. */
export async function storeLimit(): Promise<number> {
  const current = state();
  if (current.limit !== undefined) return current.limit;
  const row = await db.checkpointPreference.findUnique({ where: { id: "local" }, select: { limitMb: true } }).catch(() => null);
  return (current.limit = row ? row.limitMb * 1024 * 1024 : CHECKPOINT_LIMITS.totalBytes);
}

export async function saveStoreLimit(limitMb: number) {
  await db.checkpointPreference.upsert({ where: { id: "local" }, create: { id: "local", limitMb }, update: { limitMb } });
  state().limit = limitMb * 1024 * 1024;
}

/**
 * Keeps content once and returns its hash.
 * Written to a temporary name first, so a half-written file is never a blob.
 */
export async function putBlob(bytes: Uint8Array, known?: string): Promise<string> {
  const hash = known ?? sha256(bytes);
  using _pin = await pinBlobs([hash]);
  const { writing } = state();
  const pending = writing.get(hash);
  if (pending) return pending;
  const write = publishBlob(bytes, hash);
  writing.set(hash, write);
  try { return await write; } finally { writing.delete(hash); }
}

async function publishBlob(bytes: Uint8Array, hash: string) {
  if (await hasBlob(hash)) {
    if (!await readBlob(hash)) throw new Error("Invalid checkpoint content");
    return hash;
  }
  // Compressed only when a sample shows it pays: media and archives are stored as they are.
  const sample = bytes.subarray(0, 64 * 1024);
  const worthwhile = sample.byteLength > 512 && (await compress(sample)).byteLength < sample.byteLength * 0.9;
  const stored = worthwhile ? await compress(bytes) : bytes;
  const compressed = worthwhile && stored.byteLength < bytes.byteLength;
  const target = blobPath(hash, compressed);
  await mkdir(join(blobRoot(), hash.slice(0, 2)), { recursive: true });
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, compressed ? stored : bytes, { flag: "wx" });
    await rename(temporary, target).catch(async error => {
      // Another writer kept the same content first: the same bytes are already there.
      if (await readBlob(hash)) return;
      throw error;
    });
    state().counting = undefined;
  } finally { await rm(temporary, { force: true }).catch(() => {}); }
  return hash;
}

export async function hasBlob(hash: string): Promise<boolean> {
  return isHash(hash) && (await exists(blobPath(hash, true)) || await exists(blobPath(hash, false)));
}

/** The content kept under a hash, checked against it; null when it is not there or not what it should be. */
export async function readBlob(hash: string): Promise<Buffer | null> {
  if (!isHash(hash)) return null;
  const packed = await readFile(blobPath(hash, true)).catch(() => null);
  const bytes = packed ? await decompress(packed).catch(() => null) : await readFile(blobPath(hash, false)).catch(() => null);
  return bytes && sha256(bytes) === hash ? bytes : null;
}

/** Every kept blob, oldest first by when it was last written, with its size on disk. */
export async function listBlobs(cleanup = false): Promise<{ hash: string; bytes: number; modified: number }[]> {
  const found: { hash: string; bytes: number; modified: number }[] = [];
  const shards = await readdir(blobRoot()).catch(() => [] as string[]);
  for (const shard of shards) {
    for (const name of await readdir(join(blobRoot(), shard)).catch(() => [] as string[])) {
      const hash = name.endsWith(".gz") ? name.slice(0, -3) : name;
      if (!isHash(hash)) {
        // A temporary file left by a process that stopped mid-write.
        if (cleanup && name.endsWith(".tmp") && !state().pins.has(name.split(".")[0])) {
          await rm(join(blobRoot(), shard, name), { force: true }).catch(() => {});
        }
        continue;
      }
      const info = await stat(join(blobRoot(), shard, name)).catch(() => null);
      if (info) found.push({ hash, bytes: info.size, modified: info.mtimeMs });
    }
  }
  return found.sort((a, b) => a.modified - b.modified);
}

export async function removeBlob(hash: string) {
  if (!isHash(hash)) return;
  for (const compressed of [true, false]) {
    const file = blobPath(hash, compressed);
    await rm(file, { force: true });
    state().counting = undefined;
  }
}
