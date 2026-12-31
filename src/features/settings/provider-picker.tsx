"use client";

import { Check, ChevronsUpDown, Pencil, Plus, Search } from "lucide-react";
import { useId, useRef, useState, type KeyboardEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Status } from "@/components/ui/status";
import { t } from "@/lib/locale";
import { cn } from "@/lib/utils/cn";

type ProviderChoice = { providerId: string; displayName: string; configured: boolean; pending?: boolean; detail?: string };

function Choice({ provider }: { provider: ProviderChoice }) {
  return <>
    <span className="min-w-0 text-left">
      <span className="block truncate" title={provider.displayName}>{provider.displayName}</span>
      {provider.detail && <span className="block truncate text-xs font-normal text-muted-foreground" title={provider.detail}>{provider.detail}</span>}
    </span>
    {provider.pending && <Pencil className="size-3 shrink-0 text-muted-foreground" aria-label={t("settings.pendingKey")} />}
    <Status className="ml-auto font-normal" tone={provider.configured ? "success" : "neutral"}>
      {t(provider.configured ? "settings.configured" : "settings.notConfigured")}
    </Status>
  </>;
}

export function ProviderPicker({ providers, value, onValueChange, label, disabled, onAdd }: {
  providers: readonly ProviderChoice[];
  value: string;
  onValueChange: (id: string) => void;
  label: string;
  disabled?: boolean;
  onAdd?: () => void;
}) {
  const listId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeId, setActiveId] = useState<string | null>(null);
  const current = providers.find(provider => provider.providerId === value);
  const search = query.trim().toLowerCase();
  const options = providers.filter(provider => provider.displayName.toLowerCase().includes(search)
    || provider.providerId.toLowerCase().includes(search) || provider.detail?.toLowerCase().includes(search))
    .sort((a, b) => Number(b.configured) - Number(a.configured));
  const active = Math.max(0, options.findIndex(provider => provider.providerId === activeId));

  function toggle(next: boolean) {
    if (next) {
      setQuery("");
      setActiveId(value);
    }
    setOpen(next);
  }

  function choose(id: string) {
    if (disabled) return;
    setOpen(false);
    if (id !== value) onValueChange(id);
  }

  function navigate(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter") {
      event.preventDefault();
      if (options[active]) choose(options[active].providerId);
    } else if (options.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      const direction = event.key === "ArrowDown" ? 1 : -1;
      setActiveId(options[(active + direction + options.length) % options.length].providerId);
    }
  }

  return <Popover open={open && !disabled} onOpenChange={toggle}>
    <PopoverTrigger ref={trigger} asChild>
      <Button variant="outline" className={cn("w-full min-w-0 shrink justify-start px-3", current?.detail && "h-auto py-1.5")} disabled={disabled || !providers.length}
        aria-label={label} aria-describedby={listId + "-value"}
        onKeyDown={event => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            toggle(true);
          }
        }}>
        <span id={listId + "-value"} className="flex min-w-0 flex-1 items-center gap-2">
          {current ? <Choice provider={current} /> : label}
        </span>
        <ChevronsUpDown aria-hidden="true" className="text-muted-foreground" />
      </Button>
    </PopoverTrigger>
    <PopoverContent align="start" sideOffset={6} collisionPadding={10} aria-label={label}
      className="w-[max(17rem,var(--radix-popover-trigger-width))] max-w-[calc(100vw-1.5rem)] p-1.5"
      onEscapeKeyDown={event => {
        if (event.isComposing) event.preventDefault();
        // Reopening during the exit animation reuses the focus scope. The
        // previous dismissal may have targeted a different form field.
        else trigger.current?.focus({ preventScroll: true });
      }}>
      <div className="relative mb-1.5">
        <Search aria-hidden="true" className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground" />
        <Input role="combobox" aria-expanded={open} aria-controls={listId} aria-autocomplete="list"
          aria-activedescendant={options.length ? `${listId}-${active}` : undefined}
          aria-label={t("settings.searchProviders")} placeholder={t("settings.searchProviders")} autoComplete="off"
          className="pl-9" value={query} onKeyDown={navigate}
          onChange={event => { setQuery(event.target.value); setActiveId(null); }} />
      </div>
      <div id={listId} role="listbox" aria-label={label}
        className={cn("chat-list-scroll overflow-y-auto overscroll-contain", onAdd
          ? "max-h-[min(16rem,calc(var(--radix-popover-content-available-height,22rem)-6rem))]"
          : "max-h-[min(16rem,calc(var(--radix-popover-content-available-height,20rem)-3.5rem))]")}>
        {options.map((provider, index) => (
          <div key={provider.providerId} id={`${listId}-${index}`} role="option" aria-selected={provider.providerId === value}
            ref={index === active ? revealOption : undefined}
            className={cn("flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-2 text-sm", index === active && "bg-accent text-accent-foreground")}
            onMouseMove={() => setActiveId(provider.providerId)} onMouseDown={event => event.preventDefault()} onClick={() => choose(provider.providerId)}>
            <Check className={cn("size-4 shrink-0", provider.providerId !== value && "invisible")} aria-hidden="true" />
            <Choice provider={provider} />
          </div>
        ))}
      </div>
      {!options.length && <p role="status" className="px-3 py-4 text-center text-sm text-muted-foreground">{t("settings.noMatchingProviders")}</p>}
      {onAdd && <Button variant="ghost" size="sm" className="mt-1 w-full justify-start" onClick={() => {
        setOpen(false);
        onAdd();
      }}>
        <Plus aria-hidden="true" data-icon="inline-start" />{t("settings.gateway.add")}
      </Button>}
    </PopoverContent>
  </Popover>;
}

function revealOption(option: HTMLDivElement | null) {
  option?.scrollIntoView({ block: "nearest" });
}
