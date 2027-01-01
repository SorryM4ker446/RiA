import { z } from "zod";
import { t } from "@/lib/locale";
import { isGatewayId, providerIds, type ProviderId } from "../../../electron/model-providers";
export { providerIds, type ProviderId } from "../../../electron/model-providers";

export const modelModes = ["chat", "image"] as const;
export const libraryModes = [...modelModes, "embedding"] as const;
export const MAX_LIBRARY_MODELS = 1000;
export type GenerationMode = typeof modelModes[number];
export type LibraryMode = typeof libraryModes[number];

const previousModelModes = [...modelModes, "video"] as const;
const previousLibraryModes = [...previousModelModes, "embedding"] as const;

export function activeModelMode(mode: typeof previousModelModes[number]): GenerationMode {
  return mode === "video" ? "chat" : mode;
}

export const providerIdSchema = z.string().refine((value): value is ProviderId => isGatewayId(value) || providerIds.some(id => id === value));

// An existing bare id can use all 200 characters before migration adds the provider.
export const preferenceModelKey = z.string().min(1).refine(key => key.length <= 200
  || (isProviderQualifiedRateKey(key) && key.length <= key.indexOf(":") + 1 + 200));
export const modelIdSchema = z.string().min(1).max(200);
const PRICE_MAX = 1_000_000;
const price = z.number().min(0).max(PRICE_MAX).nullable();

/**
 * What each call limit accepts. The settings page shows and checks these same
 * ranges before saving, so a value it lets through is one the server takes.
 * The estimated USD limits may also be empty, meaning no limit.
 */
export const callLimitRanges = {
  maxConcurrent: { min: 1, max: 32, integer: true },
  compactionCallsPerTurn: { min: 1, max: 1000, integer: true },
  imageRequestsPerMinute: { min: 1, max: 1000, integer: true },
  backgroundDailyCalls: { min: 0, max: 1000, integer: true },
  backgroundMaxEstimatedUsd: { min: 0, max: PRICE_MAX, integer: false },
  backgroundDailyEstimatedUsd: { min: 0, max: PRICE_MAX, integer: false },
} as const;
const callCount = (range: { min: number; max: number }) => z.number().int().min(range.min).max(range.max);

/**
 * A model is identified by the provider it is called through plus that
 * provider's own id. The two are not interchangeable: the same underlying model
 * reached through OpenRouter and reached directly are separate entries with
 * separate credentials, pricing and availability.
 */
export const modelRefSchema = z.strictObject({ providerId: providerIdSchema, modelId: modelIdSchema });
export type ModelRef = z.infer<typeof modelRefSchema>;

export function modelRefKey(ref: ModelRef) {
  return `${ref.providerId}:${ref.modelId}`;
}

function sameRef(ref: ModelRef | null | undefined, other: ModelRef | null | undefined) {
  return Boolean(ref && other && ref.providerId === other.providerId && ref.modelId === other.modelId);
}

const modePreference = z.strictObject({ model: modelRefSchema.nullable(), fallback: modelRefSchema.nullable() });

export const reasoningEfforts = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
/** What a model's catalog says about reasoning: whether it can be turned off, and the efforts it offers. */
export const reasoningCapabilitySchema = z.strictObject({
  mandatory: z.boolean(),
  adaptive: z.boolean().optional(),
  efforts: z.array(z.enum(reasoningEfforts)).max(reasoningEfforts.length).optional(),
});
export type ReasoningCapability = z.infer<typeof reasoningCapabilitySchema>;

// Older libraries have no declaration. An endpoint still has to confirm
// reference support before an edit can be submitted.
export const imageConstraintsSchema = z.strictObject({
  minReferences: z.number().int().nonnegative().optional(),
  maxReferences: z.number().int().nonnegative().optional(),
  outputSupported: z.boolean().optional(),
});
export type ImageConstraints = z.infer<typeof imageConstraintsSchema>;

