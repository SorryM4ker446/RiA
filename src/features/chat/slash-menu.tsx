"use client";
import { useLayoutEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import * as PopoverPrimitive from "@radix-ui/react-popover";
import { Book, BookPlus, Box, Boxes, Brain, Check, FileOutput, FileText, Globe, ListChecks, Minimize2, Plug, Wrench } from "lucide-react";
import { t } from "@/lib/locale";
import { cn } from "@/lib/utils/cn";

export type SlashIcon = ComponentType<{ className?: string; "aria-hidden"?: boolean }>;
export type SlashGroup = "recent" | "tools" | "skills" | "plugins" | "templates" | "workspace";
export type SlashItem = {
  key: string;
  group: SlashGroup;
  label: string;
  description: string;
  meta?: string;
  icon: SlashIcon;
  chosen?: boolean;
  /** Shown instead of acting: why this cannot be used now. */
  blocked?: string;
  /** Choosing a blocked row goes to where it can be set up. */
  opensSetup?: boolean;
  /** Text that finds the item but is not shown, such as its id. */
  terms?: string;
  run: () => void;
};

const TOOL_ICONS: Record<string, SlashIcon> = { compactContext: Minimize2, webSearch: Globe, searchKnowledge: Book, saveKnowledgeEntry: BookPlus, createTask: ListChecks, readDocument: FileText, convertDocument: FileOutput };
export const toolIcon = (toolId: string, isExtension: boolean): SlashIcon => isExtension ? Plug : TOOL_ICONS[toolId] ?? Wrench;
export const SKILL_ICON: SlashIcon = Box;
export const TEMPLATE_ICON: SlashIcon = Boxes;

/**
 * The word being typed after a slash, when there is one. A slash opens the menu
 * only where a word could start, so a path or a date written in a sentence never does.
 */
export function slashQuery(text: string, caret: number): { query: string; start: number } | null {
  const before = text.slice(0, caret);
  const match = /(?:^|\s)\/([^\s/]*)$/.exec(before);
  return match ? { query: match[1], start: before.length - match[1].length - 1 } : null;
}

/** Best matches first: the name's start, then anywhere in the name, then what it does. */
export function filterSlashItems(items: SlashItem[], query: string) {
  const wanted = query.trim().toLowerCase();
  if (!wanted) return items;
  const rank = (item: SlashItem) => {
    const label = item.label.toLowerCase();
    if (label.startsWith(wanted)) return 0;
    if (label.includes(wanted) || item.terms?.toLowerCase().includes(wanted)) return 1;
    return `${item.description} ${item.meta ?? ""}`.toLowerCase().includes(wanted) ? 2 : -1;
  };
  return items.map(item => ({ item, rank: rank(item) })).filter(entry => entry.rank >= 0).sort((a, b) => a.rank - b.rank).map(entry => entry.item);
}

function highlighted(text: string, query: string): ReactNode {
  const wanted = query.trim().toLowerCase();
  const at = wanted ? text.toLowerCase().indexOf(wanted) : -1;
  if (at < 0) return text;
  return <>{text.slice(0, at)}<mark className="slash-item-match">{text.slice(at, at + wanted.length)}</mark>{text.slice(at + wanted.length)}</>;
}

// Track the item rather than its index when asynchronous results change order.
export function useMenuSelection(word: string | null, items: SlashItem[]) {
  const [selection, setSelection] = useState<{ word: string; key: string } | null>(null);
  const index = selection && selection.word === word ? items.findIndex(item => item.key === selection.key) : -1;
  if (selection && index < 0) setSelection(null);
  const activeIndex = items.length ? Math.max(0, index) : -1;
  function setActiveIndex(next: number) {
    if (word && items[next]) setSelection({ word, key: items[next].key });
  }
  return { activeIndex, setActiveIndex };
}

type MenuProps = {
  open: boolean;
  /** Why some of what is usually here is not. */
  notice?: string;
  items: SlashItem[];
  activeIndex: number;
  query: string;
  listId: string;
  listLabel: string;
  anchor: ReactNode;
  onActivate: (index: number) => void;
  onSelect: (item: SlashItem) => void;
  onDismiss: () => void;
};

export function SlashMenu({ open, notice: liveNotice, items: liveItems, activeIndex, query: liveQuery, listId, listLabel, anchor, onActivate, onSelect, onDismiss }: MenuProps) {
  // Closing clears the list, and the panel is still fading out then. It keeps what
  // it showed, or it would collapse to a bright sliver above the composer.
  const [shown, setShown] = useState({ items: liveItems, query: liveQuery, notice: liveNotice });
  if (open && (shown.items !== liveItems || shown.query !== liveQuery || shown.notice !== liveNotice)) setShown({ items: liveItems, query: liveQuery, notice: liveNotice });
  const { items, query, notice } = open ? { items: liveItems, query: liveQuery, notice: liveNotice } : shown;
  return <PopoverPrimitive.Root open={open} modal={false}>
    <PopoverPrimitive.Anchor asChild>{anchor}</PopoverPrimitive.Anchor>
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Content
        className="slash-menu"
        inert={!open}
        side="top" align="start" sideOffset={8} collisionPadding={8}
        onOpenAutoFocus={event => event.preventDefault()}
        onCloseAutoFocus={event => event.preventDefault()}
        onEscapeKeyDown={event => event.preventDefault()}
        onInteractOutside={event => { if (!(event.target as Element | null)?.closest?.(".composer-input")) onDismiss(); else event.preventDefault(); }}
      >
        <MenuList items={items} query={query} notice={notice} listId={listId} listLabel={listLabel}
          activeIndex={activeIndex} onActivate={onActivate} onSelect={onSelect} />
      </PopoverPrimitive.Content>
    </PopoverPrimitive.Portal>
  </PopoverPrimitive.Root>;
}

// Mount the observers with the portal's actual DOM, including on the first open.
function MenuList({ items, query, notice, listId, listLabel, activeIndex, onActivate, onSelect }: Omit<MenuProps, "open" | "anchor" | "onDismiss">) {
  const listRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const markerRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const list = listRef.current!, content = contentRef.current!, marker = markerRef.current!;
    const row = content.querySelector<HTMLElement>('[aria-selected="true"]');
    const measure = () => {
      // CSS caps the animated height at the available space on the chosen side.
      list.style.height = content.offsetHeight + "px";
      marker.hidden = !row;
      if (!row) return;
      const top = row.offsetTop, height = row.offsetHeight;
      marker.style.transform = "translateY(" + top + "px)";
      marker.style.height = height + "px";
      if (activeIndex === 0) list.scrollTop = Math.max(0, top + height - list.clientHeight);
      else if (top < list.scrollTop) list.scrollTop = Math.max(0, top - Math.min(28, Math.max(0, list.clientHeight - height)));
      else if (top + height > list.scrollTop + list.clientHeight) list.scrollTop = top + height - list.clientHeight;
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(content);
    observer.observe(list);
    return () => observer.disconnect();
  }, [activeIndex, items, notice]);

  return (
    <div ref={listRef} id={listId} role="listbox" aria-label={listLabel} className="slash-menu-list">
      <div ref={contentRef} className="slash-menu-content">
        <div ref={markerRef} aria-hidden="true" className="slash-menu-marker" />
        {notice ? <p role="status" className="slash-menu-notice">{notice}</p> : null}
        {items.map((item, index) => {
          const heading = item.group !== items[index - 1]?.group ? t(`chat.slash.group.${item.group}`) : null;
          const Icon = item.icon;
          return <div key={`${item.group}:${item.key}`} role="presentation">
            {heading ? <div role="presentation" className="slash-menu-heading">{heading}</div> : null}
            <div
              id={`${listId}-${index}`}
              role="option"
              aria-selected={index === activeIndex}
              aria-disabled={item.blocked ? true : undefined}
              data-slash-index={index}
              className={cn("slash-item", index === activeIndex && "slash-item-active")}
              onMouseMove={() => { if (index !== activeIndex) onActivate(index); }}
              // The caret stays in the message box the whole time the menu is open.
              onMouseDown={event => event.preventDefault()}
              onClick={() => onSelect(item)}
            >
              <Icon aria-hidden={true} className="slash-item-icon" />
              <span className="slash-item-label truncate">{highlighted(item.label, query)}</span>
              {item.blocked || item.description ? <span className="slash-item-description truncate">{item.blocked ?? item.description}</span> : null}
              {item.chosen ? <Check aria-label={t("chat.slash.chosen")} className="slash-item-check" /> : item.meta ? <span className="slash-item-meta truncate">{item.meta}</span> : null}
            </div>
          </div>;
        })}
      </div>
    </div>
  );
}
