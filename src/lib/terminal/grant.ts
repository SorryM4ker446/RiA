import { stat } from "node:fs/promises";
import { db } from "@/db";
import { resolveGrant } from "@/lib/local-files/safe-path";
import { t } from "@/lib/locale";
import { ApiError } from "@/lib/server/api-error";
import { terminalRuntimeAllowed } from "./schema";

const refuse = (message: string) => new ApiError({ code: "FORBIDDEN", message });

export async function terminalGrant(grantId: string, client: Pick<typeof db, "directoryGrant"> = db) {
  if (!terminalRuntimeAllowed()) throw refuse(t("server.terminal.desktopOnly"));
  const grant = await client.directoryGrant.findUnique({ where: { id: grantId } });
  if (!grant || grant.revokedAt) throw refuse(t("server.terminal.grantRevoked"));
  const resolved = await resolveGrant({ label: grant.label, path: grant.path });
  if (resolved.isFile || resolved.realPath !== grant.realPath || !(await stat(resolved.realPath)).isDirectory()) throw refuse(t("server.terminal.folderChanged"));
  return grant;
}
