import { estimateAdmissionInput } from "./input-size";
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { db } from "@/db";
import { ApiError } from "@/lib/server/api-error";
import { dataRequestContext } from "@/lib/server/data-operations";
import { getModelPreferences } from "@/lib/models/preferences";
import { modelRefKey, defaultModelPreferences, upgradeModelPreferences, type LibraryMode, type ModelRef } from "@/lib/models/preferences-schema";
import { currentUsageStage, internalModelRoute, isBackgroundCall, modelCallSource, type CallSource } from "./call-context";
import { holdForAttempt, slotForCall } from "./call-slots";
import { assertModelAccess, captureModelAccess, MODEL_ACCESS_ID, type AccessIntent, type ModelAccess, type ModelConnection } from "./access";

import { t } from "@/lib/locale";
export function budgetDay(now: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const part = (name: string) => parts.find(value => value.type === name)!.value;
  return `${part("year")}-${part("month")}-${part("day")}:${timeZone}`;
}
export function estimatedCallCost(prompt: unknown, maxOutputTokens: number | undefined, rate: Awaited<ReturnType<typeof getModelPreferences>>["rates"][string] | undefined, tools?: readonly unknown[]): number | null {
  if (!rate || rate.inputPerMillion == null || rate.outputPerMillion == null || maxOutputTokens == null) return null;
  const input = estimateAdmissionInput(prompt, tools);
  return (input * Math.max(rate.inputPerMillion, rate.cacheReadPerMillion ?? 0, rate.cacheWritePerMillion ?? 0) + maxOutputTokens * rate.outputPerMillion) / 1_000_000;
}
export async function beginModelAttempt(input: { mode: LibraryMode; ref: ModelRef; prompt?: unknown; tools?: readonly unknown[]; maxOutputTokens?: number; fallback?: boolean; fallbackFrom?: ModelConnection; source?: CallSource; background?: boolean; signal?: AbortSignal; intent?: AccessIntent; credential?: string | null }) {
  input.signal?.throwIfAborted();
  const access = captureModelAccess(input.ref, input.mode, input.intent);
  if (input.credential !== undefined) access.revision = input.credential;
  access.fallbackFrom = input.fallbackFrom;
  if (access.mode === "chat" && access.intent === "call") access.internal = internalModelRoute();
  const source = input.source ?? modelCallSource();
  const background = isBackgroundCall(source, input.background);
  // A place for the call: the turn's own when it is part of one, otherwise one
  // of its own, waited for when all are taken. Given back when the attempt is
  // recorded (recordModelAttempt), or here when it is not admitted.
  const slot = await slotForCall(background || source === "embedding" ? "background" : "foreground", input.signal);
  try {
    const admitted = await admit(input, source, background, access);
    holdForAttempt(admitted.id, slot.release);
    return admitted;
  } catch (error) {
    slot.release();
    throw error;
  }
}

