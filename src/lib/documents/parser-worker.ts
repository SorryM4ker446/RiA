import { t } from "@/lib/locale";
import { serializeWordDocument } from "./word-structure";

/**
 * User-facing copy for the parser worker.
 *
 * The worker runs as an `eval`'d string with an isolated environment, so it cannot
 * import this module. The parent resolves the strings and hands them over with
 * the job, which keeps the worker free of any locale lookup of its own.
 */
export function documentParserMessages() {
  return {
    structureTooLarge: t("server.documents.structureTooLarge"),
    expandedTooLarge: t("lib.documents.expandedTooLarge"),
    notValidDocx: t("lib.documents.notValidDocx"),
    macroDocx: t("lib.documents.macroDocx"),
    notUtf8: t("lib.documents.notUtf8"),
    binaryText: t("lib.documents.binaryText"),
    noSearchableText: t("lib.documents.noSearchableText"),
    encryptedPdf: t("lib.documents.encryptedPdf"),
    corrupt: t("lib.documents.corrupt"),
  } as const;
}

// A separate worker prevents malformed documents from blocking the HTTP event loop.
export const DOCUMENT_PARSER_WORKER = String.raw`
const { parentPort, workerData } = require('node:worker_threads');
const { pathToFileURL } = require('node:url');
const { dirname, join } = require('node:path');
globalThis.fetch = async () => { throw new Error('Network access is disabled during document import'); };
const { bytes, format, escapeMarkdown, allowTextless, limits, messages, pdfPath, pdfWorkerPath, mammothPath, zipPath, xmlPath } = workerData;
// A page with less text than this is read by OCR after the import: a scan, or text drawn as
// outlines. Pages are not checked for images: building their operator lists decodes every
// image and took twenty times as long as reading the text.
const OCR_TEXT_BELOW = 20;
const report = phase => parentPort.postMessage({ phase });
report('ready');
const fail = (message, code = 'VALIDATION_ERROR') => { throw Object.assign(new Error(message), { code }); };
const tooLarge = () => fail(messages.expandedTooLarge, 'PAYLOAD_TOO_LARGE');
const normalize = text => text.replace(/\r\n?/g, '\n').replace(/\u0000/g, '').trim();
const serializeWordDocument = ${serializeWordDocument.toString()};
// Use the declared document language. A single run may specify both Latin
// and East Asian proofing languages, so run properties are not a reliable signal.
function wordLanguage(parts) {
  const { DOMParser, onWarningStopParsing } = require(xmlPath);
  const text = Buffer.concat(parts).toString("utf8");
  if (/<!doctype\b/i.test(text)) return;
  try {
    const xml = new DOMParser({ onError: onWarningStopParsing }).parseFromString(text, "application/xml");
    const root = xml.documentElement;
    if (root.localName !== "coreProperties" || root.namespaceURI !== "http://schemas.openxmlformats.org/package/2006/metadata/core-properties") return;
    const tags = root.getElementsByTagNameNS("http://purl.org/dc/elements/1.1/", "language");
    if (tags.length !== 1 || tags[0].parentNode !== root) return;
    const language = new Intl.Locale(tags[0].textContent.trim()).language;
    if (language === "en" || language === "zh") return language === "en" ? "en-US" : "zh-CN";
  } catch {
    // Invalid optional metadata must not prevent reading a valid document body.
  }
}
async function parse() {
  let targetLocale = workerData.targetLocale;
  let pages, ocrPages = [];
  if (format === 'pdf') {
    report('pdf-import');
    const pdf = await import(pathToFileURL(pdfPath).href);
    pdf.GlobalWorkerOptions.workerSrc = pathToFileURL(pdfWorkerPath).href;
    const root = join(dirname(pdfPath), '../..');
    const task = pdf.getDocument({ data: new Uint8Array(bytes), isEvalSupported: false, useSystemFonts: false,
      disableFontFace: true, useWasm: false, isImageDecoderSupported: false, isOffscreenCanvasSupported: false,
      cMapUrl: join(root, 'cmaps') + '/', cMapPacked: true, standardFontDataUrl: join(root, 'standard_fonts') + '/',
      stopAtErrors: true, verbosity: 0 });
    try {
      report('pdf-document');
      const document = await task.promise;
      if (document.numPages > limits.pages) tooLarge();
      pages = [];
      let characters = 0;
      report('pdf-text');
      for (let number = 1; number <= document.numPages; number++) {
        const page = await document.getPage(number);
        const reader = page.streamTextContent().getReader();
        let text = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          for (const item of value.items) {
            if (typeof item.str !== 'string') continue;
            const part = item.str + (item.hasEOL ? '\n' : ' ');
            characters += part.length;
            if (characters > limits.characters) tooLarge();
            text += part;
          }
        }
        const pageText = normalize(text);
        if (pageText.length < OCR_TEXT_BELOW) ocrPages.push(number);
        pages.push({ pageNumber: number, text: pageText });
        page.cleanup();
      }
    } finally { report('pdf-cleanup'); await task.destroy(); }
  } else if (format === 'docx') {
    const zip = await require(zipPath).loadAsync(bytes);
    const entries = Object.values(zip.files).filter(file => !file.dir);
    if (entries.length > 500) tooLarge();
    if (!zip.file('word/document.xml') || !zip.file('[Content_Types].xml')) fail(messages.notValidDocx);
    let expandedBytes = 0;
    for (const file of entries) {
      if (file.name.toLowerCase().endsWith('vbaproject.bin')) fail(messages.macroDocx);
      let core = !targetLocale && file.name === 'docProps/core.xml' ? [] : null;
      let coreSize = 0;
      // Count actual streamed output, not attacker-controlled ZIP size metadata.
      await new Promise((resolve, reject) => {
        const stream = file.nodeStream();
        stream.on('data', chunk => {
          expandedBytes += chunk.length;
          if (core) {
            coreSize += chunk.length;
            if (coreSize <= 64 * 1024) core.push(chunk);
            else core = null;
          }
          if (expandedBytes > limits.expandedBytes) {
            stream.pause();
            stream.destroy();
            reject(Object.assign(new Error(messages.expandedTooLarge), { code: 'PAYLOAD_TOO_LARGE' }));
          }
        });
        stream.on('end', resolve);
        stream.on('error', reject);
      });
      if (core) targetLocale = wordLanguage(core);
    }
    let structuredText = '';
    await require(mammothPath).convertToHtml({ buffer: Buffer.from(bytes) }, {
      externalFileAccess: false, includeEmbeddedStyleMap: false,
      transformDocument: document => {
        structuredText = serializeWordDocument(document, limits.characters, escapeMarkdown, targetLocale, messages.structureTooLarge);
        return { ...document, children: [] };
      },
    });
    pages = [{ pageNumber: null, text: normalize(structuredText) }];
  } else {
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { fail(messages.notUtf8); }
    if (/[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(text)) fail(messages.binaryText);
    pages = [{ pageNumber: null, text: normalize(text) }];
  }
  if (pages.reduce((sum, page) => sum + page.text.length, 0) > limits.characters) tooLarge();
  // A scanned PDF has no text yet; an import keeps it and reads its pages by OCR afterwards.
  if (!pages.some(page => page.text.trim()) && !(allowTextless && ocrPages.length)) fail(messages.noSearchableText);
  return { pages, ocrPages, targetLocale };
}
parse().then(result => parentPort.postMessage(result), error => parentPort.postMessage({
  code: ['PAYLOAD_TOO_LARGE', 'VALIDATION_ERROR'].includes(error.code) ? error.code : 'VALIDATION_ERROR',
  message: ['PAYLOAD_TOO_LARGE', 'VALIDATION_ERROR'].includes(error.code) ? error.message :
    error.name === 'PasswordException' ? messages.encryptedPdf : messages.corrupt
}));
`;
