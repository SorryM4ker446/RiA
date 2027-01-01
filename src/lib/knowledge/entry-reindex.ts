import { Prisma } from "@prisma/client";
import { db } from "@/db";
import { embedTextsWithModel } from "@/lib/ai/embedding";
import { embeddingTarget } from "@/lib/models/embedding-space";
import { readPreferences } from "@/lib/models/preferences";
import { providerAccessFailure } from "@/lib/models/providers/access-failure";
import { libraryModel, modelRefKey, type ModelRef } from "@/lib/models/preferences-schema";
import { ApiError } from "@/lib/server/api-error";
import { t } from "@/lib/locale";
import { entryVector } from "./entry-embedding";

/**
 * Vectors are only comparable within the space that produced them, so a
 * memory embedded by one model is not evidence about another. Changing the
 * embedding model therefore leaves earlier memories without usable semantic
 * recall — they keep working through keyword scoring, which is why this is not
 * an error, but it is a silent downgrade the user deserves to see and be able
 * to undo.
 *
 * Each pass is bounded. It runs in the background with document indexing while an
 * embedding model is chosen, since choosing one is the consent to send the knowledge base.
 */

const BATCH_SIZE = 50;
const MAX_ROWS_PER_RUN = 1000;

export async function currentEmbeddingRef(tx: Prisma.TransactionClient = db) {
  return (await readPreferences(tx)).embedding;
}

function staleFor(ref: ModelRef): Prisma.MemoryWhereInput {
  return { OR: [
    { embeddingModelId: null },
    { embeddingModelId: { not: ref.modelId } },
    { embeddingModelProvider: null },
    { embeddingModelProvider: { not: ref.providerId } },
    { embedding: { equals: Prisma.AnyNull } },
  ] };
}

export async function staleEmbeddingSummary() {
  return db.$transaction(async tx => {
    const ref = await currentEmbeddingRef(tx);
    const total = await tx.memory.count();
    const stale = ref ? await tx.memory.count({ where: staleFor(ref) }) : total;
    return { total, stale, embedding: ref ? modelRefKey(ref) : null };
  });
}

const missingVectors = () => new ApiError({ code: "UPSTREAM_FAILED", message: t("lib.documents.entriesNotEmbedded") });

export async function reindexStaleEmbeddings(): Promise<{ reindexed: number; remaining: number; embedding: string | null; error?: unknown }> {
  const selection = await embeddingTarget();
  if (!selection) {
    const { stale, embedding } = await staleEmbeddingSummary();
    return { reindexed: 0, remaining: stale, embedding };
  }
  const ref = selection.model;
  const expected = { ...ref, revision: selection.space.revision };
  const target = modelRefKey(ref);
  const stale = staleFor(ref);
  let reindexed = 0;
  let failure: unknown;
  for (let index = 0; index < MAX_ROWS_PER_RUN; index += BATCH_SIZE) {
    // Read only the next batch. Committed vectors no longer match, and
    // edits or deletions during an earlier request affect the next inputs.
    const batch = await db.memory.findMany({
      where: stale, orderBy: [{ updatedAt: "desc" }, { id: "desc" }], take: BATCH_SIZE,
      select: { id: true, key: true, value: true, embeddingModelId: true, embeddingModelProvider: true },
    });
    if (!batch.length) break;
    const { embeddings, modelRef, error, revision, superseded, connectionCurrent } = await embedTextsWithModel(
      batch.map(row => `${row.key} ${row.value}`), undefined, expected);
    if (superseded || connectionCurrent?.() === false) break;
    // A refusal belongs to the requested credential or model, not the
    // existing rows. They remain valid if the user restores that selection.
    if (providerAccessFailure(error)) { failure = error; break; }
    const changed = new Error("Embedding connection changed during publication");
    const committed = await db.$transaction(async tx => {
      const settings = await readPreferences(tx);
      const selected = libraryModel(settings, "embedding", settings.embedding);
      if (!selected || modelRefKey(selected) !== target || selected.embeddingSpace?.revision !== (revision ?? expected.revision)
        || connectionCurrent?.() === false) return;
      const dimensions = selected.embeddingSpace?.dimensions;
      if (dimensions && embeddings.some(vector => vector && dimensions !== vector.length)) return;
      if (modelRef && modelRefKey(modelRef) !== target) return { indexed: 0, failed: true };
      let indexed = 0, failed = false;
      for (const [offset, row] of batch.entries()) {
        // Both publication and clearing depend on the original text and
        // vector metadata. A concurrent successful rebuild also wins.
        const embedding = modelRef && entryVector(embeddings[offset]);
        const { count } = await tx.memory.updateMany({
          where: { ...row, ...stale },
          data: embedding
            ? { embedding, embeddingModelId: ref.modelId, embeddingModelProvider: ref.providerId }
            : { embedding: Prisma.DbNull, embeddingModelId: null, embeddingModelProvider: null },
        });
        if (embedding) indexed += count;
        else if (count) failed = true;
      }
      if (connectionCurrent?.() === false) throw changed;
      return { indexed, failed };
    }).catch(error => { if (error !== changed) throw error; });
    if (!committed) break;
    if (revision) expected.revision = revision;
    reindexed += committed.indexed;
    if (committed.failed) { failure = error ?? missingVectors(); break; }
    if (!committed.indexed || batch.length < BATCH_SIZE) break;
  }

  const { stale: remaining, embedding } = await staleEmbeddingSummary();
  return { reindexed, remaining, embedding, ...(failure !== undefined && embedding === target ? { error: failure } : {}) };
}
