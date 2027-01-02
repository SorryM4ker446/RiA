"use client";
import { useLocale } from "@/lib/locale/client";

import { AlertCircle, Check, Copy } from "lucide-react";
import { createContext, memo, useCallback, useContext, useDeferredValue, useId, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import ReactMarkdown, { type Components, type Options } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkCjkFriendly from "remark-cjk-friendly/parseOnly";
type PluggableList = NonNullable<Options["rehypePlugins"]>;
import { cn } from "@/lib/utils/cn";
import { t, tf } from "@/lib/locale";
import { useTextCopy } from "./use-text-copy";
import { mayUseGfm, splitMarkdownBlocks, splitTableRows } from "@/lib/markdown/markdown-blocks";
import { rehypeStreamWords, type StreamTail } from "./stream-words";
import { wordBatch, wordFades, type WordArrival } from "./word-fades";
import { highlighter, mathPlugins, useLazy } from "./rich-content";
import { prepareMarkdownMath } from "@/lib/markdown/math-delimiters";
import { markdownSanitizer, remarkFootnoteIds } from "./markdown-sanitize";
import { TextSelection } from "./text-selection";
import { MermaidBlock } from "./mermaid-block";

type MarkdownMessageProps = {
  text: string;
  allowImages?: boolean;
};

const Writing = createContext(false);
const NotePrefix = createContext("");
const WordBatch = createContext<(() => ReturnType<typeof wordBatch>) | null>(null);

const MarkdownLink: NonNullable<Components["a"]> = ({ children, href, node, ...props }) => {
  const prefix = useContext(NotePrefix);
  const note = node?.properties.dataFootnoteRef !== undefined || node?.properties.dataFootnoteBackref !== undefined;
  if (note && href?.startsWith("#")) {
    const id = prefix + href.slice(1);
    return <a {...props} href={"#" + id} onClick={event => {
      event.preventDefault();
      const target = document.getElementById(id);
      if (!target || !event.currentTarget.closest(".markdown-message")?.contains(target)) return;
      if (target.tagName === "LI") target.tabIndex = -1;
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: "nearest" });
    }}>{children}</a>;
  }
  return <a href={href} rel="noreferrer" target="_blank" {...props}>{children}</a>;
};

const MarkdownSpan: NonNullable<Components["span"]> = ({ node, children, ...props }) => {
  const tail = node?.data?.streamTail;
  if (!tail || typeof children !== "string") return <span {...props}>{children}</span>;
  return <StreamWords tail={tail}>{children}</StreamWords>;
};

function StreamWords({ children, tail }: { children: string; tail: StreamTail }) {
  const batch = useContext(WordBatch);
  const run = useRef<HTMLSpanElement>(null);
  const fades = useRef<ReturnType<typeof wordFades> | null>(null);
  useLayoutEffect(() => {
    const node = run.current?.firstChild;
    if (!batch || node?.nodeType !== Node.TEXT_NODE) return;
    fades.current ??= wordFades();
    fades.current.update(node as Text, tail, batch());
  }, [batch, tail]);
  useLayoutEffect(() => {
    const words = fades.current;
    return () => words?.clear();
  }, []);
  return <span ref={run} data-block={tail.block}>{children}</span>;
}

const TableRows = createContext<React.ReactNode>(null);

function TableBody({ children }: { children?: React.ReactNode }) {
  const extra = useContext(TableRows);
  const body = useRef<HTMLTableSectionElement>(null);
  // A non-table continuation can put the rows back into one Markdown
  // document. Keep the scroll container, header and selection in place.
  return <tbody ref={body}>
    <TextSelection container={body}>
      <>{children}</>
      {extra}
    </TextSelection>
  </tbody>;
}

const components: Components = {
  tbody: TableBody,
  a: MarkdownLink,
  span: MarkdownSpan,
  pre: CodeBlock,
  table: ({ children }) => (
    <div className="markdown-table-wrap">
      <table>{children}</table>
    </div>
  ),
};

const rowComponents: Components = {
  ...components,
  table: ({ children }) => children,
  thead: () => null,
  tbody: ({ children }) => children,
};

