import assert from "node:assert/strict";
import { test } from "node:test";
import { parseHTML } from "linkedom";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import { MathCode } from "@/components/chat/math-code";
import remarkCjkFriendly from "remark-cjk-friendly";
import remarkGfm from "remark-gfm";
import { splitMarkdownBlocks } from "@/lib/markdown/markdown-blocks";
import { MarkdownMessage } from "@/components/chat/markdown-message";
import { sanitize } from "@/components/chat/markdown-sanitize";
import { prepareMarkdownMath } from "@/lib/markdown/math-delimiters";
import { remarkChatMath } from "@/components/chat/remark-chat-math";

function render(source: string) {
  const html = splitMarkdownBlocks(source).map(sourceBlock => {
    const { text, ranges } = prepareMarkdownMath(sourceBlock);
    return renderToStaticMarkup(createElement(ReactMarkdown, {
      remarkPlugins: ranges.size ? [remarkGfm, remarkCjkFriendly, [remarkChatMath, { text, ranges }]] : [remarkGfm, remarkCjkFriendly],
      rehypePlugins: [sanitize],
      components: ranges.size ? { code: MathCode } : undefined,
    }, text));
  }).join("");
  return parseHTML("<html><body>" + html + "</body></html>").document.body;
}

function check(source: string, expected: string[], displays = 0) {
  const body = render(source);
  assert.equal(body.querySelector(".katex-error"), null, source);
  // A misplaced pair can typeset the intervening prose without a parse error.
  assert.deepEqual(Array.from(body.querySelectorAll(".katex annotation"), node => node.textContent), expected, source);
  assert.equal(body.querySelectorAll(".katex-display").length, displays, source);
  return body;
}

test("footnote links are unique across replies, repeated references and URI-equivalent labels", () => {
  const text = 'A[^a] again[^A] and [^a-2].\n\n> Quoted[^"] and [^%22].\n\n' +
    '[^a]: One\n[^a-2]: Two\n[^"]: Three\n[^%22]: Four';
  const html = renderToStaticMarkup(createElement("main", null,
    createElement(MarkdownMessage, { text, streaming: { arrival: () => ({ first: 0 }), replayed: 0 } }),
    createElement(MarkdownMessage, { text })));
  const { document } = parseHTML(html);
  const ids = Array.from(document.querySelectorAll("[id]"), node => node.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const message of document.querySelectorAll(".markdown-message")) {
    const notes = message.querySelectorAll("section.footnotes > ol > li");
    const refs = Array.from(message.querySelectorAll("[data-footnote-ref]"));
    const label = message.querySelector("section.footnotes h2")!.id;
    assert.equal(notes.length, 4);
    assert.deepEqual(refs.map(ref => ref.textContent), ["1", "1", "2", "3", "4"]);
    assert.deepEqual(refs.map(ref => ref.getAttribute("href")), [0, 0, 1, 2, 3].map(i => "#" + notes[i].id));
    assert.ok(refs.every(ref => ref.getAttribute("aria-describedby") === label));
    assert.deepEqual(Array.from(message.querySelectorAll("[data-footnote-backref]"), link => link.getAttribute("href")),
      refs.map(ref => "#" + ref.id));
  }
});

test("formula markup stays untrusted and code examples stay literal", () => {
  const body = render(String.raw`$\href{https://example.org}{link}$ $\includegraphics{https://example.org/image}$ $\text{<img src=x>}$`);
  assert.equal(body.querySelectorAll(".katex").length, 3);
  assert.equal(body.querySelector("a, img, script"), null);
  assert.ok(body.querySelector(".katex")?.querySelector("math"));
  assert.match(body.textContent, /<img src=x>/);
});

test("paired numeric formulas keep their exact digits and surrounding words", () => {
  const answer = check("第 3 位由 $0$ 翻转为 $1$。反向由 $1$ 翻转为 $0$。", ["0", "1", "1", "0"]);
  assert.equal(answer.querySelectorAll(".katex")[1].parentNode.previousSibling.textContent, " 翻转为 ");
  check("仍为 $11000$、$00101$。概率 $0.06$，$0.32 > 0.06$。", ["11000", "00101", "0.06", "0.32 > 0.06"]);
  check("保留 $0$，并且 $x+1$。", ["0", "x+1"]);
  check("若 $0<x>2$，则 \\(a<b>c\\)。", ["0<x>2", "a<b>c"]);
  check("$ \\sin x $ 和 $ x \\to y $。$x + y $，$z$", ["\\sin x", "x \\to y", "x + y", "z"]);
  check("系数 $2x$ 与 $2 π$，$2x+1$ is linear. $3^2 = 9$", ["2x", "2 π", "2x+1", "3^2 = 9"]);
  check("$x$2，$0$$1$，\\(0\\)\\(1\\) 与 $E=mc^2$", ["x", "0", "1", "0", "1", "E=mc^2"]);
  check("$a$$b$\n$c$$d$\n结果 $$\nx+1\n$$", ["a", "b", "c", "d", "x+1"], 1);
  check("$0^-$ 和 $0^+$ 以及 $2 ab$。$x $.", ["0^-", "0^+", "2 ab", "x"]);
  check("$2 sin x$，$ 0 $ 变为 $ 1 $", ["2 sin x", "0", "1"]);
});

