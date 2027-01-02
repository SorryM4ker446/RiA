import { content } from "micromark-core-commonmark";
import { markdownLineEnding, markdownSpace } from "micromark-util-character";
import type { Construct, State } from "micromark-util-types";
import type {} from "remark-parse";
import type { Processor } from "unified";
import type { Formula } from "@/lib/markdown/math-delimiters";

declare module "micromark-util-types" {
  interface TokenTypeMap {
    chatMath: "chatMath";
    chatMathLine: "chatMathLine";
  }
}

type Options = { text: string; ranges: ReadonlyMap<number, Formula> };

/**
 * Only accept a formula at a Markdown text or flow boundary. In particular,
 * delimiters in code, URL destinations and escaped punctuation stay literal.
 * Flow formulas can contain blank lines. Displays surrounded by text are
 * consumed in place, preserving the enclosing list, quote or table cell.
 */
export function remarkChatMath(this: Processor, { text, ranges }: Options) {
  function construct(flow: boolean): Construct {
    return {
      concrete: flow,
      tokenize(effects, ok, nok) {
        const start = this.now().offset;
        const formula = ranges.get(start);
        if (!formula || (flow && !formula.display)) return nok;
        const end = formula.end;
        if (flow && !/[\r\n]/.test(text.slice(start, end)) && !/^[ \t]*(?:[\r\n]|$)/.test(text.slice(end))) return nok;

        // Micromark rejoins container prefixes at line boundaries. Give it a
        // separate token per line, including the last line at end of input.
        const consume: State = code => {
          if (code === null) return nok(code);
          effects.consume(code);
          if (markdownLineEnding(code)) {
            effects.exit("chatMathLine");
            return line;
          }
          return after;
        };
        const line: State = code => {
          effects.enter("chatMathLine");
          return consume(code);
        };
        const after: State = code => {
          if (this.now().offset < end || (flow && markdownSpace(code))) return consume(code);
          effects.exit("chatMathLine");
          effects.exit("chatMath");
          // Let Markdown own the full continuation, including links that
          // span lines and paragraphs that become Setext headings.
          // A paragraph interruption probe only needs the match. Following
          // the suffix there would reparse every subsequent paragraph.
          if (flow && !this.interrupt && code !== null && !markdownLineEnding(code)) return effects.attempt(content, ok, nok)(code);
          return ok(code);
        };
        return code => {
          effects.enter("chatMath");
          return line(code);
        };
      },
    };
  }

  const data = this.data();
  const flow = construct(true), inline = construct(false);
  (data.micromarkExtensions ??= []).push({
    flow: { 36: flow, 92: flow },
    text: { 36: inline, 92: inline },
  });
  (data.fromMarkdownExtensions ??= []).push({
    enter: {
      chatMath(token) {
        const raw = this.sliceSerialize(token).trimEnd();
        const { display } = ranges.get(token.start.offset)!;
        const width = raw.startsWith("\\") ? 2 : /^\$+/.exec(raw)![0].length;
        const value = raw.slice(width, -width).trim();
        this.enter({
          type: "inlineCode", value,
          data: {
            hProperties: { className: [display ? "math-display" : "math-inline"] },
            hChildren: [{ type: "text", value }],
          },
        }, token);
      },
    },
    exit: { chatMath(token) { this.exit(token); } },
  });
}
