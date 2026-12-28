"use client";
import { useLocale } from "@/lib/locale/client";

import { t, tf, localizeMessage } from "@/lib/locale";
import { workspaceFetch } from "@/lib/workspace-client";

import { useEffect, useState } from "react";
import { Square, Terminal } from "lucide-react";
import { Spinner } from "@/components/ui/spinner";
import { Input } from "@/components/ui/input";
import { terminalExcerptCharacters, terminalLineLimit } from "@/lib/terminal/schema";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import type { TerminalCommandResult, TerminalInput, TerminalSessionView } from "@/lib/terminal/schema";
import { CommandText } from "./command-text";

export const terminalStatusLabels = (): Record<TerminalSessionView["status"], string> => ({ running: t("tools.runningPrefix"), completed: t("chat.tasks.statusDone"), failed: t("chatApi.runToolFailed"), stopped: t("ui.chat.terminal-result.stopped"), "timed-out": t("ui.chat.terminal-result.timedOut") });

/** A command's time limit as a person reads it, or null when it has none. */
export function terminalLimitLabel(seconds: unknown): string | null {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return null;
  if (seconds < 120) return tf("ui.chat.terminal-result.limitSeconds", { count: Math.round(seconds) });
  if (seconds < 7200) return tf("ui.chat.terminal-result.limitMinutes", { count: Math.round(seconds / 60) });
  return tf("ui.chat.terminal-result.limitHours", { count: Math.round(seconds / 360) / 10 });
}

function outputNote(result: TerminalCommandResult) {
  if (result.historical) {
    if (!result.truncated) return t("ui.chat.terminal-result.historical");
    const note = tf("ui.chat.terminal-result.historicalExcerpt", { count: terminalExcerptCharacters });
    return note + (result.log ? t(result.log.complete ? "ui.chat.terminal-result.historicalLog" : "ui.chat.terminal-result.historicalLogPartial") : "");
  }
  if (!result.truncated) return "";
  if (!result.log) return t("ui.chat.terminal-result.outputTruncatedUpTo64KiB");
  return t(result.log.complete ? "ui.chat.terminal-result.outputSavedToLog" : "ui.chat.terminal-result.outputPartlySavedToLog");
}

