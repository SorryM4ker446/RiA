import { IMAGE_MEDIA_TYPES, MEDIA_LIMITS } from "@/lib/media/limits";
import { imageDimensions } from "../input-size";

/** Validate the bytes that will be submitted or saved, including all frames
 * when a provider supports animated images. Metadata alone misses corruption. */
export async function inspectImage(data: string | Uint8Array, expectedType?: string | null, animated = false) {
  const limitInputPixels = animated ? 25_000_000 : 4096 * 4096;
  if (typeof data === "string" && (data.length % 4 || Buffer.byteLength(data, "base64") > MEDIA_LIMITS.generatedImageBytes
    || !/^[A-Za-z0-9+/]+={0,2}$/.test(data))) throw new Error("Invalid image encoding");
  const bytes = typeof data === "string" ? Buffer.from(data, "base64") : data;
  const size = imageDimensions(bytes);
  if (!size || bytes.length > MEDIA_LIMITS.generatedImageBytes || size.width * size.height > limitInputPixels) {
    throw new Error("Invalid image dimensions");
  }
  const sharp = (await import("sharp")).default;
  const image = sharp(bytes, { failOn: "warning", limitInputPixels, pages: animated ? -1 : 1 });
  const info = await image.metadata();
  const mediaType = "image/" + info.format;
  if (!IMAGE_MEDIA_TYPES.some(type => type === mediaType) || (expectedType && mediaType !== expectedType)
    || (!animated && (info.pages ?? 1) > 1) || info.width * info.height > limitInputPixels) {
    throw new Error("Invalid image format");
  }
  const stats = await image.stats();
  return { bytes, width: info.width, height: info.height, transparent: info.hasAlpha && stats.channels.at(-1)?.min === 0 };
}
