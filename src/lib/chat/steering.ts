import { z } from "zod";

export const steeringRequest = z.object({
  target: z.uuid(), id: z.uuid(), text: z.string().trim().min(1).max(4000),
}).strict();
export const steeringRecords = z.array(steeringRequest.omit({ target: true }).extend({
  state: z.enum(["received", "applied", "expired"]),
  started: z.array(z.string().max(256)).max(8),
})).max(8);
export type SteeringRecord = z.infer<typeof steeringRecords>[number];
export type SteeringSnapshot = { target: string; open: boolean; records: SteeringRecord[] };

export function appliedInstructions(records?: SteeringRecord[]) {
  return records?.filter(item => item.state === "applied").map(item => item.text) ?? [];
}

/** The target is minted by the service for this reservation only. A replayed
 * client turn header or a reused approval message cannot address its successor. */
export class TurnSteering {
  private readonly target = crypto.randomUUID();
  private closed = false;
  private records: SteeringRecord[] = [];
  private started = new Set<string>();
  private onRevision?: () => void;
  private children = new AbortController();

  constructor(private readonly publish: (snapshot: SteeringSnapshot) => void, private awaitingClaim = false) {}

  resume(previous: SteeringRecord[], onRevision: () => void) {
    if (!this.awaitingClaim || this.closed) return;
    this.records = previous;
    this.onRevision = onRevision;
    this.awaitingClaim = false;
    this.publish(this.snapshot());
  }

  private get open() { return !this.closed && !this.awaitingClaim; }

  get pending() { return this.records.some(item => item.state === "received"); }
  get childSignal() { return this.children.signal; }
  snapshot(): SteeringSnapshot { return { target: this.target, open: this.open, records: this.records }; }

  submit(input: z.infer<typeof steeringRequest>) {
    if (input.target !== this.target) return false;
    const prior = this.records.find(item => item.id === input.id);
    if (prior) return prior.text === input.text;
    if (!this.open || this.records.length >= 8 || this.records.reduce((n, item) => n + item.text.length, input.text.length) > 8000) return false;
    this.records = [...this.records, { id: input.id, text: input.text, state: "received", started: [...this.started] }];
    this.children.abort();
    this.onRevision?.();
    this.children = new AbortController();
    this.publish(this.snapshot());
    return true;
  }

  /** Only acknowledge the exact prefix fitted into this model request.
   * Instructions arriving during admission are still pending. */
  applied(count: number) {
    if (!this.records.slice(0, count).some(item => item.state === "received")) return;
    this.records = this.records.map((item, index) => index < count && item.state === "received" ? { ...item, state: "applied" } : item);
    this.publish(this.snapshot());
  }

  startedTool(name: string) {
    const tool = name.slice(0, 256);
    this.started.delete(tool);
    this.started.add(tool);
    if (this.started.size > 8) this.started.delete(this.started.values().next().value!);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.records = this.records.map(item => item.state === "received" ? { ...item, state: "expired" } : item);
    this.publish(this.snapshot());
  }
}
