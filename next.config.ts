import type { NextConfig } from "next";
import { PHASE_DEVELOPMENT_SERVER } from "next/constants.js";
import { MEDIA_LIMITS } from "./src/lib/media/limits-constants";
import { DOCUMENT_UPLOAD_LIMITS } from "./src/lib/documents/limits-constants";
import { LEGACY_SETTINGS_PATHS, settingsHref } from "./src/lib/settings/sections";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, relative } from "node:path";

// Parser and OCR workers load native Node modules after deployment, outside the route bundle.
// Only the files those workers use: PDF.js's legacy build and its data, the Tesseract cores
// its Node worker loads (relaxed SIMD, SIMD or neither, chosen at run time; in Node it always
// takes the full cores, never the LSTM-only ones) and the compact LSTM models.
const RUNTIME_FILES: Record<string, string[]> = {
  "pdfjs-dist": ["package.json", "legacy/build/*.mjs", "cmaps/**/*", "standard_fonts/**/*"],
  "tesseract.js-core": ["package.json", "index.js", ...["tesseract-core-relaxedsimd", "tesseract-core-simd", "tesseract-core"].flatMap(core => [`${core}.js`, `${core}.wasm`])],
  "@tesseract.js-data/eng": ["package.json", "4.0.0_best_int/*"],
  "@tesseract.js-data/chi_sim": ["package.json", "4.0.0_best_int/*"],
};
function documentRuntimeFiles() {
  const visited = new Set<string>();
  const files: string[] = [];
  function include(name: string, parent: string) {
    const manifestPath = createRequire(parent).resolve(`${name}/package.json`);
    if (visited.has(manifestPath)) return;
    visited.add(manifestPath);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const directory = relative(process.cwd(), dirname(manifestPath)).replaceAll("\\", "/");
    if (directory.startsWith("../")) throw new Error("Document parser dependencies must be installed inside this project");
    files.push(...(RUNTIME_FILES[name] ?? ["**/*"]).map(pattern => `${directory}/${pattern}`));
    for (const dependency of Object.keys(manifest.dependencies ?? {})) include(dependency, manifestPath);
    for (const dependency of Object.keys(manifest.optionalDependencies ?? {})) {
      try { createRequire(manifestPath).resolve(`${dependency}/package.json`); }
      catch { continue; }
      include(dependency, manifestPath);
    }
  }
  for (const name of ["pdfjs-dist", "mammoth", "@xmldom/xmldom", "jszip", "tesseract.js", "@tesseract.js-data/eng", "@tesseract.js-data/chi_sim"]) include(name, `${process.cwd()}/package.json`);
  return files;
}

