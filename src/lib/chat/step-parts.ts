import type { ModelMessage } from "ai";
import { estimateImageTokens, imagePartData } from "@/lib/models/input-size";

type MediaStats = { count: number; encodedBytes: number; visualTokens: number };
export const encodedImageBytes = (bytes: number) => 4 * Math.ceil(bytes / 3);

export function stepImageStats(messages: ModelMessage[]): MediaStats {
  const stats = { count: 0, encodedBytes: 0, visualTokens: 0 };
  const add = (part: unknown) => {
    const data = imagePartData(part);
    if (data === undefined) return;
    stats.count++;
    stats.encodedBytes += typeof data === "string" ? 4 * Math.ceil(data.length / 4) : encodedImageBytes(data.byteLength);
    stats.visualTokens += estimateImageTokens(data);
  };
  for (const message of messages) {
    if (typeof message.content === "string") continue;
    for (const part of message.content) {
      if (part.type === "tool-result" && part.output.type === "content") part.output.value.forEach(add);
      else add(part);
    }
  }
  return stats;
}

// Only parts generated here carry project authority. A pasted prefix is ordinary user text.
const rulePaths = new WeakMap<object, string>();
export function scopedRulePath(part: object) { return rulePaths.get(part); }
const scopedRulesPrefix = "Scoped workspace AGENTS.md rules. Apply only under the stated directory, subject to the user's request and tool permissions.\n";

export function scopedRulePart(directory: string, instructions: unknown) {
  const part = { type: "text" as const, text: scopedRulesPrefix + JSON.stringify(instructions) };
  const files = (instructions as { files?: { path?: string }[] }).files;
  const path = Array.isArray(files) && files.at(-1)?.path;
  rulePaths.set(part, typeof path === "string" ? path : directory + "/AGENTS.md");
  return part;
}
