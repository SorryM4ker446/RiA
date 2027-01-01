import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { MAX_VECTOR_DIMENSIONS } from "@/lib/documents/vectors";
import { db } from "@/db";
import { t } from "@/lib/locale";
import { ApiError } from "@/lib/server/api-error";
import { getModelProvider } from "./providers";
import { libraryModel, modelAccessIssue, modelRefKey, modelRefSchema, savedLibraryModel, type ModelLibraryItem, type ModelPreferences, type ModelRef } from "./preferences-schema";
import { modelForCall, readPreferences, saveEmbeddingSpace, withModelSettingsLock } from "./preferences";
import { modelAccessError } from "./provider-errors";

export const embeddingRebuildSchema = modelRefSchema.extend({
  dimensions: z.number().int().positive().max(16_384),
  revision: z.uuid(),
});
type Space = z.infer<typeof embeddingRebuildSchema>;
type Selection = NonNullable<ModelLibraryItem["embeddingSpace"]>;

export function embeddingAccessError(settings: ModelPreferences) {
  const ref = settings.embedding;
  const reason = modelAccessIssue(savedLibraryModel(settings, "embedding", ref), "embedding");
  if (ref && reason) return modelAccessError(reason, ref);
}

function selected(settings: ModelPreferences, ref: ModelRef, requireAccess = false) {
  // Losing the connection also invalidates an open rebuild confirmation.
  if (!settings.embedding || modelRefKey(settings.embedding) !== modelRefKey(ref) || savedLibraryModel(settings, "embedding", ref)?.unconfigured) return;
  return requireAccess ? modelForCall(settings, "embedding", ref) : libraryModel(settings, "embedding", ref);
}

function mismatched(space: Space) {
  const model = Prisma.sql`embeddingModelProvider = ${space.providerId} AND embeddingModelId = ${space.modelId}`;
  return {
    chunks: Prisma.sql`${model} AND length(vector) BETWEEN 4 AND ${4 * MAX_VECTOR_DIMENSIONS}
      AND length(vector) % 4 = 0 AND length(vector) <> ${4 * space.dimensions}`,
    entries: Prisma.sql`${model} AND json_valid(embedding) AND json_array_length(embedding) BETWEEN 1 AND 16384
      AND json_array_length(embedding) <> ${space.dimensions}`,
  };
}

async function affected(tx: Prisma.TransactionClient, space: Space) {
  const { chunks, entries } = mismatched(space);
  const documents = await tx.$queryRaw<{ id: string; count: bigint }[]>`
    SELECT documentId AS id, count(*) AS count FROM document_chunks WHERE ${chunks} GROUP BY documentId`;
  const [row] = await tx.$queryRaw<{ count: bigint }[]>`SELECT count(*) AS count FROM memories WHERE ${entries}`;
  if (!documents.length && !row.count) return;
  return {
    change: { ...space, providerName: getModelProvider(space.providerId).displayName, documents: documents.length, entries: Number(row.count) },
    counts: new Map(documents.map(row => [row.id, Number(row.count)])),
  };
}

/** Capture the selection before preparing work. Older workspaces need one
 * shared revision for their first concurrent requests. */
export async function embeddingTarget(signal?: AbortSignal, { requireAccess = false } = {}) {
  const settings = await readPreferences(db);
  const model = settings.embedding;
  const item = model && selected(settings, model, requireAccess);
  if (!model || !item) return null;
  if (item.embeddingSpace) return { model, space: item.embeddingSpace };
  return withModelSettingsLock(() => db.$transaction(async tx => {
    signal?.throwIfAborted();
    const current = await readPreferences(tx);
    const selectedModel = selected(current, model, requireAccess);
    if (!selectedModel) return null;
    const space: Selection = selectedModel.embeddingSpace ?? { revision: randomUUID() };
    if (!selectedModel.embeddingSpace) await saveEmbeddingSpace(tx, current, space);
    signal?.throwIfAborted();
    return { model, space };
  }));
}

/** A response started against the previous space cannot roll back a newer observation. */
export async function observeEmbeddingSpace(ref: ModelRef, dimensions: number, expected: Selection, connectionCurrent: () => boolean, signal?: AbortSignal) {
  return withModelSettingsLock(() => db.$transaction(async tx => {
    signal?.throwIfAborted();
    const settings = await readPreferences(tx);
    const previous = selected(settings, ref)?.embeddingSpace;
    if (previous?.revision !== expected.revision || !connectionCurrent()) return;
    if (previous.dimensions === dimensions) return previous.revision;
    // Concurrent first measurements may agree. A different late result
    // cannot revise a width that was unknown at the time of submission.
    if (previous.dimensions !== expected.dimensions) return;
    const revision = previous.dimensions === undefined ? previous.revision : randomUUID();
    const space = { providerId: ref.providerId, modelId: ref.modelId, dimensions, revision };
    // Old workspaces have no recorded width. Use stored rows to distinguish
    // a first measurement from a real change, without erasing any vectors.
    const change = await affected(tx, space);
    signal?.throwIfAborted();
    if (!connectionCurrent()) return;
    await saveEmbeddingSpace(tx, settings, { dimensions, revision: space.revision, ...(change && { review: true }) });
    signal?.throwIfAborted();
    if (!connectionCurrent()) throw new ApiError({ code: "CONFLICT", message: t("server.documents.embeddingChanged") });
    return revision;
  }));
}

export async function pendingEmbeddingChange() {
  const settings = await readPreferences(db);
  const ref = settings.embedding;
  const space = ref && selected(settings, ref)?.embeddingSpace;
  if (!ref || !space?.review || !space.dimensions) return;
  const { dimensions, revision } = space;
  return affected(db, { ...ref, dimensions, revision });
}

/** Only an explicit confirmation for this observed dimension can retire old vectors. */
export async function prepareEmbeddingRebuild(space: Space, signal?: AbortSignal) {
  return withModelSettingsLock(() => db.$transaction(async tx => {
    signal?.throwIfAborted();
    const settings = await readPreferences(tx);
    const item = selected(settings, space, true);
    const current = item?.embeddingSpace;
    const pending = current?.review && current.revision === space.revision && current.dimensions === space.dimensions
      && await affected(tx, space);
    if (!item || !pending) {
      throw new ApiError({ code: "CONFLICT", message: t("server.documents.embeddingChanged") });
    }
    if (pending.change.documents && space.dimensions > MAX_VECTOR_DIMENSIONS) {
      throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.documents.embeddingInvalid") });
    }
    const { chunks, entries } = mismatched(space);
    // Keep source text and compatible rows. The batch triggers advance the
    // affected document revisions once, even for very large documents.
    const ids = [...pending.counts.keys()];
    if (ids.length) await tx.documentVectorBatch.createMany({ data: ids.map(documentId => ({ documentId })) });
    await tx.$executeRaw`UPDATE document_chunks SET vector = NULL, embedding = NULL,
      embeddingModelId = NULL, embeddingModelProvider = NULL, embeddingContextHash = NULL WHERE ${chunks}`;
    if (ids.length) await tx.documentVectorBatch.deleteMany({ where: { documentId: { in: ids } } });
    await tx.$executeRaw`UPDATE memories SET embedding = NULL, embeddingModelId = NULL,
      embeddingModelProvider = NULL WHERE ${entries}`;
    await saveEmbeddingSpace(tx, settings, { dimensions: space.dimensions, revision: randomUUID() });
    signal?.throwIfAborted();
  }));
}
