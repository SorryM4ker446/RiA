import { writeToClipboard } from "@/lib/clipboard";
import type { MessageKey } from "@/lib/locale/zh-CN";
import { IMAGE_MEDIA_TYPES, MEDIA_LIMITS } from "@/lib/media/limits";

const ignoredContent = "[data-chat-copy-ignore], .markdown-message[hidden], .answer-fold-toggle, .code-block-head, .chat-picture-actions";
const imageType = (type: string) => (IMAGE_MEDIA_TYPES as readonly string[]).includes(type);

function formulaAt(node: Node) {
  const element = node instanceof Element ? node : node.parentElement;
  return element?.closest(".katex-display") ?? element?.closest(".katex");
}

// Only the two ends can cut a formula. Compare the actual selection with its
// visible text, since the hidden MathML also contains the *entire* equation.
function partialFormula(range: Range, formula: Element) {
  const visible = formula.querySelector(".katex-html");
  if (!visible) return;
  const selected = range.cloneRange();
  const last = visible.childNodes.length;
  const start = range.comparePoint(visible, 0), end = range.comparePoint(visible, last);
  if (start > 0 || end < 0) return "";
  if (start === 0) selected.setStart(visible, 0);
  if (end === 0) selected.setEnd(visible, last);
  const text = selected.toString();
  return text === visible.textContent ? undefined : text;
}

function selectionFragment(range: Range) {
  // Clone whole wrappers even for a drag between individual glyphs. Never
  // move the user's selection, and substitute only the selected glyphs at a cut.
  const first = formulaAt(range.startContainer);
  const last = formulaAt(range.endContainer);
  const copy = range.cloneRange();
  if (first) copy.setStartBefore(first);
  if (last) copy.setEndAfter(last);
  const fragment = copy.cloneContents();
  const formulas = fragment.querySelectorAll(".katex");
  formulas.forEach((formula, index) => {
    const source = formula.querySelector('.katex-mathml annotation[encoding="application/x-tex"]')?.textContent;
    if (source == null) return;
    const boundary = (index === 0 && first) || (index === formulas.length - 1 && last);
    const partial = boundary ? partialFormula(range, boundary) : undefined;
    const display = formula.closest(".katex-display");
    const delimiter = display ? "$$" : "$";
    formula.replaceWith(partial ?? delimiter + source + delimiter);
  });
  return { fragment, hasFormula: formulas.length > 0 };
}

export function capturedSelection(selection: Selection, range: Range, body: HTMLElement) {
  const content = document.createElement("template");
  let hasFormula = false;
  function append(part: Range) {
    const result = selectionFragment(part);
    hasFormula ||= result.hasFormula;
    content.content.append(result.fragment);
  }
  const withinBody = body.contains(range.commonAncestorContainer);
  if (withinBody) append(range);
  else {
    // A drag can span several messages, or start outside the transcript. Copy
    // the selected body fragments in order and leave the surrounding UI out.
    const bodies = body.closest(".chat-transcript")?.querySelectorAll("[data-chat-copy-body]") ?? [body];
    for (const selected of bodies) {
      if (!range.intersectsNode(selected)) continue;
      const part = range.cloneRange();
      if (!selected.contains(part.startContainer)) part.setStart(selected, 0);
      if (!selected.contains(part.endContainer)) part.setEnd(selected, selected.childNodes.length);
      if (part.collapsed) continue;
      if (content.content.childNodes.length) content.content.append(document.createElement("br"));
      append(part);
    }
  }
  const hasControls = content.content.querySelector(ignoredContent) !== null;
  content.content.querySelectorAll(ignoredContent).forEach(node => node.remove());
  // The animated text and KaTeX hosts are presentation only. Keep the
  // substituted TeX adjacent to its prose in the rich clipboard as well.
  for (const wrapper of content.content.querySelectorAll("button, span[data-block], span[data-chat-math]")) {
    wrapper.replaceWith(...wrapper.childNodes);
  }

  // Preserve rendered line breaks. When a selection spans controls, omit their
  // text and derive the breaks from the remaining prose and code structure.
  const plain = withinBody && !hasControls && !hasFormula ? selection.toString() : proseText(content.content).replace(/^\n+|\n+$/g, "");
  return { content, plain, hasFormula, hasImages: content.content.querySelector("img") !== null };
}

