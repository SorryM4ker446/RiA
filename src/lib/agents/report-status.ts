type ReportStatus = { status?: unknown; error?: unknown; notRun?: unknown; notRunCount?: unknown };

/** A child can finish writing its report while some proposed actions are
 * held for approval. Only the body is readable as evidence in that case. */
export function reportWithHeldActions(value: ReportStatus) {
  return value.status === "done" && (!value.error || value.error === "operation-denied")
    && ((Array.isArray(value.notRun) && value.notRun.length > 0)
      || (typeof value.notRunCount === "number" && Number.isSafeInteger(value.notRunCount) && value.notRunCount > 0));
}

/** Use the same eligibility check for a preview and the actual scan.
 * Keep the original whitespace and line positions for calculations. */
export function reportBodyForAnalysis(value: ReportStatus & { report: string | null }) {
  if (value.status !== "done" || (value.error && !reportWithHeldActions(value)) || !value.report?.trim()) return;
  return value.report;
}
