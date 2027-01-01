import { canBrowseCatalog } from "../../../electron/model-providers";
import { db } from "@/db";
import type { ModelCatalogSnapshot, Prisma } from "@prisma/client";
import { t } from "@/lib/locale";
import { libraryModes, type LibraryMode, type ProviderId } from "@/lib/models/preferences-schema";
import { CatalogFetchError, getModelProvider, listModelProviders, type CatalogFailureReason, type CatalogModel } from "@/lib/models/providers";
import { cachedGeneratorIds, catalogRevision, catalogRows, snapshotModels } from "./catalog-snapshot";
import { syncChatCatalog, syncImageCatalog, withModelSettingsLock } from "@/lib/models/preferences";
import { catalogAccess } from "./access";

export type { CatalogModel } from "@/lib/models/providers";

/**
 * One mode of one provider, as the interface sees it: the rows, when they were
 * read, whether what is on screen is live or the last good copy, and why a
 * refresh failed. A failure never clears a previously good cache — the user can
 * still browse, and the reason is shown instead of being swallowed.
 */
export type CatalogState = {
  providerId: ProviderId;
  mode: LibraryMode;
  models: CatalogModel[];
  fetchedAt: string | null;
  stale: boolean;
  source: "live" | "cache" | "empty";
  error: string | null;
  /** Distinguishes "temporarily unreachable" from "the stored credential was rejected". */
  failure: CatalogFailureReason | null;
  skipped: number;
  /** A live refresh corrected one or more saved models' capabilities. */
  libraryChanged?: boolean;
};

const failureReasons: CatalogFailureReason[] = ["http", "unauthorized", "timeout", "tooLarge", "empty", "notJson", "invalidShape", "emptyCatalog", "network"];
const catalogTimeoutMs = 12_000;
const cacheDurationMs = 24 * 60 * 60_000;
const failureCooldownMs = 30_000;
const inFlight = new Map<string, Promise<CatalogState>>();
// A first failure has no snapshot to annotate. The directory and settings
// routes share the latest attempt per category for this service lifetime.
type Failure = { revision: ReturnType<typeof catalogRevision>; at: number; state: CatalogFailureReason; message: string };
const failures = ((globalThis as { riaCatalogFailures?: Map<string, Failure> }).riaCatalogFailures ??= new Map());

const modeNames: Record<LibraryMode, string> = { chat: t("lib.models.catalogMode.chat"), image: t("lib.models.catalogMode.image"), embedding: t("lib.models.catalogMode.embedding") };

function manualRows(id: ProviderId, mode: LibraryMode) {
  return getModelProvider(id).manualModels?.(mode) ?? [];
}

function cacheKey(providerId: ProviderId, mode: LibraryMode) {
  return `${providerId}:${mode}`;
}

function currentFailure(providerId: ProviderId, mode: LibraryMode) {
  const last = failures.get(cacheKey(providerId, mode));
  return last && last.revision === catalogRevision(providerId) ? last : undefined;
}

function describeFailure(reason: CatalogFailureReason, providerName: string, mode: LibraryMode, detail?: string): string {
  const subject = `${providerName} ${modeNames[mode]}`;
  switch (reason) {
    case "http": return `${subject}${t("lib.models.catalogHttpStatus")} ${detail ?? ""}`.trim();
    case "unauthorized": return `${subject}${t("lib.models.catalogUnauthorized")}`;
    case "timeout": return `${subject}${t("lib.models.catalogTimeoutSuffix")}`;
    case "tooLarge": return `${subject}${t("lib.models.catalogResponseTooLarge")}`;
    case "empty": return `${subject}${t("lib.models.catalogResponseEmpty")}`;
    case "notJson": return `${subject}${t("lib.models.catalogNotJson")}`;
    case "invalidShape": return `${subject}${t("lib.models.catalogInvalidShape")}`;
    case "emptyCatalog": return `${subject}${detail ? `${t("lib.models.catalogInvalidRowsPrefix")}${detail}${t("lib.models.catalogInvalidRowsSuffix")}` : t("lib.models.catalogEmptySuffix")}`;
    case "network": return `${subject}${t("lib.models.catalogReadFailed")}`;
  }
}

async function cachedSnapshot(providerId: ProviderId, mode: LibraryMode) {
  const snapshot = await db.modelCatalogSnapshot.findUnique({ where: { providerId_mode: { providerId, mode } } });
  return parseSnapshot(snapshot);
}

