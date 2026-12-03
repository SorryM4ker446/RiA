"use client";

import { ChevronDown } from "lucide-react";
import { useId, useRef, useState, type KeyboardEvent } from "react";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { t } from "@/lib/locale";
import { cn } from "@/lib/utils/cn";

function revealActiveOption(option: HTMLDivElement | null) {
  const list = option?.parentElement;
  if (!option || !list) return;
  const reveal = () => {
    const top = option.offsetTop;
    const bottom = top + option.offsetHeight;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
  };
  reveal();
  // The popover can acquire its final height after the option has mounted.
  const resize = new ResizeObserver(reveal);
  resize.observe(list);
  return () => resize.disconnect();
}

export function DocumentTopicField({ id, name, value, topics, disabled, onChange }: {
  id: string; name?: string; value: string; topics: string[]; disabled: boolean; onChange: (value: string) => void;
}) {
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  const anchor = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<"all" | "filtered" | null>(null);
  const [active, setActive] = useState<string | null>(null);
  const query = value.trim().toLocaleLowerCase();
  const options = menu === "filtered" ? topics.filter(topic => topic.toLocaleLowerCase().includes(query)) : topics;
  const open = !disabled && menu !== null && options.length > 0;
  const activeIndex = active === null ? -1 : options.indexOf(active);

  function close() {
    setMenu(null);
    setActive(null);
  }
  function choose(topic: string) {
    onChange(topic);
    close();
    input.current?.focus();
  }
  function navigate(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const choices = open ? options : topics;
      if (!choices.length) return;
      event.preventDefault();
      const direction = event.key === "ArrowDown" ? 1 : -1;
      const size = choices.length;
      const index = open && activeIndex >= 0 ? (activeIndex + direction + size) % size : direction > 0 ? 0 : size - 1;
      if (!open) setMenu("all");
      setActive(choices[index]);
    } else if (open && event.key === "Enter" && activeIndex >= 0) {
      event.preventDefault();
      choose(options[activeIndex]);
    } else if (event.key === "Escape" && menu !== null) {
      event.preventDefault();
      close();
    }
  }

  return <Field className="min-w-0 gap-2">
    <FieldLabel className="text-xs" htmlFor={id}>{t("documents.collectionLabel")}</FieldLabel>
    <Popover open={open} onOpenChange={next => { if (!next) close(); }}>
      <PopoverAnchor asChild>
        <div ref={anchor} className="relative flex items-center">
          <Input ref={input} id={id} name={name} role="combobox" autoComplete="off" maxLength={40} disabled={disabled}
            aria-autocomplete="list" aria-expanded={open} aria-controls={open ? listId : undefined}
            aria-activedescendant={open && activeIndex >= 0 ? `${listId}-${activeIndex}` : undefined}
            className={topics.length ? "pr-10" : undefined} value={value} placeholder={t("documents.collectionPlaceholder")}
            onBlur={close} onKeyDown={navigate} onChange={event => { onChange(event.target.value); setActive(null); setMenu("filtered"); }} />
          {!!topics.length && <Button type="button" variant="ghost" size="icon-sm" className="absolute right-0.5" tabIndex={-1}
            disabled={disabled} aria-label={t("documents.collectionOptions")} aria-expanded={open} aria-controls={open ? listId : undefined}
            onMouseDown={event => event.preventDefault()} onClick={() => { input.current?.focus(); if (open) close(); else setMenu("all"); }}>
            <ChevronDown className={cn("text-muted-foreground transition-transform", open && "rotate-180")} />
          </Button>}
        </div>
      </PopoverAnchor>
      <PopoverContent align="start" sideOffset={6} collisionPadding={8} role="presentation"
        className="w-[var(--radix-popover-trigger-width)] max-w-[calc(100vw-1rem)] p-1"
        onOpenAutoFocus={event => event.preventDefault()} onCloseAutoFocus={event => event.preventDefault()}
        onPointerDownOutside={event => { if (event.target instanceof Node && anchor.current?.contains(event.target)) event.preventDefault(); }}>
        <div id={listId} role="listbox" aria-label={t("documents.collectionOptions")}
          className="chat-list-scroll relative max-h-[min(15rem,calc(var(--radix-popover-content-available-height,15.5rem)-0.5rem))] overflow-y-auto">
          {options.map((topic, index) => <div key={topic} id={`${listId}-${index}`} role="option" aria-selected={value === topic}
            ref={topic === active ? revealActiveOption : undefined}
            className={cn("cursor-pointer truncate rounded-md px-3 py-2 text-sm hover:bg-accent hover:text-accent-foreground", topic === active && "bg-accent text-accent-foreground")}
            onMouseDown={event => event.preventDefault()} onClick={() => choose(topic)}>{topic}</div>)}
        </div>
      </PopoverContent>
    </Popover>
  </Field>;
}
