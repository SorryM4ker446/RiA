"use client";
import { Languages } from "lucide-react";
import { SelectField, SelectOption } from "@/components/ui/select";
import { t, type Locale } from "@/lib/locale";
import { useLocale } from "@/lib/locale/client";

export function ExportLanguage({ value, onChange, disabled }: { value?: Locale; onChange: (value?: Locale) => void; disabled: boolean }) {
  useLocale();
  return <SelectField aria-label={t("ui.knowledge.document-viewer.labelLanguage")} title={t("ui.knowledge.document-viewer.labelLanguageHint")}
    value={value ?? ""} onValueChange={next => onChange(next ? next as Locale : undefined)}
    size="sm" variant="ghost" fluid className="w-auto min-w-0 shrink-0" disabled={disabled}>
    <SelectOption value=""><span className="inline-flex items-center gap-1"><Languages aria-hidden="true" />{t("ui.knowledge.document-viewer.defaultLanguage")}</span></SelectOption>
    <SelectOption value="zh-CN">简体中文</SelectOption>
    <SelectOption value="en-US">English</SelectOption>
  </SelectField>;
}
