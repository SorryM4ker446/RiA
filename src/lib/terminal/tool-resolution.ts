import path from "node:path";
import { LOCAL_FILE_LIMITS, LocalFileRefused } from "@/lib/local-files/limits";
import { isSameOrInside, resolveProjectFile } from "@/lib/local-files/safe-path";
import { readBoundVersion } from "@/lib/project-files/service";
import { decodeProjectText } from "@/lib/project-files/text";
import { inspectionPathKey, type TerminalSources } from "./environment";

function family(name: string) {
  const base = name.toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/, "");
  if (/^(?:py|python|pip)(?:\d+(?:\.\d+)?)?$/.test(base)) return "python";
  if (/^(?:node|npm|npx|pnpm|pnpx|yarn|corepack)$/.test(base)) return "node";
}

const variables = {
  python: ["VIRTUAL_ENV", "CONDA_PREFIX", "PYENV_ROOT", "PYENV_HOME", "PYENV_VERSION", "PYTHONHOME", "PYTHONPATH"],
  node: ["NVM_HOME", "NVM_SYMLINK", "VOLTA_HOME", "NODE_PATH", "NPM_CONFIG_PREFIX", "COREPACK_HOME"],
};
const declarations = { python: [".python-version", "pyproject.toml"], node: [".nvmrc", "package.json"] };

// Only return recognized version fields. A project's files can contain
// credentials, instructions, unrelated scripts or arbitrary non-version text.
function constraint(value: unknown) {
  return typeof value === "string" && /^(?=.{1,100}$)(?:[0-9vVxX*.,|<>=!^~ +\-]|(?:alpha|beta|rc|dev|post))+$/.test(value.trim())
    ? value.trim() : "unsupported";
}

