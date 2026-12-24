import { NextRequest } from "next/server";
import { requireLocalWorkspace } from "@/lib/local/workspace";
import { attachTurn, stopTurn } from "@/lib/chat/live-turns";
import { createApiErrorResponse, normalizeApiError } from "@/lib/server/api-error";

type Params = { params: Promise<{ id: string }> };

/**
 * The turn running in a conversation. GET reads it from its start and follows
 * it to its end (where the chat page reconnects after leaving or reloading);
 * 204 when none is running or the reader already has this run's saved answer. DELETE stops it;
 * with `turnId` (or the older `runId` or `messageId`) only that turn,
 * so a stop that arrives late does not end the turn after it.
 */
export async function GET(req: NextRequest, context: Params) {
  try {
    await requireLocalWorkspace(req);
    const { id } = await context.params;
    return attachTurn(id, req.headers.get("x-ria-seen-run-id")) ?? new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("/api/chat/[id]/stream GET error", normalizeApiError(error).code);
    return createApiErrorResponse(error, "Failed to read the answer");
  }
}

export async function DELETE(req: NextRequest, context: Params) {
  try {
    await requireLocalWorkspace(req);
    const { id } = await context.params;
    const query = req.nextUrl.searchParams;
    // A name too long to be an id names no turn, rather than every turn.
    const binding = { turnId: query.get("turnId"), runId: query.get("runId"), messageId: query.get("messageId") };
    const names = Object.values(binding).filter(name => name !== null);
    const stopped = names.length > 0 && names.every(name => name.trim() && name.length <= 200) && stopTurn(id, binding);
    return Response.json({ data: { stopped } }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("/api/chat/[id]/stream DELETE error", normalizeApiError(error).code);
    return createApiErrorResponse(error, "Failed to stop the answer");
  }
}
