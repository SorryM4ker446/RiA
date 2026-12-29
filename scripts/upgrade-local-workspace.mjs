import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const checkoutRoot = resolve(fileURLToPath(import.meta.url), "..", "..");

const { resolveAppRuntime, resolveLocalDataPaths } = await import("../electron/data-paths.ts");
const { planWorkspaceUpgrade, prepareWorkspaceUpgrade, restoreLatestWorkspaceSnapshot } =
  await import("../electron/workspace-upgrade-core.ts");
const { LEGACY_INVENTORY_VERSION } = await import("../electron/legacy-inventory.ts");

function printUsage() {
  const runtime = resolveAppRuntime();
  const paths = resolveLocalDataPaths(runtime, checkoutRoot);
  console.log(`Usage: node --import ./tests/helpers/register-typescript.ts scripts/upgrade-local-workspace.mjs [options]

By default, report the upgrade plan without modifying the database.

Options:
  --status              Preview the plan without writes, including a proposed --adopt choice
  --prepare             Create a pre-upgrade snapshot and record the account to keep
  --adopt <ownerId>     Override the saved choice for this run and prepare unless --status is set
  --restore             Restore the database from its latest pre-upgrade snapshot
  --json                Print the result as JSON

Runtime: ${runtime}
Database: ${paths.databaseFile}
Backup directory: ${paths.backupsDirectory}`);
}

function parseArguments(argv) {
  const options = { mode: "status", adopt: undefined, json: false };
  let preview = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--status") preview = true;
    else if (token === "--prepare") options.mode = "prepare";
    else if (token === "--restore") options.mode = "restore";
    else if (token === "--json") options.json = true;
    else if (token === "--adopt") {
      const next = argv[index + 1];
      if (!next || next.startsWith("--")) {
        console.error("--adopt requires a legacy account ID.");
        process.exit(1);
      }
      options.adopt = next;
      options.mode = "prepare";
      index += 1;
    } else if (token === "--help" || token === "-h") {
      printUsage();
      process.exit(0);
    } else {
      console.error(`Unknown option: ${token}`);
      process.exit(1);
    }
  }
  // The status command must stay read-only regardless of argument order.
  if (preview) options.mode = "status";
  return options;
}

const options = parseArguments(process.argv.slice(2));
const runtime = resolveAppRuntime();
const paths = resolveLocalDataPaths(runtime, checkoutRoot);
const mediaDirectory = existsSync(paths.mediaDirectory) ? paths.mediaDirectory : null;

const planInput = {
  locale: "en-US",
  adoptOwnerId: options.adopt,
  runtime,
  checkoutRoot,
  databaseFile: paths.databaseFile,
  mediaDirectory,
  backupsDirectory: paths.backupsDirectory,
};

function summarize(plan) {
  return {
    state: plan.state,
    needsConversion: plan.needsConversion,
    databaseFile: plan.databaseFile,
    backupDirectory: plan.backupsDirectory,
    adoptionOwner: plan.adoptionOwner ? { id: plan.adoptionOwner.id, email: plan.adoptionOwner.email } : null,
    snapshot: plan.snapshot ? plan.snapshot.directory : null,
    message: plan.message,
    datasets: plan.inventory.datasets.map((dataset) => ({
      databaseFile: dataset.databaseFile,
      state: dataset.state,
      owners: dataset.owners.map((owner) => ({ id: owner.id, hasBusinessData: owner.hasBusinessData })),
    })),
  };
}

if (options.mode === "restore") {
  const restored = restoreLatestWorkspaceSnapshot({
    locale: "en-US",
    databaseFile: paths.databaseFile,
    backupsDirectory: paths.backupsDirectory,
  });
  if (options.json) console.log(JSON.stringify(restored, null, 2));
  else {
    console.log(`Restored from snapshot: ${restored.restoredFrom}`);
    if (restored.replacedBackupFile) console.log(`Saved the previous database to ${restored.replacedBackupFile}`);
  }
  process.exit(0);
}

const plan = planWorkspaceUpgrade(planInput);

if (options.mode === "status") {
  if (options.json) console.log(JSON.stringify({ ...summarize(plan), inventoryVersion: LEGACY_INVENTORY_VERSION }, null, 2));
  else {
    console.log(`Local workspace upgrade plan (${runtime})`);
    console.log(`  Database: ${plan.databaseFile}`);
    console.log(`  Status: ${plan.state === "needs-review" ? "manual review required" : plan.needsConversion ? "conversion required" : "no conversion required"}`);
    console.log(`  ${plan.message}`);
    for (const dataset of plan.inventory.datasets) {
      console.log(`  - ${dataset.databaseFile}: ${dataset.state}, legacy accounts: ${dataset.owners.length}`);
      for (const owner of dataset.owners) {
        console.log(`      ${owner.id} <${owner.email ?? "no email"}> ${owner.hasBusinessData ? "has data" : "empty"}`);
      }
    }
  }
  process.exit(plan.state === "ready" ? 0 : 2);
}

const prepared = prepareWorkspaceUpgrade(plan);
if (options.json) console.log(JSON.stringify(summarize(prepared), null, 2));
else {
  console.log(prepared.message);
  if (prepared.snapshot) console.log(`Pre-upgrade snapshot: ${prepared.snapshot.directory}`);
  if (prepared.state === "ready") console.log("Next step: run the database migrations.");
}
process.exit(prepared.state === "ready" ? 0 : 2);
