// Frozen preview stored by the version that also read project declarations.
export const priorNodeInspection = `# Inspect node resolution, environment sources and local version declarations only
$global:PSModuleAutoLoadingPreference = 'None'
$matchesFound = @(Get-Command -Name 'node' -All -ListImported -ErrorAction SilentlyContinue)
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
