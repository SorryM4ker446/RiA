import { defineConfig, devices } from "@playwright/test";
import { resolve } from "node:path";
import { browserWorkspaceEnvironment, getE2ERun, removeE2EWorkspace } from "./tests/helpers/e2e-run";
import { TEST_ACCESS_TOKEN } from "./tests/helpers/workspace-entry";

export default (async () => {
  // Workers inherit the run; only the runner process that created it owns its workspace.
  const ownsRun = process.env.RIA_E2E_RUN_ID === undefined;
  const run = await getE2ERun();
  // The runner exits after the web server has stopped, so the database is closed by then.
  if (ownsRun) process.once("exit", () => removeE2EWorkspace(run.directory));
  // The desktop window suite has its own config and starts isolated services.
  // Three other suites run only on demand, never in an ordinary or CI run: the
  // screenshot baseline (`npm run test:visual`), whose pixels depend on the
  // machine's fonts and graphics and so stay in a local, git-ignored folder;
  // the performance baseline (`npm run test:perf`), which measures rather
  // than passes or fails on a shared runner's timing; and the real-model
  // scenarios (`npm run test:real`), which call a provider and cost money.
  const onDemand = process.env.RIA_ON_DEMAND;
  const isolatedServices = onDemand === "visual" || onDemand === "perf" || onDemand === "real";
  return defineConfig({
    testDir: "./tests/e2e",
    testIgnore: ["desktop-*.spec.ts", "chat-window.spec.ts"],
    ...(onDemand === "visual" ? { grep: /@visual/, snapshotPathTemplate: "{testDir}/../../.visual-baseline/{arg}{ext}" }
      : onDemand === "perf" ? { grep: /@perf/ }
      : onDemand === "real" ? { grep: /@real/ }
      : { grepInvert: /@visual|@perf|@real|@desktop/ }),
    outputDir: resolve(run.resultsDirectory, "artifacts"),
    reporter: [
      ["list"],
      ["html", { outputFolder: run.reportDirectory, open: "never" }],
      ["json", { outputFile: resolve(run.resultsDirectory, "results.json") }],
      ...(onDemand === "real" ? [["./tests/helpers/eval-reporter.ts"] as [string]] : []),
    ],
    metadata: { runId: run.id, origin: run.origin },
    retries: 0,
    workers: process.env.CI ? 2 : undefined,
    timeout: 45_000,
    expect: {
      timeout: 10_000,
      toHaveScreenshot: { animations: "disabled", caret: "hide", maxDiffPixelRatio: 0.002 },
    },
    // Installs the access cookie for the suite that shares one web server.
    globalSetup: "./tests/e2e/global.setup.ts",
    use: {
      locale: "zh-CN",
      // The application resolves its own origin as `localhost`, so the suite uses
      // that name too; a cookie stored for `127.0.0.1` would never be sent.
      baseURL: run.origin,
      storageState: run.storageState,
      trace: "retain-on-failure",
      screenshot: "only-on-failure",
    },
    // On-demand fixtures launch and supervise their own services. Their
    // build belongs in global setup, before any fixture waits for readiness.
    webServer: isolatedServices ? undefined : {
      // Development hot reloads can reset a page while other tests compile routes.
      command: "node scripts/prepare-browser-runtime.mjs && node scripts/run-with-local-db.mjs --migrate node .desktop-runtime/server.js",
      url: `${run.origin}/chat`,
      reuseExistingServer: false,
      timeout: 180_000,
      env: {
        ...browserWorkspaceEnvironment(run.directory),
        HOSTNAME: "127.0.0.1",
        PORT: String(run.port),
        LOCAL_ACCESS_TOKEN: TEST_ACCESS_TOKEN,
      },
    },
    projects: [
      {
        name: "chromium",
        use: { ...devices["Desktop Chrome"] },
      },
    ],
  });
})();
