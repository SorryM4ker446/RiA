import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement, Fragment, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import rehypeSanitize from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import remarkCjkFriendly from "remark-cjk-friendly";
import { splitMarkdownBlocks } from "@/components/chat/markdown-blocks";
import { longAnswer, longReport } from "../helpers/stream-load";

// The transcript's own inline rules: GitHub-flavoured, with CJK-friendly emphasis.
const remarkPlugins = [remarkGfm, remarkCjkFriendly];
const render = (text: string) => createElement(ReactMarkdown, { remarkPlugins, rehypePlugins: [rehypeSanitize] }, text);
// Whitespace text between block elements is not rendered by the transcript.
const html = (node: ReactElement) => renderToStaticMarkup(node).replace(/>\s+</g, "><").trim();
const whole = (text: string) => html(render(text));
const split = (text: string) => html(createElement(Fragment, null, ...splitMarkdownBlocks(text).map((block, key) => createElement(ReactMarkdown, { key, remarkPlugins, rehypePlugins: [rehypeSanitize] }, block))));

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
  "task lists": "- [ ] a\n\n- [x] b\n\ndone",
  "reference links": "[a][x] and [b]\n\n[x]: https://example.com\n[b]: https://example.org \"t\"",
  "footnotes": "claim[^1]\n\nmore\n\n[^1]: the note",
  "comment spanning blank lines": "<!-- c\n\n-->\n\ntext",
  "pre spanning blank lines": "<pre>\n\nx\n</pre>\n\ntext",
  "whitespace-only separator line": "a\n   \nb\n\t\nc",
  "carriage returns": "# h\r\n\r\npara\r\n\r\n- a\r\n\r\n- b\r\n",
  "emphasis and links": "**粗体** _斜体_ [链接](https://example.com) `代码`\n\n第二段 ~~删除~~ https://example.com",
  "bold closed after Chinese punctuation": "**总体判断：**项目工程化。\n\n**一句话。**下一句，**甲：**乙",
};

test("split markdown renders exactly like the whole text, including every partial stream", () => {
  for (const [name, text] of Object.entries(tricky)) {
    for (let end = 0; end <= text.length; end++) {
      const prefix = text.slice(0, end);
      assert.equal(split(prefix), whole(prefix), `${name}: prefix ${JSON.stringify(prefix)}`);
    }
  }
  for (const text of [longAnswer, longReport(6)]) {
    assert.equal(split(text), whole(text));
    for (let end = 0; end <= text.length; end += 13) assert.equal(split(text.slice(0, end)), whole(text.slice(0, end)));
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
