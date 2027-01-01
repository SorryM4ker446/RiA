import { randomUUID } from "node:crypto";
import { isGatewayId } from "../../../electron/model-providers";
import { configuredGateways, gatewayRow, offersGatewayModel } from "./providers/gateway";
import { Prisma, type PrismaClient } from "@prisma/client";
import { db } from "@/db";
import { ApiError } from "@/lib/server/api-error";
import { t } from "@/lib/locale";
import { imageModelUnavailable } from "@/lib/media/limits";
import { getModelProvider, type CatalogGenerator, type CatalogModel } from "@/lib/models/providers";
import { cachedGeneratorIds, catalogRevision, catalogRows, legacyChatListings } from "./catalog-snapshot";
import { MODEL_ACCESS_ID, modelAccessSnapshot, assertCurrentCredential, beforeModelSubmission, type ModelAccess } from "./access";
import { modelAccessError } from "./provider-errors";
import { mergePreferenceChanges, preferencePatch } from "./preference-edits";
import {
  DEFAULT_IMAGE_REQUESTS_PER_MINUTE,
  defaultModelPreferences,
  modelModes,
  libraryModel,
  modelAccessIssue,
  savedLibraryModel,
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
export const OPENROUTER_IMAGE_INPUT_ID = "local.openrouterImageInputRevision";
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
export async function acquireModelLease(mode: LibraryMode, ref: ModelRef, intent: "call" | "verify" = "call") {
  const key = modelRefKey(ref);
  const model = await withModelSettingsLock(async () => {
    if (settingsLock.removingModels.has(key)) {
      throw new ApiError({ code: "CONFIGURATION_ERROR", message: `${t("lib.models.modelWord")} ${ref.modelId} ${t("lib.models.removingSuffix")}` });
    }
    const settings = await getModelPreferences();
    const model = intent === "verify" ? savedLibraryModel(settings, mode, ref) : modelForCall(settings, mode, ref);
    if (!model) throw new ApiError({ code: "CONFIGURATION_ERROR", message: `${t("lib.models.modelWord")} ${ref.modelId} ${t("lib.models.notInLibrary")}${mode}${t("lib.models.notInLibraryHint")}` });
    incrementLease(key);
    return model;
  });
  let release: Promise<void> | undefined;
  return { model, release: () => release ??= releaseModelLease(key) };
}

export function portablePreferences(settings: ModelPreferences) {
  return { ...settings, library: settings.library.map(item => {
    if (!item.unavailableModes && !item.unconfigured && !item.accessDenied && !item.verifiedModes) return item;
    const stored = { ...item };
    delete stored.unavailableModes;
    delete stored.unconfigured;
    delete stored.accessDenied;
    delete stored.verifiedModes;
    return stored;
  }) };
}

async function persist(tx: PreferenceTx, settings: ModelPreferences) {
  // Default-valued optional settings can be omitted from the stored document.
  const { auxiliary, callLimits, ...rest } = portablePreferences(settings);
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

// The endpoint check is account-specific, unlike the portable model ID,
// pricing, and chat vision flags. Clear the entire batch before applying any
// new checks, even when the current directory only lists one saved editor.
function clearStaleImageInputs(items: ModelLibraryItem[], stored: unknown) {
  const revision = catalogRevision("openrouter");
  if ((stored ?? "") === (revision ?? "")) return false;
  let changed = false;
  for (const item of items) {
    if (item.providerId !== "openrouter" || !item.modes.includes("image")) continue;
    if (item.endpointImageInput !== null || (!item.modes.includes("chat") && item.supportsImageInput)) changed = true;
    item.endpointImageInput = null;
    if (!item.modes.includes("chat")) item.supportsImageInput = false;
  }
  return changed;
}

async function bindImageInputs(tx: PreferenceTx, revision: ReturnType<typeof catalogRevision>) {
  if (revision !== catalogRevision("openrouter")) throw new ApiError({ code: "CONFLICT", message: t("models.access.changed") });
  const id = OPENROUTER_IMAGE_INPUT_ID;
  const settings = revision ?? "";
  await tx.workspacePreference.upsert({ where: { id }, create: { id, settings }, update: { settings } });
}

function applyImageDetails(item: ModelLibraryItem, row: CatalogModel) {
  let changed = false;
  if (row.imageConstraints && JSON.stringify(row.imageConstraints) !== JSON.stringify(item.imageConstraints ?? {})) {
    item.imageConstraints = row.imageConstraints;
    changed = true;
  }
  // An unavailable endpoint listing cannot revoke a same-account check.
  if (item.providerId === "openrouter" && row.endpointImageInput != null && row.endpointImageInput !== item.endpointImageInput) {
    item.endpointImageInput = row.endpointImageInput;
    if (!item.modes.includes("chat")) item.supportsImageInput = row.endpointImageInput;
    changed = true;
  }
  return changed;
}

async function applyCachedImageConstraints(tx: PreferenceTx, items: ModelLibraryItem[]) {
  const images = items.filter(item => item.modes.includes("image"));
  if (!images.length) return;
  const revision = catalogRevision("openrouter");
  const snapshots = await tx.modelCatalogSnapshot.findMany({
    where: { mode: "image", providerId: { in: [...new Set(images.map(item => item.providerId))] } },
  });
  const listed = new Map(snapshots.flatMap(snapshot => catalogRows(snapshot, new Set()).map(row =>
    [modelRefKey(row), row] as const)));
  let checked = false;
  for (const item of images) {
    const row = listed.get(modelRefKey(item));
    if (!row) continue;
    applyImageDetails(item, row);
    if (item.providerId === "openrouter" && row.endpointImageInput != null) checked = true;
  }
  if (checked) await bindImageInputs(tx, revision);
}

export async function readPreferences(tx: PreferenceTx, freshChat?: CatalogModel[]): Promise<ModelPreferences> {
  return (await preferenceSnapshot(tx, freshChat)).settings;
}

async function preferenceSnapshot(tx: PreferenceTx, freshChat?: CatalogModel[]): Promise<{
  settings: ModelPreferences; applyAccess: ReturnType<typeof modelAccessSnapshot>;
}> {
  const rows = await tx.workspacePreference.findMany({ where: { id: { in: [PREFERENCE_ROW_ID, MODEL_ACCESS_ID, OPENROUTER_IMAGE_INPUT_ID] } } });
  const record = rows.find(row => row.id === PREFERENCE_ROW_ID);
  const applyAccess = modelAccessSnapshot(rows.find(row => row.id === MODEL_ACCESS_ID)?.settings);
  const imageRevision = rows.find(row => row.id === OPENROUTER_IMAGE_INPUT_ID)?.settings;
  if (!record) return { settings: defaultModelPreferences(), applyAccess };
  const legacy = storedModelPreferencesSchema.safeParse(record.settings);
  if (!legacy.success) throw new ApiError({ code: "CONFIGURATION_ERROR", message: t("lib.models.invalidSettings") });
  if (legacy.data.version === 4) {
    const settings = portablePreferences(legacy.data);
    settings.library.forEach(applyAccess);
    clearStaleImageInputs(settings.library, imageRevision);
    if (settings.library.some(row => isGatewayId(row.providerId))) {
      const active = configuredGateways();
      for (const row of settings.library) {
        if (!isGatewayId(row.providerId)) continue;
        const gateway = active.get(row.providerId);
        row.unavailableModes = row.modes.filter(mode => !offersGatewayModel(gateway, row.modelId, mode));
        const chat = gateway && gatewayRow(gateway, row.modelId, "chat");
        if (chat) row.name = chat.name;
        row.supportsTools = row.modes.includes("chat") && !!chat?.supportsTools;
        row.supportsWebSearch = false;
        row.supportsToolImageInput = row.modes.includes("chat") && !!chat?.supportsToolImageInput;
        row.endpointImageInput = row.modes.includes("image") && row.modelId === gateway?.imageModelId ? gateway.imageEditing ?? null : null;
        row.supportsImageInput = row.modes.includes("chat") ? !!chat?.supportsImageInput : row.endpointImageInput === true;
      }
    }
    return { settings, applyAccess };
  }
  // A plain read may have raced a save or another upgrade. Read the row
  // again inside the transaction that will publish the upgraded document.
  if (tx === db) return db.$transaction(inner => preferenceSnapshot(inner, freshChat));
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
  clearStaleImageInputs(upgraded.library, imageRevision);
  await applyCachedImageConstraints(tx, upgraded.library);
  if (legacy.data.defaultMode === "video") {
    await tx.workspacePreference.upsert({
      where: { id: INHERITED_QUEUE_REVIEW_ID },
      create: { id: INHERITED_QUEUE_REVIEW_ID, settings: true }, update: { settings: true },
    });
  }
  await persist(tx, upgraded);
  upgraded.library.forEach(applyAccess);
  return { settings: upgraded, applyAccess };
}

export async function getModelPreferences(): Promise<ModelPreferences> { return readPreferences(db); }

/** A lease delays explicit removal. A directory can still withdraw a mode,
 * tool support or image input while a request waits for a slot or approval. */
export async function beforeLibrarySubmission(access: ModelAccess, signal?: AbortSignal, validate?: (model: ModelLibraryItem) => void) {
  signal?.throwIfAborted();
  const settings = await getModelPreferences();
  assertCurrentCredential(access.ref.providerId, access.revision, signal);
  const model = modelForCall(settings, access.mode, access.ref);
  if (!model) throw new ApiError({ code: "CONFIGURATION_ERROR",
    message: `${t("lib.models.modelWord")} ${access.ref.modelId} ${t("lib.models.removedSuffix")}` });
  validate?.(model);
  await beforeModelSubmission(access, signal, settings);
}

/** Only the embedding pipeline can change this observation. Preferences supplied by the UI never replace the library. */
export async function saveEmbeddingSpace(tx: Prisma.TransactionClient, settings: ModelPreferences,
  space: NonNullable<ModelLibraryItem["embeddingSpace"]>) {
  const model = libraryModel(settings, "embedding", settings.embedding);
  if (!model) throw new ApiError({ code: "CONFLICT", message: t("server.documents.embeddingChanged") });
  model.embeddingSpace = space;
  await persist(tx, settings);
}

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
    const legacyCandidates = current.legacyCandidates.filter(candidate => !savedLibraryModel(current, candidate.mode, candidate.ref));
    const settings = preferencesSchema.parse({ ...edited, library, legacyCandidates });
    // Keep retired defaults readable while editing unrelated settings, but
    // reject new assignments against the server's current library.
    function validateSelection(mode: LibraryMode, next?: ModelRef | null, previous?: ModelRef | null) {
      if (next && (!previous || modelRefKey(previous) !== modelRefKey(next)) && !modelForCall(current, mode, next)) {
        throw new ApiError({ code: "VALIDATION_ERROR", message: t("lib.models.notInCatalog") });
      }
    }
    for (const mode of modelModes) {
      validateSelection(mode, settings[mode].model, current[mode].model);
      validateSelection(mode, settings[mode].fallback, current[mode].fallback);
    }
    validateSelection("embedding", settings.embedding, current.embedding);
    validateSelection("chat", settings.auxiliary, current.auxiliary);
    const index = !!settings.embedding && (!current.embedding || modelRefKey(current.embedding) !== modelRefKey(settings.embedding));
    // Invalidate calls and rebuild confirmations even if the user comes
    // back before the very first response. Keep any known width and vectors.
    const selected = index && libraryModel(settings, "embedding", settings.embedding);
    if (selected) selected.embeddingSpace = { ...selected.embeddingSpace, revision: randomUUID() };
    await persist(tx, settings);
    return { data: settings, index };
  }));
}

