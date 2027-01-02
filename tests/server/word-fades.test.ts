import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { wordBatch, wordFades } from "../../src/components/chat/word-fades";
import { splitWords } from "../../src/components/chat/stream-words";

function install(t: TestContext) {
  let peak = 0;
  let id = 0;
  const frames = new Map<number, FrameRequestCallback>();
  const registry = new Map<string, Set<AbstractRange>>([["search", new Set()]]);
  const lit = () => [...registry.entries()].flatMap(([name, ranges]) => [...ranges].map(range => ({
    start: range.startOffset, end: range.endOffset, level: Number(name.slice("ria-word-".length)),
  })));
  const mocks = {
    CSS: { highlights: registry },
    Highlight: class extends Set<AbstractRange> {
      add(range: AbstractRange) {
        super.add(range);
        peak = Math.max(peak, lit().length);
        return this;
      }
    },
    StaticRange: class {
      constructor(init: StaticRangeInit) { Object.assign(this, init); }
    },
    requestAnimationFrame(callback: FrameRequestCallback) { frames.set(++id, callback); return id; },
    cancelAnimationFrame(handle: number) { frames.delete(handle); },
    document: { documentElement: {} },
    getComputedStyle: () => ({ getPropertyValue: (name: string) => name === "--dur-base" ? ".24s" : "30ms" }),
  };
  for (const [name, value] of Object.entries(mocks)) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
    t.after(() => {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    });
    Object.defineProperty(globalThis, name, { value, configurable: true });
  }
  return {
    lit,
    peak: () => peak,
    tick(time: number) {
      assert.equal(frames.size, 1);
      const [handle, advance] = [...frames][0];
      frames.delete(handle);
      advance(time);
    },
    idle() {
      assert.deepEqual([...registry.keys()], ["search"]);
      assert.equal(frames.size, 0);
    },
  };
}

const tail = (value: string, offset = 0) => ({ offset, block: 0, words: splitWords(value) });
const batch = (first: number, start: number) => ({
  first, moved: false, start: (offset: number) => offset >= first ? { start, duration: 240 } : undefined,
});

test("a growing word keeps its original clock, even when the underlying text node changes", t => {
  const { lit, tick, idle } = install(t);
  const fades = wordFades();
  const node = {} as Text;
  fades.update(node, tail("old wor"), batch(3, 10));
  tick(9);
  assert.deepEqual(lit(), [{ start: 4, end: 7, level: 0 }]);
  tick(42);
  const [{ level }] = lit();
  assert.ok(level > 0 && level < 16);
  fades.update(node, tail("old word"), batch(7, 42));
  assert.deepEqual(lit(), [{ start: 4, end: 8, level }]);
  fades.update({} as Text, tail("word!", 4), batch(8, 90));
  assert.deepEqual(lit(), [{ start: 0, end: 5, level }]);
  tick(120);
  idle();
  fades.update(node, tail("old word!"), batch(9, 120));
  idle();
  fades.clear();
  idle();
});

test("styled words share one stagger and frame, and retire independently without leaving a callback", t => {
  const { tick, idle, lit } = install(t);
  const clock = wordBatch({ first: 9 });
  assert.equal(clock.start(8), undefined);
  const times = Array.from({ length: 20 }, (_, i) => clock.start(9 + i)!);
  assert.ok(times.every(({ duration }) => duration === 240));
  assert.deepEqual(times.map(item => Math.round(item.start - times[0].start)), [0, 10, 20, 30, 40, ...Array(15).fill(45)]);
  const left = wordFades();
  const right = wordFades();
  const node = {} as Text;
  left.update(node, tail("bold"), batch(0, 0));
  right.update(node, tail("link", 5), batch(0, 45));
  tick(40);
  assert.equal(lit().length, 2);
  left.clear();
  assert.deepEqual(lit(), [{ start: 0, end: 4, level: 0 }]);
  tick(60);
  assert.ok(lit()[0].level > 0);
  right.update(node, tail("link", 5), batch(Infinity, 60));
  idle();
  right.clear();
  idle();
});

test("a new prefix retires old ranges before their offsets can refer to different words", t => {
  const { tick, idle, lit } = install(t);
  const fades = wordFades();
  const node = {} as Text;
  fades.update(node, tail("Known answer"), batch(0, 10));
  tick(20);
  const prefix = "Other prefix. Known answer";
  fades.update(node, tail(prefix + " Next."), { ...batch(prefix.length, 30), moved: true });
  assert.deepEqual(lit(), [{ start: prefix.length + 1, end: prefix.length + 6, level: 0 }]);
  tick(200);
  idle();
});

test("a burst replaces the entire active tail before painting the next one", t => {
  const { tick, idle, peak, lit } = install(t);
  const fades = wordFades();
  const node = {} as Text;
  for (let step = 0; step < 6; step++) {
    fades.update(node, tail("x ".repeat(20 * (step + 1))), batch(step * 40, 10 * step));
    assert.equal(lit().length, 20);
    tick(10 * step + 8);
  }
  assert.equal(peak(), 20);
  fades.clear();
  idle();
});
