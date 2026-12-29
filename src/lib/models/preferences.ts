import { Prisma, type PrismaClient } from "@prisma/client";
import { db } from "@/db";
import { ApiError } from "@/lib/server/api-error";
import { t } from "@/lib/locale";
import { imageModelUnavailable } from "@/lib/media/limits";
import { getModelProvider, type CatalogGenerator, type CatalogModel } from "@/lib/models/providers";
import { cachedGeneratorIds, catalogRows, legacyChatListings } from "./catalog-snapshot";
import { mergePreferenceChanges, preferencePatch } from "./preference-edits";
import {
  DEFAULT_IMAGE_REQUESTS_PER_MINUTE,
  defaultModelPreferences,
  modelModes,
  libraryModel,
  modelLibraryItemSchema,
  modelRefKey,
  preferencesSchema,
  storedModelPreferencesSchema,
  upgradeStoredModelPreferences,
  type GenerationMode,
  type LibraryMode,
  type ModelLibraryItem,
  type ModelPreferences,
  type ModelRef,
  type ProviderId,
} from "@/lib/models/preferences-schema";

export const PREFERENCE_ROW_ID = "local";
// This describes queues still in this installation's chat storage, not a
// model setting. A preferences save or a portable export must not copy it.
export const INHERITED_QUEUE_REVIEW_ID = "local.reviewInheritedChatQueue";

type PreferenceTx = PrismaClient | Prisma.TransactionClient;
type ModelSettingsLock = {
  tail: Promise<void>;
  activeLeases: Map<string, number>;
  leaseWaiters: Map<string, Set<() => void>>;
  removingModels: Set<string>;
};
const globalState = globalThis as typeof globalThis & { __riaModelSettingsLock?: Partial<ModelSettingsLock> };
const settingsLock = (globalState.__riaModelSettingsLock ??= { tail: Promise.resolve() }) as ModelSettingsLock;
settingsLock.activeLeases ??= new Map();
settingsLock.leaseWaiters ??= new Map();
settingsLock.removingModels ??= new Set();

export async function withModelSettingsLock<T>(operation: () => Promise<T>): Promise<T> {
  const previous = settingsLock.tail;
  let releaseNext!: () => void;
  settingsLock.tail = new Promise<void>(resolve => { releaseNext = resolve; });
  await previous;
  try { return await operation(); }
  finally { releaseNext(); }
}

function notifyLeaseWaiters(key: string) {
  if ((settingsLock.activeLeases.get(key) ?? 0) > 0) return;
  const waiters = settingsLock.leaseWaiters.get(key);
  settingsLock.leaseWaiters.delete(key);
  for (const resolve of waiters ?? []) resolve();
}

function incrementLease(key: string) {
  settingsLock.activeLeases.set(key, (settingsLock.activeLeases.get(key) ?? 0) + 1);
}

function decrementLease(key: string) {
  const next = (settingsLock.activeLeases.get(key) ?? 0) - 1;
  if (next > 0) settingsLock.activeLeases.set(key, next);
  else settingsLock.activeLeases.delete(key);
  notifyLeaseWaiters(key);
}

async function releaseModelLease(key: string) {
  await withModelSettingsLock(async () => { decrementLease(key); });
}

async function waitForModelLeases(key: string) {
  let waiter: Promise<void> | undefined;
  await withModelSettingsLock(async () => {
    if ((settingsLock.activeLeases.get(key) ?? 0) === 0) return;
    waiter = new Promise<void>(resolve => {
      const waiters = settingsLock.leaseWaiters.get(key) ?? new Set<() => void>();
      waiters.add(resolve);
      settingsLock.leaseWaiters.set(key, waiters);
    });
  });
  await waiter;
}

/**
 * Authorize a provider call at the same settings boundary as model mutations.
 * The lease is acquired under the same lock as removal. A removal that starts
 * after acquisition waits for its release before changing membership.
 * The lease remains until that operation settles; model removal waits for the
 * active call, but it does not cancel or interrupt the provider request.
 *
 * The lease is keyed by provider and model together, so removing one provider's
 * entry never waits on — or is blocked by — an unrelated model with the same id.
 */
