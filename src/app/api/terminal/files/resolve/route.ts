import { lstat, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { NextRequest } from "next/server";
import { z } from "zod";
import { requireLocalWorkspace } from "@/lib/local/workspace";
import { requireConversationWorkspace } from "@/lib/local-files/workspace";
import { isSameOrInside, projectRelativeName } from "@/lib/local-files/safe-path";
import { ApiError, createApiErrorResponse } from "@/lib/server/api-error";
import { protectDataOperation } from "@/lib/server/data-operations";
import { readJsonBody } from "@/lib/server/request-body";
import { terminalGrant } from "@/lib/terminal/runtime";
import { db } from "@/db";
import { externalFileId, externalFileTarget } from "@/lib/project-files/external-target";

import { t } from "@/lib/locale";
const inputSchema = z.strictObject({ instructionChatId: z.string().min(1).max(200).optional(), grantId: z.string().min(1).max(200), path: z.string().min(1).max(4000) });

async function POSTHandler(req: NextRequest) {
  try {
    await requireLocalWorkspace(req);
    const input = inputSchema.parse(await readJsonBody(req, 16 * 1024));
    const relative = input.path.replaceAll("\\", "/");
    if (relative.includes("\0") || relative.includes(":") || relative.startsWith("/") || relative.split("/").some(segment => !segment || segment === "." || segment === "..")) {
      throw new ApiError({ code: "VALIDATION_ERROR", message: t("errors.chooseAFileWithinTheWorkingDirectory") });
    }
    if (input.instructionChatId) {
      await requireConversationWorkspace(input.instructionChatId, input.grantId);
      const grant = await terminalGrant(input.grantId);
      // Locating an oversized rule must not read it or follow a link to another folder.
      let target = grant.realPath;
      try {
        if (path.posix.basename(relative) !== "AGENTS.md" || projectRelativeName(target, relative) !== relative) throw new Error();
        const segments = relative.split("/");
        for (const [i, segment] of segments.entries()) {
          target = path.join(target, segment);
          const entry = await lstat(target);
          if (i === segments.length - 1 ? !entry.isFile() || entry.nlink !== 1 : !entry.isDirectory()) throw new Error();
        }
        if (path.relative(target, await realpath(target))) throw new Error();
      } catch {
        throw new ApiError({ code: "NOT_FOUND", message: t("errors.fileMovedOrWasDeletedAndCannotBe") });
      }
      await requireConversationWorkspace(input.instructionChatId, input.grantId);
      return Response.json({ data: { absolutePath: target } }, { headers: { "Cache-Control": "no-store" } });
    }
    if (/^file-[0-9a-f]{64}$/.test(input.grantId)) {
      const checkpoint = await db.fileCheckpoint.findFirst({ where: { source: { in: ["external-edit", "external-organize"] }, grantId: input.grantId, path: relative }, select: { root: true, path: true } });
      if (!checkpoint) throw new ApiError({ code: "NOT_FOUND", message: t("errors.fileMovedOrWasDeletedAndCannotBe") });
      const target = await externalFileTarget(path.join(checkpoint.root, checkpoint.path));
      if (externalFileId(target.absolute) !== input.grantId) throw new ApiError({ code: "FORBIDDEN", message: t("server.externalFile.unavailable") });
      return Response.json({ data: { absolutePath: target.absolute } }, { headers: { "Cache-Control": "no-store" } });
    }
    const grant = await terminalGrant(input.grantId);
    let target: string;
    try { target = await realpath(path.join(grant.realPath, relative)); }
    catch { throw new ApiError({ code: "NOT_FOUND", message: t("errors.fileMovedOrWasDeletedAndCannotBe") }); }
    if (!isSameOrInside(target, grant.realPath)) throw new ApiError({ code: "FORBIDDEN", message: t("errors.fileMovedOutsideTheAuthorizedDirectoryAndCannot") });
    if (!(await stat(target)).isFile()) throw new ApiError({ code: "VALIDATION_ERROR", message: t("errors.thisLocationIsNoLongerAFile") });
    return Response.json({ data: { absolutePath: target } }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return createApiErrorResponse(error, t("server.fallback.openFile")); }
}

export const POST = protectDataOperation(POSTHandler);
