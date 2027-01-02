import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement, Fragment, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import rehypeSanitize from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import remarkCjkFriendly from "remark-cjk-friendly";
import { MarkdownMessage } from "@/components/chat/markdown-message";
import { mayUseGfm, splitMarkdownBlocks, splitTableRows } from "@/lib/markdown/markdown-blocks";
import { longAnswer, longReport } from "../helpers/stream-load";

// The transcript's own inline rules: GitHub-flavoured, with CJK-friendly emphasis.
const remarkPlugins = [remarkGfm, remarkCjkFriendly];
const render = (text: string) => createElement(ReactMarkdown, { remarkPlugins, rehypePlugins: [rehypeSanitize] }, text);
// Whitespace text between block elements is not rendered by the transcript.
const html = (node: ReactElement) => renderToStaticMarkup(node).replace(/>\s+</g, "><").trim();
const whole = (text: string) => html(render(text));
const split = (text: string) => html(createElement(Fragment, null, ...splitMarkdownBlocks(text).map((block, key) =>
  createElement(ReactMarkdown, { key, remarkPlugins: mayUseGfm(block) ? remarkPlugins : [remarkCjkFriendly],
    rehypePlugins: [rehypeSanitize] }, block))));

test("groups of stable table rows render as one GFM table even when the last row is unfinished", () => {
  const message = (text: string) => renderToStaticMarkup(createElement(MarkdownMessage, { text }));
  for (const eol of ["\n", "\r", "\r\n"]) {
    const header = ["| 名称 | amount | 备注 |", "| :-- | --: | :-: |", ""].join(eol);
    const rows = Array.from({ length: 66 }, (_, n) => [
      "| `a\\|b` | $3 | 标记 **清晰** |", "| ~~旧~~ | 7 | [link](https://example.org) | 123 |", "| 省略", "| 词语😀 | a\\|b | $x$ |",
    ][n % 4]);
    for (const count of [32, 33, 63, 64, 65]) {
      const text = header + rows.slice(0, count - 1).concat(count % 2 ? "|" : "| pending **").join(eol);
      const groups = splitTableRows(text);
      assert.equal(groups?.rest.length ?? 0, Math.floor((count - 1) / 32));
      if (groups) {
        assert.equal(groups.first + groups.rest.map(group => group.slice(header.length)).join(""), text);
        assert.equal(splitTableRows(text + "更多")?.first, groups.first);
      }
      // One space of leading indentation preserves GFM and forces a single parse.
      assert.equal(splitTableRows(" " + text), undefined);
      const actual = message(text);
      assert.equal(actual, message(" " + text));
      assert.equal(actual.match(/<table>/g)?.length, 1);
      assert.equal(actual.match(/<tr>/g)?.length, count + 1);
    }
  }
});

test("only independent rows under a single GFM header are reused", () => {
  const header = "| a | b |\n| -- | -- |\n";
  const body = "| [read][ref] | value |\n".repeat(66);
  const table = header + body;
  assert.equal(splitTableRows(table + " \t\n")?.rest.length, 2);
  for (const suffix of ["# title", "continued", "\u00a0", "\n[ref]: https://example.org", "\n| next |", "    code"]) {
    assert.equal(splitTableRows(table + suffix), undefined);
  }
  assert.equal(splitTableRows("| a | b |\n| no | rule |\n" + body), undefined);
  assert.equal(splitTableRows("|" + "x".repeat(1024) + "| b |\n| -- | -- |\n" + body), undefined);
  const linked = renderToStaticMarkup(createElement(MarkdownMessage, { text: table + "\n[ref]: https://example.org" }));
  assert.equal(linked.match(/href="https:\/\/example.org"/g)?.length, 66);
});

