import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

type Edge = { to: string; kind: string };
type Boundaries = {
  runtime: string[]; harness: string[]; services: string[];
  forbiddenLoads?: { from: string[]; to: string[]; reason: string }[];
};
const computed = "<computed module>";
const resolveOnly = "path resolution";
const clients = ["@prisma/client", "node:sqlite"];

function references(file: ts.SourceFile, add: (specifier: string, kind: string) => void) {
  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const specifier = node.moduleSpecifier;
      if (!specifier || !ts.isStringLiteral(specifier)) return;
      const importing = ts.isImportDeclaration(node);
      const names = importing ? node.importClause?.namedBindings : node.exportClause;
      const typed = (importing ? node.importClause?.isTypeOnly : node.isTypeOnly)
        || (!(importing && node.importClause?.name) && names && "elements" in names
          && names.elements.length && names.elements.every(element => element.isTypeOnly));
      add(specifier.text, (importing ? "import" : "export") + (typed ? " type" : ""));
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      add(node.argument.literal.text, "import().type");
    } else if (ts.isCallExpression(node)) {
      const call = node.expression;
      const name = node.arguments[0];
      const target = name && ts.isStringLiteralLike(name) ? name.text : computed;
      if (call.kind === ts.SyntaxKind.ImportKeyword) add(target, "import()");
      else if (ts.isIdentifier(call) && call.text === "require") add(target, "require()");
      else if (ts.isPropertyAccessExpression(call) && call.name.text === "resolve"
        && (ts.isMetaProperty(call.expression) || (ts.isIdentifier(call.expression) && call.expression.text === "require"))) {
        add(target, resolveOnly);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
}

/** Resolve only reachable project files. No full program, emit or scan of generated directories. */
function sourceReader(project: string, loaded: Map<string, string>) {
  const { config, error } = ts.readConfigFile(join(project, "tsconfig.json"), ts.sys.readFile);
  if (error) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, "\n"));
  const { options } = ts.parseJsonConfigFileContent(config, { ...ts.sys, readDirectory: () => [] }, project);
  const cache = ts.createModuleResolutionCache(project, ts.sys.useCaseSensitiveFileNames ? s => s : s => s.toLowerCase(), options);
  const root = join(project, "src");
  const files = new Map(loaded);
  const graph = new Map<string, Edge[]>();
  return (id: string) => {
    if (id === computed || clients.includes(id)) return [];
    if (graph.has(id)) return graph.get(id)!;
    const file = files.get(id) ?? join(root, id + ".ts");
    const edges: Edge[] = [];
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
    references(source, (name, kind) => {
      if (name === computed || clients.includes(name)) {
        edges.push({ to: name, kind });
        return;
      }
      const target = ts.resolveModuleName(name, file, options, ts.sys, cache).resolvedModule;
      if (!target || target.isExternalLibraryImport || !/\.tsx?$/.test(target.resolvedFileName)) return;
      const to = relative(root, target.resolvedFileName).split(sep).join("/").replace(/\.tsx?$/, "");
      if (to.startsWith("../")) return;
      files.set(to, target.resolvedFileName);
      edges.push({ to, kind });
    });
    graph.set(id, edges);
    return edges;
  };
}

/** Keep a shortest witness for each destination, including every intermediate edge. */
function paths(entries: string[], read: (id: string) => Edge[]) {
  const paths = new Map(entries.map(id => [id, id]));
  for (const [from, path] of paths) {
    for (const { to, kind } of read(from)) {
      if (!paths.has(to)) paths.set(to, path + " --" + kind + "--> " + to);
    }
  }
  return paths;
}

/** Install before importing any project modules so shared, cached dependencies retain their edges. */
export function observeExecutionDependencies(project = fileURLToPath(new URL("../../", import.meta.url))) {
  const root = pathToFileURL(join(project, "src") + sep).href;
  const external = new Map<string, string>();
  const id = (url?: string) => url?.startsWith(root) ? decodeURI(url.slice(root.length)).replace(/\.tsx?$/, "") : url && external.get(url);
  const resolved = new Map<string, Set<string>>();
  const loaded = new Map<string, string>();
  const hook = registerHooks({
    resolve(specifier, context, next) {
      const result = next(specifier, context);
      if (clients.includes(specifier)) external.set(result.url, specifier);
      const from = id(context.parentURL);
      const to = id(result.url);
      if (from && to) {
        if (!resolved.has(from)) resolved.set(from, new Set());
        resolved.get(from)!.add(to);
      }
      return result;
    },
    load(url, context, next) {
      const result = next(url, context);
      const target = id(url);
      if (target) loaded.set(target, external.get(url) ?? fileURLToPath(url));
      return result;
    },
  });

  function check({ runtime, harness, services, forbiddenLoads = [] }: Boundaries) {
    const source = sourceReader(project, loaded);
    const observed = (from: string) => [...resolved.get(from) ?? []].flatMap(to => {
      if (!loaded.has(to)) return [];
      const edges = source(from);
      const value = edges.find(edge => edge.to === to && (edge.kind === "import" || edge.kind === "export"));
      // import.meta.resolve fires the same hook as a dynamic import. If both
      // could explain a lookup, report the path for review below.
      if (!value && edges.some(edge => edge.kind === resolveOnly && (edge.to === to || edge.to === computed))) return [];
      const deferred = edges.find(edge => edge.to === to && (edge.kind === "import()" || edge.kind === "require()"));
      return [{ to, kind: value?.kind ?? deferred?.kind ?? "observed load" }];
    });
    const failures: string[] = [], review: string[] = [];
    const policyLoads = paths(harness, observed);
    const concrete = new Set([...services, ...clients]);
    for (const [to, path] of policyLoads) {
      if (concrete.has(to)) failures.push("Harness loaded an execution or storage service: " + path);
    }
    for (const { from, to, reason } of forbiddenLoads) {
      const reachable = paths(from, observed);
      for (const id of to) if (reachable.has(id)) failures.push(reason + ": " + reachable.get(id));
    }
    for (const entry of runtime) {
      const forward = paths([entry], observed);
      for (const policy of harness) if (forward.has(policy)) {
        const back = paths([policy], observed).get(entry);
        if (back) failures.push("Runtime/Harness load cycle: " + forward.get(policy) + back.slice(policy.length));
      }
    }
    for (const [to, path] of paths(harness, source)) {
      if (to === computed || ((concrete.has(to) || runtime.includes(to)) && !policyLoads.has(to))) {
        review.push("Source reference only, check the symbols and loading conditions: " + path);
      }
    }
    return { failures, review };
  }
  return { check, close: () => hook.deregister() };
}
