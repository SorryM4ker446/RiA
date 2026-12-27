"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { FileDiff, ListRestart, Undo2, Redo2 } from "lucide-react";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Spinner } from "@/components/ui/spinner";
import { formatDateTime, t, tf } from "@/lib/locale";
import { workspaceFetch } from "@/lib/workspace-client";
import { useLocale } from "@/lib/locale/client";
import { motionDurationMs } from "@/lib/ui/motion";
import type { RestoreHunk } from "@/lib/project-files/restore-hunks";
import type { TerminalRecoveryResult } from "@/lib/project-files/terminal-recovery";
import type { EditHunkResult } from "@/lib/checkpoints/undo";
import { DiffText } from "./diff-text";

/** Recovery always starts with a fresh comparison. No observed change is selected by default. */
type RecoveryView = Omit<TerminalRecoveryResult, "hunks"> & {
  hunks?: (RestoreHunk & { undone?: boolean })[]; skipped?: number;
};

function RecoveryLines({ lines, disabled, selected, toggle }: {
  lines: NonNullable<RestoreHunk["lines"]>; disabled: boolean; selected: Set<number>;
  toggle: (id: number, on: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [start, setStart] = useState(0);
  const page = 40;
  const count = lines.filter(line => selected.has(line.id)).length;
  return <div className="p-1">
    <Button size="sm" type="button" variant="ghost" disabled={disabled} aria-expanded={open}
      onClick={() => setOpen(!open)}>{tf("ui.chat.terminalRecovery.lines", { count, total: lines.length })}</Button>
    {open ? <>
      {lines.slice(start, start + page).map(({ id, diff }, index) => <label key={id}
        className="flex cursor-pointer items-start gap-2 rounded-md p-1 text-xs transition-colors hover:bg-muted/60 motion-reduce:transition-none">
        <Checkbox disabled={disabled} className="mt-0.5 shrink-0" checked={selected.has(id)}
          aria-label={tf("ui.chat.terminalRecovery.line", { number: start + index + 1 })} onCheckedChange={on => toggle(id, !!on)} />
        <span className="min-w-0 flex-1 whitespace-pre-wrap break-all font-mono leading-5"><DiffText diff={diff} /></span>
      </label>)}
      {lines.length > page ? <div className="flex items-center gap-2">
        <Button variant="outline" size="sm" disabled={disabled || !start} onClick={() => setStart(start - page)}>{t("ui.chat.terminalRecovery.prev")}</Button>
        <span className="text-xs text-muted-foreground">{start + 1}–{Math.min(start + page, lines.length)}</span>
        <Button variant="outline" size="sm" disabled={disabled || start + page >= lines.length} onClick={() => setStart(start + page)}>{t("ui.chat.terminalRecovery.next")}</Button>
      </div> : null}
    </> : null}
  </div>;
}
export function FileRecovery({ chatId, runIds, grantId, path, disabled, onApplied, edits = false, displayPath }: {
  edits?: boolean; displayPath?: string;
  chatId: string; runIds: string[]; grantId: string; path: string; disabled: boolean; onApplied: () => Promise<void>;
}) {
  useLocale();
  const [view, setView] = useState<RecoveryView | "preview" | "error" | null>(null);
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
    const style = getComputedStyle(node);
    const animation = node.animate([{ height: before + "px" }, { height: after + "px" }], {
      duration: motionDurationMs("--dur-recovery", style),
      easing: style.getPropertyValue("--ease-recovery").trim() || undefined,
    });
    return () => animation.cancel();
  }, [view]);
  const [picked, setPicked] = useState<number[]>([]);
  const selected = new Set(picked);
  const toggle = (id: number, on: boolean) => setPicked(previous => on ? [...previous, id] : previous.filter(value => value !== id));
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
      const body = edits ? { grantId, path, runIds, ...(action === "preview" ? { action: "hunk-preview" } :
        { action: reapply ? "hunk-redo" : "hunk-undo", ids: picked, version: result?.version }) }
        : { action, grantId, path, runIds, ...selection };
      const response = await workspaceFetch(`/api/conversations/${encodeURIComponent(chatId)}/${edits ? "undo" : "terminal-recovery"}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: controller.signal,
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error();
      const { data }: { data: TerminalRecoveryResult | EditHunkResult } = await response.json();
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

  const label = tf(edits ? "ui.chat.editHunks.open" : "ui.chat.terminalRecovery.open", { path: displayPath ?? path });
  const result = typeof view === "object" ? view : null;
  const ready = result?.status === "ready";
  const reapply = !!result?.hunks?.find(hunk => hunk.id === picked[0])?.undone;
  const steps = result?.history ? [result.history, ...(result.history.other ? [result.history.other] : [])] : [];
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
        {edits ? <ListRestart aria-hidden="true" /> : <FileDiff aria-hidden="true" />}
      </Button>
    </AlertDialogTrigger>
    <AlertDialogContent ref={panel} aria-busy={saving} style={{ width: "min(44rem, calc(100vw - 32px))" }}>
      <AlertDialogHeader>
        <AlertDialogTitle>{t(edits ? "ui.chat.editHunks.title" : "ui.chat.terminalRecovery.title")}</AlertDialogTitle>
        <AlertDialogDescription className="break-all">{displayPath ?? path}</AlertDialogDescription>
      </AlertDialogHeader>
      {ready && result.recreate ? <p className="text-[13px] font-medium">{t("ui.chat.terminalRecovery.recreate")}</p> : null}
      {result?.staged ? <p className="text-xs text-muted-foreground">{t("ui.chat.terminalRecovery.staged")}</p> : null}
      {ready ? <>
        <p className="text-[13px]">{edits ? t("ui.chat.editHunks.intro") : result.baseline === "index" ? t("ui.chat.terminalRecovery.index")
          : tf("ui.chat.terminalRecovery.checkpoint", { time: result.checkpointAt ? formatDateTime(result.checkpointAt) : "" })}</p>
        <ul className="chat-list-scroll flex min-h-24 flex-col gap-3 overflow-y-auto p-1">
          {result.hunks?.map(({ id, diff, undone, lines }, index) => <li key={id} className={`min-w-0 rounded-lg ring-primary/35 transition-[box-shadow,background-color] motion-reduce:transition-none ${selected.has(id) || lines?.some(line => selected.has(line.id)) ? "bg-primary/5 ring-2" : ""}`}>
            <label className="flex cursor-pointer items-center px-2 py-1.5 gap-2 text-xs font-medium">
              <Checkbox disabled={saving || (edits && !!picked.length && reapply !== !!undone)}
                checked={lines?.some(line => selected.has(line.id)) ? "indeterminate" : selected.has(id)}
                onCheckedChange={on => {
                  if (lines?.some(line => selected.has(line.id))) {
                    const children = new Set(lines.map(line => line.id));
                    setPicked(previous => previous.filter(key => !children.has(key)));
                  } else toggle(id, !!on);
                }} />
              {edits ? tf(undone ? "ui.chat.editHunks.redo" : "ui.chat.editHunks.undo", { number: id + 1 })
                : tf("ui.chat.terminalRecovery.hunk", { number: index + 1 })}
            </label>
            <pre className="overflow-x-auto rounded-lg bg-muted/50 p-2 text-xs leading-5"><DiffText diff={diff} /></pre>
            {lines ? <RecoveryLines lines={lines} disabled={saving || selected.has(id)} selected={selected} toggle={toggle} /> : null}
          </li>)}
        </ul>
        <p className="text-xs leading-relaxed text-muted-foreground">{edits ? result.skipped
          ? tf("ui.chat.editHunks.skipped", { count: result.skipped }) : t("ui.chat.editHunks.hint") : t("ui.chat.terminalRecovery.warning")}</p>
      </> : feedback && feedback !== "ready" ? <p role="status" className="flex items-center gap-2 text-[13px]">
        {view === "preview" ? <Spinner className="shrink-0" /> : null}
        {edits && feedback === "unavailable" ? t("ui.chat.editHunks.unavailable") : t(`ui.chat.terminalRecovery.${feedback}`)}
      </p> : null}
      {steps.map(step => step.recreate ? <p key={step.action} className="text-xs text-muted-foreground">
        {t(step.action === "undo" ? "ui.chat.terminalRecovery.remove" : "ui.chat.terminalRecovery.rebuild")}
      </p> : null)}
      <AlertDialogFooter className="shrink-0 sm:flex-wrap">
        {steps.map(({ action }) => <Button key={action} size="sm" variant="outline" className="sm:mr-auto" disabled={saving || !!picked.length}
          onClick={() => void request(action)}>
          {action === "undo" ? <Undo2 /> : <Redo2 />}
          {t(`ui.chat.terminalRecovery.${action}`)}
        </Button>)}
        <AlertDialogCancel disabled={saving}>{t(ready ? "ui.confirm.cancel" : "commands.hint.close")}</AlertDialogCancel>
        {ready ? <Button size="sm" disabled={saving || !picked.length} onClick={() => void request("apply")}>
          {tf(edits ? "ui.chat.editHunks.confirm" : picked.some(id => id >= 1000) ? "ui.chat.terminalRecovery.confirmParts" : "ui.chat.terminalRecovery.confirm", { count: picked.length })}
        </Button> : result?.status === "changed" || view === "error" ?
          <Button size="sm" onClick={() => void request("preview")}>{t("ui.chat.terminalRecovery.refresh")}</Button> : null}
      </AlertDialogFooter>
      {saving ? <div role="status" className="absolute inset-0 flex items-center justify-center gap-2 rounded-xl bg-card/85 text-sm motion-safe:animate-[overlay-in_var(--dur-fast)_ease-out]">
        <Spinner />{t("ui.chat.terminalRecovery.saving")}
      </div> : null}
    </AlertDialogContent>
  </AlertDialog>;
}
