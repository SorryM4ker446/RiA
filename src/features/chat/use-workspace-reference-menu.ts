import { useEffect, useId, useState, type KeyboardEvent, type RefObject } from "react";
import { FileText, Folder } from "lucide-react";
import { t } from "@/lib/locale";
import { workspaceReferenceSchema, workspaceReferenceText, type WorkspaceReference } from "@/lib/project-files/reference-schema";
import { useMenuSelection, type SlashItem } from "./slash-menu";

export function useWorkspaceReferenceMenu({ input, chatId, grantId, textarea, insert }: {
  input: string; chatId?: string | null; grantId?: string | null; textarea: RefObject<HTMLTextAreaElement | null>;
  insert: (reference: WorkspaceReference, start: number, end: number) => boolean;
}) {
  const listId = useId();
  const [caret, setCaret] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [result, setResult] = useState<{ key: string; entries: WorkspaceReference[]; failed?: boolean } | null>(null);
  const match = chatId && grantId && input.includes("@")
    ? /(?:^|[^A-Za-z0-9_./@-])@([^\s"@:*?]{0,180})$/u.exec(input.slice(0, caret)) : null;
  const query = match?.[1].replaceAll("\\", "/") ?? "";
  const start = caret - (match?.[1].length ?? 0) - 1;
  const key = chatId && grantId && match ? JSON.stringify([chatId, grantId, start, query]) : null;
  const open = !!key && dismissed !== key;
  // A later visit to the same query must wait for its own workspace snapshot.
  if (result && (!open || result.key !== key)) setResult(null);
  useEffect(() => {
    if (!key || !open || !chatId || !grantId) return;
    const abort = new AbortController();
    const params = new URLSearchParams({ grantId, query });
    const load = async () => {
      try {
        const response = await fetch(`/api/conversations/${encodeURIComponent(chatId)}/workspace-references?${params}`, { signal: abort.signal });
        const payload = await response.json();
        if (!response.ok) throw new Error(String(response.status));
        if (!abort.signal.aborted) setResult({ key, entries: workspaceReferenceSchema.array().parse(payload.data) });
      } catch { if (!abort.signal.aborted) setResult({ key, entries: [], failed: true }); }
    };
    const timer = window.setTimeout(() => void load(), 120);
    return () => { window.clearTimeout(timer); abort.abort(); };
  }, [key, open, chatId, grantId, query]);
  const entries = key === result?.key ? result.entries : [];
  const items: SlashItem[] = entries.map(entry => ({
    key: entry.path, group: "workspace", label: entry.path === "." ? t("chat.workspaceReference.root") : entry.path.split("/").at(-1) ?? entry.path,
    description: entry.path.includes("/") ? entry.path : "", icon: entry.kind === "directory" ? Folder : FileText,
    run: () => {
      if (!insert(entry, start, caret)) { setDismissed(key); return; }
      const end = start + workspaceReferenceText(entry.path).length + 1;
      const box = textarea.current;
      setCaret(end);
      requestAnimationFrame(() => { if (box && textarea.current === box) { box.focus(); box.setSelectionRange(end, end); } });
    },
  }));
  const { activeIndex, setActiveIndex } = useMenuSelection(open ? key : null, items);
  const dismiss = () => setDismissed(key);
  const onCaret = (value: number) => { setCaret(value); if (!match) setDismissed(null); };
  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (!open || event.nativeEvent.isComposing) return false;
    if (event.key === "Escape") { event.preventDefault(); dismiss(); return true; }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (items.length) setActiveIndex((activeIndex + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length);
      return true;
    }
    if (event.key === "Enter" || (event.key === "Tab" && items.length)) {
      event.preventDefault();
      items[activeIndex]?.run();
      return true;
    }
    return false;
  }
  const notice = result?.key !== key ? t("chat.workspaceReference.loading") : result?.failed ? t("chat.workspaceReference.unavailable")
    : !entries.length ? t("chat.workspaceReference.empty") : undefined;
  return { open, notice, query, listId, items, activeIndex, setActiveIndex, select: (item: SlashItem) => item.run(), dismiss, onCaret, onKeyDown };
}