async function parseSnapshot(snapshot?: ModelCatalogSnapshot | null) {
  if (!snapshot) return null;
  const rows = snapshotModels(snapshot);
  if (!rows) return null;
  const { providerId, mode } = snapshot;
  const needsOutputModes = providerId === "openrouter" && mode === "chat"
    && rows.some(row => !row || typeof row !== "object" || !("outputs" in row));
  // Older chat rows did not identify media generators. Cross-check the old
  // catalogs only when needed, even if refreshing the provider fails.
  const media = needsOutputModes ? await db.modelCatalogSnapshot.findMany({
    where: { providerId, mode: { in: ["image", "video"] } },
  }) : [];
  const models = catalogRows(snapshot, cachedGeneratorIds(media));
  const lastFailure = typeof snapshot.lastFailure === "string" && failureReasons.includes(snapshot.lastFailure as CatalogFailureReason)
    ? snapshot.lastFailure as CatalogFailureReason
    : null;
  return { models, fetchedAt: snapshot.fetchedAt, lastFailure, needsOutputModes };
}

async function refresh(providerId: ProviderId, mode: LibraryMode, { key, revision, old }: {
  key: string; revision: ReturnType<typeof catalogRevision>; old: Awaited<ReturnType<typeof cachedSnapshot>>;
}): Promise<CatalogState> {
  const provider = getModelProvider(providerId);
  const current = () => revision === catalogRevision(providerId);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), catalogTimeoutMs);
  const recordRefusal = catalogAccess(providerId);
  let catalog: Awaited<ReturnType<typeof provider.fetchCatalog>>;
  try {
    catalog = await provider.fetchCatalog(mode, controller.signal);
  } catch (error) {
    if (!current()) return readCachedCatalog(providerId, mode);
    if (error instanceof CatalogFetchError && error.rejectedKey) await recordRefusal();
    if (!current()) return readCachedCatalog(providerId, mode);
    const reason = error instanceof CatalogFetchError ? error.reason : "network";
    const message = describeFailure(reason, provider.displayName, mode, error instanceof CatalogFetchError ? error.detail : undefined);
    failures.set(key, { revision, at: Date.now(), state: reason, message });
    // The snapshot keeps its rows and gains the reason. Without this the page
    // would forget a rejected credential the moment it reloaded and report the
    // models as merely unlisted.
    if (old) {
      await db.modelCatalogSnapshot.update({ where: { providerId_mode: { providerId, mode } }, data: { lastFailure: reason, lastFailureAt: new Date() } });
    }
    return {
      providerId, mode,
      models: old?.models ?? manualRows(providerId, mode),
      fetchedAt: old?.fetchedAt.toISOString() ?? null,
      stale: Boolean(old),
      source: old ? "cache" : "empty",
      error: message,
      failure: reason,
      skipped: 0,
    };
  } finally { clearTimeout(timer); }

  if (!current()) return readCachedCatalog(providerId, mode);
  // A local settings or storage error must not mark the provider as offline.
  const { models, invalidRows, generators } = catalog;
  for (const model of models) {
    if (!model.priceInfo?.error) continue;
    const previous = old?.models.find(row => row.modelId === model.modelId)?.priceInfo;
    if (previous?.rates.length) {
      // Preserve a complete prior quote if this price refresh was incomplete.
      model.priceInfo = { ...previous, error: true };
    }
  }
  const fetchedAt = new Date();
  const stored = (revision ? { revision, rows: models } : models) as unknown as Prisma.InputJsonValue;
  const publish = (tx: Prisma.TransactionClient) => tx.modelCatalogSnapshot.upsert({
    where: { providerId_mode: { providerId, mode } },
    create: { providerId, mode, models: stored, fetchedAt, lastFailure: null, lastFailureAt: null },
    update: { models: stored, fetchedAt, lastFailure: null, lastFailureAt: null },
  });
  // A concurrent add must see the same classification as the library.
  let libraryChanged = false;
  if (mode === "chat" || mode === "image") {
    libraryChanged = await withModelSettingsLock(() => db.$transaction(async tx => {
      if (!current()) return false;
      const changed = mode === "chat" ? await syncChatCatalog(tx, providerId, models, generators)
        : await syncImageCatalog(tx, providerId, models);
      await publish(tx);
      return changed;
    }));
  } else await publish(db);
  if (!current()) return readCachedCatalog(providerId, mode);
  failures.delete(key);
  return { providerId, mode, models, fetchedAt: fetchedAt.toISOString(), stale: false, source: "live", error: null, failure: null, skipped: invalidRows, ...(libraryChanged ? { libraryChanged } : {}) };
}

/**
 * The snapshot on disk, without touching the network.
 *
 * Availability is computed on the settings page, and that page must not turn
 * into a proxy for a slow provider: a catalog that has never been read says
 * "not checked", not "delisted". Only the catalog endpoint fetches.
 */
export async function readCachedCatalog(providerId: ProviderId, mode: LibraryMode): Promise<CatalogState> {
  return cachedState(providerId, mode, await cachedSnapshot(providerId, mode));
}

