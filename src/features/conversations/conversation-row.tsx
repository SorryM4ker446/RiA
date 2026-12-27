"use client";
import { useLocale } from "@/lib/locale/client";

import { formatRelativeTime, t, tf } from "@/lib/locale";

import { createContext, memo, useContext, useEffect, useReducer, useState, type ReactNode } from "react";
import { Archive, ArchiveRestore, Download, MoreHorizontal, Pin, PinOff, Tags } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { formatTime } from "@/features/chat/page-utils";
import type { Conversation } from "@/features/conversations/api-client";
import { removalKey } from "@/lib/ui/removal";

export const SELECTION_LIMIT = 50;

type Actions = {
  select: (id: string) => void; open: (chat: Conversation) => void;
  update: (chat: Conversation, value: { pinned?: boolean; archived?: boolean; tags?: string[] }) => Promise<boolean>;
  download: (id: string, format: "markdown" | "json") => void;
};

// One clock for the visible list. A tick only updates time cells, never menus
// or tag editors. Read the actual time on render, including for new pages.
const Minute = createContext(0);
function ConversationClock({ children }: { children: ReactNode }) {
  const [minute, tick] = useReducer(n => n + 1, 0);
  useEffect(() => {
    const timer = window.setInterval(tick, 60_000);
    return () => window.clearInterval(timer);
  }, []);
  return <Minute.Provider value={minute}>{children}</Minute.Provider>;
}

const ConversationTime = memo(function ConversationTime({ value }: { value: string }) {
  useLocale();
  useContext(Minute);
  return <time className="col-meta col-end" dateTime={value} title={formatTime(value)}>{formatRelativeTime(value)}</time>;
});

// Filter drafts do not change the loaded result. When selection changes, only
// rows with a different checkbox state need new props.
export const ConversationRows = memo(function ConversationRows({ chats, selected, disabled, select, open, update, download }:
  Actions & { chats: Conversation[]; selected: string[]; disabled: boolean }) {
  const ids = new Set(selected);
  return <ConversationClock>{chats.map(chat => <ConversationRow key={chat.id} chat={chat} selected={ids.has(chat.id)}
    disabled={disabled} selectDisabled={disabled || (ids.size >= SELECTION_LIMIT && !ids.has(chat.id))}
    select={select} open={open} update={update} download={download} />)}</ConversationClock>;
});

type Props = Actions & { chat: Conversation; selected: boolean; disabled: boolean; selectDisabled: boolean };
const ConversationRow = memo(function ConversationRow({ chat, selected, disabled, selectDisabled, select, open, update, download }: Props) {
  useLocale();
  const [editing, setEditing] = useState(false);
  const [tags, setTags] = useState("");
  return <article aria-label={chat.title} {...removalKey(chat.id)} data-selected={selected} className="item-row item-row-stack">
    {/* The columns match the list head: select, title, tags, messages, last activity, actions. */}
    <div className="data-row">
      <input type="checkbox" className="item-row-action size-3.5 shrink-0 accent-foreground" aria-label={`${t("conversationRow.select")} ${chat.title}`} checked={selected} disabled={selectDisabled} onChange={() => select(chat.id)} />
      <div className="flex min-w-0 items-center gap-2">
        <h2 className="min-w-0 text-sm font-medium"><button type="button" disabled={disabled} onClick={() => open(chat)} aria-label={chat.archived ? t("conversationRow.reopenAndOpen") : t("asset.openChat")} title={chat.title} className="item-row-open block w-full truncate">{chat.title}</button></h2>
        {chat.pinned && <span className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground"><Pin aria-hidden="true" className="size-3" /><span className="max-sm:sr-only">{t("conversationRow.pinned")}</span></span>}
        {chat.archived && <span className="shrink-0 text-xs text-muted-foreground">{t("conversations.filter.stateArchived")}</span>}
      </div>
      <p className="col-meta col-optional flex gap-1">{chat.tags.map(tag => <span key={tag} className="rounded bg-muted px-1.5 leading-5">{tag}</span>)}</p>
      <span className="col-meta col-end col-optional">{chat.messageCount}</span>
      <ConversationTime value={chat.lastMessageAt} />
      <div className="flex shrink-0 items-center justify-end gap-1">
        <Button size="icon-sm" variant="ghost" className="item-row-action" aria-label={chat.pinned ? t("conversationRow.unpin") : t("conversationRow.pin")} title={chat.pinned ? t("conversationRow.unpin") : t("conversationRow.pin")} disabled={disabled} onClick={() => void update(chat, { pinned: !chat.pinned })}>{chat.pinned ? <PinOff aria-hidden="true" /> : <Pin aria-hidden="true" />}</Button>
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild><Button id={`chat-actions-${chat.id}`} size="icon-sm" variant="ghost" className="item-row-action" aria-label={tf("ui.assistants.moreActionsFor", { v0: chat.title })} disabled={disabled}><MoreHorizontal aria-hidden="true" /></Button></DropdownMenuTrigger>
          <DropdownMenuContent align="end" onCloseAutoFocus={event => { if (editing) event.preventDefault(); }}><DropdownMenuGroup>
            <DropdownMenuItem disabled={disabled} onSelect={() => void update(chat, { archived: !chat.archived })}>{chat.archived ? <ArchiveRestore aria-hidden="true" /> : <Archive aria-hidden="true" />}{chat.archived ? t("conversationRow.restore") : t("conversationRow.archive")}</DropdownMenuItem>
            <DropdownMenuItem disabled={disabled} onSelect={() => { setTags(chat.tags.join(", ")); setEditing(true); }}><Tags aria-hidden="true" />{t("conversationRow.editTags")}</DropdownMenuItem>
            <DropdownMenuItem disabled={disabled} onSelect={() => download(chat.id, "markdown")}><Download aria-hidden="true" />{`${t("conversationRow.export")} Markdown`}</DropdownMenuItem>
            <DropdownMenuItem disabled={disabled} onSelect={() => download(chat.id, "json")}><Download aria-hidden="true" />{`${t("conversationRow.export")} JSON`}</DropdownMenuItem>
          </DropdownMenuGroup></DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
    {editing && <form className="item-row-action surface-enter pl-7" onSubmit={event => { event.preventDefault(); void update(chat, { tags: tags.split(/[,，]/).map(tag => tag.trim()).filter(Boolean) }).then(saved => { if (saved) setEditing(false); }); }}>
      <FieldGroup className="gap-2"><Field className="gap-2"><FieldLabel htmlFor={`chat-tags-${chat.id}`}>{t("conversationRow.tagsLabel")}</FieldLabel><Input id={`chat-tags-${chat.id}`} autoFocus value={tags} disabled={disabled} onChange={event => setTags(event.target.value)} maxLength={300} /><FieldDescription>{t("conversationRow.tagsHint")}</FieldDescription></Field>
        <div className="flex gap-2"><Button size="sm" type="submit" disabled={disabled}>{t("conversationRow.saveTags")}</Button><Button size="sm" type="button" variant="ghost" disabled={disabled} onClick={() => { setEditing(false); document.getElementById(`chat-actions-${chat.id}`)?.focus(); }}>{t("chat.common.cancel")}</Button></div>
      </FieldGroup>
    </form>}
  </article>;
});
