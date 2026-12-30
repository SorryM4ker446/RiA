import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { hasNativeQueryEngine, isRedundantDesktopSource, isTemporaryPrismaEngine } from "./desktop-copy.mjs";
import { runtimeCacheDirectories } from "./desktop-package-hooks.mjs";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const runtimeDirectory = join(repositoryRoot, ".desktop-runtime");
const runtimeOnly = process.argv.includes("--runtime-only");
const explicitPackageDirectory = process.argv[2] && !runtimeOnly ? resolve(repositoryRoot, process.argv[2]) : null;
const defaultPackageDirectory = join(repositoryRoot, "out", "RiA-win32-x64");
const packageDirectory = runtimeOnly ? null : explicitPackageDirectory || (existsSync(defaultPackageDirectory) ? defaultPackageDirectory : null);

function walk(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...walk(path));
    else files.push(path);
  }
  return files;
}

function requireFile(path, label) {
  if (!existsSync(path) || !statSync(path).isFile()) throw new Error(`${label} is missing: ${path}`);
}

function verifyRipgrep(directory) {
  const dependency = join(directory, "node_modules", "@vscode", `ripgrep-${process.platform}-${process.arch}`);
  const executable = join(dependency, "bin", process.platform === "win32" ? "rg.exe" : "rg");
  requireFile(join(dependency, "LICENSE"), "Workspace search license");
  requireFile(executable, "Workspace search executable");
  const decoy = "RiA fixture + x\n";
  const fixture = "搜索 fixture + [.]\n";
  const result = spawnSync(executable, ["--no-config", "--encoding", "none", "--crlf", "--color", "never",
    "--only-matching", "--byte-offset", "--regex-size-limit", "4M", "--dfa-size-limit", "4M",
    "--regexp", "^搜索|fixture \\+ \\[\\.\\]$", "--", "-"], {
    cwd: directory,
    env: process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {},
    encoding: "utf8",
    input: decoy + fixture,
    timeout: 5_000,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  const expected = Buffer.byteLength(decoy) + ":搜索\r\n" + Buffer.byteLength(decoy + "搜索 ") + ":fixture + [.]\r\n";
  if (result.status !== 0 || result.stdout !== expected) {
    throw new Error(`Workspace search executable failed its stdin check: ${executable}`);
  }
}

// Reserve space for the selected installation root, version directory and
// resources/.desktop-runtime/ prefix under the traditional Windows path limit.
const windowsPathLimit = 260;
const installationPrefixReserve = 102;
const windowsPathBudget = windowsPathLimit - installationPrefixReserve;

// Running the packaged app regenerates the caches stripped by the packaging
// hook. Their paths do not describe files shipped in the installer.

function assertPackagedPathsFitWindows(directory) {
  let longest = { length: 0, path: "" };
  for (const file of walk(directory)) {
    const relativePath = relative(directory, file);
    if (runtimeCacheDirectories.some((cache) => relativePath.startsWith(`${cache}${sep}`))) continue;
    if (relativePath.length > longest.length) longest = { length: relativePath.length, path: relativePath };
  }
  if (longest.length >= windowsPathBudget) {
    throw new Error(
      `Packaged path is ${longest.length} characters, which reaches the Windows limit of ${windowsPathLimit} with the reserved installation prefix: ${longest.path}`,
    );
  }
}

function verifyRuntime(directory, { enforceWindowsPathBudget = false } = {}) {
  for (const forbidden of [".desktop-data", ".desktop-runtime", ".git", "out", "test-results", "playwright-report", "public/generated-videos"]) {
    if (existsSync(join(directory, forbidden))) throw new Error(`User/development data must not be packaged: ${forbidden}`);
  }
  requireFile(join(directory, "server.js"), "Standalone server");
  requireFile(join(directory, "package.json"), "Standalone package metadata");
  requireFile(join(directory, "desktop-runtime.json"), "Desktop runtime manifest");
  requireFile(join(directory, "prisma", "schema.prisma"), "Prisma schema");
  verifyRipgrep(directory);
  requireFile(join(directory, "src/lib/project-files/typescript-worker.cjs"), "TypeScript navigation worker");
  for (const entry of ["package.json", "LICENSE.txt", "ThirdPartyNoticeText.txt", "lib/typescript.js",
    "lib/lib.d.ts", "lib/lib.es5.d.ts", "lib/lib.dom.d.ts", "lib/lib.esnext.full.d.ts"]) {
    requireFile(join(directory, "node_modules/typescript", entry), "TypeScript navigation dependency");
  }
  for (const entry of ["pdfjs-dist/legacy/build/pdf.mjs", "pdfjs-dist/legacy/build/pdf.worker.mjs", "mammoth/lib/index.js", "jszip/lib/index.js"]) {
    requireFile(join(directory, "node_modules", entry), "Document parser dependency");
  }
  // Reading scanned PDFs: page rendering, the OCR engine, the cores its Node worker loads and the bundled languages.
  for (const entry of ["@napi-rs/canvas/package.json", "tesseract.js/src/index.js", "tesseract.js/src/worker-script/node/index.js",
    ...["tesseract-core-relaxedsimd", "tesseract-core-simd", "tesseract-core"].flatMap(core => [`tesseract.js-core/${core}.js`, `tesseract.js-core/${core}.wasm`]),
    "@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz", "@tesseract.js-data/chi_sim/4.0.0_best_int/chi_sim.traineddata.gz"]) {
    requireFile(join(directory, "node_modules", entry), "Document OCR dependency");
  }

  const files = walk(directory);
  for (const file of files) {
    const path = relative(directory, file);
    if (isRedundantDesktopSource(path)) throw new Error(`Redundant application source must not be packaged: ${path}`);
    if (isTemporaryPrismaEngine(path)) throw new Error(`Temporary Prisma engine must not be packaged: ${path}`);
  }
  const migrationsDirectory = join(directory, "prisma", "migrations");
  const migrations = files.filter(path => path.endsWith(`${sep}migration.sql`) && dirname(dirname(path)) === migrationsDirectory)
    .map(path => relative(migrationsDirectory, dirname(path))).sort();
  if (!migrations.length) throw new Error("No SQLite migration was copied into the desktop runtime.");
  const manifest = JSON.parse(readFileSync(join(directory, "desktop-runtime.json"), "utf8"));
  if (JSON.stringify(migrations) !== JSON.stringify(manifest.migrations)) {
    throw new Error("SQLite migrations do not match the desktop runtime manifest.");
  }
  const client = join(directory, "node_modules", ".prisma", "client");
  for (const entry of [".prisma/client/default.js", ".prisma/client/index.js", "@prisma/client/default.js", "@prisma/client/runtime/library.js"]) {
    requireFile(join(directory, "node_modules", entry), "Prisma client dependency");
  }
  if (!hasNativeQueryEngine(client)) {
    throw new Error("Prisma's native query engine is missing from the desktop runtime.");
  }
  if (!files.some((path) => path.endsWith(".node") && /[\\/]@napi-rs[\\/]canvas-/.test(path))) {
    throw new Error("The native canvas binding that renders scanned PDF pages is missing from the desktop runtime.");
  }
  if (process.platform === "win32") {
    const resource = "dist/terminal/RiA.Terminal.json";
    const supervisor = join(directory, resource);
    requireFile(supervisor, "PowerShell supervisor");
    const data = readFileSync(supervisor);
    if (directory === runtimeDirectory) {
      const { assembly, sha256 } = JSON.parse(data.toString("utf8"));
      const bytes = Buffer.from(assembly, "base64");
      if (!bytes.length || bytes.toString("base64") !== assembly || createHash("sha256").update(bytes).digest("base64") !== sha256) {
        throw new Error(`Invalid PowerShell supervisor: ${supervisor}`);
      }
    } else if (!data.equals(readFileSync(join(runtimeDirectory, resource)))) {
      throw new Error("Packaged PowerShell supervisor differs from the standalone runtime.");
    }
    const sharp = join(directory, "node_modules", "@img", `sharp-win32-${process.arch}`, "lib");
    const binaries = existsSync(sharp) ? readdirSync(sharp) : [];
    for (const binary of [/^sharp-.*\.node$/, /^libvips-\d+\.dll$/, /^libvips-cpp-.*\.dll$/]) {
      if (!binaries.some(file => binary.test(file))) throw new Error(`A native image decoder dependency (${binary}) is missing: ${sharp}`);
    }
  }
  const forbiddenEnvironmentFile = files.find((path) => /^\.env(?:\.|$)/i.test(relative(directory, path).split(/[\\/]/).pop() || ""));
  if (forbiddenEnvironmentFile) {
    throw new Error(`Environment file must not be packaged: ${forbiddenEnvironmentFile}`);
  }

  const textExtensions = new Set([".js", ".mjs", ".cjs", ".json", ".txt", ".md", ".prisma"]);
  const secretPattern = /(?:sk-or-v1-|tvly-)[A-Za-z0-9_-]{16,}/;
  for (const file of files) {
    if (!textExtensions.has(extname(file).toLowerCase()) || statSync(file).size > 10 * 1024 * 1024) continue;
    if (secretPattern.test(readFileSync(file, "utf8"))) {
      throw new Error(`A value resembling a real API key was found in ${file}`);
    }
  }

  // Only the packaged copy is subject to the installation path budget. The source
  // runtime legitimately grows Next.js caches while the app runs, and the
  // packaging hook drops that cache from the staged copy.
  if (enforceWindowsPathBudget) {
    // Reject oversized relative paths before they reach the installer.
    assertPackagedPathsFitWindows(directory);
  }
}

verifyRuntime(runtimeDirectory);

if (packageDirectory) {
  requireFile(join(packageDirectory, "RiA.exe"), "Packaged application executable");
  requireFile(join(packageDirectory, "resources", "RiA.UpdateProbe.exe"), "Update location probe");
  for (const name of ["LICENSE", "NOTICE.txt"]) {
    const path = join(packageDirectory, "resources", name);
    requireFile(path, `RiA ${name}`);
    if (!readFileSync(path).equals(readFileSync(join(repositoryRoot, name)))) {
      throw new Error(`Packaged RiA ${name} differs from the repository copy.`);
    }
  }
  // The tray icon is only reachable as a loose file under `resources`. Nothing
  // else in the application reads it, so its absence is invisible until someone
  // chooses to run in the tray and the app becomes a process with no icon and
  // possibly no window.
  requireFile(join(packageDirectory, "resources", "assets", "desktop-icon.png"), "Tray icon resource");
  verifyRuntime(join(packageDirectory, "resources", ".desktop-runtime"), { enforceWindowsPathBudget: true });
  const packagedFiles = walk(packageDirectory);
  if (packagedFiles.some((path) => /^\.env(?:\.|$)/i.test(path.split(/[\\/]/).pop() || ""))) {
    throw new Error("Packaged application contains an environment file.");
  }
}

console.log(
  packageDirectory
    ? `Desktop runtime and package verified: ${relative(repositoryRoot, packageDirectory)}`
    : "Desktop standalone runtime verified.",
);
