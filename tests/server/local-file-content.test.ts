import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ModelMessage } from "ai";
import sharp, { type Sharp } from "sharp";
import { scannedPdf, textPdf, wordDocument } from "../helpers/document-fixtures";
import { createLocalFileImages, readLocalFileContent } from "@/lib/project-files/content";
import { renderWorkspaceSvg } from "@/lib/project-files/svg-image";
import { prepareStepImages, stepImageStats } from "@/lib/chat/step-images";

const bytesFor = (format: "png" | "jpeg") => sharp({ create: { width: 24, height: 20, channels: 3, background: "#3863b8" } }).toFormat(format).toBuffer();
const sourceFor = (path: string, bytes: Buffer, verify = async () => {}) => ({ path, version: "fixture-version", read: async () => bytes, verify });

test("PNG and JPEG pixels reach a current model step under the image budget", async () => {
  for (const format of ["png", "jpeg"] as const) {
    const bytes = await bytesFor(format);
    let permitted = true;
    const source = sourceFor(`image.${format}`, bytes, async () => { assert.ok(permitted); });
    const localFileImages = createLocalFileImages(() => true);
    const receipt = await readLocalFileContent(format, source, {}, localFileImages);
    const messages: ModelMessage[] = [{ role: "user", content: "Inspect the file" }, { role: "tool", content: [
      { type: "tool-result", toolName: "readExternalProjectFile", toolCallId: "picture", output: { type: "json", value: JSON.parse(JSON.stringify(receipt)) } },
    ] }];
    const options = { chatId: "test", supportsImages: true, inputTokens: 100_000, localFileImages };
    const sent = await prepareStepImages(messages, options);
    assert.equal(stepImageStats(sent).count, 1);
    assert.ok(JSON.stringify(sent).includes(bytes.toString("base64")));
    assert.equal(stepImageStats(await prepareStepImages(messages, { ...options, supportsImages: false })).count, 0);
    assert.equal(stepImageStats(await prepareStepImages(messages, { ...options, inputTokens: 2 })).count, 0);
    assert.equal(stepImageStats(await prepareStepImages([...messages, { role: "user", content: "Next question" }], options)).count, 0);
    assert.ok(!JSON.stringify(receipt).includes(bytes.toString("base64")));
    permitted = false;
    assert.equal(stepImageStats(await prepareStepImages(messages, options)).count, 0);
  }
});

test("text-only models are refused before opening an image and invalid PNG data is refused after reading", async () => {
  const source = { ...sourceFor("image.png", Buffer.alloc(16)), read: async () => { assert.fail("File was opened"); } };
  const textOnly = createLocalFileImages(() => false);
  await assert.rejects(readLocalFileContent("png", source, {}, textOnly), { code: "VALIDATION_ERROR" });
  const vision = createLocalFileImages(() => true);
  const corrupt = (await bytesFor("png")).subarray(0, 35);
  await assert.rejects(readLocalFileContent("png", sourceFor("image.png", corrupt), {}, vision), { code: "UNSUPPORTED_MEDIA_TYPE" });
});

test("WebP and GIF reads send decoded first-frame pixels and label animated originals", async () => {
  const red = Buffer.from([255, 0, 0]);
  const blue = Buffer.from([0, 0, 255]);
  const pixels = Buffer.concat([red, red, red, red, blue, blue, blue, blue]);
  for (const format of ["webp", "gif"] as const) {
    for (const animated of [false, true]) {
      const image = await sharp(animated ? pixels : pixels.subarray(0, 12), {
        raw: { width: 2, height: animated ? 4 : 2, channels: 3, ...(animated ? { pageHeight: 2 } : {}) },
      }).toFormat(format, format === "webp" ? { lossless: true } : {}).toBuffer();
      const images = createLocalFileImages(() => true);
      const receipt = await readLocalFileContent(format, sourceFor(`sample.${format}`, image), {}, images);
      assert.equal(receipt.kind, "local-file-image");
      assert.deepEqual([receipt.format, receipt.frame, receipt.width, receipt.height], [format, animated ? "first" : "still", 2, 2]);
      const received = images.get(receipt.imageId)!;
      assert.equal(received.mediaType, "image/png");
      assert.deepEqual(await sharp(received.bytes).removeAlpha().raw().toBuffer(), pixels.subarray(0, 12));
    }
    await assert.rejects(readLocalFileContent(format, sourceFor(`sample.${format}`, await bytesFor("png")), {}, createLocalFileImages(() => true)),
      { code: "UNSUPPORTED_MEDIA_TYPE" });
  }
});