const nextConfig: NextConfig = {
  output: "standalone",
  poweredByHeader: false,
  // These pages are now sections of the settings overlay, which opens over a
  // page as `?settings=<section>`. A direct visit to an old address (a
  // bookmark, a notice stored before the change) lands on chat with that
  // section open; its own query is carried along. Links followed inside the app
  // open the section in place and never reach this.
  async redirects() {
    return Object.entries(LEGACY_SETTINGS_PATHS).map(([source, section]) => ({ source, destination: settingsHref(section), permanent: false }));
  },
  reactStrictMode: true,
  // The printed development entry accepts every loopback spelling, and the dev
  // asset fence otherwise blocks resources for any host it did not initialize.
  allowedDevOrigins: ["127.0.0.1", "[::1]"],
  serverExternalPackages: ["pdfjs-dist", "mammoth", "jszip", "tesseract.js"],
  outputFileTracingIncludes: {
    "/*": [
      // These resources are opened outside the Node.js module loader.
      ...(process.platform === "win32" ? ["dist/terminal/RiA.Terminal.json"] : []),
      `node_modules/@vscode/ripgrep-${process.platform}-${process.arch}/package.json`,
      `node_modules/@vscode/ripgrep-${process.platform}-${process.arch}/LICENSE`,
      `node_modules/@vscode/ripgrep-${process.platform}-${process.arch}/bin/${process.platform === "win32" ? "rg.exe" : "rg"}`,
    ],
    "/api/chat": [
      // The native decoder loads these DLLs next to the traced Sharp binding on Windows.
      "node_modules/@img/sharp-win32-*/lib/*.dll",
      // The isolated navigation worker requires the bundled compiler and its standard libraries.
      "src/lib/project-files/typescript-worker.cjs",
      "node_modules/typescript/package.json",
      "node_modules/typescript/LICENSE.txt",
      "node_modules/typescript/ThirdPartyNoticeText.txt",
      "node_modules/typescript/lib/typescript.js",
      "node_modules/typescript/lib/lib*.d.ts",
    ],
  },
  // The local-file tools touch filesystem paths the user chooses at run time,
  // which the tracer cannot resolve and answers by globbing the entire
  // repository into the standalone output — every document, log, plan and build
  // artifact in the working tree, across all 696 entries. Because the tool
  // catalog is shared, that reached every route that builds a tool set, not
  // just the new ones.
  //
  // Nothing below can ever belong in a server bundle: they are development
  // instructions, tests, sources that are compiled into chunks, and artifacts of
  // other builds. `node_modules`, `package.json`, `public`, `src` and `.next`
  // are deliberately absent from this list because those *are* runtime inputs.
  // This bounds the trace rather than hiding a file the application needs, and
  // `verify-desktop-package` still fails the build if a required one is absent.
  outputFileTracingExcludes: {
    "*": [
      ".agents/**",
      ".claude/**",
      ".commit-batches/**",
      ".desktop-data/**",
      ".desktop-runtime/**",
      ".env",
      ".env.*",
      ".git",
      ".git/**",
      ".github/**",
      ".idea/**",
      ".tmp-verify/**",
      ".visual-baseline/**",
      ".vscode/**",
      "AGENTS.md",
      "README.md",
      "README.zh-CN.md",
      "assets/**",
      "blob-report/**",
      "components.json",
      "coverage/**",
      "dev*.log",
      "docs/**",
      "electron/**",
      "electron-dist/**",
      "eslint.config.mjs",
      "forge.config.ts",
      "installer/**",
      "next.config.ts",
      "out/**",
      "output/**",
      "package-lock.json",
      "playwright.config.ts",
      "playwright-report/**",
      "postcss.config.mjs",
      "scripts/**",
      "tailwind.config.ts",
      "tests/**",
      "test-results/**",
      "tsconfig.json",
      "tsconfig.tsbuildinfo",
      "**/*.tsbuildinfo",
    ],
  },
  // Leave room for handlers to detect overflow before Proxy truncates a network chunk.
  experimental: {
    proxyClientMaxBodySize: Math.max(MEDIA_LIMITS.uploadBodyBytes, DOCUMENT_UPLOAD_LIMITS.bodyBytes) + 1024 * 1024,
    // The desktop service runs from a per-machine installation directory that
    // standard users cannot write and that uninstall must leave empty. Keep the
    // response cache in memory; prerendered pages are still read from the build.
    isrFlushToDisk: false,
  },
};

export default function config(phase: string): NextConfig {
  // Only standalone builds trace files. Don't walk the parser and OCR
  // package trees on every development service start or restart.
  if (phase !== PHASE_DEVELOPMENT_SERVER) return {
    ...nextConfig,
    outputFileTracingIncludes: { ...nextConfig.outputFileTracingIncludes, "/api/documents": documentRuntimeFiles() },
  };
  if (process.env.APP_RUNTIME !== "desktop") return nextConfig;
  return {
    ...nextConfig,
    experimental: {
      ...nextConfig.experimental,
      // Restoring a previous entry on service restart can make each HMR
      // subscription request another reload. Keep the compiler process-local.
      turbopackFileSystemCacheForDev: false,
      // Defer both halves of an import. Otherwise opening plain chat also
      // compiles and writes the server copy of unused diagram renderers.
      turbopackLazyDynamicImports: true,
      turbopackLazyDynamicImportsSSR: true,
    },
  };
}