export const modelLibraryItemSchema = z.strictObject({
  providerId: providerIdSchema,
  modelId: modelIdSchema,
  name: z.string().min(1).max(240),
  description: z.string().max(2000),
  modes: z.array(z.enum(libraryModes)).min(1).max(libraryModes.length),
  /** Derived from the current desktop configuration. Never persisted as a capability. */
  unavailableModes: z.array(z.enum(libraryModes)).max(libraryModes.length).optional(),
  unconfigured: z.literal(true).optional(),
  /** Derived from confirmed refusals for the active credential. Never a user preference. */
  accessDenied: z.partialRecord(z.enum(libraryModes), z.enum(["key", "model"])).optional(),
  verifiedModes: z.array(z.enum(libraryModes)).max(libraryModes.length).optional(),
  /** Selection identity exists before the first response establishes a width. */
  embeddingSpace: z.strictObject({
    dimensions: z.number().int().positive().max(16_384).optional(),
    revision: z.uuid(),
    review: z.literal(true).optional(),
  }).refine(space => !space.review || space.dimensions !== undefined).optional(),
  supportsImageInput: z.boolean(),
  supportsToolImageInput: z.boolean().optional(),
  /** Optional search invoked by RiA, separate from a model that searches on its own. */
  supportsWebSearch: z.boolean().optional(),
  endpointImageInput: z.boolean().nullable().default(null),
  imageConstraints: imageConstraintsSchema.optional(),
  supportsTools: z.boolean(),
  /**
   * The provider performs its own web search for this model, charged on top of
   * the model's usage. Recognised rather than hidden, because an answer the
   * user paid to ground is not the same thing as one this application searched
   * for — and an entry written before this field existed means "not known".
   */
  providerSearch: z.boolean().optional(),
  /** Null when the catalog says the model does not reason; absent when it has not said. */
  reasoning: reasoningCapabilitySchema.nullable().optional(),
  contextLength: z.number().int().positive().nullable(),
  maxOutputTokens: z.number().int().positive().nullable().optional(),
  pricing: z.record(z.string().max(40), z.string().max(80)).refine(value => Object.keys(value).length <= 12),
  addedAt: z.iso.datetime(),
  lastSeenAt: z.iso.datetime(),
});
export type ModelLibraryItem = z.infer<typeof modelLibraryItemSchema>;

/** Older built-in adapters can carry images in both user and tool messages. */
export function acceptsToolImages(model?: Pick<ModelLibraryItem, "supportsImageInput" | "supportsToolImageInput"> | null) {
  return model?.supportsToolImageInput ?? model?.supportsImageInput === true;
}

/** This computer's time zone, or UTC when the runtime cannot tell. */
export function systemTimeZone(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; }
}

/** How many model calls may run at once unless the user chooses otherwise. */
export const DEFAULT_MAX_CONCURRENT = 8;
export const DEFAULT_IMAGE_REQUESTS_PER_MINUTE = 12;
export const legacyModelCandidateSchema = z.strictObject({ mode: z.enum(libraryModes), ref: modelRefSchema });
const preferencesShape = {
  contextLimits: z.record(preferenceModelKey, z.strictObject({
    contextLength: z.number().int().min(1024).max(100_000_000).nullable(),
    maxOutputTokens: z.number().int().min(1).max(1_000_000).nullable(),
  })).refine(value => Object.keys(value).length <= 100).default({}),
  callLimits: z.strictObject({
    // Places for model work at once; work past them waits for one (see call-slots).
    maxConcurrent: callCount(callLimitRanges.maxConcurrent).default(DEFAULT_MAX_CONCURRENT),
    // Runs a day that tasks may start on their own. The top of the range by
    // default: the money ceilings below are what bound spending, when set.
    backgroundDailyCalls: callCount(callLimitRanges.backgroundDailyCalls).default(callLimitRanges.backgroundDailyCalls.max),
    // Summary calls one chat request may make while compacting its context.
    compactionCallsPerTurn: callCount(callLimitRanges.compactionCallsPerTurn).default(20),
    imageRequestsPerMinute: callCount(callLimitRanges.imageRequestsPerMinute).default(DEFAULT_IMAGE_REQUESTS_PER_MINUTE),
    backgroundMaxEstimatedUsd: price.default(null),
    backgroundDailyEstimatedUsd: price.default(null),
    // The day the daily allowance counts is the person's: the service runs on their computer, so its zone is theirs.
    timeZone: z.string().min(1).max(100).refine(value => { try { new Intl.DateTimeFormat("en", { timeZone: value }); return true; } catch { return false; } }).default(systemTimeZone),
  }).prefault({}),
  version: z.literal(4),
  defaultMode: z.enum(modelModes),
  chat: modePreference,
  image: modePreference,
  embedding: modelRefSchema.nullable(),
  /**
   * The model for work around a turn: summaries, planning a search. Null means the
   * model that work is for does it, so a workspace that never chose one is unchanged.
   */
  auxiliary: modelRefSchema.nullable().default(null),
  legacyCandidates: z.array(legacyModelCandidateSchema).max(20),
  library: z.array(modelLibraryItemSchema).max(MAX_LIBRARY_MODELS),
  // Keyed by `provider:model`, so two providers offering the same underlying
  // model keep their own user-supplied rates.
  // Cached input is priced separately because providers bill it differently.
// Both stay nullable: an unset cache rate falls back to the input rate, so an
// existing configuration keeps meaning exactly what it meant before.
  rates: z.record(preferenceModelKey, z.strictObject({
    inputPerMillion: price,
    outputPerMillion: price,
    perRequest: price,
    cacheReadPerMillion: price.nullish(),
    cacheWritePerMillion: price.nullish(),
  })).refine(value => Object.keys(value).length <= 100),
  backupRetentionDays: z.number().int().min(1).max(365),
  backupMaxCount: z.number().int().min(2).max(20),
  /**
   * Whether the model should reason before answering, and how hard.
   *
   * It is a request-level setting, so it is stored per workspace rather than
   * per model: a model that has no notion of it ignores it. The default
   * matches what a reasoning model does on its own, so an existing workspace
   * keeps behaving the same and no stored document has to be rewritten.
   */
  /**
   * How the assistant should address the user and answer. A personal
   * preference, not an account: it changes the prompt and nothing else.
   */
  persona: z.strictObject({
    name: z.string().max(60).default(""),
    language: z.string().max(40).default(""),
    answerStyle: z.string().max(200).default(""),
    notes: z.string().max(1000).default(""),
  }).default({ name: "", language: "", answerStyle: "", notes: "" }),
  thinking: z.strictObject({
    enabled: z.boolean().default(true),
    effort: z.enum(["low", "high", "max"]).nullable().default(null),
  }).default({ enabled: true, effort: null }),
};

