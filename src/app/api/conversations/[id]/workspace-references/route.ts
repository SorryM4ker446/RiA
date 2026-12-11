import { NextRequest } from "next/server";
import { z } from "zod";
import { requireLocalWorkspace } from "@/lib/local/workspace";
import { findWorkspaceReferenceEntries } from "@/lib/project-files/references";
import { createApiErrorResponse } from "@/lib/server/api-error";
import { protectDataOperation } from "@/lib/server/data-operations";

const querySchema = z.object({ grantId: z.string().min(1).max(200), query: z.string().max(180).regex(/^[^:*?\x00-\x1f]*$/) });

export const GET = protectDataOperation(async (request: NextRequest, context: { params: Promise<{ id: string }> }) => {
  try {
    await requireLocalWorkspace(request);
    const { id } = await context.params;
    const { grantId, query } = querySchema.parse(Object.fromEntries(request.nextUrl.searchParams));
    return Response.json({ data: await findWorkspaceReferenceEntries(id, grantId, query.replaceAll("\\", "/"), request.signal) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return createApiErrorResponse(error, "Could not list workspace references"); }
});
