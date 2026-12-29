import { readFileSync, statSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { openRouterCatalogCapabilities, openRouterCatalogFields } from "../src/lib/models/catalog-outputs.ts";
import {
  OPENROUTER_MODELS, OPENROUTER_IMAGE_MODELS,
  DEFAULT_MODEL, DEFAULT_IMAGE_MODEL, MODEL_CATALOG_REVISION,
} from "../src/config/model.ts";

export const catalogGroups = [
  { mode: "chat", output: "text", models: OPENROUTER_MODELS, defaultId: DEFAULT_MODEL },
  { mode: "image", output: "image", models: OPENROUTER_IMAGE_MODELS, defaultId: DEFAULT_IMAGE_MODEL },
];
const modelSchema = z.strictObject({
  id: openRouterCatalogFields.shape.id,
  label: z.string().trim().min(1), description: z.string().trim().min(1), supportsImageInput: z.boolean(),
});

export function checkCatalog(groups = catalogGroups) {
  z.iso.date().parse(MODEL_CATALOG_REVISION);
  for (const group of groups) {
    const models = z.array(modelSchema).min(1).parse(group.models);
    if (new Set(models.map((model) => model.id)).size !== models.length) throw new Error(`Duplicate ${group.mode} model ID`);
    if (!models.some((model) => model.id === group.defaultId)) throw new Error(`Missing ${group.mode} default model`);
  }
}

export function compareCatalogSnapshot(snapshot, groups = catalogGroups) {
  const parsed = z.object({ data: z.array(z.unknown()).max(20_000) }).parse(snapshot);
  const available = Map.groupBy(parsed.data, model => model?.id);
  return groups.flatMap((group) => group.models.flatMap((model) => {
    const rows = available.get(model.id);
    const declared = rows?.flatMap(row => {
      const entry = openRouterCatalogFields.safeParse(row);
      if (!entry.success) return [];
      const capabilities = openRouterCatalogCapabilities(entry.data, group.mode);
      // A saved list can mix modes. Its endpoint cannot establish an omitted output.
      return capabilities.outputDeclarations.length || capabilities.maxOutputTokens === 0 ? [capabilities] : [];
    }) ?? [];
    const conflict = group.mode === "chat" && declared.some(row => row.outputs.includes("video"));
    const listing = !conflict && declared.find(row => row.supported);
    const reason = !rows ? "missing-from-snapshot" : !declared.length ? "capabilities-unavailable"
      : !listing ? "output-capability-changed"
        : listing.imageInput === undefined ? "capabilities-unavailable"
          : listing.imageInput !== model.supportsImageInput ? "image-input-capability-changed" : null;
    return reason ? [{ mode: group.mode, id: model.id, reason }] : [];
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    if (args.length && (args.length !== 2 || args[0] !== "--snapshot")) throw new Error("Usage: npm run models:check -- [--snapshot path-to-models.json]");
    checkCatalog();
    console.log(`Model catalog ${MODEL_CATALOG_REVISION}: local structure and explicit defaults are valid.`);
    if (args.length) {
      if (statSync(args[1]).size > 16 * 1024 * 1024) throw new Error("Model snapshot exceeds 16 MiB");
      const issues = compareCatalogSnapshot(JSON.parse(readFileSync(args[1], "utf8")));
      console.log(JSON.stringify({ reviewRequired: issues }, null, 2));
      if (issues.length) process.exitCode = 1;
    } else console.log("Provider availability was not checked. Supply a saved provider snapshot for comparison.");
  } catch (error) {
    console.error(error instanceof z.ZodError || error instanceof SyntaxError ? "Invalid model catalog or snapshot schema" : error.message);
    process.exitCode = 1;
  }
}
