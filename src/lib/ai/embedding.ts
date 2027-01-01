import { embedMany } from "ai";
import { attemptAccess } from "@/lib/models/attempt-access";
import { getEmbeddingModel } from "@/lib/ai/client";
import { setupServerProxy } from "@/lib/server/proxy";
import { getModelPreferences } from "@/lib/models/preferences";
import { credentialRevision } from "@/lib/models/catalog-snapshot";
import { embeddingTarget, observeEmbeddingSpace } from "@/lib/models/embedding-space";
import { getModelProvider } from "@/lib/models/providers";
import { offlineEmbedding, offlineEmbeddingModel } from "@/lib/models/offline-embedding";
import { modelAccessIssue, modelRefKey, savedLibraryModel, type ModelRef } from "@/lib/models/preferences-schema";

type ExpectedEmbedding = ModelRef & { revision?: string };
export type QueryEmbeddingTarget = { model: ExpectedEmbedding; hasVectors: () => Promise<boolean> };
type EmbeddingResult = {
  embeddings: Array<number[] | null>;
  modelRef: ModelRef | null;
  revision?: string;
  superseded?: boolean;
  // Writers can recheck the connection after awaiting their transaction.
  // Keep credential identity out of vectors, model references and JSON.
  connectionCurrent?: () => boolean;
  error?: unknown;
};

// A rejection can make the model unavailable without changing the selection.
// The request that discovered it still owns the failure reported to indexing.
async function matchingSelection(model: ModelRef, revision?: string) {
  const settings = await getModelPreferences();
  const current = savedLibraryModel(settings, "embedding", settings.embedding);
  if (current && modelRefKey(current) === modelRefKey(model) && (!revision || current.embeddingSpace?.revision === revision)) return current;
}

export async function embeddingModelSelected(model: ModelRef, width?: number, revision?: string) {
  const current = await matchingSelection(model, revision);
  return !!current && !modelAccessIssue(current, "embedding")
    && (!width || !current.embeddingSpace?.dimensions || current.embeddingSpace.dimensions === width);
}

/**
 * Generates embeddings for a list of texts. Returns null entries when the
 * embedding backend is unavailable or a call fails, so callers can fall back
 * to keyword scoring. A failed call also returns its `error`, so a caller that
 * must say why (building an index) can.
 */
export async function embedTextsWithModel(values: string[], signal?: AbortSignal, expected?: ExpectedEmbedding, beforeSubmit?: () => Promise<void>): Promise<EmbeddingResult> {
  if (values.length === 0) {
    return { embeddings: values.map(() => null), modelRef: null };
  }

  // Checked before the key probe: a developer machine with a real key in .env
  // must still get the offline path, or the smoke run quietly bills them.
  const offline = offlineEmbeddingModel();
  if (offline) return { embeddings: values.map(offlineEmbedding), modelRef: offline };

  const normalized = values.map((value) => value.replace(/\s+/g, " ").trim());

  const access = attemptAccess(beforeSubmit);
  const obsolete = new DOMException("Embedding target changed", "AbortError");
  let revision: string | undefined;
  let request: { model: ModelRef; current: () => boolean } | undefined;
  try {
    const target = await embeddingTarget(signal, { requireAccess: true });
    if (!target && !expected) return { embeddings: values.map(() => null), modelRef: null };
    if (!target || (expected && modelRefKey(expected) !== modelRefKey(target.model))
      || (expected?.revision && expected.revision !== target.space.revision)) throw obsolete;
    const { model: modelRef, space } = target;
    const provider = getModelProvider(modelRef.providerId);
    if (!provider.isConfigured()) return { embeddings: values.map(() => null), modelRef: null };
    const providerRevision = provider.revision;
    const credential = credentialRevision(modelRef.providerId);
    const current = () => {
      const active = getModelProvider(modelRef.providerId);
      return active.isConfigured() && active.revision === providerRevision && credentialRevision(modelRef.providerId) === credential;
    };
    request = { model: modelRef, current };
    revision = space.revision;
    // A lease keeps a model in the library. Only the current selection
    // authorizes sending these texts, including each later SDK sub-batch.
    const submit = async () => {
      await access.beforeSubmit?.();
      if (!await embeddingModelSelected(modelRef, undefined, space.revision) || !current()) throw obsolete;
    };
    setupServerProxy();
    const { embeddings } = await embedMany({ model: getEmbeddingModel(modelRef, submit), values: normalized, abortSignal: signal, maxRetries: 0, maxParallelCalls: 1 });
    if (embeddings.length !== values.length) throw new Error("Invalid embedding count");
    // A missing row shifts positions, but an empty vector retains its
    // position. Entry indexing can still publish valid siblings.
    let width: number | undefined;
    const checked = embeddings.map(vector => {
      if (!Array.isArray(vector) || !vector.length || !vector.every(Number.isFinite)) return null;
      width ??= vector.length;
      if (vector.length !== width) throw new Error("Inconsistent embedding dimensions");
      return vector;
    });
    signal?.throwIfAborted();
    if (!current()) throw obsolete;
    // embedMany may combine several independent responses. A missing vector
    // does not invalidate successful siblings, whose widths must all agree.
    if (width && width <= 16_384 && checked.some(vector => vector?.some(value => value !== 0)) && width !== space.dimensions) {
      revision = await observeEmbeddingSpace(modelRef, width, space, current, signal);
      if (!revision) throw obsolete;
    } else if (!await embeddingModelSelected(modelRef, width, revision)) throw obsolete;
    if (!current()) throw obsolete;
    return { embeddings: checked, modelRef, revision, connectionCurrent: current };
  } catch (error) {
    if (!access.canFallback()) throw error;
    if (error === obsolete || (request && (!request.current() || !await matchingSelection(request.model, revision)))) {
      return { embeddings: values.map(() => null), modelRef: null, superseded: true };
    }
    console.warn("embedding generation failed, falling back to keyword scoring", error instanceof Error ? error.name : "UnknownError");
    return { embeddings: values.map(() => null), modelRef: null, revision, error, connectionCurrent: request?.current };
  }
}

export async function embedTextWithModel(value: string, signal?: AbortSignal, beforeSubmit?: () => Promise<void>, target?: QueryEmbeddingTarget):
  Promise<Omit<EmbeddingResult, "embeddings" | "error"> & { embedding: number[] | null }> {
  // A queued search can lose its last comparable vector or selected model
  // while waiting for a slot or permission. Keep a real refusal distinct.
  const obsolete = new DOMException("Query embedding is no longer needed", "AbortError");
  const submit = target ? async () => {
    await beforeSubmit?.();
    if (signal?.aborted || !await target.hasVectors()) throw obsolete;
  } : beforeSubmit;
  try {
    const result = await embedTextsWithModel([value], signal, target?.model, submit);
    return { embedding: result.embeddings[0] ?? null, modelRef: result.modelRef, revision: result.revision,
      superseded: result.superseded, connectionCurrent: result.connectionCurrent };
  } catch (error) {
    if (error !== obsolete) throw error;
    return { embedding: null, modelRef: null };
  }
}

export function cosineSimilarity(
  a: number[] | null | undefined,
  b: number[] | null | undefined,
): number {
  if (
    !Array.isArray(a) ||
    !Array.isArray(b) ||
    a.length === 0 ||
    b.length === 0 ||
    a.length !== b.length
  ) {
    return 0;
  }

  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }

  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}
