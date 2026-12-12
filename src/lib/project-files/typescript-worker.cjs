"use strict";

const { readFileSync } = require("node:fs");
const { dirname, join, posix } = require("node:path");
const { parentPort, workerData } = require("node:worker_threads");

const root = "/workspace";
const absolute = name => posix.resolve(root, name);
const source = /\.(?:[jt]sx?|[cm][jt]s)$/i;
const projectSource = file => source.test(file) && !file.includes("/node_modules/");
const maxResults = 80;
const maxProjects = 6;

// The language service never sees the grant's actual path. Its only disk
// inputs are the bundled compiler's own standard library declarations.
function snapshot(ts, files) {
  const table = new Map();
  const tree = new Map();
  const libraries = new Map();
  const bundled = new Set(ts.libMap.values());
  const libDir = dirname(require.resolve("typescript"));
  for (const [name, text] of Object.entries(files)) {
    const file = absolute(name);
    if (file !== root + "/" + name) throw new Error("Invalid snapshot");
    table.set(file, text);
    let child = file;
    for (let dir = posix.dirname(child); dir !== "/"; dir = posix.dirname(child)) {
      if (!tree.has(dir)) tree.set(dir, { files: [], directories: [] });
      const entries = tree.get(dir);
      const names = child === file ? entries.files : entries.directories;
      if (child !== file && names.includes(posix.basename(child))) break;
      names.push(posix.basename(child));
      child = dir;
    }
  }
  const entries = dir => tree.get(absolute(dir)) ?? { files: [], directories: [] };
  function readFile(name) {
    const file = absolute(name);
    if (posix.dirname(file) !== "/lib" || !bundled.has(posix.basename(file))) return table.get(file);
    if (!libraries.has(file)) {
      try { libraries.set(file, readFileSync(join(libDir, posix.basename(file)), "utf8")); }
      catch { throw new Error("Missing bundled library"); }
    }
    return libraries.get(file);
  }
  return {
    table, readFile,
    getDefaultLibFileName(settings) {
      const name = ts.getDefaultLibFileName(settings);
      bundled.add(name);
      return "/lib/" + name;
    },
    fileExists: file => readFile(file) !== undefined,
    getCurrentDirectory: () => root,
    directoryExists: dir => tree.has(absolute(dir)) || absolute(dir) === "/lib",
    getDirectories: dir => entries(dir).directories,
    realpath: absolute,
    readDirectory: (dir, extensions, exclude, include, depth) =>
      ts.matchFiles(dir, extensions, exclude, include, true, root, depth, entries, absolute),
  };
}

