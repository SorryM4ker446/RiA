"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { FileDiff, Undo2, Redo2 } from "lucide-react";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Spinner } from "@/components/ui/spinner";
import { formatDateTime, t, tf } from "@/lib/locale";
import { useLocale } from "@/lib/locale/client";
import type { TerminalRecoveryResult } from "@/lib/project-files/terminal-recovery";
import { DiffText } from "./diff-text";

/** Recovery always starts with a fresh comparison. No observed change is selected by default. */
export function TerminalRecovery({ chatId, runIds, grantId, path, disabled, onApplied }: {
  chatId: string; runIds: string[]; grantId: string; path: string; disabled: boolean; onApplied: () => Promise<void>;
}) {
  useLocale();
  const [view, setView] = useState<TerminalRecoveryResult | "preview" | "error" | null>(null);
  const [saving, setSaving] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const previousHeight = useRef(0);
  useLayoutEffect(() => {
    const node = panel.current;
    const before = previousHeight.current;
    previousHeight.current = 0;
    if (!node || !before || !view) return;
    if (!node.contains(document.activeElement)) node.focus({ preventScroll: true });
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const after = node.offsetHeight;
    if (before === after) return;
    const animation = node.animate([{ height: before + "px" }, { height: after + "px" }],
      { duration: 220, easing: "cubic-bezier(.2, 0, 0, 1)" });
    return () => animation.cancel();
  }, [view]);
  const [picked, setPicked] = useState<number[]>([]);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);

  async function request(action: "preview" | "apply" | "undo" | "redo") {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    const selection = action === "apply" && view && typeof view === "object" ? { version: view.version, hunkIds: picked } :
      action !== "preview" ? { token: result?.history?.token } : {};
    if (action === "preview") setView("preview");
    else setSaving(true);
    try {
      const response = await fetch(`/api/conversations/${encodeURIComponent(chatId)}/terminal-recovery`, {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: controller.signal,
        body: JSON.stringify({ action, grantId, path, runIds, ...selection }),
      });
      if (!response.ok) throw new Error();
      const { data }: { data: TerminalRecoveryResult } = await response.json();
      if (controller.signal.aborted) return;
      previousHeight.current = panel.current?.offsetHeight ?? 0;
      setPicked([]);
      setView(data);
      if (["applied", "undone", "redone"].includes(data.status)) void onApplied();
    } catch {
      if (!controller.signal.aborted) setView("error");
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setSaving(false);
      }
    }
  }

  const label = tf("ui.chat.terminalRecovery.open", { path });
  const result = typeof view === "object" ? view : null;
  const ready = result?.status === "ready";
  const feedback = typeof view === "string" ? view : view?.status;
  return <AlertDialog open={!!view} onOpenChange={open => {
    if (open) void request("preview");
    else if (!saving) {
      pending.current?.abort();
      pending.current = null;
      setView(null);
    }
  }}>
    <AlertDialogTrigger asChild>
      <Button variant="ghost" size="icon-sm" disabled={disabled} aria-label={label} title={label} className="text-muted-foreground">
        <FileDiff aria-hidden="true" />
      </Button>
    </AlertDialogTrigger>
    <AlertDialogContent ref={panel} aria-busy={saving} style={{ width: "min(44rem, calc(100vw - 32px))" }}>
      <AlertDialogHeader>
        <AlertDialogTitle>{t("ui.chat.terminalRecovery.title")}</AlertDialogTitle>
        <AlertDialogDescription className="break-all">{path}</AlertDialogDescription>
      </AlertDialogHeader>
      {ready && result.recreate ? <p className="text-[13px] font-medium">{t("ui.chat.terminalRecovery.recreate")}</p> : null}
      {result?.staged ? <p className="text-xs text-muted-foreground">{t("ui.chat.terminalRecovery.staged")}</p> : null}
      {ready ? <>
        <p className="text-[13px]">{result.baseline === "index" ? t("ui.chat.terminalRecovery.index")
          : tf("ui.chat.terminalRecovery.checkpoint", { time: result.checkpointAt ? formatDateTime(result.checkpointAt) : "" })}</p>
        <ul className="chat-list-scroll flex min-h-24 flex-col gap-3 overflow-y-auto p-1">
          {result.hunks?.map(({ id, diff }, index) => <li key={id} className={`min-w-0 rounded-lg ring-primary/35 transition-[box-shadow,background-color] motion-reduce:transition-none ${picked.includes(id) ? "bg-primary/5 ring-2" : ""}`}>
            <label className="flex cursor-pointer items-center px-2 py-1.5 gap-2 text-xs font-medium">
              <Checkbox disabled={saving} checked={picked.includes(id)} onCheckedChange={on =>
                setPicked(previous => on ? [...previous, id] : previous.filter(value => value !== id))} />
              {tf("ui.chat.terminalRecovery.hunk", { number: index + 1 })}
            </label>
            <pre className="overflow-x-auto rounded-lg bg-muted/50 p-2 text-xs leading-5"><DiffText diff={diff} /></pre>
          </li>)}
        </ul>
        <p className="text-xs leading-relaxed text-muted-foreground">{t("ui.chat.terminalRecovery.warning")}</p>
      </> : feedback && feedback !== "ready" ? <p role="status" className="flex items-center gap-2 text-[13px]">
        {view === "preview" ? <Spinner className="shrink-0" /> : null}
        {t(`ui.chat.terminalRecovery.${feedback}`)}
      </p> : null}
      {result?.history?.recreate ? <p className="text-xs text-muted-foreground">
        {t(result.history.action === "undo" ? "ui.chat.terminalRecovery.remove" : "ui.chat.terminalRecovery.rebuild")}
      </p> : null}
      <AlertDialogFooter className="shrink-0 sm:flex-wrap">
        {result?.history ? <Button size="sm" variant="outline" className="sm:mr-auto" disabled={saving || !!picked.length}
          onClick={() => void request(result.history!.action)}>
          {result.history.action === "undo" ? <Undo2 /> : <Redo2 />}
          {t(`ui.chat.terminalRecovery.${result.history.action}`)}
        </Button> : null}
        <AlertDialogCancel disabled={saving}>{t(ready ? "ui.confirm.cancel" : "commands.hint.close")}</AlertDialogCancel>
        {ready ? <Button size="sm" disabled={saving || !picked.length} onClick={() => void request("apply")}>
          {tf("ui.chat.terminalRecovery.confirm", { count: picked.length })}
        </Button> : result?.status === "changed" || view === "error" ?
          <Button size="sm" onClick={() => void request("preview")}>{t("ui.chat.terminalRecovery.refresh")}</Button> : null}
      </AlertDialogFooter>
      {saving ? <div role="status" className="absolute inset-0 flex items-center justify-center gap-2 rounded-xl bg-card/85 text-sm motion-safe:animate-[overlay-in_var(--dur-fast)_ease-out]">
        <Spinner />{t("ui.chat.terminalRecovery.saving")}
      </div> : null}
    </AlertDialogContent>
  </AlertDialog>;
}
