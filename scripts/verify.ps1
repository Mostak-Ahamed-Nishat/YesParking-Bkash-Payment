<#
.SYNOPSIS
  Rebuilds .workspace/ and type-checks it (tsc --noEmit) with Yes Parking's own TypeScript.

.DESCRIPTION
  Prints every compiler error, then a summary separating errors in module files (Bkash*)
  from errors in Yes Parking files. The Yes Parking baseline is 0 errors (docs/IMPLEMENTATION_PLAN.md,
  Findings), so any error in a Yes Parking file is caused by the module or its registration lines.
  Exit code = tsc exit code.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\verify.ps1
#>
[CmdletBinding()]
param(
  [string]$YesParkingPath
)
$ErrorActionPreference = "Stop"

$moduleRoot = Split-Path $PSScriptRoot -Parent
$workspace = Join-Path $moduleRoot ".workspace"

$workspaceArgs = @{}
if ($YesParkingPath) { $workspaceArgs.YesParkingPath = $YesParkingPath }
& (Join-Path $PSScriptRoot "workspace.ps1") @workspaceArgs

Write-Host "[verify] Type-checking workspace (tsc --noEmit)..."
Push-Location $workspace
try {
  # tsc writes diagnostics to stdout
  $output = @(& node "node_modules\typescript\bin\tsc" --noEmit -p tsconfig.json)
  $exitCode = $LASTEXITCODE
} finally {
  Pop-Location
}

$output | ForEach-Object { Write-Host $_ }

$errorLines = @($output | Where-Object { $_ -match ': error TS\d+' })
$moduleErrors = @($errorLines | Where-Object { $_ -match '[\\/]Bkash[^\\/]*\.(ts|ejs)\(' })
$yesParkingErrors = $errorLines.Count - $moduleErrors.Count

Write-Host ""
Write-Host "[verify] Errors in module files      : $($moduleErrors.Count)"
Write-Host "[verify] Errors in Yes Parking files : $yesParkingErrors (baseline 0 - any here come from the module or its registrations)"
if ($exitCode -eq 0) {
  Write-Host "[verify] PASSED"
} else {
  Write-Host "[verify] FAILED (tsc exit code $exitCode)"
}
exit $exitCode
