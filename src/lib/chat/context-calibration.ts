import type { UIMessage } from "ai";
import { MIN_CALIBRATION } from "@/lib/models/context-budget";
import { contextCalibration } from "@/lib/models/context-calibration";
import type { ModelRef } from "@/lib/models/preferences-schema";
import { conversationRatio } from "./context-report";

/** The conversation's most recent measurement for this model best reflects
 * its language and content. Fall back to the model's samples otherwise. */
export async function conversationCalibration(ref: ModelRef, messages: UIMessage[]): Promise<number> {
  const ratio = conversationRatio(messages, `${ref.providerId}/${ref.modelId}`);
  return ratio === null ? contextCalibration(ref) : Math.max(MIN_CALIBRATION, ratio);
}
