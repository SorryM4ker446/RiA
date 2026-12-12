import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { dropRuntimeCaches } from "../../scripts/desktop-package-hooks.mjs";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function fixture(script, check) {
  const root = mkdtempSync(join(tmpdir(), "ria-bundle-"));
  try {
    mkdirSync(join(root, "scripts"));
    copyFileSync(join(repositoryRoot, "scripts", script), join(root, "scripts", script));
    // The script may import neighbouring helpers, so the fixture carries every
    // local module from the scripts directory.
    for (const entry of readdirSync(join(repositoryRoot, "scripts"), { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".mjs") || entry.name === script) continue;
      copyFileSync(join(repositoryRoot, "scripts", entry.name), join(root, "scripts", entry.name));
    }
    mkdirSync(join(root, ".next", "standalone"), { recursive: true });
    writeFileSync(join(root, ".next", "standalone", "server.js"), "");
    mkdirSync(join(root, ".desktop-runtime"));
    writeFileSync(join(root, ".desktop-runtime", "retain.txt"), "Existing runtime");
    // The verifier treats its second argument as the package directory. Passing
    // it switches the run from runtime-only to full package verification.
    check(root, (packageDirectory) =>
      spawnSync(
        process.execPath,
        [join(root, "scripts", script), ...(packageDirectory ? [packageDirectory] : ["--runtime-only"])],
        { cwd: root, encoding: "utf8", windowsHide: true },
      ),
    );
  } finally {
    if (resolve(dirname(root)) !== resolve(tmpdir())) throw new Error("Unexpected test directory");
    rmSync(root, { recursive: true, force: true });
  }
}

test("runtime preparation rejects traced application data and package output before replacing the runtime", () => {
  for (const forbidden of [".desktop-data", ".desktop-runtime", "out"]) {
    fixture("prepare-desktop.mjs", (root, run) => {
      mkdirSync(join(root, ".next", "standalone", forbidden));
      const result = run();
      assert.notEqual(result.status, 0);
      assert.ok(result.stderr.includes(`Standalone output contains ${forbidden}`));
      assert.equal(readFileSync(join(root, ".desktop-runtime", "retain.txt"), "utf8"), "Existing runtime");
    });
  }
});

test("runtime preparation strips repository metadata and test diagnostics from the traced output", () => {
  fixture("prepare-desktop.mjs", (root, run) => {
    const standalone = join(root, ".next", "standalone");
    const runtime = join(root, ".desktop-runtime");
    mkdirSync(join(root, ".next", "static"));
    mkdirSync(join(root, "src", "db"), { recursive: true });
    writeFileSync(join(root, "src", "db", "schema.prisma"), "");
    mkdirSync(join(root, "src", "db", "migrations"));
    for (const dependency of [".prisma", "@prisma"]) {
      const client = join(standalone, "node_modules", dependency, "client");
      mkdirSync(client, { recursive: true });
      writeFileSync(join(client, "package.json"), "{}");
    }
    writeFileSync(join(root, "package.json"), "{}");
    writeFileSync(join(standalone, ".git"), "gitdir: elsewhere");
    for (const directory of ["test-results", "playwright-report", ".tmp-verify"]) {
      mkdirSync(join(standalone, directory));
      writeFileSync(join(standalone, directory, "private-report.txt"), "Fixture report");
    }
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    for (const excluded of [".git", "test-results", "playwright-report", ".tmp-verify"]) {
      assert.equal(existsSync(join(runtime, excluded)), false);
    }
    assert.equal(existsSync(join(runtime, "server.js")), true);
  });
});

test("runtime preparation refuses to discard legacy generated videos", () => {
  fixture("prepare-desktop.mjs", (root, run) => {
    const legacy = join(root, ".desktop-runtime", "public", "generated-videos");
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, "retained.mp4"), "Legacy data");
    const result = run();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /refusing to discard them/);
    assert.equal(readFileSync(join(legacy, "retained.mp4"), "utf8"), "Legacy data");
  });
});

test("runtime verification rejects private data and public generated media", () => {
  for (const forbidden of [".desktop-data", ".desktop-runtime", ".git", "out", "test-results", "playwright-report", "public/generated-videos"]) {
    fixture("verify-desktop-package.mjs", (root, run) => {
      mkdirSync(join(root, ".desktop-runtime", forbidden), { recursive: true });
      const result = run();
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /User\/development data must not be packaged/);
    });
  }
});

