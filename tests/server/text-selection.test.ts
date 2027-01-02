import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { parseHTML } from "linkedom";
import { TextSelection } from "@/components/chat/text-selection";

// linkedom supplies the DOM. Model the browser collapsing the selection
// when React replaces the selected text with other nodes.
afterEach(() => {
  for (const key of ["window", "document", "NodeFilter", "Node"]) Reflect.deleteProperty(globalThis, key);
});

function fixture(html: string, label: string, backwards = false, sections?: string[], parts?: { before: string[]; after: string[] }) {
  const { document, Node } = parseHTML("<main>" + html + "</main>");
  const container = document.querySelector("main")!;
  const source = container.querySelector("span")!.firstChild as Text;
  const startOffset = source.data.indexOf(label), endOffset = startOffset + label.length;
  assert.ok(startOffset >= 0);
  const selection = {
    anchorNode: source as Node, focusNode: source as Node, rangeCount: 1, isCollapsed: false,
    anchorOffset: backwards ? endOffset : startOffset, focusOffset: backwards ? startOffset : endOffset,
    getRangeAt: () => ({ startContainer: source as Node, endContainer: source as Node, startOffset, endOffset }),
    setBaseAndExtent(anchorNode: Node, anchorOffset: number, focusNode: Node, focusOffset: number) {
      Object.assign(this, { anchorNode, anchorOffset, focusNode, focusOffset });
    },
  };
  Object.assign(globalThis, { window: { getSelection: () => selection }, document, NodeFilter: { SHOW_TEXT: 4 }, Node });
  const previous = sections ? Array.from(container.children, child => child.textContent ?? "") : undefined;
  const component = new TextSelection({ container: { current: container }, children: null, sections, parts: parts?.after });
  return { container, selection, source, update(change: () => void) {
    const snapshot = component.getSnapshotBeforeUpdate({ sections: previous, parts: parts?.before });
    change();
    if (!source.isConnected) selection.setBaseAndExtent(container, 0, container, 0);
    component.componentDidUpdate(null, null, snapshot);
  } };
}

test("closing emphasis and link markers keep the selected word and direction", () => {
  for (const backwards of [true, false]) {
    const { container, selection, update } = fixture("<p>See [<span>Check</span> page</p>", "Check", backwards);
    update(() => { container.querySelector("p")!.innerHTML = 'See <a href="/"><strong>Check</strong> page</a>.'; });
    const target = container.querySelector("strong")!.firstChild;
    assert.ok(selection.anchorNode === target);
    assert.ok(selection.focusNode === target);
    assert.deepEqual([selection.anchorOffset, selection.focusOffset], backwards ? [5, 0] : [0, 5]);
  }
  const { container, selection, update } = fixture("<p><span>**Check this page</span></p>", "Check");
  update(() => { container.querySelector("p")!.innerHTML = "<strong>Check this page</strong> after"; });
  assert.ok(selection.anchorNode === container.querySelector("strong")!.firstChild);
  assert.deepEqual([selection.anchorOffset, selection.focusOffset], [0, 5]);
});

test("element boundaries and positions between text nodes map to the same text offsets after merging", () => {
  for (const [mode, offsets] of [["paragraph", [16, 0]], ["inline", [6, 10]], ["between", [5, 11]]] as const) {
    const { container, selection, source, update } = fixture(
      "<p><span>Alpha</span> <em><strong><span>beta</span></strong></em> <span>gamma</span></p>", "Alpha");
    const p = container.querySelector("p")!;
    const startContainer = mode === "between" ? source : p;
    const endContainer = mode === "between" ? p.lastChild!.firstChild! : p;
    const startOffset = mode === "between" ? 5 : mode === "inline" ? 2 : 0;
    const endOffset = mode === "between" ? 0 : mode === "inline" ? 3 : p.childNodes.length;
    selection.getRangeAt = () => ({ startContainer, startOffset, endContainer, endOffset });
    if (mode === "paragraph") selection.setBaseAndExtent(endContainer, endOffset, startContainer, startOffset);
    else selection.setBaseAndExtent(startContainer, startOffset, endContainer, endOffset);
    update(() => { p.textContent = "Alpha beta gamma plus"; });
    assert.ok(selection.anchorNode === p.firstChild && selection.focusNode === p.firstChild);
    assert.deepEqual([selection.anchorOffset, selection.focusOffset], offsets);
  }
});

test("word retirement and syntax highlighting can merge or split selected nodes", () => {
  const { container, selection, update } = fixture("<pre>const <span>value = 2</span></pre>", "value = 2", true);
  update(() => { container.querySelector("pre")!.innerHTML = "<b>const</b> value = <i>2</i>;"; });
  assert.ok(selection.anchorNode === container.querySelector("i")!.firstChild);
  assert.ok(selection.focusNode === container.querySelector("b")!.nextSibling);
  assert.deepEqual([selection.anchorOffset, selection.focusOffset], [1, 1]);
});

test("a late phase moves a selected sentence from one paragraph to a new section", () => {
  const { container, selection, update } = fixture("<div><p>Checking. <span>Later</span> answer.</p></div>", "Later", true, ["Checking.", "Later answer."]);
  update(() => {
    container.querySelector("p")!.textContent = "Checking.";
    container.insertAdjacentHTML("beforeend", "<div><p>Later answer.</p></div>");
  });
  assert.ok(selection.anchorNode === container.lastElementChild!.firstElementChild!.firstChild);
  assert.deepEqual([selection.anchorOffset, selection.focusOffset], [5, 0]);
});

