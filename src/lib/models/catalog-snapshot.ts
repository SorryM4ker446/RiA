import { createHash, createHmac, randomBytes } from "node:crypto";
import { z } from "zod";
import { credentialRevisionEnv, isGatewayId, modelProviders, type ProviderId } from "../../../electron/model-providers";
import { configuredGateways } from "./providers/gateway";
import { DEEPSEEK_BASE_URL, deepSeekBaseURL } from "./providers/deepseek-chat";
import { catalogPriceInfoSchema } from "./catalog-prices";
import { catalogModalities, supportsCatalogOutput } from "./catalog-outputs";
import { libraryModes, modelLibraryItemSchema, modelRefKey, providerIdSchema, type LibraryMode, type ModelRef } from "./preferences-schema";
import type { CatalogModel } from "./providers/types";

type Snapshot = { mode: string; providerId: string; models: unknown };

// Browser development has no OS credential record. Keep its account
// evidence local to this service lifetime, including across route bundles.
const runtime = globalThis as typeof globalThis & { riaCatalogSalt?: Buffer };

// Preserve existing default-address records. A proxy can serve a different
// directory and enforce different permissions, even without an account.
function deepSeekRevision(revision?: string) {
  const address = deepSeekBaseURL();
  return address === DEEPSEEK_BASE_URL ? revision
    : createHash("sha256").update(JSON.stringify([address, revision])).digest("hex");
}

export function credentialRevision(id: ProviderId): string | null {
  const gateway = isGatewayId(id) && configuredGateways().get(id);
  const key = isGatewayId(id) ? gateway && gateway.apiKey : process.env[modelProviders[id].apiKeyEnv]?.trim();
  if (!key) return null;
  const revision = process.env[credentialRevisionEnv(id)];
  const target = gateway ? [id, gateway.protocol, gateway.baseURL] : [id];
  const account = process.env.APP_RUNTIME === "desktop" && revision ? revision
    : createHmac("sha256", runtime.riaCatalogSalt ??= randomBytes(32)).update(JSON.stringify(target)).update(key).digest("hex");
  return id === "deepseek" ? deepSeekRevision(account) ?? null : account;
}

export function catalogRevision(id: ProviderId) {
  // Gateway rows include manually configured models and tested capabilities,
  // so their directory also changes on edits that keep the credential.
  if (isGatewayId(id)) return configuredGateways().get(id)?.revision ?? null;
  return credentialRevision(id) ?? (id === "deepseek" ? deepSeekRevision() : "accountCatalog" in modelProviders[id] ? null : undefined);
}

/** One revision covers the entire directory, including its last failure. */
export function snapshotModels(snapshot: Snapshot) {
  const id = providerIdSchema.safeParse(snapshot.providerId);
  if (!id.success) return null;
  const revision = catalogRevision(id.data);
  const stored = snapshot.models as { revision?: unknown; rows?: unknown } | null;
  const rows = revision === undefined ? snapshot.models : revision && stored?.revision === revision ? stored.rows : null;
  return Array.isArray(rows) ? rows : null;
}

/** A pre-upgrade public listing may identify a historical video entry.
 * Keep that evidence out of the current account's catalog and failures. */
function historicalRows(snapshot: Snapshot) {
  if (Array.isArray(snapshot.models) && (snapshot.providerId === "openrouter"
    || (snapshot.providerId === "deepseek" && deepSeekBaseURL() === DEEPSEEK_BASE_URL))) return snapshot.models;
  return snapshotModels(snapshot);
}

// Catalog snapshots predate both the output metadata and the current list of
// modes. The same rows drive offline browsing and adding a model by id.
const storedModel = z.object({
  ...modelLibraryItemSchema.omit({ addedAt: true, lastSeenAt: true }).shape,
  modes: z.array(z.enum([...libraryModes, "video"])),
  outputs: z.array(z.string()).optional(),
  unlisted: z.literal(true).optional(),
  providerSearch: z.boolean().default(false),
  providerSupportsImageInput: z.boolean().optional(),
  toolsUnspecified: z.boolean().optional(),
  priceInfo: catalogPriceInfoSchema.optional(),
});

