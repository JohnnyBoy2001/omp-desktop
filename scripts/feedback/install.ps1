#Requires -Version 7.2
[CmdletBinding()]
param([switch]$Uninstall)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$taskName = 'OMP Desktop Feedback'
$state = Join-Path $env:LOCALAPPDATA 'OmpDesktop\feedback'
$bin = Join-Path $state 'bin'
$launcher = Join-Path $bin 'watch.vbs'
$existing = Get-ScheduledTask -TaskName $taskName -TaskPath '\' -ErrorAction SilentlyContinue
if ($existing -and $existing.Actions.Arguments -ne ('//B //NoLogo "{0}"' -f $launcher)) {
    throw 'Another scheduled task owns this name.'
}
if ($existing.State -eq 'Running') { throw 'Feedback is running; wait for this run to finish.' }
if ($Uninstall) {
    if ($existing) { Unregister-ScheduledTask -TaskName $taskName -TaskPath '\' -Confirm:$false }
    Write-Host "Watcher disabled. Reports and sessions retained in $state."
    return
}

# Install a snapshot: no future branch switch or worktree cleanup can replace the scheduled code.
$first = (git -C $PSScriptRoot worktree list --porcelain)[0]
if ($first -notmatch '^worktree (.+)$') { throw 'No main working tree.' }
$repo = (Resolve-Path -LiteralPath $Matches[1]).Path
if ((git -C $repo remote get-url origin) -ne 'https://github.com/JohnnyBoy2001/omp-desktop.git') {
    throw 'Expected the official OMP Desktop checkout.'
}
$node = (Get-Command node.exe).Source
if ((& $node -p 'Number(process.versions.node.split(".")[0]) >= 24') -ne 'true') { throw 'Node 24+ required.' }
$omp = (Get-Command omp.exe).Source
if ((gh api --hostname github.com user --jq .login) -ne 'JohnnyBoy2001') { throw 'Expected the maintainer GitHub account.' }
if (-not (gh pr create --help | Select-String -SimpleMatch '--attach')) { throw 'Update gh for PR attachments.' }
New-Item -ItemType Directory -Force -Path $bin, (Join-Path $state 'sessions') | Out-Null
foreach ($file in 'queue.mjs', 'fix.mjs', 'watch.mjs') {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $file) -Destination $bin -Force
}
@{ repo = $repo; omp = $omp; sessions = (Join-Path $state 'sessions') } |
    ConvertTo-Json | Set-Content -LiteralPath (Join-Path $state 'config.json') -Encoding utf8NoBOM
# Same hidden, synchronous launcher as the broker. Task Scheduler owns the full lifetime.
$watch = Join-Path $bin 'watch.mjs'
$script = 'WScript.Quit CreateObject("WScript.Shell").Run("""{0}"" ""{1}""", 0, True)' -f $node, $watch
Set-Content -LiteralPath $launcher -Value $script -Encoding Unicode
$action = New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\wscript.exe') `
    -Argument ('//B //NoLogo "{0}"' -f $launcher) -WorkingDirectory $state
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(30) -RepetitionInterval (New-TimeSpan -Minutes 30)
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 90)
Register-ScheduledTask -TaskName $taskName -TaskPath '\' -Action $action -Trigger $trigger -Principal $principal `
    -Settings $settings -Description 'Check Desktop feedback every 30 minutes; run approved reports in separate worktrees.' -Force | Out-Null
Write-Host "Registered $taskName. State: $state"