const previousLibraryItem = modelLibraryItemSchema.extend({
  modes: z.array(z.enum(previousLibraryModes)).min(1).max(previousLibraryModes.length),
});
const previousCandidate = legacyModelCandidateSchema.extend({ mode: z.enum(previousLibraryModes) });
const currentPreferences = z.strictObject(preferencesShape);
const version3Preferences = currentPreferences.extend({
  version: z.literal(3),
  defaultMode: z.enum(previousModelModes),
  video: modePreference,
  legacyCandidates: z.array(previousCandidate).max(20),
  library: z.array(previousLibraryItem).max(1000),
});

type StoredSelections = Pick<z.infer<typeof version3Preferences>, "library" | "chat" | "image" | "embedding" | "auxiliary">
  & { video?: z.infer<typeof modePreference> };

// Check the original references before dropping a retired capability. A broken
// document must fail validation even when only a retired selection is invalid.
function validateSelections(settings: StoredSelections, context: z.RefinementCtx) {
  const library = new Map(settings.library.map(item => [modelRefKey(item), item]));
  const issue = (path: (string | number)[], message: string) => context.addIssue({ code: "custom", path, message });
  if (library.size !== settings.library.length) issue(["library"], "Duplicate models in library");
  for (const mode of previousModelModes) {
    const preference = settings[mode];
    if (!preference) continue;
    for (const field of ["model", "fallback"] as const) {
      const ref = preference[field];
      if (ref && !library.get(modelRefKey(ref))?.modes.includes(mode)) issue([mode, field], `${t("lib.models.modelWord")} ${ref.modelId} ${t("lib.models.notYetAdded")}${mode}${t("lib.models.notYetAddedSuffix")}`);
    }
    if (preference.model && sameRef(preference.model, preference.fallback)) issue([mode, "fallback"], t("lib.models.fallbackMustDiffer"));
  }
  if (settings.embedding && !library.get(modelRefKey(settings.embedding))?.modes.includes("embedding")) issue(["embedding"], t("lib.models.embeddingNotAdded"));
  if (settings.auxiliary && !library.get(modelRefKey(settings.auxiliary))?.modes.includes("chat")) issue(["auxiliary"], t("lib.models.auxiliaryNotAdded"));
}
export const preferencesSchema = currentPreferences.superRefine(validateSelections);
const previousPreferencesSchema = version3Preferences.superRefine(validateSelections);
export type ModelPreferences = z.infer<typeof preferencesSchema>;

/**
 * The library era, before model references were provider-qualified. Every entry
 * in it was reached through OpenRouter, so the conversion is a relabelling
 * rather than a guess — which is why these are read as `openrouter` and never
 * silently redirected to a direct provider.
 */
