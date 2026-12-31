import { embedMany } from "ai";
import { attemptAccess } from "@/lib/models/attempt-access";
import { getEmbeddingModel } from "@/lib/ai/client";
import { setupServerProxy } from "@/lib/server/proxy";
import { getModelPreferences } from "@/lib/models/preferences";
import { embeddingTarget, observeEmbeddingSpace } from "@/lib/models/embedding-space";
import { getModelProvider } from "@/lib/models/providers";
import { libraryModel, modelRefKey, type ModelRef } from "@/lib/models/preferences-schema";

/**
 * Desktop smoke mode must never reach a paid provider.
 *
 * The packaged smoke run imports documents, and indexing embeds their text. With
 * a real OPENROUTER_API_KEY in .env that turned every smoke run into a live,
 * billable request that could hang until the 120s timeout when the network was
 * slow — and a test that quietly spends money is worse than no test.
 *
 * The offline harness swaps the model factory at loader level, but that only
 * works for the isolated server-test child process. The smoke run boots the real
 * Next service, so the substitution has to live in the application and key off
 * the flag the smoke launcher already exports.
 */
const SMOKE_EMBEDDING_DIMENSIONS = 256;
const SMOKE_EMBEDDING_MODEL_ID = "offline-smoke-hash-v1";

function isSmokeMode(): boolean {
  return process.env.DESKTOP_SMOKE_TEST === "1";
}

/**
 * Deterministic bag-of-words vector.
 *
 * Hashing is not an embedding model, but it keeps the two properties the smoke
 * assertions rely on: identical text always scores 1, and texts sharing words
 * score above texts that do not. Retrieval therefore still distinguishes a hit
 * from a miss, which a constant or random vector would destroy.
 */
function offlineEmbedding(value: string): number[] {
  const vector = new Array<number>(SMOKE_EMBEDDING_DIMENSIONS).fill(0);
  for (const token of value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    let hash = 2166136261;
    for (let index = 0; index < token.length; index += 1) {
      hash ^= token.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    vector[Math.abs(hash) % SMOKE_EMBEDDING_DIMENSIONS] += 1;
  }
  const magnitude = Math.sqrt(vector.reduce((sum, component) => sum + component * component, 0));
  return magnitude === 0 ? vector : vector.map((component) => component / magnitude);
}

const SMOKE_EMBEDDING_PROVIDER = "openrouter";

type ExpectedEmbedding = ModelRef & { revision?: string };
export type QueryEmbeddingTarget = { model: ExpectedEmbedding; hasVectors: () => Promise<boolean> };
type EmbeddingResult = {
  embeddings: Array<number[] | null>;
  modelRef: ModelRef | null;
  revision?: string;
  superseded?: boolean;
  error?: unknown;
};

export async function embeddingModelSelected(model: ModelRef, width?: number, revision?: string) {
  const settings = await getModelPreferences();
  const current = libraryModel(settings, "embedding", settings.embedding);
  return !!current && modelRefKey(current) === modelRefKey(model)
    && (!revision || current.embeddingSpace?.revision === revision)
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
  if (isSmokeMode()) {
    return { embeddings: values.map(offlineEmbedding), modelRef: { providerId: SMOKE_EMBEDDING_PROVIDER, modelId: SMOKE_EMBEDDING_MODEL_ID } };
  }

  const normalized = values.map((value) => value.replace(/\s+/g, " ").trim());

  const access = attemptAccess(beforeSubmit);
  const obsolete = new DOMException("Embedding target changed", "AbortError");
  let revision: string | undefined;
  let requestModel: ModelRef | null = null;
  try {
    const target = await embeddingTarget(signal);
    if (!target && !expected) return { embeddings: values.map(() => null), modelRef: null };
    if (!target || (expected && modelRefKey(expected) !== modelRefKey(target.model))
      || (expected?.revision && expected.revision !== target.space.revision)) throw obsolete;
    const { model: modelRef, space } = target;
    const provider = getModelProvider(modelRef.providerId);
    if (!provider.isConfigured()) return { embeddings: values.map(() => null), modelRef: null };
    requestModel = modelRef;
    revision = space.revision;
    // A lease keeps a model in the library. Only the current selection
    // authorizes sending these texts, including each later SDK sub-batch.
    const submit = async () => {
      await access.beforeSubmit?.();
      if (!await embeddingModelSelected(modelRef, undefined, space.revision)) throw obsolete;
      const current = getModelProvider(modelRef.providerId);
      if (!current.isConfigured() || current.revision !== provider.revision) throw obsolete;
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
    const current = getModelProvider(modelRef.providerId);
    if (!current.isConfigured() || current.revision !== provider.revision) throw obsolete;
    // embedMany may combine several independent responses. A missing vector
    // does not invalidate successful siblings, whose widths must all agree.
    if (width && width <= 16_384 && checked.some(vector => vector?.some(value => value !== 0)) && width !== space.dimensions) {
      revision = await observeEmbeddingSpace(modelRef, width, space, signal);
      if (!revision) throw obsolete;
    } else if (!await embeddingModelSelected(modelRef, width, revision)) throw obsolete;
    return { embeddings: checked, modelRef, revision };
  } catch (error) {
    if (!access.canFallback()) throw error;
    if (error === obsolete || (requestModel && !await embeddingModelSelected(requestModel, undefined, revision))) {
      return { embeddings: values.map(() => null), modelRef: null, superseded: true };
    }
    console.warn("embedding generation failed, falling back to keyword scoring", error instanceof Error ? error.name : "UnknownError");
    return { embeddings: values.map(() => null), modelRef: null, revision, error };
  }
}

export async function embedTextWithModel(value: string, signal?: AbortSignal, beforeSubmit?: () => Promise<void>, target?: QueryEmbeddingTarget): Promise<{ embedding: number[] | null; modelRef: ModelRef | null; revision?: string; superseded?: boolean }> {
  // A queued search can lose its last comparable vector or selected model
  // while waiting for a slot or permission. Keep a real refusal distinct.
  const obsolete = new DOMException("Query embedding is no longer needed", "AbortError");
  const submit = target ? async () => {
    await beforeSubmit?.();
    if (signal?.aborted || !await target.hasVectors()) throw obsolete;
  } : beforeSubmit;
  try {
    const result = await embedTextsWithModel([value], signal, target?.model, submit);
    return { embedding: result.embeddings[0] ?? null, modelRef: result.modelRef, revision: result.revision, superseded: result.superseded };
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