test("currency, literal dollars and formulas can share a paragraph", () => {
  for (const price of [
    "costs $5 and $10", "价格 $199，折后 $159", "$5和$10", "$5 + $10", "$5/月 和 $10/月",
    "$5.50–$20.00", "$5,000 and $1,500", "a single $ sign", "单价 $5", "$5-$10",
    "$5 $10 $20", "$.99 and $.49", "$ 5 and $ 10", "$HOME and $PATH", "变量 $PATH、$HOME。",
  ]) {
    assert.equal(check(price, []).textContent, price);
    assert.equal(check(price + " and $x$", ["x"]).firstChild?.firstChild?.textContent, price + " and ");
  }
  check("价格$5，公式$x$。费用$5/月，换算为$2x$。$5和$y$。", ["x", "2x", "y"]);
  check("Price $5,$x$ or $5 + $y$. $5.00！$z$", ["x", "y", "z"]);
  check("费用 $5 $x$。**$5** ($y$)。单价 $5 × $n$。剩下 $5 $$x^2$$", ["x", "y", "n", "x^2"], 1);
  check("Price $5 [details](https://example.org) $x$", ["x"]);
  check("$5\n由 $0$ 翻转为 $1$，再算 \\(a^2+b^2\\)。", ["0", "1", "a^2+b^2"]);
  assert.equal(check("already \\$5，\\$10。", []).textContent, "already $5，$10。");
  check("标价 \\$5，值 $\\text{\\$5}$ 与 \\(\\$10\\)。", ["\\text{\\$5}", "\\$10"]);
  check("\\\\(literal\\\\) and \\\\$x$ and \\$y\\$", ["x"]);
});

test("soft breaks stay inside inline math and do not pair the words between formulas", () => {
  const sentence = check("$x +\ny$ and $z$", ["x +\ny", "z"]);
  assert.equal(sentence.querySelectorAll(".katex")[1].parentNode.previousSibling.textContent, " and ");
  check("题目 $\\frac{a + b}{\n2}$ 与 $c$。", ["\\frac{a + b}{\n2}", "c"]);
  check("当 $x > 0 $时，$f(x)$ 为正。", ["x > 0", "f(x)"]);
  check("值 $1+\\textbf{中文}$ 和 $2+\\mbox{物体，速度}$", ["1+\\textbf{中文}", "2+\\mbox{物体，速度}"]);
  check("单价 $5 and\n$10. 计算 $x$。", ["x"]);
  check("单价 $5\n$0$ 到 $1$", ["0", "1"]);
  check("$a\n\nb$ and $z$", ["z"]);
});

test("longer matching dollar fences keep the inline and standalone forms", () => {
  check("值 $$$x$$$ 和 $$$$y$$$$", ["x", "y"]);
  check("$$$\na=b\n$$$", ["a=b"], 1);
  check("$$$\na\n\nb\n$$$", ["a\n\nb"], 1);
});

test("math cannot join separate cells or rewrite literal code and automatic links", () => {
  const table = check("|名称|价位|\n|---|---|\n|甲|$$|\n|乙|$$|\n|丙|$x$|", ["x"]);
  assert.deepEqual(Array.from(table.querySelectorAll("td"), cell => cell.textContent).slice(0, 5), ["甲", "$$", "乙", "$$", "丙"]);
  const code = check(">     literal $$\n>     x\n>     $$", []);
  assert.equal(code.querySelector("pre code")?.textContent, "literal $$\nx\n$$\n");
  check("$\\text{https://example.org}$ 与 $\\text{a@example.org}$", ["\\text{https://example.org}", "\\text{a@example.org}"]);
  for (const url of ["https://example.org/a$$", "<https://example.org/a$$>"]) {
    const answer = check(url + "\n公式 $$x^2$$。", ["x^2"], 1);
    assert.equal(answer.querySelector("a")?.getAttribute("href"), "https://example.org/a$$");
  }
});

