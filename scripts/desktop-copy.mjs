import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

// Instrumentation tracing can pick up the original TypeScript alongside the
// compiled server and a second copy of the database files shipped under prisma/.
// Scope this to the application's src/ so compiler declarations and other
// dependency assets survive, as do the navigation worker and data files in src/.
export function isRedundantDesktopSource(relativePath) {
  const path = relativePath.replaceAll("\\", "/");
  return path.startsWith("src/") && (
    /\.(?:[cm]?ts|tsx)$/i.test(path) || path === "src/db/schema.prisma" || path.startsWith("src/db/migrations/")
  );
}

export function hasNativeQueryEngine(directory) {
  const engine = process.platform === "win32" ? /^query_engine-windows\.dll\.node$/ : /^(?:lib)?query_engine.*\.node$/;
  return readdirSync(directory, { withFileTypes: true }).some(entry => entry.isFile() && engine.test(entry.name));
}

// Prisma stages Windows engine updates as <library>.tmp<pid>. A locked
// library can leave this copy behind for Next to trace on a later build.
export function isTemporaryPrismaEngine(relativePath) {
  return /^(?:\.next\/)?node_modules\/\.prisma\/client\/query_engine-windows\.dll\.node\.tmp\d+$/.test(relativePath.replaceAll("\\", "/"));
}

// The generated Prisma client specifies which engine it loads. If the
// generator or engine changes, keep the whole distribution until reviewed.
function usesNativeSqliteClient(directory) {
  const entry = join(directory, "index.js");
  if (!existsSync(entry)) return false;
  const generated = readFileSync(entry, "utf8");
  return /^\s*"activeProvider":\s*"sqlite",?$/m.test(generated)
    && /^\s*"engineType":\s*"library",?$/m.test(generated)
    && /^\s*"copyEngine":\s*true,?$/m.test(generated)
    && /^config\.engineWasm = undefined;?$/m.test(generated)
    && /^config\.compilerWasm = undefined;?$/m.test(generated)
    && hasNativeQueryEngine(directory);
}

// Next's hashed external and the generated client's regular import both
// need their entry points. Only omit bundled WebAssembly for the same
// native client. A separate Next dependency tree keeps all its engines.
function nativeClientRuntimes(standalone, repository) {
  const generated = join("node_modules", ".prisma", "client");
  const traced = join(standalone, generated);
  if (!usesNativeSqliteClient(existsSync(traced) ? traced : join(repository, generated))) return new Set();

  const client = join("node_modules", "@prisma", "client");
  const runtimes = new Set([join(client, "runtime")]);
  const aliases = join(".next", "node_modules", "@prisma");
  const directory = join(standalone, aliases);
  if (existsSync(directory) && existsSync(join(standalone, client)) && !existsSync(join(standalone, ".next", generated))) {
    const original = realpathSync(join(standalone, client));
    for (const name of readdirSync(directory)) {
      if (/^client-[0-9a-f]+$/.test(name) && realpathSync(join(directory, name)) === original) {
        runtimes.add(join(aliases, name, "runtime"));
      }
    }
  }
  return runtimes;
}

export function prismaRuntimeFilter(standalone, repository) {
  const runtimes = nativeClientRuntimes(standalone, repository);
  return path => !isTemporaryPrismaEngine(path) && (!runtimes.has(dirname(path)) ||
    !/^query_(?:compiler|engine)_bg\.(?:cockroachdb|mysql|postgresql|sqlite|sqlserver)\.wasm-base64\.m?js$/.test(basename(path)));
}

/**
 * Copies the Next.js standalone output into the desktop runtime.
 *
 * The standalone output links externally traced packages instead of copying
 * them. Resolve those links while preparing the runtime so the generated
 * desktop bundle contains ordinary files and directories. This avoids making
 * Electron Forge create symlinks during packaging on Windows.
 */
export function copyStandaloneDirectory(source, target, options = {}) {
  const { filter = () => true } = options;
  mkdirSync(target, { recursive: true });

  const pending = [{ source, target }];
  while (pending.length > 0) {
    const current = pending.pop();
    for (const entry of readdirSync(current.source, { withFileTypes: true })) {
      const entrySource = join(current.source, entry.name);
      const entryTarget = join(current.target, entry.name);
      if (!filter(entrySource, entry, entryTarget)) continue;

      const stats = lstatSync(entrySource);
      if (stats.isSymbolicLink()) {
        const linkTarget = readlinkSync(entrySource);
        const absoluteTarget = isAbsolute(linkTarget) ? linkTarget : resolve(dirname(entrySource), linkTarget);
        const targetStats = lstatSync(absoluteTarget);
        if (targetStats.isDirectory()) {
          copyStandaloneDirectory(absoluteTarget, entryTarget, options);
        } else {
          mkdirSync(dirname(entryTarget), { recursive: true });
          cpSync(absoluteTarget, entryTarget);
        }
        continue;
      }
      if (stats.isDirectory()) {
        pending.push({ source: entrySource, target: entryTarget });
        continue;
      }
      mkdirSync(dirname(entryTarget), { recursive: true });
      cpSync(entrySource, entryTarget);
    }
  }
}
