import assert from "node:assert/strict";
import { test } from "node:test";
import type { LanguageModelV3StreamPart as Part } from "@ai-sdk/provider";
import { burstWriter, coalesceModelDeltas } from "@/lib/chat/stream-deltas";

const delta = (delta: string, id = "part"): Part => ({ type: "text-delta", id, delta });

test("only adjacent plain deltas of a validated block join before SDK consumption", async t => {
  t.mock.method(performance, "now", () => 1);
  const thought = (value: string): Part => ({ type: "reasoning-delta", id: "part", delta: value });
  const input = (value: string): Part => ({ type: "tool-input-delta", id: "part", delta: value });
  const phase: Part = { type: "text-delta", id: "part", delta: "!", providerMetadata: { riaDisplay: { phase: "commentary" } } };
  const boundary: Part = { type: "tool-input-end", id: "part" };
  const malformed = { type: "text-delta", id: "part", delta: null } as unknown as Part;
  const list = [
    delta("First"), delta("a"), delta("b"), phase, delta("c"), delta(""), delta("x", "another"),
    thought("1"), thought("2"), thought("3"), input("{"), input('"n":'), input("4}"), boundary,
    delta("Next"), delta("x".repeat(4095)), delta("z"), delta("y"), delta("大".repeat(5000)),
    delta("a"), delta("b"), malformed, delta("done"), delta("tail"), null as unknown as Part,
  ];
  const original = structuredClone(list);
  const source = new ReadableStream<Part>({ start(c) { for (const part of list) c.enqueue(part); c.close(); } });
  const output: Part[] = [];
  await coalesceModelDeltas(source).pipeTo(new WritableStream<Part>({ write(part) { output.push(part); } }));
  assert.deepEqual(output, [
    delta("First"), delta("ab"), phase, delta("c"), delta(""), delta("x", "another"),
    thought("1"), thought("23"), input("{"), input('"n":4}'), boundary,
    delta("Next"), delta("x".repeat(4095) + "z"), delta("y"), delta("大".repeat(5000)), delta("ab"), malformed, delta("done"), delta("tail"), null,
  ]);
  assert.deepEqual(list, original);
  assert.equal(source.locked, false);
});

test("a continuously readable burst respects its deadline even before a timer can run", t => {
  let now = 20;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const output: Part[] = [];
  const burst = burstWriter<Part>(part => output.push(part));
  burst.write(delta("A"));
  burst.write(delta("B"));
  now += 7;
  burst.write(delta("C"));
  assert.deepEqual(output, [delta("A")]);
  now++;
  burst.write(delta("D"));
  assert.deepEqual(output, [delta("A"), delta("BC"), delta("D")]);
  burst.write(delta("E"));
  burst.reset();
  t.mock.timers.runAll();
  burst.write(delta("F"));
  assert.deepEqual(output, [delta("A"), delta("BC"), delta("D"), delta("F")]);
});

for (const end of ["throw", "close", "cancel", "idle"] as const) {
  test(`a provider burst preserves the last partial text or discards it on reader cancellation (${end})`, async t => {
    t.mock.method(performance, "now", () => 1);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let blocked!: () => void;
    const waiting = new Promise<void>(resolve => { blocked = resolve; });
    const failure = new Error("Transport closed");
    const cancel = t.mock.fn();
    let controller!: ReadableStreamDefaultController<Part>;
    let pulls = 0;
    const source = new ReadableStream<Part>({
      start(c) { controller = c; },
      pull(c) {
        if (pulls < 3) c.enqueue(delta(["A", "B", "C"][pulls++]));
        else blocked();
      },
      cancel,
    }, { highWaterMark: 0 });
    const reader = coalesceModelDeltas(source).getReader();
    assert.equal(pulls, 0);
    assert.deepEqual((await reader.read()).value, delta("A"));
    assert.equal(pulls, 1);
    const tail = reader.read();
    await waiting;
    if (end === "cancel") {
      await reader.cancel("stop");
      assert.equal((await tail).done, true);
      assert.equal(cancel.mock.callCount(), 1);
      assert.equal(cancel.mock.calls[0].arguments[0], "stop");
    } else {
      if (end === "idle") t.mock.timers.tick(0);
      else if (end === "throw") controller.error(failure);
      else controller.close();
      assert.deepEqual((await tail).value, delta("BC"));
      if (end === "idle") controller.close();
      if (end === "throw") await assert.rejects(reader.read(), failure);
      else assert.equal((await reader.read()).done, true);
      assert.equal(cancel.mock.callCount(), 0);
    }
    t.mock.timers.runAll();
    assert.equal(source.locked, false);
  });
}
