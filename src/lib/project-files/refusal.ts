import { LocalFileRefused, type LocalFileRefusal } from "@/lib/local-files/limits";
import { t, type MessageKey } from "@/lib/locale";
import { ApiError, type ApiErrorCode } from "@/lib/server/api-error";

// The filesystem may include private paths in error messages. Only the
// refusal category crosses the workspace tool boundary.
const messages = {
  traversal: ["VALIDATION_ERROR", "server.projectPath.invalid"],
  "network-location": ["FORBIDDEN", "server.projectPath.network"],
  "outside-grant": ["FORBIDDEN", "server.projectPath.outside"],
  "symlink-escape": ["FORBIDDEN", "server.projectPath.outside"],
  "blocked-location": ["FORBIDDEN", "server.projectPath.protected"],
  hidden: ["FORBIDDEN", "server.projectPath.protected"],
  sensitive: ["FORBIDDEN", "server.projectPath.protected"],
  "not-found": ["NOT_FOUND", "server.localContent.notFound"],
  "not-a-directory": ["VALIDATION_ERROR", "server.projectPath.directory"],
  "not-a-file": ["VALIDATION_ERROR", "server.projectPath.file"],
  "name-too-long": ["VALIDATION_ERROR", "server.projectPath.long"],
  "too-large": ["PAYLOAD_TOO_LARGE", "server.localContent.fileTooLarge"],
  "unsupported-format": ["UNSUPPORTED_MEDIA_TYPE", "server.media.unsupportedType"],
  "not-text": ["UNSUPPORTED_MEDIA_TYPE", "server.projectPath.text"],
} satisfies Record<LocalFileRefusal, [ApiErrorCode, MessageKey]>;

export function workspaceRefusal(error: unknown) {
  if (!(error instanceof LocalFileRefused)) return;
  const [code, key] = messages[error.reason];
  return new ApiError({ code, message: t(key, "zh-CN"), messageEn: t(key, "en-US"), details: { reason: error.reason } });
}