test("document excerpts retain PDF pages and continue long DOCX text at the returned offset", async () => {
  const pdf = await scannedPdf(["one", "two", "three", "four", "five"].map(text => ({ text })));
  const source = sourceFor("schedule.pdf", pdf);
  const first = await readLocalFileContent("pdf", source, {});
  assert.equal(first.kind, "local-file-document");
  assert.deepEqual(first.excerpts.map(({ page, text }) => [page, text]), [[1, "one"], [2, "two"], [3, "three"], [4, "four"]]);
  assert.deepEqual(first.next, { startPage: 5 });
  const second = await readLocalFileContent("pdf", source, first.next!);
  assert.deepEqual(second.excerpts, [{ page: 5, offset: 0, text: "five" }]);
  assert.equal(second.next, null);
  const longText = "R".repeat(11_999) + "🌻" + "Verification ended";
  const docx = sourceFor("schedule.docx", await wordDocument(longText));
  const excerpt = await readLocalFileContent("docx", docx, {});
  assert.equal(excerpt.kind, "local-file-document");
  assert.deepEqual(excerpt.next, { startOffset: 11_999 });
  const rest = await readLocalFileContent("docx", docx, excerpt.next!);
  assert.equal(rest.excerpts[0].text, "🌻Verification ended");
  assert.equal(rest.totalPages, null);
});

test("workspace OCR returns recognized text from only the requested scanned page", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "ria-workspace-ocr-"));
  const previous = process.env.RIA_CACHE_DIRECTORY;
  process.env.RIA_CACHE_DIRECTORY = directory;
  context.after(async () => {
    if (previous === undefined) delete process.env.RIA_CACHE_DIRECTORY;
    else process.env.RIA_CACHE_DIRECTORY = previous;
    await rm(directory, { recursive: true, force: true });
  });
  const pdf = await scannedPdf([{ text: "Printed text on another page" }, ["WAREHOUSE CHECKLIST", "COUNT 742"]]);
  let verified = false;
  const source = sourceFor("mixed.pdf", pdf, async () => { verified = true; });
  const output = await readLocalFileContent("pdf", source, { pdfView: "ocr", startPage: 2 });
  assert.ok(output.kind === "local-file-document" && "extraction" in output);
  assert.equal(output.extraction, "ocr");
  assert.equal(output.totalPages, 2);
  assert.equal(output.excerpts.length, 1);
  assert.equal(output.excerpts[0].page, 2);
  assert.match(output.excerpts[0].text, /COUNT\s+742/i);
  assert.doesNotMatch(output.excerpts[0].text, /another page/);
  assert.equal(verified, true);
  await assert.rejects(readLocalFileContent("pdf", source, { pdfView: "ocr", startPage: 3 }), { code: "VALIDATION_ERROR" });
  await assert.rejects(readLocalFileContent("pdf", source, { pdfView: "ocr" }, undefined, AbortSignal.abort()), { name: "AbortError" });
});

