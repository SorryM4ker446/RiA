import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { z } from "zod";
import type { KnowledgeDocument, Prisma } from "@prisma/client";
import { buildDocumentChunks, DOCUMENT_INDEX_VERSION, hashDocumentContent } from "@/lib/documents/chunks";
import { t } from "@/lib/locale";
import { ApiError } from "@/lib/server/api-error";
import { db } from "@/db";
import { DOCUMENT_LIMITS, documentPagesSchema } from "@/lib/documents/types";
import { decodeDocumentVector } from "@/lib/documents/vectors";
import { providerIdSchema } from "@/lib/models/preferences-schema";

/*
 * A document in a backup archive: its pages, its chunks and their vectors, in
 * one gzip block of its own after the media files, rather than inside the JSON
 * manifest. A large library's text and vectors would not fit in a manifest a
 * reader can parse, and a vector costs an embedding call to make again.
 *
 * Block layout before compression: the ASCII magic "RIAD", a version (uint32),
 * the length of the JSON part (uint32), the JSON part, then every vector as
 * little-endian Float32, back to back. The JSON names each chunk's slice.
 */

const MAGIC = Buffer.from("RIAD");
const FORMAT = 1;
/** The most one document's block may expand to: its text twice (pages and chunks) and the longest vectors. */
export const DOCUMENT_CONTENT_EXPANDED_BYTES = 1024 * 1024 * 1024;
const zip = promisify(gzip), unzip = promisify(gunzip);
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,200}$/);
const count = z.number().int().nonnegative();

const vectorSchema = z.strictObject({
  providerId: providerIdSchema, modelId: z.string().max(200), contextHash: z.string().max(128), offset: count, length: count,
});
// Earlier writers copied nonempty metadata strings straight from SQLite.
// Even an unusable vector owns its slice of the archived bytes.
const archivedVectorSchema = vectorSchema.extend({
  providerId: z.string().min(1), modelId: z.string().min(1), contextHash: z.string().min(1),
});
const chunkSchema = z.strictObject({
  id, chunkKey: z.string().max(200), ordinal: count, pageNumber: count.nullable(), text: z.string().max(2 * 1024 * 1024),
  heading: z.string().max(600).nullable(), tokenCount: count,
  vector: vectorSchema.nullable(),
});
const payloadSchema = z.strictObject({
  pages: documentPagesSchema,
  chunks: z.array(chunkSchema.extend({ vector: archivedVectorSchema.nullable() })).max(DOCUMENT_LIMITS.chunks),
});
export type DocumentContent = { pages: z.infer<typeof documentPagesSchema>; chunks: z.infer<typeof chunkSchema>[]; vectors: Buffer };

type Snapshot = Omit<KnowledgeDocument, "pages"> & { _count: { chunks: number } };
type Description = { indexVersion: number; contentHash: string; characterCount: number; chunkCount: number };

type IndexedPages = {
  pages: DocumentContent["pages"];
  chunks: Pick<DocumentContent["chunks"][number], "ordinal" | "text" | "pageNumber" | "heading">[];
};

export function matchesDocumentIndex(indexVersion: number, content: IndexedPages) {
  // An archive made by an earlier writer can have old pages and
  // equally many new chunks. Compare the actual searchable content when
  // we know the originating chunker. Older formats used different keys.
  if (indexVersion !== DOCUMENT_INDEX_VERSION) return true;
  const chunks = buildDocumentChunks(content.pages, { allowEmpty: true });
  const byOrdinal = new Map(content.chunks.map(chunk => [chunk.ordinal, chunk]));
  return chunks.length === content.chunks.length && chunks.every(chunk => {
    const archived = byOrdinal.get(chunk.ordinal);
    return archived && archived.text === chunk.text && archived.pageNumber === chunk.pageNumber && archived.heading === chunk.heading;
  });
}

function checkDocumentContent(document: Description, content: IndexedPages) {
  if (document.chunkCount !== content.chunks.length || !matchesDocumentIndex(document.indexVersion, content)
    || document.characterCount !== content.pages.reduce((sum, page) => sum + page.text.length, 0)
    || document.contentHash !== hashDocumentContent(JSON.stringify(content.pages))) {
    throw new ApiError({ code: "VALIDATION_ERROR", message: t("lib.backups.inconsistentDocument") });
  }
}

