import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import type { JSONReport, JSONReportSpec, JSONReportSuite } from "@playwright/test/reporter";
import JSZip from "jszip";
import playwrightConfig from "../../playwright.config.ts";
import { EVAL_PLAN } from "../helpers/eval-records";
import { createTempDirectory } from "../helpers/temp-directory";

test("browser suites that own their servers build once without starting a shared service", () => {
  const { root, remove } = createTempDirectory("ria-browser-build-");
  try {
    mkdirSync(join(root, "node_modules/typescript/bin"), { recursive: true });
    mkdirSync(join(root, "scripts"));
    copyFileSync(resolve("scripts/prepare-browser-runtime.mjs"), join(root, "scripts/prepare-browser-runtime.mjs"));
    const step = (name: string) => `
      const env = process.env;
      if (env.APP_RUNTIME !== "test" || env.RIA_REAL_API_KEY || env.OPENROUTER_API_KEY || env.DEEPSEEK_API_KEY) process.exit(7);
      for (const value of [env.LOCAL_DATABASE_FILE, env.RIA_CACHE_DIRECTORY, env.MEDIA_DIRECTORY]) {
        if (!value.startsWith(process.cwd()) || !value.includes("e2e-")) process.exit(8);
      }
      console.log("stage", process.argv.includes("--migrate") ? "service" : "${name}");
      if (env.FAIL_STAGE === "${name}") process.exit(9);
    `;
    writeFileSync(join(root, "node_modules/typescript/bin/tsc"), step("migrator"));
    writeFileSync(join(root, "scripts/build-terminal-supervisor.mjs"), step("supervisor"));
    writeFileSync(join(root, "scripts/run-with-local-db.mjs"), step("build"));
    writeFileSync(join(root, "scripts/prepare-desktop.mjs"), step("prepare"));
    const probe = `
      import { execSync } from "node:child_process";
      import config from ${JSON.stringify(new URL("../../playwright.config.ts", import.meta.url).href)};
      import setup from ${JSON.stringify(new URL("../e2e/global.setup.ts", import.meta.url).href)};
      const { webServer, use } = await config;
      console.log(webServer ? "shared service" : "isolated services");
      if (webServer) {
        execSync(webServer.command, { env: { ...process.env, ...webServer.env }, stdio: "inherit", windowsHide: true });
      }
      setup({ webServer, projects: [{ use }] });
    `;
    const run = (suite: string, fail = "") => spawnSync(process.execPath, [
      "--import", new URL("../helpers/register-typescript.ts", import.meta.url).href, "--input-type=module", "-e", probe,
    ], {
      cwd: root, encoding: "utf8", windowsHide: true,
      env: { ...process.env, RIA_ON_DEMAND: suite, FAIL_STAGE: fail, RIA_REAL_API_KEY: "fixture", OPENROUTER_API_KEY: "fixture", DEEPSEEK_API_KEY: "fixture" },
    });
    const shared = run("");
    assert.equal(shared.status, 0, shared.stderr);
    const preparation = ["stage migrator", "stage supervisor", "stage build", "stage prepare"];
    assert.deepEqual(shared.stdout.trim().split(/\r?\n/), ["shared service", ...preparation, "stage service"]);
    for (const suite of ["visual", "perf", "real"]) {
      const isolated = run(suite);
      assert.equal(isolated.status, 0, isolated.stderr);
      assert.deepEqual(isolated.stdout.trim().split(/\r?\n/), ["isolated services", ...preparation]);
    }
    const failure = run("visual", "build");
    assert.notEqual(failure.status, 0);
    assert.match(failure.stdout, /stage build/);
    assert.doesNotMatch(failure.stdout, /stage prepare/);
  } finally { remove(); }
});

test("real model recovery rejects missing arguments and a reused output before requesting credentials", () => {
  const { root, remove } = createTempDirectory("ria-eval-resume-");
  try {
    const history = join(root, "prior.jsonl");
    writeFileSync(history, "previous run");
    const run = (...args: string[]) => spawnSync(process.execPath, [
      "scripts/on-demand.mjs", "real", "--provider", "openrouter", "--model", "fixture", ...args,
    ], {
      encoding: "utf8", windowsHide: true,
      env: { ...process.env, RIA_REAL_API_KEY: "", RIA_EVAL_OUT: history, RIA_EVAL_RESUME_FROM: "" },
    });
    for (const args of [["--resume-from"], ["--resume-from="], ["--resume-from", "--workers=1"], ["--max-usd"]]) {
      const result = run(...args);
      assert.equal(result.status, 2);
      assert.match(result.stderr, /requires a value/);
    }
    const reused = run("--resume-from", history);
    assert.equal(reused.status, 2);
    assert.match(reused.stderr, /new RIA_EVAL_OUT/);
    assert.equal(readFileSync(history, "utf8"), "previous run");
  } finally { remove(); }
});

