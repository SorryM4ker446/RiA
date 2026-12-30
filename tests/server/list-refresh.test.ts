import assert from "node:assert/strict";
import test from "node:test";
import { createListRefresh } from "@/lib/ui/list-refresh";
import { folderDocumentsChanged, scanPending } from "@/features/knowledge/folder-state";

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
}

test("slow reads finish across polling ticks and polling can recover after a failed read", async () => {
  const slow = deferred<string>(), finished = deferred<string>();
  let reads = 0;
  const states: string[] = [];
  const list = createListRefresh(async () => {
    reads++;
    if (reads === 1) return "running";
    if (reads === 2) return slow.promise;
    if (reads === 3) throw new Error("offline");
    return finished.promise;
  }, value => states.push(value), error => states.push(String(error)));
  await list.refresh();
  const waiting = list.refresh("poll");
  for (let i = 0; i < 10; i++) await list.refresh("poll");
  assert.equal(reads, 2);
  slow.resolve("waiting_approval");
  await waiting;
  await list.refresh("poll");
  const final = list.refresh("poll");
  await list.refresh("poll");
  finished.resolve("succeeded");
  await final;
  assert.equal(reads, 4);
  assert.deepEqual(states, ["running", "waiting_approval", "Error: offline", "succeeded"]);
});

test("an update replaces old reads, ignores late data and errors, and keeps the newest read busy", async () => {
  const pending = Array.from({ length: 4 }, () => deferred<string>());
  const signals: AbortSignal[] = [], applied: string[] = [];
  const list = createListRefresh(signal => {
    signals.push(signal);
    return pending[signals.length - 1].promise;
  }, value => applied.push(value), error => assert.fail(String(error)));
  const old = list.refresh();
  const stale = list.refresh();
  const current = list.refresh();
  assert.deepEqual(signals.map(signal => signal.aborted), [true, true, false]);
  pending[1].reject(new Error("stale failure"));
  await stale;
  await list.refresh("poll");
  assert.equal(signals.length, 3);
  pending[2].resolve("new");
  await current;
  pending[0].resolve("old");
  await old;
  const leaving = list.refresh("poll");
  list.cancel();
  assert.ok(signals[3].aborted);
  pending[3].resolve("late");
  await leaving;
  assert.deepEqual(applied, ["new"]);
});

test("a folder added already synced, a completed scan and a removal each invalidate documents once", () => {
  const existing = { id: "existing", syncing: false, status: "synced" as const, lastSyncedAt: "before", documents: 1 };
  const added = { ...existing, id: "new" };
  const pending = { ...added, status: "pending" as const, lastSyncedAt: null, documents: 0 };
  const syncing = { ...pending, syncing: true, documents: 1 };
  assert.ok(scanPending(pending));
  assert.equal(folderDocumentsChanged([existing], [existing, pending]), false);
  assert.equal(folderDocumentsChanged([existing, pending], [existing, syncing]), false);
  assert.ok(folderDocumentsChanged([existing], [existing, added]));
  assert.ok(folderDocumentsChanged([existing, syncing], [existing, added]));
  assert.equal(folderDocumentsChanged([existing, added], [added, { ...existing }]), false);
  assert.ok(folderDocumentsChanged([added], [{ ...added, lastSyncedAt: "after" }]));
  assert.ok(folderDocumentsChanged([existing, added], [existing]));
  assert.equal(folderDocumentsChanged([existing], [existing]), false);
});
