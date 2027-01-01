import { randomUUID } from "node:crypto";
import { db } from "@/db";
import { ApiError, normalizeApiError } from "@/lib/server/api-error";
import { getModelPreferences } from "@/lib/models/preferences";
import { dataRequestContext } from "@/lib/server/data-operations";
import { budgetDay } from "./call-controls";
import { modelCallSource, type CallSource } from "./call-context";
import { releaseForAttempt } from "./call-slots";
import { isContextOverflow } from "./context-overflow";
import { recordModelAccess, type ModelAccess } from "./access";
import { providerAccessFailure } from "./providers/access-failure";
import { announceModelAccessChange } from "@/lib/conversations/events";
import type { LibraryMode, ModelPreferences } from "@/lib/models/preferences-schema";

function finite(value: unknown): number | null { return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null; }
function object(value: unknown): Record<string, unknown> { return value && typeof value === "object" ? value as Record<string, unknown> : {}; }
export function modelErrorCode(error: unknown) {
  if (object(error).statusCode === 404) return "MODEL_UNAVAILABLE";
  if (object(error).name === "AbortError") return "ABORTED";
  const code = normalizeApiError(error).code;
  return code === "INTERNAL_ERROR" ? "UPSTREAM_FAILED" : code;
}
export function canFallback(error: unknown, signal?: AbortSignal) {
  if (providerAccessFailure(error)) return false;
  if (error instanceof ApiError && !["UPSTREAM_FAILED", "SERVICE_UNAVAILABLE", "RATE_LIMITED"].includes(error.code)) return false;
  if (signal?.aborted || object(error).name === "AbortError" || object(error).name === "TimeoutError") return false;
  // Only the step planner can shrink a refused prompt. Some stream errors
  // identify the window limit without carrying an HTTP status.
  if (isContextOverflow(error)) return false;
  const status = finite(object(error).statusCode);
  return status === null || status === 402 || status === 404 || status === 429 || status >= 500;
}
export function usageCost(mode: LibraryMode, usage: unknown, metadata: unknown, rate?: ModelPreferences["rates"][string]) {
  const values = object(usage);
  const input = object(values.inputTokens);
  const inputTotal = finite(typeof values.inputTokens === "number" ? values.inputTokens : input.total ?? values.tokens);
  const outputTotal = finite(typeof values.outputTokens === "number" ? values.outputTokens : object(values.outputTokens).total);
  // The SDK moves provider cache counts into inputTokenDetails on each step.
  const details = object(values.inputTokenDetails);
  const cacheRead = finite(input.cacheRead ?? details.cacheReadTokens);
  const cacheWrite = finite(input.cacheWrite ?? details.cacheWriteTokens);
  const provider = object(object(metadata).openrouter);
  // OpenRouter fills both totals with zero when a non-streaming response omits
  // usage. An explicit usage record, including a zero count, retains its raw data.
  const missing = mode === "chat" && provider.usage != null && values.raw == null && inputTotal === 0 && outputTotal === 0;
  const inputTokens = missing ? null : inputTotal;
  const outputTokens = missing ? null : outputTotal;
  const openai = object(object(metadata).openai);
  const imageCost = (images: unknown) => mode === "image" && Array.isArray(images) ? object(images[0]).requestCost : undefined;
  const upstream = finite(provider.cost ?? object(provider.usage).cost ?? imageCost(provider.images))
    ?? finite(object(object(metadata).deepseek).cost)
    ?? finite(openai.cost ?? imageCost(openai.images)) ?? finite(object(object(metadata).anthropic).cost)
    ?? (mode === "chat" ? finite(object(values.raw).cost) : null);
  if (upstream !== null) return { inputTokens, outputTokens, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, costUsd: upstream, costSource: "provider" };
  let cost: number | null = null;
  if (rate && mode === "image" && rate.perRequest != null) cost = rate.perRequest;
  else if (rate && inputTokens !== null && rate.inputPerMillion != null && (mode === "embedding" || outputTokens !== null && rate.outputPerMillion != null)) {
    // OpenRouter includes writes in noCache. Derive disjoint counts from the
    // total and leave the estimate unknown if the split exceeds that total.
    const fresh = inputTokens - (cacheRead ?? 0) - (cacheWrite ?? 0);
    const readRate = rate.cacheReadPerMillion ?? rate.inputPerMillion;
    const writeRate = rate.cacheWritePerMillion ?? rate.inputPerMillion;
    if (fresh >= 0) cost = (fresh * rate.inputPerMillion + (cacheRead ?? 0) * readRate + (cacheWrite ?? 0) * writeRate + (outputTokens ?? 0) * (rate.outputPerMillion ?? 0)) / 1_000_000;
  }
  return { inputTokens, outputTokens, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, costUsd: cost, costSource: cost === null ? "unknown" : "configured" };
}
export async function recordModelAttempt(input: { attemptId?: string; access?: ModelAccess; verified?: boolean; source?: CallSource; requestId?: string; mode: LibraryMode; modelId: string; modelProvider?: string; started: number; usage?: unknown; metadata?: unknown; error?: unknown; fallback?: boolean; rate?: ModelPreferences["rates"][string] }) {
  // A waiter must see any refusal or released reservation before inheriting
  // this request's place. A submitted attempt may be billed even on error.
  const access = input.access?.submitted && (input.verified || providerAccessFailure(input.error)) ? input.access : undefined;
  const reservation = input.access?.reservation;
  const releaseDay = reservation && reservation.attemptId === input.attemptId && !input.access?.submitted
    && input.error !== undefined && input.usage == null ? reservation.day : undefined;
  let finished = access || releaseDay ? undefined : releaseForAttempt(input.attemptId);
  const errorCode = input.error === undefined ? null : modelErrorCode(input.error);
  const measured = usageCost(input.mode, input.usage, input.metadata, input.rate);
  // A failed or interrupted request may still have been billed. Never present
  // a configured per-request price as an observed charge for that failure.
  if (errorCode && measured.costSource === "configured") { measured.costUsd = null; measured.costSource = "unknown"; }
  try {
    const data = {
      source: input.source ?? modelCallSource(), requestId: input.requestId ?? dataRequestContext()?.requestId ?? randomUUID(), mode: input.mode, modelId: input.modelId, modelProvider: input.modelProvider ?? "openrouter",
      status: errorCode === "ABORTED" ? "aborted" : errorCode ? "error" : "success", errorCode, durationMs: Math.min(2_147_483_647, Math.max(0, Math.round(Date.now() - input.started))),
      // Spelled out rather than spread: the measured value carries the cache
      // split for display, and an unknown key here would fail the whole write.
      costUsd: measured.costUsd, costSource: measured.costSource,
      inputTokens: measured.inputTokens === null ? null : Math.min(2_147_483_647, Math.round(measured.inputTokens)),
      outputTokens: measured.outputTokens === null ? null : Math.min(2_147_483_647, Math.round(measured.outputTokens)),
      fallback: input.fallback ?? false,
    };
    if (input.attemptId) {
      // Admission owns the route as well as its caller. A late receipt
      // cannot retarget a pending request or block another model.
      const { source: _source, requestId: _request, modelProvider: _provider, modelId: _model,
        mode: _mode, fallback: _fallback, ...settlement } = data;
      const id = input.attemptId;
      let changed = false;
      // Only the writer that settled this attempt may add its measured values.
      // The owner comes from admission, even for cancellation outside the stream.
      await db.$transaction(async tx => {
        const [attempt] = await tx.modelRequest.updateManyAndReturn({
          where: { id, status: "pending" }, data: settlement,
          select: { usageId: true, modelProvider: true, modelId: true, mode: true, estimatedUsd: true },
        });
        if (!attempt) return;
        if (releaseDay && attempt.estimatedUsd) {
          await tx.$executeRaw`UPDATE model_call_days SET estimatedUsd = MAX(0, estimatedUsd - ${attempt.estimatedUsd}) WHERE day = ${releaseDay}`;
        }
        if (attempt.usageId) {
          const provider = data.costSource === "provider";
          const configured = data.costSource === "configured";
          await tx.turnUsage.updateMany({ where: { id: attempt.usageId }, data: {
            inputTokens: { increment: data.inputTokens ?? 0 },
            outputTokens: { increment: data.outputTokens ?? 0 },
            knownInput: { increment: Number(data.inputTokens !== null) },
            knownOutput: { increment: Number(data.outputTokens !== null) },
            providerCalls: { increment: Number(provider) },
            configuredCalls: { increment: Number(configured) },
            providerUsd: { increment: provider ? data.costUsd! : 0 },
            configuredUsd: { increment: configured ? data.costUsd! : 0 },
          } });
          if (data.costUsd) await tx.agentRun.updateMany({
            where: { id: attempt.usageId }, data: { spentCostUsd: { increment: data.costUsd } },
          });
        }
        if (access && access.mode === attempt.mode && access.ref.providerId === attempt.modelProvider && access.ref.modelId === attempt.modelId
          && data.mode === attempt.mode && data.modelProvider === attempt.modelProvider && data.modelId === attempt.modelId) {
          changed = await recordModelAccess(tx, access, input.error, input.verified === true);
        }
      });
      if (access || releaseDay) finished = releaseForAttempt(id);
      if (changed) announceModelAccessChange();
    }
    else await db.modelRequest.create({ data });
    await db.modelRequest.deleteMany({ where: { status: { not: "pending" }, createdAt: { lt: new Date(Date.now() - 90 * 86_400_000) } } });
    const boundary = await db.modelRequest.findMany({ where: { status: { not: "pending" } }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: 5000, take: 1, select: { id: true, createdAt: true } });
    if (boundary[0]) await db.modelRequest.deleteMany({ where: { status: { not: "pending" }, OR: [{ createdAt: { lt: boundary[0].createdAt } }, { createdAt: boundary[0].createdAt, id: { lte: boundary[0].id } }] } });
  } catch (error) {
    console.error("model.usage.write_failed");
    if (input.verified && !finished) throw error;
  } finally { (finished ?? releaseForAttempt(input.attemptId))?.(); }
}
export async function usageSummary(source?: CallSource) {
  const since = new Date(Date.now() - 30 * 86_400_000);
  const where = { createdAt: { gte: since }, ...(source ? { source } : {}) };
  const [recent, totals, unknown] = await Promise.all([
    db.modelRequest.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 100, select: { id: true, source: true, estimatedUsd: true, requestId: true, mode: true, modelId: true, modelProvider: true, status: true, durationMs: true, inputTokens: true, outputTokens: true, costUsd: true, costSource: true, errorCode: true, fallback: true, createdAt: true } }),
    db.modelRequest.aggregate({ where, _count: true, _sum: { inputTokens: true, outputTokens: true, costUsd: true } }),
    db.modelRequest.count({ where: { ...where, costUsd: null } }),
  ]);
  const preferences = await getModelPreferences();
  const day = budgetDay(new Date(), preferences.callLimits.timeZone);
  const counter = await db.modelCallDay.findUnique({ where: { day } });
  const active = await db.modelRequest.count({ where: { status: "pending" } });
  return { controls: { ...preferences.callLimits, day, calls: counter?.calls ?? 0, estimatedUsd: counter?.estimatedUsd ?? 0, active }, recent, totals: { requests: totals._count, inputTokens: totals._sum.inputTokens, outputTokens: totals._sum.outputTokens, costUsd: totals._sum.costUsd, unknownCostRequests: unknown }, days: 30 };
}
export async function requestPricing() { return (await getModelPreferences()).rates; }
