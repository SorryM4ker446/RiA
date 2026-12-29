import { z } from "zod";

export const inspectionName = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,63}$/)
  .describe("Instead of command, supply one bare tool name to inspect its current PowerShell resolution and relevant project requirements. Foreground only. Does not execute the tool.");

// Expand before approval. Never evaluate a supplied expression or load a module
// for discovery. Do not print function bodies, scripts or the search path.
export function inspectionCommand(name: string) {
  inspectionName.parse(name);
  return `# Inspect ${name} resolution, environment sources and local version declarations only
$global:PSModuleAutoLoadingPreference = 'None'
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