function navigate(ts, input) {
  const fs = snapshot(ts, input.files);
  const target = absolute(input.path);
  const nearest = file => ts.findConfigFile(posix.dirname(file), fs.fileExists);
  const primary = nearest(target);
  const names = [...fs.table.keys()];
  const projects = [primary];
  const result = { items: [], truncated: false, config: primary ? posix.relative(root, primary) : null, partial: false };
  const seen = new Set();
  const registry = ts.createDocumentRegistry(true, root);
  let anchor;
  // Resolve each consumer's imports under its own aliases, without mixing
  // unrelated packages into the target's type checking environment.
  if (input.operation === "references") {
    projects.push(...names.filter(file => file !== primary && posix.basename(file) === "tsconfig.json").sort());
    if (primary && names.some(file => projectSource(file) && !nearest(file))) projects.push(undefined);
  }
  if (projects.length > maxProjects) result.partial = true;
  for (const config of projects.slice(0, maxProjects)) {
    let options, roots;
    if (config) {
      const parsed = ts.getParsedCommandLineOfConfigFile(config, {}, {
        ...fs, useCaseSensitiveFileNames: true, onUnRecoverableConfigFileDiagnostic() {},
      });
      if (!parsed || parsed.errors.some(error => error.code !== 18003)) {
        if (config === primary) return { error: "config" };
        result.partial = true;
        continue;
      }
      roots = parsed.fileNames.filter(file => fs.table.has(file));
      if (roots.length !== parsed.fileNames.length || parsed.projectReferences?.length) result.partial = true;
      options = parsed.options;
    } else {
      roots = names.filter(file => projectSource(file) && !nearest(file));
      options = { strict: true, allowJs: true, noEmit: true, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
        jsx: ts.JsxEmit.Preserve, target: ts.ScriptTarget.ES2022 };
    }
    if (/\.(?:[cm]?js|jsx)$/.test(target)) {
      options = { ...options, allowJs: true, checkJs: options.checkJs ?? true, noEmit: true };
      if (!options.checkJs) result.partial = true;
    }
    if (config === primary && !roots.includes(target)) {
      roots.push(target);
      result.partial = true;
    }
    if (!roots.length) continue;
    const cache = ts.createModuleResolutionCache(root, name => name, options);
    const service = ts.createLanguageService({
      ...fs,
      useCaseSensitiveFileNames: () => true,
      getCompilationSettings: () => options,
      getScriptFileNames: () => roots,
      getScriptVersion: () => "1",
      getScriptSnapshot: file => {
        const text = fs.readFile(file);
        return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
      },
      resolveModuleNameLiterals: (literals, file, redirect, settings, from) => literals.map(literal => {
        const mode = ts.getModeForUsageLocation(from, literal, settings);
        const resolved = ts.resolveModuleName(literal.text, file, settings, fs, cache, redirect, mode);
        if (!resolved.resolvedModule) result.partial = true;
        return resolved;
      }),
    }, registry);
    try {
      const program = service.getProgram();
      const file = program.getSourceFile(anchor?.fileName ?? target);
      if (!file) {
        if (config === primary) return { error: "failed" };
        continue;
      }
      if (options.noCheck || program.getFileProcessingDiagnostics()?.length ||
          program.getOptionsDiagnostics().some(d => d.category === ts.DiagnosticCategory.Error)) {
        result.partial = true;
      }
      function add(name, start, length, details) {
        const script = program.getSourceFile(name);
        if (!script || !fs.table.has(name)) { result.partial = true; return; }
        const key = JSON.stringify([name, start, length, details]);
        if (seen.has(key)) return;
        if (seen.size >= maxResults) { result.truncated = true; return; }
        seen.add(key);
        const a = script.getLineAndCharacterOfPosition(start);
        const b = script.getLineAndCharacterOfPosition(start + length);
        result.items.push({ path: posix.relative(root, name), line: a.line + 1, column: a.character + 1,
          endLine: b.line + 1, endColumn: b.character + 1, ...details });
      }
      if (input.operation === "diagnostics") {
        if (file.checkJsDirective?.enabled === false || (file.isDeclarationFile && options.skipLibCheck)) result.partial = true;
        const diagnostics = [...service.getSyntacticDiagnostics(target), ...service.getSemanticDiagnostics(target)];
        for (const d of diagnostics) {
          if (d.code === 2688 || d.code === 6053) result.partial = true;
          const message = ts.flattenDiagnosticMessageText(d.messageText, "\n").replaceAll(root + "/", "");
          const end = /[\uDC00-\uDFFF]/.test(message.charAt(499)) ? 498 : 499;
          add(target, d.start ?? 0, d.length ?? 0, {
            code: d.code, severity: ts.DiagnosticCategory[d.category].toLowerCase(),
            message: message.length <= 500 ? message : message.slice(0, end) + "…",
          });
          if (result.truncated) break;
        }
      } else {
        let at = anchor?.textSpan.start, definitions;
        if (!anchor) {
          const lineStart = file.getLineStarts()[input.line - 1];
          at = lineStart + input.column - 1;
          if (!Number.isSafeInteger(at) || at < lineStart || at >= file.getLineEndOfPosition(lineStart)
            || /[\uDC00-\uDFFF]/.test(file.text.charAt(at))) return { error: "position" };
          // A sibling project may consume the same declaration without ever
          // importing the original usage file. Never re-resolve a usage under
          // that project's (possibly very different) path aliases.
          definitions = service.getDefinitionAtPosition(target, at);
          anchor = definitions?.find(hit => fs.table.has(hit.fileName));
        }
        // A renamed import has its own local symbol. Start at the declaration
        // in the primary project too, so sibling consumers are included.
        const hits = input.operation === "definition" ? definitions
          : service.getReferencesAtPosition(anchor?.fileName ?? file.fileName, anchor?.textSpan.start ?? at);
        for (const hit of hits ?? []) {
          if (input.operation === "references" && hit.fileName !== anchor?.fileName && nearest(hit.fileName) !== config) continue;
          add(hit.fileName, hit.textSpan.start, hit.textSpan.length);
          if (result.truncated) break;
        }
      }
    } finally { service.dispose(); }
    if (!anchor || result.truncated) break;
  }
  return result;
}

function format(ts, { extension, text }) {
  const name = root + "/input." + extension;
  const document = ts.ScriptSnapshot.fromString(text);
  const service = ts.createLanguageService({
    getCurrentDirectory: () => root,
    getCompilationSettings: () => ({ allowJs: true, noResolve: true, noLib: true, jsx: ts.JsxEmit.Preserve, target: ts.ScriptTarget.Latest }),
    getScriptFileNames: () => [name],
    getScriptVersion: () => "1",
    getScriptSnapshot: file => file === name ? document : undefined,
    getDefaultLibFileName: () => "",
    fileExists: file => file === name,
    readFile: file => file === name ? text : undefined,
  });
  try {
    if (service.getSyntacticDiagnostics(name).length) return { error: "syntax" };
    const options = { ...ts.getDefaultFormatCodeSettings("\n"), indentSize: 2, tabSize: 2 };
    const changes = service.getFormattingEditsForDocument(name, options);
    if (changes.length > 20000) return { error: "limit" };
    return changes.map(({ span, newText }) => ({ start: span.start, end: span.start + span.length, text: newText }));
  } finally { service.dispose(); }
}

let compiler;
try { compiler = require("typescript"); }
catch { parentPort.postMessage({ error: "unavailable" }); }
if (compiler) {
  try { parentPort.postMessage(workerData.operation === "format" ? format(compiler, workerData) : navigate(compiler, workerData)); }
  catch (error) { parentPort.postMessage({ error: error.message === "Missing bundled library" ? "unavailable" : "failed" }); }
}
