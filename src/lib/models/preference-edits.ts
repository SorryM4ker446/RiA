import { z } from "zod";
import { callLimitRanges, modelModes, modelRefSchema, preferenceModelKey, type ModelPreferences, type ModelRef } from "./preferences-schema";

// Model references are indivisible. Map keys are literal IDs, including any
// dots or slashes, never expressions for walking an arbitrary object.
const modelKey = preferenceModelKey.refine(key => !Object.hasOwn(Object.prototype, key));
const path = z.union([
  z.tuple([z.enum(["backupRetentionDays", "backupMaxCount", "defaultMode", "embedding", "auxiliary"])]),
  z.tuple([z.enum(modelModes), z.enum(["model", "fallback"])]),
  z.tuple([z.literal("thinking"), z.enum(["enabled", "effort"])]),
  z.tuple([z.literal("persona"), z.enum(["name", "language", "answerStyle", "notes"])]),
  z.tuple([z.literal("callLimits"), z.enum(["timeZone", ...Object.keys(callLimitRanges)])]),
  z.tuple([z.literal("contextLimits"), modelKey, z.enum(["contextLength", "maxOutputTokens"])]),
  z.tuple([z.literal("rates"), modelKey, z.enum(["inputPerMillion", "outputPerMillion", "perRequest", "cacheReadPerMillion", "cacheWritePerMillion"])]),
]);
const value = z.union([z.string(), z.number(), z.boolean(), modelRefSchema, z.null()]);
const mode = z.enum(modelModes);
export const preferencePatch = z.strictObject({
  changes: z.array(z.strictObject({ path, before: value, after: value })
    .refine(change => change.path[0] !== "defaultMode" || (mode.safeParse(change.before).success && mode.safeParse(change.after).success)))
    .refine(rows => new Set(rows.map(row => JSON.stringify(row.path))).size === rows.length)
    .transform(rows => rows as Change[]),
});

type Editable = Partial<Omit<ModelPreferences, "version" | "library" | "legacyCandidates" | "callLimits">>
  & { callLimits?: Partial<ModelPreferences["callLimits"]> };
type Change = { path: string[]; before: unknown; after: unknown };
const same = (a: unknown, b: unknown) => a === b || (typeof a === "object" && typeof b === "object" && JSON.stringify(a) === JSON.stringify(b));

function fieldValue(settings: ModelPreferences, path: string[]) {
  let value: unknown = settings;
  for (const key of path) value = (value as Record<string, unknown> | undefined)?.[key];
  return value ?? null;
}

/** Compare only the form's fields. An unset rate or context limit means automatic. */
export function preferenceChanges(base: Editable, draft: Editable) {
  const changes: Change[] = [];
  function compare(path: string[], before: unknown, after: unknown) {
    if (same(before, after)) return;
    const reference = path[0] === "embedding" || path[0] === "auxiliary"
      || (path.length === 2 && modelModes.some(mode => mode === path[0]));
    if (after && typeof after === "object" && !reference) {
      const previous = before as Record<string, unknown> | undefined;
      for (const [key, next] of Object.entries(after)) compare([...path, key], previous?.[key] ?? null, next);
    } else changes.push({ path, before, after });
  }
  for (const [key, next] of Object.entries(draft)) {
    if (key !== "version" && key !== "library" && key !== "legacyCandidates") compare([key], base[key as keyof Editable], next);
  }
  return changes;
}

function copyFields(current: ModelPreferences, changes: Change[], side: "before" | "after") {
  const next = { ...current, rates: { ...current.rates }, contextLimits: { ...current.contextLimits } };
  for (const change of changes) {
    const [section, key, field] = change.path;
    const value = change[side];
    if (field) {
      if (section === "rates") {
        const rate = next.rates[key] ?? { inputPerMillion: null, outputPerMillion: null, perRequest: null };
        next.rates[key] = { ...rate, [field]: value };
      } else {
        const limits = next.contextLimits[key] ?? { contextLength: null, maxOutputTokens: null };
        next.contextLimits[key] = { ...limits, [field]: value };
      }
    } else if (key) {
      const group = next[section as keyof ModelPreferences];
      Object.assign(next, { [section]: { ...group as object, [key]: value } });
    } else Object.assign(next, { [section]: value });
  }
  return next;
}

/** Catalog updates may refresh other preferences. Preserve both sides of
 * outstanding edits so that a refresh cannot acknowledge a conflicting save. */
export function refreshPreferences(base: ModelPreferences, draft: ModelPreferences, latest: ModelPreferences,
  local?: { defaulted: string[] } | { removed: ModelRef }) {
  const edits = preferenceChanges(base, draft).filter(change =>
    !local || !("removed" in local) || !same(change.after, local.removed));
  // Only acknowledge changes made by this window's own library operation.
  const pending = edits.filter(({ path, before }) => {
    if (!local) return true;
    if ("defaulted" in local) return path[1] !== "model" || !local.defaulted.includes(path[0]);
    if (!same(before, local.removed)) return true;
    return fieldValue(latest, path) !== null;
  });
  return { base: copyFields(latest, pending, "before"), draft: copyFields(latest, edits, "after") };
}

/** Apply validated edits to the latest document. Return no partial result on a conflict. */
export function mergePreferenceChanges(current: ModelPreferences, changes: z.infer<typeof preferencePatch>["changes"]) {
  const pending: Change[] = [];
  for (const change of changes) {
    const actual = fieldValue(current, change.path);
    if (same(actual, change.after)) continue;
    if (!same(actual, change.before)) return null;
    pending.push(change);
  }
  const next = copyFields(current, pending, "after");
  // An empty override uses the same defaults as an absent key. Reclaim
  // those slots, including older empty rows, before checking map capacity.
  for (const section of ["rates", "contextLimits"] as const) {
    if (!changes.some(change => change.path[0] === section)) continue;
    const entries = next[section];
    for (const [key, fields] of Object.entries(entries)) {
      if (Object.values(fields).every(value => value == null)) delete entries[key];
    }
  }
  return next;
}
