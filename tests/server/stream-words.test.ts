import assert from "node:assert/strict";
import { test } from "node:test";
import type { Element, Root, Text } from "hast";
import { rehypeStreamWords, splitWords } from "../../src/components/chat/stream-words";

const words = (value: string) => splitWords(value).map(({ start, end }) => value.slice(start, end));

test("splitting into words keeps every character, keeps spaces as plain text and punctuation with its word", () => {
  const value = "Draft the report, about 40 min. 先把最要紧的放在前面。";
  let at = 0;
  for (const { start, end } of splitWords(value)) {
    assert.ok(start >= at && start < end && end <= value.length);
    assert.match(value.slice(at, start), /^\s*$/);
    assert.doesNotMatch(value.slice(start, end), /^\s/);
    at = end;
  }
  assert.equal(at, value.length);
  const split = words(value);
  assert.ok(split.includes("report,"), split.join("|"));
  assert.ok(split.includes("min."), split.join("|"));
  assert.ok(split.at(-1)!.endsWith("。"), split.join("|"));
  assert.ok(split.every(word => !/^[,.。]/.test(word)), "no word starts with punctuation that follows another");
});

test("appending text leaves the words before it as they were, so only new words animate", () => {
  const before = words("Weekly plan for the team");
  const after = words("Weekly plan for the team and its owners");
  assert.deepEqual(after.slice(0, before.length), before);
  const long = "草稿 draft ".repeat(90);
  assert.deepEqual(splitWords(long).slice(1), splitWords(long + "today").slice(0, -1));
});

function text(value: string, end: number): Text {
  const point = (offset: number) => ({ line: 1, column: offset + 1, offset });
  return { type: "text", value, position: { start: point(end - value.length), end: point(end) } };
}

function block(tagName: string, ...children: Element["children"]): Element {
  return { type: "element", tagName, properties: {}, children };
}

test("code and tables stay whole while running text around them is split", () => {
  const paragraph = block("p", text("Run ", 4), block("code", text("npm run dev", 15)), text(" now", 19));
  const table = block("table", text("line", 23));
  const pre = block("pre", block("code", text("const value = load();", 44)));
  const tree: Root = { type: "root", children: [paragraph, table, pre] };
  const before = structuredClone([pre, table, paragraph.children[1]]);
  rehypeStreamWords({ source: "Run npm run dev nowlineconst value = load();", block: 2, offset: 0, replayed: 0 })(tree);
  assert.deepEqual(paragraph.children.map(child => child.type === "element" ? child.tagName : "text"), ["span", "code", "span"]);
  assert.deepEqual([pre, table, paragraph.children[1]], before);
  assert.equal((paragraph.children[2] as Element).data?.streamTail?.offset, 15);
});

test("the entire tail shares a finite word and text budget even across many inline and list nodes", () => {
  const source = "友 ".repeat(70_000).trim();
  const tree: Root = { type: "root", children: [block("p", text(source, source.length))] };
  rehypeStreamWords({ source, block: 2, offset: 90, replayed: 0 })(tree);
  const span = (tree.children[0] as Element).children[0] as Element;
  assert.equal((span.children[0] as Text).value, source);
  assert.equal(span.data?.streamTail?.words.length, 20);
  assert.ok(span.data!.streamTail!.words[0].start >= source.length - 256);
  const list = block("ol", ...Array.from({ length: 500 }, (_, i) => block("li", block("em", text("Go ", i * 3 + 3)))));
  rehypeStreamWords({ source: "Go ".repeat(500), block: 2, offset: 0, replayed: 0 })({ type: "root", children: [list] });
  const elements = list.children.map(li => ((li as Element).children[0] as Element).children[0]);
  assert.equal(elements.filter(el => el.type === "element").length, 20);
  assert.ok(elements.slice(0, -20).every(el => el.type === "text"));
});

test("no partial word or grapheme at an uncertain cut, replayed ranges and oversized tokens remain plain", () => {
  assert.deepEqual(splitWords("x".repeat(140_000)), []);
  assert.deepEqual(words("x".repeat(140_000) + " new"), ["new"]);
  assert.deepEqual(words("👩‍🔬 cafe\u0301 3.14。"), ["👩‍🔬", "cafe\u0301", "3.14。"]);
  for (const word of ["क्‍षत्रिय", "👨‍👩‍👧‍👦", "cafe\u0301"]) {
    for (let size = 246; size < 255; size++) {
      const source = "x".repeat(400) + " " + word + " " + "w".repeat(size);
      const positions = new Intl.Segmenter().segment(source);
      for (const { start, end } of splitWords(source)) {
        assert.equal(positions.containing(start)?.index, start);
        if (end !== source.length) assert.equal(positions.containing(end)?.index, end);
      }
    }
  }
  const source = "我们 read anew.";
  const group = block("p", text(source, source.length));
  rehypeStreamWords({ source, block: 1, offset: 50, replayed: 55 })({ type: "root", children: [group] });
  const tail = (group.children[0] as Element).data!.streamTail!;
  assert.deepEqual(tail.words.map(({ start, end }) => source.slice(start, end)), ["anew."]);
  assert.equal(tail.offset, 50);
});
