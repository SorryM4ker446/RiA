import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const checkoutRoot = resolve(fileURLToPath(import.meta.url), "..", "..");

const { resolveLocalDataPaths, resolveAppRuntime } = await import("../electron/data-paths.ts");
const { buildWorkspaceInventory } = await import("../electron/legacy-inventory.ts");

function fail(message) {
  console.error(`Local data inventory failed: ${message}`);
  process.exit(1);
}

function parseArguments(argv) {
  const databases = [];
  const mediaDirectories = [];
  let json = false;
  let pending = null;

  for (const token of argv) {
    if (pending) {
      if (token.startsWith("--")) fail(`${pending} requires a value.`);
      if (pending === "--database") databases.push(token);
      else mediaDirectories.push(token);
      pending = null;
      continue;
    }
    if (token === "--database" || token === "--media") {
      pending = token;
      continue;
    }
    if (token === "--json") {
      json = true;
      continue;
    }
    if (token === "--help" || token === "-h") {
      printUsage();
      process.exit(0);
    }
    if (token.startsWith("--")) fail(`Unknown option: ${token}`);
    // A bare path is treated as another database.
    databases.push(token);
  }
  if (pending) fail(`${pending} requires a value.`);
  if (databases.length !== mediaDirectories.length) {
    fail("Provide one --media directory for each --database file.");
  }
  return { databases, mediaDirectories, json };
}

function printUsage() {
  const paths = resolveLocalDataPaths(resolveAppRuntime(), checkoutRoot);
  console.log(`Usage: npm run workspace:inventory -- [--json] [--database <file> --media <directory>]...

Without arguments, scan all known local workspaces in read-only mode.
  Active runtime    ${paths.runtime}
  Database          ${paths.databaseFile}
  Media directory   ${paths.mediaDirectory}

Use --database and --media to scan only the specified locations.
The files and directories are paired in the order supplied.`);
}

function toAbsolute(value) {
  return isAbsolute(value) ? value : resolve(checkoutRoot, value);
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const STATE_LABELS = {
  absent: "not found",
  unreadable: "unreadable",
  empty: "no legacy accounts",
  single: "one legacy account",
  multiple: "multiple legacy accounts",
};

const DECISION_LABELS = {
  initialize: "initialize a local workspace",
  migrate: "ready to migrate",
  choose: "account selection required",
  review: "manual review required",
};

function printReport(report) {
  console.log(`Local data inventory (read-only)  Generated at ${report.generatedAt}`);
  report.datasets.forEach((dataset, index) => {
    console.log(`\n[${index}] ${dataset.databaseFile}`);
    console.log(`    State: ${STATE_LABELS[dataset.state] ?? dataset.state}  Size: ${formatBytes(dataset.byteSize)}`);
    if (dataset.unreadableReason) console.log(`    Reason: ${dataset.unreadableReason}`);
    if (dataset.state === "absent") return;
    for (const owner of dataset.owners) {
      const counts = owner.counts;
      const summary = [
        `Chats: ${counts.chats}`,
        `Messages: ${counts.messages}`,
        `Memories: ${counts.memories}`,
        `Tasks: ${counts.tasks}`,
        `Media assets: ${counts.mediaAssets}`,
        `Documents: ${counts.knowledgeDocuments}`,
        `Model requests: ${counts.modelRequests}`,
        `Preferences: ${counts.preferences}`,
      ].join("  ");
      const marker = owner.hasBusinessData ? "has data" : "empty (placeholder account)";
      console.log(`    - ${owner.id} <${owner.email ?? "no email"}>  Created: ${owner.createdAt ?? "unknown"}  ${marker}`);
      console.log(`      ${summary}`);
    }
    if (dataset.owners.length === 0 && dataset.state !== "empty") console.log("    - No account records available");
    if (dataset.media.directory) {
      const media = dataset.media;
      console.log(
        `    Media: ${media.available ? `files: ${media.fileCount}, size: ${formatBytes(media.totalBytes)}${media.truncated ? " (partial count)" : ""}` : "unavailable"}${
          media.skippedLinks ? `, skipped links: ${media.skippedLinks}` : ""
        }`,
      );
      console.log(`      ${media.directory}`);
    }
  });

  const decision = report.decision;
  console.log(`\nDecision: ${DECISION_LABELS[decision.action] ?? decision.action}`);
  console.log(`  ${decision.reason}`);
  if (decision.action === "migrate") {
    console.log(`  Keep account ${decision.ownerId} from dataset [${decision.datasetIndex}]`);
  }
  if (decision.action === "choose") {
    for (const candidate of decision.candidates) {
      console.log(`  Candidate: account ${candidate.ownerId} from dataset [${candidate.datasetIndex}]`);
    }
  }
}

const options = parseArguments(process.argv.slice(2));

const ALL_RUNTIMES = ["web", "desktop", "test"];

/**
 * Known locations are keyed by database file, and each one keeps the media
 * directory that belongs to its own runtime instead of the active runtime.
 */
function describeKnownWorkspaces() {
  const byDatabase = new Map();
  for (const runtime of ALL_RUNTIMES) {
    const paths = resolveLocalDataPaths(runtime, checkoutRoot);
    byDatabase.set(paths.databaseFile, {
      databaseFile: paths.databaseFile,
      mediaDirectory: existsSync(paths.mediaDirectory) ? paths.mediaDirectory : null,
    });
  }
  const active = resolveAppRuntime();
  const ordered = [resolveLocalDataPaths(active, checkoutRoot).databaseFile, ...byDatabase.keys()];
  const seen = new Set();
  return ordered
    .filter((databaseFile) => {
      if (seen.has(databaseFile)) return false;
      seen.add(databaseFile);
      return true;
    })
    .map((databaseFile) => byDatabase.get(databaseFile));
}

let datasets;
if (options.databases.length > 0) {
  datasets = options.databases.map((databaseFile, index) => ({
    databaseFile: toAbsolute(databaseFile),
    mediaDirectory: toAbsolute(options.mediaDirectories[index]),
  }));
} else {
  datasets = describeKnownWorkspaces();
}

const report = buildWorkspaceInventory({ datasets, locale: "en-US" });

if (options.json) console.log(JSON.stringify(report, null, 2));
else printReport(report);
