<#
.SYNOPSIS
  Starts Yes Parking + the bKash module locally on http://localhost:3000 for manual API testing.

.DESCRIPTION
  1. Starts the Docker test MongoDB + Redis (if not running).
  2. Rebuilds .workspace/ (Yes Parking copy + module + registrations; the real repo is never touched).
  3. Compiles it and runs the server in this window. Stop with Ctrl+C.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\start-server.ps1
#>
$ErrorActionPreference = "Stop"

$moduleRoot = Split-Path $PSScriptRoot -Parent
$workspace = Join-Path $moduleRoot ".workspace"

Push-Location $moduleRoot
try {
  docker compose up -d | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Docker is not running. Start Docker Desktop and try again." }
} finally {
  Pop-Location
}

& (Join-Path $PSScriptRoot "workspace.ps1") | Out-Null

Push-Location $workspace
try {
  Write-Host "[server] Compiling..."
  & node "node_modules\typescript\bin\tsc"
  if ($LASTEXITCODE -ne 0) { throw "Compile failed" }
  & node "node_modules\ncp\bin\ncp" "src\web\views" "dist\web\views"
  Write-Host "[server] Starting on http://localhost:3000 (Ctrl+C to stop)"
  & node "dist\index.js"
} finally {
  Pop-Location
}
