import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { fileVersionIdentity, isBlockedLocation, isNetworkLocation, isSensitiveProjectPath, resolveGrant } from "@/lib/local-files/safe-path";
import { LOCAL_FILE_LIMITS, LocalFileRefused } from "@/lib/local-files/limits";
import { ApiError } from "@/lib/server/api-error";
import { t } from "@/lib/locale";

export const filePathKey = (absolute: string) => process.platform === "win32" ? path.normalize(absolute).toLowerCase() : path.normalize(absolute);
export const externalFileId = (absolute: string) => `file-${createHash("sha256").update(filePathKey(absolute)).digest("hex")}`;

const reserved = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i;

function checkLocalFileName(name: string) {
  const normalized = name.replaceAll("\\", "/");
  const components = normalized.replace(/^[a-z]:/i, "").split("/").filter(Boolean);
  if (!path.isAbsolute(name) || (process.platform === "win32" && !/^[a-z]:\//i.test(normalized)) || isNetworkLocation(normalized)
    || components.some(segment => segment === "." || segment === ".." || /[:\x00-\x1f]/.test(segment))
    || (process.platform === "win32" && components.some(segment => /[<>*?"|]|[ .]$/.test(segment) || reserved.test(segment)))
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
      identity: fileVersionIdentity(stats), bytes: Number(stats.size) };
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

/** The parent must already exist, even for an approved file creation. */
export async function externalFileEntry(name: string, creating: boolean) {
  checkLocalFileName(name);
  if (/[\uD800-\uDFFF]/u.test(name) || /[\\/]$/.test(name) || isBlockedLocation(name)) throw denied();
  const parent = path.dirname(name);
  const root = await realpath(parent).catch(() => null);
  if (!root || filePathKey(root) !== filePathKey(parent)) throw denied();
  const info = await lstat(root, { bigint: true }).catch(() => null);
  if (!info?.isDirectory()) throw denied();
  const absolute = path.join(root, path.basename(name));
  const entry = await lstat(absolute).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw denied();
  });
  if (creating && entry) throw new ApiError({ code: "CONFLICT", message: t("server.projectChange.nameExists") });
  const identity = `${info.dev}:${info.ino}`;
  if (creating) return { absolute, name: path.basename(name), root, parent: identity, identity: null, mode: null, bytes: 0 };
  if (!entry?.isFile() || entry.nlink !== 1) throw denied();
  const target = await externalFileTarget(absolute, { reportReadErrors: true });
  return { ...target, parent: identity };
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
