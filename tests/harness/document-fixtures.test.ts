import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import sharp from "sharp";
import { scannedPdf } from "../helpers/document-fixtures";

test("scanned PDF fixtures draw both lines without loading or registering fonts in the test runner", async t => {
  const { GlobalFonts } = createRequire(import.meta.url)("@napi-rs/canvas/js-binding.js");
  const before = GlobalFonts.getFamilies().toString();
  const setting = process.env.DISABLE_SYSTEM_FONTS_LOAD;
  for (const method of ["loadSystemFonts", "loadFontsFromDir"]) {
    t.mock.method(GlobalFonts, method, () => assert.fail("Unexpected host font scan"));
  }
  const pdf = await scannedPdf([{ text: "Printed cover page" }, ["WAREHOUSE CHECKLIST", "COUNT 742"]]);
  assert.equal(process.env.DISABLE_SYSTEM_FONTS_LOAD, setting);
  assert.equal(GlobalFonts.getFamilies().toString(), before);
  assert.ok(pdf.includes("(Printed cover page) Tj"));
  assert.ok(!pdf.includes("WAREHOUSE CHECKLIST"));
  assert.ok(pdf.includes("/MediaBox [0 0 500 120]"));

  const header = /\/Filter \/DCTDecode \/Length (\d+) >>\nstream\n/.exec(pdf.toString("latin1"));
  assert.ok(header);
  const start = header.index + header[0].length;
  const { data, info } = await sharp(pdf.subarray(start, start + Number(header[1]))).greyscale().raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height], [1500, 360]);
  const ink = (top: number, bottom: number) => data.subarray(top * info.width, bottom * info.width).some(value => value < 128);
  assert.ok(ink(70, 120));
  assert.ok(!ink(130, 180));
  assert.ok(ink(190, 240));
});
