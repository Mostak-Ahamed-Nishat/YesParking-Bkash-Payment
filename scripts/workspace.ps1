<#
.SYNOPSIS
  Builds (or removes) .workspace/ : a disposable copy of Yes Parking with this module overlaid.

.DESCRIPTION
  The real yes-parking-ccc-api repo is only READ, never written.
  1. Copies yes-parking-ccc-api/src, tsconfig.json and package.json into .workspace/
  2. Overlays BkashPaymentService/src at identical paths. Aborts if any module file
     would overwrite an existing Yes Parking file (hard rule: new files only).
  3. Links yes-parking-ccc-api/node_modules into .workspace/ (directory junction, nothing installed).
  4. Applies the integration registrations (docs/ARCHITECTURE.md section 15) to the
     workspace copy only, for module files that already exist.
  5. Copies BkashPaymentService/.env into .workspace/ when present.

  Safety: the node_modules junction points at the REAL Yes Parking node_modules. A recursive
  delete that follows it would destroy them, so links are always detached (non-recursively,
  verified) before .workspace/ is deleted. Never delete .workspace/ by hand - use -Clean.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\workspace.ps1
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\workspace.ps1 -Clean
#>
[CmdletBinding()]
param(
  # default resolved below: $PSScriptRoot is empty inside param() defaults on Windows PowerShell 5.1 with -File
  [string]$YesParkingPath,
  # remove .workspace/ safely and exit
  [switch]$Clean
)
$ErrorActionPreference = "Stop"

$moduleRoot = Split-Path $PSScriptRoot -Parent
if (-not $YesParkingPath) { $YesParkingPath = Join-Path $moduleRoot "..\yes-parking-ccc-api" }
$moduleSrc = Join-Path $moduleRoot "src"
$workspace = Join-Path $moduleRoot ".workspace"
$workspaceSrc = Join-Path $workspace "src"

function Write-Step([string]$message) {
  Write-Host "[workspace] $message"
}

function Invoke-Robocopy([string]$from, [string]$to, [string[]]$extra = @()) {
  & robocopy $from $to /E /NFL /NDL /NJH /NJS /NP @extra | Out-Null
  # robocopy: 0-7 = success, 8+ = failure
  if ($LASTEXITCODE -ge 8) { throw "robocopy failed ($LASTEXITCODE): $from -> $to" }
  $global:LASTEXITCODE = 0
}

function Remove-Workspace {
  if (-not (Test-Path -LiteralPath $workspace)) { return }
  # Detach links first. Directory.Delete(path, $false) removes the link itself, never its target.
  # Get-ChildItem also lists broken links (Test-Path would report them as missing).
  foreach ($item in @(Get-ChildItem -LiteralPath $workspace -Force)) {
    if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
      [System.IO.Directory]::Delete($item.FullName, $false)
      if ([System.IO.Directory]::Exists($item.FullName) -or [System.IO.File]::Exists($item.FullName)) {
        throw "Could not detach link '$($item.FullName)'. Aborting to protect its target."
      }
    }
  }
  Remove-Item -LiteralPath $workspace -Recurse -Force
}

# Freshly copied files can be locked for a moment by antivirus or the editor's file watcher; retry briefly.
function Set-LinesWithRetry([string]$path, [string[]]$lines) {
  for ($attempt = 1; ; $attempt++) {
    try {
      Set-Content -LiteralPath $path -Value $lines -Encoding utf8
      return
    } catch [System.IO.IOException] {
      # about 25 s in total: antivirus scans of a freshly copied tree can hold files for several seconds
      if ($attempt -ge 30) { throw }
      Start-Sleep -Milliseconds ([Math]::Min(200 * $attempt, 1000))
    }
  }
}

# Files that receive integration registrations (relative to src). They are excluded from the bulk copy and
# written once, already modified: editing a just-copied file races with file watchers/indexers that keep
# freshly created files open.
$registeredFiles = @("api\v2\routes\index.ts", "web\routes\index.ts", "index.ts")

function Add-RouterRegistration([string]$relativePath, [string]$importLine, [string]$useLine) {
  $sourceFile = Join-Path $YesParkingSrc $relativePath
  $lines = [System.Collections.Generic.List[string]]@(Get-Content -LiteralPath $sourceFile)
  $exportLines = @(for ($i = 0; $i -lt $lines.Count; $i++) { if ($lines[$i] -match '^export \{ router as ') { $i } })
  if ($exportLines.Count -ne 1) {
    throw "Expected exactly one 'export { router as ... }' line in $sourceFile, found $($exportLines.Count)"
  }
  $lines.Insert($exportLines[0], $useLine)
  # import goes on the first line: always valid, even if the file has multi-line imports
  $lines.Insert(0, $importLine)
  Set-LinesWithRetry (Join-Path $workspaceSrc $relativePath) $lines
}

# registered files without a matching module file are copied unchanged
function Copy-Unregistered([string]$relativePath) {
  $target = Join-Path $workspaceSrc $relativePath
  if (-not (Test-Path -LiteralPath $target)) { Copy-Item -LiteralPath (Join-Path $YesParkingSrc $relativePath) -Destination $target }
}

# --- clean only ------------------------------------------------------------------
if ($Clean) {
  Remove-Workspace
  Write-Step "Removed $workspace"
  return
}

