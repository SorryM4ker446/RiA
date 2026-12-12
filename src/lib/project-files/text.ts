import iconv from "iconv-lite";
import { createHash } from "node:crypto";
import { LocalFileRefused } from "@/lib/local-files/limits";

/**
 * Text handling for project file tools: one decoded, line-ending-normalized
 * working copy per file, and an exact way back to the bytes on disk.
 */
export type Eol = "lf" | "crlf" | "mixed" | "none";
export type ProjectTextEncoding = "utf-8" | "utf-16le" | "utf-16be" | "gbk" | "windows-1252" | "shift_jis";
export type ProjectText = { text: string; eol: Eol; bom: boolean; encoding: ProjectTextEncoding };

/** Short content version handed to the model and bound into approvals. */
export const projectFileVersionHash = (sha256: string) => sha256.slice(0, 16);
export const contentHash = (bytes: Uint8Array) => projectFileVersionHash(createHash("sha256").update(bytes).digest("hex"));

// Infer byte order only when a consistent NUL lane accompanies several
// printable ASCII characters. Ambiguous text needs an explicit encoding.
function byteOrder(bytes: Buffer) {
  if (bytes.length < 8 || bytes.length % 2) return;
  let le = 0, be = 0;
  const sample = Math.min(bytes.length, 8192);
  const ascii = (v: number) => (v >= 32 && v <= 126) || v === 9 || v === 10 || v === 13;
  for (let i = 0; i < sample; i += 2) {
    if (!bytes[i] && ascii(bytes[i + 1])) be++;
    if (!bytes[i + 1] && ascii(bytes[i])) le++;
  }
  const min = Math.max(4, sample / 5);
  if (le >= min && !be) return "utf-16le";
  if (be >= min && !le) return "utf-16be";
}
const refused = () => new LocalFileRefused("not-text", "Cannot safely round-trip this text. Check the encoding and character set.");
const legacy = (encoding: ProjectTextEncoding) => !encoding.startsWith("utf-");

function signature(bytes: Buffer) {
  return bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le"
    : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? "utf-8" : undefined;
}

export function decodeProjectText(bytes: Buffer, hint?: ProjectTextEncoding): ProjectText {
  const marked = signature(bytes);
  if (marked && hint && hint !== marked) throw refused();
  const encoding = marked ?? hint ?? byteOrder(bytes) ?? "utf-8";
  const bomLength = !marked ? 0 : marked === "utf-8" ? 3 : 2;
  let raw: string;

  // Strip exactly one BOM. A second U+FEFF belongs to the source text.
  if (legacy(encoding)) {
    raw = iconv.decode(bytes, encoding);
    if (raw.includes("\uFFFD") || !iconv.encode(raw, encoding).equals(bytes)) throw refused();
  } else try { raw = new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(bytes.subarray(bomLength)); }
  catch { throw new LocalFileRefused("not-text", `This file is not valid ${encoding.toUpperCase()}; use the terminal.`); }
  if (!marked && encoding !== "utf-8" && /[\x01-\x08\x0e-\x1f\x7f]/.test(raw)) throw refused();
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
  const checked = (bytes: Buffer) => {
    if (!file.bom && signature(bytes)) throw refused();
    return bytes;
  };
  if (file.encoding === "utf-8") return checked(Buffer.from(file.bom ? `\uFEFF${text}` : text, "utf8"));
  if (legacy(file.encoding)) {
    const bytes = iconv.encode(text, file.encoding);
    if (iconv.decode(bytes, file.encoding) !== text) throw refused();
    return checked(bytes);
  }
  const bytes = Buffer.from(file.bom ? "\uFEFF" + text : text, "utf16le");
  return checked(file.encoding === "utf-16be" ? bytes.swap16() : bytes);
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
