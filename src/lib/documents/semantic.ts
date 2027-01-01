import { db } from "@/db";
import { Prisma } from "@prisma/client";
import { embedTextsWithModel } from "@/lib/ai/embedding";
import { embeddingAccessError, embeddingTarget } from "@/lib/models/embedding-space";
import { readPreferences } from "@/lib/models/preferences";
import { getModelProvider } from "@/lib/models/providers";
import { libraryModel, type ModelRef } from "@/lib/models/preferences-schema";
import { ApiError } from "@/lib/server/api-error";
import { describeProviderFailure, providerAccessFailure, providerNameOf, providerStatusOf } from "@/lib/models/provider-errors";
import { documentEmbeddingText } from "@/lib/documents/lexical";
import { hashDocumentContent } from "@/lib/documents/chunks";
import { encodeDocumentVector, MAX_VECTOR_DIMENSIONS } from "@/lib/documents/vectors";
import { documentBatchIndex, documentVectorCoverage } from "@/lib/documents/vector-index";

import { t } from "@/lib/locale";
export const DOCUMENT_EMBEDDING_BATCH = 32;
/** A provider's embedding as RiA stores it, or null when it is not a usable vector. */
export function validDocumentVector(value: unknown): number[] | null {
  if (!Array.isArray(value) || !value.length || value.length > MAX_VECTOR_DIMENSIONS || value.some(item => typeof item !== "number" || !Number.isFinite(item))) return null;
  return value.some(item => item !== 0) ? value as number[] : null;
}
export async function documentEmbeddingState(tx: Prisma.TransactionClient = db) {
  const settings = await readPreferences(tx);
  const ref = settings.embedding;
  const modelRef = ref && getModelProvider(ref.providerId).isConfigured() && libraryModel(settings, "embedding", ref) ? ref : null;
  return { modelRef, accessError: modelRef ? undefined : embeddingAccessError(settings) };
}
export async function selectedDocumentEmbeddingModel(tx: Prisma.TransactionClient = db): Promise<ModelRef | null> {
  return (await documentEmbeddingState(tx)).modelRef;
}
export { embeddingTarget as documentEmbeddingTarget };
/**
 * Loads the chosen model's vectors into the search index ahead of the first
 * search, which otherwise waits for it: seconds for a library of a hundred
 * thousand chunks. Reads only; nothing is embedded or written.
 */
export async function warmDocumentSearch() {
  const modelRef = await selectedDocumentEmbeddingModel();
  if (modelRef) await documentVectorCoverage(modelRef);
}

/**
 * How many chunks of each document can be searched by meaning with the chosen
 * model, and why the others cannot: built for another model, stale (their text
 * changed since), or unreadable. Read from the search index, which checks the
 * actual vector and its contextual hash, rather than from non-empty columns.
 */
export async function semanticCoverage(ids: string[], observed?: ModelRef & { dimensions: number }) {
  const { modelRef, accessError } = await documentEmbeddingState();
  const counts = new Map<string, number>();
  const details = new Map<string, { stale: number; differentModel: number; invalid: number }>();
  if (!modelRef || !ids.length) return { modelRef, counts, details, accessError };
  const wanted = new Set(ids);
  const dimensions = observed?.providerId === modelRef.providerId && observed.modelId === modelRef.modelId ? observed.dimensions : undefined;
  for (const [id, coverage] of await documentVectorCoverage(modelRef, undefined, dimensions)) {
    if (!wanted.has(id)) continue;
    if (coverage.ready) counts.set(id, coverage.ready);
    if (coverage.stale || coverage.invalid) details.set(id, { stale: coverage.stale, differentModel: 0, invalid: coverage.invalid });
  }
  const others = await db.documentChunk.groupBy({
    by: ["documentId"],
    where: { documentId: { in: ids }, vector: { not: null }, NOT: { embeddingModelProvider: modelRef.providerId, embeddingModelId: modelRef.modelId } },
    _count: { _all: true },
  });
  for (const row of others) details.set(row.documentId, { ...(details.get(row.documentId) ?? { stale: 0, differentModel: 0, invalid: 0 }), differentModel: row._count._all });
  return { modelRef, counts, details };
}

const documentVersion = {
  id: true, filename: true, contentHash: true, collection: true, indexVersion: true, vectorRevision: true,
  _count: { select: { chunks: true } },
} as const;
type Version = Prisma.KnowledgeDocumentGetPayload<{ select: typeof documentVersion }>;
const staleDocument = () => new ApiError({ code: "CONFLICT", message: t("server.documents.staleDocument") });