test("a table header cannot close an unfinished display from earlier prose", () => {
  for (const [before, cell, expected] of [
    ["说明 $$", "$$x$$", "x"],
    ["说明 \\[", "\\] 和 $$y$$", "y"],
  ]) {
    const body = check(before + "\n\n| " + cell + " | 说明 |\n|---|---|\n| $z$ | 值 |", [expected, "z"], 1);
    assert.equal(body.querySelector("table th .katex annotation")?.textContent, expected);
    assert.ok(body.querySelector("p")?.textContent?.includes("说明"));
  }
});

test("a display spanning soft breaks stays inside its link and emphasis", () => {
  const link = check("[解析 $$x +\ny$$](https://example.org) 和 $x$", ["x +\ny", "x"], 1);
  assert.equal(link.querySelector("a")?.getAttribute("href"), "https://example.org");
  assert.ok(link.querySelector("a .katex-display"));
  const strong = check("**公式 $$x +\ny$$**", ["x +\ny"], 1);
  assert.ok(strong.querySelector("strong .katex-display"));
});

test("code alone never requests the math renderer and mixed code stays verbatim", () => {
  for (const code of [
    "no formula here", "a single $ sign", "`$x$` in code", "``\\(0\\)``",
    ">     $x$", "https://example.org/$x$", "<https://example.org/$x$>",
    "```\n$x$\n```", "~~~\n\\[1\\]\n~~~", "    \\(x\\) $1$",
    "````md\n```\n$2$\n```\n````",
  ]) assert.equal(prepareMarkdownMath(code).ranges.size, 0, code);

  const body = check("``\\(x\\) $1$`` 和 $y$\n```math\n\\[a\\] $1$\n```\n$z$", ["y", "z"]);
  assert.deepEqual(Array.from(body.querySelectorAll("code"), node => node.textContent), ["\\(x\\) $1$", "\\[a\\] $1$\n"]);
  check("`$$` 加 $$x$$ 和 $$y$$", ["x", "y"], 2);
  check("```\n$$\n```\n$$x$$", ["x"], 1);
});

test("links, table cells, quotes and lists keep their own math boundaries", () => {
  const link = check("[cost $5](https://example.org)$x$ [a](https://example.org/$b)和$0$", ["x", "0"]);
  assert.equal(link.querySelector("a")?.textContent, "cost $5");
  assert.equal(link.querySelectorAll("a")[1]?.getAttribute("href"), "https://example.org/$b");
  const reference = check("[价格 $5][a]$x$\n\n[a]: https://example.org", ["x"]);
  assert.equal(reference.querySelector("a")?.textContent, "价格 $5");
  check("$\\sqrt[3](x)$ 和 \\[\\mathcal{F}[f](x)\\]", ["\\sqrt[3](x)", "\\mathcal{F}[f](x)"], 1);
  const table = check("|金额|式子|结果|\n|---|---|---|\n|$5|$x$|$$1$$|", ["x", "1"], 1);
  assert.equal(table.querySelector("td")?.textContent, "$5");
  assert.ok(table.querySelector("td .katex-display"));
  const list = check("- \\[x^2\\]\n- $$a+b$$\n\n> \\[\n> c + d\n> \\]", ["x^2", "a+b", "c + d"], 3);
  assert.equal(list.querySelectorAll("li .katex-display").length, 2);
  assert.ok(list.querySelector("blockquote .katex-display"));
});

test("displays retain their first line and blank lines, including at end of input", () => {
  check("$$\\sum_i x_i$$ 以及 \\[\\frac{1}{3}\\]", ["\\sum_i x_i", "\\frac{1}{3}"], 2);
  check("$$x\n+ y$$", ["x\n+ y"], 1);
  check("$$\nx\n\ny\n$$\n\n结论 $1$", ["x\n\ny", "1"], 1);
  check("\\[\n\\int_0^1 x\\,dx\n\n+ y\n\\]", ["\\int_0^1 x\\,dx\n\n+ y"], 1);
  check("$$\r\nx + y\r\n$$  ", ["x + y"], 1);
  const partial = check("已有 $x$\n$$\nx+1", ["x"]);
  assert.match(partial.textContent, /\$\$\s*x\+1/);
  check("$$\n    a+b\n\n    c+d\n$$。另有 $1$", ["a+b\n\n    c+d", "1"], 1);
  assert.equal(render("$\\frac{1$").querySelectorAll(".katex-error").length, 1);
});

