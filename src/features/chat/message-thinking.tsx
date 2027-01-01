"use client";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import { useLocale } from "@/lib/locale/client";
import { t, tf } from "@/lib/locale";
import { motionDurationMs } from "@/lib/ui/motion";
import type { readThinking } from "@/lib/chat/thinking";
import type { TurnNotice } from "./page-utils";
import type { ToolActivityLine } from "./tool-activity";

type Thinking = NonNullable<ReturnType<typeof readThinking>>;

/** Whole seconds only once there is a second to speak of. */
const seconds = (ms: number | undefined) => (ms !== undefined && ms >= 1000 ? Math.round(ms / 1000) : null);

/** Time spent while `running`, across pauses such as waiting on a tool. Only for display. */
function useElapsed(running: boolean) {
  const [elapsed, setElapsed] = useState(0);
  const banked = useRef(0);
  useEffect(() => {
    if (!running) return;
    const started = Date.now();
    const timer = window.setInterval(() => setElapsed(banked.current + Date.now() - started), 1000);
    return () => {
      window.clearInterval(timer);
      banked.current += Date.now() - started;
      setElapsed(banked.current);
    };
  }, [running]);
  return elapsed;
}

/**
 * Opens or folds the disclosure in whole pixels. The answer below is pinned to the
 * bottom of a scroll position that only takes whole pixels, so a height eased in
 * fractions, as a CSS transition does, makes the text shake by a pixel every frame.
 */
export function useDisclosureMotion() {
  const frame = useRef<number | null>(null);
  const shown = useRef<number | null>(null);
  const settle = useCallback((node: HTMLDetailsElement, open: boolean) => {
    frame.current = null; shown.current = null;
    node.open = open;
    node.style.removeProperty("--fold-block");
    delete node.dataset.folding;
  }, []);
  useEffect(() => () => { if (frame.current !== null) cancelAnimationFrame(frame.current); }, []);
  return useCallback((node: HTMLDetailsElement, open: boolean) => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) { settle(node, open); return; }
    const from = shown.current ?? (node.open ? null : 0);
    // The body's full height, read with nothing holding it back.
    node.open = true;
    node.style.removeProperty("--fold-block");
    const full = Math.round(node.getBoundingClientRect().height - node.querySelector("summary")!.getBoundingClientRect().height - parseFloat(getComputedStyle(node).paddingBottom));
    const start = from ?? full, end = open ? full : 0;
    node.style.setProperty("--fold-block", `${start}px`);
    node.dataset.folding = open ? "opening" : "closing";
    // A reversal travels only the remaining distance. Keep the slower
    // full-height timing for long reasoning blocks pinned above an answer.
    const duration = motionDurationMs(node.hasAttribute("data-compaction-marker") ? "--dur-base" : "--dur-slow")
      * Math.min(1, Math.abs(end - start) / Math.max(1, full));
    const began = performance.now();
    const step = (now: number) => {
      const progress = duration ? Math.max(0, Math.min(1, (now - began) / duration)) : 1;
      const eased = progress < 0.5 ? 2 * progress * progress : 1 - (-2 * progress + 2) ** 2 / 2;
      const height = Math.round(start + (end - start) * eased);
      if (height !== shown.current) { shown.current = height; node.style.setProperty("--fold-block", `${height}px`); }
      if (progress < 1) frame.current = requestAnimationFrame(step);
      else settle(node, open);
    };
    frame.current = requestAnimationFrame(step);
  }, [settle]);
}

/**
 * The model's reasoning, above its answer. It is open while the model reasons and
 * folds when the answer starts, so the eye lands on the answer; opening or closing
 * it by hand holds until the next of those moments. A turn whose provider returned
 * no text says it reasoned, and offers nothing to open.
 */
