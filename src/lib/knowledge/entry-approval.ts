import { db } from "@/db";
import { ApiError } from "@/lib/server/api-error";
import { saveKnowledgeEntry, type EntryAccess } from "./entries";
import { saveKnowledgeEntryFields, type SaveKnowledgeEntryToolInput } from "./entry-input";

/**
 * Records which entry, if any, the call replaces. Runs when the call is made and again
 * when it is approved: if the entry's text changed in between, what the user approved is
 * no longer what would be replaced, so the call is marked stale and will not be saved.
 */
type EntryBinding = NonNullable<SaveKnowledgeEntryToolInput["binding"]>;
export async function bindEntryReplacement(input: unknown): Promise<SaveKnowledgeEntryToolInput & { binding: EntryBinding }> {
  const parsed = saveKnowledgeEntryFields.parse(input);
  const existing = await db.memory.findUnique({ where: { key: parsed.key } });
  const replaces = existing && existing.value !== parsed.value ? { id: existing.id, value: existing.value } : null;
  const previous = parsed.binding;
  const stale = previous && (previous.stale || previous.replaces?.id !== replaces?.id || previous.replaces?.value !== replaces?.value);
  const binding: EntryBinding = stale ? { ...previous, stale: true } : { replaces };
  Object.assign(input as object, { ...parsed, binding });
  return { ...parsed, binding };
}

/**
 * Saves an approved call: replacing the entry the user saw, or adding a new one. A run the
 * user starts directly is its own approval, so it is bound when it runs.
 */
export async function saveApprovedEntry(input: SaveKnowledgeEntryToolInput, trigger: "manual" | "auto",
  access?: EntryAccess) {
  const { key, value, binding } = trigger === "manual" && !input.binding ? await bindEntryReplacement({ ...input }) : saveKnowledgeEntryFields.parse(input);
  if (!binding) throw new ApiError({ code: "CONFLICT", message: "This entry was not prepared for approval; propose it again." });
  if (binding.stale) throw new ApiError({ code: "CONFLICT", message: `The entry "${key}" changed after this was proposed, so nothing was saved. Search for it again and propose the change anew.` });
  // A call that replaces nothing adds an entry; one with the same key created meanwhile is kept beside it.
  return binding.replaces
    ? saveKnowledgeEntry({ key, value, score: 0.9, onConflict: "replace", expected: binding.replaces }, access)
    : saveKnowledgeEntry({ key, value, score: 0.9, onConflict: "keep-both" }, access);
}