const tricky: Record<string, string> = {
  "fence holding blank lines and a shorter fence": "intro\n\n````md\n```js\n\nconst a = 1;\n```\n\nstill code\n````\n\nafter",
  "tilde fence with an indented close": "~~~\n\nx\n   ~~~\n\nafter",
  "deeply indented fence text does not close": "```\na\n\n    ```\n\nstill code\n```\n\nafter",
  "backtick line with backticks in its info is inline code": "```inline``` text\n\nnext",
  "loose list with continuation": "- a\n\n- b\n\n  continued\n\nparagraph",
  "ordered lists with gaps": "1. a\n\n2. b\n\n10) c\n\nend",
  "list item holding a fence with blank lines": "- item\n\n  ```\n  code\n\n  more\n  ```\n\nafter",
  "indented code across blank lines": "para\n\n    code\n\n    more\n\nnext",
  "tab indented code": "para\n\n\tcode\n\n\tmore\n\nnext",
  "block quotes": "> a\n>\n> b\n\n> c\nlazy\n\nd",
  "headings, rules and tables": "Title\n===\n\ntext\n\n---\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n* * *\n\n- x\n\n***\n\nend",
  "literal autolinks": "user+tag@example.org, WWW.example.com example&#64;example.org and www\\.example.org",
  "one-column table": "left\n:---\nentry\n\nright\n---:\n1",
  "multiline checkboxes": "- [X] done\n- [\n  ] next\n- [\t] tab",
  "ordinary punctuation": "Status [3]: 1 < 2, at 18:45. See [more](#section).",
  "escaped schemes and entities": "http\\://example.org and http&colon;//example.org",
  "tilde strikethrough": "x ~a~ and ~~b~~.",
  "task lists": "- [ ] a\n\n- [x] b\n\ndone",
  "reference links": "[a][x] and [b]\n\n[x]: https://example.com\n[b]: https://example.org \"t\"",
  "footnotes": "claim[^1]\n\nmore\n\n[^1]: the note",
  "comment spanning blank lines": "<!-- c\n\n-->\n\ntext",
  "pre spanning blank lines": "<pre>\n\nx\n</pre>\n\ntext",
  "whitespace-only separator line": "a\n   \nb\n\t\nc",
  "carriage returns": "# h\r\n\r\npara\r\n\r\n- a\r\n\r\n- b\r\n",
  "CRLF backtick fence": "intro\r\n\r\n```ts\r\nfirst()\r\n\r\nsecond()\r\n```\r\n\r\nafter",
  "CRLF tilde fence in a list": "- item\r\n\r\n  ~~~js\r\n  a()\r\n\r\n  b()\r\n  ~~~\r\n\r\nend",
  "four columns never close a fence": "  ~~~\nfirst\n    ~~~\n\nsecond\n\t~~~\n\nthird\n~~~\n\nafter",
  "nested fence followed by root fence": "- item\n\n  ~~~\n  nested\n  ~~~\n\n~~~js\nx\n\ny\n~~~\n\nafter",
  "outdent from a list into a new fence": "- item\n\n  ~~~\n  nested\n\n~~~\nfirst\n\nsecond\n~~~",
  "tab indented code with a fence": "\t~~~js\n\n~~~\nfirst\n\nsecond\n~~~\n\nafter",
  "mixed line endings": "intro\r\r~~~\rfirst\n\nsecond\r~~~\n\nafter",
  "reference definition in a quote": "intro\n\n[test][ref]\n\n> [ref]: https://example.com",
  "reference definition in a list": "[test][ref]\n\nnext\n\n- [ref]: /target",
  "reference with a multiline label": "[a b]\n\n[a\nb]: /target",
  "definition before use": "[x]: /target\n\nfirst\n\n[x]",
  "emphasis and links": "**粗体** _斜体_ [链接](https://example.com) `代码`\n\n第二段 ~~删除~~ https://example.com",
  "bold closed after Chinese punctuation": "**总体判断：**项目工程化。\n\n**一句话。**下一句，**甲：**乙",
};

test("split markdown renders exactly like the whole text, including every partial stream", () => {
  for (const [name, text] of Object.entries(tricky)) {
    for (let end = 0; end <= text.length; end++) {
      const prefix = text.slice(0, end);
      assert.equal(splitMarkdownBlocks(prefix).join("\n"), prefix, name);
      assert.equal(split(prefix), whole(prefix), `${name}: prefix ${JSON.stringify(prefix)}`);
    }
  }
  for (const text of [longAnswer, longReport(6)]) {
    assert.equal(split(text), whole(text));
    for (let end = 0; end <= text.length; end += 13) assert.equal(split(text.slice(0, end)), whole(text.slice(0, end)));
  }
});