async function admit(input: { mode: LibraryMode; ref: ModelRef; prompt?: unknown; tools?: readonly unknown[]; maxOutputTokens?: number; fallback?: boolean; signal?: AbortSignal }, source: CallSource, background: boolean, access: ModelAccess) {
  const now = new Date(), id = randomUUID();
  return db.$transaction(async tx => {
    // Acquire SQLite's writer before reading counters, so concurrent admissions
    // cannot both spend the same remaining background allowance. How many calls
    // run at once is decided before this, by the places (call-slots).
    await tx.$executeRaw`INSERT OR IGNORE INTO model_call_days (day, calls, estimatedUsd) VALUES ('lock', 0, 0)`;
    await tx.$executeRaw`UPDATE model_call_days SET calls = calls WHERE day = 'lock'`;
    const rows = await tx.workspacePreference.findMany({ where: { id: { in: ["local", MODEL_ACCESS_ID] } } });
    const stored = rows.find(row => row.id === "local");
    const preferences = stored ? upgradeModelPreferences(stored.settings) : defaultModelPreferences();
    assertModelAccess(access, rows.find(row => row.id === MODEL_ACCESS_ID)?.settings, preferences);
    const limits = preferences.callLimits;
    const rate = preferences.rates[modelRefKey(input.ref)];
    const isImage = input.mode === "image";
    let estimate: number | null;
    if (isImage) estimate = rate?.perRequest ?? null;
    else if (input.mode === "embedding") estimate = rate?.inputPerMillion == null
      ? null : estimateAdmissionInput(input.prompt) * rate.inputPerMillion / 1_000_000;
    else estimate = estimatedCallCost(input.prompt, input.maxOutputTokens, rate, input.tools);
    if (background) {
      if ((limits.backgroundMaxEstimatedUsd !== null || limits.backgroundDailyEstimatedUsd !== null) && estimate === null) {
        const key = isImage ? "errors.backgroundCostLimitsConfigureMediaRate"
          : input.mode === "embedding" ? "errors.backgroundCostLimitsConfigureEmbeddingRate"
          : "errors.backgroundCostLimitsAreEnabledConfigureModelInput";
        throw new ApiError({ code: "BACKGROUND_LIMIT", message: t(key) });
      }
      if (limits.backgroundMaxEstimatedUsd !== null && estimate! > limits.backgroundMaxEstimatedUsd) {
        throw new ApiError({ code: "BACKGROUND_LIMIT", message: t("errors.estimatedBackgroundCallCostExceedsThePerCall") });
      }
      // The daily count is of task runs, admitted once per run by
      // `admitBackgroundRun`; a run may make several calls. Calls are held to the
      // money ceilings here.
      const day = budgetDay(now, limits.timeZone);
      const counter = await tx.modelCallDay.upsert({ where: { day }, create: { day }, update: {} });
      if (limits.backgroundDailyEstimatedUsd !== null && counter.estimatedUsd + estimate! > limits.backgroundDailyEstimatedUsd) {
        throw new ApiError({ code: "BACKGROUND_LIMIT", message: t("server.background.dailyLimit") });
      }
      // Reserve before submission. Only a confirmed local stop may release
      // the estimate, using the original budget day even if settings change.
      await tx.modelCallDay.update({ where: { day }, data: { estimatedUsd: { increment: estimate ?? 0 } } });
      if (estimate) access.reservation = { attemptId: id, day };
    }
    input.signal?.throwIfAborted();
    const stage = currentUsageStage();
    if (stage) await tx.turnUsage.upsert({
      where: { id: stage.id },
      create: { id: stage.id, chatId: stage.chatId, calls: 1 },
      update: { calls: { increment: 1 } },
    });
    input.signal?.throwIfAborted();
    await tx.modelRequest.create({ data: { id, usageId: stage?.id, requestId: dataRequestContext()?.requestId ?? randomUUID(), source, mode: input.mode, modelId: input.ref.modelId, modelProvider: input.ref.providerId,
      status: "pending", durationMs: 0, costSource: "unknown", estimatedUsd: estimate, fallback: input.fallback ?? false, createdAt: now } });
    await tx.modelCallDay.deleteMany({ where: { day: { lt: new Date(now.getTime() - 90 * 86_400_000).toISOString().slice(0, 10) } } });
    return { id, rate, access };
  });
}

/** Run once at service startup, before accepting requests. Never replay calls. */
export async function recoverModelAttempts() {
  return db.modelRequest.updateMany({ where: { status: "pending" }, data: { status: "interrupted", errorCode: "PROCESS_INTERRUPTED", costUsd: null, costSource: "unknown" } });
}

/**
 * Admit one run of a task that started on its own, counted against the day.
 *
 * A run is what the user schedules and can reason about; one run may make
 * several model calls as it uses tools, so the daily allowance counts runs,
 * and each call within it is still held to the money ceilings above. A run the
 * user starts by hand is not background work and is not counted. The count is
 * taken under the same writer lock as call admission, so two runs starting
 * together cannot both take the last place.
 */
export async function admitBackgroundRun(now = new Date(), tx?: Prisma.TransactionClient): Promise<{ admitted: boolean; limit: number }> {
  // A first run commits its conversation and its daily place together.
  if (!tx) return db.$transaction(client => admitBackgroundRun(now, client));
  await tx.$executeRaw`INSERT OR IGNORE INTO model_call_days (day, calls, estimatedUsd) VALUES ('lock', 0, 0)`;
  await tx.$executeRaw`UPDATE model_call_days SET calls = calls WHERE day = 'lock'`;
  const stored = await tx.workspacePreference.findUnique({ where: { id: "local" } });
  const limits = (stored ? upgradeModelPreferences(stored.settings) : defaultModelPreferences()).callLimits;
  const day = budgetDay(now, limits.timeZone);
  const counter = await tx.modelCallDay.upsert({ where: { day }, create: { day }, update: {} });
  if (counter.calls >= limits.backgroundDailyCalls) return { admitted: false, limit: limits.backgroundDailyCalls };
  await tx.modelCallDay.update({ where: { day }, data: { calls: { increment: 1 } } });
  return { admitted: true, limit: limits.backgroundDailyCalls };
}
