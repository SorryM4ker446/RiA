import { db } from "@/db";
import { resolveRunMessage } from "@/lib/agent/run-messages";
import { messageForDisplay } from "@/lib/conversations/message-view";
import { NextRequest } from "next/server";
import { z } from "zod";
import { requireLocalWorkspace } from "@/lib/local/workspace";
import { protectDataOperation } from "@/lib/server/data-operations";
import { ApiError, createApiErrorResponse, normalizeApiError } from "@/lib/server/api-error";
import { readJsonBody } from "@/lib/server/request-body";
import { enforceRateLimit } from "@/lib/server/rate-limit";
import { cancelRun } from "@/lib/agent/runs";
import { currentProcessStart, listRuns } from "@/lib/agent/run-history";
import { isTurnLive, stopTurn } from "@/lib/chat/live-turns";
import { getChat } from "@/lib/chat/store";
import { t } from "@/lib/locale";
const runIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const stopSchema = z.strictObject({ action: z.literal("stop"), runId: runIdSchema, reason: z.string().trim().max(200).optional() });

type Params = { params: Promise<{ id: string }> };

async function GETHandler(req: NextRequest, context: Params) {
  try {
    await requireLocalWorkspace(req);
    const { id } = await context.params;
    if (!await getChat(id)) throw new ApiError({ code: "NOT_FOUND", message: t("server.conversation.notFound") });
    const runId = req.nextUrl.searchParams.get("runId");
    if (runId !== null) {
      if (!runIdSchema.safeParse(runId).success) throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.run.invalidId") });
      const run = await db.agentRun.findFirst({ where: { id: runId, chatId: id }, select: { id: true, startedAt: true } });
      if (!run) throw new ApiError({ code: "NOT_FOUND", message: t("server.run.recordNotFound") });
      const message = await resolveRunMessage(id, run);
      return Response.json({ data: message && messageForDisplay(message) }, { headers: { "Cache-Control": "private, no-store" } });
    }
    const limit = Math.min(50, Math.max(1, Number(req.nextUrl.searchParams.get("limit") ?? 20) || 20));
    return Response.json({ data: await listRuns(id, limit) }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    console.error("/api/conversations/[id]/runs GET error", normalizeApiError(error).code);
    return createApiErrorResponse(error, "Failed to read execution records");
  }
}

/**
 * Stopping cancels the run and marks its unfinished steps. What already ran is
 * left alone: a task that was created stays created, and the record says so
 * rather than pretending the turn can be unwound.
 */
async function POSTHandler(req: NextRequest, context: Params) {
  try {
    await requireLocalWorkspace(req);
    enforceRateLimit("conversationExport");
    const { id } = await context.params;
    const parsed = stopSchema.safeParse(await readJsonBody(req, 4 * 1024));
    if (!parsed.success) throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.run.invalidAction"), details: parsed.error.flatten() });
    // A stale panel cannot redirect a stop to a newer chat or scheduled turn.
    const { runId } = parsed.data;
    const target = await db.agentRun.findFirst({
      where: { id: runId, chatId: id, status: { in: ["running", "waiting_approval"] }, finishedAt: null,
        startedAt: { gte: new Date(currentProcessStart()) } },
      select: { id: true },
    });
    if (!target) throw new ApiError({ code: "NOT_FOUND", message: t("api.runs.nothingRunning") });
    if (isTurnLive(id) && !stopTurn(id, { runId })) throw new ApiError({ code: "CONFLICT", message: t("server.conversation.changed") });
    const updated = await cancelRun(target.id, parsed.data.reason ?? t("api.runs.stoppedByUser"));
    if (updated.status !== "cancelled") throw new ApiError({ code: "CONFLICT", message: t("server.conversation.changed") });
    return Response.json({ data: { ...updated, steps: [] } }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("/api/conversations/[id]/runs POST error", normalizeApiError(error).code);
    return createApiErrorResponse(error, "Failed to stop the run");
  }
}

export const GET = protectDataOperation(GETHandler);
export const POST = protectDataOperation(POSTHandler);
