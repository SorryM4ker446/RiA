import { ApiError } from "@/lib/server/api-error";
import { MEDIA_LIMITS } from "@/lib/media/limits";

import { t } from "@/lib/locale";
export async function readLimitedBody(request: Request, limit: number | null): Promise<Uint8Array<ArrayBuffer>> {
  const declared = request.headers.get("content-length");
  if (limit !== null && declared && Number(declared) > limit) throw new ApiError({ code: "PAYLOAD_TOO_LARGE", message: t("server.request.bodyTooLarge") });
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (limit !== null && size > limit) {
        await reader.cancel();
        throw new ApiError({ code: "PAYLOAD_TOO_LARGE", message: t("server.request.bodyTooLarge") });
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes;
}

function assertJsonContentType(request: Request) {
  if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    throw new ApiError({ code: "UNSUPPORTED_MEDIA_TYPE", message: t("server.request.jsonRequired") });
  }
}

function parseJsonBytes(bytes: Uint8Array): unknown {
  let value: unknown;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.request.invalidJson") }); }
  const pending = [{ value, depth: 0 }];
  while (pending.length) {
    const item = pending.pop()!;
    if (item.depth > 32) throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.request.jsonTooDeep") });
    if (item.value && typeof item.value === "object") {
      for (const child of Object.values(item.value)) pending.push({ value: child, depth: item.depth + 1 });
    }
  }
  return value;
}

/** A null limit reads the complete body without imposing a byte limit. */
export async function readJsonBody(request: Request, limit: number | null = MEDIA_LIMITS.jsonBodyBytes): Promise<unknown> {
  assertJsonContentType(request);
  return parseJsonBytes(await readLimitedBody(request, limit));
}

/** Next.js can provide an empty stream for a bodyless HTTP POST/DELETE.
 * Only zero bytes mean absent. A JSON null still goes through the caller's schema. */
export async function readOptionalJsonBody(request: Request, limit: number): Promise<unknown> {
  const bytes = await readLimitedBody(request, limit);
  if (!bytes.length) return;
  assertJsonContentType(request);
  return parseJsonBytes(bytes);
}

export async function readEmptyBody(request: Request) {
  const body = await readOptionalJsonBody(request, 16 * 1024);
  if (body === undefined) return;
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length) {
    throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.request.noFieldsAccepted") });
  }
}