async function checkVersion(client: Prisma.TransactionClient, document: Version) {
  const current = await client.knowledgeDocument.findUnique({ where: { id: document.id }, select: documentVersion });
  if (!current || current.contentHash !== document.contentHash || current.collection !== document.collection ||
      current.filename !== document.filename || current.indexVersion !== document.indexVersion ||
      current.vectorRevision !== document.vectorRevision || current._count.chunks !== document._count.chunks) throw staleDocument();
}

// Seek in document order. An interrupted run may have arbitrary holes, so
// only ids validated by the search index count towards saved progress.
async function nextBatch(document: Version, model: ModelRef, index: Awaited<ReturnType<typeof documentBatchIndex>>, signal?: AbortSignal) {
  const needed = Math.min(DOCUMENT_EMBEDDING_BATCH, document._count.chunks - index.ready.size);
  const batch: { id: string; ordinal: number; text: string; heading: string | null }[] = [];
  // SQLite can skip every matching row once their hashes and bytes have
  // passed validation. During repair, page through them and use verified IDs.
  const missing: Prisma.DocumentChunkWhereInput = index.needsRepair ? {} : { OR: [
    { vector: null }, { embeddingModelId: null }, { embeddingModelProvider: null },
    { embeddingModelId: { not: model.modelId } }, { embeddingModelProvider: { not: model.providerId } },
  ] };
  let after: { ordinal: number; id: string } | undefined = index.after;
  while (batch.length < needed) {
    signal?.throwIfAborted();
    const rows: typeof batch = await db.documentChunk.findMany({
      where: { documentId: document.id, AND: missing, ...(after && {
        ordinal: { gte: after.ordinal },
        OR: [{ ordinal: { gt: after.ordinal } }, { id: { gt: after.id } }],
      }) },
      orderBy: [{ ordinal: "asc" }, { id: "asc" }], take: DOCUMENT_EMBEDDING_BATCH,
      select: { id: true, ordinal: true, text: true, heading: true },
    });
    if (!rows.length) throw staleDocument();
    for (const row of rows) {
      if (!index.ready.has(row.id)) batch.push(row);
      if (batch.length === needed) break;
    }
    after = rows[rows.length - 1];
  }
  return batch;
}

