import { execFile } from "node:child_process";
import path from "node:path";
import { t } from "@/lib/locale";
import { ApiError } from "@/lib/server/api-error";

const platform = `ripgrep-${process.platform}-${process.arch}`;
const executable = path.join(/* turbopackIgnore: true */ process.cwd(), "node_modules", "@vscode", platform,
  "bin", process.platform === "win32" ? "rg.exe" : "rg");

export class InvalidRegexError extends ApiError {
  constructor() {
    super({ code: "VALIDATION_ERROR", message: t("server.projectBrowse.invalidRegex") });
  }
}

function run(pattern: string, input: Buffer, timeout: number, signal?: AbortSignal) {
  // Whole-input anchors and disabling multiline mode would make the results
  // depend on the batch boundaries. Ignore escaped punctuation in flag groups.
  if (pattern.includes("\0") || Buffer.from(pattern).toString() !== pattern ||
      /\\[Az]/.test(pattern.replaceAll("\\\\", "")) ||
      /\(\?[imsRUux]*-[imsRUux]*m/.test(pattern.replace(/\\./gu, "_").replace(/\s/g, ""))) throw new InvalidRegexError();
  // Only pass authorized text via stdin. No file arguments, config, shell or PCRE.
  const args = ["--no-config", "--encoding", "none", "--crlf", "--color", "never", "--only-matching",
    "--byte-offset", "--regex-size-limit", "4M", "--dfa-size-limit", "4M", "--regexp", pattern, "--", "-"];
  return new Promise<Buffer>((resolve, reject) => {
    let inputError: Error | undefined;
    const child = execFile(executable, args, {
      encoding: "buffer", signal, timeout, windowsHide: true, maxBuffer: 12 * 1024 * 1024,
      env: { SystemRoot: process.env.SystemRoot, NODE_ENV: process.env.NODE_ENV },
    }, (error, stdout) => {
      if (signal?.aborted) reject(signal.reason);
      else if (error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        reject(new ApiError({ code: "PAYLOAD_TOO_LARGE", message: t("server.projectBrowse.regexOutput") }));
      } else if (error?.killed) reject(new ApiError({ code: "TIMEOUT", message: t("server.projectBrowse.regexTimeout") }));
      else if (error?.code === 2) reject(new InvalidRegexError());
      else if (inputError || (error && error.code !== 1)) {
        reject(new ApiError({ code: "SERVICE_UNAVAILABLE", message: t("server.projectBrowse.regexUnavailable") }));
      } else resolve(stdout);
    });
    child.stdin?.on("error", error => { inputError = error; });
    child.stdin?.end(input);
  });
}

// Output records are byte-offset:match followed by CRLF. Consume them lazily
// across pages, converting only the next span of UTF-8 to UTF-16 per match.
function* positions(input: Buffer, output: Buffer, ends: number[]) {
  let file = 0, previous = 0, index = 0;
  for (let start = 0; start < output.length;) {
    const colon = output.indexOf(58, start);
    const newline = output.indexOf(10, colon + 1);
    const offset = Number(output.toString("ascii", start, colon));
    const recordEnd = output[newline - 1] === 13 ? newline - 1 : newline;
    const end = offset + recordEnd - colon - 1;
    if (colon < start || newline < 0 || !Number.isSafeInteger(offset) || offset < previous ||
        offset >= input.length || end < offset || end > input.length ||
        !output.subarray(colon + 1, recordEnd).equals(input.subarray(offset, end))) throw new InvalidRegexError();
    start = newline + 1;
    while (offset >= ends[file]) { previous = ends[file++]; index = 0; }
    // rg can emit empty matches at interior byte boundaries. Byte-mode
    // expressions splitting a character cannot be addressed in project text.
    if ((input[offset] & 0xc0) === 0x80 || (input[end] & 0xc0) === 0x80) {
      if (offset === end) continue;
      throw new InvalidRegexError();
    }
    index += input.toString("utf8", previous, offset).length;
    previous = offset;
    yield { file, index, length: input.toString("utf8", offset, end).length };
  }
}

export async function regexMatches(files: { text: string }[], pattern: string, timeout: number, signal?: AbortSignal) {
  const ends: number[] = [];
  let size = 0;
  const chunks = files.map(({ text }) => {
    const chunk = Buffer.from(!text || text.endsWith("\n") ? text : text + "\n");
    ends.push(size += chunk.length);
    return chunk;
  });
  const input = Buffer.concat(chunks, size);
  const output = await run(pattern, input, timeout, signal);
  return positions(input, output, ends);
}
