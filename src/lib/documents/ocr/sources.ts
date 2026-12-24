import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Worker } from "node:worker_threads";
import { db } from "@/db";
import { localCacheDirectory } from "@/lib/local/data-directory";
import { t } from "@/lib/locale";

type Owner = { id: string; documentId: string };
export type StagedOcr = { id: string; sourceHash: string; pages: number[] };
const state = globalThis as typeof globalThis & { documentOcrSources?: {
  staging: Set<string>; reader?: { id: string; worker: Worker };
} };
export const sources = state.documentOcrSources ??= { staging: new Set<string>() };
const root = () => join(localCacheDirectory("Document OCR"), "ocr");
export const sourceDigest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

// New jobs have their own immutable file. Jobs created before this format
// have a cuid and still read the original per-document cache after an upgrade.
export function ocrSourcePath(owner: Owner | string) {
  const key = typeof owner === "string" ? owner : owner.id.startsWith("scan.") ? owner.id : owner.documentId;
  return join(root(), `${key}.pdf`);
}

async function discard(path: string) {
  try { await rm(path, { force: true }); }
  catch { console.error("documents.ocr.cleanup.failed"); } // The next sweep can reclaim it.
}

export async function releaseOcrSource(owner: Owner) {
  if (sources.reader?.id === owner.id) await sources.reader.worker.terminate().catch(() => {});
  await discard(ocrSourcePath(owner));
}

/** The database publishes a reference only after the exact bytes are durable and readable. */
export async function withStagedOcr<T>(bytes: Uint8Array, sourceHash: string, pages: number[], commit: (job: StagedOcr) => Promise<T>) {
  const id = `scan.${randomUUID()}`;
  const path = ocrSourcePath(id);
  await mkdir(root(), { recursive: true });
  sources.staging.add(path);
  try {
    const file = await open(path, "wx");
    try {
      try { await file.writeFile(bytes); await file.sync(); }
      finally { await file.close(); }
      if (sourceDigest(await readFile(path)) !== sourceHash) throw new Error(t("server.documents.ocrSourceChanged"));
      return await commit({ id, sourceHash, pages });
    } catch (error) {
      await discard(path);
      throw error;
    }
  } finally { sources.staging.delete(path); }
}

/** List candidates before checking ownership. A file still being published is
 * either in staging or already visible in the following database query. */
export async function removeOrphanedSources() {
  const directory = root();
  const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") console.error("documents.ocr.cache.unavailable");
    return [] as string[];
  });
  const candidates = names.filter(name => name.endsWith(".pdf") || name.endsWith(".pdf.partial") || /\.pdf\.\d+\.partial$/.test(name))
    .map(name => join(directory, name)).filter(path => !sources.staging.has(path));
  if (!candidates.length) return;
  const jobs = await db.documentOcr.findMany({ where: { NOT: { status: "done" } }, select: { id: true, documentId: true } });
  const live = new Set(jobs.map(ocrSourcePath));
  for (const path of candidates) if (!live.has(path)) await discard(path);
}
