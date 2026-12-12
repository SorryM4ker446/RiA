import { execFile } from "node:child_process";
import path from "node:path";

/** Find matching input files using only in-memory text that RiA has already authorized. */
export async function ripgrepCandidates<T extends { text: string }>(files: T[], literal: string, timeout: number, signal?: AbortSignal) {
  if (!files.length || literal.includes("\0") || Buffer.from(literal).toString() !== literal) return files;
  const platform = `ripgrep-${process.platform}-${process.arch}`;
  const executable = path.join(/* turbopackIgnore: true */ process.cwd(), "node_modules", "@vscode", platform,
    "bin", process.platform === "win32" ? "rg.exe" : "rg");
  const chunks: Buffer[] = [];
  const ends: number[] = [];
  let size = 0;
  for (const file of files) {
    const chunk = Buffer.from(file.text.endsWith("\n") ? file.text : `${file.text}\n`);
    chunks.push(chunk);
    ends.push(size += chunk.length);
  }
  // A single submatch per line keeps dense lines from producing a list of millions of offsets.
  // RiA locates individual occurrences in candidate files, preserving UTF-16 columns and snippets.
  const pattern = `${literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}.*$`;
  const args = ["--no-config", "--encoding", "none", "--json", "--regexp", pattern, "--", "-"];
  try {
    const output = await new Promise<string>((resolve, reject) => {
      let inputError: Error | undefined;
      const child = execFile(executable, args, {
        signal, timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
        env: { SystemRoot: process.env.SystemRoot, NODE_ENV: process.env.NODE_ENV },
      }, (error, stdout) => {
        if (inputError) reject(inputError);
        else if (!error || error.code === 1) resolve(stdout);
        else reject(error);
      });
      // The child can exit before it has consumed stdin, for example if its output budget is reached.
      child.stdin?.on("error", error => { inputError = error; });
      child.stdin?.end(Buffer.concat(chunks, size));
    });
    const matching = new Set<T>();
    let index = 0;
    for (const line of output.split("\n")) {
      if (!line) continue;
      const record = JSON.parse(line);
      if (record.type !== "match") continue;
      const offset = record.data.absolute_offset;
      if (!Number.isSafeInteger(offset) || offset < 0 || offset >= size) return files;
      while (ends[index] <= offset) index++;
      matching.add(files[index]);
    }
    return [...matching];
  } catch {
    signal?.throwIfAborted();
    // Missing platform binaries and oversized native output retain exact matching.
    return files;
  }
}
