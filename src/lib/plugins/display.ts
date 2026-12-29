import { getLocale, t } from "@/lib/locale";
import type { PluginPreview } from "./types";

const bundled = {
  "ria.writing": { key: "writing", skill: "writing" },
  "ria.research": { key: "research", skill: "research" },
  "ria.context7": { key: "docs", skill: "library-docs" },
} as const;

export function bundledText(id: keyof typeof bundled, locale = getLocale()) {
  const { key, skill } = bundled[id];
  const name = t(`plugins.${key}.name`, locale);
  return {
    name, description: t(`plugins.${key}.description`, locale), skill,
    skillName: key === "docs" ? t("plugins.docs.skillName", locale) : name,
    skillDescription: t(`plugins.${key}.skillDescription`, locale),
    credential: key === "docs"
      ? { connection: "context7", key: "Authorization", description: t("plugins.docs.credentials", locale) }
      : null,
  };
}

export function pluginText(item: PluginPreview, catalog: readonly PluginPreview[], locale = getLocale()) {
  const { id } = item.manifest;
  return Object.hasOwn(bundled, id) && catalog.some(entry => entry.manifest.id === id && entry.digest === item.digest)
    ? bundledText(id as keyof typeof bundled, locale) : null;
}

// A package imported by the user may reuse an id, a display name, or both.
export function skillText(item: { packageId: string; skillId: string; bundled?: boolean }, locale = getLocale()) {
  if (!item.bundled || !Object.hasOwn(bundled, item.packageId)) return null;
  const text = bundledText(item.packageId as keyof typeof bundled, locale);
  return item.skillId === text.skill ? text : null;
}
