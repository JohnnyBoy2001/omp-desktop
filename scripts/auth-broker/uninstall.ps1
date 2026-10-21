<#
.SYNOPSIS
  Stops and removes the "OMP Auth Broker" scheduled task.

.DESCRIPTION
  Stops the task (the supervisor's job object takes omp down with it), waits for port 8765 to be freed,
  unregisters the task and deletes %LOCALAPPDATA%\OmpAuthBroker\bin. Logs are kept unless -RemoveLogs is given.
  The `auth-broker` profile (~\.omp\profiles\auth-broker: vault agent.db and auth-broker.token) is never touched.
#>
[CmdletBinding()]
param([switch]$RemoveLogs)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'common.ps1')

Stop-BrokerTask
if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "Unregistered scheduled task '$TaskName'"
} else {
    Write-Host "Scheduled task '$TaskName' is not registered"
}
if (Test-Path -LiteralPath $BinDir) { Remove-Item -LiteralPath $BinDir -Recurse -Force }
if ($RemoveLogs -and (Test-Path -LiteralPath $LogDir)) { Remove-Item -LiteralPath $LogDir -Recurse -Force }
Write-Host "Profile left in place: $ProfileRoot"
