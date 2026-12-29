import { z } from "zod";
import { activeModelMode, modelModes, modelRefSchema } from "@/lib/models/preferences-schema";

export const chatModelPreferencesSchema = z.strictObject({
  modelMode: z.enum(modelModes),
  selectedChatModel: modelRefSchema.nullable(),
  selectedImageModel: modelRefSchema.nullable(),
});

export type ChatModelPreferences = z.infer<typeof chatModelPreferencesSchema>;

// Older conversations may have just a chat model recovered from their last
// answer. Keep missing fields absent so a workspace default can still apply.
export const storedChatModelPreferencesSchema = chatModelPreferencesSchema.extend({
  modelMode: z.enum([...modelModes, "video"]),
  selectedVideoModel: modelRefSchema.nullable(),
}).partial().transform(({ selectedVideoModel: _video, modelMode, ...selections }): Partial<ChatModelPreferences> =>
  modelMode === undefined ? selections : { ...selections, modelMode: activeModelMode(modelMode) });

export function readChatModelPreferences(value: unknown): Partial<ChatModelPreferences> | null {
  return storedChatModelPreferencesSchema.safeParse(value).data ?? null;
}
