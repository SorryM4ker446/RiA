const { execFile } = require("node:child_process");
const { readFileSync } = require("node:fs");
const { promisify } = require("node:util");
const { deserialize, serialize } = require("node:v8");

// Canvas shares its native font registry even across worker threads. Give each
// scanned document a process with just PDF.js's bundled font.
module.exports = async function renderScannedPages(input) {
  const payload = JSON.stringify(input);
  const rendering = promisify(execFile)(process.execPath, [__filename], {
    env: { DISABLE_SYSTEM_FONTS_LOAD: "1" }, windowsHide: true, timeout: 15_000,
    encoding: "buffer", maxBuffer: 32 * 1024 * 1024,
  });
  rendering.child.stdin.end(payload);
  return deserialize((await rendering).stdout);
};

if (require.main === module) {
  const { scans, pageWidth } = JSON.parse(readFileSync(0, "utf8"));
  const { createCanvas, GlobalFonts } = require("@napi-rs/canvas");
  const font = require.resolve("pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf");
  if (!GlobalFonts.registerFromPath(font, "Fixture")) throw new Error("Cannot load the scan fixture font");
  const scale = 3, lineHeight = 40;
  process.stdout.write(serialize(scans.map(lines => {
    const pageHeight = 40 + lines.length * lineHeight;
    const canvas = createCanvas(pageWidth * scale, pageHeight * scale);
    const context = canvas.getContext("2d");
    context.fillStyle = "#ffffff"; context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = "#111111"; context.font = `${22 * scale}px Fixture`;
    lines.forEach((line, index) => context.fillText(line, 20 * scale, (40 + index * lineHeight) * scale));
    return { pageHeight, width: canvas.width, height: canvas.height, jpeg: canvas.encodeSync("jpeg", 92) };
  })));
}