export const providerAgnosticPreferencesSchema = z.strictObject({
  version: z.literal(2),
  defaultMode: z.enum(previousModelModes),
  chat: z.strictObject({ modelId: z.string().max(200).nullable(), fallbackId: z.string().max(200).nullable() }),
  image: z.strictObject({ modelId: z.string().max(200).nullable(), fallbackId: z.string().max(200).nullable() }),
  video: z.strictObject({ modelId: z.string().max(200).nullable(), fallbackId: z.string().max(200).nullable() }),
  embeddingModelId: z.string().max(200).nullable(),
  legacyCandidates: z.array(previousCandidate).max(20).optional(),
  library: z.array(previousLibraryItem).max(1000),
  rates: preferencesShape.rates,
  backupRetentionDays: preferencesShape.backupRetentionDays,
  backupMaxCount: preferencesShape.backupMaxCount,
});

export const legacyPreferencesSchema = z.strictObject({
  version: z.literal(1),
  defaultMode: z.enum(previousModelModes),
  chat: z.strictObject({ modelId: z.string().max(200), fallbackId: z.string().max(200).nullable() }),
  image: z.strictObject({ modelId: z.string().max(200), fallbackId: z.string().max(200).nullable() }),
  video: z.strictObject({ modelId: z.string().max(200), fallbackId: z.string().max(200).nullable() }),
  rates: preferencesShape.rates,
  backupRetentionDays: preferencesShape.backupRetentionDays,
  backupMaxCount: preferencesShape.backupMaxCount,
});

export const storedModelPreferencesSchema = z.discriminatedUnion("version", [
  preferencesSchema, previousPreferencesSchema, providerAgnosticPreferencesSchema, legacyPreferencesSchema,
]);

export function defaultModelPreferences(): ModelPreferences {
  return {
    version: 4,
    contextLimits: {},
    callLimits: preferencesShape.callLimits.parse(undefined),
    defaultMode: "chat",
    chat: { model: null, fallback: null },
    image: { model: null, fallback: null },
    embedding: null,
    auxiliary: null,
    legacyCandidates: [],
    library: [],
    rates: {},
    backupRetentionDays: 30,
    backupMaxCount: 10,
    thinking: { enabled: true, effort: null },
    persona: { name: "", language: "", answerStyle: "", notes: "" },
  };
}

const ref = (modelId: string | null | undefined): ModelRef | null =>
  modelId ? { providerId: "openrouter", modelId } : null;

/**
 * Whether a stored rate key already names the provider it belongs to.
 *
 * A colon cannot decide this on its own: an OpenRouter model id is
 * `vendor/model` and commonly carries a variant suffix after a colon
 * (`…:free`, `…:online`), so a bare legacy id contains one too. Only a known
 * provider id in front of the first colon marks the key as qualified — no
 * OpenRouter vendor is named after a provider and followed by `:`.
 */
function isProviderQualifiedRateKey(key: string) {
  const separator = key.indexOf(":");
  return separator > 0 && providerIdSchema.safeParse(key.slice(0, separator)).success;
}

const qualifyRateKey = (key: string) => (isProviderQualifiedRateKey(key) ? key : `openrouter:${key}`);

function upgradeProviderAgnosticSettings(legacy: z.infer<typeof providerAgnosticPreferencesSchema>) {
  const modes = Object.fromEntries(previousModelModes.map(mode => [mode, {
    model: ref(legacy[mode].modelId),
    fallback: ref(legacy[mode].fallbackId),
  }]));

  return previousPreferencesSchema.parse({
    ...defaultModelPreferences(),
    version: 3,
    defaultMode: legacy.defaultMode,
    ...modes,
    embedding: ref(legacy.embeddingModelId),
    legacyCandidates: legacy.legacyCandidates ?? [],
    library: legacy.library,
    rates: Object.fromEntries(Object.entries(legacy.rates).map(([key, rate]) => [qualifyRateKey(key), rate])),
    backupRetentionDays: legacy.backupRetentionDays,
    backupMaxCount: legacy.backupMaxCount,
  });
}

// Provider-qualified overrides. Null means the chat selection is no longer valid.
type LegacyChatListings = ReadonlyMap<string, { supportsImageInput: boolean } | null>;

