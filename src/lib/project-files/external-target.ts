import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { isBlockedLocation, isNetworkLocation, isSensitiveProjectPath, resolveGrant } from "@/lib/local-files/safe-path";
import { LOCAL_FILE_LIMITS, LocalFileRefused } from "@/lib/local-files/limits";
import { ApiError } from "@/lib/server/api-error";
import { t } from "@/lib/locale";

export const filePathKey = (absolute: string) => process.platform === "win32" ? path.normalize(absolute).toLowerCase() : path.normalize(absolute);
export const externalFileId = (absolute: string) => `file-${createHash("sha256").update(filePathKey(absolute)).digest("hex")}`;
export const fileVersionIdentity = (stats: BigIntStats) => `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;

function checkLocalFileName(name: string) {
  const normalized = name.replaceAll("\\", "/");
  const components = normalized.replace(/^[a-z]:/i, "").split("/").filter(Boolean);
  if (!path.isAbsolute(name) || (process.platform === "win32" && !/^[a-z]:\//i.test(normalized)) || isNetworkLocation(normalized)
    || components.some(segment => segment === "." || segment === ".." || /[:\x00-\x1f]/.test(segment))
    || isSensitiveProjectPath(components.join("/"))) throw denied();
}

export async function externalFileTarget(name: string, { reportReadErrors = false } = {}) {
  try {
    checkLocalFileName(name);
    const { realPath, isFile } = await resolveGrant({ label: "", path: name });
    // Approval identifies one local file, without aliases or directory junctions.
    if (!isFile || filePathKey(realPath) !== filePathKey(name) || isSensitiveProjectPath(realPath.replaceAll("\\", "/"))) throw denied();
    const stats = await lstat(realPath, { bigint: true });
    if (!stats.isFile() || stats.nlink > 1) throw denied();
    if (stats.size > LOCAL_FILE_LIMITS.fileBytes) {
      if (reportReadErrors) throw new ApiError({ code: "PAYLOAD_TOO_LARGE", message: t("server.localContent.fileTooLarge") });
      throw denied();
    }
    return { absolute: realPath, root: path.dirname(realPath), name: path.basename(realPath), fileId: `${stats.dev}:${stats.ino}`, mode: Number(stats.mode),
      identity: fileVersionIdentity(stats) };
  } catch (error) {
    if (reportReadErrors && error instanceof ApiError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (reportReadErrors && (code === "ENOENT" || code === "ENOTDIR" || (error instanceof LocalFileRefused && error.reason === "not-found"))) {
      throw new ApiError({ code: "NOT_FOUND", message: t("server.localContent.notFound") });
    }
    if (error instanceof LocalFileRefused || error instanceof ApiError || code === "ENOENT" || code === "EACCES" || code === "EPERM") throw denied();
    throw error;
  }
}

/** Undo/redo can legitimately leave the file absent while its original parent is still present. */
export async function verifyExternalCheckpointPath(root: string, name: string, grantId: string) {
  const absolute = path.join(root, name);
  checkLocalFileName(absolute);
  if (path.basename(name) !== name || grantId !== externalFileId(absolute)) throw denied();
  const parent = await realpath(root);
  if (isBlockedLocation(absolute) || filePathKey(parent) !== filePathKey(root) || !(await lstat(parent)).isDirectory()) throw denied();
  const present = await lstat(absolute).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
  if (present) await externalFileTarget(absolute);
}

function denied() {
  return new ApiError({ code: "FORBIDDEN", message: t("server.externalFile.unavailable") });
}
