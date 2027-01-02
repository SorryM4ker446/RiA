import { timingSafeEqual } from "node:crypto";
import type { NextRequest } from "next/server";
import { ApiError, createApiErrorResponse } from "@/lib/server/api-error";
import { exclusiveDataOperation, pauseForRequiredUpdate } from "@/lib/server/data-operations";
import { readEmptyBody } from "@/lib/server/request-body";
import { t } from "@/lib/locale";
import { assertRequestSecurity } from "@/lib/server/request-security";

/** Only the desktop main process can stop new work or reserve the workspace.
 * Disconnecting releases an exclusive reservation, never a required update. */
export async function POST(request: NextRequest) {
  try {
    assertRequestSecurity(request);
    const expected = Buffer.from(process.env.DESKTOP_HANDOFF_TOKEN ?? "");
    const supplied = Buffer.from(request.headers.get("X-RiA-Desktop-Handoff") ?? "");
    if (process.env.APP_RUNTIME !== "desktop" || !expected.length || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      throw new ApiError({ code: "FORBIDDEN", message: t("server.desktop.handoff") });
    }
    await readEmptyBody(request);
    const action = request.headers.get("X-RiA-Desktop-Action");
    if (action === "required-update") {
      request.signal.throwIfAborted();
      pauseForRequiredUpdate();
      return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
    }
    if (action !== null) throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.request.invalidBody") });
    // Await the first byte separately from the lifetime of the exclusive
    // operation. Returning only after release would deadlock the desktop.
    return await new Promise<Response>((ready, reject) => {
      const held: Promise<void> = exclusiveDataOperation(() => new Promise<void>(release => {
        request.signal.throwIfAborted();
        let disconnect: () => void;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            disconnect = () => { release(); controller.close(); };
            request.signal.addEventListener("abort", disconnect, { once: true });
            controller.enqueue(Uint8Array.of(0x31));
          },
          cancel() {
            request.signal.removeEventListener("abort", disconnect);
            release();
            return held;
          },
        });
        ready(new Response(stream, { headers: { "Content-Type": "application/octet-stream", "Cache-Control": "no-store, no-transform" } }));
      })).catch(reject);
    });
  } catch (error) {
    return createApiErrorResponse(error);
  }
}
