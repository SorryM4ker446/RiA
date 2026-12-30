import { z } from "zod";
import { credentialName, inheritedName, reservedName } from "./environment-policy";

export const inspectionName = z.string().regex(/^[\p{L}\p{N}_][\p{L}\p{M}\p{N}_.+-]{0,63}$/u)
  .describe("Instead of command, look up one bare name in a fresh foreground PowerShell. Does not run the tool or read project requirements.");

const variableName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,79}$/).toUpperCase()
  .refine(name => name !== "PATH" && !credentialName.test(name) && (!reservedName.test(name) || inheritedName.test(name)),
    "Use only non-sensitive tool settings. PATH sources are already included.");
export const inspectionVariables = z.array(variableName).min(1).max(8)
  .refine(names => new Set(names).size === names.length, "Use distinct variable names.")
  .optional()
  .describe("With inspectTool only, list relevant non-sensitive variable names to check their sources. No values. Omit for command lookup alone.");

// The exact preview is also the action reviewed for approval. Changing the
// requested sources must change that action even though PowerShell only looks up the name.
export function inspectionCommand(name: unknown, variables?: unknown) {
  const tool = inspectionName.safeParse(name);
  const names = inspectionVariables.safeParse(variables);
  if (!tool.success || !names.success) return;
  const sources = names.data ? " and variable sources for " + names.data.join(", ") : "";
  return `# Inspect ${tool.data} resolution and PATH sources${sources}\n${discoveryScript(tool.data)}`;
}

// Old previews are valid history only. Expired approvals must be proposed again.
export function isLegacyInspection(input: object) {
  if (!("inspectTool" in input) || !("command" in input) || "inspectVariables" in input) return false;
  const tool = inspectionName.safeParse(input.inspectTool);
  return tool.success && input.command ===
    `# Inspect ${tool.data} resolution, environment sources and local version declarations only\n${discoveryScript(tool.data)}`;
}

// Avoid module loading and keep function bodies and the search path private.
function discoveryScript(name: string) {
  return `$global:PSModuleAutoLoadingPreference = 'None'
$matchesFound = @(Get-Command -Name '${name}' -All -ListImported -ErrorAction SilentlyContinue)
foreach ($item in $matchesFound[0..7]) {
  if ($null -eq $item) { continue }
  $target = if ($item.CommandType -eq 'Alias') {
    # The alias can refer to a command in a module that is not loaded.
    if ($item.Definition -match '^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,127}$') { $item.Definition }
  } else { $item.Path }
  [Console]::WriteLine(("{0}|{1}|{2}" -f $item.CommandType, $item.Name, $target))
}
if ($matchesFound.Count -gt 8) { [Console]::WriteLine('More matches omitted') }
if (!$matchesFound.Count) { [Console]::WriteLine('Unresolved in this shell (loaded commands and PATH)') }`;
}