// The path-length guard only applies to the packaged copy, so the fixture builds
// one under a package directory. verifyRuntime checks the required runtime
// contents first, so the fixture needs a valid runtime to reach the guard.
function seedValidRuntime(root, runtime) {
  const write = (relativePath, contents = "") => {
    const target = join(runtime, ...relativePath.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, contents);
  };
  write("server.js");
  write("package.json", "{}");
  write("desktop-runtime.json", "{}");
  write("prisma/schema.prisma");
  write("prisma/migrations/0001_init/migration.sql");
  write("src/lib/project-files/typescript-worker.cjs");
  for (const entry of ["package.json", "LICENSE.txt", "ThirdPartyNoticeText.txt", "lib/typescript.js",
    "lib/lib.d.ts", "lib/lib.es5.d.ts", "lib/lib.dom.d.ts", "lib/lib.esnext.full.d.ts"]) {
    write(`node_modules/typescript/${entry}`);
  }
  for (const entry of ["pdfjs-dist/legacy/build/pdf.mjs", "pdfjs-dist/legacy/build/pdf.worker.mjs", "mammoth/lib/index.js", "jszip/lib/index.js",
    "@napi-rs/canvas/package.json", "tesseract.js/src/index.js", "tesseract.js/src/worker-script/node/index.js",
    ...["tesseract-core-relaxedsimd", "tesseract-core-simd", "tesseract-core"].flatMap(core => [`tesseract.js-core/${core}.js`, `tesseract.js-core/${core}.wasm`]),
    "@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz", "@tesseract.js-data/chi_sim/4.0.0_best_int/chi_sim.traineddata.gz"]) {
    write(`node_modules/${entry}`);
  }
  write("node_modules/.prisma/client/query_engine.dll.node");
  write("node_modules/@napi-rs/canvas-win32-x64-msvc/skia.win32-x64-msvc.node");
  if (process.platform === "win32") {
    const sharp = `node_modules/@img/sharp-win32-${process.arch}/lib`;
    for (const file of ["sharp-fixture.node", "libvips-0.dll", "libvips-cpp-0.dll"]) write(`${sharp}/${file}`);
  }
  const ripgrep = `node_modules/@vscode/ripgrep-${process.platform}-${process.arch}`;
  for (const file of ["LICENSE", "package.json", `bin/${process.platform === "win32" ? "rg.exe" : "rg"}`]) {
    write(`${ripgrep}/${file}`);
    copyFileSync(join(repositoryRoot, ripgrep, file), join(runtime, ripgrep, file));
  }
  return runtime;
}

// A genuine overflow that the packaging hook does not remove: a deeply nested
// file whose path alone exceeds the budget. The runtime image cache is excluded
// from this check because the hook strips it before nuget ever reads it.
function seedOverflowingPath(runtime) {
  const offender = join(runtime, "node_modules", "a".repeat(60), "b".repeat(60), `${"c".repeat(60)}.js`);
  mkdirSync(dirname(offender), { recursive: true });
  writeFileSync(offender, "");
}

// A package fixture: the verifier checks the source runtime and then the
// packaged copy, so both need to be valid. The package runtime is nested under
// resources/ exactly as Forge stages it.
function packageFixture(root, build) {
  seedValidRuntime(root, join(root, ".desktop-runtime"));
  const packageDirectory = join(root, "out", "RiA-win32-x64");
  mkdirSync(packageDirectory, { recursive: true });
  writeFileSync(join(packageDirectory, "RiA.exe"), "");
  // Staged loose under `resources`, the way `extraResource` puts it. A real
  // package has it, and verification requires it: a tray without an icon is a
  // process the user cannot find.
  const icon = join(packageDirectory, "resources", "assets", "desktop-icon.png");
  mkdirSync(dirname(icon), { recursive: true });
  writeFileSync(icon, "");
  const runtime = seedValidRuntime(root, join(packageDirectory, "resources", ".desktop-runtime"));
  build(runtime);
  return packageDirectory;
}

test("packaged navigation requires its own worker, compiler and standard library", () => {
  for (const entry of ["src/lib/project-files/typescript-worker.cjs", "node_modules/typescript/lib/typescript.js",
    "node_modules/typescript/lib/lib.es5.d.ts"]) {
    fixture("verify-desktop-package.mjs", (root, run) => {
      const packageDirectory = packageFixture(root, runtime => rmSync(join(runtime, entry)));
      const result = run(packageDirectory);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /TypeScript navigation (worker|dependency) is missing/);
    });
  }
});

