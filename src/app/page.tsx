"use client";
import { useLocale } from "@/lib/locale/client";
import { formatDateTime, localizeMessage, t, tf } from "@/lib/locale";
import { workspaceFetch } from "@/lib/workspace-client";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { ArrowUp, Check, ChevronRight, MessageCircle, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { conversationState, useConversationStore } from "@/features/chat/conversation-store";
import { conversationHref, openConversationFromHref } from "@/features/chat/open-conversation";
import { sendChatCommand } from "@/features/commands/chat-commands";
import { useOpenSettings } from "@/features/settings/settings-context";
import { modelAccessHint } from "@/features/models/model-label";
import type { ModelAccessIssue } from "@/lib/models/preferences-schema";
import { useDesktopRuntime } from "@/lib/use-desktop-runtime";
import { taskTitle, type TaskView } from "@/features/tasks/task-client";
import { onModelPreferencesChanged } from "@/features/models/preference-events";
import { useRefreshOnReturn } from "@/lib/use-refresh-on-return";

type Notice = { id: string; kind: string; title: string; detail: string | null; href: string | null; createdAt: string; updatedAt: string; readAt: string | null };

/** Recent conversations offered under the question box. */
const RECENT_PILLS = 3;
/** Today's tasks shown in the line at the foot of the page before "N more". */
const TIMELINE_ITEMS = 4;
type Source = "model" | "tasks" | "notices";
const DAY_MS = 86_400_000;
const RAN_LABEL: Record<string, Parameters<typeof t>[0]> = { approval_closed: "tasks.run.approval_closed", unverified: "tasks.run.unverified", done: "home.today.ran.done", failed: "home.today.ran.failed", running: "home.today.ran.running", waiting_approval: "home.today.ran.waiting_approval", skipped: "home.today.ran.skipped", missed: "home.today.ran.missed", interrupted: "home.today.ran.interrupted" };

function greeting(hour: number) {
  return t(hour < 11 ? "home.today.greeting.morning" : hour < 13 ? "home.today.greeting.noon" : hour < 18 ? "home.today.greeting.afternoon" : "home.today.greeting.evening");
}
const sameDay = (iso: string | null, day: Date) => {
  if (!iso) return false;
  const date = new Date(iso);
  return date.getFullYear() === day.getFullYear() && date.getMonth() === day.getMonth() && date.getDate() === day.getDate();
};
const clock = (iso: string) => formatDateTime(new Date(iso), { hour: "2-digit", minute: "2-digit", hour12: false });

/**
 * Home: a greeting and a place to ask, at the centre. What else matters today is said in passing:
 * one line under the greeting for what waits on you (its items open from it), the latest
 * conversations as small pills, and today's tasks as a quiet line at the foot of the page.
 */
export default function HomePage() {
  useLocale();
  const router = useRouter();
  const store = useConversationStore();
  const openSettings = useOpenSettings();
  // Keep the prerendered page independent of build time and the server's time zone.
  const [now, setNow] = useState<Date | null>(null);
  const [question, setQuestion] = useState("");
  const [chatDefault, setChatDefault] = useState<{ hasModel: boolean; canChoose?: boolean; rejected?: ModelAccessIssue; model?: string } | null>(null);
  const configureKey = useDesktopRuntime() && chatDefault?.rejected === "unconfigured";
  const hasModel = chatDefault?.hasModel;
  const [tasks, setTasks] = useState<TaskView[]>([]);
  const [notices, setNotices] = useState<Notice[]>([]);
  const requests = useRef<Partial<Record<Source, AbortController>>>({});

  const refresh = useCallback(async (source: Source) => {
    const pending = requests.current;
    pending[source]?.abort();
    const controller = new AbortController();
    pending[source] = controller;
    const url = source === "model" ? "/api/models?view=chat-default" : "/api/" + source;
    try {
      const response = await fetch(url, { cache: "no-store", signal: controller.signal });
      if (!response.ok) return;
      const { data } = await response.json();
      if (controller.signal.aborted) return;
      if (source === "model") setChatDefault(data);
      else if (source === "tasks") {
        setTasks(data);
        setNow(new Date());
      } else setNotices(data.notices.filter((notice: Notice) => !notice.readAt));
    } catch {
      // Keep the last successful value. Focus and reconnect refresh each source.
    } finally {
      if (pending[source] === controller) delete pending[source];
    }
  }, []);
  const refreshAll = useCallback(() => {
    setNow(new Date());
    return Promise.all([refresh("model"), refresh("tasks"), refresh("notices")]);
  }, [refresh]);
  const { onChanged } = store;
  useEffect(() => {
    const pending = requests.current;
    const stopModels = onModelPreferencesChanged(() => void refresh("model"));
    const stopChanges = onChanged(source => {
      if (source === "reconnect") void refreshAll();
      else void refresh(source);
    });
    void refreshAll();
    return () => {
      stopModels();
      stopChanges();
      for (const request of Object.values(pending)) request.abort();
    };
  }, [onChanged, refresh, refreshAll]);
  useRefreshOnReturn(refreshAll);

  // Refresh local labels at the next greeting, midnight or failure expiry.
  // Derive midnight in local time so shortened and extended days work too.
  useEffect(() => {
    if (!now) return;
    const next = new Date(now);
    next.setHours([11, 13, 18, 24].find(hour => hour > now.getHours())!, 0, 0, 0);
    let at = next.getTime();
    for (const task of tasks) {
      if (task.lastStatus !== "failed" || !task.lastRunAt) continue;
      const expires = Date.parse(task.lastRunAt) + DAY_MS;
      if (expires > now.getTime()) at = Math.min(at, expires);
    }
    const timer = window.setTimeout(() => setNow(new Date()), Math.max(0, at - Date.now()));
    return () => window.clearTimeout(timer);
  }, [now, tasks]);

  const openChat = (id: string) => { openConversationFromHref(conversationHref(id)); router.push("/chat"); };
  const openTask = (task: TaskView) => task.chatId ? openChat(task.chatId) : router.push("/tasks");
  function ask(event: FormEvent) {
    event.preventDefault();
    const text = question.trim();
    if (!text || !hasModel) return;
    setQuestion("");
    sendChatCommand({ type: "ask", text }, { onChatPage: false, navigate: href => router.push(href) });
  }
  function openNotice(notice: Notice) {
    // Keep unread items on failure. A later refresh may have raised the same
    // notice again, so only acknowledge the row that was actually opened.
    void workspaceFetch(`/api/notices/${notice.id}`, { method: "PATCH", headers: notice.updatedAt ? { "If-Match": JSON.stringify(notice.updatedAt) } : undefined }).then(response => {
      if (response.ok) setNotices(current => current.filter(item => item.id !== notice.id || item.updatedAt !== notice.updatedAt));
    }).catch(() => { /* A reconnect reconciles an uncertain write. */ });
    if (!notice.href) return;
    if (openConversationFromHref(notice.href)) router.push("/chat"); else router.push(notice.href);
  }

  const states = store.chats.map(chat => ({ chat, state: conversationState(chat, store.workingId, null) }));
  const approvals = states.filter(item => item.state === "approval").map(item => item.chat);
  const recent = states.filter(item => item.state !== "approval")
    .sort((a, b) => Number(Boolean(b.state)) - Number(Boolean(a.state)) || Date.parse(b.chat.lastMessageAt) - Date.parse(a.chat.lastMessageAt))
    .slice(0, RECENT_PILLS);
  const failedTasks = now ? tasks.filter(task => task.lastStatus === "failed" && task.lastRunAt && now.getTime() - Date.parse(task.lastRunAt) < DAY_MS) : [];
  const waiting = approvals.length + failedTasks.length + notices.length;
  const ranToday = now ? tasks.filter(task => sameDay(task.lastRunAt, now) && !(task.enabled && sameDay(task.nextRunAt, now))) : [];
  const dueToday = now ? tasks.filter(task => task.enabled && sameDay(task.nextRunAt, now)) : [];
  const timeline = [...ranToday.map(task => ({ task, at: task.lastRunAt!, ran: true })), ...dueToday.map(task => ({ task, at: task.nextRunAt!, ran: false }))]
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const tasksPart = dueToday.length ? tf("home.today.tasksLeft", { count: dueToday.length }) : ranToday.length ? t("home.today.tasksDone") : null;

  return (
    <main className="home">
      <div className="home-center">
        <header className="home-hello">
          <span className="home-star" aria-hidden="true" />
          <h1 className="min-h-[1lh]" aria-hidden={!now || undefined}>{now && greeting(now.getHours())}</h1>
          {/* One sentence for the day: what waits on you (it opens the list), and what the tasks still have to do. */}
          <p className="home-summary">
            {waiting ? (
              <Popover>
                <PopoverTrigger asChild>
                  <button type="button" className="home-waiting"><span className="home-waiting-dot" aria-hidden="true" />{tf("home.today.needsCount", { count: waiting })}</button>
                </PopoverTrigger>
                <PopoverContent align="center" sideOffset={8} className="home-waiting-list" aria-label={t("home.today.needsYou")}>
                  <ul>
                    {approvals.map(chat => <li key={`approval:${chat.id}`}><button type="button" onClick={() => openChat(chat.id)}><span className="home-item-title">{chat.title}</span><span className="home-item-note">{t("home.today.approval")}</span></button></li>)}
                    {failedTasks.map(task => <li key={`failed:${task.id}`}><button type="button" onClick={() => openTask(task)}><span className="home-item-title">{taskTitle(task)}</span><span className="home-item-note" data-tone="danger">{task.lastError ? localizeMessage(task.lastError) : t("home.today.taskFailed")}</span></button></li>)}
                    {notices.map(notice => <li key={`notice:${notice.id}`}><button type="button" onClick={() => openNotice(notice)}><span className="home-item-title">{notice.title}</span>{notice.detail ? <span className="home-item-note">{notice.detail}</span> : null}</button></li>)}
                  </ul>
                </PopoverContent>
              </Popover>
            ) : null}
            {waiting && tasksPart ? <span aria-hidden="true">·</span> : null}
            {tasksPart ? <span>{tasksPart}</span> : null}
            {now && !waiting && !tasksPart ? <time dateTime={now.toISOString()}>{formatDateTime(now, { month: "long", day: "numeric", weekday: "long" })}</time> : null}
          </p>
        </header>

        {hasModel === false ? (
          <div className="home-setup" role="note">
            <span className="min-w-0 wrap-anywhere">{chatDefault?.rejected
              ? modelAccessHint(chatDefault.rejected, chatDefault.model ?? "")
              : t(chatDefault?.canChoose ? "chat.modelHint.choose" : "home.today.noModel")}</span>
            <Button size="sm" onClick={() => configureKey ? openSettings("services", "service-keys") : openSettings("models")}>{t(configureKey ? "models.access.configure" : chatDefault?.rejected ? "models.access.manage"
              : chatDefault?.canChoose ? "chat.modelHint.chooseAction" : "home.today.addModel")}</Button>
          </div>
        ) : (
          <form className="home-ask" onSubmit={ask}>
            <input aria-label={t("home.today.askLabel")} placeholder={t("home.today.askPlaceholder")} value={question} maxLength={8000} enterKeyHint="send"
              onChange={event => setQuestion(event.target.value)} />
            <Button type="submit" size="icon" aria-label={t("home.today.send")} disabled={!question.trim() || !hasModel}><ArrowUp aria-hidden="true" /></Button>
          </form>
        )}

        {/* Everything under the question box shares the lower half, so the box itself stays at the page's centre. */}
        <div className="home-below">
        {recent.length ? (
          <nav className="home-recent" aria-label={t("home.today.recent")}>
            {recent.map(({ chat, state }) => (
              <button key={chat.id} type="button" className="home-pill" data-state={state ?? undefined} onClick={() => openChat(chat.id)}>
                {state ? <span className="home-pill-dot" aria-hidden="true" /> : <MessageCircle aria-hidden="true" />}
                <span className="truncate">{chat.title}</span>
              </button>
            ))}
            <button type="button" className="see-all-link" onClick={() => router.push("/conversations")}>{t("home.today.allConversations")}<ChevronRight aria-hidden="true" /></button>
          </nav>
        ) : null}

      {timeline.length ? (
        <section className="home-day" aria-label={t("home.today.today")}>
          {timeline.slice(0, TIMELINE_ITEMS).map(({ task, at, ran }, index) => [
            index ? <span key={`sep:${index}`} className="home-day-sep" aria-hidden="true" /> : null,
            <button key={`${task.id}:${ran ? "ran" : "next"}`} type="button" className="home-day-item" onClick={() => openTask(task)}>
              <time dateTime={at}>{clock(at)}</time>
              <span className="truncate">{taskTitle(task)}</span>
              {ran && task.lastStatus === "done" ? <Check className="home-day-done" aria-label={t(RAN_LABEL.done)} /> : null}
              {ran && task.lastStatus === "failed" ? <X className="home-day-failed" aria-label={t(RAN_LABEL.failed)} /> : null}
              {ran && task.lastStatus && !["done", "failed"].includes(task.lastStatus) && RAN_LABEL[task.lastStatus] ? <span className="home-day-note">{t(RAN_LABEL[task.lastStatus])}</span> : null}
            </button>,
          ])}
          {timeline.length > TIMELINE_ITEMS ? <button type="button" className="see-all-link" onClick={() => router.push("/tasks")}>{tf("home.today.more", { count: timeline.length - TIMELINE_ITEMS })}<ChevronRight aria-hidden="true" /></button> : null}
        </section>
      ) : null}
        </div>
      </div>
    </main>
  );
}
