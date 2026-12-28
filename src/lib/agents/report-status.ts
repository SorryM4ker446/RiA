/** A child can finish writing its report while some proposed actions are
 * held for approval. Only the body is readable as evidence in that case. */
export function reportWithHeldActions(value: { status?: unknown; error?: unknown; notRun?: unknown; notRunCount?: unknown }) {
  return value.status === "done" && (!value.error || value.error === "operation-denied")
    && ((Array.isArray(value.notRun) && value.notRun.length > 0)
      || (typeof value.notRunCount === "number" && Number.isSafeInteger(value.notRunCount) && value.notRunCount > 0));
}
