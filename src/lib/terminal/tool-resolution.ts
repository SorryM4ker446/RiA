import path from "node:path";
import { inspectionPathKey, type TerminalSources } from "./environment";
import type { ToolResolution } from "./schema";

export async function toolResolution({ name, cwd, variables: names = [] }: { name: string; cwd: string; variables?: string[] },
  stdout: string, env: NodeJS.ProcessEnv, sources: TerminalSources, signal?: AbortSignal): Promise<ToolResolution> {
  // Only a single absolute directory can identify a containing location.
  // Lists, flags and other settings still report their origin without values.
  const roots = names.filter(key => {
    const value = env[key]?.trim().replace(/^"(.*)"$/, "$1");
    return value && !/[;"\r\n]/.test(value) && /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(value);
  });
  const lines = stdout.trimEnd().split(/\r?\n/);
  const entries = lines.flatMap(line => {
    const [kind, command, target] = line.split("|");
    if (!command) return [];
    const directory = target && (kind === "Application" || kind === "ExternalScript") ? path.win32.dirname(target) : undefined;
    return [{ kind, command, target, directory }];
  });
  const directories = entries.flatMap(entry => entry.directory ? [entry.directory] : []);
  const keyOf = await inspectionPathKey(directories.length
    ? [...directories, ...(env.PATH ?? "").split(";"), ...roots.map(key => env[key]!)] : [], cwd, signal);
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
    } : {}) };
  });
  return {
    name, scope: "current shell, loaded commands and PATH", runtimeVersion: "not probed",
    selected: matches[0] ?? null, shadowed: matches.slice(1), moreMatches: lines.at(-1) === "More matches omitted",
    configuration: sources.configuration,
    variables: Object.fromEntries(names.map(key => [key, sources.variable(key)])),
  };
}