export async function preferredModel(mode: GenerationMode, supplied?: ModelRef | null): Promise<ModelRef> {
  return preferredModelFrom(await getModelPreferences(), mode, supplied);
}

/** A refused selection still exists. Show its remedy instead of a removal error. */
export function modelForCall(settings: ModelPreferences, mode: LibraryMode, ref: ModelRef) {
  const item = savedLibraryModel(settings, mode, ref);
  const reason = modelAccessIssue(item, mode);
  if (reason) throw modelAccessError(reason, ref);
  return item;
}

export function preferredModelFrom(settings: ModelPreferences, mode: GenerationMode, supplied?: ModelRef | null): ModelRef {
  const ref = supplied ?? settings[mode].model;
  if (!ref) throw new ApiError({ code: "CONFIGURATION_ERROR", message: `${t("lib.models.addFirstPrefix")}${mode === "chat" ? t("lib.models.modeChat") : t("lib.models.modeImage")}${t("lib.models.addFirstSuffix")}` });
  if (!modelForCall(settings, mode, ref)) throw new ApiError({ code: "CONFIGURATION_ERROR", message: `${t("lib.models.modelWord")} ${ref.modelId} ${t("lib.models.notInLibrary")}${mode}${t("lib.models.notInLibraryHint")}` });
  return ref;
}

