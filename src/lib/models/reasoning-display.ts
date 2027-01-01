import type { ProviderMetadata } from "ai";

/** Adapters can label visible reasoning and hidden work independently.
 * Older SDK events can carry only native metadata. Never return its contents. */
export function reasoningDisplay(metadata: unknown) {
  const raw = metadata as ProviderMetadata | undefined;
  const display = raw?.riaDisplay;
  const label = display?.reasoning;
  let reasoning: "summary" | "full" | undefined = label === "summary" || label === "full" ? label : undefined;
  const encrypted = raw?.openai?.reasoningEncryptedContent;
  const redacted = raw?.anthropic?.redactedData;
  let hidden = display?.hidden === true || label === "hidden"
    || typeof encrypted === "string" && encrypted.length > 0
    || typeof redacted === "string" && redacted.length > 0;
  if (!reasoning && label !== "hidden" && (raw?.openai || raw?.anthropic)) reasoning = "summary";

  // A cumulative snapshot describes the entire response. A recorded label
  // for this particular block is more precise than the inferred one.
  const details = raw?.openrouter?.reasoning_details;
  const fromSnapshot = !reasoning && label !== "hidden" && Array.isArray(details) && details.length > 0;
  if (Array.isArray(details)) for (const detail of details) {
    const type = (detail as { type?: unknown } | null)?.type;
    if (type === "reasoning.encrypted") hidden = true;
    if (fromSnapshot && type === "reasoning.text") reasoning = "full";
    if (fromSnapshot && type === "reasoning.summary") reasoning ??= "summary";
  }
  return { reasoning, hidden, fromSnapshot };
}
