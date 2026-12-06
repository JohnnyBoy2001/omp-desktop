<#
.SYNOPSIS
  Prints a phase-by-phase millisecond breakdown of the most recent OMP Desktop restart and session
  loads from host.log and gui.log.

.EXAMPLE
  pwsh -NoProfile -File scripts\analyze-startup.ps1
#>
#Requires -Version 7.2
[CmdletBinding()]
param(
    [string]$DataDir = (Join-Path $env:LOCALAPPDATA 'OmpDesktop'),
    [int]$LastSessions = 15
)
$ErrorActionPreference = 'Stop'

$hostLog = Join-Path $DataDir 'logs\host.log'
$guiLog = Join-Path $DataDir 'logs\gui.log'

Write-Host "OMP Desktop startup & session-load timings ($DataDir)" -ForegroundColor Cyan

if (Test-Path -LiteralPath $hostLog -PathType Leaf) {
    $hostLines = Get-Content -LiteralPath $hostLog -Tail 2000
    $restoreTiming = $hostLines | Where-Object { $_ -match 'restore\.timing' } | Select-Object -Last 3
    $sessionReady = $hostLines | Where-Object { $_ -match 'session\.ready' } | Select-Object -Last $LastSessions
    Write-Host "`n[host.log] restore.timing (latest):" -ForegroundColor Yellow
    if ($restoreTiming) { $restoreTiming | ForEach-Object { Write-Host "  $_" } } else { Write-Host '  (none yet)' }
    Write-Host "`n[host.log] session.ready (latest $LastSessions):" -ForegroundColor Yellow
    if ($sessionReady) { $sessionReady | ForEach-Object { Write-Host "  $_" } } else { Write-Host '  (none yet)' }
} else {
    Write-Host "`n[host.log] not found at $hostLog" -ForegroundColor DarkGray
}

if (Test-Path -LiteralPath $guiLog -PathType Leaf) {
    $guiLines = Get-Content -LiteralPath $guiLog -Tail 2000
    $restoreGate = $guiLines | Where-Object { $_ -match ' restore\.gate ' } | Select-Object -Last 5
    $sessionLoaded = $guiLines | Where-Object { $_ -match ' session\.loaded ' } | Select-Object -Last $LastSessions
    Write-Host "`n[gui.log] restore.gate (latest):" -ForegroundColor Yellow
    if ($restoreGate) { $restoreGate | ForEach-Object { Write-Host "  $_" } } else { Write-Host '  (none yet)' }
    Write-Host "`n[gui.log] session.loaded (latest $LastSessions):" -ForegroundColor Yellow
    if ($sessionLoaded) { $sessionLoaded | ForEach-Object { Write-Host "  $_" } } else { Write-Host '  (none yet)' }
} else {
    Write-Host "`n[gui.log] not found at $guiLog" -ForegroundColor DarkGray
}
