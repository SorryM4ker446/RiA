const LOWER = 1, UPPER = 2, DIGIT = 3, OTHER = 4;

/**
 * Upper-bound planning estimate that does not depend on a provider tokenizer.
 *
 * Runs of lowercase letters and spaces cost a token per four characters, runs
 * of capitals one per two; digits, punctuation and control characters cost one
 * each. Non-ASCII characters cost half a token per UTF-8 byte, and characters
 * outside the Basic Multilingual Plane four tokens. Every run is rounded up, so
 * mixed-case random text such as base64 is not undercounted. Against the
 * cl100k and o200k encodings this overestimates prose, code and JSON by about
 * 1.7-2x and Chinese by about 1.6x, rather than the 3-5x of counting bytes.
 */
export function estimateTextTokens(text: string): number {
  let tokens = 0, run = 0, kind = 0;
  const flush = () => {
    if (run) tokens += kind === LOWER ? Math.ceil(run / 4) : kind === UPPER ? Math.ceil(run / 2) : run;
    run = 0;
  };
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code >= 128) {
      flush(); kind = 0;
      if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) { index++; tokens += 4; }
      else tokens += code < 0x800 ? 1 : 1.5;
      continue;
    }
    const next = (code >= 97 && code <= 122) || code === 32 ? LOWER : code >= 65 && code <= 90 ? UPPER : code >= 48 && code <= 57 ? DIGIT : OTHER;
    if (next !== kind) { flush(); kind = next; }
    run++;
  }
  flush();
  return Math.ceil(tokens);
}

const imageBytes = (data: string | Uint8Array) => typeof data === "string"
  ? Math.max(0, Math.floor(data.length * 3 / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0)) : data.byteLength;

/** Decode aligned blocks on demand so large JPEG metadata need not be copied or scanned. */
function imageHeader(data: string | Uint8Array, offset: number) {
  if (typeof data !== "string") return data.subarray(offset);
  const start = Math.floor(offset / 3) * 4;
  return Buffer.from(data.slice(start, start + 4096), "base64").subarray(offset % 3);
}

/** Width and height from a PNG, GIF, WebP or JPEG header; null for anything else. */
export function imageDimensions(data: Uint8Array | string): { width: number; height: number } | null {
  const bytes = imageHeader(data, 0);
  const u16 = (offset: number, little = false) => little ? bytes[offset] | bytes[offset + 1] << 8 : bytes[offset] << 8 | bytes[offset + 1];
  const u24 = (offset: number) => bytes[offset] | bytes[offset + 1] << 8 | bytes[offset + 2] << 16;
  const ascii = (offset: number, length: number) => String.fromCharCode(...bytes.subarray(offset, offset + length));
  const result = (width: number, height: number) => width > 0 && height > 0 ? { width, height } : null;
  if (bytes.length >= 24 && bytes[0] === 0x89 && ascii(1, 3) === "PNG") return result(u16(16) * 65536 + u16(18), u16(20) * 65536 + u16(22));
  if (bytes.length >= 10 && ascii(0, 4) === "GIF8") return result(u16(6, true), u16(8, true));
  if (bytes.length >= 30 && ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") {
    const chunk = ascii(12, 4);
    if (chunk === "VP8 ") return result(u16(26, true) & 0x3fff, u16(28, true) & 0x3fff);
    if (chunk === "VP8L") return result(1 + ((bytes[22] & 0x3f) << 8 | bytes[21]), 1 + ((bytes[24] & 0x0f) << 10 | bytes[23] << 2 | (bytes[22] & 0xc0) >> 6));
    if (chunk === "VP8X") return result(1 + u24(24), 1 + u24(27));
    return null;
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let block = bytes, start = 0;
    const length = imageBytes(data);
    for (let offset = 2; offset + 9 <= length;) {
      if (offset + 9 > start + block.length) {
        start = offset;
        block = imageHeader(data, offset);
      }
      const at = offset - start;
      if (at + 9 > block.length || block[at] !== 0xff) return null;
      const marker = block[at + 1];
      if (marker === 0xff) { offset++; continue; }
      if (marker === 0xda || marker === 0xd9) return null;
      const segment = block[at + 2] << 8 | block[at + 3];
      if (segment < 2 || offset + 2 + segment > length) return null;
      // Start-of-frame markers carry the size; C4, C8 and CC are other tables.
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return segment < 7 ? null : result(block[at + 7] << 8 | block[at + 8], block[at + 5] << 8 | block[at + 6]);
      }
      offset += 2 + segment;
    }
  }
  return null;
}

