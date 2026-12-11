import { createHash } from "node:crypto";
import { LocalFileRefused } from "@/lib/local-files/limits";

/**
 * Text handling for project file tools: one decoded, line-ending-normalized
 * working copy per file, and an exact way back to the bytes on disk.
 */
export type Eol = "lf" | "crlf" | "mixed" | "none";
export type ProjectTextEncoding = "utf-8" | "utf-16le" | "utf-16be";
export type ProjectText = { text: string; eol: Eol; bom: boolean; encoding: ProjectTextEncoding };

/** Short content version handed to the model and bound into approvals. */
export const projectFileVersionHash = (sha256: string) => sha256.slice(0, 16);
export const contentHash = (bytes: Uint8Array) => projectFileVersionHash(createHash("sha256").update(bytes).digest("hex"));

export function decodeProjectText(bytes: Buffer): ProjectText {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le"
    : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : "utf-8";
  const bomLength = encoding !== "utf-8" ? 2 : bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  let raw: string;
  // Strip exactly one BOM. A second U+FEFF belongs to the source text.
  try { raw = new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(bytes.subarray(bomLength)); }
  catch { throw new LocalFileRefused("not-text", `This file is not valid ${encoding.toUpperCase()}; use the terminal.`); }
  if (raw.includes("\0")) throw new LocalFileRefused("not-text", "This looks like a binary file; use the terminal.");
  const crlf = (raw.match(/\r\n/g) ?? []).length;
  const lf = (raw.match(/\n/g) ?? []).length - crlf;
  const eol: Eol = crlf + lf === 0 ? "none" : lf === 0 ? "crlf" : crlf === 0 ? "lf" : "mixed";
  // Consistent CRLF files are edited as LF and written back as CRLF. Mixed
  // files are edited exactly as stored.
  return { text: eol === "crlf" ? raw.replace(/\r\n/g, "\n") : raw, eol, bom: bomLength > 0, encoding };
}

/** Text the model supplies, in the working copy's line endings. */
export const toWorking = (value: string, eol: Eol) => eol === "mixed" ? value : value.replace(/\r\n/g, "\n");

export function encodeProjectText(file: ProjectText): Buffer {
  const text = file.eol === "crlf" ? file.text.replace(/\n/g, "\r\n") : file.text;
  if (file.encoding === "utf-8") return Buffer.from(file.bom ? `\uFEFF${text}` : text, "utf8");
  const bytes = Buffer.from(`\uFEFF${text}`, "utf16le");
  return file.encoding === "utf-16be" ? bytes.swap16() : bytes;
}

export const lineCount = (text: string) => text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);

export function lineStarts(text: string): number[] {
  const starts = [0];
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) starts.push(index + 1);
  return starts;
}

/** Zero-based line containing a character offset. */
export function lineAt(starts: number[], offset: number): number {
  let low = 0, high = starts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (starts[middle] <= offset) low = middle; else high = middle - 1;
  }
  return low;
}
