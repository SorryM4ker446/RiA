"use client";

import { useLayoutEffect, useRef } from "react";
import type { UIMessage } from "ai";
import { AlertCircle, Check, ChevronRight, Copy } from "lucide-react";
import { MarkdownMessage } from "@/components/chat/markdown-message";
import { movedSection, previousEnd, TextSelection, type SectionSource } from "@/components/chat/text-selection";
import { useTextCopy } from "@/components/chat/use-text-copy";
import { Button } from "@/components/ui/button";
import { t } from "@/lib/locale";
import { useLocale } from "@/lib/locale/client";

export function CopyMessage({ text, kind }: { text: string; kind: "question" | "answer" }) {
  useLocale();
  const { state, copy } = useTextCopy();
  const label = kind === "question" ? t("chat.messages.copyMessage") : t("chat.messages.copyAnswer");
  const name = state === "refused" ? t("chat.messages.copyAnswerRefused") : label;
  return <Button
    aria-label={name} title={state === "copied" ? t("chat.code.copied") : name}
    onClick={() => void copy(text)}
    size="icon" type="button" variant="ghost"
  >
    {state === "copied" ? (
      <Check aria-hidden className="copy-confirm-icon size-3.5 text-success" />
    ) : state === "refused" ? (
      <AlertCircle aria-hidden className="size-3.5 text-destructive" />
    ) : <Copy aria-hidden className="size-3.5" />}
  </Button>;
}

function textParts(parts?: UIMessage["parts"]) {
  if (!parts) return;
  const texts = parts.filter(part => part.type === "text").map(part => part.text);
  // Keep empty slots before the last visible part, including a part that
  // started earlier but has not received its first delta yet.
  while (texts.length) {
    const last = texts.length - 1;
    texts[last] = texts[last].trimEnd();
    if (texts[last]) return texts;
    texts.pop();
  }
}

/** Keep each section mounted as later steps arrive. A reader can be
 * selecting the first sentence when the next one starts streaming. */
export function ReplyText({ sections, parts, writing, replayed, collapsible }: {
  sections: string[]; parts?: UIMessage["parts"]; writing?: boolean; replayed: number; collapsible: boolean;
}) {
  const container = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const source = { sections, parts: textParts(parts) };
  const seen = useRef<SectionSource>({});
  useLayoutEffect(() => { seen.current = source; });
  // Only text added after the previously visible end can fade. Earlier
  // parallel parts can grow even when the last part itself is unchanged.
  const arrival = () => {
    const { sections: before } = seen.current;
    const last = sections.length - 1;
    if (!before?.length) return { first: 0 };
    const end = previousEnd(seen.current, source);
    if (end) return {
      first: end.section === last ? end.end : 0,
      moved: end.shift !== 0 || last !== before.length - 1 || end.section !== last,
    };
    if (before.length === sections.length) {
      return { first: sections[last].startsWith(before[last]) ? before[last].length : Infinity };
    }
    if (movedSection(sections, before, last) !== undefined) return { first: Infinity };
    const previous = before.join("");
    const combined = sections.join("");
    const start = combined.length - sections[last].length;
    return { first: combined.startsWith(previous) ? Math.max(0, previous.length - start) : Infinity };
  };
  useLayoutEffect(() => {
    const group = container.current;
    const toggle = button.current;
    if (!group || !toggle) return;
    const earlier = group.querySelectorAll(":scope > .markdown-message:not(:last-child)");
    const selection = window.getSelection();
    const reading = selection && !selection.isCollapsed && selection.rangeCount && selection.getRangeAt(0).intersectsNode(group);
    // Electron's Find can reveal a match in collapsed text. React's hidden
    // prop is boolean and cannot express the until-found state.
    const expand = (open: boolean) => {
      toggle.setAttribute("aria-expanded", String(open));
      earlier.forEach(element => {
        if (open) element.removeAttribute("hidden");
        else element.setAttribute("hidden", "until-found");
      });
    };
    const reveal = () => expand(true);
    const click = () => expand(toggle.getAttribute("aria-expanded") !== "true");
    expand(!!reading || group.contains(document.activeElement) || toggle.getAttribute("aria-expanded") === "true");
    toggle.addEventListener("click", click);
    group.addEventListener("beforematch", reveal);
    return () => {
      toggle.removeEventListener("click", click);
      group.removeEventListener("beforematch", reveal);
      earlier.forEach(element => element.removeAttribute("hidden"));
    };
  }, [collapsible, sections.length]);
  return <>
    {collapsible ? <button ref={button} type="button" data-chat-copy-ignore
      className="group mb-2 flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
      <ChevronRight className="size-3 group-aria-expanded:rotate-90" aria-hidden />
      {t("chat.messages.earlierOutput")}
    </button> : null}
    <div ref={container} className="reply-sections">
      <TextSelection container={container} {...source}>
        {sections.map((value, index) => {
          const active = writing && index === sections.length - 1;
          return <MarkdownMessage key={index} text={value}
            streaming={active ? { arrival, replayed } : undefined} />;
        })}
      </TextSelection>
    </div>
  </>;
}