function TerminalLine({ id, stdin, refresh }: { id: string; stdin: NonNullable<TerminalSessionView["stdin"]>; refresh: () => void }) {
  const [line, setLine] = useState("");
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState("");
  if (stdin.state === "closed") return <p className="text-muted-foreground">{t("ui.chat.terminal-result.inputClosed")}</p>;
  const busy = sending || stdin.state === "sending";
  async function send(value: string | null) {
    if (busy) return;
    setSending(true);
    setFailure("");
    try {
      const response = await workspaceFetch(`/api/terminal/sessions/${id}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ revision: stdin.revision, line: value }),
      });
      if (response.ok) setLine("");
      else setFailure((await response.json()).error?.message ?? t("ui.chat.terminal-result.inputFailed"));
    } catch { setFailure(t("ui.chat.terminal-result.inputFailed")); }
    finally { setSending(false); refresh(); }
  }
  return <div className="flex min-w-0 flex-col gap-1.5">
    <div className="flex flex-wrap items-center gap-2">
      <Input aria-label={t("ui.chat.terminal-result.line")} disabled={busy} autoComplete="off" spellCheck={false}
        className="h-8 min-w-24 flex-1 font-mono text-xs" value={line} maxLength={terminalLineLimit}
        onChange={event => setLine(event.target.value)} onKeyDown={event => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing && !event.repeat) {
            event.preventDefault();
            void send(line);
          }
        }} />
      <Button type="button" size="sm" disabled={busy} onClick={() => void send(line)}>{t("ui.chat.terminal-result.sendLine")}</Button>
      <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void send(null)}>{t("ui.chat.terminal-result.closeInput")}</Button>
    </div>
    <p className="text-xs text-muted-foreground">{t("ui.chat.terminal-result.inputHint")}</p>
    {failure ? <p role="alert" className="text-xs text-destructive">{localizeMessage(failure)}</p> : null}
  </div>;
}

export function TerminalResult({ input, output, active }: { input: unknown; output?: unknown; active: boolean }) {
  useLocale();
  const proposal = input as Partial<TerminalInput> | undefined;
  const final = output && typeof output === "object" && "stdout" in output ? output as TerminalCommandResult : undefined;
  const sessionId = proposal?.binding?.sessionId;
  const [live, setLive] = useState<TerminalSessionView>();
  const [error, setError] = useState<string>();
  const [stopping, setStopping] = useState(false);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    // A background command's result arrives while it is still running: it is followed until it ends.
    const followsBackground = final?.background === true && final.status === "running";
    if (!sessionId || (final && !followsBackground) || (!active && !followsBackground)) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let absent = 0;
    async function poll() {
      try {
        const response = await fetch(`/api/terminal/sessions/${sessionId}`, { cache: "no-store", signal: controller.signal });
        if (response.status === 404 && !followsBackground && ++absent < 10) { timer = setTimeout(poll, 750); return; }
        const payload = await response.json();
        if (!response.ok) throw new Error(payload.error?.message ?? t("ui.chat.terminal-result.couldNotLoadTerminalOutput"));
        if (controller.signal.aborted) return;
        setLive(payload.data);
        setError(undefined);
        // A server can run for hours; it is looked at less often than a command the answer waits on.
        if (payload.data.status === "running") timer = setTimeout(poll, followsBackground ? 2000 : 750);
      } catch (cause) {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : t("ui.chat.terminal-result.couldNotLoadTerminalOutput"));
      }
    }
    void poll();
    return () => { controller.abort(); if (timer) clearTimeout(timer); };
  }, [active, sessionId, final, retry]);

  async function stop() {
    if (!sessionId) return;
    setStopping(true);
    try {
      const response = await workspaceFetch(`/api/terminal/sessions/${sessionId}`, { method: "POST" });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error?.message ?? t("ui.chat.terminal-result.couldNotStopTerminalCommand"));
      setLive(payload.data);
      setError(undefined);
    } catch (cause) { setError(cause instanceof Error ? cause.message : t("ui.chat.terminal-result.couldNotStopTerminalCommand")); }
    finally { setStopping(false); }
  }
  // While a background command runs, what is live is newer than the result the call returned.
  const result = final?.background && final.status === "running" ? (error ? undefined : live ?? final) : final ?? live;
  return <section aria-label={t("ui.chat.terminal-result.terminalCommand")} className="mt-2 flex min-w-0 flex-col gap-2">
    <div className="flex flex-wrap items-center gap-2">
      <Terminal aria-hidden="true" className="size-4 text-muted-foreground" />
      <span className="text-muted-foreground">{[result?.shell ?? proposal?.binding?.shell?.label ?? "PowerShell", proposal?.interactive ? t("ui.chat.terminal-result.interactive") : (final?.background ?? live?.background ?? proposal?.runInBackground) ? t("ui.chat.terminal-result.background") : null, terminalLimitLabel(final?.timeoutSeconds ?? live?.timeoutSeconds ?? proposal?.timeoutSeconds)].filter(Boolean).join(" · ")}</span>
      {result ? <Badge variant="outline">{terminalStatusLabels()[result.status]}</Badge> : null}
      {result?.status === "running" ? <Button size="sm" variant="outline" disabled={stopping} onClick={() => void stop()}>
        {stopping ? <Spinner data-icon="inline-start" /> : <Square data-icon="inline-start" />}{t("ui.chat.terminal-result.stopCommand")}</Button> : null}
    </div>
    <p className="break-all text-muted-foreground">{t("ui.chat.approval-dock.workingDirectory")}{result?.cwd ?? proposal?.binding?.cwd ?? t("ui.chat.approval-dock.waitingForDirectoryValidation")}</p>
    <pre aria-label={t("ui.chat.approval-dock.powerShellCommand")} className="chat-list-scroll max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-md border bg-background p-3 font-mono text-xs"><CommandText command={proposal?.command} /></pre>
    {result ? <>
      <pre aria-label={t("ui.chat.terminal-result.terminalOutput")} aria-live="off" className="chat-list-scroll max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-md border bg-background p-3 font-mono text-xs">{result.stdout || (result.status === "running" ? t("ui.chat.terminal-result.waitingForOutput") : t("ui.chat.terminal-result.noStandardOutput"))}</pre>
      {result.stderr ? <pre aria-label={t("ui.chat.terminal-result.terminalErrorOutput")} className="chat-list-scroll max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md border p-3 font-mono text-xs text-destructive">{result.stderr}</pre> : null}
      {sessionId && live?.id === sessionId && live.stdin && result.status === "running" && !stopping && !error
        ? <TerminalLine key={sessionId} id={sessionId} stdin={live.stdin} refresh={() => setRetry(value => value + 1)} /> : null}
      <p className="text-muted-foreground">{t("ui.chat.terminal-result.exitCode")}{result.exitCode ?? "—"}{outputNote(result)}</p>
    </> : null}
    {error && (!final || (final.background && final.status === "running")) ? <Alert variant="destructive"><AlertDescription className="flex flex-wrap items-center gap-2">{localizeMessage(error)}<Button size="sm" variant="outline" onClick={() => setRetry(value => value + 1)}>{t("ui.chat.terminal-result.retryLoading")}</Button></AlertDescription></Alert> : null}
  </section>;
}
