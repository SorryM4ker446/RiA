import type { SharedV3ProviderOptions } from "@ai-sdk/provider";
import { readTextPhase } from "@/lib/models/reasoning-replay";

export type DisplayPhase = "commentary" | "final_answer";

/** Read an authenticated Responses item or its public projection. A bare
 * provider phase has no meaning outside the adapter that decoded it. */
export function readDisplayPhase(metadata?: SharedV3ProviderOptions): DisplayPhase | undefined {
  const phase = metadata?.riaDisplay?.phase;
  return readTextPhase(metadata)?.phase ?? (phase === "commentary" || phase === "final_answer" ? phase : undefined);
}

export function displayTextMetadata(metadata?: SharedV3ProviderOptions): SharedV3ProviderOptions | undefined {
  const phase = readDisplayPhase(metadata);
  if (phase) return { riaDisplay: { phase } };
}