function versionFields(file: string, text: string): Record<string, string> {
  if (file === "package.json") {
    const json = JSON.parse(text);
    if (!json || typeof json !== "object" || Array.isArray(json)) throw new Error("Invalid manifest");
    const fields: Record<string, string> = {};
    for (const key of ["node", "npm", "pnpm", "yarn"]) {
      if (json.engines?.[key] !== undefined) fields["engines." + key] = constraint(json.engines[key]);
    }
    if (json.packageManager !== undefined) {
      const match = typeof json.packageManager === "string" &&
        /^(npm|pnpm|yarn)@(\d+(?:\.\d+){0,2}(?:-(?:alpha|beta|rc)[.\d]*)?)(?:\+sha\d+\.[a-f0-9]+)?$/i.exec(json.packageManager);
      fields.packageManager = match && match[2].length <= 100 ? match[1] + "@" + match[2] : "unsupported";
    }
    return fields;
  }
  if (file === "pyproject.toml") {
    // Recognize simple PEP 621 / Poetry declarations. Don't extract examples
    // from multi-line strings or guess when a key has an unfamiliar form.
    if (/"""|'''/.test(text)) return { syntax: "unsupported" };
    let section = "";
    const result: Record<string, string> = {};
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.startsWith("[")) section = trimmed.split("#")[0].trim();
      const key = section === "[project]" ? "requires-python" : section === "[tool.poetry.dependencies]" ? "python" : null;
      if (!key || trimmed.split("=", 1)[0].trim() !== key) continue;
      const match = /^([\w-]+)\s*=\s*(["'])([^"']*)\2\s*(?:#.*)?$/.exec(trimmed);
      const field = section + "." + key;
      result[field] = !result[field] && match?.[1] === key ? constraint(match[3]) : "unsupported";
    }
    return result;
  }
  const version = text.split(/\r?\n/).map(line => line.replace(/(?:^|\s)#.*/, "").trim()).filter(Boolean).join("\n");
  return { version: file === ".nvmrc" && /^(?:node|stable|lts\/(?:\*|[a-z]{3,12}))$/i.test(version) ? version : constraint(version) };
}

export async function projectRequirements(root: string, cwd: string, tool: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!isSameOrInside(cwd, root)) throw new LocalFileRefused("outside-grant", "The working directory is outside the granted workspace.");
  const group = family(tool);
  const results: { file: string; fields?: Record<string, string>; unavailable?: true; searchIncomplete?: true }[] = [];
  if (!group) return results;
  for (const file of declarations[group]) {
    for (let directory = cwd, depth = 0; ; depth++, directory = path.dirname(directory)) {
      signal?.throwIfAborted();
      if (depth > LOCAL_FILE_LIMITS.depth) {
        results.push({ file, searchIncomplete: true });
        break;
      }
      const name = path.relative(root, path.join(directory, file)).replaceAll("\\", "/");
      try {
        const target = await resolveProjectFile({ realPath: root }, name, "read");
        signal?.throwIfAborted();
        if (!target.expectedIdentity || target.relativePath !== name || target.byteSize > 256 * 1024) {
          results.push({ file: name, unavailable: true });
        } else {
          const bytes = await readBoundVersion(target.absolutePath, target.expectedIdentity, signal);
          signal?.throwIfAborted();
          results.push({ file: name, fields: versionFields(file, decodeProjectText(bytes).text) });
        }
        break;
      } catch (error) {
        signal?.throwIfAborted();
        if (!(error instanceof LocalFileRefused && error.reason === "not-found")) {
          results.push({ file: name, unavailable: true });
          break;
        }
      }
      if (path.relative(root, directory) === "") break;
    }
  }
  return results;
}

export async function toolResolution(name: string, stdout: string, env: NodeJS.ProcessEnv, sources: TerminalSources,
  requirements: Awaited<ReturnType<typeof projectRequirements>>, signal?: AbortSignal) {
  const group = family(name);
  const names = group ? variables[group] : [];
  const roots = names.filter(key => !["PYTHONPATH", "NODE_PATH", "PYENV_VERSION"].includes(key) && env[key]);
  const entries = stdout.trimEnd().split(/\r?\n/).flatMap(line => {
    const [kind, command, target] = line.split("|");
    if (!command) return [];
    const directory = target && path.win32.isAbsolute(target) ? path.win32.dirname(target) : undefined;
    return [{ kind, command, target, directory }];
  });
  const directories = entries.flatMap(entry => entry.directory ? [entry.directory] : []);
  const keyOf = await inspectionPathKey(directories.length
    ? [...directories, ...(env.PATH ?? "").split(";"), ...roots.map(key => env[key]!)] : [], signal);
  const matches = entries.map(({ kind, command, target, directory }) => {
    const location = directory && keyOf(directory);
    const under = (key: string) => {
      const base = keyOf(env[key]!);
      if (!location || !path.win32.isAbsolute(base)) return false;
      const relative = path.win32.relative(base, location);
      return relative !== ".." && !relative.startsWith("..\\") && !path.win32.isAbsolute(relative);
    };
    const locations = roots.filter(under);
    return { kind, command, ...(target ? { target } : {}), ...(directory && location ? {
      pathSource: sources.pathSource(directory, keyOf), locations,
      ...(/\\WindowsApps$/i.test(location) ? { possibleAppAlias: true } : {}),
      ...(/\\(?:shims|volta\\bin)$/i.test(location) || locations.some(key => /^(NVM_|VOLTA_|PYENV_)/.test(key))
        ? { possibleManagerEntry: true } : {}),
    } : {}) };
  });
  return {
    name, scope: "current shell, loaded commands and PATH", runtimeVersion: "not probed",
    selected: matches[0] ?? null, shadowed: matches.slice(1), moreMatches: stdout.includes("More matches omitted"),
    configuration: sources.configuration,
    variables: Object.fromEntries(names.map(key => [key, sources.variable(key)])), requirements,
  };
}
export type ToolResolution = Awaited<ReturnType<typeof toolResolution>>;
