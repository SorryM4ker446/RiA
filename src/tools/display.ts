import { getLocale, t, type MessageKey } from "@/lib/locale";
import { zhCN } from "@/lib/locale/zh-CN";
import { currentToolId } from "./legacy-names";

// A saved invocation can outlive the tool catalog. Only RiA's own keys are
// translatable. An extension's label can coincide with any interface string.
export function toolText(id: string, field: "displayName" | "description" | "hint", fallback: string, locale = getLocale()) {
  const key = `tools.${currentToolId(id)}.${field}`;
  return Object.hasOwn(zhCN, key) ? t(key as MessageKey, locale) : fallback;
}
