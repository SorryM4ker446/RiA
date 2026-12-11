import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelMessage } from "ai";
import sharp from "sharp";
import { scannedPdf, wordDocument } from "../helpers/document-fixtures";
import { createLocalFileImages, readLocalFileContent } from "@/lib/project-files/content";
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
