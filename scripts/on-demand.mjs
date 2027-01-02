// Runs one of the on-demand suites: `visual` (the screenshot baseline in
// .visual-baseline/, compared or, with --update-snapshots, recorded), `perf`
// (timings of everyday interactions, printed and attached to the report), or
// `real` (scenarios against a real model provider, which cost money).
// Extra arguments go to Playwright.
//
// `real` takes the provider and model to use and an API key for each run;
// nothing about a provider is kept in the repository:
//
//   npm run test:real -- --provider deepseek --model deepseek-flash [--image-model <id>] [--max-usd 0.05] [playwright arguments]
//
// The run key overrides the selected preset's environment key. Custom hosts
// never inherit a preset credential. Prompt silently if a key is missing.
import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";

const SUITES = ["visual", "perf", "real"];
const [suite, ...rest] = process.argv.slice(2);
if (!SUITES.includes(suite)) { console.error(`Usage: node scripts/on-demand.mjs ${SUITES.join("|")} [playwright arguments]`); process.exit(2); }

/** Takes `--name value` (or `--name=value`) out of the arguments. */
function takeOption(args, name) {
  const index = args.findIndex(arg => arg === `--${name}` || arg.startsWith(`--${name}=`));
  if (index < 0) return undefined;
  const [flag] = args.splice(index, 1);
  const value = flag.includes("=") ? flag.slice(flag.indexOf("=") + 1) : args.splice(index, 1)[0];
  if (!value?.trim() || value.startsWith("-")) {
    console.error(`--${name} requires a value.`);
    process.exit(2);
  }
  return value;
}

/** Reads a line from the terminal without echoing it. */
function askHidden(question) {
  return new Promise((resolve, reject) => {
    const input = process.stdin;
    if (!input.isTTY) { reject(new Error("No terminal to ask for the key: set RIA_REAL_API_KEY instead.")); return; }
    process.stdout.write(question);
    input.setRawMode(true);
    input.resume();
    input.setEncoding("utf8");
    let value = "";
    const onData = chunk => {
      for (const char of chunk) {
        if (char === "\r" || char === "\n") {
          input.setRawMode(false); input.pause(); input.off("data", onData);
          process.stdout.write("\n");
          resolve(value);
          return;
        }
        if (char === "\u0003") { process.stdout.write("\n"); process.exit(130); }
        if (char === "\u007f" || char === "\b") value = value.slice(0, -1);
        else value += char;
      }
    };
    input.on("data", onData);
  });
}

const env = { ...process.env, RIA_ON_DEMAND: suite, RIA_REAL_API_KEY: "" };
async function configureRealProvider() {
  const selected = takeOption(rest, "provider") ?? process.env.RIA_REAL_PROVIDER;
  const model = takeOption(rest, "model") ?? process.env.RIA_REAL_MODEL;
  const baseURL = takeOption(rest, "base-url") ?? process.env.RIA_REAL_BASE_URL;
  const protocol = takeOption(rest, "protocol") ?? process.env.RIA_REAL_PROTOCOL;
  const maxUsd = takeOption(rest, "max-usd") ?? process.env.RIA_REAL_MAX_USD ?? "0.05";
  const resume = takeOption(rest, "resume-from");
  if (resume) env.RIA_EVAL_RESUME_FROM = resume;
  // Optional: an image model of the same provider, for the scenarios that make pictures.
  const imageModel = takeOption(rest, "image-model") ?? process.env.RIA_REAL_IMAGE_MODEL ?? "";
  if (rest.includes("--list") || rest.includes("--help") || rest.includes("-h")) return;
  const { realProvider, configuredRealKey } = await import("../tests/helpers/real-provider.ts");
  const { modelProviders, normalizeProviderApiKey } = await import("../electron/model-providers.ts");
  Object.assign(env, { RIA_REAL_PROVIDER: selected, RIA_REAL_MODEL: model, RIA_REAL_IMAGE_MODEL: imageModel,
    RIA_REAL_BASE_URL: baseURL, RIA_REAL_PROTOCOL: protocol });
  const { provider, gateway } = realProvider(env);
  if (!Number.isFinite(Number(maxUsd)) || !(Number(maxUsd) > 0)) { console.error("--max-usd must be a finite positive amount in US dollars."); process.exit(2); }
  if (env.RIA_EVAL_RESUME_FROM) {
    const output = env.RIA_EVAL_OUT ?? ".desktop-data/eval/latest.jsonl";
    if (existsSync(output) && statSync(output).size) {
      console.error("Choose a new RIA_EVAL_OUT before resuming evaluations.");
      process.exit(2);
    }
  }
  const target = gateway ? new URL(gateway.baseURL).origin : provider;
  const key = configuredRealKey(provider) ?? normalizeProviderApiKey(await askHidden(`API key for ${target} (not shown, not saved): `));
  if (!key) throw new Error("Expected an API key without spaces.");
  for (const { apiKeyEnv } of Object.values(modelProviders)) env[apiKeyEnv] = "";
  env.RIA_MODEL_GATEWAYS = "[]";
  console.log(`Real-model scenarios with ${provider} / ${model}${imageModel ? ` (pictures: ${imageModel})` : ""}, reserving against a $${maxUsd} run budget before each request.`);
  Object.assign(env, { RIA_REAL_PROVIDER: provider, RIA_REAL_MODEL: model, RIA_REAL_IMAGE_MODEL: imageModel, RIA_REAL_MAX_USD: maxUsd, RIA_REAL_API_KEY: key });
  // One at a time: the spending cap is counted as the scenarios run.
  if (!rest.some(arg => arg.startsWith("--workers"))) rest.push("--workers=1");
}
if (suite === "real") {
  try { await configureRealProvider(); }
  catch (error) { console.error(error.message); process.exit(2); }
}
const cli = createRequire(import.meta.url).resolve("@playwright/test/cli");
const result = spawnSync(process.execPath, [cli, "test", ...rest], { stdio: "inherit", env });
process.exit(result.status ?? 1);
