import { Prisma, type Memory } from "@prisma/client";
import { embedTextWithModel } from "@/lib/ai/embedding";
import { readPreferences } from "@/lib/models/preferences";

/** Stored entries must be comparable by cosine similarity and fit the backup format. */
export function entryVector(vector: unknown): number[] | null {
  if (!Array.isArray(vector) || !vector.length || vector.length > 16_384 || !vector.every(Number.isFinite)) return null;
  const norm = vector.reduce((sum, component) => sum + component * component, 0);
  return norm > 0 && Number.isFinite(norm) ? vector : null;
}

export async function embedEntry(key: string, value: string, access?: { signal?: AbortSignal; beforeSubmit?: () => Promise<void> }) {
  const { embedding, modelRef } = await embedTextWithModel(`${key} ${value}`, access?.signal, access?.beforeSubmit);
  return { embedding: entryVector(embedding), modelRef };
}

export async function entryEmbeddingFields(
  tx: Prisma.TransactionClient,
  current: Pick<Memory, "value" | "embedding" | "embeddingModelId" | "embeddingModelProvider"> | null,
  value: string,
  { embedding, modelRef }: Awaited<ReturnType<typeof embedEntry>>,
) {
  // A rebuild may have published the selected model's vector while this save was in flight.
  if (current?.value === value && entryVector(current.embedding)) {
    const selected = (await readPreferences(tx)).embedding;
    if (selected && selected.providerId === current.embeddingModelProvider && selected.modelId === current.embeddingModelId) return {};
  }
  return {
    embedding: embedding ?? Prisma.DbNull,
    embeddingModelId: embedding ? modelRef?.modelId : null,
    embeddingModelProvider: embedding ? modelRef?.providerId : null,
  };
}