export function MessageThinking({ thinking, live, reasoning, answering, toolName, receipts }: {
  thinking: Thinking | null;
  receipts?: ToolActivityLine[];
  /** The turn is still running, including while it waits for an approval. */
  live: boolean;
  /** Reasoning text is arriving now. */
  reasoning: boolean;
  /** The answer has started since the latest reasoning. */
  answering: boolean;
  toolName: (id: string) => string | null;
}) {
  useLocale();
  const disclosure = useRef<HTMLDetailsElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const hidden = thinking?.kind === "hidden";
  const mixed = thinking?.segments.some(segment => segment.summary);
  const readable = Boolean(thinking && !hidden);
  const open = live && readable && !answering;
  const elapsed = useElapsed(reasoning);
  const moveDisclosure = useDisclosureMotion();
  const placed = useRef<HTMLDetailsElement | null>(null);
  useLayoutEffect(() => {
    const node = disclosure.current;
    if (!node) return;
    // Preserve the live height through a fast finish, even if the reader
    // opened this summary by hand. A later manual opening uses the full size.
    if (live) node.dataset.compact = "";
  }, [live, hidden]);
  useLayoutEffect(() => {
    const node = disclosure.current;
    if (!node) return;
    // A reply already in view opens where it stands; only a change after that moves.
    const targetOpen = node.dataset.folding ? node.dataset.folding === "opening" : node.open;
    if (placed.current !== node) node.open = open;
    else if (targetOpen !== open) moveDisclosure(node, open);
    placed.current = node;
  }, [open, moveDisclosure, hidden]);
  // Keeps the newest reasoning in view, unless the reader scrolled back through it.
  useLayoutEffect(() => {
    const node = body.current;
    if (node && live && following.current) node.scrollTop = node.scrollHeight;
  }, [thinking?.text.length, live]);

  const taken = seconds(reasoning ? elapsed : thinking?.durationMs ?? elapsed);
  const privateTitle = taken ? tf("chat.thinking.hiddenDone", { seconds: taken }) : t("chat.thinking.hiddenDoneShort");
  if (hidden && !receipts?.length) return <p className="message-reasoning-static">
    {privateTitle}
    <span className="message-reasoning-note">{t("chat.thinking.hiddenNote")}</span>
  </p>;
  const title = !thinking ? null : hidden ? privateTitle : reasoning
    ? (taken ? tf("chat.thinking.liveTime", { seconds: taken }) : t("chat.messages.reasoningLive"))
    : thinking.kind === "summary"
      ? (taken ? tf("chat.thinking.summaryDone", { seconds: taken }) : t("chat.thinking.summary"))
      : (taken ? tf("chat.thinking.done", { seconds: taken }) : t("chat.messages.reasoningTitle"));
  return <details ref={disclosure} className="message-reasoning" data-live={live || undefined}>
    <summary className="message-reasoning-summary" onClick={event => {
      event.preventDefault();
      const node = disclosure.current!;
      const opening = node.dataset.folding ? node.dataset.folding === "closing" : !node.open;
      if (opening && !live) delete node.dataset.compact;
      moveDisclosure(node, opening);
    }}>
      <ChevronRight aria-hidden="true" className="reasoning-chevron" />
      {title ? <span className={reasoning ? "thinking-live" : undefined}>{title}</span> : null}
      {receipts?.length ? <span className="stage-tool-count">{title ? "· " : ""}{tf("chat.thinking.toolCount", { count: receipts.length })}</span> : null}
    </summary>
    <div ref={body} className="message-reasoning-body" onScroll={event => { const node = event.currentTarget; following.current = node.scrollHeight - node.scrollTop - node.clientHeight < 24; }}>
      {hidden ? <p className="message-reasoning-note">{t("chat.thinking.hiddenNote")}</p> : null}
      {thinking?.segments.map((segment, index) => {
        const tools = receipts ? [] : segment.tools.flatMap(id => toolName(id) ?? []);
        return <div key={index}>
          {mixed && segment.text ? <p className="message-reasoning-step">
            {t(segment.summary ? "chat.thinking.summary" : "chat.messages.reasoningTitle")}
          </p> : null}
          {segment.text ? <p className="whitespace-pre-wrap">{segment.text}</p> : null}
          {tools.length ? <p className="message-reasoning-step">{tf("chat.thinking.usedTools", { tools: tools.join(t("chat.composer.attachmentSeparator")) })}</p> : null}
        </div>;
      })}
      {receipts?.length ? <ul className="stage-receipts">
        {receipts.map(line => <li key={line.id} data-tone={line.tone}>{line.text}</li>)}
      </ul> : null}
    </div>
  </details>;
}

/** A batch can continue within one fade. Coalesce its short gaps so the
 * label and dot don't alternate between running and done on every write. */
function ActivityRow({ line, index, tail, paused }: {
  line: ToolActivityLine; index: number; tail: boolean; paused: boolean;
}) {
  const running = !paused && line.active;
  const [lastAction, setLastAction] = useState<string | null>(null);
  const settling = !running && !paused && tail && line.batchDone && lastAction !== null;
  if (running && lastAction !== line.text) setLastAction(line.text);
  if (!running && !settling && lastAction !== null) setLastAction(null);
  useEffect(() => {
    if (!settling) return;
    const timer = window.setTimeout(() => setLastAction(null), motionDurationMs("--dur-fast"));
    return () => window.clearTimeout(timer);
  }, [settling]);
  return <p style={{ "--index": index } as React.CSSProperties}
    data-active={running || settling || undefined} data-tone={line.tone}>
    <span>{settling ? lastAction : line.text}</span>
  </p>;
}

/** Keep just the displaced top line while its neighbours move up. */
function ActivityRows({ lines, paused }: { lines: ToolActivityLine[]; paused: boolean }) {
  const [head, setHead] = useState({ first: lines[0], next: lines[1]?.id });
  const [leaving, setLeaving] = useState<ToolActivityLine | null>(null);
  if (head.first.id !== lines[0].id || head.first.text !== lines[0].text || head.next !== lines[1]?.id) {
    setHead({ first: lines[0], next: lines[1]?.id });
    if (head.first.id !== lines[0].id) setLeaving(head.next === lines[0].id ? head.first : null);
  }
  return <div style={{ "--rows": lines.length } as React.CSSProperties}>
    {leaving && !lines.some(line => line.id === leaving.id) ?
      <div key={leaving.id} className="tool-departing" aria-hidden="true" onAnimationEnd={() => setLeaving(null)}>
        <span>{leaving.text}</span>
      </div> : null}
    {lines.map((line, index) =>
      <ActivityRow key={line.id} line={line} index={index} tail={index === lines.length - 1} paused={paused} />)}
  </div>;
}

