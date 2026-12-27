import path from "node:path";

/** Only declared effects participate in scheduling. A resource is local to
 * one model loop. Absolute file trees can also overlap across conversations. */
export type ToolAccess = "control" | "exclusive" |
  { write: boolean; paths: readonly string[]; scopeOnly?: boolean; resolvePaths?: () => Promise<readonly string[]> } |
  { write: boolean; resource: string; key?: string; append?: boolean };

type Request = { owner: object; access: ToolAccess };
type Operation = { batch?: object; access: ToolAccess; order: number };
type Entry = Request & { admit?: () => void; observe?: boolean };

// The desktop service can load the same module from several route bundles.
// Keep only in-flight operations, never model inputs or finished results.
const queue = ((globalThis as { __riaToolQueue?: Entry[] }).__riaToolQueue ??= []);

function overlaps(a: string, b: string) {
  return a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep)
    || b.startsWith(a.endsWith(path.sep) ? a : a + path.sep);
}

function conflicts(a: Request, b: Request) {
  const left = a.access, right = b.access;
  if (left === "control" || right === "control") return false;
  if (left === "exclusive" || right === "exclusive") return a.owner === b.owner;
  if (!left.write && !right.write) return false;
  if ("paths" in left) return "paths" in right && left.paths.some(x => right.paths.some(y => overlaps(x, y)));
  return a.owner === b.owner && "resource" in right && left.resource === right.resource
    && (left.key === undefined || right.key === undefined || left.key === right.key);
}

function precedes(earlier: Entry, next: Entry) {
  if (earlier.observe) return false;
  if (next.observe && (earlier.owner !== next.owner ||
    (typeof earlier.access === "object" && !earlier.access.write))) return false;
  return conflicts(earlier, next);
}

function remove(entry: Entry) {
  const first = queue.indexOf(entry);
  queue.splice(first, 1);
  wake(entry, first);
}

function wake(entry: Entry, first: number) {
  // A waiting writer also precedes later readers. Unrelated resources
  // need not wait, even when a multi-path request is at the front.
  candidates: for (let i = first; i < queue.length; i++) {
    const next = queue[i];
    if (!next.admit || !precedes(entry, next)) continue;
    for (let j = 0; j < i; j++) if (precedes(queue[j], next)) continue candidates;
    next.admit();
  }
}

function admit(entry: Entry, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const index = queue.indexOf(entry);
  if (!queue.some((earlier, i) => i < index && precedes(earlier, entry))) return;
  return new Promise<void>((resolve, reject) => {
    const abort = () => reject(signal!.reason);
    entry.admit = () => {
      signal?.removeEventListener("abort", abort);
      delete entry.admit;
      resolve();
    };
    signal?.addEventListener("abort", abort, { once: true });
  });
}

/** Each SDK step supplies its own messages array. Retain failed effects
 * only for that batch, including calls that finished before the next
 * streamed call arrived. A fresh step can inspect or correct the failure. */
export class ToolSchedule {
  private readonly failures = new WeakMap<object, { access: ToolAccess; order: number; pending?: string }[]>();
  private order = 0;
  private readonly positions = new Map<string, number>();

  beginBatch(ids: readonly string[]) {
    this.positions.clear();
    for (const id of ids) this.positions.set(id, ++this.order);
  }

  plan(batch: object | undefined, access: ToolAccess, id?: string) {
    return { batch, access, order: (id ? this.positions.get(id) : undefined) ?? ++this.order };
  }

  /** Wait for this loop's earlier changes before binding a fresh read or
   * offering an approval. An observer never holds up another operation. */
  async waitForWrites(access: ToolAccess, signal?: AbortSignal) {
    const entry = { owner: this, access, observe: true };
    queue.push(entry);
    try {
      const waiting = admit(entry, signal);
      if (waiting) await waiting;
      signal?.throwIfAborted();
    } finally { remove(entry); }
  }

  refused({ batch, access, order }: Operation, pending?: string) {
    if (!batch || access === "control" || (access !== "exclusive" && !access.write)) return;
    // Independent creations share a lane but do not consume one another's results.
    if (typeof access === "object" && "resource" in access && access.append) return;
    const failures = this.failures.get(batch) ?? [];
    if (failures.some(previous => previous.order === order)) return;
    failures.push({ access, order, pending });
    this.failures.set(batch, failures);
  }

  shouldSkip(operation: Operation, checkingApproval?: string) {
    const { batch, access, order } = operation;
    const blocked = !!batch && !!this.failures.get(batch)?.some(previous =>
      previous.order < order && (!checkingApproval || checkingApproval !== previous.pending)
      && conflicts({ owner: this, access: previous.access }, { owner: this, access }));
    // A skipped move leaves its destination unpublished too. Conversely
    // a command's working directory only bounds possible side effects.
    if (blocked && typeof access === "object" && "paths" in access && !access.scopeOnly) this.refused(operation);
    return blocked;
  }

  async run<T>(operation: Operation, signal: AbortSignal | undefined,
    work: (blocked: boolean) => Promise<T>, succeeded: (result: T) => boolean): Promise<T> {
    const { access } = operation;
    if (access === "control") {
      signal?.throwIfAborted();
      return work(false);
    }
    const entry: Entry = { owner: this, access };
    queue.push(entry);
    try {
      // Even a cancellation before admission leaves dependent reads without their write.
      signal?.throwIfAborted();
      // Reserve the directory before resolving aliases. Other reads can
      // resolve concurrently and a later writer cannot overtake this read.
      if (typeof access === "object" && "paths" in access && access.resolvePaths) {
        const paths = await access.resolvePaths();
        entry.access = { write: access.write, paths };
        wake({ owner: this, access }, queue.indexOf(entry) + 1);
      }
      const waiting = admit(entry, signal);
      if (waiting) await waiting;
      signal?.throwIfAborted();
      const blocked = this.shouldSkip({ ...operation, access: entry.access });
      const result = await work(blocked);
      if (!blocked && (access === "exclusive" || access.write) && !succeeded(result)) this.refused(operation);
      return result;
    } catch (error) {
      this.refused(operation);
      throw error;
    } finally {
      remove(entry);
    }
  }
}