function cachedState(providerId: ProviderId, mode: LibraryMode, snapshot: Awaited<ReturnType<typeof parseSnapshot>>): CatalogState {
  const age = snapshot ? Date.now() - snapshot.fetchedAt.getTime() : 0;
  const failed = !snapshot ? currentFailure(providerId, mode) : undefined;
  return {
    providerId, mode,
    models: snapshot?.models ?? manualRows(providerId, mode),
    fetchedAt: snapshot?.fetchedAt.toISOString() ?? null,
    // Stale here means "the snapshot is past its refresh window", not "a
    // refresh failed": this read made no attempt either way.
    stale: Boolean(snapshot) && age >= cacheDurationMs,
    source: snapshot ? "cache" : "empty",
    error: failed?.message ?? null,
    failure: snapshot?.lastFailure ?? failed?.state ?? null,
    skipped: 0,
  };
}

export async function readCachedCatalogs(): Promise<ProviderCatalogs> {
  // Opening settings should cost one read even with many registered providers.
  const providerIds = listModelProviders().map(provider => provider.id);
  const snapshots = await db.modelCatalogSnapshot.findMany({ where: {
    providerId: { in: [...providerIds] }, mode: { in: [...libraryModes] },
  } });
  const byKey = new Map(snapshots.map(row => [row.providerId + ":" + row.mode, row]));
  const result = await Promise.all(providerIds.map(async id => {
    const states = await Promise.all(libraryModes.map(async mode =>
      cachedState(id, mode, await parseSnapshot(byKey.get(cacheKey(id, mode))))));
    return [id, Object.fromEntries(states.map(state => [state.mode, state]))] as const;
  }));
  return Object.fromEntries(result) as ProviderCatalogs;
}

export async function getCatalog(providerId: ProviderId, mode: LibraryMode, force = false): Promise<CatalogState> {
  const provider = getModelProvider(providerId);
  // Never cache a provider's default catalog under an unsupported mode.
  if (!provider.offeredModes.includes(mode) || !canBrowseCatalog(providerId, provider.isConfigured())) {
    return { providerId, mode, models: [], fetchedAt: null, stale: false, source: "empty", error: null, failure: null, skipped: 0 };
  }
  const revision = catalogRevision(providerId);
  const key = cacheKey(providerId, mode);
  const old = await cachedSnapshot(providerId, mode);
  if (revision !== catalogRevision(providerId)) return readCachedCatalog(providerId, mode);
  const needsImageDetails = providerId === "openrouter" && mode === "image"
    && old?.models.some(model => !model.priceInfo || !model.imageConstraints);
  if (!force && old && !needsImageDetails && !old.needsOutputModes && Date.now() - old.fetchedAt.getTime() < cacheDurationMs) {
    // The snapshot remembers how the last refresh went, and that is still the
    // truth about this provider: reporting a rejected key as a current,
    // error-free catalog hides a credential the user has to fix, for as long as
    // the cached models stay inside the window.
    const providerName = provider.displayName;
    return {
      providerId, mode, models: old.models, fetchedAt: old.fetchedAt.toISOString(), stale: old.lastFailure !== null,
      source: "cache",
      error: old.lastFailure ? describeFailure(old.lastFailure, providerName, mode) : null,
      failure: old.lastFailure,
      skipped: 0,
    };
  }
  const failure = currentFailure(providerId, mode);
  if (!force && failure && Date.now() - failure.at < failureCooldownMs) {
    return { providerId, mode, models: old?.models ?? manualRows(providerId, mode), fetchedAt: old?.fetchedAt.toISOString() ?? null, stale: Boolean(old), source: old ? "cache" : "empty", error: failure.message, failure: failure.state, skipped: 0 };
  }
  const requestKey = key + ":" + (revision ?? "");
  const existing = inFlight.get(requestKey);
  if (existing) return existing;
  const operation = refresh(providerId, mode, { revision, key, old }).finally(() => inFlight.delete(requestKey));
  inFlight.set(requestKey, operation);
  return operation;
}

export type ProviderCatalogs = Record<ProviderId, Record<LibraryMode, CatalogState>>;

export async function getCatalogs(force = false, { providerId, mode }: { providerId?: ProviderId; mode?: LibraryMode } = {}) {
  const providers = providerId ? [getModelProvider(providerId)] : listModelProviders();
  const result = await Promise.all(providers.map(async provider => {
    // Keep explicit unsupported tabs empty without fetching another category.
    const modes = mode ? [mode] : provider.offeredModes;
    const states = await Promise.all(modes.map(value => getCatalog(provider.id, value, force)));
    return [provider.id, Object.fromEntries(states.map(state => [state.mode, state]))] as const;
  }));
  return Object.fromEntries(result);
}
