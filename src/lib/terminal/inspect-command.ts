import { z } from "zod";
import { credentialName, inheritedName, reservedName } from "./environment-policy";

const inspectionName = z.string().regex(/^[\p{L}\p{N}_][\p{L}\p{M}\p{N}_.+-]{0,63}$/u);
export const inspectionTarget = z.union([inspectionName, z.array(inspectionName).min(1).max(8)
  .refine(names => new Set(names.map(name => name.toUpperCase())).size === names.length, "Use distinct command names.")])
  .describe("Instead of command, look up a bare name or a list of distinct names in one fresh foreground PowerShell. Does not run them or read project requirements.");

const variableName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,79}$/).toUpperCase()
  .refine(name => !credentialName.test(name) && (!reservedName.test(name) || inheritedName.test(name)),
    "Use only non-sensitive tool settings.");
export const inspectionVariables = z.array(variableName).min(1).max(8)
  .refine(names => new Set(names).size === names.length, "Use distinct variable names.")
  .optional()
  .describe("With inspectTool only, list distinct non-sensitive settings for sources without values. PATH is optional, already included per match.");

// The merged search path has no single variable source.
export function additionalVariables(names?: string[]) {
  return names?.filter(name => name !== "PATH") ?? [];
}

export const moreMatchesLine = "More matches omitted";
export const unresolvedLine = "Unresolved in this shell (loaded commands and PATH)";
const preamble = "$global:PSModuleAutoLoadingPreference = 'None'";
const matchLimit = 8;

// The exact preview is also the action reviewed for approval. Changing the
// requested sources must change that action even though PowerShell only looks up the name.
export function inspectionCommand(name: unknown, variables?: unknown) {
  const tool = inspectionTarget.safeParse(name);
  const names = inspectionVariables.safeParse(variables);
  if (!tool.success || !names.success) return;
  const additional = additionalVariables(names.data);
  const sources = additional.length ? " and variable sources for " + additional.join(", ") : "";
  const target = tool.data;
  const label = Array.isArray(target) ? target.join(", ") : target;
  return `# Inspect ${label} resolution and PATH sources${sources}\n${discoveryScript(target)}`;
}

// Old previews are valid history only. Expired approvals must be proposed again.
export function isLegacyInspection(input: object) {
  if (!("inspectTool" in input) || !("command" in input) || "inspectVariables" in input) return false;
  const tool = inspectionName.safeParse(input.inspectTool);
  return tool.success && input.command ===
    `# Inspect ${tool.data} resolution, environment sources and local version declarations only\n${discoveryScript(tool.data)}`;
}

/** Only a verified generated script can be abbreviated in saved context. */
export function inspectionSummary(input: { command?: unknown; inspectTool?: unknown; inspectVariables?: unknown }) {
  if (input.inspectTool && typeof input.command === "string"
    && (isLegacyInspection(input) || input.command === inspectionCommand(input.inspectTool, input.inspectVariables))) {
    return input.command.split("\n", 1)[0];
  }
}

// Avoid module loading and keep function bodies and the search path private.
function discoveryScript(target: string | string[]) {
  const name = Array.isArray(target) ? "$lookup" : `'${target}'`;
  const lookup = `$matchesFound = @(Get-Command -Name ${name} -All -ListImported -ErrorAction SilentlyContinue)
foreach ($item in $matchesFound[0..${matchLimit - 1}]) {
  if ($null -eq $item) { continue }
  $target = if ($item.CommandType -eq 'Alias') {
    # The alias can refer to a command in a module that is not loaded.
    if ($item.Definition -match '^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,127}$') { $item.Definition }
  } else { $item.Path }
  [Console]::WriteLine(("{0}|{1}|{2}" -f $item.CommandType, $item.Name, $target))
}
if ($matchesFound.Count -gt ${matchLimit}) { [Console]::WriteLine('${moreMatchesLine}') }
if (!$matchesFound.Count) { [Console]::WriteLine('${unresolvedLine}') }`;
  // Preserve the exact single-name preview on existing approvals. A returned
  // command can match several requests (e.g. with and without its extension).
  if (!Array.isArray(target)) return `${preamble}\n${lookup}`;
  return `${preamble}
foreach ($lookup in @('${target.join("', '")}')) {
  [Console]::WriteLine("[$lookup]")
  ${lookup.replaceAll("\n", "\n  ")}
}`;
}
