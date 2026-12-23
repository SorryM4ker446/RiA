import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { DesktopLogger } from "./logger";

const issues = ["missing-product", "missing-directory", "invalid-directory", "invalid-request", "mismatch", "detection-failed"] as const;
export type UpdateLocationIssue = typeof issues[number];
export type LocationResult = { reason: "ok"; directory: string } | { reason: UpdateLocationIssue };

export function isLocationIssue(value: unknown): value is UpdateLocationIssue {
  return issues.some(issue => value === issue);
}

/** Keep the MSI registration and filesystem details in the local desktop log. */
export async function probeUpdateLocation(program: string, requested: string, logger: DesktopLogger, signal?: AbortSignal): Promise<LocationResult> {
  try {
    const { stdout } = await promisify(execFile)(program, [requested], {
      windowsHide: true, encoding: "utf8", timeout: 10_000, maxBuffer: 64 * 1024, signal,
    });
    const { reason, registered, directory, requested: checked, detail, version } = JSON.parse(stdout);
    if (checked === requested) {
      if (reason === "ok" && typeof directory === "string" && /^[A-Za-z]:\\[^\\]/.test(directory) &&
          typeof registered === "string" && registered.length > 0) {
        logger.info("Update location verified", { requested, registered, directory, version });
        return { reason, directory };
      }
      if (isLocationIssue(reason)) {
        logger.warn("Update location rejected", { reason, requested, registered, detail, version });
        return { reason };
      }
    }
    logger.warn("Invalid update location report", { requested });
  } catch (error) {
    if (!signal?.aborted) logger.warn("Update location probe failed", { requested, code: (error as NodeJS.ErrnoException).code });
  }
  return { reason: "detection-failed" };
}
