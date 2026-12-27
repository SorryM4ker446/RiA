import { z } from "zod";
import { readOptionalJsonBody } from "@/lib/server/request-body";
import { protectDataOperation } from "@/lib/server/data-operations";
import { NextRequest } from "next/server";
import { requireLocalWorkspace } from "@/lib/local/workspace";
import { createApiErrorResponse, normalizeApiError } from "@/lib/server/api-error";
import { declineToolApprovals } from "@/lib/chat/store";
import { settleAnsweredApprovals } from "@/lib/scheduler/approvals";
import { wakeForSubagentReports } from "@/lib/agents/subagent-continuation";
import { t } from "@/lib/locale";

type Params = {
  params: Promise<{ id: string; messageId: string }>;
};

// Older clients sent no body or an empty object to abandon a request.
const decision = z.strictObject({
  approvals: z.array(z.string().min(1)).min(1).optional(),
  revising: z.boolean().optional(),
}).refine(value => value.revising === undefined || value.approvals !== undefined);

/** Rejects a reply's pending approvals without asking the model to continue. */
async function POSTHandler(req: NextRequest, context: Params) {
  try {
    await requireLocalWorkspace(req);
    const { id: conversationId, messageId } = await context.params;
    const expected = decision.optional().parse(await readOptionalJsonBody(req, 32 * 1024));
    const toolCallIds = await declineToolApprovals(conversationId, messageId, t("chat.messages.approvalRejectedReason"), expected);
    // A task waiting on this request is no longer waiting; bookkeeping must not undo the refusal.
    await settleAnsweredApprovals(conversationId).catch(() => console.error("task.approval.settle_failed"));
    // Background sub-agent reports held back while the approval was pending can go on now.
    wakeForSubagentReports(conversationId);
    return Response.json({ data: { toolCallIds } });
  } catch (error) {
    console.error("/api/conversations/[id]/messages/[messageId]/decline POST error", normalizeApiError(error).code);
    return createApiErrorResponse(error, "Failed to reject the request");
  }
}

export const POST = protectDataOperation(POSTHandler);
