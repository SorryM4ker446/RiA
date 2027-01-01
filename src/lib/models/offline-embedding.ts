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
export function offlineEmbeddingModel() {
  if (process.env.DESKTOP_SMOKE_TEST === "1") return { providerId: "openrouter", modelId: "offline-smoke-hash-v1" } as const;
}

/**
 * Deterministic bag-of-words vector.
 *
 * Hashing is not an embedding model, but it keeps the two properties the smoke
 * assertions rely on: identical text always scores 1, and texts sharing words
 * score above texts that do not. Retrieval therefore still distinguishes a hit
 * from a miss, which a constant or random vector would destroy.
 */
export function offlineEmbedding(value: string): number[] {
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
