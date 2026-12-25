import { stat } from "node:fs/promises";
import path from "node:path";
import { ApiError } from "@/lib/server/api-error";
import { t } from "@/lib/locale";
import type { ExtensionConfig } from "./schema";

const forbiddenHeaders = /^(host|content-length|connection|transfer-encoding|accept|mcp-session-id|mcp-protocol-version)$/i;
export const localProcessConnectionsAllowed = () => ["desktop", "test"].includes(process.env.APP_RUNTIME ?? "");
export function connectionCredentials(config: ExtensionConfig, credentials: Record<string, string>) {
  const names = new Set<string>();
  for (const [name, value] of Object.entries(credentials)) {
    const normalized = process.platform === "win32" || config.type !== "mcp-stdio" ? name.toLowerCase() : name;
    if (names.has(normalized)) throw new ApiError({ code: "VALIDATION_ERROR", message: t("errors.credentialNamesMustBeUniqueHTTPHeadersAnd") });
    names.add(normalized);
    if (config.type === "mcp-stdio") {
      if (/^(NODE_OPTIONS|NODE_PATH|ELECTRON_RUN_AS_NODE|RIA_.*|LOCAL_ACCESS_TOKEN|DESKTOP_.*|DATABASE_URL)$/i.test(name)) throw new ApiError({ code: "VALIDATION_ERROR", message: t("errors.thisEnvironmentVariableIsReservedByTheApp") });
    } else if (forbiddenHeaders.test(name) || /[\r\n]/.test(value)) {
      throw new ApiError({ code: "VALIDATION_ERROR", message: t("errors.credentialsContainAnUnsupportedHTTPHeader") });
    }
  }
  return credentials;
}

export async function validateProcessConfig(config: ExtensionConfig) {
  if (config.type !== "mcp-stdio") return;
  if (!localProcessConnectionsAllowed()) throw new ApiError({ code: "FORBIDDEN", message: t("errors.localProcessExtensionsAreAvailableOnlyInThe") });
  // An installed executable is explicit; never resolve a shell or install command from PATH.
  if (!path.isAbsolute(config.command) || !path.isAbsolute(config.cwd) ||
    (process.platform === "win32" && !config.command.toLowerCase().endsWith(".exe")) ||
    /^(cmd|powershell|pwsh|bash|sh|wscript|cscript)(\.exe)?$/i.test(path.basename(config.command))) {
    throw new ApiError({ code: "VALIDATION_ERROR", message: t("errors.chooseAbsolutePathsToAnInstalledProgramAnd") });
  }
  const [program, directory] = await Promise.all([stat(config.command).catch(() => null), stat(config.cwd).catch(() => null)]);
  if (!program?.isFile() || !directory?.isDirectory()) throw new ApiError({ code: "VALIDATION_ERROR", message: t("errors.programOrWorkingDirectoryDoesNotExist") });
}