async function readBlock(tx: Prisma.TransactionClient, snapshot: Snapshot) {
  const { _count: _counts, ...version } = snapshot;
  const documentId = version.id;
  // vectorRevision covers chunk and vector changes, including changes that
  // leave the page hash and number of chunks untouched.
  const row = await tx.knowledgeDocument.findFirst({ where: version, select: { pages: true } });
  if (!row) throw new ApiError({ code: "CONFLICT", message: t("lib.backups.documentChanged") });
  const pages = documentPagesSchema.parse(row.pages);
  const chunks: z.infer<typeof chunkSchema>[] = [];
  const vectors: Uint8Array[] = [];
  let offset = 0;
  for (let after: string | undefined; ;) {
    const rows = await tx.documentChunk.findMany({
      where: { documentId, ...(after ? { id: { gt: after } } : {}) }, orderBy: { id: "asc" }, take: 2000,
      select: { id: true, chunkKey: true, ordinal: true, pageNumber: true, text: true, heading: true, tokenCount: true, vector: true, embeddingModelProvider: true, embeddingModelId: true, embeddingContextHash: true },
    });
    for (const row of rows) {
      // A damaged derived vector must not make the entire archive unreadable.
      // Keep the passage so keyword search and a later rebuild can recover it.
      const metadata = row.vector && row.embeddingModelId && row.embeddingContextHash && decodeDocumentVector(row.vector)
        ? vectorSchema.safeParse({ providerId: row.embeddingModelProvider, modelId: row.embeddingModelId,
          contextHash: row.embeddingContextHash, offset, length: row.vector.byteLength }) : null;
      const vector = metadata?.success ? metadata.data : null;
      chunks.push({
        id: row.id, chunkKey: row.chunkKey, ordinal: row.ordinal, pageNumber: row.pageNumber, text: row.text, heading: row.heading, tokenCount: row.tokenCount,
        vector,
      });
      if (vector && row.vector) { vectors.push(row.vector); offset += vector.length; }
    }
    if (rows.length < 2000) break;
    after = rows.at(-1)!.id;
  }
  return { pages, chunks, vectors };
}

export async function packDocumentContent(snapshot: Snapshot): Promise<Buffer> {
  const { pages, chunks, vectors } = await db.$transaction(tx => readBlock(tx, snapshot), { timeout: 30_000 });
  checkDocumentContent({ ...snapshot, chunkCount: snapshot._count.chunks }, { pages, chunks });
  const json = Buffer.from(JSON.stringify({ pages, chunks }));
  const head = Buffer.alloc(12);
  MAGIC.copy(head); head.writeUInt32BE(FORMAT, 4); head.writeUInt32BE(json.length, 8);
  return zip(Buffer.concat([head, json, ...vectors]), { level: 6 });
}

export const contentDigest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** Both import and restore validate the unpacked block against the same manifest snapshot. */
export async function unpackDocumentContent(bytes: Buffer, document: Description, signal?: AbortSignal): Promise<DocumentContent> {
  signal?.throwIfAborted();
  const content = await unpackBlock(bytes).catch(() => {
    throw new ApiError({ code: "VALIDATION_ERROR", message: t("lib.backups.invalidArchive") });
  });
  signal?.throwIfAborted();
  checkDocumentContent(document, content);
  return content;
}

async function unpackBlock(bytes: Buffer): Promise<DocumentContent> {
  const frame = await unzip(bytes, { maxOutputLength: DOCUMENT_CONTENT_EXPANDED_BYTES });
  if (frame.length < 12 || !frame.subarray(0, 4).equals(MAGIC) || frame.readUInt32BE(4) !== FORMAT) throw new Error("Unknown document content");
  const length = frame.readUInt32BE(8);
  if (12 + length > frame.length) throw new Error("Truncated document content");
  const payload = payloadSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(frame.subarray(12, 12 + length))));
  const vectors = frame.subarray(12 + length);
  const ids = new Set<string>(), keys = new Set<string>();
  let offset = 0;
  const chunks = payload.chunks.map(({ vector, ...chunk }) => {
    if (ids.has(chunk.id) || keys.has(chunk.chunkKey)) throw new Error("Duplicate chunk");
    ids.add(chunk.id); keys.add(chunk.chunkKey);
    if (!vector) return { ...chunk, vector: null };
    if (vector.offset !== offset || vector.length > vectors.length - offset) throw new Error("Invalid vector range");
    offset += vector.length;
    const metadata = vectorSchema.safeParse(vector);
    // Restore checks the values and context hash before publishing a vector.
    return { ...chunk, vector: metadata.success && vector.length && vector.length % 4 === 0 ? metadata.data : null };
  });
  if (offset !== vectors.length) throw new Error("Unclaimed vector bytes");
  return { pages: payload.pages, chunks, vectors };
}
