import { db } from "@/db";
import type { ModelRef } from "@/lib/models/preferences-schema";
import { hashDocumentContent } from "@/lib/documents/chunks";
import { documentEmbeddingText } from "@/lib/documents/lexical";
import { decodeDocumentVector, dot } from "@/lib/documents/vectors";

/*
 * The document vectors of the chosen embedding model, held in memory so a
 * search by meaning does not read every vector from the database.
 *
 * Each vector is kept as int8 with its own scale, a quarter of its Float32 size.
 * A search scans all of them in that form, takes the closest few hundred, and
 * scores those exactly from the stored Float32 vectors: the ranking it returns
 * is the exact one, the int8 copy only decides which vectors are worth reading.
 *
 * The database stays the record. Each document carries a revision that triggers
 * bump whenever its chunks or their vectors change, so every search first reads
 * the revisions (one small query) and reloads only the documents that changed.
 * Losing this index loses nothing; the next search builds it again.
 */

/** How many candidates the int8 scan hands to exact scoring. */
export const EXACT_CANDIDATES = 256;
/** How many vectors at most a search returns, closest first. */
export const SEMANTIC_RESULTS = 64;
/** Vectors read per query while loading, which bounds the memory a first load needs on the way. */
const VECTOR_PAGE_SIZE = 256;
const LOAD_BATCH_CHUNKS = 4000;

type VectorDocument = {
  id: string; vectorRevision: number; filename: string; collection: string | null;
  _count: { chunks: number };
};
type Vectors = { ids: Set<string>; dimensions: number; codes: Int8Array; scales: Float32Array };
type Block = Vectors & {
  revision: number;
  stale: Set<string>;
  invalid: Set<string>;
  otherDimensions: Map<string, number>;
  // Only a hint for the next batch of the same document version. A cold
  // index resumes from the database by skipping the verified ids above.
  after?: { ordinal: number; id: string; contentHash: string; indexVersion: number; total: number };
};
type Segment = { key: string; blocks: Map<string, Block>; syncing: Promise<Map<string, DocumentState>> | null };
type DocumentState = { collection: string | null };

const memory = globalThis as typeof globalThis & { documentVectorIndex?: { segment: Segment | null } };
const state = memory.documentVectorIndex ??= { segment: null };
const keyOf = (model: ModelRef) => `${model.providerId}\u0000${model.modelId}`;

function quantize(vector: Float32Array, codes: Int8Array, offset: number): number {
  let largest = 0;
  for (let index = 0; index < vector.length; index++) largest = Math.max(largest, Math.abs(vector[index]));
  const scale = largest / 127 || 1;
  for (let index = 0; index < vector.length; index++) codes[offset + index] = Math.round(vector[index] / scale);
  return scale;
}

function emptyVectors(dimensions: number): Vectors {
  return { ids: new Set(), dimensions, codes: new Int8Array(), scales: new Float32Array() };
}

function append(vectors: Vectors, id: string, vector: Float32Array, total: number) {
  const size = vectors.ids.size;
  if (size === vectors.scales.length) {
    const capacity = Math.max(size + 1, Math.min(total, size * 2));
    const codes = new Int8Array(capacity * vector.length);
    const scales = new Float32Array(capacity);
    codes.set(vectors.codes);
    scales.set(vectors.scales);
    vectors.codes = codes;
    vectors.scales = scales;
  }
  vectors.dimensions = vector.length;
  vectors.scales[size] = quantize(vector, vectors.codes, size * vector.length);
  vectors.ids.add(id);
}