export async function withModelLease<T>(mode: LibraryMode, ref: ModelRef, operation: (model: ModelLibraryItem) => PromiseLike<T> | T): Promise<T> {
  const lease = await acquireModelLease(mode, ref);
  try { return await operation(lease.model); }
  finally { await lease.release(); }
}

/** The consumer owns this lease until its provider stream terminates. */
export async function acquireModelLease(mode: LibraryMode, ref: ModelRef) {
  const key = modelRefKey(ref);
  const model = await withModelSettingsLock(async () => {
    if (settingsLock.removingModels.has(key)) {
      throw new ApiError({ code: "CONFIGURATION_ERROR", message: `${t("lib.models.modelWord")} ${ref.modelId} ${t("lib.models.removingSuffix")}` });
    }
    const settings = await getModelPreferences();
    const model = libraryModel(settings, mode, ref);
    if (!model) throw new ApiError({ code: "CONFIGURATION_ERROR", message: `${t("lib.models.modelWord")} ${ref.modelId} ${t("lib.models.notInLibrary")}${mode}${t("lib.models.notInLibraryHint")}` });
    incrementLease(key);
    return model;
  });
  let release: Promise<void> | undefined;
  return { model, release: () => release ??= releaseModelLease(key) };
}

async function persist(tx: PreferenceTx, settings: ModelPreferences) {
  // Default-valued optional settings can be omitted from the stored document.
  const { auxiliary, callLimits, ...rest } = settings;
  const { imageRequestsPerMinute, ...otherCallLimits } = callLimits;
  const stored: Prisma.InputJsonValue = {
    ...rest,
    ...(auxiliary ? { auxiliary } : {}),
    callLimits: imageRequestsPerMinute === DEFAULT_IMAGE_REQUESTS_PER_MINUTE ? otherCallLimits : callLimits,
  };
  await tx.workspacePreference.upsert({
    where: { id: PREFERENCE_ROW_ID },
    create: { id: PREFERENCE_ROW_ID, settings: stored },
    update: { settings: stored },
  });
}

async function applyCachedImageConstraints(tx: PreferenceTx, items: ModelLibraryItem[]) {
  const images = items.filter(item => item.modes.includes("image"));
  if (!images.length) return;
  const snapshots = await tx.modelCatalogSnapshot.findMany({
    where: { mode: "image", providerId: { in: [...new Set(images.map(item => item.providerId))] } },
  });
  const limits = new Map(snapshots.flatMap(snapshot => catalogRows(snapshot, new Set()).map(row =>
    [modelRefKey(row), row.imageConstraints] as const)));
  for (const item of images) {
    const constraints = limits.get(modelRefKey(item));
    if (constraints) item.imageConstraints = constraints;
  }
}

export async function readPreferences(tx: PreferenceTx, freshChat?: CatalogModel[]): Promise<ModelPreferences> {
  const record = await tx.workspacePreference.findUnique({ where: { id: PREFERENCE_ROW_ID } });
  if (!record) return defaultModelPreferences();
  const legacy = storedModelPreferencesSchema.safeParse(record.settings);
  if (!legacy.success) throw new ApiError({ code: "CONFIGURATION_ERROR", message: t("lib.models.invalidSettings") });
  if (legacy.data.version === 4) return legacy.data;
  // A plain read may have raced a save or another upgrade. Read the row
  // again inside the transaction that will publish the upgraded document.
  if (tx === db) return db.$transaction(inner => readPreferences(inner, freshChat));
  const snapshots = (mode: "video" | "chat", rows: ModelRef[]) => rows.length ? tx.modelCatalogSnapshot.findMany({
    where: { mode, providerId: { in: [...new Set(rows.map(item => item.providerId))] } },
    select: { providerId: true, mode: true, models: true },
  }) : [];
  const chat = legacy.data.version === 1 ? [] : legacy.data.library.filter(item => item.modes.includes("chat"));
  // A model may have been added as chat before its video catalog was cached.
  const video = await snapshots("video", chat.filter(item => !item.modes.includes("video")));
  const videoIds = new Map(video.map(snapshot => [snapshot.providerId, cachedGeneratorIds([snapshot])] as const));
  const listings = legacyChatListings(await snapshots("chat", chat), chat, videoIds, freshChat);
  let upgraded: ModelPreferences;
  try { upgraded = upgradeStoredModelPreferences(legacy.data, process.env.EMBEDDING_MODEL_ID?.trim(), listings); }
  catch { throw new ApiError({ code: "CONFIGURATION_ERROR", message: t("lib.models.invalidSettings") }); }
  await applyCachedImageConstraints(tx, upgraded.library);
  if (legacy.data.defaultMode === "video") {
    await tx.workspacePreference.upsert({
      where: { id: INHERITED_QUEUE_REVIEW_ID },
      create: { id: INHERITED_QUEUE_REVIEW_ID, settings: true }, update: { settings: true },
    });
  }
  await persist(tx, upgraded);
  return upgraded;
}

