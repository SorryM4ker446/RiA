import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, type BigIntStats } from "node:fs";
import { copyFile, lstat, open, readFile, rename, rm, rmdir, stat } from "node:fs/promises";
import path from "node:path";
import { placeNewFile, TargetExists } from "@/lib/local-files/file-writes";
import { fileVersionIdentity } from "@/lib/local-files/safe-path";
import { createPrivateWindowsDirectory, preserveWindowsFileSecurity, readWindowsFileMetadata, type WindowsFileMetadata } from "@/lib/local-files/windows-file-security";
import { CHECKPOINT_LIMITS, putBlob, sha256 } from "./store";
import { applyFileRecoveryMetadata, matchesFileRecoveryMetadata, type FileRecoveryMetadata } from "./file-metadata";

/*
 * The last step of an undo or redo: a file is changed only if, at that
 * moment, it is still what the records say. The file is first moved aside
 * under a temporary name in one step, so what is checked is exactly what is
 * replaced; anything else is put back untouched. New content takes the name
 * only while nothing else holds it, so a file created there in the meantime
 * is never written over. The moved-aside file stays until the caller has
 * recorded the change, so a change that cannot be recorded can be taken back.
 */

/** A SHA-256 the file must have now, or null when there must be no file. */
export type Expected = string | null;
/** The content to leave: its SHA-256, and how to write it to a new file at a given path (false when it is no longer available). */
export type Next = { hash: string; write: (temporary: string) => Promise<boolean>; metadata?: FileRecoveryMetadata };

export type Committed = {
  publishedVersion?: string;
  status: "done";
  /** Removes what was moved aside; the change stands. */
  finish(): Promise<void>;
  /** Puts the file back as it was, if it is still as this change left it; false when it is not. */
  revert(): Promise<boolean>;
};
export type CommitResult = Committed | { status: "changed"; retainedOriginal?: string } | { status: "missing-content" };

const temporaryBeside = (absolute: string, suffix: string) => path.join(path.dirname(absolute), `.ria-undo-${randomUUID()}.${suffix}`);
const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code;

function sameFile(before: BigIntStats, after: BigIntStats) {
  return before.dev === after.dev && before.ino === after.ino;
}