async function loadBlocks(model: ModelRef, documents: VectorDocument[], signal?: AbortSignal) {
  const inputs = new Map(documents.map(document => [document.id, {
    document, groups: new Map<number, Vectors>(), stale: new Set<string>(), invalid: new Set<string>(),
  }]));
  // A single document can exceed the page size. Never materialize all its
  // text and Float32 blobs together, even on the first search after restart.
  let after: string | undefined;
  for (;;) {
    signal?.throwIfAborted();
    const rows = await db.documentChunk.findMany({
      where: { documentId: { in: [...inputs.keys()] }, vector: { not: null }, embeddingModelProvider: model.providerId,
        embeddingModelId: model.modelId, ...(after ? { id: { gt: after } } : {}) },
      select: { id: true, documentId: true, text: true, heading: true, vector: true, embeddingContextHash: true },
      orderBy: { id: "asc" }, take: VECTOR_PAGE_SIZE,
    });
    for (const row of rows) {
      const { document, groups, stale, invalid } = inputs.get(row.documentId)!;
      if (row.embeddingContextHash !== hashDocumentContent(documentEmbeddingText(row, document))) { stale.add(row.id); continue; }
      const vector = decodeDocumentVector(row.vector);
      if (!vector) { invalid.add(row.id); continue; }
      const group = groups.get(vector.length) ?? emptyVectors(vector.length);
      groups.set(vector.length, group);
      append(group, row.id, vector, document._count.chunks);
    }
    if (rows.length < VECTOR_PAGE_SIZE) break;
    after = rows[rows.length - 1].id;
  }
  const blocks = new Map<string, Block>();
  for (const [id, { document, groups, stale, invalid }] of inputs) {
    // A single damaged vector must not disqualify the rest just because its
    // id sorts first. Ties keep the original first-in-id-order choice.
    const [vectors = emptyVectors(0), ...others] = [...groups.values()].sort((a, b) => b.ids.size - a.ids.size);
    const otherDimensions = new Map<string, number>();
    for (const group of others) for (const chunkId of group.ids) {
      invalid.add(chunkId);
      otherDimensions.set(chunkId, group.dimensions);
    }
    blocks.set(id, { ...vectors, revision: document.vectorRevision, stale, invalid, otherDimensions });
  }
  return blocks;
}

function segmentFor(model: ModelRef) {
  const key = keyOf(model);
  if (state.segment?.key !== key) state.segment = { key, blocks: new Map(), syncing: null };
  return state.segment;
}

/** Reuse exactly the vectors that search accepts. Publish only after the
 * transaction commits, and never advance a replacement index or revision. */
export async function documentBatchIndex(model: ModelRef, document: VectorDocument & { contentHash: string; indexVersion: number }, signal?: AbortSignal) {
  const segment = segmentFor(model);
  const cached = segment.blocks.get(document.id);
  const block = cached?.revision === document.vectorRevision ? cached : (await loadBlocks(model, [document], signal)).get(document.id)!;
  const { after } = block;
  const total = document._count.chunks;
  return {
    ready: block.ids as ReadonlySet<string>,
    needsRepair: block.invalid.size > 0 || block.stale.size > 0,
    dimensions: block.dimensions,
    otherDimensions: block.otherDimensions as ReadonlyMap<string, number>,
    after: after && after.total === total && after.contentHash === document.contentHash && after.indexVersion === document.indexVersion ? after : undefined,
    committed(batch: { id: string; ordinal: number }[], vectors: Uint8Array[], revision: number) {
      if (segment !== state.segment || segment.blocks.get(document.id) !== cached || block.revision !== document.vectorRevision) return;
      for (const [index, { id }] of batch.entries()) {
        append(block, id, decodeDocumentVector(vectors[index])!, total);
        block.stale.delete(id);
        block.invalid.delete(id);
        block.otherDimensions.delete(id);
      }
      block.revision = revision;
      const { ordinal, id } = batch[batch.length - 1];
      block.after = { ordinal, id, total, contentHash: document.contentHash, indexVersion: document.indexVersion };
      segment.blocks.set(document.id, block);
    },
  };
}

/**
 * Brings the index up to date with the database for this model. The revisions
 * are read before the vectors, so a change landing in between makes the next
 * search reload that document again rather than keep an old copy.
 */
async function sync(model: ModelRef): Promise<{ segment: Segment; documents: Map<string, DocumentState> }> {
  const segment = segmentFor(model);
  segment.syncing ??= (async () => {
    try {
      const startingRevisions = new Map([...segment.blocks].map(([id, block]) => [id, block.revision]));
      const documents = await db.knowledgeDocument.findMany({ select: { id: true, vectorRevision: true, filename: true, collection: true, _count: { select: { chunks: true } } } });
      const present = new Set(documents.map(document => document.id));
      for (const id of segment.blocks.keys()) if (!present.has(id)) segment.blocks.delete(id);
      const changed = documents.filter(document => segment.blocks.get(document.id)?.revision !== document.vectorRevision);
      let batch: typeof changed = [], size = 0;
      const flush = async () => {
        if (!batch.length) return;
        for (const [id, block] of await loadBlocks(model, batch)) {
          // Indexing can publish while a cold search is still paging. Keep
          // its committed version and cursor if it caught up or moved ahead.
          const current = segment.blocks.get(id);
          if (current?.revision === startingRevisions.get(id)) segment.blocks.set(id, block);
        }
        batch = []; size = 0;
      };
      for (const document of changed) {
        if (size && size + document._count.chunks > LOAD_BATCH_CHUNKS) await flush();
        batch.push(document); size += document._count.chunks;
      }
      await flush();
      return new Map(documents.map(document => [document.id, { collection: document.collection }]));
    } finally { segment.syncing = null; }
  })();
  return { segment, documents: await segment.syncing };
}

