import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { copyStandaloneDirectory, isRedundantDesktopSource, prismaRuntimeFilter } from "./desktop-copy.mjs";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const standaloneDirectory = join(repositoryRoot, ".next", "standalone");
const runtimeDirectory = join(repositoryRoot, ".desktop-runtime");
const expectedRuntimeDirectory = resolve(repositoryRoot, ".desktop-runtime");

if (!existsSync(join(standaloneDirectory, "server.js"))) {
  throw new Error("Next.js standalone output is missing. Run the desktop build first.");
}
if (resolve(runtimeDirectory) !== expectedRuntimeDirectory || dirname(runtimeDirectory) !== repositoryRoot) {
  throw new Error(`Refusing to replace unexpected runtime directory: ${runtimeDirectory}`);
}

// Fail before replacing anything if tracing captured application data or another package.
for (const forbidden of [".desktop-data", ".desktop-runtime", "out"]) {
  if (existsSync(join(standaloneDirectory, forbidden))) {
    throw new Error(`Standalone output contains ${forbidden}; fix runtime file tracing before preparing a desktop bundle.`);
  }
}

// Next traces the instrumentation entry without route-specific excludes.
const developmentEntries = new Set([
  ".agents", ".claude", ".commit-batches", ".git", ".github", ".idea", ".tmp-verify",
  ".visual-baseline", ".vscode", "blob-report", "coverage", "installer", "output",
  "playwright-report", "test-results",
]);

const includeEngine = prismaRuntimeFilter(standaloneDirectory, repositoryRoot);
const legacyVideos = join(runtimeDirectory, "public", "generated-videos");
if (existsSync(legacyVideos) && readdirSync(legacyVideos).length > 0) {
  throw new Error("Legacy generated videos exist in .desktop-runtime/public/generated-videos. Back them up outside the runtime and configure LEGACY_VIDEO_DIRECTORY before rebuilding; refusing to discard them.");
}
rmSync(runtimeDirectory, { recursive: true, force: true });
mkdirSync(runtimeDirectory, { recursive: true });
copyStandaloneDirectory(standaloneDirectory, runtimeDirectory, {
  filter: (source, entry, target) => {
    const name = basename(source);
    const path = relative(runtimeDirectory, target);
    return !/^\.env(?:\.|$)/i.test(name) && name !== "generated-videos" &&
      !(dirname(source) === standaloneDirectory && developmentEntries.has(name)) &&
      (entry.isDirectory() || (!isRedundantDesktopSource(path) && includeEngine(path)));
  },
});

const publicDirectory = join(repositoryRoot, "public");
if (existsSync(publicDirectory)) {
  cpSync(publicDirectory, join(runtimeDirectory, "public"), { recursive: true, filter: (source) => basename(source) !== "generated-videos" });
}

const staticDirectory = join(repositoryRoot, ".next", "static");
cpSync(staticDirectory, join(runtimeDirectory, ".next", "static"), { recursive: true });

const prismaRuntimeDirectory = join(runtimeDirectory, "prisma");
mkdirSync(prismaRuntimeDirectory, { recursive: true });
cpSync(join(repositoryRoot, "src", "db", "migrations"), join(prismaRuntimeDirectory, "migrations"), {
  recursive: true,
});
cpSync(join(repositoryRoot, "src", "db", "schema.prisma"), join(prismaRuntimeDirectory, "schema.prisma"));

for (const prismaDirectory of [".prisma/client", "@prisma/client"]) {
  const source = join(repositoryRoot, "node_modules", ...prismaDirectory.split("/"));
  const target = join(runtimeDirectory, "node_modules", ...prismaDirectory.split("/"));
  if (!existsSync(target)) {
    mkdirSync(dirname(target), { recursive: true });
    cpSync(source, target, { recursive: true, filter: (_source, destination) => includeEngine(relative(runtimeDirectory, destination)) });
  }
}

const packageJson = JSON.parse(readFileSync(join(repositoryRoot, "package.json"), "utf8"));
const migrations = readdirSync(join(repositoryRoot, "src", "db", "migrations"), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();
writeFileSync(
  join(runtimeDirectory, "desktop-runtime.json"),
  `${JSON.stringify(
    {
      productName: packageJson.productName,
      version: packageJson.version,
      generatedAt: new Date().toISOString(),
      migrations,
    },
    null,
    2,
  )}\n`,
  "utf8",
);

console.log(`Prepared desktop runtime: ${relative(repositoryRoot, runtimeDirectory)}`);