/**
 * The internal sub-agent model: it does the work around a turn (approval reviews,
 * summaries, memory, search planning). An explicit refusal must not silently
 * move this work to another provider.
 */
export async function internalAgentModel(main: ModelRef): Promise<ModelRef> {
  const settings = await getModelPreferences();
  const chosen = settings.auxiliary;
  return chosen && modelForCall(settings, "chat", chosen) && getModelProvider(chosen.providerId).isConfigured() ? chosen : main;
}

export async function modelInLibrary(mode: LibraryMode, ref: ModelRef | null | undefined) {
  if (!ref) return null;
  const settings = await getModelPreferences();
  return libraryModel(settings, mode, ref) ?? null;
}

async function catalogMatches(tx: PreferenceTx, ref: ModelRef) {
  const snapshots = await tx.modelCatalogSnapshot.findMany({ where: { providerId: ref.providerId } });
  const generators = cachedGeneratorIds(snapshots);
  const provider = getModelProvider(ref.providerId);
  const matches = snapshots.flatMap(snapshot =>
    catalogRows(snapshot, generators, ref.modelId)
      .map(item => ({ item, fetchedAt: snapshot.fetchedAt })));
  for (const mode of provider.offeredModes) {
    const item = provider.manualModels?.(mode).find(row => row.modelId === ref.modelId);
    if (item && !matches.some(match => match.item.modes.includes(mode))) {
      matches.push({ item, fetchedAt: new Date() });
    }
  }
  return matches;
}

