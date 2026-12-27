"use client";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { ToolPart } from "./page-utils";
import { Bot, ChevronRight } from "lucide-react";
import { useLocale } from "@/lib/locale/client";
import { localizeMessage, t, tf } from "@/lib/locale";
import { readTaskContextInfo, type TaskContextRecord } from "@/lib/agents/context-info";
import { workspaceFetch } from "@/lib/workspace-client";
import { useConversationStore, type SubagentNotice } from "@/features/chat/conversation-store";
import { hasSubagentResult, reportWarning, subagentOutcome, subagentView } from "./turn-outcomes";
import { subagentNoticeText } from "@/lib/chat/subagent-notice";

/*
 * The conversation's sub-agents as cards in the answer that started them: the
 * title, whether it runs in the background, how long it has run and what it is
 * doing now, a stop of its own, and its report once it ends. Foreground and
 * background ones look the same; only the label differs.
 *
 * The list is read once for the conversation and kept current from the
 * service's events; an ended one is read again for its report.
 */

type Status = SubagentNotice["status"];
export type SubagentView = {
  previousId?: string;
  contextInfo?: TaskContextRecord;
  id: string; runId: string | null; toolCallId: string; title: string; background: boolean; status: Status; startedAt: string; finishedAt: string | null;
  currentStep: string | null; toolCalls: number; report: string | null; notRun: Array<{ tool: string }>; error: string | null;
};

/** Records by the call that started them; a provider may give two turns' calls the same id, so the run tells them apart. */
type StopSubagent = (id: string) => Promise<boolean>;
const SubagentsContext = createContext<{ views: SubagentView[]; loadRecords: () => void; stop: StopSubagent } | null>(null);

export function useSubagentViews(fromRecords = false) {
  const context = useContext(SubagentsContext);
  // Execution details can open a run older than the loaded transcript.
  const load = context?.loadRecords;
  useEffect(() => { if (fromRecords) load?.(); }, [fromRecords, load]);
  return context?.views ?? [];
}

/** `enabled`: the conversation shown has a sub-agent call; one without any reads nothing. */
export function SubagentsProvider({ chatId, enabled, children }: { chatId: string | null; enabled: boolean; children: ReactNode }) {
  const { onSubagent } = useConversationStore();
  const [recordsChat, setRecordsChat] = useState<string | null>(null);
  const loadRecords = useCallback(() => setRecordsChat(chatId), [chatId]);
  const needed = enabled || recordsChat === chatId;
  // Kept with the conversation it was read for, so another conversation never shows this one's cards.
  const [read, setRead] = useState<{ chatId: string | null; views: SubagentView[] }>({ chatId: null, views: [] });
  const views = useMemo(() => read.chatId === chatId ? read.views : [], [read, chatId]);
  // Read when the conversation opens, and again whenever an event says something the list does not hold yet.
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (!chatId || !needed) return;
    let current = true;
    void (async () => {
      const response = await fetch(`/api/conversations/${chatId}/subagents`, { cache: "no-store" }).catch(() => null);
      const body = response?.ok ? await response.json().catch(() => null) as { data?: SubagentView[] } | null : null;
      if (!current || !body?.data) return;
      const incoming = body.data;
      setRead(previous => {
        const ended = new Map(previous.chatId === chatId ? previous.views.filter(view => view.status !== "running").map(view => [view.id, view]) : []);
        return { chatId, views: incoming.map(view => view.status === "running" ? ended.get(view.id) ?? view : view) };
      });
    })();
    return () => { current = false; };
  }, [chatId, needed, version]);
  useEffect(() => onSubagent(notice => {
    if (notice === "ready") {
      if (chatId && needed) setVersion(value => value + 1);
      return;
    }
    if (notice.chatId !== chatId) return;
    // A terminal event carries the final decision even if the report read fails.
    const known = views.some(view => view.id === notice.id);
    const contextInfo = readTaskContextInfo(notice.contextInfo);
    if (known) setRead(current => current.chatId !== chatId ? current : { chatId, views: current.views.map(view =>
      view.id === notice.id && view.status === "running"
        ? { ...view, status: notice.status, currentStep: notice.currentStep, ...(contextInfo && { contextInfo }) } : view) });
    if (!known || contextInfo || notice.status !== "running") setVersion(value => value + 1);
  }), [chatId, needed, onSubagent, views]);
  const stop = useCallback(async (id: string) => {
    if (!chatId) return false;
    const response = await workspaceFetch(`/api/conversations/${chatId}/subagents/${id}/stop`, { method: "POST" }).catch(() => null);
    const body = response?.ok ? await response.json().catch(() => null) : null;
    // The child may have finished before the request arrived, or the reply may have been lost.
    setVersion(value => value + 1);
    return body?.data?.stopped === true;
  }, [chatId]);
  const value = useMemo(() => ({ views, stop, loadRecords }), [views, stop, loadRecords]);
  return <SubagentsContext.Provider value={value}>{children}</SubagentsContext.Provider>;
}

/** Whole seconds since a moment, ticking while `running`. */
function useSeconds(since: string | null, until: string | null, running: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  if (!since) return 0;
  return Math.max(0, Math.round(((until ? Date.parse(until) : now) - Date.parse(since)) / 1000));
}