/**
 * Upper-bound planning estimate for one image. Providers resize before
 * encoding — the long edge is at most 2048 pixels for the common ones — and
 * the largest per-pixel rate among them is about one token per 750 pixels.
 */
export function estimateImageTokens(data: Uint8Array | string): number {
  const size = imageDimensions(data);
  if (!size) return imageBytes(data);
  const shrink = Math.min(1, 2048 / Math.max(size.width, size.height));
  return Math.ceil(size.width * shrink * size.height * shrink / 750);
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

const summaryFields = new Set(["type", "format", "id", "index", "summary"]);
function summaryChunk(value: unknown): (Record<string, unknown> & { summary: string }) | undefined {
  const part = objectRecord(value);
  return part?.type === "reasoning.summary" && part.format === "openai-responses-v1" &&
    Number.isInteger(part.index) && typeof part.summary === "string" && Object.keys(part).every(key => summaryFields.has(key))
    ? part as Record<string, unknown> & { summary: string } : undefined;
}

/** Price adjacent text fragments as a summary. The provider still receives its original replay blocks. */
function optionsForEstimate(value: unknown): unknown {
  const options = objectRecord(value);
  const openrouter = objectRecord(options?.openrouter);
  const details = openrouter?.reasoning_details;
  if (!Array.isArray(details) || details.length < 2) return value;
  const packed: unknown[] = [];
  let previous: ReturnType<typeof summaryChunk>;
  for (const detail of details) {
    const current = summaryChunk(detail);
    if (previous && current && previous.id === current.id && previous.index === current.index) {
      previous = { ...previous, summary: previous.summary + current.summary };
      packed[packed.length - 1] = previous;
    } else {
      packed.push(detail);
      previous = current;
    }
  }
  return packed.length === details.length ? value : { ...options, openrouter: { ...openrouter, reasoning_details: packed } };
}

function replayDetails(options: Record<string, unknown> | undefined): unknown[] | undefined {
  const details = objectRecord(options?.openrouter)?.reasoning_details;
  return Array.isArray(details) && details.length ? details : undefined;
}

// The SDK strips the data URL prefix before model admission. Only actual
// image parts carry encoded pixels. Text and tool JSON can contain lookalikes.
export function imagePartData(value: unknown): string | Uint8Array | undefined {
  const part = objectRecord(value);
  if (!part || !(part.type === "image" || part.type === "image-data" ||
      (part.type === "file" && typeof part.mediaType === "string" && part.mediaType.startsWith("image/")))) return;
  const data = part.type === "image" ? part.image : part.data;
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (typeof data !== "string" || /^https?:/i.test(data)) return;
  if (!data.startsWith("data:")) return data;
  const comma = data.indexOf(",");
  if (data.startsWith("data:image/") && comma > 0 && data.slice(0, comma).endsWith(";base64")) return data.slice(comma + 1);
}

type PartEstimator = (part: unknown) => unknown;

function messagesForEstimate(messages: unknown[], estimatePart: PartEstimator) {
  return messages.map(value => {
    const message = objectRecord(value);
    if ((message?.role === "user" || message?.role === "tool") && Array.isArray(message.content)) return { ...message, content: message.content.map(estimatePart) };
    if (message?.role !== "assistant") return value;
    const selected = objectRecord(message.providerOptions);
    const messageDetails = replayDetails(selected);
    const responses = new Map<string, { reasoning?: unknown[]; call?: unknown[] }>();
    const content = Array.isArray(message.content) ? message.content.map(value => {
      const part = objectRecord(value);
      if (part?.type !== "reasoning" && part?.type !== "tool-call") return estimatePart(value);
      const options = objectRecord(part.providerOptions);
      const details = replayDetails(options);
      const origin = objectRecord(options?.riaReasoning);
      if (details && origin?.providerId === "openrouter" && origin.protocol === "openrouter-chat-completions-v1" &&
        typeof origin.responseId === "string") {
        const response = responses.get(origin.responseId) ?? {};
        if (part.type === "reasoning") response.reasoning = details;
        else response.call = details;
        responses.set(origin.responseId, response);
      } else if (!messageDetails || !details) {
        const providerOptions = optionsForEstimate(options);
        return providerOptions === part.providerOptions ? value : { ...part, providerOptions };
      }
      // The router replay is selected once for the assistant message. Tool and
      // reasoning parts may each carry cumulative copies of the same snapshot.
      const { riaReasoning: _origin, ...rest } = options!;
      const { reasoning_details: _details, ...openrouter } = objectRecord(rest.openrouter)!;
      if (Object.keys(openrouter).length) rest.openrouter = openrouter;
      else delete rest.openrouter;
      return { ...part, providerOptions: Object.keys(rest).length ? rest : undefined };
    }) : message.content;
    const selectedDetails = messageDetails ?? [...responses.values()].flatMap(response => response.reasoning ?? response.call ?? []);
    const providerOptions = optionsForEstimate(selectedDetails.length
      ? { ...selected, openrouter: { ...objectRecord(selected?.openrouter), reasoning_details: selectedDetails } } : selected);
    return { ...message, providerOptions, content };
  });
}

function shapeForEstimate(value: unknown, estimatePart: PartEstimator): unknown {
  if (Array.isArray(value)) return messagesForEstimate(value, estimatePart);
  const input = objectRecord(value);
  if (!input) return value;
  if (Array.isArray(input.prompt)) return { ...input, prompt: messagesForEstimate(input.prompt, estimatePart) };
  if (Array.isArray(input.messages)) return { ...input, messages: messagesForEstimate(input.messages, estimatePart) };
  if (Array.isArray(input.content)) return { ...input, content: input.content.map(estimatePart) };
  return estimatePart(value);
}

/** Estimate a component without charging the request framing again. */
export function estimateContentTokens(value: unknown) {
  const { encoded, binaryTokens } = measureInput(value);
  return estimateTextTokens(encoded) + binaryTokens;
}

/** Monetary limits reserve UTF-8 bytes for text and schemas, and visual tokens for images. */
export function estimateAdmissionInput(prompt: unknown, tools?: readonly unknown[]) {
  const { encoded, binaryTokens } = measureInput(tools?.length ? { prompt, tools } : prompt);
  return Buffer.byteLength(encoded, "utf8") + binaryTokens;
}

function measureInput(value: unknown) {
  let binaryTokens = 0;
  const estimatePart = (value: unknown): unknown => {
    const part = objectRecord(value);
    if (!part) return value;
    if (part.type === "tool-result") {
      const output = objectRecord(part.output);
      if (output?.type === "content" && Array.isArray(output.value)) {
        return { ...part, output: { ...output, value: output.value.map(estimatePart) } };
      }
      return value;
    }
    const data = imagePartData(part);
    if (data === undefined) {
      if (part.type !== "file" || !(part.data instanceof Uint8Array || part.data instanceof ArrayBuffer)) return value;
      binaryTokens += part.data.byteLength;
      return { ...part, data: "[binary attachment]" };
    }
    binaryTokens += estimateImageTokens(data);
    // Replace the payload before serialization, including Node Buffers whose
    // toJSON would otherwise expand every byte into a number.
    return { ...part, [part.type === "image" ? "image" : "data"]: "[image attachment]" };
  };
  const encoded = JSON.stringify(shapeForEstimate(value, estimatePart), (_key, item) => {
    if (item instanceof Uint8Array) { binaryTokens += item.byteLength; return `[binary attachment: ${item.byteLength} bytes]`; }
    return item;
  });
  return { encoded: encoded ?? "", binaryTokens };
}