function readCodeText(children: React.ReactNode): string {
  const collect = (node: React.ReactNode): string => {
    if (typeof node === "string") return node;
    if (typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(collect).join("");
    if (node && typeof node === "object" && "props" in node) {
      return collect((node as { props?: { children?: React.ReactNode } }).props?.children);
    }
    return "";
  };
  return collect(children);
}

/** The fence's language, from the code element's language-… class. */
function readLanguage(children: React.ReactNode): string | null {
  const code = (Array.isArray(children) ? children[0] : children) as { props?: { className?: unknown } } | null;
  const className = code && typeof code === "object" ? code.props?.className : undefined;
  const names = Array.isArray(className) ? className : typeof className === "string" ? className.split(/\s+/) : [];
  const language = names.map(String).find(name => name.startsWith("language-"))?.slice("language-".length);
  return language && language !== "math" ? language.toLowerCase() : null;
}

function CodeBlock({ children }: { children?: React.ReactNode }) {
  const writing = useContext(Writing);
  const pre = useRef<HTMLPreElement>(null);
  useLocale();
  const { state, copy } = useTextCopy();
  const code = readCodeText(children).replace(/\n$/, "");
  const language = readLanguage(children);
  // Long snippets can take a frame just to tokenize. Keep the source
  // available for reading and copying, then highlight once the block settles.
  const hljs = useLazy(highlighter, !!language && language !== "mermaid" && (!writing || code.length <= 4096));
  const highlighted = useMemo(() => {
    if (!hljs || !language || !hljs.getLanguage(language)) return null;
    try { return hljs.highlight(code, { language, ignoreIllegals: true }).value; } catch { return null; }
  }, [hljs, language, code]);
  const copyButton = (
    <button
      aria-label={state === "refused" ? t("chat.copyCodeRefused") : t("chat.copyCode")}
      aria-live="polite"
      className={cn("code-block-action", state === "refused" && "text-destructive")}
      onClick={() => void copy(code)}
      title={state === "refused" ? t("chat.copyCodeRefused") : undefined}
      type="button"
    >
      {state === "copied" ? <Check aria-hidden="true" className="copy-confirm-icon text-success" /> : state === "refused" ? <AlertCircle aria-hidden="true" /> : <Copy aria-hidden="true" />}
      <span>{state === "copied" ? t("chat.code.copied") : t("chat.code.copy")}</span>
    </button>
  );
  const source = (
    <TextSelection container={pre}>
      <pre ref={pre} tabIndex={0}>{highlighted !== null
        ? <code className={`hljs language-${language}`} dangerouslySetInnerHTML={{ __html: highlighted }} />
        : <code className={language ? `language-${language}` : undefined}>{code.replace(/\r\n?/g, "\n")}</code>}</pre>
    </TextSelection>
  );
  if (language === "mermaid") return <MermaidBlock code={code} writing={writing} copyButton={copyButton}>{source}</MermaidBlock>;
  return (
    <div className="code-block">
      <div className="code-block-head">
        <span className="code-block-lang">{language ?? t("chat.code.plain")}</span>
        {copyButton}
      </div>
      {source}
    </div>
  );
}

const imageElements = ["img"];

type BlockProps = Required<MarkdownMessageProps> & {
  index: number; writing: boolean; animate: boolean; offset: number; replayed: number;
};

// Show the header and first group immediately. A burst of new groups
// can then yield to input between GFM parses. Already mounted rows stay
// in place, including a selected cell in the group being appended to.
function TableGroup({ defer, ...props }: BlockProps & { defer: boolean }) {
  const ready = useDeferredValue(true, !defer);
  return ready ? <MarkdownContent {...props} rowsOnly /> : null;
}

const MarkdownBlock = memo(function MarkdownBlock(props: BlockProps) {
  const rows = splitTableRows(props.text);
  // Tables never have animated words. A new block, a replay boundary
  // or a motion change must not invalidate an otherwise stable group.
  const group = (text: string) => ({
    ...props, text, animate: false, offset: 0, replayed: 0, writing: props.writing && /[$\\]/.test(text),
  });
  const extra = rows?.rest.map((text, index) => <TableGroup {...group(text)} key={index} defer={props.writing} />);
  return <TableRows.Provider value={extra}>
    <MarkdownContent {...(rows ? group(rows.first) : props)} />
  </TableRows.Provider>;
});

const MarkdownContent = memo(function MarkdownContent({
  text, allowImages, index, writing, animate, offset, replayed, rowsOnly,
}: BlockProps & { rowsOnly?: boolean }) {
  const prefix = useContext(NotePrefix);
  const locale = useLocale();
  const prepared = useMemo(() => writing ? null : prepareMarkdownMath(text), [writing, text]);
  const math = useDeferredValue(useLazy(mathPlugins, Boolean(prepared?.ranges.size)));
  const remarkPlugins: PluggableList = mayUseGfm(text) ? [remarkGfm, remarkCjkFriendly] : [remarkCjkFriendly];
  if (math && prepared) remarkPlugins.push([math.remarkChatMath, prepared]);
  if (text.includes("[^") && text.includes("]:")) remarkPlugins.push(remarkFootnoteIds);
  // The sanitizer scopes generated IDs and ARIA references together. Let
  // it add the prefix once and use the same scope for the two directions.
  const rehypePlugins: PluggableList = [markdownSanitizer(prefix)];
  if (animate) rehypePlugins.push([rehypeStreamWords, { block: index, source: text, offset, replayed }]);
  const tags = rowsOnly ? rowComponents : components;
  return (
    <Writing.Provider value={writing}>
      <ReactMarkdown components={math ? { ...tags, code: math.MathCode } : tags} remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins}
        remarkRehypeOptions={{
          clobberPrefix: "",
          footnoteLabel: t("chat.footnotes", locale),
          footnoteBackLabel: (index, count) => tf("chat.backToReference", { number: (index + 1) + (count > 1 ? "-" + count : "") }, locale),
        }}
        disallowedElements={allowImages ? undefined : imageElements}>
        {math && prepared ? prepared.text : text}
      </ReactMarkdown>
    </Writing.Provider>
  );
});