test("long plain paragraphs do not need GFM until extension syntax arrives", () => {
  const plain = "Data [1]: 0 < 5 at 12:00. " + "x ".repeat(70_000).trimEnd();
  assert.equal(mayUseGfm(plain), false);
  assert.equal(split(plain), whole(plain));
  const email = plain + "@example.com";
  assert.equal(split(email), whole(email));
  assert.match(split(email), /mailto:x@example.com/);
});

test("code examples and late references keep unrelated completed blocks intact", () => {
  const before = Array.from({ length: 72 }, (_, i) => `Paragraph ${i}\n`);
  for (const code of [
    "~~~js\nconst re = /[^a]/;\n~~~",
    "````md\n[^1]: note\n\n[x]: /target\n<!-- example -->\n````",
    "The expression is `/[^a]/`.",
  ]) {
    const source = [...before, code + "\n", "after"].join("\n");
    assert.deepEqual(splitMarkdownBlocks(source), [...before, code + "\n", "after"]);
  }
  for (const suffix of [tricky["footnotes"], tricky["reference links"], tricky["comment spanning blank lines"]]) {
    assert.deepEqual(splitMarkdownBlocks([...before, suffix].join("\n")), [...before, suffix]);
  }
});

test("long replies are split into many blocks and document-wide syntax is kept whole", () => {
  assert.ok(splitMarkdownBlocks(longReport(20)).length >= 80);
  assert.ok(splitMarkdownBlocks(longAnswer).length >= 40);
  for (const name of ["reference links", "footnotes", "comment spanning blank lines", "pre spanning blank lines"]) {
    assert.deepEqual(splitMarkdownBlocks(tricky[name]), [tricky[name]], name);
  }
  // Finished blocks keep identical text while the reply grows, so their parsed trees are reused.
  const report = longReport(4);
  const early = splitMarkdownBlocks(report.slice(0, report.length / 2));
  const later = splitMarkdownBlocks(report);
  assert.deepEqual(later.slice(0, early.length - 1), early.slice(0, -1));
  assert.equal(splitMarkdownBlocks(report).join("\n"), report);
});

test("blank lines inside a display never finish the streaming math block", () => {
  for (const display of ["$$\nx\n\n+ y\n$$", "\\[\r\nx\r\n\r\ny\r\n\\]", "$$x\n\n+ y$$"]) {
    const before = "价格 $5\n\n";
    for (let i = 1; i <= display.length; i++) {
      const prefix = display.slice(0, i);
      assert.equal(splitMarkdownBlocks(before + prefix).at(-1), prefix);
    }
    assert.deepEqual(splitMarkdownBlocks(before + display + "\n\nnext"), ["价格 $5\n", display + "\n", "next"]);
  }
});

test("display delimiters respect inline examples and later fenced blocks", () => {
  const code = '~~~ts\nconst p = "$$"\n\nconsole.log(p)\n~~~';
  for (const before of ["- $$\n  x\n  $$", "解得：\\[\n x\n - y\n\\]", "$$\nx+1", "先 $x$$y$，后", "`$$`", "\\$\\$"]) {
    assert.deepEqual(splitMarkdownBlocks(before + "\n\n" + code + "\n\n后文"), [before + "\n", code + "\n", "后文"]);
  }
  for (const adjacent of ["公式 $0$$1$。", "金额 $5，$$x$$。", "[地址](https://example.com/$$) 与 $x$", "https://example.org/a$$", ">     literal $$", "|名称|价位|\n|---|---|\n|甲|$$|"]) {
    assert.deepEqual(splitMarkdownBlocks(adjacent + "\n\n段落\n\n后文"), [adjacent + "\n", "段落\n", "后文"]);
  }
});
