import path from "node:path";
import { Worker } from "node:worker_threads";
import { ApiError } from "@/lib/server/api-error";
import { t } from "@/lib/locale";

const entryPoint = path.join(/* turbopackIgnore: true */ process.cwd(), "src", "lib", "project-files", "typescript-worker.cjs");
let running = 0;

/** Only the bundled compiler runs here. No project module paths, plugins or environment. */
export async function runTypeScript(data: { operation: string } & Record<string, unknown>, budget: number, signal?: AbortSignal) {
  if (running >= 2) throw new ApiError({ code: "RATE_LIMITED", message: t("server.navigation.busy") });
  const formatting = data.operation === "format";
  const unavailable = () => new ApiError({ code: "SERVICE_UNAVAILABLE", message: t(formatting ? "server.format.failed" : "server.navigation.unavailable") });
  signal?.throwIfAborted();
  let worker: Worker;
  try {
    worker = new Worker(entryPoint, { workerData: data, execArgv: [], env: {},
      resourceLimits: { maxOldGenerationSizeMb: 384, maxYoungGenerationSizeMb: 32 } });
  } catch { throw unavailable(); }
  try {
    running++;
    return await new Promise<unknown>((resolve, reject) => {
      const abort = () => finish(signal?.reason ?? new DOMException("Aborted", "AbortError"));
      const timer = setTimeout(() => finish(new ApiError({ code: "TIMEOUT", message: t(formatting ? "server.format.failed" : "server.navigation.timeout") })), budget);
      function finish(error?: unknown, result?: unknown) {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (error) reject(error); else resolve(result);
      }
      worker.once("message", message => finish(undefined, message));
      worker.once("error", () => finish(unavailable()));
      worker.once("exit", () => finish(unavailable()));
      signal?.addEventListener("abort", abort, { once: true });
    });
  } finally {
    try { await worker.terminate(); } finally { running--; }
  }
}
