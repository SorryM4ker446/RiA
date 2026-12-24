import { createReadStream, type BigIntStats } from "node:fs";
import { link, lstat, open, rm } from "node:fs/promises";
import path from "node:path";
import { moveWindowsFileWithoutReplacement } from "./windows-file-security";

/*
 * Writes RiA makes to workspace files: the file tool's edits and undo/redo.
 * They take turns per file through one lock, so two of them never interleave
 * between checking a file and writing it. Programs outside RiA are not held by
 * it; each writer still checks the file just before it writes.
 */

type Locks = Map<string, Promise<unknown>>;
const locks = (): Locks => ((globalThis as { __riaFileWriteLocks?: Locks }).__riaFileWriteLocks ??= new Map());
const keyOf = (absolutePath: string) => process.platform === "win32" ? path.normalize(absolutePath).toLowerCase() : path.normalize(absolutePath);

export function withFileWriteLock<T>(absolutePath: string, work: () => Promise<T>, signal?: AbortSignal) {
  return withFileWriteLocks([absolutePath], work, signal);
}

/** Queue all paths together before yielding. Opposite moves cannot hold one end while waiting on the other. */
export async function withFileWriteLocks<T>(paths: string[], work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const keys = [...new Set(paths.map(keyOf))].sort();
  let release!: () => void;
  const done = new Promise<void>(resolve => { release = resolve; });
  const pending = keys.map(key => {
    const previous = locks().get(key);
    // Cancellation releases free paths immediately. On each occupied path
    // later waiters must still wait for that path's previous owner.
    const tail = previous ? previous.then(() => done) : done;
    locks().set(key, tail);
    void tail.then(() => { if (locks().get(key) === tail) locks().delete(key); });
    return previous;
  });
  let abort: (() => void) | undefined;
  try {
    const ready = Promise.all(pending);
    if (signal && pending.some(Boolean)) {
      const cancelled = new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
      });
      try { await Promise.race([ready, cancelled]); }
      finally { signal.removeEventListener("abort", abort!); }
    } else await ready;
    signal?.throwIfAborted();
    return await work();
  } finally { release(); }
}

/** The target already exists: nothing was written over it. */
export class TargetExists extends Error {
  constructor(target: string) { super(`${target} already exists`); this.name = "TargetExists"; }
}

const isExists = (error: unknown) => (error as NodeJS.ErrnoException).code === "EEXIST";

// COPYFILE_EXCL does not expose the identity it created. Keep the handle so a
// concurrent save cannot be mistaken for our copy, even with identical bytes.
async function copyExclusive(temporary: string, target: string) {
  const mode = (await lstat(temporary)).mode & 0o777;
  const handle = await open(target, "wx", mode);
  try {
    for await (const chunk of createReadStream(temporary)) await handle.writeFile(chunk);
    if (process.platform !== "win32") await handle.chmod(mode);
    return await handle.stat({ bigint: true });
  } catch (error) {
    const created = await handle.stat({ bigint: true }).catch(() => null);
    const current = await lstat(target, { bigint: true }).catch(() => null);
    if (created && current && created.dev === current.dev && created.ino === current.ino) {
      await rm(target, { force: true });
    }
    throw error;
  } finally { await handle.close(); }
}

/**
 * Gives a finished temporary file its final name only if nothing has that
 * name yet. A file created there in the meantime is never
 * replaced. A hard link is tried first, with an exclusive copy as the ordinary
 * fallback. Metadata-sensitive Windows siblings can use an exclusive move
 * instead. The temporary name is removed once the file is in place.
 */
export async function placeNewFile(temporary: string, target: string, { allowCopy = true } = {}): Promise<BigIntStats | undefined> {
  let copied: BigIntStats | undefined;
  try {
    await link(temporary, target);
  } catch (error) {
    if (isExists(error)) throw new TargetExists(target);
    if (!allowCopy) {
      if (process.platform !== "win32" || path.dirname(temporary) !== path.dirname(target)) throw error;
      try { await moveWindowsFileWithoutReplacement(temporary, target); }
      catch (moveError) {
        if (await lstat(target).then(() => true, () => false)) throw new TargetExists(target);
        throw moveError;
      }
      return undefined;
    }
    try { copied = await copyExclusive(temporary, target); } catch (copyError) {
      if (isExists(copyError)) throw new TargetExists(target);
      throw copyError;
    }
  }
  await rm(temporary, { force: true }).catch(() => {});
  return copied;
}
