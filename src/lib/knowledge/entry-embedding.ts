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

export async function entryEmbeddingFields(
  tx: Prisma.TransactionClient,
  current: Pick<Memory, "value" | "embedding" | "embeddingModelId" | "embeddingModelProvider"> | null,
  value: string,
  { embedding, modelRef, revision, superseded }: Awaited<ReturnType<typeof embedEntry>>,
) {
  // A rebuild or a selection change can finish while this save is in
  // flight. Keep the text, but publish only the current model's evidence.
  const previous = current?.value === value && entryVector(current.embedding) ? current : null;
  const settings = previous || embedding ? await readPreferences(tx) : null;
  const selected = settings && libraryModel(settings, "embedding", settings.embedding);
  const obsolete = superseded || (revision && selected?.embeddingSpace?.revision !== revision);
  if (previous && (obsolete || (selected && selected.providerId === previous.embeddingModelProvider && selected.modelId === previous.embeddingModelId))) return {};
  if (obsolete || !embedding || !selected || (selected.embeddingSpace?.dimensions && selected.embeddingSpace.dimensions !== embedding.length)
    || selected.providerId !== modelRef?.providerId || selected.modelId !== modelRef.modelId) {
    return { embedding: Prisma.DbNull, embeddingModelId: null, embeddingModelProvider: null };
  }
  return {
    embedding, embeddingModelId: selected.modelId, embeddingModelProvider: selected.providerId,
  };
}
