import { mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { deliveryManifest, requireDeliveryMatch, type DeliveryGroup, type DeliveryManifest } from "./delivery-manifest";

const beforeBuild = ["source", "tasks", "checker", "observer"] as const;
const all = [...beforeBuild, "build"] as const;
const config = /^(?:next|tailwind|postcss|forge|playwright(?:\.desktop)?)\.config\.[cm]?[jt]s$|^tsconfig(?:\..+)?\.json$/i;

async function capture(root: string, built: boolean) {
  // Select build inputs, including alternate root configurations. Next's
  // generated next-env.d.ts, .next and local incremental caches are outside
  // this set. The shipped .next inside the prepared runtime is included.
  const configs = (await readdir(root)).filter(name => config.test(name));
  return deliveryManifest(root, {
    source: ["src", "electron", "public", "assets", "scripts", "package.json", "package-lock.json", "tsconfig.json",
      "next.config.ts", "postcss.config.mjs", "tailwind.config.ts", ...configs],
    tasks: ["tests/fixtures"],
    checker: ["tests/harness", "tests/fixtures/project-delivery.ts", "tests/fixtures/registration-delivery.ts",
      "tests/fixtures/revised-delivery.ts", "tests/helpers/delivery-manifest.ts", "tests/helpers/eval-attempt.ts", "tests/helpers/eval-trace.ts"],
    observer: ["tests/helpers", "tests/e2e", "tests/tsconfig.json", "playwright.config.ts", "playwright.desktop.config.ts"],
    build: built ? [".desktop-runtime", "electron-dist", ".desktop-runtime/server.js", ".desktop-runtime/desktop-runtime.json",
      "electron-dist/main.js", "electron-dist/preload.js"] : [],
  });
}

function frozen(expected: DeliveryManifest, current: DeliveryManifest, groups: readonly DeliveryGroup[]) {
  requireDeliveryMatch(expected, current, groups);
  // The initial checkout may differ from an archive by line endings. Once
  // prepared, every byte of that checkout must remain fixed for this run.
  for (const name of groups) {
    if (expected.groups[name].sha256 !== current.groups[name].sha256) throw new Error("Bytes changed after capture in " + name);
  }
}

async function main() {
  const [action, ...args] = process.argv.slice(2);
  if (!(action === "prepare" ? args.length === 2 : (action === "built" || action === "verify") && args.length === 1)
    || args.some(arg => !arg.trim())) throw new Error("Expected prepare <sourceDir> <recordDir> | built <recordDir> | verify <recordDir>");
  const root = await realpath(process.cwd());
  const directory = resolve(args.at(-1)!);
  const prepared = join(directory, "prepared.json"), built = join(directory, "built.json");
  const save = async (path: string, data: object) => {
    await mkdir(directory, { recursive: true });
    await writeFile(path, JSON.stringify({
      version: 1, createdAt: new Date().toISOString(), node: process.version, platform: process.platform, arch: process.arch, ...data,
    }) + "\n", { flag: "wx" });
  };
  const read = async (path: string) => {
    const record = JSON.parse(await readFile(path, "utf8"));
    if (record?.version !== 1) throw new Error("Unknown delivery record version");
    return record;
  };
  let snapshot: DeliveryManifest;
  if (action === "prepare") {
    const source = await realpath(args[0]);
    if (!relative(root, source)) throw new Error("Select a separate source tree to compare with the build copy");
    const reference = await capture(source, false);
    snapshot = await capture(root, false);
    requireDeliveryMatch(reference, snapshot, beforeBuild);
    await save(prepared, { reference, snapshot });
  } else {
    const initial = await read(prepared);
    requireDeliveryMatch(initial.reference, initial.snapshot, beforeBuild);
    snapshot = await capture(root, true);
    frozen(initial.snapshot, snapshot, beforeBuild);
    if (action === "built") {
      // A missing entry point or empty output must never become a baseline.
      requireDeliveryMatch(snapshot, snapshot);
      await save(built, { preparedSha256: initial.snapshot.sha256, snapshot });
    } else {
      const record = await read(built);
      if (record.preparedSha256 !== initial.snapshot.sha256) throw new Error("Build belongs to a different preparation");
      frozen(record.snapshot, snapshot, all);
    }
  }
  const selected = action === "prepare" ? beforeBuild : all;
  const groups = Object.fromEntries(selected.map(name => {
    const { files, sha256 } = snapshot.groups[name];
    return [name, { files: files.length, sha256 }];
  }));
  console.log(JSON.stringify({ action, sha256: snapshot.sha256, groups }));
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
