import type { SteeringRecord } from "@/lib/chat/steering";
import { t, tf } from "@/lib/locale";

export function SteeringStatus({ records }: { records?: SteeringRecord[] }) {
  if (!records?.length) return null;
  return <div role="status" className="max-h-32 space-y-1 overflow-y-auto text-xs text-muted-foreground">
    {records.map(record => <div key={record.id} className="break-words whitespace-pre-wrap [overflow-wrap:anywhere]">
      <span className="font-medium text-foreground">{t(record.state === "applied" ? "chat.steer.applied"
        : record.state === "expired" ? "chat.steer.expired" : "chat.steer.received")}</span>{" "}{record.text}
      {record.started.length ? <div>{tf("chat.steer.started", { tools: record.started.join(", ") })}</div> : null}
    </div>)}
  </div>;
}
