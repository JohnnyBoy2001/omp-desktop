# Shared constants and helpers for install.ps1 / uninstall.ps1. Dot-source only; not meant to run on its own.
# Windows PowerShell 5.1 compatible, ASCII only.

$TaskName = 'OMP Auth Broker'
$BrokerProfile = 'auth-broker'
$BrokerBind = '127.0.0.1:8765'
$BrokerUrl = "http://$BrokerBind"
$HealthUrl = "$BrokerUrl/v1/healthz"
$OmpExe = Join-Path $env:LOCALAPPDATA 'omp\omp.exe'
$StateRoot = Join-Path $env:LOCALAPPDATA 'OmpAuthBroker'
$BinDir = Join-Path $StateRoot 'bin'
$LogDir = Join-Path $StateRoot 'logs'
$SupervisorPath = Join-Path $BinDir 'supervisor.ps1'
$LauncherPath = Join-Path $BinDir 'start-hidden.vbs'
$ProfileRoot = Join-Path ([Environment]::GetFolderPath('UserProfile')) ".omp\profiles\$BrokerProfile"
$TokenPath = Join-Path $ProfileRoot 'auth-broker.token'

function Test-BrokerHealth {
    try {
        $request = [System.Net.HttpWebRequest]::Create($HealthUrl)
        $request.Proxy = $null
        $request.Timeout = 2000
        $response = $request.GetResponse()
        try { return ([int]$response.StatusCode -eq 200) } finally { $response.Close() }
    } catch {
        return $false
    }
}

function Get-SupervisorProcess {
    Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" |
        Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($SupervisorPath, [StringComparison]::OrdinalIgnoreCase) -ge 0 }
}

function Get-BrokerPortOwner {
    Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort 8765 -State Listen -ErrorAction SilentlyContinue |
        Select-Object -ExpandProperty OwningProcess -Unique
}

# Stops the task and waits until the supervisor is gone and port 8765 is free. The supervisor's job object kills
# omp when the supervisor exits, so killing a leftover supervisor never leaves omp behind.
function Stop-BrokerTask {
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($task -and $task.State -eq 'Running') {
        Write-Host "Stopping scheduled task '$TaskName'..."
        Stop-ScheduledTask -TaskName $TaskName
    }
    $deadline = (Get-Date).AddSeconds(10)
    while ((Get-SupervisorProcess) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 250 }
    foreach ($leftover in @(Get-SupervisorProcess)) {
        Write-Host "Killing leftover supervisor pid $($leftover.ProcessId)"
        Stop-Process -Id $leftover.ProcessId -Force -ErrorAction SilentlyContinue
    }
    $deadline = (Get-Date).AddSeconds(10)
    while ((Get-BrokerPortOwner) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 250 }
    $owner = Get-BrokerPortOwner
    if ($owner) {
        $names = ($owner | ForEach-Object { (Get-Process -Id $_ -ErrorAction SilentlyContinue).ProcessName }) -join ', '
        Write-Warning "Port 8765 is still held by pid(s) $($owner -join ', ') ($names); not started by this task."
    }
}
