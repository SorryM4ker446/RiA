"use client";

import { ChevronDown, SlidersHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldGroup, FieldTitle } from "@/components/ui/field";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { SelectField, SelectOption } from "@/components/ui/select";
import { t } from "@/lib/locale";
import type { OpenAIImageOptions } from "@/lib/media/generation-recipe";
import { attachmentLabel } from "./draft";
import type { UploadableFilePart } from "./page-utils";

export function ImageOptionsPicker({ options, attachments, disabled, onChange }: {
  options: OpenAIImageOptions;
  attachments: UploadableFilePart[];
  disabled: boolean;
  onChange: (options: OpenAIImageOptions) => void;
}) {
  const masks = attachments.flatMap((file, index) => index > 0 && file.mediaType === "image/png"
    ? [{ index, label: (index + 1) + " · " + attachmentLabel(file) }] : []);
  const fields = [
    { key: "aspectRatio", choices: ["1:1", "3:2", "2:3"].map(value => ({ value, label: value })) },
    { key: "quality", choices: (["low", "medium", "high"] as const).map(value => ({ value, label: t(`chat.imageOptions.${value}`) })) },
    { key: "outputFormat", choices: ["png", "jpeg", "webp"].map(value => ({ value, label: value.toUpperCase() })) },
  ] as const;
  const summary = fields.flatMap(({ key, choices }) => choices.filter(item => item.value === options[key]).map(item => item.label));
  if (options.maskIndex !== undefined) summary.push(t("chat.imageOptions.mask"));
  const title = t("chat.imageOptions.title");
  return <Popover>
    <PopoverTrigger asChild>
      <Button size="sm" variant="ghost" className="composer-control min-w-0 max-w-52" disabled={disabled}
        aria-label={title} aria-description={summary.join(" · ") || undefined}>
        <SlidersHorizontal aria-hidden="true" data-icon="inline-start" />
        <span className="min-w-0 truncate max-sm:sr-only">{summary.join(" · ") || title}</span>
        <ChevronDown aria-hidden="true" className="max-sm:hidden" />
      </Button>
    </PopoverTrigger>
    <PopoverContent side="top" align="start" aria-label={title} collisionPadding={10}
      className="chat-list-scroll max-h-[var(--radix-popover-content-available-height)] w-80 max-w-[calc(100vw-1.5rem)] overflow-y-auto">
      <div className="mb-3 flex items-center justify-between">
        <h3 className="text-sm font-medium">{title}</h3>
        <Button variant="ghost" size="sm" disabled={disabled || summary.length === 0} onClick={() => onChange({})}>
          {t("chat.imageOptions.reset")}
        </Button>
      </div>
      <FieldGroup className="gap-3">
        {fields.map(({ key, choices }) => <Field key={key} className="gap-1.5">
          <FieldTitle>{t(`chat.imageOptions.${key}`)}</FieldTitle>
          <SegmentedControl size="sm" aria-label={t(`chat.imageOptions.${key}`)} busy={disabled}
            value={options[key] ?? "default"} options={[{ value: "default", label: t("chat.imageOptions.default") }, ...choices]}
            onValueChange={value => onChange({ ...options, [key]: value === "default" ? undefined : value })} />
        </Field>)}
        {attachments.length > 1 && attachments[0].mediaType.startsWith("image/") && <Field className="gap-1.5">
          <FieldTitle>{t("chat.imageOptions.mask")}</FieldTitle>
          <SelectField aria-label={t("chat.imageOptions.mask")} size="sm" disabled={disabled || !masks.length}
            value={options.maskIndex ?? ""} onValueChange={value => onChange({ ...options, maskIndex: value ? Number(value) : undefined })}>
            <SelectOption value="">{t("chat.imageOptions.noMask")}</SelectOption>
            {masks.map(({ index, label }) => <SelectOption key={index} value={index}>{label}</SelectOption>)}
          </SelectField>
          <FieldDescription className="text-xs">{t("chat.imageOptions.maskHint")}</FieldDescription>
        </Field>}
      </FieldGroup>
    </PopoverContent>
  </Popover>;
}