test("trimming the previous paragraph during a split keeps a repeated word in the new section", () => {
  const { container, selection, update } = fixture("<div><p>The <span>The</span> ends.</p></div>", "The", false, ["The", "The ends."]);
  update(() => {
    container.querySelector("p")!.textContent = "The";
    container.insertAdjacentHTML("beforeend", "<div><p>The ends.</p></div>");
  });
  assert.ok(selection.anchorNode === container.lastElementChild!.firstElementChild!.firstChild);
  assert.deepEqual([selection.anchorOffset, selection.focusOffset], [0, 3]);
});

test("a late section inserted before a selected answer keeps the original section even when both contain the same word", () => {
  for (const prefix of ["A long comment. ".repeat(80), "Known answer or clarification? ".repeat(6)]) {
    const { container, selection, update } = fixture("<div><p>Known <span>answer</span></p></div>", "answer", true, [prefix, "Known answer"]);
    update(() => {
      container.querySelector("p")!.textContent = prefix;
      container.insertAdjacentHTML("beforeend", "<div><p>Known answer</p></div>");
    });
    assert.ok(selection.anchorNode === container.lastElementChild!.firstElementChild!.firstChild);
    assert.deepEqual([selection.anchorOffset, selection.focusOffset], [12, 6]);
  }
});

test("a pending earlier part can duplicate the selected answer while the answer itself grows", () => {
  const selected = "Known answer", append = " Next.";
  const progress = "Known answer or clarification? ".repeat(6);
  for (const grouped of [false, true]) {
    const sections = grouped ? [progress, selected + append] : [progress + selected + append];
    const { container, selection, update } = fixture("<div><p><span>Known answer</span></p></div>", "answer", true, sections,
      { before: ["", selected], after: [progress, selected, append] });
    update(() => {
      container.querySelector("span")!.textContent = sections[0];
      if (grouped) container.insertAdjacentHTML("beforeend", "<div><p>" + sections[1] + "</p></div>");
    });
    const prefix = grouped ? 0 : progress.length;
    const target = grouped ? container.lastElementChild!.firstChild!.firstChild : container.querySelector("span")!.firstChild;
    assert.ok(selection.anchorNode === target && selection.focusNode === target);
    assert.deepEqual([selection.anchorOffset, selection.focusOffset], [prefix + 12, prefix + 6]);
  }
});

test("formatting in a late prefix does not change which copy of a phrase is selected", () => {
  const answer = "Known answer";
  const raw = "**Known** answer. ".repeat(24);
  const rendered = "<strong>Known</strong> answer. ".repeat(24);
  const { container, selection, update } = fixture("<div><p><span>Known answer</span></p></div>", "answer", true,
    [raw + answer + " Next."], { before: ["", answer], after: [raw, answer, " Next."] });
  update(() => {
    container.querySelector("p")!.innerHTML = rendered + "<span>Known answer Next.</span>";
  });
  const expected = container.querySelector("span")!.firstChild;
  assert.ok(selection.anchorNode === expected && selection.focusNode === expected);
  assert.deepEqual([selection.anchorOffset, selection.focusOffset], [12, 6]);
});

test("repeating the opening sentence in a new part keeps the original selection in place", () => {
  const start = "Known answer";
  const { container, selection, update } = fixture("<div><p><span>Known answer</span></p></div>", "answer", false, [start, start + " Next."],
    { before: [start], after: [start, start + " Next."] });
  update(() => {
    container.insertAdjacentHTML("beforeend", "<div><p>Known answer Next.</p></div>");
  });
  assert.ok(selection.anchorNode === container.querySelector("span")!.firstChild);
  assert.deepEqual([selection.anchorOffset, selection.focusOffset], [6, 12]);
});

test("a whole word selected at its wrapper survives a paragraph becoming a heading", () => {
  const { container, selection, source, update } = fixture("<p>Other</p><p><span>Title</span></p>", "Title");
  const wrapper = source.parentElement!;
  selection.setBaseAndExtent(wrapper, 0, wrapper, 1);
  Object.assign(selection, { getRangeAt: () => ({ startContainer: wrapper, startOffset: 0, endContainer: wrapper, endOffset: 1 }) });
  update(() => { container.lastElementChild!.outerHTML = "<h2>Title</h2>"; });
  assert.ok(selection.anchorNode === container.querySelector("h2")!.firstChild);
  assert.deepEqual([selection.anchorOffset, selection.focusOffset], [0, 5]);
});

test("retiring a word at the end of a large paragraph reads only the nearby text", () => {
  const before = "x ".repeat(70000);
  const { container, selection, update } = fixture("<p>" + before + "<span>marker</span></p>", "marker");
  update(() => {
    const p = container.querySelector("p")!;
    p.textContent = before + "marker and more";
    const text = p.firstChild as Text;
    const read = text.substringData.bind(text);
    text.substringData = (offset, count) => {
      assert.ok(offset > before.length - 200 && count < 200);
      return read(offset, count);
    };
  });
  assert.deepEqual([selection.anchorOffset, selection.focusOffset], [before.length, before.length + 6]);
});

test("an unrelated replacement and ambiguous matches do not move the selection to other words", () => {
  for (const next of ["Final result.", "Check and Check"]) {
    const { container, selection, update } = fixture("<p>**<span>Check</span> this page</p>", "Check");
    update(() => { container.querySelector("p")!.textContent = next; });
    assert.ok(selection.anchorNode === container);
    assert.deepEqual([selection.anchorOffset, selection.focusOffset], [0, 0]);
  }
});