export async function getModelPreferences(): Promise<ModelPreferences> { return readPreferences(db); }

export async function saveModelPreferences(value: unknown) {
  return (await writeModelPreferences(value, "replace")).data;
}

export async function writeModelPreferences(value: unknown, mode: "replace" | "patch") {
  const parsed = mode === "patch" ? preferencePatch.parse(value) : preferencesSchema.parse(value);
  return withModelSettingsLock(() => db.$transaction(async tx => {
    const current = await readPreferences(tx);
    const edited = "changes" in parsed ? mergePreferenceChanges(current, parsed.changes) : parsed;
    if (!edited) throw new ApiError({ code: "CONFLICT", message: t("lib.models.settingsConflict"), details: { settingsConflict: true } });
    const library = current.library;
    const legacyCandidates = current.legacyCandidates.filter(candidate => !libraryModel(current, candidate.mode, candidate.ref));
    const settings = preferencesSchema.parse({ ...edited, library, legacyCandidates });
    await persist(tx, settings);
    const index = !!settings.embedding && (!current.embedding || modelRefKey(current.embedding) !== modelRefKey(settings.embedding));
    return { data: settings, index };
  }));
}

export async function preferredModel(mode: GenerationMode, supplied?: ModelRef | null): Promise<ModelRef> {
  return preferredModelFrom(await getModelPreferences(), mode, supplied);
}

export function preferredModelFrom(settings: ModelPreferences, mode: GenerationMode, supplied?: ModelRef | null): ModelRef {
  const ref = supplied ?? settings[mode].model;
  if (!ref) throw new ApiError({ code: "CONFIGURATION_ERROR", message: `${t("lib.models.addFirstPrefix")}${mode === "chat" ? t("lib.models.modeChat") : t("lib.models.modeImage")}${t("lib.models.addFirstSuffix")}` });
  if (!libraryModel(settings, mode, ref)) throw new ApiError({ code: "CONFIGURATION_ERROR", message: `${t("lib.models.modelWord")} ${ref.modelId} ${t("lib.models.notInLibrary")}${mode}${t("lib.models.notInLibraryHint")}` });
  return ref;
}

/**
 * The internal sub-agent model: it does the work around a turn (approval reviews,
 * summaries, memory, search planning). With none chosen, or one that can no longer
 * be called, it falls to the model the work is for. Stored as `auxiliary`.
 */
export async function internalAgentModel(main: ModelRef): Promise<ModelRef> {
  const settings = await getModelPreferences();
  const chosen = settings.auxiliary;
  return chosen && libraryModel(settings, "chat", chosen) && getModelProvider(chosen.providerId).isConfigured() ? chosen : main;
}

export async function modelInLibrary(mode: LibraryMode, ref: ModelRef | null | undefined) {
  if (!ref) return null;
  const settings = await getModelPreferences();
  return libraryModel(settings, mode, ref) ?? null;
}

async function catalogMatches(tx: PreferenceTx, ref: ModelRef) {
  const snapshots = await tx.modelCatalogSnapshot.findMany({ where: { providerId: ref.providerId } });
  const generators = cachedGeneratorIds(snapshots);
  return snapshots.flatMap(snapshot =>
    catalogRows(snapshot, generators, ref.modelId).map(item => ({ item, fetchedAt: snapshot.fetchedAt })));
}

