import { protocol, type Session } from "electron";
import { readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { resolveRuntimeDirectory } from "./paths";
import { packagedRuntime } from "./runtime-state";

// These documents have opaque data: origins. Only their in-memory sessions
// handle this scheme. No HTTP server, file: access or second copy of the fonts.
const scheme = "ria-font";
const origin = scheme + "://app";
export const windowFontPolicy = "style-src 'unsafe-inline' " + origin + "; font-src " + origin;
// Match the main window's font stack and running text in src/app/styles/base.css.
export const windowFontStyles = `<link rel="stylesheet" href="${origin}/fonts.css"><style>
body{font-family:"Geist","MiSans VF","PingFang SC","Hiragino Sans GB","Microsoft YaHei",system-ui,sans-serif;font-feature-settings:"liga";font-variation-settings:"ss01";text-autospace:normal;-webkit-font-smoothing:antialiased}
@media(prefers-color-scheme:dark){body{font-weight:360}}
</style>`;

// Electron requires custom schemes to be declared before app readiness.
protocol.registerSchemesAsPrivileged([{ scheme, privileges: { standard: true, secure: true, corsEnabled: true } }]);

async function windowFonts() {
  const runtime = resolveRuntimeDirectory({
    isPackaged: packagedRuntime, resourcesPath: process.resourcesPath, compiledDirectory: __dirname,
    projectRootOverride: process.env.DESKTOP_PROJECT_ROOT, runtimeDirectoryOverride: process.env.DESKTOP_RUNTIME_DIR,
  });
  const assets = join(runtime, ".next", "static");
  const files = new Map<string, string>();
  const rules: string[] = [];

  // Keep the main UI's variable weight and unicode ranges. Chromium then asks
  // only for the subsets needed by the current text, including user paths.
  function addFaces(css: string, directory: string) {
    for (const [face] of css.matchAll(/@font-face\s*\{[^{}]*\}/gi)) {
      if (!/font-family:\s*["']?(?:Geist|MiSans VF)["']?\s*;/i.test(face)) continue;
      const source = /url\(\s*["']?(?:\.\.\/media\/)?([\w.-]+\.woff2)["']?\s*\)/i.exec(face);
      if (!source) continue;
      const url = origin + "/" + source[1];
      files.set(url, join(directory, source[1]));
      rules.push(face.replace(source[0], 'url("' + url + '")'));
    }
  }

  const chunks = join(assets, "chunks");
  const names = await readdir(chunks).catch(error => {
    if (packagedRuntime || error.code !== "ENOENT") throw error;
    return [];
  });
  for (const name of names) {
    if (name.endsWith(".css")) addFaces(await readFile(join(chunks, name), "utf8"), join(assets, "media"));
  }
  // A development checkout can run the desktop before its first Next build.
  if (!packagedRuntime && !rules.length) {
    const modules = resolve(__dirname, "..", "node_modules");
    const misans = join(modules, "misans", "lib", "Normal");
    addFaces(await readFile(join(misans, "MiSansVF.min.css"), "utf8"), misans);
    addFaces('@font-face{font-family:Geist;font-weight:100 900;src:url(geist-latin.woff2)}',
      join(modules, "next", "dist", "next-devtools", "server", "font"));
  }
  if (!rules.length) throw new Error("No bundled font faces found");
  return { files, css: rules.join("\n") };
}

export function serveWindowFonts(session: Session) {
  if (session.protocol.isProtocolHandled(scheme)) return;
  function unavailable(error: NodeJS.ErrnoException) {
    console.warn("Could not load a bundled window font", error.code ?? error.message);
    return null;
  }
  const fonts = windowFonts().catch(unavailable);
  session.protocol.handle(scheme, async request => {
    const bundle = await fonts;
    const headers = { "Access-Control-Allow-Origin": "null" };
    if (bundle && request.url === origin + "/fonts.css") {
      return new Response(bundle.css, { headers: { ...headers, "Content-Type": "text/css" } });
    }
    const file = bundle?.files.get(request.url);
    if (file) {
      const bytes = await readFile(file).catch(unavailable);
      if (bytes) return new Response(bytes, { headers: { ...headers, "Content-Type": "font/woff2" } });
    }
    // Missing assets must leave Update and Quit usable with the system fallback.
    return new Response(null, { status: 404, headers });
  });
}