test("a PDF chart returns the actual page marks through the image path", async () => {
  const pdf = textPdf("Two recorded series", "q 1 0 0 rg 40 500 40 100 re f 0 0 1 rg 100 500 40 170 re f Q");
  const images = createLocalFileImages(() => true);
  const result = await readLocalFileContent("pdf", sourceFor("chart.pdf", pdf), { pdfView: "image", startPage: 1 }, images);
  assert.ok(result.kind === "local-file-image");
  assert.deepEqual([result.pageNumber, result.totalPages], [1, 1]);
  const image = images.get(result.imageId)!;
  const pixel = (left: number, top: number) => sharp(image.bytes).extract({ left, top, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
  assert.deepEqual([...await pixel(150, 600)], [255, 0, 0]);
  assert.deepEqual([...await pixel(300, 350)], [0, 0, 255]);
});

test("static SVGs reach the model as bounded PNG pixels and reject active content", async () => {
  const svg = (body: string, size = 24) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}">${body}</svg>`);
  const files = createLocalFileImages(() => true);
  const fixture = svg('<defs><linearGradient id="color"><stop stop-color="#ff0000"/></linearGradient></defs><rect width="24" height="24" fill="url(#color)"/>');
  const result = await readLocalFileContent("svg", sourceFor("icon.svg", fixture), { svgView: "image" }, files);
  assert.ok(result.kind === "local-file-image");
  const pixels = files.get(result.imageId)!;
  const raw = await sharp(pixels.bytes).removeAlpha().raw().toBuffer();
  assert.deepEqual([...raw.subarray(0, 3)], [255, 0, 0]);
  const messages: ModelMessage[] = [{ role: "user", content: "Inspect the icon" }, { role: "tool", content: [
    { type: "tool-result", toolName: "readProjectFile", toolCallId: "icon", output: { type: "json", value: JSON.parse(JSON.stringify(result)) } },
  ] }];
  assert.equal(stepImageStats(await prepareStepImages(messages, { chatId: "test", supportsImages: true, inputTokens: 100_000, localFileImages: files })).count, 1);
  for (const body of ['<image href="other.svg"/>', '<script/>', '<style>rect { fill: url(other.svg) }</style>', '<rect fill="url(other.svg)"/>']) {
    await assert.rejects(readLocalFileContent("svg", sourceFor("unsafe.svg", svg(body)), { svgView: "image" }, files), { code: "UNSUPPORTED_MEDIA_TYPE" });
  }
  await assert.rejects(readLocalFileContent("svg", sourceFor("large.svg", svg('<path d="M0 0"/>', 100_000)), { svgView: "image" }, files), { code: "PAYLOAD_TOO_LARGE" });
});

const statusSvg = (body: string) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="360" height="96">${body}</svg>`);

test("SVG styles match equivalent presentation attributes across the entire rendered status label", async () => {
  const styled = statusSvg(`
    <style type="text/css"><![CDATA[
      /* Status palette */
      #panel { fill: #224488 }
      rect.bg, circle { fill: red }
      .signal { fill: lime }
      .label { font: bold 28px sans-serif; text-anchor: middle }
      .hidden { display: none }
    ]]></style>
    <rect class="bg" id="panel" width="360" height="96" fill="black"/>
    <circle class="signal" cx="36" cy="48" r="12" style="fill: rgb(246,197,66)"/>
    <g class="label"><text x="194" y="58">DISPATCH HOLD</text></g>
    <text class="hidden" x="20" y="80">READY</text>
    <style>.label { fill: red } .label { fill: white }</style>
  `);
  const plain = statusSvg(`
    <rect width="360" height="96" fill="#224488"/>
    <circle cx="36" cy="48" r="12" fill="#f6c542"/>
    <text x="194" y="58" fill="white" font-family="sans-serif" font-size="28px" font-weight="bold" text-anchor="middle">DISPATCH HOLD</text>
  `);
  const pixels = async (bytes: Buffer) => sharp((await renderWorkspaceSvg(bytes)).bytes).raw().toBuffer();
  const actual = await pixels(styled);
  assert.ok(actual.equals(await pixels(plain)));
  assert.ok(actual.some((channel, index) => index % 4 === 0 && channel === 255));
});

test("SVG font discovery is lazy, recovers after failure and survives cancellation of one reader", async t => {
  // Start with a fresh renderer even when another test has already used text.
  const renderer = new URL("../../src/lib/project-files/svg-image.ts?fonts", import.meta.url);
  const render: typeof renderWorkspaceSvg = (await import(renderer.href)).renderWorkspaceSvg;
  const label = statusSvg('<g><text y="30">Status</text></g>');
  const controller = new AbortController();
  let started!: () => void;
  let release!: () => void;
  const scanning = new Promise<void>(resolve => { started = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const measure = sharp.prototype.metadata;
  const discovery = t.mock.method(sharp.prototype, "metadata", async function (this: Sharp) {
    started();
    await held;
    return measure.call(this);
  });
  discovery.mock.mockImplementationOnce(async () => { throw new Error("Font index unavailable"); });
  await render(statusSvg('<rect width="8" height="8"/>'));
  await assert.rejects(render(statusSvg("<text>Invalid</text><script/>")), { code: "UNSUPPORTED_MEDIA_TYPE" });
  assert.equal(discovery.mock.callCount(), 0);
  await assert.rejects(render(label), { code: "INTERNAL_ERROR" });
  const budget = t.mock.method(sharp.prototype, "timeout");
  const stopped = assert.rejects(render(label, controller.signal), { name: "AbortError" });
  const live = render(label);
  await scanning;
  controller.abort();
  await stopped;
  release();
  assert.equal((await live).mediaType, "image/png");
  await render(label);
  assert.equal(discovery.mock.callCount(), 2);
  assert.deepEqual(budget.mock.calls.map(call => call.arguments[0]), [{ seconds: 5 }, { seconds: 5 }],
    "only the two live reads should start a bounded render");
});

test("SVG inline paint accepts local definitions and rejects unsupported content even on unused selectors", async () => {
  const gradient = await renderWorkspaceSvg(statusSvg(`<defs><linearGradient id="shade">
    <stop style="stop-color: #123456"/></linearGradient></defs>
    <rect width="360" height="96" style="fill: url(#shade)"/>`));
  assert.deepEqual([...(await sharp(gradient.bytes).raw().toBuffer()).subarray(0, 4)], [18, 52, 86, 255]);
  for (const body of [
    '<style>@import "theme.css";</style>', '<style>@font-face{font-family:a;src:url(file:///font)}</style>',
    '<style type="text/javascript">rect{fill:red}</style>', '<style><script/></style>',
    '<style>.unused{fill:url(https://example.invalid/image)}</style>',
    '<style>rect { fill: red } trailing</style>', '<style>rect:hover{fill:red}</style>',
    '<style>rect{fill:notacolor}</style>', '<rect style="stroke:rgb(1,2)"/>', '<rect style="color:none"/>',
    '<style>rect { animation: turn 1s }</style>', '<style>rect { fill:var(--color) }</style>',
    '<style>rect { fill: u/**/rl(other.svg) }</style>', '<style>rect { fill: u&#114;l(other.svg) }</style>',
    '<style>rect { fill: u\\72l(other.svg) }</style>', '<style>rect { fill: red; unknown: green }</style>',
    '<rect style="fill:url(data:image/png;base64,abcd)"/>', '<rect style="fill:url(#local) url(other.svg)"/>',
    '<rect style="fill:red" onload="run()"/>', '<rect style="fill:blue" href="other.svg"/>',
    '<rect style="fill:red; stroke:expression(1)"/>', '<rect style="fill:#fff} rect {fill:red"/>',
  ]) {
    await assert.rejects(renderWorkspaceSvg(statusSvg(body)), { code: "UNSUPPORTED_MEDIA_TYPE" }, body);
  }
});

test("SVG style limits are shared by inline styles and separate sheets", async () => {
  const rules = `<style>${".x{fill:red}".repeat(128)}</style>`;
  await renderWorkspaceSvg(statusSvg(rules + rules));
  await assert.rejects(renderWorkspaceSvg(statusSvg(rules + rules + "<style>.y{fill:red}</style>")), { code: "UNSUPPORTED_MEDIA_TYPE" });
  const padded = `<style>${" ".repeat(16384)}</style><g style="${" ".repeat(16384)}"/>`;
  await renderWorkspaceSvg(statusSvg(padded));
  await assert.rejects(renderWorkspaceSvg(statusSvg(padded + '<g style=" "/>')), { code: "UNSUPPORTED_MEDIA_TYPE" });
});
