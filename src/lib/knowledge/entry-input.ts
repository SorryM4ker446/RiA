import { z } from "zod";

const replacedEntrySchema = z.strictObject({ id: z.string(), value: z.string() });

export const saveKnowledgeEntryFields = z.strictObject({
  key: z.string().trim().min(1).max(200).describe("A short title for the entry. Saving under the exact key of an existing entry, as searchKnowledge shows it, replaces that entry's text."),
  value: z.string().trim().min(1).max(4000).describe("The fact itself, in the user's own words."),
  /**
   * Worked out by the server when the model makes the call, never supplied by the model:
   * the entry this call would replace, as the user is shown it before approving.
   */
  binding: z.strictObject({ replaces: replacedEntrySchema.nullable(), stale: z.boolean().optional() }).optional(),
});
export type SaveKnowledgeEntryToolInput = z.infer<typeof saveKnowledgeEntryFields>;
/** What the model is shown and may send: everything but the binding. */
export const saveKnowledgeEntryModelFields = saveKnowledgeEntryFields.omit({ binding: true });
