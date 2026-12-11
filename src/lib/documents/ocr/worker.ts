/*
 * Renders PDF pages outside the service thread. The worker either returns one
 * rendered page or reads the requested pages with Tesseract. Network access is
 * disabled, and Tesseract loads its languages from a local folder. Paths are
 * passed in because the worker runs outside the bundler.
 */
export const DOCUMENT_OCR_WORKER = String.raw`
const { parentPort, workerData } = require('node:worker_threads');
const { pathToFileURL } = require('node:url');
const { dirname, join } = require('node:path');
globalThis.fetch = async () => { throw new Error('Network access is disabled during PDF processing'); };
const { bytes, pages, languages, pdfPath, pdfWorkerPath, canvasPath, tesseractPath, langPath, scale, maxPixels, singlePage } = workerData;
async function renderPage(document, number, createCanvas) {
  const page = await document.getPage(number);
  try {
    const natural = page.getViewport({ scale: 1 });
    if (!Number.isFinite(natural.width) || !Number.isFinite(natural.height) || natural.width <= 0 || natural.height <= 0) {
      throw new Error('Invalid PDF page dimensions');
    }
    const maxSide = singlePage?.maxSide ?? Infinity;
    const factor = Math.min(scale, Math.sqrt(maxPixels / (natural.width * natural.height)), maxSide / Math.max(natural.width, natural.height));
    const viewport = page.getViewport({ scale: factor });
    const canvas = createCanvas(Math.max(1, Math.min(maxSide, Math.ceil(viewport.width))), Math.max(1, Math.min(maxSide, Math.ceil(viewport.height))));
    const context = canvas.getContext('2d');
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: context, viewport, canvas }).promise;
    return { width: canvas.width, height: canvas.height, image: await canvas.encode('png') };
  } finally {
    page.cleanup();
  }
}
async function run() {
  const pdf = await import(pathToFileURL(pdfPath).href);
  pdf.GlobalWorkerOptions.workerSrc = pathToFileURL(pdfWorkerPath).href;
  const root = join(dirname(pdfPath), '../..');
  const { createCanvas } = require(canvasPath);
  const task = pdf.getDocument({ data: new Uint8Array(bytes), isEvalSupported: false, useSystemFonts: false,
    disableFontFace: true, useWasm: false, isOffscreenCanvasSupported: false,
    cMapUrl: join(root, 'cmaps') + '/', cMapPacked: true, standardFontDataUrl: join(root, 'standard_fonts') + '/', verbosity: 0 });
  try {
    const document = await task.promise;
    if (singlePage) {
      if (document.numPages > singlePage.maxPages || singlePage.number > document.numPages) {
        parentPort.postMessage({ invalidPage: true });
        return;
      }
      if (singlePage.mode === 'image') {
        const rendered = await renderPage(document, singlePage.number, createCanvas);
        parentPort.postMessage({ ...rendered, totalPages: document.numPages });
        return;
      }
    }
    const { createWorker } = require(tesseractPath);
    const reader = await createWorker(languages, 1, { langPath, cacheMethod: 'none', gzip: true, logger: () => {}, errorHandler: () => {} });
    try {
      for (const number of singlePage ? [singlePage.number] : pages) {
        const { image } = await renderPage(document, number, createCanvas);
        const { data } = await reader.recognize(image);
        parentPort.postMessage({ page: number, text: String(data.text ?? ''), confidence: Number(data.confidence) || 0, totalPages: document.numPages });
      }
    } finally {
      await reader.terminate().catch(() => {});
    }
  } finally {
    await task.destroy().catch(() => {});
  }
}
run().then(() => parentPort.postMessage({ done: true }), error => parentPort.postMessage({ error: String(error && error.message || error).slice(0, 300) }));
`;
