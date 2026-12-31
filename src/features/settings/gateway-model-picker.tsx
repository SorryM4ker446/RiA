"use client";

import { useId, useMemo, useState, type KeyboardEvent } from "react";
import { Check, ChevronDown, ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { SelectField, SelectOption } from "@/components/ui/select";
import { t, tf } from "@/lib/locale";
import { cn } from "@/lib/utils/cn";

const pageSize = 48;

export function GatewayModelPicker({ models, value, disabled, onChange, label = t("settings.gateway.selectModel") }: {
  models: string[];
  label?: string;
  value?: string;
  disabled: boolean;
  onChange: (modelId: string) => void;
}) {
  const placeholder = tf("settings.gateway.modelCount", { count: models.length });
  const selected = value ? models.indexOf(value) : -1;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [position, setPosition] = useState(0);
  const listId = useId();
  const matches = useMemo(() => {
    const term = query.trim().toLowerCase();
    return term ? models.filter(id => id.toLowerCase().includes(term)) : models;
  }, [models, query]);
  const active = Math.max(0, Math.min(position, matches.length - 1));
  const start = Math.floor(active / pageSize) * pageSize;
  const end = Math.min(start + pageSize, matches.length);

  function choose(modelId: string) {
    if (disabled || !modelId) return;
    if (value !== modelId) onChange(modelId);
    setOpen(false);
  }

  // Radix Select provides native typeahead and focus. Limit the number of
  // items mounted for a large catalog, including while the popup is closed.
  if (models.length <= pageSize) return <SelectField aria-label={label} className="min-w-0 flex-1 basis-36" size="sm"
    disabled={disabled} value={selected >= 0 ? value : ""} onValueChange={choose}>
    <SelectOption value="" disabled>{placeholder}</SelectOption>
    {models.map(model => <SelectOption key={model} value={model}>{model}</SelectOption>)}
  </SelectField>;

  function toggle(next: boolean) {
    if (next) {
      setQuery("");
      setPosition(Math.max(0, selected));
    }
    setOpen(next);
  }

  function navigate(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter") {
      event.preventDefault();
      if (matches.length) choose(matches[active]);
      return;
    }
    if (!matches.length) return;
    const step = { ArrowDown: 1, ArrowUp: -1, PageDown: pageSize, PageUp: -pageSize }[event.key];
    if (step === undefined) return;
    event.preventDefault();
    setPosition(Math.min(matches.length - 1, Math.max(0, active + step)));
  }

  return <Popover open={open && !disabled} onOpenChange={toggle}>
    <PopoverTrigger asChild>
      <Button role="combobox" size="sm" variant="outline" disabled={disabled} aria-label={label}
        className="min-w-0 flex-1 basis-36 justify-between" onKeyDown={event => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            toggle(true);
          }
        }}>
        <span className="truncate">{selected >= 0 ? value : placeholder}</span>
        <ChevronDown aria-hidden="true" />
      </Button>
    </PopoverTrigger>
    <PopoverContent aria-label={label} align="end" collisionPadding={10}
      className="w-[max(18rem,var(--radix-popover-trigger-width))] max-w-[calc(100vw-1.5rem)] p-1.5"
      onEscapeKeyDown={event => { if (event.isComposing) event.preventDefault(); }}>
      <Input role="combobox" aria-label={t("models.searchLabel")} placeholder={t("models.searchLabel")} autoComplete="off"
        aria-expanded={open} aria-controls={listId} aria-autocomplete="list"
        aria-activedescendant={matches.length ? `${listId}-${active}` : undefined}
        onKeyDown={navigate} value={query} onChange={event => { setQuery(event.target.value); setPosition(0); }} />
      <div id={listId} role="listbox" aria-label={label}
        className="chat-list-scroll mt-1 max-h-[min(14rem,calc(var(--radix-popover-content-available-height,20rem)-6rem))] overflow-y-auto overscroll-contain">
        {matches.slice(start, end).map((model, offset) => {
          const index = start + offset;
          return <div key={model} id={`${listId}-${index}`} role="option" aria-selected={model === value}
            aria-setsize={matches.length} aria-posinset={index + 1} ref={index === active ? revealOption : undefined}
            className={cn("flex cursor-pointer items-center gap-2 rounded-md px-2 py-2 text-sm", active === index && "bg-accent text-accent-foreground")}
            onMouseMove={() => setPosition(index)} onMouseDown={event => event.preventDefault()} onClick={() => choose(model)}>
            <Check aria-hidden="true" className={cn("size-4 shrink-0", model !== value && "invisible")} />
            <span className="truncate" title={model}>{model}</span>
          </div>;
        })}
      </div>
      {matches.length ? <div className="mt-1 flex items-center justify-between gap-2">
        <Button size="icon-sm" variant="ghost" aria-label={t("knowledge.previousPage")} disabled={!start}
          onClick={() => setPosition(start - pageSize)}><ChevronLeft aria-hidden="true" /></Button>
        <span role="status" className="text-xs text-muted-foreground">{start + 1}–{end} / {matches.length}</span>
        <Button size="icon-sm" variant="ghost" aria-label={t("knowledge.nextPage")} disabled={end === matches.length}
          onClick={() => setPosition(end)}><ChevronRight aria-hidden="true" /></Button>
      </div> : <p role="status" className="p-3 text-center text-sm text-muted-foreground">{t("ui.models.catalog-results.noMatchingModels")}</p>}
    </PopoverContent>
  </Popover>;
}

function revealOption(node: HTMLDivElement | null) {
  node?.scrollIntoView({ block: "nearest" });
}