export async function addModel(ref: ModelRef): Promise<{ data: ModelLibraryItem; alreadyAdded: boolean; defaulted: GenerationMode[] }> {
  const key = modelRefKey(ref);
  const probe = getModelProvider(ref.providerId).probeImageInput;
  // Keep the network probe outside the lock. A refresh can correct a model's
  // modes while the probe is pending, so only the final transaction picks them.
  const images = probe && await db.modelCatalogSnapshot.findUnique({
    where: { providerId_mode: { providerId: ref.providerId, mode: "image" } },
  });
  const probed = probe && images && catalogRows(images, new Set(), ref.modelId).some(row => !imageModelUnavailable(row.imageConstraints))
    ? await probe(ref.modelId) : null;

  return withModelSettingsLock(() => db.$transaction(async tx => {
    const matches = await catalogMatches(tx, ref);
    const image = matches.find(match => match.item.modes.includes("image"))?.item;
    const imageIssue = image && imageModelUnavailable(image.imageConstraints, probed);
    const modes = [...new Set(matches.flatMap(match => match.item.modes))]
      .filter(mode => mode !== "image" || !imageIssue);
    if (!modes.length && imageIssue) throw new ApiError({ code: "VALIDATION_ERROR", message: imageIssue });
    if (!modes.length) throw new ApiError({ code: "NOT_FOUND", message: t("lib.models.notInCatalog") });
    const hasImageGeneration = modes.includes("image");
    const endpointImageInput = hasImageGeneration ? probed : null;
    const current = await readPreferences(tx);
    const existing = current.library.find(item => modelRefKey(item) === key);
    const latest = matches.reduce((last, match) => match.fetchedAt > last.fetchedAt ? match : last);
    // An image catalog can be newer but has no authority over the chat
    // context window, reasoning settings, tools or accepted attachments.
    const chat = matches.find(match => match.item.modes.includes("chat"))?.item;
    // Drop catalog-only information, including endpoint prices and output metadata.
    const next = modelLibraryItemSchema.strip().parse({
      ...(chat ?? latest.item),
      modes,
      supportsImageInput: chat?.supportsImageInput ?? (hasImageGeneration ? endpointImageInput === true : latest.item.supportsImageInput),
      endpointImageInput,
      imageConstraints: hasImageGeneration ? image?.imageConstraints : undefined,
      supportsTools: chat?.supportsTools ?? false,
      // Refreshed on every add, so a model the provider changed into an
      // online variant is noticed the next time it is added or re-added.
      providerSearch: matches.some(match => match.item.providerSearch),
      addedAt: existing?.addedAt ?? new Date().toISOString(),
      lastSeenAt: latest.fetchedAt.toISOString(),
    });
    // A mode with no default yet takes the first model added for it, so the
    // model someone just added is the one their next conversation uses. A
    // default that is already set is never replaced.
    const defaulted = modelModes.filter(mode => next.modes.includes(mode) && !existing?.modes.includes(mode) && !current[mode].model
      && (mode !== "image" || !next.imageConstraints?.minReferences));
    const settings = preferencesSchema.parse({
      ...current,
      library: [...current.library.filter(item => modelRefKey(item) !== key), next],
      legacyCandidates: current.legacyCandidates.filter(candidate => modelRefKey(candidate.ref) !== key),
      ...Object.fromEntries(defaulted.map(mode => [mode, { ...current[mode], model: { providerId: next.providerId, modelId: next.modelId } }])),
    });
    await persist(tx, settings);
    return { data: next, alreadyAdded: Boolean(existing), defaulted };
  }));
}

/** A fresh image listing can change an existing editor's accepted reference count or output format. */
export async function syncImageCatalog(tx: Prisma.TransactionClient, providerId: ProviderId, models: CatalogModel[]) {
  // Only a chat listing can resolve old mixed chat/video entries. If image
  // refresh finishes first, let the upgrade pick up its snapshot instead.
  const record = await tx.workspacePreference.findUnique({ where: { id: PREFERENCE_ROW_ID } });
  if (!record) return false;
  const stored = storedModelPreferencesSchema.safeParse(record.settings);
  if (!stored.success || stored.data.version !== 4) return false;
  const current = stored.data;
  const listed = new Map(models.map(model => [model.modelId, model.imageConstraints]));
  let changed = false;
  const library = current.library.map(item => {
    if (item.providerId !== providerId || !item.modes.includes("image")) return item;
    const constraints = listed.get(item.modelId);
    if (!constraints || JSON.stringify(constraints) === JSON.stringify(item.imageConstraints ?? {})) return item;
    changed = true;
    return { ...item, imageConstraints: constraints };
  });
  if (changed) await persist(tx, preferencesSchema.parse({ ...current, library }));
  return changed;
}