export async function addModel(ref: ModelRef): Promise<{ data: ModelLibraryItem; alreadyAdded: boolean; defaulted: GenerationMode[] }> {
  const key = modelRefKey(ref);
  const revision = catalogRevision(ref.providerId);
  const probe = getModelProvider(ref.providerId).probeImageInput;
  // Keep the network probe outside the lock. A refresh can correct a model's
  // modes while the probe is pending, so only the final transaction picks them.
  const images = probe && await db.modelCatalogSnapshot.findUnique({
    where: { providerId_mode: { providerId: ref.providerId, mode: "image" } },
  });
  const cachedImage = images && catalogRows(images, new Set(), ref.modelId).find(row => !imageModelUnavailable(row.imageConstraints));
  const probed = probe && cachedImage && cachedImage.endpointImageInput == null && revision === catalogRevision(ref.providerId)
    ? await probe(ref.modelId) : null;

  return withModelSettingsLock(() => db.$transaction(async tx => {
    const matches = await catalogMatches(tx, ref);
    if (revision !== catalogRevision(ref.providerId)) throw new ApiError({ code: "CONFLICT", message: t("models.access.changed") });
    const { settings: current, applyAccess } = await preferenceSnapshot(tx);
    const existing = current.library.find(item => modelRefKey(item) === key);
    const image = matches.find(match => match.item.modes.includes("image"))?.item;
    const endpointImageInput = image?.endpointImageInput ?? probed ?? existing?.endpointImageInput ?? null;
    const imageIssue = image && imageModelUnavailable(image.imageConstraints, endpointImageInput);
    const modes = [...new Set(matches.flatMap(match => match.item.modes))]
      .filter(mode => mode !== "image" || !imageIssue);
    if (!modes.length && imageIssue) throw new ApiError({ code: "VALIDATION_ERROR", message: imageIssue });
    if (!modes.length) throw new ApiError({ code: "NOT_FOUND", message: t("lib.models.notInCatalog") });
    const hasImageGeneration = modes.includes("image");
    const latest = matches.reduce((last, match) => match.fetchedAt > last.fetchedAt ? match : last);
    // An image catalog can be newer but has no authority over the chat
    // context window, reasoning settings, tools or accepted attachments.
    const chat = matches.find(match => match.item.modes.includes("chat"))?.item
      ?? (existing?.modes.includes("chat") ? existing : undefined);
    // Drop catalog-only information, including endpoint prices and output metadata.
    const next = modelLibraryItemSchema.strip().parse({
      ...(chat ?? latest.item),
      embeddingSpace: existing?.embeddingSpace,
      modes: [...new Set([...(existing?.modes ?? []), ...modes])],
      supportsImageInput: chat?.supportsImageInput ?? (hasImageGeneration ? endpointImageInput === true : latest.item.supportsImageInput),
      endpointImageInput: hasImageGeneration ? endpointImageInput : existing?.endpointImageInput,
      imageConstraints: hasImageGeneration ? image?.imageConstraints : existing?.imageConstraints,
      supportsTools: chat?.supportsTools ?? false,
      // Refreshed on every add, so a model the provider changed into an
      // online variant is noticed the next time it is added or re-added.
      providerSearch: chat?.providerSearch ?? matches.some(match => match.item.providerSearch),
      addedAt: existing?.addedAt ?? new Date().toISOString(),
      lastSeenAt: latest.fetchedAt.toISOString(),
    });
    // A mode with no default yet takes the first model added for it, so the
    // model someone just added is the one their next conversation uses. A
    // default that is already set is never replaced.
    if (isGatewayId(ref.providerId)) {
      const gateway = configuredGateways().get(ref.providerId);
      next.unavailableModes = next.modes.filter(mode => !offersGatewayModel(gateway, ref.modelId, mode));
      if (next.modes.includes("image")) next.endpointImageInput = image?.endpointImageInput ?? null;
    }
    applyAccess(next);
    const defaulted = modelModes.filter(mode => modes.includes(mode) && !modelAccessIssue(next, mode) && !existing?.modes.includes(mode) && !current[mode].model
      && (mode !== "image" || !next.imageConstraints?.minReferences));
    const settings = preferencesSchema.parse({
      ...current,
      library: [...current.library.filter(item => modelRefKey(item) !== key), next],
      legacyCandidates: current.legacyCandidates.filter(candidate => modelRefKey(candidate.ref) !== key),
      ...Object.fromEntries(defaulted.map(mode => [mode, { ...current[mode], model: { providerId: next.providerId, modelId: next.modelId } }])),
    });
    if (ref.providerId === "openrouter" && hasImageGeneration && endpointImageInput !== null) await bindImageInputs(tx, revision);
    await persist(tx, settings);
    return { data: next, alreadyAdded: !!existing && modes.every(mode => existing.modes.includes(mode)), defaulted };
  }));
}

