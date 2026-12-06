<#
.SYNOPSIS
  Removes the "OMP CLI Parity Watcher" scheduled task and optional state directory.
#>
[CmdletBinding()]
param(
    [switch]$RemoveState
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$taskName = 'OMP CLI Parity Watcher'
$existing = Get-ScheduledTask -TaskName $taskName -TaskPath '\' -ErrorAction SilentlyContinue
if ($existing) {
    try { Stop-ScheduledTask -TaskName $taskName -TaskPath '\' -ErrorAction SilentlyContinue } catch {}
    Unregister-ScheduledTask -TaskName $taskName -TaskPath '\' -Confirm:$false
    Write-Host "Removed scheduled task '$taskName'."
} else {
    Write-Host "Scheduled task '$taskName' is not installed."
}

$stateRoot = Join-Path $env:LOCALAPPDATA 'OmpCliParity'
if ($RemoveState -and (Test-Path -LiteralPath $stateRoot)) {
    Remove-Item -LiteralPath $stateRoot -Recurse -Force
    Write-Host "Removed $stateRoot."
}
