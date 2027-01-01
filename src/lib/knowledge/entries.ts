import { db } from "@/db";
import { checkedWrite, type WriteAccess } from "@/db/checked-write";
import { embedEntry, entryEmbeddingFields, withoutNewEmbedding } from "./entry-embedding";
import { getEntrySearchCandidates, LOOKUP_ENTRY_POLICY, rankByScore } from "@/lib/knowledge/entry-retrieval";
import { recordWorkspaceEvent } from "@/lib/activity/events";
import { ApiError } from "@/lib/server/api-error";

export type SaveEntryInput = {
  key: string;
  value: string;
  score?: number;
  /**
   * Who is writing this. The assistant's own inferences are stored as
   * unconfirmed candidates: they are visible and editable, but they do not
   * enter the model's context until the user accepts them.
   */
  source?: "manual" | "assistant";
  /**
   * What happens when the key already holds different text. Editing a memory
   * replaces it; a new fact saved from a conversation keeps both, under a
   * numbered key, so it cannot silently overwrite an unrelated memory.
   */
  onConflict?: "replace" | "keep-both";
  /** The entry a replacement was approved against: it must still be there with this text. */
  expected?: { id: string; value: string };
};

export type GetRelevantEntriesInput = {
  query: string;
  limit?: number;
  signal?: AbortSignal;
};

export type EntryAccess = WriteAccess & { beforeSubmit?: () => Promise<void> };

export async function saveKnowledgeEntry(input: SaveEntryInput, access?: EntryAccess) {
  const normalizedKey = input.key.trim();
  const normalizedValue = input.value.trim();

  if (!normalizedKey || !normalizedValue) {
    throw new Error("key and value are required");
  }

  // Best-effort embedding; falls back to null (keyword-only retrieval) on failure.
  const embedded = await embedEntry(normalizedKey, normalizedValue, access);

  const source = input.source ?? "manual";
  const confirmed = source === "manual";

  // An inference the user never saw does not take the place of something they
  // accepted. Left alone, the update would replace the confirmed text with the
  // assistant's, relabel it as inferred, and leave it confirmed — so the
  // rejected candidate would keep entering the model's context in place of the
  // memory the user agreed to.
  return checkedWrite(access, async tx => {
    let key = normalizedKey;
    let existing = await tx.memory.findUnique({ where: { key } });
    if (input.expected && (existing?.id !== input.expected.id || existing.value !== input.expected.value)) {
      throw new ApiError({ code: "CONFLICT", message: `The entry "${key}" changed after this was proposed, so nothing was saved. Search for it again and propose the change anew.` });
    }
    if (input.onConflict === "keep-both" && existing && existing.value !== normalizedValue) {
      for (let suffix = 2; existing && existing.value !== normalizedValue; suffix++) {
        access?.signal?.throwIfAborted();
        key = `${normalizedKey} (${suffix})`;
        existing = await tx.memory.findUnique({ where: { key } });
      }
    }
    const fields = !confirmed && existing?.confirmed ? {} : await entryEmbeddingFields(tx, existing, normalizedValue, embedded);
    return { key, existing, fields };
  }, async (tx, { key, existing, fields: prepared }) => {
    if (!confirmed && existing?.confirmed) return existing;
    // The permission check can await other work after the fields were prepared.
    const fields = embedded.connectionCurrent?.() === false ? withoutNewEmbedding(existing, normalizedValue) : prepared;
    const saved = await tx.memory.upsert({
      where: { key },
      update: {
        value: normalizedValue,
        source,
        // Writing an entry by hand is also how a candidate gets accepted, so an
        // edit does not silently leave it waiting.
        confirmed: confirmed ? true : undefined,
        ...(input.score !== undefined ? { score: input.score } : {}),
        ...fields,
      },
      create: {
        key,
        value: normalizedValue,
        score: input.score ?? 0.5,
        source,
        confirmed,
        ...fields,
      },
    });
    if (confirmed && !existing?.confirmed) await recordWorkspaceEvent(tx, { kind: "memory.confirmed", entityId: saved.id, label: saved.key });
    return saved;
  });
}

export async function getRelevantEntries(input: GetRelevantEntriesInput) {
  const query = input.query.trim();
  if (!query) return [];
  if (input.signal?.aborted) return [];

  const limit = input.limit ?? 5;
  const { candidates } = await getEntrySearchCandidates(query, LOOKUP_ENTRY_POLICY, input.signal);
  input.signal?.throwIfAborted();
  const used = rankByScore(candidates, (item) => item.relevance, limit).map(({ memory }) => ({
    id: memory.id, key: memory.key, value: memory.value, score: memory.score, updatedAt: memory.updatedAt,
  }));
  // Recorded so the interface can say which memories actually did something,
  // instead of a user having to guess whether an entry is still relevant.
  if (used.length > 0) {
    await db.memory.updateMany({ where: { id: { in: used.map((entry) => entry.id) } }, data: { lastUsedAt: new Date() } }).catch(() => {
      // Bookkeeping must never be the reason a turn fails.
    });
  }
  return used;
}
