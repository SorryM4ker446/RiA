import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { dropRuntimeCaches } from "../../scripts/desktop-package-hooks.mjs";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const supervisor = "dist/terminal/RiA.Terminal.json";
function supervisorFixture(content: string) {
  return JSON.stringify({
    assembly: Buffer.from(content).toString("base64"),
    sha256: createHash("sha256").update(content).digest("base64"),
  });
}

function fixture(script, check, directory = "") {
  const temp = mkdtempSync(join(tmpdir(), "ria-bundle-"));
  const root = join(temp, directory);
  try {
    mkdirSync(join(root, "scripts"), { recursive: true });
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
    if (resolve(dirname(temp)) !== resolve(tmpdir())) throw new Error("Unexpected test directory");
    rmSync(temp, { recursive: true, force: true });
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

function seedStandalone(root, { traceClient = true } = {}) {
  const standalone = join(root, ".next", "standalone");
  mkdirSync(join(root, ".next", "static"));
  mkdirSync(join(root, "src", "db", "migrations", "0001_init"), { recursive: true });
  writeFileSync(join(root, "src", "db", "schema.prisma"), "canonical schema");
  writeFileSync(join(root, "src", "db", "migrations", "0001_init", "migration.sql"), "canonical migration");
  for (const dependency of [".prisma", "@prisma"]) {
    const client = join(dependency === ".prisma" && !traceClient ? root : standalone, "node_modules", dependency, "client");
    mkdirSync(client, { recursive: true });
    writeFileSync(join(client, "package.json"), "{}");
  }
  writeFileSync(join(root, "package.json"), "{}");
  return standalone;
}

test("runtime preparation strips repository metadata and test diagnostics from the traced output", () => {
  fixture("prepare-desktop.mjs", (root, run) => {
    const standalone = seedStandalone(root);
    const runtime = join(root, ".desktop-runtime");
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

test("runtime preparation keeps worker and dependency assets while removing traced source copies", () => {
  fixture("prepare-desktop.mjs", (root, run) => {
    const standalone = seedStandalone(root);
    const runtime = join(root, ".desktop-runtime");
    // Next can link a directory into the trace. Its destination determines what ships.
    mkdirSync(join(standalone, "src"));
    mkdirSync(join(root, "linked-tools"));
    symlinkSync(join(root, "linked-tools"), join(standalone, "src", "tools"), "junction");
    const excluded = ["src/tools/catalog.ts", "src/app/media/page.tsx", "src/db/schema.prisma", "src/db/migrations/0001_init/migration.sql"];
    const retained = ["src/lib/project-files/typescript-worker.cjs", "src/tools/query.sql", "node_modules/typescript/lib/lib.es5.d.ts",
      "node_modules/example/src/helper.ts", ".next/server/chunks/compiled.js"];
    for (const entry of [...excluded, ...retained]) {
      const file = join(standalone, entry);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, entry);
    }
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    for (const entry of excluded) assert.equal(existsSync(join(runtime, entry)), false, entry);
    for (const entry of retained) assert.equal(readFileSync(join(runtime, entry), "utf8"), entry);
    assert.equal(readFileSync(join(runtime, "prisma/schema.prisma"), "utf8"), "canonical schema");
    assert.equal(readFileSync(join(runtime, "prisma/migrations/0001_init/migration.sql"), "utf8"), "canonical migration");
  });
});

for (const traceClient of [true, false]) test(`runtime preparation omits temporary Prisma engines from the ${traceClient ? "traced" : "fallback"} client`, () => {
  fixture("prepare-desktop.mjs", (root, run) => {
    const standalone = seedStandalone(root, { traceClient });
    const runtime = join(root, ".desktop-runtime");
    const client = "node_modules/.prisma/client";
    const engine = "query_engine-windows.dll.node";
    const temporary = engine + ".tmp60296";
    const source = join(traceClient ? standalone : root, client);
    writeFileSync(join(source, engine), "native engine");
    writeFileSync(join(source, temporary), "incomplete copy");
    writeFileSync(join(source, engine + ".tmpdata"), "unrelated file");
    writeFileSync(join(standalone, "node_modules/@prisma/client", temporary), "different directory");
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(join(runtime, client, temporary)), false);
    assert.equal(readFileSync(join(source, temporary), "utf8"), "incomplete copy");
    assert.equal(readFileSync(join(runtime, client, engine), "utf8"), "native engine");
    assert.equal(readFileSync(join(runtime, client, engine + ".tmpdata"), "utf8"), "unrelated file");
    assert.equal(readFileSync(join(runtime, "node_modules/@prisma/client", temporary), "utf8"), "different directory");
  });
});

test("only native SQLite clients omit Prisma WebAssembly payloads from both module paths", () => {
  for (const scenario of ["native", "wasm", "no-engine", "separate-client"]) {
    fixture("prepare-desktop.mjs", (root, run) => {
      const standalone = seedStandalone(root);
      const client = join(standalone, "node_modules/.prisma/client");
      writeFileSync(join(client, "index.js"), [
        '  "activeProvider": "sqlite",', '  "engineType": "library"', '  "copyEngine": true',
        "config.engineWasm = undefined", scenario === "wasm" ? "config.compilerWasm = loadCompiler()" : "config.compilerWasm = undefined",
      ].join("\n"));
      const engine = "query_engine-windows.dll.node";
      if (scenario !== "no-engine") writeFileSync(join(client, engine), "");
      const nested = ".next/node_modules/.prisma/client";
      if (scenario === "separate-client") {
        mkdirSync(join(standalone, nested), { recursive: true });
        writeFileSync(join(standalone, nested, engine), "separate library");
        writeFileSync(join(standalone, nested, engine + ".tmp1000"), "");
      }
      const modules = join(standalone, "node_modules/@prisma/client");
      writeFileSync(join(modules, "default.js"), "client entry");
      const linked = ".next/node_modules/@prisma/client-a123b456";
      mkdirSync(dirname(join(standalone, linked)), { recursive: true });
      symlinkSync(modules, join(standalone, linked), "junction");
      mkdirSync(join(modules, "runtime"));
      const optional = ["query_engine_bg.mysql.wasm-base64.js", "query_compiler_bg.sqlite.wasm-base64.mjs"];
      const required = ["library.js", "other.wasm-base64.js"];
      for (const name of [...optional, ...required]) writeFileSync(join(modules, "runtime", name), name);
      const result = run();
      assert.equal(result.status, 0, result.stderr);
      const runtime = join(root, ".desktop-runtime");
      for (const path of ["node_modules/@prisma/client", linked]) {
        assert.ok(existsSync(join(runtime, path, "package.json")));
        assert.equal(readFileSync(join(runtime, path, "default.js"), "utf8"), "client entry");
        const keep = scenario === "wasm" || scenario === "no-engine" || (scenario === "separate-client" && path === linked);
        for (const name of optional) assert.equal(existsSync(join(runtime, path, "runtime", name)), keep);
        for (const name of required) assert.equal(readFileSync(join(runtime, path, "runtime", name), "utf8"), name);
      }
      assert.equal(existsSync(join(runtime, "node_modules/.prisma/client", engine)), scenario !== "no-engine");
      if (scenario === "separate-client") {
        assert.equal(readFileSync(join(runtime, nested, engine), "utf8"), "separate library");
        assert.equal(existsSync(join(runtime, nested, engine + ".tmp1000")), false);
      }
    });
  }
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
  write("desktop-runtime.json", JSON.stringify({ migrations: ["0001_init"] }));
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
  for (const entry of [".prisma/client/default.js", ".prisma/client/index.js", "@prisma/client/default.js", "@prisma/client/runtime/library.js"]) {
    write(`node_modules/${entry}`);
  }
  write("node_modules/.prisma/client/query_engine-windows.dll.node");
  write("node_modules/@napi-rs/canvas-win32-x64-msvc/skia.win32-x64-msvc.node");
  if (process.platform === "win32") {
    write(supervisor, supervisorFixture("fixture\0assembly"));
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
  writeFileSync(join(packageDirectory, "resources", "RiA.UpdateProbe.exe"), "");
  for (const name of ["LICENSE", "NOTICE.txt"]) {
    copyFileSync(join(repositoryRoot, name), join(root, name));
    copyFileSync(join(root, name), join(packageDirectory, "resources", name));
  }
  const runtime = seedValidRuntime(root, join(packageDirectory, "resources", ".desktop-runtime"));
  build(runtime);
  return packageDirectory;
}

test("packages must include the current RiA license and notice alongside Electron's license", () => {
  fixture("verify-desktop-package.mjs", (root, run) => {
    const packageDirectory = packageFixture(root, () => {});
    writeFileSync(join(packageDirectory, "LICENSE"), "Electron license");
    const license = join(packageDirectory, "resources", "LICENSE");
    rmSync(license);
    const missing = run(packageDirectory);
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /RiA LICENSE is missing/);

    copyFileSync(join(root, "LICENSE"), license);
    writeFileSync(join(packageDirectory, "resources", "NOTICE.txt"), "Outdated notice");
    const stale = run(packageDirectory);
    assert.notEqual(stale.status, 0);
    assert.match(stale.stderr, /RiA NOTICE\.txt differs/);
  });
});

test("a package must include the update location probe", () => {
  fixture("verify-desktop-package.mjs", (root, run) => {
    const packageDirectory = packageFixture(root, () => {});
    rmSync(join(packageDirectory, "resources", "RiA.UpdateProbe.exe"));
    const result = run(packageDirectory);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Update location probe is missing/);
  });
});

test("rebuilding the supervisor leaves open readers and the last successful build intact", { skip: process.platform !== "win32" }, () => {
  fixture("build-terminal-supervisor.mjs", (root, run) => {
    const source = join(root, "scripts/StorePowerShell.cs");
    const resource = join(root, supervisor);
    copyFileSync(join(repositoryRoot, "scripts/StorePowerShell.cs"), source);
    const previous = supervisorFixture("previous build");
    mkdirSync(dirname(resource), { recursive: true });
    writeFileSync(resource, previous);
    const reader = openSync(resource, "r");
    try {
      const result = run();
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(readFileSync(reader, "utf8"), previous);
    } finally { closeSync(reader); }
    const compiled = readFileSync(resource, "utf8");
    assert.notEqual(compiled, previous);
    writeFileSync(source, "#error invalid source");
    assert.notEqual(run().status, 0);
    assert.equal(readFileSync(resource, "utf8"), compiled);
    assert.deepEqual(readdirSync(dirname(resource)), [basename(resource)]);
  }, "构建 目录");
});

test("the Windows package must carry the verified PowerShell supervisor from this build", { skip: process.platform !== "win32" }, () => {
  fixture("verify-desktop-package.mjs", (root, run) => {
    const packageDirectory = packageFixture(root, () => {});
    const source = join(root, ".desktop-runtime", supervisor);
    const packaged = join(packageDirectory, "resources", ".desktop-runtime", supervisor);
    const rejects = (pattern: RegExp, directory?: string) => {
      const result = run(directory);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, pattern);
    };
    writeFileSync(packaged, supervisorFixture("another build"));
    rejects(/Packaged PowerShell supervisor differs/, packageDirectory);
    rmSync(packaged);
    rejects(/PowerShell supervisor is missing/, packageDirectory);
    const invalid = JSON.parse(readFileSync(source, "utf8"));
    invalid.sha256 += "\n";
    writeFileSync(source, JSON.stringify(invalid));
    rejects(/Invalid PowerShell supervisor/);
    rmSync(source);
    rejects(/PowerShell supervisor is missing/);
  });
});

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

test("package verification rejects traced source and extra copies of database migrations", () => {
  for (const entry of ["src/tools/catalog.ts", "src/db/migrations/0001_init/migration.sql"]) {
    fixture("verify-desktop-package.mjs", (root, run) => {
      const packageDirectory = packageFixture(root, runtime => {
        const extra = join(runtime, entry);
        mkdirSync(dirname(extra), { recursive: true });
        writeFileSync(extra, "");
      });
      const result = run(packageDirectory);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /Redundant application source/);
    });
  }
});

test("package verification detects a missing migration even if an earlier migration remains", () => {
  fixture("verify-desktop-package.mjs", (root, run) => {
    const packageDirectory = packageFixture(root, runtime => {
      writeFileSync(join(runtime, "desktop-runtime.json"), JSON.stringify({ migrations: ["0001_init", "0002_next"] }));
    });
    const result = run(packageDirectory);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /SQLite migrations do not match/);
  });
});

test("packaged verification rejects temporary Prisma engines alongside the native library", () => {
  fixture("verify-desktop-package.mjs", (root, run) => {
    const packageDirectory = packageFixture(root, runtime => {
      writeFileSync(join(runtime, "node_modules/.prisma/client/query_engine-windows.dll.node.tmp60296"), "");
    });
    const result = run(packageDirectory);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Temporary Prisma engine/);
  });
});

test("a native engine elsewhere cannot replace the generated client's engine", () => {
  fixture("verify-desktop-package.mjs", (root, run) => {
    const runtime = seedValidRuntime(root, join(root, ".desktop-runtime"));
    rmSync(join(runtime, "node_modules/.prisma/client/query_engine-windows.dll.node"));
    writeFileSync(join(runtime, "query_engine-windows.dll.node"), "");
    const result = run();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Prisma's native query engine is missing/);
  });
});

test("an unrelated SQL file cannot replace a missing runtime migration", () => {
  fixture("verify-desktop-package.mjs", (root, run) => {
    const runtime = seedValidRuntime(root, join(root, ".desktop-runtime"));
    rmSync(join(runtime, "prisma/migrations/0001_init/migration.sql"));
    writeFileSync(join(runtime, "migration.sql"), "");
    const result = run();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /No SQLite migration/);
  });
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

    await dropRuntimeCaches({ buildPath: staging });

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
