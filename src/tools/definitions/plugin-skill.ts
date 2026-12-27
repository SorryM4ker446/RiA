import { ApiError } from "@/lib/server/api-error";
import { activeSkillPackages } from "@/lib/plugins/store";
import { t } from "@/lib/locale";
import { implementBuiltin } from "../implement";

export const readPluginSkill = implementBuiltin("readPluginSkill", {
  access: { resource: "skills", write: false },
  execute: async ({ input, signal }) => {
    signal?.throwIfAborted();
    const active = (await activeSkillPackages()).find(item => item.row.packageId === input.packageId);
    if (!active) throw new ApiError({ code: "NOT_FOUND", message: t("server.skills.notReady") });
    const { row, manifest } = active;
    const snapshot = manifest.marketplace;
    signal?.throwIfAborted();
    if (!input.path) return {
      packageId: row.packageId,
      skills: manifest.skills.map(skill => ({ name: skill.name, whenToUse: skill.description, instructions: skill.instructions })),
      ...(snapshot ? { hash: snapshot.hash, files: snapshot.files.map(file => ({ path: file.path, characters: file.contents.length })) } : {}),
      scriptsExecutable: false,
    };
    if (!snapshot) throw new ApiError({ code: "NOT_FOUND", message: t("server.skills.noReferenceFiles") });
    const file = snapshot.files.find(item => item.path === input.path);
    if (!file) throw new ApiError({ code: "NOT_FOUND", message: t("server.skills.fileMissing") });
    const end = Math.min(file.contents.length, input.offset + 12_000);
    return { packageId: row.packageId, hash: snapshot.hash, path: file.path, contents: file.contents.slice(input.offset, end), nextOffset: end < file.contents.length ? end : null, scriptsExecutable: false };
  },
});
