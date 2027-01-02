import type { Nodes, Root } from "mdast";
import type { Options } from "react-markdown";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";

// GFM appends "-2" for a second reference, which can also be part of
// another label. URI escaping can merge distinct labels too. Use numeric
// identifiers only in the render tree, before GFM generates both links.
export function remarkFootnoteIds() {
  return (tree: Root) => {
    const ids = new Map<string, string>();
    function visit(node: Nodes) {
      if (node.type === "footnoteReference" || node.type === "footnoteDefinition") {
        const label = node.identifier.toUpperCase();
        const id = ids.get(label) ?? String(ids.size + 1);
        ids.set(label, id);
        node.identifier = id;
      }
      if ("children" in node) node.children.forEach(visit);
    }
    visit(tree);
  };
}

// The sanitizer uses the first rule for a property. Keep code highlighting,
// but reserve math classes for parsed formulas. A fenced example labelled
// "math" must remain copyable code even beside a formula in the same block.
export function markdownSanitizer(clobberPrefix = "user-content-"): NonNullable<Options["rehypePlugins"]>[number] {
  return [rehypeSanitize, {
    ...defaultSchema,
    clobberPrefix,
    attributes: { ...defaultSchema.attributes, code: [["className", /^language-(?!math$)./, "math-inline", "math-display"]] },
  }];
}

export const sanitize = markdownSanitizer();
