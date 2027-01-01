import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { db } from "@/db";
import { announceModelAccessChange } from "@/lib/conversations/events";
import { t } from "@/lib/locale";
import { ApiError } from "@/lib/server/api-error";
import { credentialRevision } from "./catalog-snapshot";
import { offlineEmbeddingModel } from "./offline-embedding";
import { libraryModes, MAX_LIBRARY_MODELS, modelAccessIssue, modelIdSchema, modelRefKey, providerIdSchema, savedLibraryModel,
  type LibraryMode, type ModelLibraryItem, type ModelPreferences, type ModelRef, type ProviderId } from "./preferences-schema";
import { modelAccessError, providerAccessFailure } from "./provider-errors";

// Access belongs to this installation's credential, never to portable preferences.
export const MODEL_ACCESS_ID = "local.modelAccess";
const evidence = z.object({
  providerId: providerIdSchema, revision: z.string(),
  target: z.object({ mode: z.enum(libraryModes), modelId: modelIdSchema }).nullable(),
  denied: z.boolean(), service: z.string(), order: z.number().int(),
});
type Evidence = z.infer<typeof evidence>;
const records = z.array(evidence);
const clock = ((globalThis as { riaAccessClock?: { service: string; order: number } }).riaAccessClock
  ??= { service: randomUUID(), order: 0 });

function currentEvidence(value: unknown) {
  const revisions = new Map<ProviderId, string | null>();
  return records.parse(value ?? []).filter(row => {
    if (!revisions.has(row.providerId)) revisions.set(row.providerId, credentialRevision(row.providerId));
    return revisions.get(row.providerId) === row.revision;
  });
}

function accessLookup(entries: Evidence[]) {
  const keys = new Set<ProviderId>(), models = new Set<string>();
  const verified = new Set<string>();
  for (const row of entries) {
    if (row.target && !row.denied) verified.add(`${row.providerId}:${row.target.mode}:${row.target.modelId}`);
    if (!row.denied) continue;
    if (!row.target) keys.add(row.providerId);
    else models.add(`${row.providerId}:${row.target.mode}:${row.target.modelId}`);
  }
  return (ref: ModelRef, mode: LibraryMode) => {
    if (keys.has(ref.providerId)) return "key" as const;
    const key = `${ref.providerId}:${mode}:${ref.modelId}`;
    if (models.has(key)) return "model" as const;
    return verified.has(key) ? "verified" as const : undefined;
  };
}

/** Reuse the same evidence for the stored library and any model being
 * added to it within this read or transaction. */
export function modelAccessSnapshot(value: unknown) {
  const lookup = accessLookup(currentEvidence(value));
  const configured = new Map<ProviderId, boolean>();
  const offline = offlineEmbeddingModel();
  return (item: ModelLibraryItem) => {
    if (!configured.has(item.providerId)) configured.set(item.providerId, credentialRevision(item.providerId) !== null);
    delete item.unconfigured;
    delete item.accessDenied;
    delete item.verifiedModes;
    if (offline && item.modes.length === 1 && item.modes[0] === "embedding" && modelRefKey(item) === modelRefKey(offline)) return;
    if (!configured.get(item.providerId)) {
      item.unconfigured = true;
      return;
    }
    for (const mode of item.modes) {
      const state = lookup(item, mode);
      if (state === "verified") (item.verifiedModes ??= []).push(mode);
      else if (state) (item.accessDenied ??= {})[mode] = state;
    }
  };
}

export type AccessIntent = "call" | "search" | "verify" | "draft";
export type ModelConnection = { ref: ModelRef; revision: string | null };
export type InternalModelRoute = { source: ModelConnection; main: ModelConnection; via: "auxiliary" | "previous" };
export type ModelAccess = ModelConnection & {
  mode: LibraryMode; intent: AccessIntent; submitted?: number; signal?: AbortSignal; fallbackFrom?: ModelConnection;
  internal?: InternalModelRoute;
  reservation?: { attemptId: string; day: string };
};

export function captureModelAccess(ref: ModelRef, mode: LibraryMode, intent: AccessIntent = "call"): ModelAccess {
  return { ref: { providerId: ref.providerId, modelId: ref.modelId }, mode, intent,
    revision: intent === "draft" ? null : credentialRevision(ref.providerId) };
}

export function assertCurrentCredential(providerId: ProviderId, revision: string | null, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (revision !== credentialRevision(providerId)) {
    throw new ApiError({ code: "CONFLICT", message: t("models.access.changed") });
  }
}

export function assertInternalRoute(route: InternalModelRoute, preferences?: ModelPreferences) {
  const { source, main, via } = route;
  assertCurrentCredential(source.ref.providerId, source.revision);
  assertCurrentCredential(main.ref.providerId, main.revision);
  const expected = via === "auxiliary" ? modelRefKey(source.ref) : null;
  const current = preferences?.auxiliary ? modelRefKey(preferences.auxiliary) : null;
  if (!preferences || expected !== current || !savedLibraryModel(preferences, "chat", source.ref)) {
    throw new ApiError({ code: "CONFLICT", message: t("models.access.changed") });
  }
}

