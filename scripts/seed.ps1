<#
.SYNOPSIS
  Creates test data (user, parking space, 3 bookings) in the local Docker database and writes
  postman\bkash-local.postman_environment.json with a ready token and ids.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\seed.ps1
#>
$ErrorActionPreference = "Stop"

$moduleRoot = Split-Path $PSScriptRoot -Parent
$workspace = Join-Path $moduleRoot ".workspace"

# reuse the workspace of a running server (rebuilding would delete its files); build only if missing
if (-not (Test-Path -LiteralPath (Join-Path $workspace "scripts\seed-test-data.ts"))) {
  & (Join-Path $PSScriptRoot "workspace.ps1") | Out-Null
}

Push-Location $workspace
$previousOptions = $env:TS_NODE_COMPILER_OPTIONS
try {
  # the tool lives outside src/, so widen rootDir for this run only
  $env:TS_NODE_COMPILER_OPTIONS = '{"rootDir":"."}'
  & node "node_modules\ts-node\dist\bin.js" "scripts\seed-test-data.ts"
  $exitCode = $LASTEXITCODE
} finally {
  $env:TS_NODE_COMPILER_OPTIONS = $previousOptions
  Pop-Location
}
exit $exitCode