function proseText(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
  if (node instanceof HTMLBRElement) return "\n";
  if (node instanceof HTMLElement && node.matches("pre")) return `\n${node.textContent}\n`;
  // cloneContents omits the row itself when a selection stays in that row.
  if (node instanceof HTMLTableRowElement || (node instanceof DocumentFragment && node.firstChild instanceof HTMLTableCellElement)) {
    return Array.from(node.children, cell => proseText(cell).replace(/\n+$/, "")).join("\t") + "\n";
  }
  const text = Array.from(node.childNodes, proseText).join("");
  if (node instanceof HTMLElement && node.matches(".katex-display") && !node.closest("td, th")) return `\n${text}\n`;
  return node instanceof HTMLElement && node.matches("p, li, blockquote, h1, h2, h3, h4, h5, h6") ? `${text}\n` : text;
}

function dataUrl(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

async function clipboardHtml(template: HTMLTemplateElement) {
  for (const image of template.content.querySelectorAll("img")) {
    const source = new URL(image.getAttribute("src") ?? "", location.href);
    // The viewer's sizing hints belong to its layout. Rich-text editors use
    // the clipboard image's own proportions.
    for (const attribute of ["srcset", "sizes", "width", "height", "loading"]) image.removeAttribute(attribute);
    if (source.protocol === "data:") continue;
    if (source.origin !== location.origin && source.protocol === "https:") {
      // An external Markdown image can be referenced by an HTML editor even
      // if its server does not allow this page to read the bytes.
      image.src = source.href;
      continue;
    }
    const response = await fetch(source);
    const blob = await response.blob();
    if (!response.ok || !imageType(blob.type)) throw new Error("Image unavailable");
    image.src = await dataUrl(blob);
  }
  return new Blob([template.innerHTML], { type: "text/html" });
}

export async function copyChatSelection(selection: ReturnType<typeof capturedSelection>) {
  if (!selection.hasImages) {
    // A selection can intentionally consist of spaces or a newline.
    if (selection.plain.trim()) return (await writeToClipboard(selection.plain)) === "copied";
    await navigator.clipboard.writeText(selection.plain);
    return true;
  }
  await navigator.clipboard.write([new ClipboardItem({
    "text/plain": new Blob([selection.plain], { type: "text/plain" }),
    "text/html": clipboardHtml(selection.content),
  })]);
  return true;
}

export async function copyChatImage(image: HTMLImageElement) {
  const png = async () => {
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Image unavailable");
    context.drawImage(image, 0, 0);
    return new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("Image unavailable")), "image/png");
    });
  };
  await navigator.clipboard.write([new ClipboardItem({ "image/png": png() })]);
  return true;
}

function decodeClipboardImage(encoded: string) {
  // Electron supports direct decoding. Older browsers can fill a single
  // allocation without building an array of characters for every byte.
  const bytes = Uint8Array as typeof Uint8Array & { fromBase64?(input: string): Uint8Array<ArrayBuffer> };
  if (bytes.fromBase64) return bytes.fromBase64(encoded);
  const binary = atob(encoded);
  const decoded = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) decoded[i] = binary.charCodeAt(i);
  return decoded;
}

/** Extract embedded images only. Pasting HTML never downloads or inserts markup. */
export function embeddedClipboardImages(html: string): { files: File[] } | { error: MessageKey } {
  if (!html) return { files: [] };
  if (html.length > Math.ceil(MEDIA_LIMITS.totalAttachmentBytes * 4 / 3) + 1024 * 1024) {
    return /data:image\/(?:png|jpeg|webp|gif);base64,/i.test(html) ? { error: "lib.media.totalAttachmentSize" } : { files: [] };
  }
  // Skip DOM construction for formatted prose. HTML also treats <image> as <img>.
  if (!/<(?:img|image)\b/i.test(html)) return { files: [] };
  const template = document.createElement("template");
  template.innerHTML = html;
  const files: File[] = [];
  let totalBytes = 0;
  for (const image of template.content.querySelectorAll("img")) {
    const value = /^data:(image\/(png|jpeg|webp|gif));base64,([a-z\d+/]+={0,2})$/i.exec(image.getAttribute("src") ?? "");
    if (!value) continue;
    const [, type, extension, encoded] = value;
    if (encoded.length > Math.ceil(MEDIA_LIMITS.attachmentBytes / 3) * 4) return { error: "lib.media.attachmentSize" };
    let bytes: Uint8Array<ArrayBuffer>;
    try { bytes = decodeClipboardImage(encoded); } catch { continue; }
    totalBytes += bytes.byteLength;
    if (files.length === MEDIA_LIMITS.attachmentCount) return { error: "lib.media.tooManyAttachments" };
    if (bytes.byteLength > MEDIA_LIMITS.attachmentBytes) return { error: "lib.media.attachmentSize" };
    if (totalBytes > MEDIA_LIMITS.totalAttachmentBytes) return { error: "lib.media.totalAttachmentSize" };
    files.push(new File([bytes], `clipboard-${files.length + 1}.${extension.toLowerCase()}`, { type: type.toLowerCase() }));
  }
  return { files };
}
