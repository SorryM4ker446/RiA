import { z } from "zod";
import { thinkingKinds } from "./thinking";

const maxUpdates = 8;
const maxLength = 4000;
const maxTotal = 8000;

export const steeringRequest = z.object({
  target: z.uuid(), id: z.uuid(), text: z.string().trim().min(1).max(maxLength),
}).strict();
export const steeringRecords = z.array(steeringRequest.omit({ target: true }).extend({
  state: z.enum(["received", "applied", "expired"]),
  // The reply containing an update may be saved or regenerated much later.
  submittedAt: z.number().int().nonnegative().optional(),
  // Position in the rendered reply, independent of stream delivery timing.
  textOffset: z.number().int().nonnegative().optional(),
  pictureCount: z.number().int().nonnegative().optional(),
  // The end of the preceding activity. Time is cumulative, while the
  // disclosure label describes only the activity since the last update.
  reasoningOffset: z.number().int().nonnegative().optional(),
  toolCount: z.number().int().nonnegative().optional(),
  thinkingMs: z.number().int().nonnegative().optional(),
  thinkingKind: z.enum(thinkingKinds).optional(),
  started: z.array(z.string().max(256)).max(8),
})).max(maxUpdates);
export type SteeringRecord = z.infer<typeof steeringRecords>[number];
type UpdatePosition = Pick<SteeringRecord, "textOffset" | "pictureCount" | "reasoningOffset" | "toolCount" | "thinkingMs" | "thinkingKind">;
export type SteeringSnapshot = { target: string; open: boolean; records: SteeringRecord[] };

export function canSteerText(records: readonly SteeringRecord[], text: string) {
  const length = text.trim().length;
  return length > 0 && length <= maxLength && records.length < maxUpdates
    && records.reduce((total, item) => total + item.text.length, length) <= maxTotal;
}

export function appliedUpdates(records?: readonly SteeringRecord[]) {
  return records?.filter(item => item.state === "applied") ?? [];
}

export function appliedInstructions(records?: SteeringRecord[]) {
  return appliedUpdates(records).map(item => item.text);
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
    if (!this.open || !canSteerText(this.records, input.text)) return false;
    this.records = [...this.records, { id: input.id, text: input.text, state: "received", submittedAt: Date.now(), started: [...this.started] }];
    this.children.abort();
    this.onRevision?.();
    this.children = new AbortController();
    this.publish(this.snapshot());
    return true;
  }

  /** Only acknowledge the exact prefix fitted into this model request.
   * Instructions arriving during admission are still pending. */
  applied(count: number, position: UpdatePosition = { textOffset: 0 }) {
    if (!this.records.slice(0, count).some(item => item.state === "received")) return false;
    this.records = this.records.map((item, index) => index < count && item.state === "received" ? { ...item, state: "applied", ...position } : item);
    this.publish(this.snapshot());
    return true;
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
