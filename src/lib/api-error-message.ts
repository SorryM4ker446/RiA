import { getLocale, localizeMessage, t } from "@/lib/locale";

export function localizeApiError(error: { message: string; messageEn?: unknown }): string {
  return getLocale() === "en-US" && typeof error.messageEn === "string" && error.messageEn
    ? error.messageEn : localizeMessage(error.message);
}

/** Accept both JSON responses and the serialized error text used by AI SDK streams. */
export function getApiErrorMessage(payload: unknown, fallback = t("lib.error.fallback")): string {
  if (typeof payload === "string") {
    try { return getApiErrorMessage(JSON.parse(payload), fallback); }
    catch { return localizeMessage(payload) || fallback; }
  }
  if (!payload || typeof payload !== "object" || !("error" in payload)) return fallback;
  const error = payload.error;
  if (!error || typeof error !== "object" || !("message" in error) || typeof error.message !== "string") return fallback;
  const message = localizeApiError({ message: error.message, messageEn: "messageEn" in error ? error.messageEn : undefined });
  if ("code" in error && error.code === "RATE_LIMITED" && "details" in error && error.details && typeof error.details === "object" && "retryAfterSeconds" in error.details && typeof error.details.retryAfterSeconds === "number") {
    return `${message} ${t("lib.error.retryAfterOpen")}${Math.max(1, Math.ceil(error.details.retryAfterSeconds))}${t("lib.error.retryAfterClose")}`;
  }
  if ("code" in error && error.code === "CONFLICT" && !isApprovalRetained(payload)) {
    if ("details" in error && (error.details as { settingsConflict?: boolean } | null)?.settingsConflict) return message;
    return `${message}${t("lib.error.conflictHint")}`;
  }
  return message;
}

export function projectInstructionPath(payload: unknown, grantId?: string | null): string | null {
  if (typeof payload === "string") {
    try { return projectInstructionPath(JSON.parse(payload), grantId); } catch { return null; }
  }
  const details = (payload as { error?: { details?: { projectGrantId?: unknown; path?: unknown; projectLimit?: unknown } } } | null)?.error?.details;
  return grantId && details?.projectGrantId === grantId && details.projectLimit && typeof details.path === "string" ? details.path : null;
}

/** Only a refused, unsaved user message may use the one-turn retry. */
export function refusedSubmission(payload: unknown): { id: string; canChatOnly: boolean } | null {
  if (typeof payload === "string") {
    try { return refusedSubmission(JSON.parse(payload)); } catch { return null; }
  }
  const details = (payload as { error?: { details?: { unsavedMessageId?: unknown; canChatOnly?: unknown } } } | null)?.error?.details;
  return typeof details?.unsavedMessageId === "string" ? { id: details.unsavedMessageId, canChatOnly: details.canChatOnly === true } : null;
}

export function isApprovalRetained(payload: unknown): boolean {
  if (typeof payload === "string") {
    try { return isApprovalRetained(JSON.parse(payload)); } catch { return false; }
  }
  return (payload as { error?: { details?: { approvalRetained?: unknown } } } | null)?.error?.details?.approvalRetained === true;
}

/** Where the person can fix a failure, when the service named a place in the error's `details.fix`. */
export type ApiErrorFix = "apiKeys" | "models";

export function getApiErrorFix(payload: unknown): ApiErrorFix | null {
  if (typeof payload === "string") {
    try { return getApiErrorFix(JSON.parse(payload)); } catch { return null; }
  }
  const fix = (payload as { error?: { details?: { fix?: unknown } } } | null)?.error?.details?.fix;
  return fix === "apiKeys" || fix === "models" ? fix : null;
}