test("a multiline display preserves its Markdown container and the paragraph after it", () => {
  const title = check("$$\nx+1\n$$。标题\n---\n后文", ["x+1"], 1);
  assert.equal(title.querySelector("h2")?.textContent, "。标题");
  assert.equal(title.querySelector("p")?.textContent, "后文");
  const introduced = check("结果 $$\nx+1\n$$。复核\n---", ["x+1"], 1);
  assert.equal(introduced.querySelector("h2")?.textContent, "。复核");
  assert.equal(introduced.querySelector("p")?.textContent, "结果");
  const link = check("$$\nx\n$$。看 [说明\n标题](https://example.org)", ["x"], 1);
  assert.equal(link.querySelector("a")?.getAttribute("href"), "https://example.org");
  const list = check("- 解得：\\[\n  x\n  - y\n  \\]", ["x\n- y"], 1);
  assert.ok(list.querySelector("li .katex-display"));
  const quote = check("> 代入 $$\n> a\n> + b\n> $$", ["a\n+ b"], 1);
  assert.ok(quote.querySelector("blockquote .katex-display"));
  check("解得：$$\n x\n> y\n$$因此 $$z$$。", ["x\n> y", "z"], 2);
  check("设 $$\n\\text{for $x$}\n\n+ y\n$$ 结束。", ["\\text{for $x$}\n\n+ y"], 1);
  check("说明\n$$\nx\n$$。文字\n".repeat(60), Array(60).fill("x"), 60);
});

test("continuation lines preserve the positions of later formulas, links and headings", () => {
  for (const newline of ["\n", "\r\n", "\r"]) {
    const list = check([
      "- 设 $$", "  x", "  - y", "  $$ 和 $k$",
      "- 设 \\[", "  z", "  + t", "  \\] 复验 $0$$1$",
    ].join(newline), ["x\n- y", "k", "z\n+ t", "0", "1"], 2);
    assert.equal(list.querySelectorAll("li .katex-display").length, 2);
  }
  const after = check("前置 $0$。公式 $$\na+b\n$$。标题\n---\n检查 $a$$b$，还有 \\(k\\)。",
    ["0", "a+b", "a", "b", "k"], 1);
  assert.equal(after.querySelector("h2")?.textContent, "。标题");
  const repeated = check("解得 $$\na\n\n+ b\n$$。参考 [链接](https://example.org/$ignored$) 与 $1$。\n再有 $$\nx\n\n+ y\n$$。结论 $x$。",
    ["a\n\n+ b", "1", "x\n\n+ y", "x"], 2);
  assert.equal(repeated.querySelector("a")?.getAttribute("href"), "https://example.org/$ignored$");
});

test("every display candidate keeps both delimiters after inserting continuation lines", () => {
  const source = "- 设 $$\n  x\n  + y\n  $$ 后 $$\n  f\n  + g\n  $$。";
  const { text, ranges } = prepareMarkdownMath(source);
  assert.notEqual(text, source);
  for (const [start, { end }] of ranges) {
    assert.equal(text.slice(start, start + 2), "$$");
    assert.equal(text.slice(end - 2, end), "$$");
  }
  check(source, ["x\n+ y", "f\n+ g"], 2);
});

test("dollars inside nested reference definitions stay in the URL", () => {
  const source = "[详见][费用]\n\n> [费用]: /price/$v$";
  assert.equal(prepareMarkdownMath(source).ranges.size, 0);
  assert.equal(check(source, []).querySelector("a")?.getAttribute("href"), "/price/$v$");
});

test("an incomplete display cannot consume later headings, complete displays or code", () => {
  check("$$\nx\n\n## 结论\n\n$y$\n\n$$\nz\n$$", ["y", "z"], 1);
  check("$$\nx\n\n$$y=2$$\n\n后续 $z$", ["y=2", "z"], 1);
  check("$$\nx\n\n$$y=2$$ 与 $w$", ["y=2", "w"], 1);
  check("$$\nx\n\n完整段落。\n\n$$\ny\n$$", ["y"], 1);
  check("$$\nx\n\n$$\n\n$$\ny\n$$", ["x", "y"], 2);
  const code = check("$$\nx+1\n\n~~~js\nconst price = \"$$\";\n\nfoo()\n~~~\n\n后续 $z$", ["z"]);
  assert.equal(code.querySelector("code")?.textContent, "const price = \"$$\";\n\nfoo()\n");
});