const motionQuery = "(prefers-reduced-motion: reduce), (forced-colors: active)";
function subscribeMotion(update: () => void) {
  const media = window.matchMedia(motionQuery);
  media.addEventListener("change", update);
  return () => media.removeEventListener("change", update);
}
const motionEnabled = () => !window.matchMedia(motionQuery).matches
  && typeof CSS !== "undefined" && !!CSS.highlights && typeof Highlight === "function" && typeof StaticRange === "function";
const noMotion = () => false;
const inactive = () => () => {};

export const MarkdownMessage = memo(function MarkdownMessage({
  text, allowImages = true, streaming,
}: MarkdownMessageProps & { streaming?: { arrival: () => WordArrival; replayed: number } }) {
  const container = useRef<HTMLDivElement>(null);
  const prefix = "ria-note-" + useId() + "-";
  const replayed = streaming?.replayed ?? 0;
  const arriving = !!streaming && text.length > replayed;
  const motion = useSyncExternalStore(arriving ? subscribeMotion : inactive, arriving ? motionEnabled : noMotion, noMotion);
  const batch = useRef<ReturnType<typeof wordBatch> | null>(null);
  const currentBatch = useCallback(() => {
    return batch.current ??= wordBatch(streaming?.arrival() ?? { first: Infinity });
  }, [streaming]);
  // All child layout effects run before this one. Read the old source
  // only once per commit, even if a paragraph has many styled words.
  useLayoutEffect(() => { batch.current = null; });
  const blocks = splitMarkdownBlocks(text);
  // Show a short prefix immediately when many blocks arrive together.
  // React can yield between the remaining blocks without delaying ordinary
  // single-block updates. A finished or replayed reply always renders in full.
  const previousCount = useDeferredValue(blocks.length, arriving ? 0 : blocks.length);
  const visible = arriving && blocks.length > previousCount + 8 ? blocks.slice(0, previousCount + 8) : blocks;
  return (
    <div className="markdown-message" data-streaming={arriving || undefined} ref={container}>
      <TextSelection container={container}>
        <NotePrefix.Provider value={prefix}>
          <WordBatch.Provider value={currentBatch}>
            {visible.map((block, index) => {
              const writing = !!streaming && index === blocks.length - 1;
              const animate = writing && motion;
              return <MarkdownBlock key={index} text={block} allowImages={allowImages} index={index}
                writing={writing} animate={animate} offset={animate ? text.length - block.length : 0} replayed={animate ? replayed : 0} />;
            })}
          </WordBatch.Provider>
        </NotePrefix.Provider>
      </TextSelection>
    </div>
  );
});
