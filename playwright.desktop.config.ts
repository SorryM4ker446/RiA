import { defineConfig } from "@playwright/test";
import { resolve } from "node:path";
import { getE2ERun } from "./tests/helpers/e2e-run";

// Run against npm run desktop:build. Each test owns its own Electron profile
// and standalone service. Concurrent foreground windows would steal focus.
export default (async () => {
  const run = await getE2ERun();
  return defineConfig({
    testDir: "./tests/e2e",
    testMatch: ["desktop-*.spec.ts", "chat-window.spec.ts"],
    grep: /@desktop|@perf/,
    workers: 1,
    retries: 0,
    timeout: 45_000,
    expect: { timeout: 10_000 },
    outputDir: resolve(run.resultsDirectory, "artifacts"),
    reporter: [["list"], ["json", { outputFile: resolve(run.resultsDirectory, "results.json") }]],
  });
})();
