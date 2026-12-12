import { z } from "zod";
import { t } from "@/lib/locale";
import { ApiError } from "@/lib/server/api-error";
import { runTypeScript } from "./typescript-task";
import type { ProjectText } from "./text";

const changes = z.array(z.object({
  start: z.number().int().nonnegative(), end: z.number().int().nonnegative(), text: z.string().regex(/^\s*$/),
})).max(20_000);
const failed = () => new ApiError({ code: "SERVICE_UNAVAILABLE", message: t("server.format.failed") });

// Keep formatting on the regular edit path. The worker returns only whitespace
// spans in the decoded original, never a path to publish or a shell command.
export async function formatProjectText(path: string, file: ProjectText, signal?: AbortSignal) {
  const extension = /\.([cm]?[jt]s|[jt]sx)$/i.exec(path)?.[1]?.toLowerCase();
  if (!extension || file.eol === "mixed" || file.text.includes("\r")) {
    throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.format.unsupported") });
  }
  const output = await runTypeScript({ operation: "format", extension, text: file.text }, 10_000, signal);
  const error = z.object({ error: z.string() }).safeParse(output);
  if (error.success) {
    if (error.data.error === "syntax") throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.format.syntax") });
    if (error.data.error === "limit") throw new ApiError({ code: "PAYLOAD_TOO_LARGE", message: t("server.projectChange.previewTooLarge") });
    throw failed();
  }
  const parsed = changes.safeParse(output);
  if (!parsed.success) throw failed();
  const regions = parsed.data.sort((a, b) => a.start - b.start || a.end - b.end);
  let cursor = 0, text = "";
  for (const region of regions) {
    if (region.start < cursor || region.end < region.start || region.end > file.text.length ||
        !/^\s*$/.test(file.text.slice(region.start, region.end))) throw failed();
    text += file.text.slice(cursor, region.start) + region.text;
    cursor = region.end;
  }
  text += file.text.slice(cursor);
  if (text === file.text) throw new ApiError({ code: "VALIDATION_ERROR", message: t("server.format.unchanged") });
  return { text, regions };
}