test("packaged verification rejects paths that overflow the reserved installation prefix", () => {
  fixture("verify-desktop-package.mjs", (root, run) => {
    const packageDirectory = packageFixture(root, seedOverflowingPath);
    const result = run(packageDirectory);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /reaches the Windows limit/);
  });
});

test("packaged verification accepts a package whose longest path still fits", () => {
  fixture("verify-desktop-package.mjs", (root, run) => {
    const packageDirectory = packageFixture(root, () => {});
    const result = run(packageDirectory);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Desktop runtime and package verified/);
  });
});

test("packaged verification ignores regenerated caches stripped by the packaging hook", () => {
  fixture("verify-desktop-package.mjs", (root, run) => {
    // Running the packaged app regenerates this cache in place, so verification
    // must not fail on a directory the installer never ships.
    const packageDirectory = packageFixture(root, (runtime) => {
      const cached = join(runtime, ".next", "cache", "images", "a".repeat(40), `${"b".repeat(150)}.png`);
      mkdirSync(dirname(cached), { recursive: true });
      writeFileSync(cached, "");
      const response = join(runtime, ".next", "server", "route-cache", "APP_PAGE", "a".repeat(64), "$", "conversations.segments", "conversations", "__PAGE__.segment.rsc");
      mkdirSync(dirname(response), { recursive: true });
      writeFileSync(response, "");
    });
    const result = run(packageDirectory);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Desktop runtime and package verified/);
  });
});

test("packaging drops runtime caches and preserves immutable prerender seeds and metadata", async () => {
  // Reproduce what the packager does: copy the extra resource into the staging
  // resources directory, then run the afterCopyExtraResources hook the way
  // promisifyHooks does, with the completion callback appended last.
  const staging = mkdtempSync(join(tmpdir(), "ria-staging-"));
  try {
    const runtime = seedValidRuntime(staging, join(staging, "source"));
    const cacheDirectory = join(runtime, ".next", "cache");
    const cached = join(cacheDirectory, "images", "a".repeat(40), `${"b".repeat(150)}.png`);
    mkdirSync(dirname(cached), { recursive: true });
    writeFileSync(cached, "");
    const response = join(runtime, ".next", "server", "route-cache", "APP_PAGE", "a".repeat(64), "$", "chat.rsc");
    mkdirSync(dirname(response), { recursive: true });
    writeFileSync(response, "Runtime copy");
    const seedDirectory = join(runtime, ".next", "server", "app");
    mkdirSync(seedDirectory, { recursive: true });
    writeFileSync(join(seedDirectory, "chat.rsc"), "Immutable seed");
    writeFileSync(join(seedDirectory, "chat.meta"), "Source owner metadata");
    cpSync(runtime, join(staging, "resources", ".desktop-runtime"), { recursive: true });
    assert.equal(existsSync(join(staging, "resources", ".desktop-runtime", ".next", "cache", "images")), true);

    await new Promise<void>((resolvePromise, reject) => {
      const returned: unknown = dropRuntimeCaches(staging, "1.0.0", "win32", "x64", (error) =>
        error ? reject(error) : resolvePromise(),
      );
      // A hook that never calls back hangs the packaging step, so surface it.
      // The declaration types the hook as returning void; a packaged build may promisify it.
      const pending = returned as Promise<void> | undefined;
      if (pending && typeof pending.then === "function") pending.then(resolvePromise, reject);
    });

    assert.equal(existsSync(join(staging, "resources", ".desktop-runtime", ".next", "cache")), false);
    assert.equal(existsSync(join(staging, "resources", ".desktop-runtime", ".next", "server", "route-cache")), false);
    assert.equal(readFileSync(join(staging, "resources", ".desktop-runtime", ".next", "server", "app", "chat.rsc"), "utf8"), "Immutable seed");
    assert.equal(readFileSync(join(staging, "resources", ".desktop-runtime", ".next", "server", "app", "chat.meta"), "utf8"), "Source owner metadata");
    assert.equal(existsSync(join(staging, "resources", ".desktop-runtime", "server.js")), true);
    assert.equal(existsSync(join(runtime, ".next", "server", "route-cache")), true);
  } finally {
    if (resolve(dirname(staging)) !== resolve(tmpdir())) throw new Error("Unexpected test directory");
    rmSync(staging, { recursive: true, force: true });
  }
});