export function assertModelAccess(access: ModelAccess, value: unknown, preferences?: ModelPreferences) {
  if (access.intent === "draft") return;
  assertCurrentCredential(access.ref.providerId, access.revision, access.signal);
  if (access.intent === "verify") return;
  const lookup = accessLookup(currentEvidence(value));
  const check = (ref: ModelRef) => {
    const state = (preferences && modelAccessIssue(savedLibraryModel(preferences, access.mode, ref), access.mode))
      ?? lookup(ref, access.mode);
    if (state && state !== "verified") throw modelAccessError(state, ref);
  };
  if (access.internal) {
    // A summary or planner may make several attempts, including a retry
    // on the main model and that model's own configured fallback.
    assertInternalRoute(access.internal, preferences);
    check(access.internal.source.ref);
  }
  const primary = access.fallbackFrom;
  if (primary) {
    // A transient failure can trigger a second submission much later. Only
    // the still-authorized route may receive the original prompt or images.
    assertCurrentCredential(primary.ref.providerId, primary.revision);
    check(primary.ref);
    const fallback = access.mode !== "embedding" && preferences?.[access.mode].fallback;
    if (!fallback || modelRefKey(fallback) !== modelRefKey(access.ref) || !preferences
      || !savedLibraryModel(preferences, access.mode, primary.ref)) {
      throw new ApiError({ code: "CONFLICT", message: t("models.access.changed") });
    }
  }
  check(access.ref);
}

// Authorization can change while waiting for a slot, preparing files or
// checking a task's permissions. Only a submitted request can affect access.
export async function beforeModelSubmission(access: ModelAccess, signal?: AbortSignal, current?: ModelPreferences) {
  signal?.throwIfAborted();
  // Library callers already read the credential evidence and capabilities
  // together. A connection probe can target an ID outside the library.
  const evidence = current || access.intent === "verify" || access.intent === "draft" ? undefined
    : await db.workspacePreference.findUnique({ where: { id: MODEL_ACCESS_ID } });
  signal?.throwIfAborted();
  assertModelAccess(access, evidence?.settings, current);
  access.signal = signal;
  access.submitted = ++clock.order;
}

/** A free listing can establish a rejected credential, never model permission. */
export function catalogAccess(providerId: ProviderId) {
  const revision = credentialRevision(providerId);
  const order = ++clock.order;
  return async () => {
    if (!revision || revision !== credentialRevision(providerId)) return;
    const changed = await db.$transaction(async tx => {
      // Take the same SQLite writer as attempt settlement before reading the evidence.
      await tx.$executeRaw`UPDATE account_preferences SET settings = settings WHERE id = ${MODEL_ACCESS_ID}`;
      if (revision !== credentialRevision(providerId)) return false;
      return saveEvidence(tx, { providerId, revision, order }, "key", null);
    });
    if (changed) announceModelAccessChange();
  };
}

/** Called only by the writer settling a pending, admitted attempt. */
export async function recordModelAccess(tx: Prisma.TransactionClient, access: ModelAccess, error: unknown, verified: boolean) {
  const { ref, mode, revision, submitted, intent } = access;
  if (!revision || !submitted || revision !== credentialRevision(ref.providerId)) return false;
  const failure = providerAccessFailure(error);
  const success = intent === "verify" && verified && error === undefined && !access.signal?.aborted;
  if (!success && (!failure || (intent === "search" && failure === "model"))) return false;
  return saveEvidence(tx, { providerId: ref.providerId, revision, order: submitted }, failure ?? "verified",
    { mode, modelId: ref.modelId }, access.signal);
}

async function saveEvidence(tx: Prisma.TransactionClient, request: Pick<Evidence, "providerId" | "revision" | "order">,
  outcome: "key" | "model" | "verified", model: Evidence["target"], signal?: AbortSignal) {
  const { providerId, revision, order } = request;
  const success = outcome === "verified";
  const rows = await tx.workspacePreference.findMany({ where: { id: { in: [MODEL_ACCESS_ID, "local"] } } });
  if (revision !== credentialRevision(providerId) || success && signal?.aborted) return false;
  const stored = rows.find(row => row.id === "local")?.settings as { library?: ModelRef[] } | undefined;
  const saved = new Set(stored?.library?.map(item => `${item.providerId}:${item.modelId}`));
  const previousSettings = rows.find(row => row.id === MODEL_ACCESS_ID)?.settings;
  const entries = currentEvidence(previousSettings);
  let changed = false;
  function save(target: Evidence["target"]) {
    const index = entries.findIndex(row => row.providerId === providerId && row.target?.mode === target?.mode
      && row.target?.modelId === target?.modelId);
    const previous = entries[index];
    // The most recent submission wins independently for the key and each
    // model use. A late refusal cannot undo a successful explicit recheck.
    if (previous?.service === clock.service && previous.order > order) return;
    const next = { providerId, revision, target, denied: !success, service: clock.service, order };
    if (index >= 0) entries.splice(index, 1);
    entries.push(next);
    if (previous?.denied !== next.denied) changed = true;
  }
  if (success || outcome === "key") save(null);
  // A saved connection can test a model before it is added or after it
  // was removed. Keep its latest result so that re-adding respects it.
  if (model && (success || outcome === "model")) save(model);
  // Bound off-library history without evicting any live selections.
  let detached = 0;
  const settings = entries.reverse().filter(row => !row.target || saved.has(`${row.providerId}:${row.target.modelId}`)
    || ++detached <= MAX_LIBRARY_MODELS * libraryModes.length).reverse();
  await tx.workspacePreference.upsert({ where: { id: MODEL_ACCESS_ID },
    create: { id: MODEL_ACCESS_ID, settings }, update: { settings } });
  if (revision !== credentialRevision(providerId) || success && signal?.aborted) {
    // Cancellation may arrive during the write. Restore this private row
    // under the same writer lock, keeping the completed request's receipt.
    if (previousSettings != null) {
      await tx.workspacePreference.update({ where: { id: MODEL_ACCESS_ID }, data: { settings: previousSettings } });
    } else await tx.workspacePreference.delete({ where: { id: MODEL_ACCESS_ID } });
    return false;
  }
  return changed;
}
