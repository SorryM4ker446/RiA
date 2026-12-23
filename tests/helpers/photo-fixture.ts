import sharp from "sharp";

// Deterministic pixels give a realistic encoded size without a personal photo or a large repository fixture.
export async function phonePhoto() {
  const width = 4032, height = 3024;
  const pixels = Buffer.alloc(width * height);
  let seed = 3;
  for (let i = 0; i < pixels.length; i++) {
    seed = Math.imul(1664525, seed) + 1013904223 | 0;
    pixels[i] = seed >>> 24;
  }
  return sharp(pixels, { raw: { width, height, channels: 1 } }).jpeg({ quality: 12 }).toBuffer();
}
