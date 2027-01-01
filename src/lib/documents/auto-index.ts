import { pendingEmbeddingChange } from "@/lib/models/embedding-space";
import { assertCurrentCredential } from "@/lib/models/access";
import { db } from "@/db";
import { DOCUMENT_INDEX_VERSION } from "@/lib/documents/chunks";
import { documentEmbeddingState, indexDocumentEmbeddings, selectedDocumentEmbeddingModel, semanticCoverage } from "@/lib/documents/semantic";
import { reindexDocument } from "@/lib/documents/store";
import { reindexStaleEmbeddings } from "@/lib/knowledge/entry-reindex";
import { ApiError, normalizeApiError } from "@/lib/server/api-error";
import { modelRefKey, type ModelRef } from "@/lib/models/preferences-schema";
import { deferMaintenance, runBackgroundDataOperation } from "@/lib/server/data-operations";
import { describeProviderFailure, providerAccessFailure, providerNameOf } from "@/lib/models/provider-errors";

/**
 * Keeps the knowledge base searchable by meaning without anyone having to ask. While an
 * embedding model is chosen, what has no current vector gets one, a batch at a time:
 * documents first, then knowledge entries. Choosing the model is the consent to send
 * the knowledge base's content to it.
 *
 * Saved vectors are the record of progress, so an interrupted run loses nothing and the
 * next one carries on. A failure stops the run rather than trying every document against
 * a provider that is refusing, and does not retry on its own until something asks again.
 */
/** Why the last run stopped, as the person should read it, and where they can fix it when that is a setting. */
type IndexingFailure = { message: string; fix?: "apiKeys" | "models" };
type IndexingState = {
  running: Promise<void> | null;
  again: boolean;
  verified: string | null;
  failed: string | null;
  failure: IndexingFailure | null;
  denied: boolean;
};
const state = globalThis as typeof globalThis & { documentIndexing?: IndexingState };
const work = state.documentIndexing ??= { running: null, again: false, verified: null, failed: null, failure: null, denied: false };

function recordFailure(error: ApiError, denied = false) {
  const fix = (error.details as { fix?: unknown } | undefined)?.fix;
  work.failed = error.code;
  work.failure = { message: error.message, ...(fix === "apiKeys" || fix === "models" ? { fix } : {}) };
  work.denied = denied;
}

/** Moved or re-imported meanwhile, or built by hand at the same moment: that document's turn, not a failure. */
const skippable = (error: unknown) => error instanceof ApiError && (error.code === "CONFLICT" || error.code === "NOT_FOUND");

async function indexPending(modelRef: ModelRef) {
  // Vectors belong to chunks, so an index from an older version is rebuilt first. No model is involved.
  const outdated = await db.knowledgeDocument.findMany({ where: { NOT: { indexVersion: DOCUMENT_INDEX_VERSION } }, select: { id: true } });
  for (const { id } of outdated) {
    await reindexDocument(id).catch(error => { if (!skippable(error)) throw error; });
  }
  const documents = await db.knowledgeDocument.findMany({ select: { id: true, contentHash: true, _count: { select: { chunks: true } } } });
  const { counts } = await semanticCoverage(documents.map(document => document.id));
  for (const document of documents) {
    if ((counts.get(document.id) ?? 0) >= document._count.chunks) continue;
    for (;;) {
      const current = await selectedDocumentEmbeddingModel();
      if (current?.providerId !== modelRef.providerId || current.modelId !== modelRef.modelId) { work.again = true; return; }
      if ((await pendingEmbeddingChange())?.counts.has(document.id)) break;
      const result = await indexDocumentEmbeddings(document.id, document.contentHash, modelRef).catch(error => {
        if (skippable(error)) return null;
        throw error;
      });
      if (!result?.remaining) break;
    }
  }
  // An edit can supersede the entire batch. Only an actual refusal
  // should block future library reads from resuming the work.
  for (;;) {
    const current = await selectedDocumentEmbeddingModel();
    if (current?.providerId !== modelRef.providerId || current.modelId !== modelRef.modelId) { work.again = true; return; }
    // A different dimension under the same model is handled only after
    // confirmation. The normal pass still owns missing entries.
    const entries = await reindexStaleEmbeddings();
    if (entries.embedding !== modelRefKey(modelRef)) { work.again = true; return; }
    if (!entries.remaining) break;
    if (entries.error !== undefined) throw describeProviderFailure(entries.error, providerNameOf(modelRef.providerId));
    if (!entries.reindexed) break;
  }
}

/** A verification can finish while a request using the same credentials
 * is still in flight. Only resume the user's current, authorized work. */
export async function resumeVerifiedEmbedding(ref: ModelRef, credential: string | null, signal: AbortSignal) {
  const current = await selectedDocumentEmbeddingModel();
  assertCurrentCredential(ref.providerId, credential, signal);
  if (!current || modelRefKey(current) !== modelRefKey(ref)) return;
  if (work.running) work.verified = modelRefKey(ref);
  scheduleDocumentIndexing();
}

/** Starts the work if it is not running; a request during a run gets one more pass, for what it brought. */
export function scheduleDocumentIndexing() {
  if (deferMaintenance(scheduleDocumentIndexing)) return;
  if (work.running) { work.again = true; return; }
  work.running = runBackgroundDataOperation(async () => {
    resetDocumentIndexing();
    do {
      work.again = false;
      work.verified = null;
      let modelRef: ModelRef | null = null;
      try {
        const selected = await documentEmbeddingState();
        if (selected.accessError) { recordFailure(selected.accessError, true); break; }
        modelRef = selected.modelRef;
        if (modelRef) await indexPending(modelRef);
      } catch (error) {
        // A failure belongs to the model that started this pass. A refresh
        // queued for the same model must still stop on its first refusal.
        if (modelRef) {
          const selected = await documentEmbeddingState().catch(() => null);
          if (selected?.accessError) { recordFailure(selected.accessError, true); break; }
          const current = selected ? selected.modelRef : modelRef;
          if (!current || modelRefKey(current) !== modelRefKey(modelRef)) { work.again = true; continue; }
          if (work.verified === modelRefKey(current) && providerAccessFailure(error)) { work.again = true; continue; }
        }
        recordFailure(normalizeApiError(describeProviderFailure(error, providerNameOf(modelRef?.providerId))));
        try { console.error("documents.auto-index.failed", work.failed); } catch { /* already harmless */ }
        break;
      }
    } while (work.again);
  }, { kind: "index" }).catch(error => {
    // A restore in progress refused admission. The next library read resumes.
    if (!(error instanceof ApiError && error.code === "SERVICE_UNAVAILABLE")) console.error("documents.auto-index.failed");
  }).finally(() => { work.running = null; });
}

export function resetDocumentIndexing() {
  work.failed = null;
  work.failure = null;
  work.denied = false;
  work.again = false;
  work.verified = null;
}

/** Opening the library picks up what a restart left, but does not keep retrying a failure. */
export function resumeDocumentIndexing(pending: boolean, accessError?: ApiError) {
  if (work.running) return;
  // An access refusal can come from a query or predate this process. Its
  // lifetime follows the selected credentials, unlike a failed index run.
  if (accessError) { recordFailure(accessError, true); return; }
  if (work.denied) resetDocumentIndexing();
  if (pending && !work.failed) scheduleDocumentIndexing();
}

export const documentIndexingStatus = () => ({ running: Boolean(work.running), failed: work.failed, ...(work.failure ? { failure: work.failure } : {}) });
export const documentIndexingSettled = () => work.running ?? Promise.resolve();
