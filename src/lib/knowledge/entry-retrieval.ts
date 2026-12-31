import { db } from "@/db";
import { Prisma } from "@prisma/client";
import { cosineSimilarity, embeddingModelSelected, embedTextWithModel } from "@/lib/ai/embedding";
import type { ModelRef } from "@/lib/models/preferences-schema";
import { entryVector } from "./entry-embedding";
import { embeddingTarget } from "@/lib/models/embedding-space";

type RankingPolicy = {
  excludeToolMemories: boolean;
  manualWeight: number;
  recencyWeight: number;
};

/** The local API's lookup of entries, which keeps its own ranking. */
export const LOOKUP_ENTRY_POLICY: RankingPolicy = {
  excludeToolMemories: false, manualWeight: 0.4, recencyWeight: 0.2,
};
export const SEARCH_ENTRY_POLICY: RankingPolicy = {
  excludeToolMemories: true, manualWeight: 0.2, recencyWeight: 0,
};
/**
 * Matching this many of the query's words is a full keyword match. A long
 * message is not diluted below the threshold by words a memory cannot share,
 * while a single shared word in a longer message still is not enough.
 */
const KEYWORD_SATURATION = 4;
// Bound the probe even when a restored library has many malformed vectors.
const VECTOR_PROBE_BATCH = 8;

const segmenter = new Intl.Segmenter("zh-CN", { granularity: "word" });
const stopWords = new Set(["的", "了", "和", "是", "在", "我", "你", "请", "帮", "帮我", "一下", "什么", "如何", "关于", "怎么", "查询", "查找", "a", "an", "the", "is", "of", "to", "and"]);
const normalizeText = (text: string) => text.normalize("NFKC").toLowerCase();

export function tokenizeQuery(text: string): string[] {
  return [...new Set([...segmenter.segment(normalizeText(text))]
    .filter((part) => part.isWordLike && !stopWords.has(part.segment))
    .map((part) => part.segment))];
}

export function keywordScore(queryTokens: string[], text: string): number {
  if (!queryTokens.length) return 0;
  const normalized = normalizeText(text);
  return queryTokens.filter((token) => normalized.includes(token)).length / Math.min(queryTokens.length, KEYWORD_SATURATION);
}

/**
 * How well a memory matches the query itself, before recency and manual weight: the share of
 * the query's words it contains, and its similarity in meaning on the embedding model's own scale.
 */
export function memoryMatch(
  memory: { key: string; value: string; embedding: unknown; embeddingModelId?: string | null; embeddingModelProvider?: string | null },
  queryTokens: string[],
  queryEmbedding: number[] | null,
  queryModelRef?: ModelRef | null,
): { lexical: number; semantic: number } {
  const lexical = keywordScore(queryTokens, `${memory.key} ${memory.value}`);
  // A vector is only comparable with one written by the same provider and model.
  const sameSpace = queryModelRef && memory.embeddingModelId === queryModelRef.modelId && memory.embeddingModelProvider === queryModelRef.providerId;
  const vector = sameSpace && queryEmbedding ? entryVector(memory.embedding) : null;
  const semantic = vector && vector.length === queryEmbedding?.length ? Math.max(0, cosineSimilarity(queryEmbedding, vector)) : 0;
  return { lexical, semantic };
}

export function scoreMemory(
  memory: { key: string; value: string; score: number | null; embedding: unknown; embeddingModelId?: string | null; embeddingModelProvider?: string | null; updatedAt: Date },
  queryTokens: string[],
  queryEmbedding: number[] | null,
  policy: RankingPolicy,
  now = Date.now(),
  queryModelRef?: ModelRef | null,
): number {
  return relevance(memory, memoryMatch(memory, queryTokens, queryEmbedding, queryModelRef), policy, now);
}

function relevance(memory: { score: number | null; updatedAt: Date }, { lexical, semantic }: ReturnType<typeof memoryMatch>, policy: RankingPolicy, now: number) {
  if (lexical === 0 && semantic === 0) return 0;
  const daysAgo = (now - memory.updatedAt.getTime()) / (1000 * 60 * 60 * 24);
  const recency = Math.max(0, 1 - daysAgo / 30) * policy.recencyWeight;
  return Math.max(lexical, semantic * 0.85) + recency + (memory.score ?? 0) * policy.manualWeight;
}

export function rankByScore<T>(items: T[], score: (item: T) => number, limit: number): T[] {
  return items.map((item, index) => ({ item, index, score: score(item) }))
    .filter((entry) => Number.isFinite(entry.score) && entry.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, limit).map((entry) => entry.item);
}

function entryScope(policy: RankingPolicy) {
  return {
    confirmed: true,
    ...(policy.excludeToolMemories ? { NOT: [{ key: { startsWith: "tool:" } }] } : {}),
  };
}

/** Check for a usable vector before sending any query text. Do not load all
 * the entries here: edits and withdrawals can land during the provider call. */
export async function entryQueryTarget(policy: RankingPolicy, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const target = await embeddingTarget(signal);
  if (!target) return null;
  const model = { ...target.model, revision: target.space.revision };
  const hasVectors = () => hasEntryVector(model, policy, signal);
  return await hasVectors() ? { model, hasVectors } : null;
}

async function hasEntryVector(ref: ModelRef, policy: RankingPolicy, signal?: AbortSignal) {
  const where = { ...entryScope(policy), embeddingModelProvider: ref.providerId, embeddingModelId: ref.modelId,
    embedding: { not: Prisma.AnyNull } };
  let after: string | undefined;
  for (;;) {
    signal?.throwIfAborted();
    const rows = await db.memory.findMany({
      where: { ...where, ...(after ? { id: { gt: after } } : {}) }, orderBy: { id: "asc" }, take: VECTOR_PROBE_BATCH,
      select: { id: true, embedding: true },
    });
    signal?.throwIfAborted();
    if (rows.some(row => entryVector(row.embedding))) return true;
    if (rows.length < VECTOR_PROBE_BATCH) return false;
    after = rows.at(-1)!.id;
  }
}

/** Score every confirmed entry. A mixed search passes the same query vector
 * used by document retrieval, or null when neither source needed one. */
export async function getEntrySearchCandidates(query: string, policy: RankingPolicy, signal?: AbortSignal,
  embedded?: Awaited<ReturnType<typeof embedTextWithModel>> | null) {
  signal?.throwIfAborted();
  const queryTokens = tokenizeQuery(query);
  if (embedded === undefined) {
    const target = await entryQueryTarget(policy, signal);
    if (target) embedded = await embedTextWithModel(query, signal, undefined, target);
  }
  signal?.throwIfAborted();
  const embedding = entryVector(embedded?.embedding);
  if (!queryTokens.length && !embedding) return { queryTokens, candidates: [], modelChanged: false };
  const candidates = await db.memory.findMany({ where: entryScope(policy), orderBy: [{ updatedAt: "desc" }, { id: "desc" }] });
  const modelChanged = !!embedded?.modelRef && !await embeddingModelSelected(embedded.modelRef, embedding?.length, embedded.revision);
  signal?.throwIfAborted();
  const now = Date.now();
  return {
    queryTokens,
    modelChanged,
    candidates: candidates.map(memory => {
      const match = memoryMatch(memory, queryTokens, modelChanged ? null : embedding, embedded?.modelRef);
      return { memory, match, relevance: relevance(memory, match, policy, now) };
    }),
  };
}
