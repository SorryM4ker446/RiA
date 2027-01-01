import { z } from "zod";
import { reasoningReplaySchema, textPhaseSchema } from "@/lib/models/reasoning-replay";

/** Only this public subset crosses the display boundary in either direction.
 * Native replay data comes from the saved record for the matching message. */
const displayStep = z.object({
  reasoning: z.string().optional(), text: z.string().optional(), calls: z.array(z.string()),
});
export const displaySteps = z.array(displayStep);

const persistedStep = displayStep.extend({
  // Only interleaved output needs an explicit order. A number is the
  // exclusive end of one text part in the step's untrimmed text.
  order: z.array(z.union([z.int().positive(), z.literal("reasoning"), z.literal("call")])).optional().catch(undefined),
  // Multiple Responses messages can share one tool step. Keep their ranges
  // in the existing step text, including any whitespace between items.
  textPhases: z.array(textPhaseSchema.extend({ start: z.int().nonnegative(), end: z.int().positive() })).optional().catch(undefined),
  reasoningParts: z.array(z.object({ text: z.string(), replay: reasoningReplaySchema.optional() })).optional().catch(undefined),
  toolReasoning: z.array(z.object({ id: z.string(), replay: reasoningReplaySchema })).optional().catch(undefined),
});
export const persistedSteps = z.array(persistedStep);
export type PersistedStep = z.infer<typeof persistedStep>;