export function SubagentCard({ part, runId, toolName }: { part: ToolPart; runId?: string; toolName: (id: string) => string | null }) {
  useLocale();
  const context = useContext(SubagentsContext);
  if (!hasSubagentResult(part, context?.views, runId)) return null;
  const view = subagentView(part, context?.views ?? [], runId);
  return <StartedSubagent key={view?.id} part={part} view={view} stop={context?.stop} toolName={toolName} />;
}

function StartedSubagent({ part, view, stop, toolName }: {
  part: ToolPart; view?: SubagentView; stop?: StopSubagent; toolName: (id: string) => string | null;
}) {
  const input = (part.input ?? {}) as { title?: unknown; background?: unknown; previousId?: unknown };
  const output = part.state === "output-available" ? part.output : undefined;
  const title = view?.title ?? (typeof input.title === "string" ? input.title : t("chat.subagent.untitled"));
  const background = view?.background ?? ((output as { background?: unknown } | undefined)?.background === true || input.background === true);
  const outcome = subagentOutcome(output, view);
  const handoff = !input.previousId && outcome?.contextInfo;
  const status = outcome?.status ?? (part.state === "output-error" ? "failed" : "running");
  const running = status === "running";
  const seconds = useSeconds(view?.startedAt ?? null, view?.finishedAt ?? null, running);
  const report = outcome?.report;
  const error = outcome?.error;
  const notRun = outcome?.notRun.length ?? 0;
  const step = view?.currentStep ? toolName(view.currentStep) ?? view.currentStep : null;
  const [stopState, setStopState] = useState<"idle" | "stopping" | "failed">("idle");
  const stopping = stopState === "stopping";
  const state = running
    ? [seconds ? tf("chat.subagent.runningFor", { seconds }) : t("chat.subagent.starting"), step ? tf("chat.subagent.step", { tool: step }) : null].filter(Boolean).join(" · ")
    : status === "done" && (error || notRun) ? t("tasks.state.unverified")
    : status === "done" ? (seconds ? tf("chat.subagent.doneIn", { seconds }) : t("chat.subagent.done"))
    : t(status === "failed" ? "chat.subagent.failed" : status === "stopped" ? "chat.subagent.stopped" : "chat.subagent.interrupted");

  return <div className="subagent-card" data-status={status} role="group" aria-label={tf("chat.subagent.label", { title })}>
    <div className="subagent-card-head">
      <Bot aria-hidden="true" className="subagent-card-icon" />
      <span className="subagent-card-title">{title}</span>
      {background ? <span className="subagent-card-tag">{t("chat.subagent.background")}</span> : null}
      <span className={running ? "subagent-card-state thinking-live" : "subagent-card-state"} role={running ? "status" : undefined}>{state}</span>
      {running && view && stop ? <button type="button" className="subagent-card-stop" disabled={stopping} aria-label={tf("chat.subagent.stop", { title })}
        onClick={async () => {
          setStopState("stopping");
          if (!await stop(view.id)) setStopState("failed");
        }}>{t(stopping ? "chat.subagent.stopping" : "chat.subagent.stopShort")}</button> : null}
    </div>
    {handoff ? <p className="mt-1 text-xs text-muted-foreground" data-context={handoff.actual}
      data-context-requested={handoff.requested} data-context-reason={handoff.reason}>
      {handoff.actual ? t(`chat.subagent.context.${handoff.actual}`)
        : tf(running && !handoff.reason ? "chat.subagent.context.preparing" : "chat.subagent.context.unapplied", { mode: t(`chat.subagent.context.${handoff.requested}`) })}
      {handoff.actual && handoff.requested !== handoff.actual ? ` · ${tf("chat.subagent.context.requested", { mode: t(`chat.subagent.context.${handoff.requested}`) })}` : null}
      {handoff.reason ? ` · ${t(`chat.subagent.reason.${handoff.reason}`)}` : null}
    </p> : null}
    {running && stopState === "failed" ? <p role="alert" className="text-xs text-destructive">{t("runs.error.stop")}</p> : null}
    {!running && (report || error) ? <details className="subagent-card-report">
      <summary><ChevronRight aria-hidden="true" />{t(report ? "chat.subagent.report" : "chat.subagent.error")}{notRun ? ` · ${tf("chat.subagent.notRun", { count: notRun })}` : ""}</summary>
      {report ? <p className="whitespace-pre-wrap">{report}</p> : null}
      {error ? <p className="whitespace-pre-wrap text-warning">{reportWarning(error) ?? localizeMessage(error)}</p> : null}
      {view ? <div className="mt-1 pl-4 text-xs text-muted-foreground [overflow-wrap:anywhere]">
        {tf("chat.subagent.runId", { id: view.id })}
        {view.previousId ? ` · ${tf("chat.subagent.previous", { id: view.previousId })}` : null}
      </div> : null}
    </details> : null}
  </div>;
}

/** An automatic notice RiA sent itself, shown as a line between the turns rather than as the user's message. */
export function SubagentNoticeLine({ titles }: { titles: string[] }) {
  useLocale();
  return <p className="subagent-notice" role="note">{subagentNoticeText(titles)}</p>;
}