/** Reconcile chat capabilities before replacing the snapshot used by upgrades. */
export async function syncChatCatalog(tx: Prisma.TransactionClient, providerId: ProviderId, models: CatalogModel[], generators: CatalogGenerator[] = []) {
  const current = await readPreferences(tx, models);
  const listed = new Map(models.map(model => [model.modelId, model]));
  const media = new Map(generators.map(generator => [generator.modelId, generator]));
  const lost = new Set<string>();
  const converted: ModelLibraryItem[] = [];
  let changed = false;
  const library = current.library.flatMap((item): ModelLibraryItem[] => {
    if (item.providerId !== providerId || !item.modes.includes("chat")) return [item];
    const generator = media.get(item.modelId);
    if (!generator) {
      // An absent declaration leaves the saved capability unchanged.
      const row = listed.get(item.modelId);
      if (!row) return [item];
      const reasoning = row.reasoning === undefined ? item.reasoning : row.reasoning;
      // An explicit input list supersedes a saved capability. The adapter
      // decides which of the provider's inputs RiA can actually send.
      const supportsImageInput = row.providerSupportsImageInput === undefined ? item.supportsImageInput : row.supportsImageInput;
      if (supportsImageInput === item.supportsImageInput && JSON.stringify(reasoning) === JSON.stringify(item.reasoning)) return [item];
      changed = true;
      return [{ ...item, reasoning, supportsImageInput }];
    }
    const modes = item.modes.filter(mode => mode !== "chat");
    if (generator.outputs.includes("image") && !modes.includes("image")) modes.push("image");
    lost.add(modelRefKey(item));
    changed = true;
    if (!modes.length) return [];
    const next = { ...item, modes, supportsImageInput: modes.includes("image") && item.endpointImageInput === true, supportsTools: false };
    if (!item.modes.includes("image") && modes.includes("image")) converted.push(next);
    return [next];
  });
  if (!changed) return false;
  await applyCachedImageConstraints(tx, converted);
  const keep = (ref: ModelRef | null) => (ref && lost.has(modelRefKey(ref)) ? null : ref);
  await persist(tx, preferencesSchema.parse({
    ...current, library,
    chat: { ...current.chat, model: keep(current.chat.model), fallback: keep(current.chat.fallback) },
    auxiliary: keep(current.auxiliary ?? null),
  }));
  return true;
}

export async function removeModel(ref: ModelRef) {
  const key = modelRefKey(ref);
  await withModelSettingsLock(async () => {
    if (settingsLock.removingModels.has(key)) {
      throw new ApiError({ code: "CONFLICT", message: t("lib.models.removeConflict") });
    }
    const current = await readPreferences(db);
    const exists = current.library.some(item => modelRefKey(item) === key);
    if (!exists) throw new ApiError({ code: "NOT_FOUND", message: t("lib.models.notAdded") });
    settingsLock.removingModels.add(key);
  });
  try {
    await waitForModelLeases(key);
    return await withModelSettingsLock(() => db.$transaction(async tx => {
      const current = await readPreferences(tx);
      const exists = current.library.some(item => modelRefKey(item) === key);
      if (!exists) throw new ApiError({ code: "NOT_FOUND", message: t("lib.models.notAdded") });
      const clear = (value: ModelRef | null) => (value && modelRefKey(value) === key ? null : value);
      const settings = preferencesSchema.parse({
        ...current,
        library: current.library.filter(item => modelRefKey(item) !== key),
        chat: { model: clear(current.chat.model), fallback: clear(current.chat.fallback) },
        image: { model: clear(current.image.model), fallback: clear(current.image.fallback) },
        embedding: clear(current.embedding),
        auxiliary: clear(current.auxiliary),
      });
      await persist(tx, settings);
      return settings;
    }));
  }
  finally {
    await withModelSettingsLock(async () => { settingsLock.removingModels.delete(key); });
  }
}
