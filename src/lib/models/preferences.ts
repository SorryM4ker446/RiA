import { Prisma, type PrismaClient } from "@prisma/client";
import { db } from "@/db";
import { ApiError } from "@/lib/server/api-error";
import { t } from "@/lib/locale";
import { getModelProvider } from "@/lib/models/providers";
import { mergePreferenceChanges, preferencePatch } from "./preference-edits";
import {
  DEFAULT_IMAGE_REQUESTS_PER_MINUTE,
  defaultModelPreferences,
  libraryModel,
  modelLibraryItemSchema,
  modelRefKey,
  preferencesSchema,
  upgradeModelPreferences,
  type GenerationMode,
  type LibraryMode,
  type ModelLibraryItem,
  type ModelPreferences,
  type ModelRef,
  type ProviderId,
  type ReasoningCapability,
} from "@/lib/models/preferences-schema";

export const PREFERENCE_ROW_ID = "local";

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
  // Older builds refuse a settings document with a field they do not know, so one
  // left at its default stays out of it and going back to them keeps working.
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

export async function readPreferences(tx: PreferenceTx): Promise<ModelPreferences> {
  const record = await tx.workspacePreference.findUnique({ where: { id: PREFERENCE_ROW_ID } });
  if (!record) return defaultModelPreferences();
  const parsed = preferencesSchema.safeParse(record.settings);
  if (parsed.success) return parsed.data;
  if (![1, 2].includes((record.settings as { version?: unknown } | null)?.version as 1 | 2)) {
    throw new ApiError({ code: "CONFIGURATION_ERROR", message: t("lib.models.invalidSettings") });
  }
  // A plain read may have raced a save or another upgrade. Read the row
  // again inside the transaction that will publish the upgraded document.
  if (tx === db) return db.$transaction(inner => readPreferences(inner));
  let upgraded: ModelPreferences;
  try { upgraded = upgradeModelPreferences(record.settings, process.env.EMBEDDING_MODEL_ID?.trim()); }
  catch { throw new ApiError({ code: "CONFIGURATION_ERROR", message: t("lib.models.invalidSettings") }); }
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
  const settings = await getModelPreferences();
  const ref = supplied ?? settings[mode].model;
  if (!ref) throw new ApiError({ code: "CONFIGURATION_ERROR", message: `${t("lib.models.addFirstPrefix")}${mode === "chat" ? t("lib.models.modeChat") : mode === "image" ? t("lib.models.modeImage") : t("lib.models.modeVideo")}${t("lib.models.addFirstSuffix")}` });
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

/** Generation modes a newly added model can become the default for. Embedding is left alone: choosing it starts indexing the knowledge base. */
const DEFAULTABLE_MODES = ["chat", "image", "video"] as const;

export async function addModel(ref: ModelRef): Promise<{ data: ModelLibraryItem; alreadyAdded: boolean; defaulted: (typeof DEFAULTABLE_MODES)[number][] }> {
  const key = modelRefKey(ref);
  const provider = getModelProvider(ref.providerId);
  const snapshots = await db.modelCatalogSnapshot.findMany({ where: { providerId: ref.providerId } });
  // A catalog row is provider data and may carry fields this application does
  // not store. The library entry is built from an explicit list of them, so a
  // new provider field cannot make a model silently un-addable.
  const libraryFields = { providerId: true, modelId: true, name: true, description: true, modes: true, supportsImageInput: true, endpointImageInput: true, supportsTools: true, providerSearch: true, reasoning: true, contextLength: true, maxOutputTokens: true, pricing: true, addedAt: true, lastSeenAt: true } as const;
  const matches = snapshots.flatMap(snapshot => {
    const rows = Array.isArray(snapshot.models) ? snapshot.models : [];
    return rows.flatMap(row => {
      const source = row as Record<string, unknown>;
      // The two timestamps describe when the entry was added and when the
      // catalog that describes it was read, not anything the row carries.
      const item = modelLibraryItemSchema.pick(libraryFields).safeParse({
        ...Object.fromEntries(Object.keys(libraryFields).filter(field => field !== "addedAt" && field !== "lastSeenAt").map(field => [field, source[field]])),
        addedAt: new Date().toISOString(),
        lastSeenAt: snapshot.fetchedAt.toISOString(),
      });
      const outputs = Array.isArray(source.outputs) ? source.outputs.filter((value): value is string => typeof value === "string") : undefined;
      return item.success && item.data.modelId === ref.modelId ? [{ item: item.data, fetchedAt: snapshot.fetchedAt, outputs }] : [];
    });
  });
  if (!matches.length) throw new ApiError({ code: "NOT_FOUND", message: t("lib.models.notInCatalog") });
  // A chat listing counts only when it shows a model that writes text and no media: an image or video
  // model is listed in the chat catalog too, and a listing cached before outputs were kept cannot say.
  const makesMedia = matches.some(match => match.item.modes.some(mode => mode === "image" || mode === "video"));
  const chatListing = (match: (typeof matches)[number]) => match.outputs
    ? !match.outputs.some(output => output === "image" || output === "video")
    : !makesMedia;
  const modes = [...new Set(matches.flatMap(match => match.item.modes.filter(mode => mode !== "chat" || chatListing(match))))] as LibraryMode[];
  if (!modes.length) throw new ApiError({ code: "NOT_FOUND", message: t("lib.models.notInCatalog") });
  const hasImageGeneration = modes.includes("image");
  const probe = provider.probeImageInput;
  const endpointImageInput = hasImageGeneration && probe ? await probe(ref.modelId) : null;

  return withModelSettingsLock(() => db.$transaction(async tx => {
    const current = await readPreferences(tx);
    const existing = current.library.find(item => modelRefKey(item) === key);
    const latest = [...matches].sort((a, b) => b.fetchedAt.getTime() - a.fetchedAt.getTime())[0].item;
    const next = modelLibraryItemSchema.parse({
      ...latest,
      modes,
      supportsImageInput: matches.some(match => match.item.modes.includes("chat") && chatListing(match) && match.item.supportsImageInput) || endpointImageInput === true || (!hasImageGeneration && matches.some(match => match.item.supportsImageInput)),
      endpointImageInput,
      supportsTools: modes.includes("chat") && matches.some(match => match.item.supportsTools),
      // Refreshed on every add, so a model the provider changed into an
      // online variant is noticed the next time it is added or re-added.
      providerSearch: matches.some(match => match.item.providerSearch),
      addedAt: existing?.addedAt ?? new Date().toISOString(),
      lastSeenAt: matches.reduce((date, match) => match.fetchedAt > date ? match.fetchedAt : date, matches[0].fetchedAt).toISOString(),
    });
    // A mode with no default yet takes the first model added for it, so the
    // model someone just added is the one their next conversation uses. A
    // default that is already set is never replaced.
    const defaulted = DEFAULTABLE_MODES.filter(mode => next.modes.includes(mode) && !current[mode].model);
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

/**
 * Library entries otherwise describe a model as it was when added. Whether its
 * reasoning can be turned off decides whether a request is accepted at all, so
 * that much follows each catalog read, including for entries added before the
 * catalog was read for it. A row that does not say leaves the entry as it is.
 */
export async function syncLibraryReasoning(providerId: ProviderId, models: Array<{ modelId: string; reasoning?: ReasoningCapability | null }>) {
  const rows = new Map(models.flatMap(model => model.reasoning === undefined ? [] : [[model.modelId, model.reasoning] as const]));
  if (!rows.size) return;
  await withModelSettingsLock(() => db.$transaction(async tx => {
    const current = await readPreferences(tx);
    const changed = (item: ModelLibraryItem) => item.providerId === providerId && item.modes.includes("chat") && rows.has(item.modelId)
      && JSON.stringify(rows.get(item.modelId)) !== JSON.stringify(item.reasoning);
    if (!current.library.some(changed)) return;
    await persist(tx, preferencesSchema.parse({ ...current, library: current.library.map(item => changed(item) ? { ...item, reasoning: rows.get(item.modelId) } : item) }));
  }));
}

/**
 * A model the provider's chat catalog shows to be an image or video model
 * (it writes text beside the pictures it makes) is not a chat model, though an
 * entry added before this was known may say so. Each chat catalog read corrects
 * those entries: chat is taken off and the declared generation modes are offered.
 * The chat default, fallback and internal sub-agent model that
 * named one are cleared with it, so nothing keeps calling it as a chat model;
 * the message box then asks for a chat model to be chosen.
 */
export async function syncLibraryGenerators(providerId: ProviderId, generators: Array<{ modelId: string; outputs: ("image" | "video")[] }>): Promise<ModelRef[]> {
  const found = new Map(generators.map(generator => [generator.modelId, generator]));
  if (!found.size) return [];
  return withModelSettingsLock(() => db.$transaction(async tx => {
    const current = await readPreferences(tx);
    const changed: ModelRef[] = [];
    const library = current.library.map(item => {
      const generator = item.providerId === providerId && item.modes.includes("chat") ? found.get(item.modelId) : undefined;
      if (!generator) return item;
      const modes = [...new Set([...item.modes.filter(mode => mode !== "chat"), ...generator.outputs])];
      if (!modes.length) return item;
      changed.push({ providerId: item.providerId, modelId: item.modelId });
      return { ...item, modes, supportsTools: false };
    });
    if (!changed.length) return [];
    const lost = new Set(changed.map(modelRefKey));
    const keep = (ref: ModelRef | null) => (ref && lost.has(modelRefKey(ref)) ? null : ref);
    await persist(tx, preferencesSchema.parse({
      ...current, library,
      chat: { ...current.chat, model: keep(current.chat.model), fallback: keep(current.chat.fallback) },
      auxiliary: keep(current.auxiliary ?? null),
    }));
    return changed;
  }));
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
        video: { model: clear(current.video.model), fallback: clear(current.video.fallback) },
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