/** Only a row that was live can leave with motion. The final Markdown
 * commits alongside the exit state and stays mounted throughout the fold. */
export function ToolRunning({ lines, live, interrupted, paused }: {
  lines: ToolActivityLine[]; live: boolean; interrupted: boolean; paused: boolean;
}) {
  const node = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState(live);
  if (live && !shown) setShown(true);
  const closing = !live && shown;
  // Interrupting an exit must not reset its height or start a second anchor.
  const finishAnchor = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    if (!closing || !node.current) return;
    const activity = node.current;
    const panel = activity.closest<HTMLElement>(".chat-transcript");
    // The transcript disables native scroll anchoring. If the reader is
    // midway through a long reply, compensate only for the fold above them.
    // The transcript's own resize observer already handles following the end.
    const bounds = activity.getBoundingClientRect();
    let height = bounds.height;
    let remainder = 0;
    const compensate = (next: number) => {
      if (!panel || activity.getBoundingClientRect().bottom > panel.getBoundingClientRect().top) return;
      const top = panel.scrollTop + next - height + remainder;
      height = next;
      panel.scrollTop = top;
      remainder = top - panel.scrollTop;
    };
    if (!panel || bounds.bottom > panel.getBoundingClientRect().top || panel.scrollHeight - panel.scrollTop - panel.clientHeight <= 2) return;
    const anchor = new ResizeObserver(() => compensate(activity.getBoundingClientRect().height));
    anchor.observe(activity);
    finishAnchor.current = () => { anchor.disconnect(); compensate(0); };
    return () => { anchor.disconnect(); finishAnchor.current = null; };
  }, [closing]);
  useLayoutEffect(() => {
    if (!closing || !node.current) return;
    const animations = interrupted ? [] : node.current.getAnimations();
    let current = true;
    void Promise.allSettled(animations.map(animation => animation.finished)).then(() => {
      if (!current) return;
      finishAnchor.current?.();
      setShown(false);
    });
    return () => { current = false; };
  }, [closing, interrupted]);
  if (!live && !closing) return null;
  return <div ref={node} className="tool-activity" data-closing={closing || undefined} data-chat-copy-ignore
    aria-hidden={closing || undefined} aria-live="polite" aria-relevant="additions text">
    <ActivityRows lines={lines} paused={!live || paused} />
  </div>;
}

/** Keep only the outgoing label for the duration of its motion. The live
 * region always contains the current text, including on a fast reversal. */
function StatusLine({ text, manual = false, pending = true }: { text?: string; manual?: boolean; pending?: boolean }) {
  const node = useRef<HTMLParagraphElement>(null);
  const [label, setLabel] = useState<{ current?: string; previous?: string }>({ current: text });
  if (label.current !== text) setLabel({ current: text, previous: label.current });
  const closing = !text && !!label.previous;
  useLayoutEffect(() => {
    if (!closing) return;
    const animation = node.current?.getAnimations()[0];
    let active = true;
    const clear = () => { if (active) setLabel({}); };
    if (animation) void animation.finished.then(clear, clear);
    else clear();
    return () => { active = false; };
  }, [closing]);
  if (!text && !closing) return null;
  return <p ref={node} className={["run-status", manual && "compaction-feedback", pending && text && "reply-pending"].filter(Boolean).join(" ")}
    role="status" aria-hidden={closing || undefined} data-closing={closing || undefined} data-chat-copy-ignore>
    <span key={text} className="run-label">
      {label.previous && text ? <span aria-hidden="true" className="run-previous" data-label={label.previous} /> : null}
      <span className={pending ? "thinking-live" : undefined}>{text ?? label.previous}</span>
    </span>
  </p>;
}

export function CompactionFeedback({ status }: { status?: "organizing" | "compacted" | "nothing" }) {
  useLocale();
  const text = status === "organizing" ? t("chat.thinking.organizing")
    : status === "compacted" ? t("chat.compact.done") : status === "nothing" ? t("chat.compact.nothing") : undefined;
  return <StatusLine text={text} manual pending={status === "organizing"} />;
}

export function ReplyPending({ reasoning, visible = true, notice = null }: { reasoning: boolean; visible?: boolean; notice?: TurnNotice | null }) {
  useLocale();
  const text = notice?.state === "queued" ? (notice.ahead > 0 ? tf("chat.thinking.queued", { ahead: notice.ahead }) : t("chat.thinking.queuedNext"))
    : notice?.state === "retrying" ? tf("chat.thinking.retrying", { seconds: notice.seconds, attempt: notice.attempt })
    : notice?.state === "reviewing" ? t("chat.thinking.reviewing")
    : notice?.state === "organizing" ? t("chat.thinking.organizing") : reasoning ? t("chat.messages.reasoningLive") : t("chat.thinking.replying");
  return <StatusLine text={visible ? text : undefined} />;
}