function upgradeLibrarySettings(
  { video: _video, ...saved }: z.infer<typeof previousPreferencesSchema>,
  listings: LegacyChatListings,
): ModelPreferences {
  const excluded = new Set<string>();
  const library = saved.library.flatMap(item => {
    const key = modelRefKey(item);
    const chat = listings.get(key);
    const dropChat = chat === null || (item.modes.includes("video") && !chat);
    if (dropChat) excluded.add(key);
    const modes = [...new Set(item.modes.filter(mode => mode !== "video" && !(dropChat && mode === "chat")))];
    // Older libraries combined chat vision with reference support. When the
    // latter was true a detached backup cannot distinguish the two sources.
    const editor = modes.includes("image") && item.endpointImageInput === true;
    const supportsImageInput = chat?.supportsImageInput ?? (dropChat ? editor
      : item.supportsImageInput && !(editor && modes.includes("chat")));
    return modes.length ? [{ ...item, modes, supportsImageInput, supportsTools: !dropChat && item.supportsTools }] : [];
  });
  const chatSelection = (ref: ModelRef | null) => ref && excluded.has(modelRefKey(ref)) ? null : ref;
  return preferencesSchema.parse({
    ...saved,
    version: 4,
    defaultMode: activeModelMode(saved.defaultMode),
    chat: { model: chatSelection(saved.chat.model), fallback: chatSelection(saved.chat.fallback) },
    auxiliary: chatSelection(saved.auxiliary),
    library,
    legacyCandidates: saved.legacyCandidates.filter(item => item.mode !== "video" && (item.mode !== "chat" || chatSelection(item.ref) !== null)),
  });
}

/** Only persisted settings and backups may use earlier formats. */
export function upgradeModelPreferences(value: unknown, legacyEmbeddingModelId?: string): ModelPreferences {
  const legacy = storedModelPreferencesSchema.safeParse(value);
  if (!legacy.success) throw new Error("Unsupported model preference schema");
  return upgradeStoredModelPreferences(legacy.data, legacyEmbeddingModelId);
}

export function upgradeStoredModelPreferences(
  saved: z.infer<typeof storedModelPreferencesSchema>,
  legacyEmbeddingModelId?: string,
  listings: LegacyChatListings = new Map(),
): ModelPreferences {
  if (saved.version === 4) return saved;
  if (saved.version === 3) return upgradeLibrarySettings(saved, listings);
  if (saved.version === 2) return upgradeLibrarySettings(upgradeProviderAgnosticSettings(saved), listings);

  // Pre-library settings become migration candidates, never active models.
  const candidates = [
    ...modelModes.flatMap(mode => [saved[mode].modelId, saved[mode].fallbackId]
      .filter((modelId): modelId is string => Boolean(modelId))
      .map(modelId => ({ mode, ref: { providerId: "openrouter", modelId } as ModelRef }))),
    ...(legacyEmbeddingModelId && modelIdSchema.safeParse(legacyEmbeddingModelId).success
      ? [{ mode: "embedding" as const, ref: { providerId: "openrouter", modelId: legacyEmbeddingModelId } as ModelRef }]
      : []),
  ];
  const uniqueCandidates = [...new Map(candidates.map(candidate => [`${candidate.mode}:${modelRefKey(candidate.ref)}`, candidate])).values()].slice(0, 20);
  return preferencesSchema.parse({
    ...defaultModelPreferences(),
    defaultMode: activeModelMode(saved.defaultMode),
    legacyCandidates: uniqueCandidates,
    rates: Object.fromEntries(Object.entries(saved.rates).map(([key, rate]) => [qualifyRateKey(key), rate])),
    backupRetentionDays: saved.backupRetentionDays,
    backupMaxCount: saved.backupMaxCount,
  });
}

/** Historical uses remain in the library even after the connection withdraws an endpoint. */
export type ModelAccessIssue = "unconfigured" | "key" | "model";
export function modelAccessIssue(item: ModelLibraryItem | null | undefined, mode: LibraryMode): ModelAccessIssue | undefined {
  return item?.unconfigured ? "unconfigured" : item?.accessDenied?.[mode];
}

export function isModelModeAvailable(item: ModelLibraryItem, mode: LibraryMode) {
  return item.modes.includes(mode) && !item.unavailableModes?.includes(mode) && !modelAccessIssue(item, mode);
}

/** Membership survives credential changes and is required for explicit access checks. */
export function savedLibraryModel(preferences: ModelPreferences, mode: LibraryMode, reference: ModelRef | null | undefined) {
  if (!reference) return undefined;
  return preferences.library.find(item => item.providerId === reference.providerId && item.modelId === reference.modelId
    && item.modes.includes(mode) && !item.unavailableModes?.includes(mode));
}

export function libraryModel(preferences: ModelPreferences, mode: LibraryMode, reference: ModelRef | null | undefined) {
  const item = savedLibraryModel(preferences, mode, reference);
  return modelAccessIssue(item, mode) ? undefined : item;
}
