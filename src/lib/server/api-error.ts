import { ZodError } from "zod";

import { t } from "@/lib/locale";
export type ApiErrorCode =
  | "RATE_LIMITED"
  | "TIMEOUT"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "UNSUPPORTED_MEDIA_TYPE"
  | "RANGE_NOT_SATISFIABLE"
  | "SERVICE_UNAVAILABLE"
  | "UPSTREAM_FAILED"
  | "NOT_FOUND"
  | "CONFLICT"
  | "PAYLOAD_TOO_LARGE"
  | "CONTEXT_LIMIT"
  /** Work that started on its own reached a limit the user set for background tasks. */
  | "BACKGROUND_LIMIT"
  | "VALIDATION_ERROR"
  | "CONFIGURATION_ERROR"
  | "INTERNAL_ERROR";

export type ApiErrorPayload = {
  error: {
    code: ApiErrorCode;
    message: string;
    messageEn?: string;
    details?: unknown;
  };
};

const DEFAULT_STATUS_BY_CODE: Record<ApiErrorCode, number> = {
  RATE_LIMITED: 429,
  TIMEOUT: 504,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  UNSUPPORTED_MEDIA_TYPE: 415,
  RANGE_NOT_SATISFIABLE: 416,
  SERVICE_UNAVAILABLE: 503,
  UPSTREAM_FAILED: 502,
  NOT_FOUND: 404,
  CONFLICT: 409,
  PAYLOAD_TOO_LARGE: 413,
  CONTEXT_LIMIT: 413,
  BACKGROUND_LIMIT: 429,
  VALIDATION_ERROR: 400,
  CONFIGURATION_ERROR: 503,
  INTERNAL_ERROR: 500,
};

export class ApiError extends Error {
  code: ApiErrorCode;
  status: number;
  details?: unknown;
  headers?: HeadersInit;
  messageEn?: string;

  constructor(params: {
    code: ApiErrorCode;
    message: string;
    messageEn?: string;
    details?: unknown;
    headers?: HeadersInit;
  }) {
    super(params.message);
    this.name = "ApiError";
    this.code = params.code;
    this.status = DEFAULT_STATUS_BY_CODE[params.code];
    this.details = params.details;
    this.headers = params.headers;
    this.messageEn = params.messageEn;
  }
}

/** An import failure can expose installation paths. Keep it distinct from
 * malformed user data or a failed connection to an external service. */
export function failComponentLoad(): never {
  throw new ApiError({ code: "INTERNAL_ERROR", message: t("server.componentUnavailable") });
}

/** Database error messages and query arguments can contain private workspace data. */
export function databaseErrorCode(error: unknown) {
  return error instanceof Error && "code" in error && typeof error.code === "string" && /^P\d{4}$/.test(error.code)
    ? error.code : undefined;
}

export function normalizeApiError(error: unknown, fallbackMessage = "Request failed"): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof ZodError) {
    // Do not echo submitted values (which can contain credentials) in errors.
    return new ApiError({ code: "VALIDATION_ERROR", message: t("server.request.invalidBody"), details: error.flatten() });
  }
  if (error instanceof Error && error.name === "PrismaClientKnownRequestError" && "code" in error) {
    if (error.code === "P2002") return new ApiError({ code: "CONFLICT", message: t("server.record.duplicate") });
    if (error.code === "P2025") return new ApiError({ code: "NOT_FOUND", message: t("server.record.notFound") });
    if (["P1008", "P2024"].includes(String(error.code))) return new ApiError({ code: "SERVICE_UNAVAILABLE", message: t("server.database.busy") });
  }
  if (error instanceof Error && error.name === "TimeoutError") return new ApiError({ code: "TIMEOUT", message: t("server.request.timeout") });
  return new ApiError({ code: "INTERNAL_ERROR", message: fallbackMessage });
}

export function apiErrorPayload(error: ApiError): ApiErrorPayload {
  return { error: { code: error.code, message: error.message, ...(error.messageEn ? { messageEn: error.messageEn } : {}), details: error.details ?? {} } };
}

export function createApiErrorResponse(error: unknown, fallbackMessage = "Request failed") {
  const normalized = normalizeApiError(error, fallbackMessage);
  const headers = new Headers(normalized.headers);
  headers.set("Cache-Control", "no-store");
  return Response.json(apiErrorPayload(normalized), { status: normalized.status, headers });
}

export async function callUpstream<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); }
  catch (error) {
    if (error instanceof ApiError || (error instanceof Error && error.name === "TimeoutError")) throw error;
    throw new ApiError({ code: "UPSTREAM_FAILED", message: t("server.model.failed") });
  }
}