function sameFileVersion(before: BigIntStats, after: BigIntStats) {
  return sameFile(before, after) && before.size === after.size &&
    before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

/** A file's SHA-256, read as a stream whatever its size. */
export async function sha256OfFile(absolute: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(absolute)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

async function streamFingerprint(absolute: string, names: string[], signal?: AbortSignal) {
  const streams: [string, string][] = [];
  for (const name of [...names].sort()) {
    signal?.throwIfAborted();
    streams.push([name, await sha256OfFile(`${absolute}:${name}`)]);
  }
  return JSON.stringify(streams);
}

function metadataFingerprint(metadata: WindowsFileMetadata, streams: string) {
  return JSON.stringify([metadata.access, metadata.label, streams]);
}

/** The file's hash, and its bytes when small enough to keep. */
async function read(absolute: string): Promise<{ hash: string; bytes: Buffer | null }> {
  if ((await stat(absolute)).size <= CHECKPOINT_LIMITS.fileBytes) {
    const bytes = await readFile(absolute);
    return { hash: sha256(bytes), bytes };
  }
  return { hash: await sha256OfFile(absolute), bytes: null };
}

/** Moves the file aside; null when there is no file. */
async function claim(absolute: string, respectReadOnly = false, before?: BigIntStats): Promise<string | null> {
  const aside = temporaryBeside(absolute, "aside");
  try {
    const current = await lstat(absolute, { bigint: true });
    if (!current.isFile() || (before && !sameFileVersion(before, current))) return null;
    if (respectReadOnly && !(current.mode & 0o222n)) throw Object.assign(new Error("The target is read-only."), { code: "EACCES" });
    await rename(absolute, aside);
    return aside;
  } catch (error) {
    if (codeOf(error) === "ENOENT") return null;
    throw error;
  }
}

/** Gives a moved-aside file its name back. If another file took the name meanwhile, both are left as they are. */
async function putBack(aside: string, absolute: string, allowCopy: boolean) {
  try { await placeNewFile(aside, absolute, { allowCopy }); return true; } catch (error) {
    // Every failed restore must stop a group rollback before it can
    // remove a previously restored copy, including access and I/O errors.
    console.error("checkpoints.commit.kept-aside", aside, error instanceof TargetExists ? "EEXIST" : codeOf(error));
    return false;
  }
}

/**
 * Replaces, creates or (next null) deletes the file when it is as expected.
 * keep: the content replaced is kept in the store first, for redo.
 */
export async function commitFile(absolute: string, expected: Expected, next: Next | null, options: {
  keep?: boolean; fileId?: string; fileVersion?: string; respectReadOnly?: boolean; preserveWindowsMetadata?: boolean; signal?: AbortSignal;
  expectedMetadata?: FileRecoveryMetadata;
  verifyBeforeClaim?: () => Promise<void>;
  verifyBeforePublish?: () => Promise<void>;
  /** Check the execution after any expensive file verification, including the original's hash. */
  authorizePublish?: () => Promise<void>;
} = {}): Promise<CommitResult> {
  // Stage the requested contents before moving the original file aside.
  const preserve = next !== null && !next.metadata && expected !== null && options.preserveWindowsMetadata && process.platform === "win32";
  const staging = preserve || (next?.metadata?.kind === "windows" && process.platform === "win32") ? temporaryBeside(absolute, "stage") : null;
  const temporary = next ? (staging ? path.join(staging, "contents") : temporaryBeside(absolute, "tmp")) : null;
  const draft = preserve && staging ? path.join(staging, "draft") : null;
  const replacement = staging ? temporaryBeside(absolute, "copy") : null;
  const metadataSensitive = !!(staging || next?.metadata || options.expectedMetadata);
  const restore = (aside: string) => putBack(aside, absolute, !metadataSensitive);
  const changed = async (aside?: string | null): Promise<CommitResult> => {
    if (aside && !await restore(aside)) return { status: "changed", retainedOriginal: aside };
    return { status: "changed" };
  };
  const interrupted = async (aside: string | null, error: unknown): Promise<CommitResult> => {
    if (aside && !await restore(aside)) return { status: "changed", retainedOriginal: aside };
    throw error;
  };
  if (staging) await createPrivateWindowsDirectory(staging);
  try {
    if (next && !await next.write(temporary!)) return { status: "missing-content" };
    let original: BigIntStats | undefined;
    let publishedMetadata: string | undefined;
    let replacementIdentity: BigIntStats | undefined;
    if (next?.metadata) {
      if (replacement) await placeNewFile(temporary!, replacement, { allowCopy: false });
      await applyFileRecoveryMetadata(replacement ?? temporary!, next.metadata);
      replacementIdentity = await lstat(replacement ?? temporary!, { bigint: true });
    }
    if (temporary && draft && replacement) {
      // Prepare the Windows replacement while the original is still at its name.
      original = await lstat(absolute, { bigint: true }).catch(error => {
        if (codeOf(error) === "ENOENT") return undefined;
        throw error;
      });
      if (!original?.isFile() || original.nlink > 1 ||
          (options.fileId && `${original.dev}:${original.ino}` !== options.fileId)) return { status: "changed" };
      if (options.respectReadOnly && !(original.mode & 0o222n)) {
        throw Object.assign(new Error("The target is read-only."), { code: "EACCES" });
      }
      // Opening a copy with "w" also drops its named streams.
      await copyFile(absolute, draft, constants.COPYFILE_EXCL);
      const content = await readFile(temporary);
      const handle = await open(draft, "r+");
      try {
        await handle.writeFile(content);
        await handle.truncate(content.byteLength);
      } finally { await handle.close(); }
      // A hard link retains the private ACL until the sibling is given
      // the original's access rules under the same parent directory.
      await placeNewFile(draft, replacement, { allowCopy: false });
      const metadata = await preserveWindowsFileSecurity(absolute, replacement);
      const streams = await streamFingerprint(replacement, metadata.replacement.streams, options.signal);
      if (streams !== await streamFingerprint(absolute, metadata.original.streams, options.signal)) return { status: "changed" };
      publishedMetadata = metadataFingerprint(metadata.replacement, streams);
      replacementIdentity = await lstat(replacement, { bigint: true });
      options.signal?.throwIfAborted();
    }
    if (temporary && !replacementIdentity) replacementIdentity = await lstat(temporary, { bigint: true });
    let aside: string | null = null;
    await options.verifyBeforeClaim?.();
    options.signal?.throwIfAborted();
    if (expected !== null) {
      if (options.fileVersion) {
        const current = await lstat(absolute, { bigint: true }).catch(error => {
          if (codeOf(error) === "ENOENT") return undefined;
          throw error;
        });
        if (!current || fileVersionIdentity(current) !== options.fileVersion || (original && !sameFileVersion(original, current))) return { status: "changed" };
        original = current;
      }
      // NTFS changes ctime on rename. Verify the prepared version before
      // that rename, then verify which inode and content were moved aside.
      aside = await claim(absolute, options.respectReadOnly, original);
      if (!aside) return { status: "changed" };
      try {
        if (original || options.fileId) {
          const identity = await lstat(aside, { bigint: true });
          if (!identity.isFile() || identity.nlink > 1 ||
              (original ? !sameFile(original, identity) : `${identity.dev}:${identity.ino}` !== options.fileId)) {
            return await changed(aside);
          }
        }
        const current = await read(aside);
        if (current.hash !== expected) return await changed(aside);
        if (options.expectedMetadata && !await matchesFileRecoveryMetadata(aside, options.expectedMetadata)) return await changed(aside);
        if (options.keep && current.bytes) await putBlob(current.bytes, current.hash);
      } catch (error) { return await interrupted(aside, error); }
    }
    // An open handle can still write to the original during snapshot storage,
    // permission checks and even while the caller records the published change.
    const verifyOriginal = async (file: string) => {
      const moved = await lstat(file, { bigint: true });
      return original && sameFile(original, moved) && moved.nlink === 1n && moved.size === original.size &&
        await sha256OfFile(file) === expected ? moved : null;
    };
    try {
      if (temporary) await options.verifyBeforePublish?.();
      if (aside && options.fileVersion) {
        const checked = await verifyOriginal(aside);
        if (!checked) return await changed(aside);
        if (options.authorizePublish) {
          await options.authorizePublish();
          // A writer can still hold the claimed file. Compare with its post-rename
          // version, since the rename itself can change ctime on Windows.
          const latest = await lstat(aside, { bigint: true });
          if (latest.nlink !== 1n || !sameFileVersion(checked, latest)) return await changed(aside);
        }
      } else await options.authorizePublish?.();
      options.signal?.throwIfAborted();
      if (temporary) {
        const copy = await placeNewFile(replacement ?? temporary, absolute, { allowCopy: !metadataSensitive });
        if (copy) replacementIdentity = copy;
      }
    } catch (error) {
      if (error instanceof TargetExists) return await changed(aside);
      return await interrupted(aside, error);
    }
    const movedAside = aside;
    const published = next ? await lstat(absolute, { bigint: true }).catch(() => undefined) : undefined;
    // A concurrent save can replace the name before lstat. Never record that
    // file as our version, even if its bytes match.
    if (next && (!published?.isFile() || !replacementIdentity || !sameFile(replacementIdentity, published))) {
      return await changed(aside);
    }
    const keepOriginal = () => {
      if (movedAside) console.error("checkpoints.commit.kept-aside", movedAside);
      return false;
    };
    return {
      status: "done",
      publishedVersion: published ? fileVersionIdentity(published) : undefined,
      finish: async () => {
        if (!movedAside) return;
        if (options.fileVersion && !await verifyOriginal(movedAside).catch(() => null)) { keepOriginal(); return; }
        await rm(movedAside, { force: true }).catch(keepOriginal);
      },
      revert: async () => {
        // Take back exactly what this change left, then return what was there.
        if (next) {
          if (!published || (replacementIdentity && !sameFile(replacementIdentity, published))) return keepOriginal();
          const ours = await claim(absolute, false, published);
          if (!ours) return keepOriginal();
          const unchanged = await (async () => {
            const current = await lstat(ours, { bigint: true });
            if (!current.isFile() || !sameFile(published, current) || await sha256OfFile(ours) !== next.hash) return false;
            if (next.metadata && !await matchesFileRecoveryMetadata(ours, next.metadata)) return false;
            if (publishedMetadata === undefined) return true;
            const metadata = await readWindowsFileMetadata(ours);
            return publishedMetadata === metadataFingerprint(metadata, await streamFingerprint(ours, metadata.streams));
          })().catch(() => false);
          if (!unchanged) { await restore(ours); return keepOriginal(); }
          if (movedAside && !await restore(movedAside)) { console.error("checkpoints.commit.kept-aside", ours); return false; }
          await rm(ours, { force: true });
          return true;
        }
        if (await stat(absolute).then(() => true, () => false)) return keepOriginal();
        return movedAside ? restore(movedAside) : true;
      },
    };
  } finally {
    if (temporary) await rm(temporary, { force: true }).catch(() => {});
    if (draft) await rm(draft, { force: true }).catch(() => {});
    if (replacement) await rm(replacement, { force: true }).catch(() => {});
    if (staging) await rmdir(staging).catch(() => {});
  }
}
