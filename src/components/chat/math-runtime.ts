// Loaded only when an answer holds a formula: the parser, the renderer and KaTeX's fonts and styles.
import "katex/dist/katex.min.css";
import { remarkChatMath } from "./remark-chat-math";
import { MathCode } from "./math-code";

export const mathRuntime = { remarkChatMath, MathCode };
