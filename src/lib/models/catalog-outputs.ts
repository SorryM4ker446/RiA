import { z } from "zod";
import type { LibraryMode } from "./preferences-schema";

/** Apply the same output rules to provider lists, cached rows and offline checks. */
export function supportsCatalogOutput(mode: LibraryMode, outputs: readonly string[]) {
  if (mode === "chat") return outputs.includes("text") && !outputs.includes("image") && !outputs.includes("video");
  if (mode === "embedding") return outputs.includes("embeddings") || outputs.includes("embedding");
  return outputs.includes(mode);
}

export function catalogModalities(values: readonly (string | { type: string })[]) {
  return values.map(value => (typeof value === "string" ? value : value.type).trim().toLowerCase());
}

// The offline checker runs without loading an SDK, credentials or the database.
// Keep the provider's alternative descriptions of one listing together here.
const modalities = z.array(z.union([z.string(), z.object({ type: z.string() })])).nullish();
export const openRouterCatalogFields = z.object({
  id: z.string().max(200).regex(/^[a-zA-Z0-9][\w.-]{0,99}\/[a-zA-Z0-9][\w.:+-]{0,159}$/),
  top_provider: z.object({
    context_length: z.number().int().positive().nullish(), max_completion_tokens: z.number().int().nonnegative().nullish(),
  }).nullish(),
  architecture: z.object({
    modality: z.string().optional(), input_modalities: z.array(z.string()).optional(), output_modalities: z.array(z.string()).optional(),
  }).nullish(),
  input_modalities: modalities,
  output_modalities: modalities,
});

function modalityDeclarations(...fields: z.infer<typeof modalities>[]) {
  return fields.flatMap(types => types ? [catalogModalities(types)] : []);
}

export function openRouterCatalogCapabilities(row: z.infer<typeof openRouterCatalogFields>, mode: LibraryMode) {
  const maxOutputTokens = row.top_provider?.max_completion_tokens;
  const modality = row.architecture?.modality?.split("->");
  const outputDeclarations = modalityDeclarations(row.architecture?.output_modalities, row.output_modalities, modality?.[1]?.split("+"));
  const outputs = [...new Set(outputDeclarations.flat())];
  const inputs = modalityDeclarations(row.architecture?.input_modalities, row.input_modalities,
    modality?.length === 2 && modality[0].trim() ? modality[0].split("+") : undefined);
  const imageInput = inputs.length ? inputs.every(types => types.includes("image")) : undefined;
  // A dedicated list can imply its output when omitted. Explicit declarations
  // (including empty lists) must agree. Vectors never generate a completion.
  const supported = (maxOutputTokens !== 0 || mode === "embedding") && (mode !== "chat" || outputDeclarations.length > 0)
    && outputDeclarations.every(types => supportsCatalogOutput(mode, types));
  return { maxOutputTokens, outputDeclarations, outputs, imageInput, supported };
}