test("real model listings expose all evaluation groups by tag without a key or service", () => {
  function specs(suite: JSONReportSuite): JSONReportSpec[] {
    return [...suite.specs, ...(suite.suites ?? []).flatMap(specs)];
  }
  function list(tag?: string) {
    const extra = tag ? ["-g", tag] : [];
    const listed = spawnSync(process.execPath, ["scripts/on-demand.mjs", "real", "--list", "--reporter=json", ...extra], {
      encoding: "utf8", windowsHide: true,
      env: { ...process.env, RIA_REAL_PROVIDER: "", RIA_REAL_MODEL: "", RIA_REAL_API_KEY: "", RIA_EVAL_REPEATS: "1" },
    });
    assert.equal(listed.status, 0, listed.stderr);
    assert.match(listed.stdout, /@real/);
    assert.doesNotMatch(listed.stdout, /Real-model scenarios with|Creating an optimized production build/);
    const report: JSONReport = JSON.parse(listed.stdout);
    const selected = report.suites.flatMap(specs);
    if (!tag) {
      const ids = selected.filter(spec => spec.title.includes("@eval")).flatMap(spec => spec.tests.flatMap(entry => {
        const plan = entry.annotations.filter(a => a.type === EVAL_PLAN);
        assert.equal(plan.length, 1, spec.title);
        const { repeats, scenarios } = JSON.parse(plan[0].description!);
        assert.equal(repeats, 1, spec.title);
        assert.ok(Array.isArray(scenarios) && scenarios.length && scenarios.every(id => typeof id === "string" && id.trim()), spec.title);
        return scenarios;
      }));
      assert.equal(ids.length, 118);
      assert.equal(new Set(ids).size, ids.length, "a scenario may only appear in one test");
    }
    return selected.map(spec => spec.title);
  }
  const evaluations = list().filter(line => line.includes("@eval"));
  assert.equal(evaluations.length, 94);
  assert.equal(new Set(evaluations).size, evaluations.length);
  assert.equal(evaluations.filter(line => line.includes("@baseline")).length, 12);
  for (const line of evaluations) {
    const tags = line.split(" ").filter(word => word.startsWith("@"));
    assert.ok(tags.includes("@real"), line);
    assert.ok(tags.some(tag => !["@real", "@eval", "@baseline", "@practical"].includes(tag)), line);
    assert.equal(new Set(tags).size, tags.length, line);
  }
  assert.deepEqual(evaluations.filter(line => line.includes("@workflow")), evaluations.filter(line => line.includes("workflow: ")));

  const comparisons = evaluations.filter(line => /@subagent-context|@handoff-transfer/.test(line));
  assert.equal(comparisons.length, 15);
  assert.deepEqual(list("@context-modes"), comparisons);
  const modes = ["fresh", "summary", "fork"];
  for (const [group, tasks] of [
    ["subagent-context", ["review", "revision", "lookup"]],
    ["handoff-transfer", ["catalog", "comparison"]],
  ] as const) {
    const cases = comparisons.filter(line => line.includes("@" + group));
    assert.equal(cases.length, tasks.length * modes.length);
    for (const task of tasks) for (const mode of modes) {
      const matches = cases.filter(line => line.includes("@task-" + task) && line.includes("@mode-" + mode));
      assert.equal(matches.length, 1, `${group} ${task} ${mode}`);
      assert.ok(matches[0].includes(`${group}-${task}-${mode} `));
      assert.ok(matches[0].includes("@delegation"));
      assert.doesNotMatch(matches[0], /@baseline|@practical/);
    }
  }
  const review = list("(?=.*@task-review)(?=.*@mode-fork)");
  assert.equal(review.length, 1);
  assert.match(review[0], /subagent-context-review-fork /);

  const practical = evaluations.filter(line => line.includes("@practical"));
  assert.equal(practical.length, 33);
  assert.deepEqual(list("@practical"), practical);
  assert.ok(practical.every(line => !line.includes("@baseline")));
  for (const [tag, count] of Object.entries({
    "@terminal-operations": 14, "@workspace-tasks": 8, "@report-analysis": 14, "@build-diagnostics": 4,
    "@project-verification": 2, "@edit-conflict": 2, "@document-revision": 1, "@toolchain": 1, "@handoff-verification": 2,
  })) assert.equal(practical.filter(line => line.includes(tag)).length, count, tag);
  assert.equal(practical.filter(line => line.includes("@delegation") && line.includes("@terminal-evidence")).length, 1);
  const combined = list("@terminal-operations|@workspace-tasks");
  assert.equal(combined.length, 19, "the three repairs belong to both groups and must run only once");
  assert.deepEqual(combined, practical.filter(line => line.includes("@terminal-operations") || line.includes("@workspace-tasks")));
});

