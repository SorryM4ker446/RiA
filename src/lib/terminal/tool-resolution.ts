import path from "node:path";
import { inspectionPathKey, type TerminalSources } from "./environment";
import { additionalVariables, moreMatchesLine, unresolvedLine } from "./inspect-command";
import type { ToolResolution } from "./schema";

type Entry = { kind: string; command: string; target: string; directory?: string };

function readLookups(target: string | string[], stdout: string) {
  const lines = stdout.trimEnd().split(/\r?\n/);
  const groups = [];
  let i = 0;
  for (const name of Array.isArray(target) ? target : [target]) {
    if (Array.isArray(target) && lines[i++] !== `[${name}]`) return;
    const entries: Entry[] = [];
    while (lines[i]?.includes("|")) {
      const [kind, command, target, extra] = lines[i++].split("|");
      if (!kind || !command || target === undefined || extra !== undefined) return;
      const directory = target && (kind === "Application" || kind === "ExternalScript") ? path.win32.dirname(target) : undefined;
      entries.push({ kind, command, target, directory });
    }
    if (!entries.length && lines[i++] !== unresolvedLine) return;
    const moreMatches = entries.length > 0 && lines[i] === moreMatchesLine;
    if (moreMatches) i++;
    groups.push({ name, entries, moreMatches });
  }
  return i === lines.length ? groups : undefined;
}

export async function toolResolution({ name, cwd, variables }: { name: string | string[]; cwd: string; variables?: string[] },
  stdout: string, env: NodeJS.ProcessEnv, sources: TerminalSources, signal?: AbortSignal): Promise<ToolResolution | undefined> {
  const groups = readLookups(name, stdout);
  if (!groups) return;
  const names = additionalVariables(variables);
  // Only a single absolute directory can identify a containing location.
  // Lists, flags and other settings still report their origin without values.
  const roots = names.filter(key => {
    const value = env[key]?.trim().replace(/^"(.*)"$/, "$1");
    return value && !/[;"\r\n]/.test(value) && /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(value);
  });
  const directories = groups.flatMap(group => group.entries.flatMap(entry => entry.directory ? [entry.directory] : []));
  const keyOf = await inspectionPathKey(directories.length
    ? [...directories, ...(env.PATH ?? "").split(";"), ...roots.map(key => env[key]!)] : [], cwd, signal);
  function match({ kind, command, target, directory }: Entry) {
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
    } : {}) };
  }
  const tools = groups.map(({ name, entries, moreMatches }) => {
    // The same executable can appear through both relative and absolute
    // search entries. Keep the first spelling and its original precedence.
    const seen = new Set<string>();
    const matches = entries.filter(({ kind, directory, target }) => {
      if (!directory) return true;
      const key = kind + "|" + path.win32.join(keyOf(directory), path.win32.basename(target));
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).map(match);
    return { name, selected: matches[0] ?? null, shadowed: matches.slice(1), moreMatches };
  });
  return {
    ...(Array.isArray(name) ? { tools } : tools[0]),
    scope: "current shell, loaded commands and PATH", runtimeVersion: "not probed",
    configuration: sources.configuration,
    variables: Object.fromEntries(names.map(key => [key, sources.variable(key)])),
  };
}
