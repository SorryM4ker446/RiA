import { Prisma, type Memory } from "@prisma/client";
import { embedTextWithModel } from "@/lib/ai/embedding";
import { libraryModel } from "@/lib/models/preferences-schema";
import { readPreferences } from "@/lib/models/preferences";

/** Stored entries must be comparable by cosine similarity and fit the backup format. */
export function entryVector(vector: unknown): number[] | null {
  if (!Array.isArray(vector) || !vector.length || vector.length > 16_384 || !vector.every(Number.isFinite)) return null;
  const norm = vector.reduce((sum, component) => sum + component * component, 0);
  return norm > 0 && Number.isFinite(norm) ? vector : null;
}

export async function embedEntry(key: string, value: string, access?: { signal?: AbortSignal; beforeSubmit?: () => Promise<void> }) {
  const result = await embedTextWithModel(`${key} ${value}`, access?.signal, access?.beforeSubmit);
  return { ...result, embedding: entryVector(result.embedding) };
}

const emptyEmbedding = { embedding: Prisma.DbNull, embeddingModelId: null, embeddingModelProvider: null };

/** A text edit invalidates its previous vector even if a new request was superseded. */
export function withoutNewEmbedding(current: Pick<Memory, "value" | "embedding"> | null, value: string): Partial<typeof emptyEmbedding> {
  return current?.value === value && entryVector(current.embedding) ? {} : emptyEmbedding;
}

export async function entryEmbeddingFields(
  tx: Prisma.TransactionClient,
  current: Pick<Memory, "value" | "embedding" | "embeddingModelId" | "embeddingModelProvider"> | null,
  value: string,
  { embedding, modelRef, revision, superseded, connectionCurrent }: Awaited<ReturnType<typeof embedEntry>>,
) {
  // A rebuild or a selection change can finish while this save is in
  // flight. Keep the text, but publish only the current model's evidence.
  if (!embedding || superseded) return withoutNewEmbedding(current, value);
  const settings = await readPreferences(tx);
  const selected = libraryModel(settings, "embedding", settings.embedding);
  if (connectionCurrent?.() === false || (revision && selected?.embeddingSpace?.revision !== revision)) return withoutNewEmbedding(current, value);
  // Saving unchanged text while a replacement key or model is refused must
  // keep its last usable vector. An edit still invalidates that evidence.
  if (current?.value === value && selected && selected.providerId === current.embeddingModelProvider
    && selected.modelId === current.embeddingModelId && entryVector(current.embedding)) return {};
  if (!selected || (selected.embeddingSpace?.dimensions && selected.embeddingSpace.dimensions !== embedding.length)
    || selected.providerId !== modelRef?.providerId || selected.modelId !== modelRef.modelId) {
    return emptyEmbedding;
  }
  return {
    embedding, embeddingModelId: selected.modelId, embeddingModelProvider: selected.providerId,
  };
}
