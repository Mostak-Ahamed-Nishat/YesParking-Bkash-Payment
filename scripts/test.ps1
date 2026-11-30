<#
.SYNOPSIS
  Rebuilds .workspace/ and runs the module tests (scripts/test/*.test.ts) with Node's built-in test runner.

.DESCRIPTION
  Each test file runs in its own process through ts-node (full type-checking).
  Tests use the Docker test MongoDB, in a dedicated *_autotest database that is emptied first.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\test.ps1
  powershell -ExecutionPolicy Bypass -File scripts\test.ps1 -Filter phase2
#>
[CmdletBinding()]
param(
  # run only test files whose name contains this text
  [string]$Filter = ""
)
$ErrorActionPreference = "Stop"

$moduleRoot = Split-Path $PSScriptRoot -Parent
$workspace = Join-Path $moduleRoot ".workspace"

& (Join-Path $PSScriptRoot "workspace.ps1") | Out-Null

$testFiles = @(Get-ChildItem -LiteralPath (Join-Path $workspace "scripts\test") -Filter "*.test.ts" -File |
  Where-Object { $_.Name -like "*$Filter*" } | Sort-Object Name)
if ($testFiles.Count -eq 0) { throw "No test files matched '$Filter'" }

$failed = @()
Push-Location $workspace
$previousOptions = $env:TS_NODE_COMPILER_OPTIONS
try {
  # tests live outside src/, so widen rootDir for these runs only
  $env:TS_NODE_COMPILER_OPTIONS = '{"rootDir":"."}'
  foreach ($file in $testFiles) {
    Write-Host "`n[test] ===== $($file.Name) ====="
    & node "node_modules\ts-node\dist\bin.js" "scripts\test\$($file.Name)"
    if ($LASTEXITCODE -ne 0) { $failed += $file.Name }
  }
} finally {
  $env:TS_NODE_COMPILER_OPTIONS = $previousOptions
  Pop-Location
}

Write-Host ""
if ($failed.Count -gt 0) {
  Write-Host "[test] FAILED: $($failed -join ', ')"
  exit 1
}
Write-Host "[test] ALL PASSED ($($testFiles.Count) file(s))"
