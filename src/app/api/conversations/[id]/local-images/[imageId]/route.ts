import { NextRequest } from "next/server";
import { requireLocalWorkspace } from "@/lib/local/workspace";
import { loadRecordedImage, recordedImageSource } from "@/lib/project-files/image-reference";
import { createApiErrorResponse } from "@/lib/server/api-error";
import { protectDataOperation } from "@/lib/server/data-operations";

export const GET = protectDataOperation(async (request: NextRequest, context: { params: Promise<{ id: string; imageId: string }> }) => {
  try {
    await requireLocalWorkspace(request);
    const { id, imageId } = await context.params;
    if (request.nextUrl.searchParams.get("original") === "1") {
      const { receipt } = await recordedImageSource(id, imageId);
      return Response.json({ data: { absolutePath: receipt.path } }, { headers: { "Cache-Control": "no-store" } });
    }
    const image = await loadRecordedImage(id, imageId, undefined, request.signal);
    return new Response(new Uint8Array(image.bytes), { headers: { "Content-Type": image.mediaType, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
  } catch (error) { return createApiErrorResponse(error, "Could not open the local image"); }
});
