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
    const skills = manifest.skills.filter(skill => input.skillId === undefined || skill.id === input.skillId);
    if (!skills.length) throw new ApiError({ code: "NOT_FOUND", message: t("lib.chat.invocation.skillUnavailable") });
    const path = input.path || (snapshot && input.skillId ? "SKILL.md" : undefined);
    if (!path) {
      // A package ID alone still identifies a single native skill unambiguously.
      const single = !snapshot && skills.length === 1;
      return {
        packageId: row.packageId,
        ...(single ? { skillId: skills[0].id, offset: input.offset, nextOffset: null } : {}),
        skills: skills.map(skill => ({ id: skill.id, name: skill.name, whenToUse: skill.description,
          ...(single ? { instructions: skill.instructions.slice(input.offset) } : {}) })),
        ...(snapshot ? { hash: snapshot.hash, files: snapshot.files.map(file => ({ path: file.path, characters: file.contents.length })) } : {}),
        scriptsExecutable: false,
      };
    }
    if (!snapshot) throw new ApiError({ code: "NOT_FOUND", message: t("server.skills.noReferenceFiles") });
    const file = snapshot.files.find(item => item.path === path);
    if (!file) throw new ApiError({ code: "NOT_FOUND", message: t("server.skills.fileMissing") });
    let end = Math.min(file.contents.length, input.offset + 12_000);
    if (end < file.contents.length && /[\uD800-\uDBFF]/.test(file.contents.charAt(end - 1))) end--;
    return { packageId: row.packageId, hash: snapshot.hash, path: file.path, offset: input.offset, contents: file.contents.slice(input.offset, end), nextOffset: end < file.contents.length ? end : null, scriptsExecutable: false };
  },
});
