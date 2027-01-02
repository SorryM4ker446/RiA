import katex from "katex";
import type { Components } from "react-markdown";

// Only the math tokenizer can add these classes through the sanitizer.
// Keep the MathML and visual output together without reparsing KaTeX's
// markup into an AST and then building a React component for each glyph.
export const MathCode: NonNullable<Components["code"]> = ({ node: _node, className, children, ...props }) => {
  if ((className !== "math-inline" && className !== "math-display") || typeof children !== "string") {
    return <code className={className} {...props}>{children}</code>;
  }
  let html;
  try {
    html = katex.renderToString(children.replace(/\r\n?/g, "\n"), {
      displayMode: className === "math-display", trust: false, throwOnError: false,
    });
  } catch {
    // KaTeX handles parse errors itself. Keep the source readable even if
    // the renderer fails on a deeply nested expression.
    return <span className="katex-error">{children}</span>;
  }
  return <span data-chat-math="" className="contents" dangerouslySetInnerHTML={{ __html: html }} />;
};
