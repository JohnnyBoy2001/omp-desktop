<#
.SYNOPSIS
  Regenerates every OMP Desktop icon from app/src-tauri/icons/app-icon.svg.

.DESCRIPTION
  Renders the SVG with `tauri icon`, then copies the desktop set into app/src-tauri/icons (GUI exe, window,
  installer) and the host's embedded assets in crates/omp-desktop-host/assets (exe icon, tray icon, toast icon).
  Mobile (android/ios) outputs are discarded.
#>
#Requires -Version 7.2
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$repo = Split-Path -Parent $PSScriptRoot
$app = Join-Path $repo 'app'
$icons = Join-Path $app 'src-tauri\icons'
$hostAssets = Join-Path $repo 'crates\omp-desktop-host\assets'
$source = Join-Path $icons 'app-icon.svg'
$work = Join-Path $repo 'target\icon-gen'

if (Test-Path $work) { Remove-Item -Recurse -Force $work }
New-Item -ItemType Directory -Force $work | Out-Null
try {
    Push-Location $app
    try {
        & npx --no-install tauri icon $source --output $work
        if ($LASTEXITCODE -ne 0) { throw "tauri icon failed (exit $LASTEXITCODE)" }
    } finally {
        Pop-Location
    }

    # Desktop set only: every top-level png/ico/icns `tauri icon` produced.
    $desktop = Get-ChildItem -File $work | Where-Object { $_.Extension -in '.png', '.ico', '.icns' }
    if (-not $desktop) { throw "tauri icon produced no desktop icons in $work" }
    $desktop | Copy-Item -Destination $icons -Force

    Copy-Item (Join-Path $work '32x32.png') (Join-Path $hostAssets 'icon-32.png') -Force
    Copy-Item (Join-Path $work '128x128.png') (Join-Path $hostAssets 'icon-128.png') -Force
    Copy-Item (Join-Path $work 'icon.ico') (Join-Path $hostAssets 'icon.ico') -Force
    Write-Host "Icons regenerated from $source ($($desktop.Count) desktop files + 3 host assets)."
} finally {
    Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
}
