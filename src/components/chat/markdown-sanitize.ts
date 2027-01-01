import type { Options } from "react-markdown";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";

// The sanitizer uses the first rule for a property. Keep code highlighting,
// but reserve math classes for parsed formulas. A fenced example labelled
// "math" must remain copyable code even beside a formula in the same block.
export const sanitize: NonNullable<Options["rehypePlugins"]>[number] = [rehypeSanitize, {
  ...defaultSchema,
  attributes: { ...defaultSchema.attributes, code: [["className", /^language-(?!math$)./, "math-inline", "math-display"]] },
}];