/** A legacy media listing rules out an unclassified chat row from the same provider. */
export function cachedGeneratorIds(snapshots: Snapshot[]) {
  const ids = new Set<string>();
  for (const snapshot of snapshots) {
    if (snapshot.mode !== "image" && snapshot.mode !== "video") continue;
    const rows = snapshot.mode === "video" ? historicalRows(snapshot) : snapshotModels(snapshot);
    for (const row of rows ?? []) {
      if (row?.providerId !== snapshot.providerId || typeof row.modelId !== "string") continue;
      if (snapshot.mode === "image" && row.outputs !== undefined) {
        const parsed = storedModel.safeParse(row);
        if (!parsed.success || !catalogModalities(parsed.data.outputs ?? []).some(output => output === "image" || output === "video")) continue;
      }
      ids.add(row.modelId);
    }
  }
  return ids;
}

function textOnly(row: { outputs?: string[] }) {
  return row.outputs?.length && catalogModalities(row.outputs).every(output => output === "text");
}

/** A video listing needs independent text-only evidence before its chat mode can survive. */
export function legacyChatListings(
  snapshots: Snapshot[],
  chat: (ModelRef & { modes: readonly string[] })[],
  videoIds: ReadonlyMap<string, ReadonlySet<string>>,
  fresh: CatalogModel[] = [],
) {
  const saved = new Map(chat.map(item => [modelRefKey(item), item]));
  const mixed = new Set(chat.filter(item => item.modes.includes("video") || videoIds.get(item.providerId)?.has(item.modelId)).map(modelRefKey));
  const listings = new Map<string, { supportsImageInput: boolean } | null>([...mixed].map(key => [key, null]));
  const rejected = new Set<string>();
  const imageOutputs = new Set<string>();
  const chatOutputs = new Set<string>();
  for (const snapshot of snapshots) {
    if (snapshot.mode !== "chat") continue;
    for (const row of historicalRows(snapshot) ?? []) {
      if (row?.providerId !== snapshot.providerId || typeof row.modelId !== "string") continue;
      const key = modelRefKey(row);
      const item = saved.get(key);
      if (!item || rejected.has(key)) continue;
      const parsed = storedModel.safeParse(row);
      const listing = parsed.success && parsed.data.modes.includes("chat") ? parsed.data : undefined;
      const outputs = parsed.success && parsed.data.outputs ? catalogModalities(parsed.data.outputs) : [];
      if (outputs.includes("image")) imageOutputs.add(key);
      if (listing && (mixed.has(key) ? textOnly(listing) : supportsCatalogOutput("chat", outputs))) {
        chatOutputs.add(key);
        if (mixed.has(key) || item.modes.includes("image")) {
          listings.set(key, { supportsImageInput: listing.supportsImageInput || listings.get(key)?.supportsImageInput === true });
        }
      } else if (mixed.has(key) || outputs.includes("video")) {
        // A conflicting duplicate must disqualify the id in either order.
        rejected.add(key);
        listings.set(key, null);
      }
    }
  }
  // As in the live catalog, an independent text response can coexist with
  // an image generator under one ID. Row order does not affect eligibility.
  for (const key of imageOutputs) if (!chatOutputs.has(key)) listings.set(key, null);
  // A refresh can itself cause the first settings read. Use its confirmed
  // text rows too, without erasing prior evidence for models it omits.
  for (const row of fresh) {
    const key = modelRefKey(row);
    if (listings.has(key) && textOnly(row)) listings.set(key, { supportsImageInput: row.supportsImageInput });
  }
  return listings;
}

export function catalogRows(snapshot: Snapshot, generators: ReadonlySet<string>, modelId?: string): CatalogModel[] {
  const models = snapshotModels(snapshot);
  if (!models || !libraryModes.some(mode => mode === snapshot.mode)) return [];
  const videoOutputs = new Set<string>();
  const rows = models.flatMap(value => {
    if (modelId && value?.modelId !== modelId) return [];
    const parsed = storedModel.safeParse(value);
    if (!parsed.success || parsed.data.providerId !== snapshot.providerId) return [];
    const row = parsed.data;
    const outputs = row.outputs && catalogModalities(row.outputs);
    if (snapshot.mode === "chat" && outputs?.includes("video")) videoOutputs.add(row.modelId);
    const modes = row.modes.filter((mode): mode is LibraryMode => {
      if (mode === "video") return false;
      if (outputs) return supportsCatalogOutput(mode, outputs);
      return mode !== "chat" || (!generators.has(row.modelId) && !row.modes.includes("image") && !row.modes.includes("video"));
    });
    if (!modes.some(mode => mode === snapshot.mode)) return [];
    return [{
      ...row, modes,
      contextLength: row.contextLength ?? null,
      endpointImageInput: row.endpointImageInput ?? null,
    }];
  });
  // Only contradictory rows in this chat response override an explicit text listing.
  return videoOutputs.size ? rows.filter(row => !videoOutputs.has(row.modelId)) : rows;
}
