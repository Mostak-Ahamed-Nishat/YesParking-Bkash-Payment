<#
.SYNOPSIS
  Runs the bKash sandbox check tool (scripts/bkash-sandbox-test.ts) inside a fresh .workspace/.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\sandbox.ps1 token
  powershell -ExecutionPolicy Bypass -File scripts\sandbox.ps1 create 10
  powershell -ExecutionPolicy Bypass -File scripts\sandbox.ps1 query <paymentID>
  powershell -ExecutionPolicy Bypass -File scripts\sandbox.ps1 execute <paymentID>
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true, Position = 0)]
  [ValidateSet("token", "create", "execute", "query")]
  [string]$Command,
  [Parameter(Position = 1)]
  [string]$Argument
)
$ErrorActionPreference = "Stop"

$moduleRoot = Split-Path $PSScriptRoot -Parent
$workspace = Join-Path $moduleRoot ".workspace"

& (Join-Path $PSScriptRoot "workspace.ps1") | Out-Null

$nodeArgs = @("node_modules\ts-node\dist\bin.js", "scripts\bkash-sandbox-test.ts", $Command)
if ($Argument) { $nodeArgs += $Argument }

Push-Location $workspace
$previousOptions = $env:TS_NODE_COMPILER_OPTIONS
try {
  # the tool lives outside src/, so widen rootDir for this run only
  $env:TS_NODE_COMPILER_OPTIONS = '{"rootDir":"."}'
  & node @nodeArgs
  $exitCode = $LASTEXITCODE
} finally {
  $env:TS_NODE_COMPILER_OPTIONS = $previousOptions
  Pop-Location
}
exit $exitCode
