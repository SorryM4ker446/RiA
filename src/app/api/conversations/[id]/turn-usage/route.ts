import type { NextRequest } from "next/server";
import { compactionUsageId } from "@/lib/chat/compaction";
import { activeAttemptIds } from "@/lib/models/call-slots";
import { liveUsageId } from "@/lib/chat/live-turns";
import { db } from "@/db";
import { t } from "@/lib/locale";
import { requireLocalWorkspace } from "@/lib/local/workspace";
import { ApiError, createApiErrorResponse } from "@/lib/server/api-error";
import { protectDataOperation } from "@/lib/server/data-operations";

// Approval resumes have separate executions. Read their counters and outstanding
// calls in one snapshot, independent of the paginated execution and usage lists.
async function readUsage(chatId: string, ids: string[]) {
  const since = new Date(Date.now() - process.uptime() * 1000);
  return db.$transaction(async tx => {
    // A request summary may still be waiting for a slot between calls after
    // the answer was stopped. Capture its owner before reading the snapshot.
    const live = [liveUsageId(chatId), compactionUsageId(chatId)].find(id => id && ids.includes(id));
    const attempts = activeAttemptIds();
    const stages = await tx.turnUsage.findMany({ where: { chatId, id: { in: ids } } });
    const running = live ? { id: live } : await tx.agentRun.findFirst({
      where: { chatId, id: { in: ids }, status: "running", startedAt: { gte: since } }, select: { id: true },
    });
    if (!stages.length && !running) return null;
    const unsettled = await tx.modelRequest.findMany({
      select: { id: true },
      where: { usageId: { in: stages.map(stage => stage.id) }, status: "pending" },
    });
    // A failed settlement can leave a pending database row until restart.
    // Without a live attempt its charge is unknown and polling cannot help.
    const pending = unsettled.filter(row => attempts.has(row.id)).length;
    const active = pending > 0 || !!running || !!await tx.subagentRun.findFirst({
      where: { chatId, runId: { in: ids }, status: "running", startedAt: { gte: since } }, select: { id: true },
    });
    const totals = {
      calls: 0, inputTokens: 0, outputTokens: 0, missingInput: 0, missingOutput: 0,
      providerUsd: 0, configuredUsd: 0, providerCalls: 0, configuredCalls: 0,
      pending, active,
      // Persisted messages retain at most 100 execution links.
      incomplete: ids.length >= 100 || ids.some(id => id !== running?.id && !stages.some(stage => stage.id === id)),
    };
    for (const stage of stages) {
      totals.calls += stage.calls;
      totals.inputTokens += stage.inputTokens;
      totals.outputTokens += stage.outputTokens;
      totals.missingInput += stage.calls - stage.knownInput;
      totals.missingOutput += stage.calls - stage.knownOutput;
      totals.providerUsd += stage.providerUsd;
      totals.configuredUsd += stage.configuredUsd;
      totals.providerCalls += stage.providerCalls;
      totals.configuredCalls += stage.configuredCalls;
    }
    return totals;
  });
}

export const GET = protectDataOperation(async (req: NextRequest, context: { params: Promise<{ id: string }> }) => {
  try {
    await requireLocalWorkspace(req);
    const { id } = await context.params;
    const query = req.nextUrl.searchParams;
    const ids = query.get("ids")?.split(",");
    if (query.size !== 1 || !ids || ids.length > 101 || ids.some(value => !/^[a-zA-Z0-9_-]{1,128}$/.test(value))) {
      throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.run.invalidId") });
    }
    const data = await readUsage(id, [...new Set(ids)]);
    return Response.json({ data }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return createApiErrorResponse(error, t("api.usage.readFailed"));
  }
});