const activeIndexes = (globalThis as typeof globalThis & { documentSemanticIndexes?: Set<string> }).documentSemanticIndexes ??= new Set<string>();
export async function indexDocumentEmbeddings(id: string, expectedHash: string, expectedModel: ModelRef, signal?: AbortSignal) {
  if (activeIndexes.has(id)) throw new ApiError({ code: "CONFLICT", message: t("server.documents.indexBusy") });
  activeIndexes.add(id);
  try {
    signal?.throwIfAborted();
    const target = await embeddingTarget(signal, { requireAccess: true });
    if (!target) throw new ApiError({ code: "CONFIGURATION_ERROR", message: t("server.documents.chooseEmbedding") });
    const modelRef = target.model;
    if (modelRef.providerId !== expectedModel.providerId || modelRef.modelId !== expectedModel.modelId) throw new ApiError({ code: "CONFLICT", message: t("server.documents.embeddingChanged") });
    const document = await db.knowledgeDocument.findUnique({ where: { id }, select: documentVersion });
    if (!document) throw new ApiError({ code: "NOT_FOUND", message: t("errors.documentDeleted") });
    if (document.contentHash !== expectedHash) throw new ApiError({ code: "CONFLICT", message: t("errors.documentUpdatedStartIndexingAgain") });
    const index = await documentBatchIndex(modelRef, document, signal);
    const total = document._count.chunks;
    const batch = await nextBatch(document, modelRef, index, signal);
    signal?.throwIfAborted();
    if (!batch.length) {
      await checkVersion(db, document);
      signal?.throwIfAborted();
      return { indexed: total, total, remaining: 0, modelRef };
    }
    const timeout = AbortSignal.timeout(30_000);
    const embeddingSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const texts = batch.map(chunk => documentEmbeddingText(chunk, document));
    const result = await embedTextsWithModel(texts, embeddingSignal, { ...modelRef, revision: target.space.revision }, () => checkVersion(db, document));
    signal?.throwIfAborted();
    if (result.superseded) throw new ApiError({ code: "CONFLICT", message: t("server.documents.embeddingChanged") });
    // A provider that refused says why: a rejected key or a dropped model is a setting to fix.
    if (!result.modelRef && (providerStatusOf(result.error) !== undefined || providerAccessFailure(result.error)) && !timeout.aborted) throw describeProviderFailure(result.error, providerNameOf(modelRef.providerId));
    if (timeout.aborted) throw new ApiError({ code: "TIMEOUT", message: t("server.documents.embeddingTimeout") });
    const vectors = result.embeddings.map(encodeDocumentVector).filter(vector => vector !== null);
    const width = vectors[0]?.byteLength;
    const changedWidth = index.dimensions > 0 && width !== index.dimensions * 4;
    const compatible = changedWidth ? [...index.otherDimensions].filter(([, dimensions]) => dimensions * 4 === width) : [];
    const revision = await db.$transaction(async tx => {
      signal?.throwIfAborted();
      const settings = await readPreferences(tx);
      const selected = libraryModel(settings, "embedding", settings.embedding);
      if (result.connectionCurrent?.() === false || selected?.providerId !== modelRef.providerId || selected.modelId !== modelRef.modelId || !getModelProvider(modelRef.providerId).isConfigured()
        || selected.embeddingSpace?.revision !== (result.revision ?? target.space.revision)
        || (width && selected.embeddingSpace?.dimensions && selected.embeddingSpace.dimensions * 4 !== width)) throw new ApiError({ code: "CONFLICT", message: t("server.documents.embeddingChanged") });
      if (result.modelRef?.providerId !== modelRef.providerId || result.modelRef.modelId !== modelRef.modelId) throw new ApiError({ code: "UPSTREAM_FAILED", message: t("server.documents.embeddingFailed") });
      if (vectors.length !== batch.length || result.embeddings.length !== batch.length || vectors.some(vector => vector.byteLength !== width) ||
          (changedWidth && compatible.length !== index.ready.size)) throw new ApiError({ code: "UPSTREAM_FAILED", message: t("server.documents.embeddingInvalid") });
      await checkVersion(tx, document);
      // SQLite rewrites the full document row for a revision change. Keep the
      // marker and all writes in this transaction so rollback loses both.
      await tx.documentVectorBatch.create({ data: { documentId: id } });
      if (changedWidth) {
        // A response can break a tie between the largest stored groups. It
        // must never displace a larger group just by matching a damaged row.
        await tx.$executeRaw`UPDATE document_chunks SET vector = NULL, embedding = NULL,
          embeddingModelId = NULL, embeddingModelProvider = NULL, embeddingContextHash = NULL
          WHERE documentId = ${id} AND embeddingModelProvider = ${modelRef.providerId}
            AND embeddingModelId = ${modelRef.modelId} AND length(vector) <> ${width}`;
      }
      for (const [offset, chunk] of batch.entries()) {
        signal?.throwIfAborted();
        const changed = await tx.documentChunk.updateMany({ where: { documentId: id, id: chunk.id, text: chunk.text, heading: chunk.heading }, data: {
          vector: vectors[offset], embedding: Prisma.DbNull, embeddingModelId: modelRef.modelId, embeddingModelProvider: modelRef.providerId, embeddingContextHash: hashDocumentContent(texts[offset]),
        } });
        if (changed.count !== 1) throw new ApiError({ code: "CONFLICT", message: t("server.documents.staleChunk") });
      }
      await tx.documentVectorBatch.delete({ where: { documentId: id } });
      const updated = await tx.knowledgeDocument.findUniqueOrThrow({ where: { id }, select: { vectorRevision: true } });
      signal?.throwIfAborted();
      if (result.connectionCurrent?.() === false) throw new ApiError({ code: "CONFLICT", message: t("server.documents.embeddingChanged") });
      return updated.vectorRevision;
    });
    // A different dimension needs a fresh block. Its new revision forces a
    // reload on the next search or batch, including after a process restart.
    const indexed = changedWidth
      ? new Set([...compatible.map(([id]) => id), ...batch.map(chunk => chunk.id)]).size
      : index.ready.size + batch.length;
    if (!changedWidth) index.committed(batch, vectors, revision);
    return { indexed, total, remaining: total - indexed, modelRef };
  } finally { activeIndexes.delete(id); }
}