test("a first browser failure preserves a trace, screenshot and reports without retrying", { timeout: 45_000 }, async () => {
  const configuration = await playwrightConfig;
  const { root, remove } = createTempDirectory("ria-browser-diagnostics-");
  try {
    assert.equal(configuration.retries, 0);
    assert.ok(Array.isArray(configuration.reporter));
    const jsonFile = join(root, "results.json");
    const htmlDirectory = join(root, "report");
    const config = {
      testDir: root, outputDir: join(root, "artifacts"), workers: 1,
      timeout: 10_000, expect: { timeout: 100 }, retries: configuration.retries,
      reporter: configuration.reporter.map(reporter => reporter[0] === "html"
        ? ["html", { outputFolder: htmlDirectory, open: "never" }]
        : reporter[0] === "json" ? ["json", { outputFile: jsonFile }] : ["line"]),
      use: { trace: configuration.use.trace, screenshot: configuration.use.screenshot, headless: true },
    };
    writeFileSync(join(root, "playwright.config.cjs"), `module.exports = ${JSON.stringify(config)};`);
    const serverEntry = join(root, "fixture-server.cjs");
    writeFileSync(serverEntry, `
      console.log('API_KEY=sk-diagnostics-fixture');
      console.log('isolated fixture server ready');
      require('node:http').createServer((request, response) => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ status: 'ok' }));
      }).listen(Number(process.env.PORT), '127.0.0.1');
    `);
    writeFileSync(join(root, "failure.spec.cjs"), `
      const { test: base, expect } = require(${JSON.stringify(resolve("node_modules/@playwright/test"))});
      const { startStandaloneServer } = require(${JSON.stringify(resolve("tests/helpers/standalone-server.ts"))});
      const test = base.extend({
        app: async ({}, use) => {
          const app = await startStandaloneServer({ serverEntry: ${JSON.stringify(serverEntry)} });
          try { await use(app); } finally { await app.close(); }
        }
      });
      test('first failure artifact probe', async ({ page }) => {
        await page.setContent('<h1>diagnostic target</h1>');
        await expect(page.locator('h1')).toHaveText('intentional mismatch');
      });
      test.beforeEach(async ({ app }) => { expect(app.origin).toContain('localhost'); });
    `);
    const result = spawnSync(process.execPath, [resolve("node_modules/playwright/cli.js"), "test", "--config", join(root, "playwright.config.cjs")], {
      cwd: resolve("."), windowsHide: true, encoding: "utf8", timeout: 30_000,
      env: { ...process.env, PLAYWRIGHT_HTML_OPEN: "never" },
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1, result.stderr || result.stdout);
    const report = JSON.parse(readFileSync(jsonFile, "utf8"));
    assert.equal(report.stats.unexpected, 1);
    assert.equal(report.stats.flaky, 0);
    const results = report.suites[0].specs[0].tests[0].results;
    assert.equal(results.length, 1, "a failed first attempt must not depend on a retry");
    assert.match(results[0].error?.message ?? "", /intentional mismatch/,
      `The probe must reach its intentional page assertion, rather than fail during fixture setup. Nested failure: ${(results[0].error?.message ?? result.stderr).slice(0, 8000)}`);
    const attachments = results[0].attachments;
    const trace = attachments.find(attachment => attachment.name === "trace");
    const screenshot = attachments.find(attachment => attachment.contentType === "image/png");
    assert.ok(trace?.path, "the failure must retain its trace");
    assert.ok(screenshot?.path, "the failure must retain its screenshot");
    const zip = await JSZip.loadAsync(readFileSync(trace.path));
    const traceFiles = Object.values(zip.files).filter(file => file.name.endsWith(".trace"));
    assert.ok(traceFiles.length > 0);
    const recorded = await Promise.all(traceFiles.map(file => file.async("string")));
    assert.ok(recorded.some(text => text.includes("diagnostic target")));
    assert.equal(readFileSync(screenshot.path).subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    const serverLog = attachments.find(attachment => attachment.name === "standalone-server-log");
    assert.ok(serverLog?.path, "failed fixture teardown must preserve its server log before cleanup");
    const log = readFileSync(serverLog.path, "utf8");
    assert.match(log, /isolated fixture server ready/);
    assert.match(log, /\[redacted\]/);
    assert.ok(!log.includes("sk-diagnostics-fixture"));
    assert.ok(existsSync(join(htmlDirectory, "index.html")));
  } finally { remove(); }
});