/** The bytes the index holds for its vectors, for measuring. */
export function documentVectorIndexBytes() {
  let bytes = 0;
  for (const block of state.segment?.blocks.values() ?? []) bytes += block.codes.byteLength + block.scales.byteLength;
  return bytes;
}

export type DocumentVectorCoverage = { ready: number; stale: number; invalid: number };
/** What the index holds per document for this model: usable vectors, and those left out and why. */
export async function documentVectorCoverage(model: ModelRef, collections?: string[], dimensions?: number): Promise<Map<string, DocumentVectorCoverage>> {
  const { segment, documents } = await sync(model);
  const scope = collections?.length ? new Set(collections) : null;
  const coverage = new Map<string, DocumentVectorCoverage>();
  for (const [id, block] of segment.blocks) {
    const document = documents.get(id);
    if (!document || (scope && !scope.has(document.collection ?? ""))) continue;
    coverage.set(id, { ready: dimensions && dimensions !== block.dimensions ? 0 : block.ids.size, stale: block.stale.size, invalid: block.invalid.size });
  }
  return coverage;
}

export type VectorSearch = {
  results: Array<{ id: string; score: number }>;
  /** Usable vectors in the searched collections. */
  compatible: number;
  scanned: number;
  stale: number;
  /** Unreadable vectors and vectors of another length than the query's. */
  invalid: number;
};

/**
 * The chunks closest in meaning to a unit-length query vector, scored exactly,
 * closest first. Only positive similarities are returned; there is no fixed
 * threshold, since every model has its own scale.
 */
export async function searchDocumentVectors(input: { model: ModelRef; query: Float32Array; collections?: string[]; signal?: AbortSignal }): Promise<VectorSearch> {
  const { segment, documents } = await sync(input.model);
  input.signal?.throwIfAborted();
  const scope = input.collections?.length ? new Set(input.collections) : null;
  const query = input.query, dimensions = query.length;
  const outcome: VectorSearch = { results: [], compatible: 0, scanned: 0, stale: 0, invalid: 0 };
  // Candidates are gathered past the limit and trimmed in batches, which beats keeping a heap in JavaScript.
  let candidates: Array<{ id: string; score: number }> = [];
  const ranked = (a: { id: string; score: number }, b: { id: string; score: number }) => b.score - a.score || a.id.localeCompare(b.id);
  let floor = 0;
  for (const [id, block] of segment.blocks) {
    const document = documents.get(id);
    if (!document || (scope && !scope.has(document.collection ?? ""))) continue;
    outcome.stale += block.stale.size;
    outcome.invalid += block.invalid.size;
    if (!block.ids.size) continue;
    // Another length than the query's: looked at and refused, so diagnostics say so instead of counting it usable.
    if (block.dimensions !== dimensions) { outcome.invalid += block.ids.size; outcome.scanned += block.ids.size; continue; }
    outcome.compatible += block.ids.size;
    const { codes, scales, ids } = block;
    let row = 0;
    for (const chunkId of ids) {
      const offset = row * dimensions;
      let sum = 0;
      for (let index = 0; index < dimensions; index++) sum += codes[offset + index] * query[index];
      const score = sum * scales[row++];
      outcome.scanned++;
      if (score > 0 && score >= floor) candidates.push({ id: chunkId, score });
    }
    if (candidates.length > EXACT_CANDIDATES * 8) {
      candidates.sort(ranked);
      candidates = candidates.slice(0, EXACT_CANDIDATES);
      floor = Math.max(0, candidates.at(-1)!.score);
    }
  }
  candidates.sort(ranked);
  candidates = candidates.slice(0, EXACT_CANDIDATES);
  if (!candidates.length) return outcome;
  input.signal?.throwIfAborted();
  const exact = await db.documentChunk.findMany({
    where: { id: { in: candidates.map(candidate => candidate.id) }, embeddingModelProvider: input.model.providerId, embeddingModelId: input.model.modelId },
    select: { id: true, vector: true },
  });
  outcome.results = exact.flatMap(row => {
    const vector = decodeDocumentVector(row.vector);
    if (!vector || vector.length !== dimensions) return [];
    const score = dot(query, vector);
    return Number.isFinite(score) && score > 0 ? [{ id: row.id, score }] : [];
  }).sort(ranked).slice(0, SEMANTIC_RESULTS);
  return outcome;
}

/** Drops what the index holds, for tests and for a restore that replaces the library. */
export function clearDocumentVectorIndex() {
  state.segment = null;
}
