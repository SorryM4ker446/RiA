import { addAbortListener } from "node:events";
import { XMLSerializer, type Element } from "@xmldom/xmldom";
import type { SharpConstructor } from "sharp";
import { t } from "@/lib/locale";
import { MEDIA_LIMITS } from "@/lib/media/limits-constants";
import { ApiError, failComponentLoad } from "@/lib/server/api-error";
import { decodeProjectText } from "./text";
import { createSvgStyleFilter } from "./svg-styles";
import { parseFileXml } from "./xml";

const namespace = "http://www.w3.org/2000/svg";
const elements = new Set([
  "svg", "style", "g", "title", "desc", "defs", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon",
  "text", "tspan", "linearGradient", "radialGradient", "stop", "clipPath",
]);
const attributes = new Set([
  "id", "class", "version", "viewBox", "preserveAspectRatio", "transform", "width", "height", "x", "y", "dx", "dy", "x1", "x2", "y1", "y2",
  "cx", "cy", "r", "rx", "ry", "fx", "fy", "fr", "d", "points", "pathLength", "display", "visibility", "color",
  "fill", "fill-opacity", "fill-rule", "stroke", "stroke-width", "stroke-opacity", "stroke-linecap", "stroke-linejoin",
  "stroke-miterlimit", "stroke-dasharray", "stroke-dashoffset", "opacity", "vector-effect", "clip-path", "clip-rule", "clipPathUnits",
  "gradientUnits", "gradientTransform", "spreadMethod", "offset", "stop-color", "stop-opacity",
  "font-family", "font-size", "font-weight", "font-style", "text-anchor", "dominant-baseline", "letter-spacing",
]);

const unsupported = () => new ApiError({ code: "UNSUPPORTED_MEDIA_TYPE", message: t("server.localContent.unsupportedSvg") });
const oversized = () => new ApiError({ code: "PAYLOAD_TOO_LARGE", message: t("server.localContent.imageTooLarge") });
export const isSvgPath = (filename: string) => /\.svg$/i.test(filename);

function staticSvg(original: Buffer) {
  try {
    const document = parseFileXml(decodeProjectText(original).text);
    const root = document.documentElement;
    if (!root || root.localName !== "svg" || root.namespaceURI !== namespace) throw unsupported();
    if (Array.from(document.childNodes).some(node => node.nodeType === 7 && node.nodeName !== "xml")) throw unsupported();
    const pending: { element: Element; depth: number }[] = [{ element: root, depth: 0 }];
    const filterStyle = createSvgStyleFilter();
    let count = 0;
    let hasText = false;
    while (pending.length) {
      const { element, depth } = pending.pop()!;
      if (++count > 2000 || depth > 64 || element.namespaceURI !== namespace || !elements.has(element.localName ?? "")) throw unsupported();
      if (element.localName === "text") hasText = true;
      const sheet = element.localName === "style";
      if (sheet) {
        // Reject markup inside a sheet. Check the decoded XML, including CDATA.
        if (Array.from(element.childNodes).some(node => node.nodeType !== 3 && node.nodeType !== 4)) throw unsupported();
        const css = filterStyle(element.textContent ?? "", false);
        if (css === null) throw unsupported();
        element.textContent = css;
      }
      for (let index = 0; index < element.attributes.length; index++) {
        const attr = element.attributes.item(index)!;
        const value = attr.value ?? "";
        if ((attr.name === "xmlns" && value === namespace) || (attr.name === "xmlns:xlink" && value === "http://www.w3.org/1999/xlink")) continue;
        if (sheet) {
          if (attr.name === "type" && value === "text/css") continue;
          throw unsupported();
        }
        if (attr.name === "style") {
          const css = filterStyle(value, true);
          if (css === null) throw unsupported();
          element.setAttribute("style", css);
          continue;
        }
        if (attr.name === "xml:space" && ["default", "preserve"].includes(value)) continue;
        if (attr.namespaceURI || !attributes.has(attr.name) || /\\|\/\*/.test(value)) throw unsupported();
        if (/url\s*\(/i.test(value) && !/^url\(\s*#[\w.-]+\s*\)$/i.test(value)) throw unsupported();
      }
      for (let child = element.firstChild; child; child = child.nextSibling) {
        if (child.nodeType === 1) pending.push({ element: child as Element, depth: depth + 1 });
        else if (child.nodeType !== 3 && child.nodeType !== 4 && child.nodeType !== 8) throw unsupported();
      }
    }
    return { bytes: Buffer.from(new XMLSerializer().serializeToString(root)), hasText };
  } catch { throw unsupported(); }
}

let fontsReady: Promise<void> | undefined;

function prepareSvgFonts(sharp: SharpConstructor, signal?: AbortSignal) {
  // Measuring a fixed glyph builds the system font index before any user SVG
  // starts its timed render. A cancelled reader can leave the shared scan running.
  const ready = fontsReady ??= sharp({ text: { text: "M" } }).metadata().then(() => undefined, () => {
    fontsReady = undefined;
    failComponentLoad();
  });
  if (!signal) return ready;
  return new Promise<void>((resolve, reject) => {
    const listener = addAbortListener(signal, () => reject(signal.reason));
    void ready.then(resolve, reject).finally(() => listener[Symbol.dispose]());
  });
}

export async function renderWorkspaceSvg(original: Buffer, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (original.length > 512 * 1024) throw oversized();
  const { bytes, hasText } = staticSvg(original);
  const { default: sharp } = await import("sharp").catch(failComponentLoad);
  signal?.throwIfAborted();
  if (hasText) {
    await prepareSvgFonts(sharp, signal);
    signal?.throwIfAborted();
  }
  const svg = sharp(bytes, { failOn: "warning", limitInputPixels: 16_000_000 });
  const result = await svg.resize({ width: 2048, height: 2048, fit: "inside", withoutEnlargement: true })
    .timeout({ seconds: 5 }).png().toBuffer({ resolveWithObject: true }).catch(error => {
      if (error instanceof Error && /pixel limit/i.test(error.message)) throw oversized();
      throw unsupported();
    });
  signal?.throwIfAborted();
  if (result.data.length > MEDIA_LIMITS.attachmentBytes) throw oversized();
  return { bytes: result.data, width: result.info.width, height: result.info.height, mediaType: "image/png" as const, frame: "still" as const };
}
