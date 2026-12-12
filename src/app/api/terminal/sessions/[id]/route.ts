import { NextRequest } from "next/server";
import { z } from "zod";
import { requireLocalWorkspace } from "@/lib/local/workspace";
import { protectDataOperation } from "@/lib/server/data-operations";
import { ApiError, createApiErrorResponse } from "@/lib/server/api-error";
import { readEmptyBody, readJsonBody } from "@/lib/server/request-body";
import { terminalWriteSchema } from "@/lib/terminal/schema";
import { terminalCardStatus, stopTerminalSession, writeTerminalSession } from "@/lib/terminal/runtime";

import { t } from "@/lib/locale";
export const runtime = "nodejs";
type Context = { params: Promise<{ id: string }> };
async function handle(req: NextRequest, context: Context, action: "read" | "stop" | "write") {
  try {
    await requireLocalWorkspace(req);
    const parsed = z.uuid().safeParse((await context.params).id);
    if (!parsed.success || req.nextUrl.searchParams.size) throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.terminal.invalidSession") });
    if (action === "stop") await readEmptyBody(req);
    const input = action === "write" ? terminalWriteSchema.safeParse(await readJsonBody(req, 32 * 1024)) : null;
    if (input && !input.success) throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.terminal.invalidLine") });
    const data = input ? await writeTerminalSession(parsed.data, input.data, req.signal)
      : action === "stop" ? stopTerminalSession(parsed.data) : await terminalCardStatus(parsed.data);
    return Response.json({ data }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return createApiErrorResponse(error, t("server.fallback.terminalSession")); }
}
export const GET = protectDataOperation((req: NextRequest, context: Context) => handle(req, context, "read"));
export const POST = protectDataOperation((req: NextRequest, context: Context) => handle(req, context, "stop"));
export const PATCH = protectDataOperation((req: NextRequest, context: Context) => handle(req, context, "write"));
