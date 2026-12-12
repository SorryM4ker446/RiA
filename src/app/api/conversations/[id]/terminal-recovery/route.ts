import type { NextRequest } from "next/server";
import { requireLocalWorkspace } from "@/lib/local/workspace";
import { t } from "@/lib/locale";
import { recoverTerminalFile, terminalRecoveryInput } from "@/lib/project-files/terminal-recovery";
import { ApiError, createApiErrorResponse } from "@/lib/server/api-error";
import { protectDataOperation } from "@/lib/server/data-operations";
import { enforceRateLimit } from "@/lib/server/rate-limit";
import { readJsonBody } from "@/lib/server/request-body";

export const POST = protectDataOperation(async (request: NextRequest, context: { params: Promise<{ id: string }> }) => {
  try {
    await requireLocalWorkspace(request);
    enforceRateLimit("fileUndo");
    const input = terminalRecoveryInput.safeParse(await readJsonBody(request, 64 * 1024));
    if (!input.success) throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.tools.invalidRequest") });
    const { id } = await context.params;
    const data = await recoverTerminalFile(id, input.data, request.signal);
    return Response.json({ data }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return createApiErrorResponse(error, t("server.projectChange.unverified"));
  }
});
