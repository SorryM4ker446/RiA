import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { ToolSchedule, type ToolAccess } from "@/lib/agent/tool-schedule";

const file = join("work", "src", "index.ts"), other = join("work", "src2", "index.ts");
const read = (...paths: string[]) => ({ write: false, paths });
const write = (...paths: string[]) => ({ write: true, paths });

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}

function actor(events: string[]) {
  const schedule = new ToolSchedule();
  return (name: string, access: ToolAccess, wait?: Promise<void>, signal?: AbortSignal) =>
    schedule.run(schedule.plan(undefined, access), signal, async () => {
      events.push(name);
      await wait;
    }, () => true);
}

test("concurrent reads share a directory, a waiting writer precedes later reads across actors", async () => {
  const events: string[] = [], parent = actor(events), child = actor(events);
  const scan = gate(), inspect = gate(), change = gate();
  const a = parent("scan", read("work"), scan.wait);
  const b = child("inspect", read(file), inspect.wait);
  const c = child("change", write(join("work", "src")), change.wait);
  const d = parent("verify", read(file));
  await parent("sibling", read(other));
  assert.deepEqual(events, ["scan", "inspect", "sibling"]);
  scan.open();
  await a;
  assert.equal(events.length, 3);
  inspect.open();
  await b;
  assert.equal(events.at(-1), "change");
  change.open();
  await Promise.all([c, d]);
  assert.equal(events.at(-1), "verify");
});

test("cancelling a queued move releases its other path, a running write keeps ownership until settled", async () => {
  const events: string[] = [], a = actor(events), b = actor(events);
  const hold = gate(), running = new AbortController(), queued = new AbortController();
  const active = a("save", write(file), hold.wait, running.signal);
  const move = b("move", write(other, file), undefined, queued.signal);
  const inspect = a("other", read(other));
  const reverse = a("reverse", write(file, other));
  running.abort();
  assert.deepEqual(events, ["save"]);
  queued.abort();
  await assert.rejects(move, { name: "AbortError" });
  await inspect;
  assert.deepEqual(events, ["save", "other"]);
  hold.open();
  await Promise.all([active, reverse]);
  assert.deepEqual(events, ["save", "other", "reverse"]);
});

test("directory reads resolve aliases concurrently without letting a later edit overtake either reader", async () => {
  const events: string[] = [], run = actor(events), resolve = gate(), finish = gate();
  const lookup = (name: string) => run(name, { ...read("work"), resolvePaths: async () => {
    events.push("resolve " + name);
    await resolve.wait;
    return [file];
  } }, finish.wait);
  const a = lookup("first"), b = lookup("second");
  const conflict = run("edit", write(file));
  const independent = run("other", write(other));
  assert.deepEqual(events, ["resolve first", "resolve second"]);
  resolve.open();
  await independent;
  assert.deepEqual(events.slice(2).sort(), ["first", "other", "second"]);
  finish.open();
  await Promise.all([a, b, conflict]);
  assert.equal(events.at(-1), "edit");
});

test("a write cancelled before admission still blocks its dependents in the same batch", async () => {
  const schedule = new ToolSchedule(), batch = {};
  const cancelled = schedule.run(schedule.plan(batch, write(file)), AbortSignal.abort(), async () => {
    assert.fail("Cancelled work must not start");
  }, Boolean);
  await assert.rejects(cancelled, { name: "AbortError" });
  const readAfter = (path: string, step = batch) =>
    schedule.run(schedule.plan(step, read(path)), undefined, async blocked => !blocked, Boolean);
  assert.equal(await readAfter(file), false);
  assert.equal(await readAfter(other), true);
  assert.equal(await readAfter(file, {}), true);
});

test("a failed write blocks queued and late dependents only within its step", async () => {
  const schedule = new ToolSchedule(), batch = {}, hold = gate();
  const attempt = (access: ToolAccess, step = batch) => schedule.run(schedule.plan(step, access), undefined,
    async blocked => !blocked, Boolean);
  const failing = schedule.run(schedule.plan(batch, write(file)), undefined, async () => {
    await hold.wait;
    throw new Error("conflict");
  }, Boolean);
  const verify = attempt({ ...write("work"), scopeOnly: true });
  hold.open();
  await assert.rejects(failing, /conflict/);
  assert.equal(await verify, false);
  assert.equal(await attempt(read(file)), false);
  assert.equal(await attempt(write(other)), true);
  assert.equal(await attempt(write(file, other)), false);
  assert.equal(await attempt(read(other)), false);
  assert.equal(await attempt(read(file), {}), true);
});

test("control calls can stop work during an exclusive tool, and unrelated actors remain independent", async () => {
  const events: string[] = [], main = actor(events), child = actor(events), hold = gate();
  const extension = main("extension", "exclusive", hold.wait);
  const readBack = main("read", read(file));
  await child("child", read(file));
  await main("stop", "control");
  assert.deepEqual(events, ["extension", "child", "stop"]);
  hold.open();
  await Promise.all([extension, readBack]);
  assert.equal(events.at(-1), "read");
});

test("waiting for approval evidence is cancellable and does not reserve the whole directory", async () => {
  const schedule = new ToolSchedule(), gateA = gate(), batch = {}, signal = new AbortController();
  const running = schedule.run(schedule.plan(batch, write(file)), undefined, () => gateA.wait, () => true);
  const observer = schedule.waitForWrites(write("work"), signal.signal);
  let started = false;
  const independent = schedule.run(schedule.plan(batch, read(other)), undefined, async () => { started = true; }, () => true);
  signal.abort();
  await assert.rejects(observer, { name: "AbortError" });
  assert.equal(started, true);
  gateA.open();
  await Promise.all([running, independent]);
  await schedule.waitForWrites(write("work"));
});