/** A fresh image listing can change an existing editor's accepted reference count or output format. */
export async function syncImageCatalog(tx: Prisma.TransactionClient, providerId: ProviderId, models: CatalogModel[]) {
  // Only a chat listing can resolve old mixed chat/video entries. If image
  // refresh finishes first, let the upgrade pick up its snapshot instead.
  const revision = catalogRevision(providerId);
  const rows = await tx.workspacePreference.findMany({ where: { id: { in: [PREFERENCE_ROW_ID, OPENROUTER_IMAGE_INPUT_ID] } } });
  const record = rows.find(row => row.id === PREFERENCE_ROW_ID);
  if (!record) return false;
  const stored = storedModelPreferencesSchema.safeParse(record.settings);
  if (!stored.success || stored.data.version !== 4) return false;
  const current = stored.data;
  const listed = new Map(models.map(model => [model.modelId, model]));
  let changed = providerId === "openrouter" && clearStaleImageInputs(current.library, rows.find(row => row.id === OPENROUTER_IMAGE_INPUT_ID)?.settings);
  for (const item of current.library) {
    if (item.providerId !== providerId || !item.modes.includes("image")) continue;
    const row = listed.get(item.modelId);
    if (row && applyImageDetails(item, row)) changed = true;
  }
  if (changed) {
    if (providerId === "openrouter") await bindImageInputs(tx, revision);
    await persist(tx, preferencesSchema.parse(current));
  }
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
      const updates = {
        supportsImageInput,
        supportsTools: row.toolsUnspecified ? item.supportsTools : row.supportsTools,
        supportsToolImageInput: row.supportsToolImageInput ?? item.supportsToolImageInput,
        supportsWebSearch: row.supportsWebSearch ?? item.supportsWebSearch,
        providerSearch: row.providerSearch,
        contextLength: row.contextLength ?? item.contextLength,
        maxOutputTokens: row.maxOutputTokens ?? item.maxOutputTokens,
      };
      if (Object.entries(updates).every(([key, value]) => item[key as keyof typeof updates] === value)
        && JSON.stringify(reasoning) === JSON.stringify(item.reasoning)) return [item];
      changed = true;
      return [{ ...item, ...updates, reasoning }];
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