# --- 1. validate source repo -------------------------------------------------------
if (-not (Test-Path -LiteralPath (Join-Path $YesParkingPath "src"))) {
  throw "Yes Parking not found at '$YesParkingPath' (expected a 'src' folder). Pass -YesParkingPath."
}
$YesParkingPath = (Resolve-Path -LiteralPath $YesParkingPath).Path
$yesParkingModules = Join-Path $YesParkingPath "node_modules"
if (-not (Test-Path -LiteralPath $yesParkingModules)) {
  throw "Yes Parking node_modules missing at '$yesParkingModules'. Run 'npm install' there first."
}
Write-Step "Source: $YesParkingPath"

# --- 2. fresh workspace ------------------------------------------------------------
Remove-Workspace
New-Item -ItemType Directory -Path $workspace | Out-Null

# --- 3. copy Yes Parking -----------------------------------------------------------
$YesParkingSrc = Join-Path $YesParkingPath "src"
$excluded = @($registeredFiles | ForEach-Object { Join-Path $YesParkingSrc $_ })
Invoke-Robocopy $YesParkingSrc $workspaceSrc (@("/XF") + $excluded)
Copy-Item -LiteralPath (Join-Path $YesParkingPath "tsconfig.json"), (Join-Path $YesParkingPath "package.json") -Destination $workspace
Write-Step "Copied Yes Parking src, tsconfig.json, package.json"

# --- 4. overlay module (new files only) --------------------------------------------
$moduleSrcFull = (Get-Item -LiteralPath $moduleSrc).FullName
$moduleFiles = @(Get-ChildItem -LiteralPath $moduleSrcFull -Recurse -File | Where-Object { $_.Name -ne ".gitkeep" })
$collisions = @(foreach ($file in $moduleFiles) {
  $relative = $file.FullName.Substring($moduleSrcFull.Length).TrimStart('\')
  # checked against the Yes Parking source, so files excluded from the bulk copy are protected too
  if (Test-Path -LiteralPath (Join-Path $YesParkingSrc $relative)) { $relative }
})
if ($collisions.Count -gt 0) {
  throw "Module files would overwrite existing Yes Parking files: $($collisions -join ', ')"
}
Invoke-Robocopy $moduleSrcFull $workspaceSrc @("/XF", ".gitkeep")
Write-Step "Overlaid $($moduleFiles.Count) module file(s)"

# dev tools and tests (scripts/**/*.ts) import ../src/..., which resolves inside the workspace
$scriptsRoot = (Get-Item -LiteralPath (Join-Path $moduleRoot "scripts")).FullName
$devTools = @(Get-ChildItem -LiteralPath $scriptsRoot -Filter "*.ts" -File -Recurse)
foreach ($tool in $devTools) {
  $target = Join-Path (Join-Path $workspace "scripts") $tool.FullName.Substring($scriptsRoot.Length).TrimStart('\')
  New-Item -ItemType Directory -Path (Split-Path $target -Parent) -Force | Out-Null
  Copy-Item -LiteralPath $tool.FullName -Destination $target
}
Write-Step "Copied $($devTools.Count) dev tool/test file(s)"

# --- 5. link node_modules ----------------------------------------------------------
cmd /c mklink /J "$(Join-Path $workspace 'node_modules')" "$yesParkingModules" | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Could not link node_modules" }
Write-Step "Linked node_modules (junction)"

# --- 6. integration registrations (workspace copy only) ----------------------------
if (Test-Path -LiteralPath (Join-Path $workspaceSrc "api\v2\routes\BkashRoute.ts")) {
  Add-RouterRegistration "api\v2\routes\index.ts" `
    'import { BkashRoute } from "./BkashRoute";' `
    'router.use("/bkash", BkashRoute);'
  Write-Step "Registered /api/v2/bkash"
}
if (Test-Path -LiteralPath (Join-Path $workspaceSrc "web\routes\BkashWebRoute.ts")) {
  Add-RouterRegistration "web\routes\index.ts" `
    'import { BkashWebRoute } from "./BkashWebRoute";' `
    'router.use("/bkash", BkashWebRoute);'
  Write-Step "Registered /web/bkash"
}
if (Test-Path -LiteralPath (Join-Path $workspaceSrc "utils\BkashReconcileUtils.ts")) {
  # rewrite as lines: the original index.ts has no trailing newline, so Add-Content would join lines
  $entryLines = @(Get-Content -LiteralPath (Join-Path $YesParkingSrc "index.ts")) + "import './utils/BkashReconcileUtils';"
  Set-LinesWithRetry (Join-Path $workspaceSrc "index.ts") $entryLines
  Write-Step "Registered reconcile cron"
}
$registeredFiles | ForEach-Object { Copy-Unregistered $_ }

# --- 7. env ------------------------------------------------------------------------
$moduleEnv = Join-Path $moduleRoot ".env"
if (Test-Path -LiteralPath $moduleEnv) {
  Copy-Item -LiteralPath $moduleEnv -Destination (Join-Path $workspace ".env")
  Write-Step "Copied .env"
} else {
  Write-Step "No .env found (fine for type-checking; needed for sandbox/server runs)"
}

Write-Step "Ready: $workspace"
