import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, Clock3, CircleAlert, CornerUpRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { SteeringRecord } from "@/lib/chat/steering";
import { t, tf } from "@/lib/locale";

type ToolName = (id: string) => string | null;
function startedNotice(record: SteeringRecord, toolName: ToolName) {
  return record.started.length ? tf("chat.steer.started", {
    tools: record.started.map(id => toolName(id) ?? id).join(t("chat.composer.attachmentSeparator")),
  }) : null;
}

function Receipt({ state }: Pick<SteeringRecord, "state">) {
  const Icon = state === "expired" ? CircleAlert : Clock3;
  return <span key={state} className="steering-receipt inline-flex shrink-0 items-center gap-1.5" data-state={state}>
    <Icon aria-hidden="true" className="size-3.5" />
    {t(state === "expired" ? "chat.steer.expired" : "chat.steer.received")}
  </span>;
}

/** Only the pending receipt leaves the composer. Unmount its popover at
 * once, even when it was open, and let the non-interactive line fold away. */
export function SteeringDock({ records, hasReply, toolName }: { records?: SteeringRecord[]; hasReply: boolean; toolName: ToolName }) {
  const visible = useMemo(() => records?.filter(record => record.state === "received" || (!hasReply && record.state === "expired")),
    [records, hasReply]);
  const current = visible?.length ? visible : undefined;
  const [previous, setPrevious] = useState(current);
  if (current && current !== previous) setPrevious(current);
  const exit = useRef<HTMLDivElement>(null);
  const leaving = !current && previous?.at(-1);
  useLayoutEffect(() => {
    if (!leaving || !exit.current) return;
    let active = true;
    void Promise.allSettled(exit.current.getAnimations().map(animation => animation.finished)).then(() => {
      if (active) setPrevious(undefined);
    });
    return () => { active = false; };
  }, [leaving]);
  if (leaving) return <div ref={exit} aria-hidden="true" className="steering-exit flex items-center gap-2 px-2 text-xs text-muted-foreground">
    <Receipt state={leaving.state} /><span className="truncate">{leaving.text}</span>
  </div>;
  return current ? <SteeringStatus records={current} toolName={toolName} /> : null;
}

/** Part of the same answer. No separate retry, edit or delete target. */
export function AppliedUpdate({ record, arriving, toolName }: { record: SteeringRecord; arriving: boolean; toolName: ToolName }) {
  const caution = startedNotice(record, toolName);
  return <aside className="steering-message flex justify-end" data-steering-id={record.id}
    aria-label={t("chat.steer.applied")} data-arriving={arriving || undefined} data-chat-copy-ignore>
    <div className="chat-user-bubble flex max-w-[92%] items-start gap-2 rounded-xl px-3.5 py-2 md:max-w-[80%]">
      {caution ? <Popover>
        <PopoverTrigger asChild>
          <Button size="icon-sm" variant="ghost" className="-mx-1 size-6 text-warning" aria-label={caution}>
            <CircleAlert aria-hidden="true" />
          </Button>
        </PopoverTrigger>
        <PopoverContent side="top" className="text-xs [overflow-wrap:anywhere]">{caution}</PopoverContent>
      </Popover> : <CornerUpRight className="mt-1 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />}
      <p dir="auto" className="min-w-0 whitespace-pre-wrap text-sm leading-6 [overflow-wrap:anywhere]">{record.text}</p>
    </div>
  </aside>;
}

export function SteeringStatus({ records, toolName }: { records?: SteeringRecord[]; toolName: ToolName }) {
  const latest = records?.at(-1);
  if (!records || !latest) return null;
  return <div className="min-w-0" role="status">
    <Popover>
      <PopoverTrigger asChild>
        <Button size="sm" variant="ghost" className="steering-summary group h-7 max-w-full px-2 text-muted-foreground">
          <Receipt state={latest.state} />
          {records.length > 1 ? <span className="tabular-nums">{tf("chat.steer.count", { count: records.length })}</span> : null}
          <span className="truncate font-normal">{latest.text}</span>
          {records.some(record => record.started.length) ? <CircleAlert aria-hidden="true" className="text-warning" /> : null}
          <ChevronDown aria-hidden="true" className="transition-transform group-data-[state=open]:rotate-180" />
        </Button>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" aria-label={t("chat.steer.history")}
        className="max-h-[min(45vh,var(--radix-popover-content-available-height))] w-96 max-w-[90vw] overflow-y-auto p-3 text-xs">
        <ol className="divide-y divide-border">
          {records.map(record => <li key={record.id} className="space-y-1 py-2 first:pt-0 last:pb-0">
            <Receipt state={record.state} />
            <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{record.text}</p>
            {record.started.length ? <p className="text-warning [overflow-wrap:anywhere]">{startedNotice(record, toolName)}</p> : null}
          </li>)}
        </ol>
      </PopoverContent>
    </Popover>
  </div>;
}
