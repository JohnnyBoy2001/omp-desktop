<#
.SYNOPSIS
  LEGACY entry point, kept only for GUIs built before the prepare/apply flow: runs scripts\update.ps1 for their
  Settings > Updates tab from a one-shot scheduled task, so the update outlives the GUI (and the host) it stops or
  replaces. The current GUI never calls it: it starts scripts\prepare-update.ps1 and the staged applier
  (omp-desktop-host --apply-update) itself (docs/release-and-install.md#self-update-from-the-gui).

.DESCRIPTION
  The legacy GUI (its app/src-tauri/src/updates.rs, update_start, since removed) takes this checkout's update lock,
  fast-forwards its main to origin/main, then runs -Schedule -LockId <its lock id>. Never run the updater as a child of
  the GUI: the GUI can be inside the host's kill-on-close job, a Full update quits the host and a GuiOnly update
  force-stops the GUI.

  Update lock: <git common dir>\omp-self-update.lock, JSON (id, pid, owner, taskName, statusFile, createdAt,
  updatedAt) created only when absent, so one update per checkout (dry runs included) runs from the GUI's fetch and
  merge to the worker's end. -Schedule without -LockId takes it itself. -Schedule records the task in it; the worker
  rewrites it with its own pid when it starts and removes it when it ends; a failed start removes it. It is stale, and
  replaced, when it names no task and is older than 5 min (an interrupted start), or when its task is neither running
  nor queued and it has not been rewritten for 60 s (a task just started can still be Ready).

  -Schedule: a previous run whose status is scheduled/running while its task is neither running nor queued, and whose
  status file has not changed for 60 s, is an orphan (task killed at its time limit, Windows shut down): its status
  becomes "failed", that task is removed and the lock it holds released. Refuses while the previous run's task runs.
  Writes the status file (state "scheduled"), registers a current-user task
  OmpDesktopSelfUpdate-<yyyyMMdd-HHmmss>-<8 hex> (Interactive, Limited, no trigger, no password; execution limit 4 h +
  IdleTimeoutSec) whose action runs this script hidden with -Worker, starts it, and waits up to 30 s for the worker to
  report "running". Exit 0 when the worker started; otherwise the status is "failed" and the lock released.

  -Worker (the task action): refuses unless the lock names its task, then takes the lock over; status "running"; runs
  update.ps1 -Mode <Mode> -IdleTimeoutSec N -IfBusy X (-WhatIf with -DryRun) with stdout in the log file (stderr
  appended to it when update.ps1 exits); status "succeeded" (exit 0) or "failed" with a message for the exit code;
  releases the lock and unregisters only its own task.

  Status file (UTF-8 without BOM, replaced atomically): state, mode, dryRun, fromCommit, toCommit, exitCode, message,
  logFile, startedAt, finishedAt (ISO 8601), taskName, lockFile. The log is <status dir>\update-<yyyyMMdd-HHmmss>.log.
  With the legacy GUI's status file, the worker's final write replaces the status.json the applier (run by update.ps1)
  wrote there, so the applier's timings and rolledBack are only in the logs.

  Everything except -DryRun runs the real update.ps1, which stops or replaces the REAL app (AGENTS.md).

.PARAMETER StatusFile
  Absolute path of the status file; the legacy GUI uses <dataDir>\updates\status.json.

.PARAMETER Mode
  update.ps1 -Mode: GuiOnly (the host keeps running; update.ps1 refuses when the install is no longer eligible) or Full.
  Never Auto: the GUI confirms one of them with the user.

.PARAMETER FromCommit
  -Schedule: the checkout's HEAD before the GUI fast-forwarded it (status fromCommit).

.PARAMETER LockId
  -Schedule: id of the update lock the caller (update_start) holds. Without it -Schedule takes the lock itself.

.PARAMETER DryRun
  Runs update.ps1 -WhatIf: it prints its plan and nothing is built, stopped or installed.
#>
#Requires -Version 7.2
[CmdletBinding(DefaultParameterSetName = 'Schedule')]
param(
    [Parameter(Mandatory, ParameterSetName = 'Schedule')][switch]$Schedule,
    [Parameter(Mandatory, ParameterSetName = 'Worker')][switch]$Worker,
    [Parameter(Mandatory)][string]$StatusFile,
    [Parameter(Mandatory)][ValidateSet('GuiOnly', 'Full')][string]$Mode,
    [switch]$DryRun,
    [ValidateRange(0, 86400)][int]$IdleTimeoutSec = 600,
    [ValidateSet('Abort', 'Quit')][string]$IfBusy = 'Abort',
    [Parameter(ParameterSetName = 'Schedule')][string]$FromCommit,
    [Parameter(ParameterSetName = 'Schedule')][string]$LockId,
    [Parameter(Mandatory, ParameterSetName = 'Worker')][string]$TaskName
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$repo = Split-Path -Parent $PSScriptRoot
$updater = Join-Path $PSScriptRoot 'update.ps1'
$taskNamePattern = '^OmpDesktopSelfUpdate-\d{8}-\d{6}-[0-9a-f]{8}$'
$pwshExe = (Get-Process -Id $PID).Path
$lockName = 'omp-self-update.lock'
$graceSec = 60
$startLockMaxSec = 300
$orphanMessage = 'Update was interrupted (the task ended without reporting); see log.'

function Write-Line {
    param([string]$Text, [ConsoleColor]$Color = [ConsoleColor]::Gray)
    Write-Host "self-update.ps1: $Text" -ForegroundColor $Color
}

function Test-AbsolutePath {
    param([string]$Path, [string]$Name)
    if (-not $Path -or -not [IO.Path]::IsPathFullyQualified($Path)) { throw "-$Name must be an absolute path" }
    if ($Path.Contains('"')) { throw "-$Name must not contain a double quote" }
    [IO.Path]::GetFullPath($Path)
}

# One command line for a task action. Quotes elements with spaces; a trailing backslash is doubled so it cannot escape
# the closing quote.
function ConvertTo-ArgString {
    param([string[]]$Arguments)
    ($Arguments | ForEach-Object {
            if ($_.Contains('"')) { throw 'an argument contains a double quote' }
            if ($_ -eq '' -or $_ -match '\s') { '"' + ($_ -replace '(\\+)$', '$1$1') + '"' } else { $_ }
        }) -join ' '
}

function Get-Now { (Get-Date).ToString('o') }

# Seconds since $Path was last written.
function Get-FileAge {
    param([string]$Path)
    ([DateTime]::UtcNow - [IO.File]::GetLastWriteTimeUtc($Path)).TotalSeconds
}

# Text of a file other processes may hold open or remove meanwhile; $null when it does not exist.
function Read-SharedText {
    param([string]$Path)
    try {
        $fs = [IO.FileStream]::new($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]'ReadWrite, Delete')
    } catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] {
        return $null
    }
    try { [IO.StreamReader]::new($fs, [Text.UTF8Encoding]::new($false)).ReadToEnd() } finally { $fs.Dispose() }
}

# UTF-8 without BOM, written to a temp file and moved over $Path so readers never see a partial file.
function Write-JsonFile {
    param([string]$Path, [Collections.IDictionary]$Data)
    $tmp = "$Path.$PID.tmp"
    [IO.File]::WriteAllText($tmp, ($Data | ConvertTo-Json -Depth 4), [Text.UTF8Encoding]::new($false))
    [IO.File]::Move($tmp, $Path, $true)
}

function Read-Status {
    $text = Read-SharedText $StatusFile
    if ($null -eq $text) { return $null }
    try { $text | ConvertFrom-Json -AsHashtable } catch { $null }
}

function Write-Status {
    param([Collections.IDictionary]$Status)
    Write-JsonFile $StatusFile $Status
}

# Lists the root task folder rather than asking for the name, which cannot tell "not found" from a failure.
function Get-OwnTask {
    param([string]$Name)
    if ($Name -cnotmatch $taskNamePattern) { return $null }
    Get-ScheduledTask -TaskPath '\' -ErrorAction Stop | Where-Object { $_.TaskName -ceq $Name }
}

# Running or queued. Merely registered (never started, or its instance ended or was killed) is not active.
function Test-TaskActive {
    param([string]$Name)
    $t = Get-OwnTask $Name
    [bool]($t -and "$($t.State)" -in 'Running', 'Queued')
}

# Unregisters task $Name only when it is one this script created for this status file.
function Remove-OwnTask {
    param([string]$Name)
    if ($Name -cnotmatch $taskNamePattern) { return 'refused: not a task name this script creates' }
    $t = Get-OwnTask $Name
    if (-not $t) { return 'not found (already removed)' }
    $actionArgs = "$(@($t.Actions)[0].Arguments)"
    if ($actionArgs -notmatch '(^|\s)-Worker(\s|$)' -or $actionArgs.IndexOf($StatusFile, [StringComparison]::OrdinalIgnoreCase) -lt 0) {
        return 'refused: the task action does not match this status file'
    }
    Unregister-ScheduledTask -TaskPath '\' -TaskName $Name -Confirm:$false
    'removed'
}

function Get-LockPath {
    $dir = "$(git -C $repo rev-parse --git-common-dir)".Trim()
    if ($LASTEXITCODE -ne 0 -or -not $dir) { throw "git rev-parse --git-common-dir failed in $repo" }
    Join-Path ([IO.Path]::GetFullPath($dir, $repo)) $lockName
}

# A lock file that is empty (still being written) or not JSON reads as one naming no task.
function ConvertFrom-LockText {
    param([string]$Text)
    $lock = $null
    try { $lock = $Text | ConvertFrom-Json -AsHashtable } catch { }
    if ($lock -is [Collections.IDictionary]) { $lock } else { @{} }
}

# Naming no task, a lock is held for $startLockMaxSec; naming a task, while that task runs or is queued and for
# $graceSec after its last rewrite.
function Test-LockStale {
    param([Collections.IDictionary]$Lock, [double]$AgeSec)
    $task = "$($Lock['taskName'])"
    if ($task -cmatch $taskNamePattern) { return ($AgeSec -gt $graceSec -and -not (Test-TaskActive $task)) }
    $AgeSec -gt $startLockMaxSec
}

# Removes the lock when its text satisfies $Match. It is moved aside first and checked there, so a lock someone
# created in its place meanwhile is never removed; a moved lock that does not match is put back. $Match sees the
# caller's variables (dynamic scope), so the locals here have names no caller uses.
function Remove-LockIf {
    param([string]$Path, [scriptblock]$Match)
    $aside = "$Path.$PID-$([guid]::NewGuid().ToString('N').Substring(0, 8))"
    try { [IO.File]::Move($Path, $aside) } catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] { return $false }
    $asideText = ''
    try { $asideText = [IO.File]::ReadAllText($aside) } catch { }
    if (& $Match $asideText) {
        Remove-Item -LiteralPath $aside -Force -ErrorAction SilentlyContinue
        return $true
    }
    try { [IO.File]::Move($aside, $Path, $false) } catch { Remove-Item -LiteralPath $aside -Force -ErrorAction SilentlyContinue }
    $false
}

function Get-BusyMessage {
    param([string]$Path, [Collections.IDictionary]$Holder)
    $what = if ("$($Holder['taskName'])") { "running (task \$($Holder['taskName']))" } else { "being started (pid $($Holder['pid']))" }
    "an update of this checkout is already $what; lock $Path"
}

# Creates the lock only when absent, replacing a stale one.
function Enter-Lock {
    param([string]$Path, [Collections.IDictionary]$Lock)
    $json = $Lock | ConvertTo-Json -Depth 4
    for ($i = 0; $i -lt 2; $i++) {
        try {
            $fs = [IO.FileStream]::new($Path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::Read)
        } catch [IO.IOException] {
            $text = Read-SharedText $Path
            if ($null -eq $text) {
                if (Test-Path -LiteralPath (Split-Path -Parent $Path)) { continue }
                throw
            }
            $holder = ConvertFrom-LockText $text
            if (-not (Test-LockStale $holder (Get-FileAge $Path))) { throw (Get-BusyMessage $Path $holder) }
            if (Remove-LockIf $Path { param($t) $t -ceq $text }) {
                Write-Line "replaced the stale update lock $Path (task '$($holder['taskName'])', pid $($holder['pid']))" Yellow
            }
            continue
        }
        try {
            $bytes = [Text.UTF8Encoding]::new($false).GetBytes($json)
            $fs.Write($bytes, 0, $bytes.Length)
        } catch {
            $fs.Dispose()
            Remove-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
            throw
        } finally { $fs.Dispose() }
        return
    }
    throw "another update keeps taking the update lock $Path"
}

# Releases the lock when it is still the one with id $Id.
function Exit-Lock {
    param([string]$Path, [string]$Id)
    try {
        $null = Remove-LockIf $Path { param($t) (ConvertFrom-LockText $t)['id'] -ceq $Id }
    } catch { Write-Line "releasing the update lock $Path failed: $($_.Exception.Message)" Yellow }
}

# Releases the lock at $Path when it names task $Task. $Path comes from a status file: only a lock file name is used.
function Exit-TaskLock {
    param([string]$Path, [string]$Task)
    if ($Task -cnotmatch $taskNamePattern -or -not [IO.Path]::IsPathFullyQualified($Path) -or (Split-Path -Leaf $Path) -ne $lockName) { return $false }
    Remove-LockIf $Path { param($t) (ConvertFrom-LockText $t)['taskName'] -ceq $Task }
}

# A scheduled/running status whose task is neither running nor queued and that has not changed for $graceSec: its
# worker died without reporting. Marks it failed, removes that task and releases its lock. $true when reconciled.
function Resolve-OrphanStatus {
    param([Collections.IDictionary]$Status)
    $task = "$($Status['taskName'])"
    if ((Get-FileAge $StatusFile) -le $graceSec -or (Test-TaskActive $task)) { return $false }
    $Status['state'] = 'failed'
    $Status['message'] = $orphanMessage
    $Status['finishedAt'] = Get-Now
    Write-Status $Status
    Write-Line "the previous run (task \$task) ended without reporting; marked it failed" Yellow
    try { Write-Line "task \$task removal: $(Remove-OwnTask $task)" } catch { Write-Line "task \$task removal failed: $($_.Exception.Message)" Yellow }
    try {
        if (Exit-TaskLock "$($Status['lockFile'])" $task) { Write-Line "released its update lock $($Status['lockFile'])" }
    } catch { Write-Line "releasing its update lock failed: $($_.Exception.Message)" Yellow }
    $true
}

function Invoke-Schedule {
    $lockPath = Get-LockPath
    $previous = Read-Status
    if ($previous -and $previous['state'] -in 'scheduled', 'running' -and -not (Resolve-OrphanStatus $previous)) {
        throw "an update is already $($previous['state']) (task \$($previous['taskName']), since $($previous['startedAt']))"
    }
    if ($LockId) {
        $lock = ConvertFrom-LockText (Read-SharedText $lockPath)
        if ($lock['id'] -cne $LockId) { throw "the update lock $lockPath is not held by this start (id $LockId)" }
    } else {
        $LockId = [guid]::NewGuid().ToString('N')
        $lock = [ordered]@{
            id = $LockId; pid = $PID; owner = 'self-update -Schedule'; taskName = $null; statusFile = $StatusFile
            createdAt = Get-Now; updatedAt = Get-Now
        }
        Enter-Lock $lockPath $lock
    }

    $status = $null
    $registered = $false
    $confirmed = $false
    try {
        $statusDir = Split-Path -Parent $StatusFile
        New-Item -ItemType Directory -Force -Path $statusDir | Out-Null
        $head = "$(git -C $repo rev-parse HEAD)".Trim()
        if ($LASTEXITCODE -ne 0 -or $head -cnotmatch '^[0-9a-f]{40}$') { throw "git rev-parse HEAD failed in $repo" }
        $from = if ($FromCommit -cmatch '^[0-9a-f]{40}$') { $FromCommit } else { $null }
        $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
        $name = "OmpDesktopSelfUpdate-$stamp-$([guid]::NewGuid().ToString('N').Substring(0, 8))"
        $logFile = Join-Path $statusDir "update-$stamp.log"
        $lock['taskName'] = $name
        $lock['pid'] = $PID
        $lock['owner'] = 'self-update -Schedule'
        $lock['updatedAt'] = Get-Now
        Write-JsonFile $lockPath $lock
        $status = [ordered]@{
            state = 'scheduled'; mode = $Mode; dryRun = [bool]$DryRun; fromCommit = $from; toCommit = $head
            exitCode = $null; message = $null; logFile = $logFile; startedAt = Get-Now; finishedAt = $null
            taskName = $name; lockFile = $lockPath
        }
        Write-Status $status

        $workerArgs = @('-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass',
            '-File', $PSCommandPath, '-Worker', '-TaskName', $name, '-StatusFile', $StatusFile, '-Mode', $Mode,
            '-IdleTimeoutSec', "$IdleTimeoutSec", '-IfBusy', $IfBusy)
        if ($DryRun) { $workerArgs += '-DryRun' }
        $action = New-ScheduledTaskAction -Execute $pwshExe -Argument (ConvertTo-ArgString $workerArgs) -WorkingDirectory $repo
        $principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
        $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -DontStopOnIdleEnd `
            -ExecutionTimeLimit (New-TimeSpan -Seconds (4 * 3600 + $IdleTimeoutSec)) -MultipleInstances IgnoreNew
        $task = New-ScheduledTask -Action $action -Principal $principal -Settings $settings `
            -Description "One-shot OMP Desktop self-update worker; removes itself when done. Status: $StatusFile"
        try {
            Register-ScheduledTask -TaskPath '\' -TaskName $name -InputObject $task | Out-Null
        } catch {
            throw "registering the scheduled task failed: $($_.Exception.Message)"
        }
        $registered = $true
        try {
            Start-ScheduledTask -TaskPath '\' -TaskName $name
        } catch {
            throw "starting the scheduled task failed: $($_.Exception.Message)"
        }
        for ($i = 0; $i -lt 30 -and -not $confirmed; $i++) {
            $now = Read-Status
            if ($now -and $now['taskName'] -ceq $name -and $now['state'] -ne 'scheduled') { $confirmed = $true } else { Start-Sleep -Seconds 1 }
        }
        if (-not $confirmed) {
            $scheduled = Get-OwnTask $name
            $state = if ($scheduled) { "$($scheduled.State)" } else { 'not found' }
            if ($state -eq 'Running') {
                # The worker may still come up; it owns the status file, the lock and the task from here.
                $confirmed = $true
                Write-Line "task \$name is running; the worker has not reported yet. Status: $StatusFile" Yellow
                return 0
            }
            $info = Get-ScheduledTaskInfo -TaskPath '\' -TaskName $name -ErrorAction SilentlyContinue
            $result = if ($info) { $info.LastTaskResult } else { 'n/a' }
            throw "the update task did not start (task state '$state', last result $result)"
        }
        Write-Line "worker started (task \$name). Status: $StatusFile  Log: $logFile" Green
        return 0
    } catch {
        if ($status) {
            $status.state = 'failed'
            $status.message = "Could not start the update: $($_.Exception.Message)"
            $status.finishedAt = Get-Now
            Write-Status $status
        }
        throw
    } finally {
        if ($registered -and -not $confirmed) {
            try { Write-Line "task \$name removal: $(Remove-OwnTask $name)" } catch { Write-Line "task \$name removal failed: $($_.Exception.Message)" Yellow }
        }
        if (-not $confirmed) { Exit-Lock $lockPath $LockId }
    }
}

# Appends lines to a log that a process update.ps1 started may still hold open.
function Add-LogText {
    param([string]$Path, [string]$Text)
    try {
        $fs = [IO.FileStream]::new($Path, [IO.FileMode]::Append, [IO.FileAccess]::Write, [IO.FileShare]'ReadWrite, Delete')
        try {
            $w = [IO.StreamWriter]::new($fs, [Text.UTF8Encoding]::new($false))
            $w.Write($Text)
            $w.Flush()
        } finally { $fs.Dispose() }
    } catch { }
}

function Get-FailureMessage {
    param([int]$Code, [string]$LogFile)
    switch ($Code) {
        3 { return 'Sessions stayed busy; update postponed. Nothing was stopped or installed.' }
        4 { return 'Saving sessions for restore failed; nothing was installed.' }
    }
    # update.ps1's Exit-Update line when the baseline no longer allows a GUI-only update.
    if ($Code -eq 1 -and $Mode -eq 'GuiOnly') {
        $log = ''
        try { $log = "$(Read-SharedText $LogFile)" } catch { }
        if ($log.Contains('update.ps1: -Mode GuiOnly refused:')) {
            return 'GUI-only update is no longer eligible (host files changed); check again.'
        }
    }
    "Update failed (exit $Code); see log."
}

function Invoke-Worker {
    if ($TaskName -cnotmatch $taskNamePattern) { throw 'invalid -TaskName' }
    $status = Read-Status
    if (-not $status -or $status['taskName'] -cne $TaskName) {
        throw "$StatusFile does not belong to task $TaskName"
    }
    $lockPath = $null
    try {
        $logFile = "$($status['logFile'])"
        if (-not [IO.Path]::IsPathFullyQualified($logFile)) { throw 'the status file has no absolute logFile' }
        $lockPath = Get-LockPath
        $lock = ConvertFrom-LockText (Read-SharedText $lockPath)
        if ($lock['taskName'] -cne $TaskName) {
            throw "the update lock $lockPath is not held for this task (another update may be running); nothing was run"
        }
        # Take the lock over: from here it is this worker's, and its age counts from now.
        $lock['pid'] = $PID
        $lock['owner'] = 'self-update -Worker'
        $lock['updatedAt'] = Get-Now
        Write-JsonFile $lockPath $lock
        $status.state = 'running'
        Write-Status $status

        $updaterArgs = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $updater,
            '-Mode', $Mode, '-IdleTimeoutSec', "$IdleTimeoutSec", '-IfBusy', $IfBusy)
        if ($DryRun) { $updaterArgs += '-WhatIf' }
        $errFile = "$logFile.stderr"
        # Waits for update.ps1's own process (its handle), never for the GUI it relaunches; the exit code is exact.
        $proc = Start-Process -FilePath $pwshExe -ArgumentList (ConvertTo-ArgString $updaterArgs) -WorkingDirectory $repo `
            -RedirectStandardOutput $logFile -RedirectStandardError $errFile -NoNewWindow -PassThru
        $null = $proc.Handle   # keeps ExitCode readable after exit
        $proc.WaitForExit()
        $code = $proc.ExitCode
        if (Test-Path -LiteralPath $errFile) {
            $err = ''
            try { $err = [IO.File]::ReadAllText($errFile) } catch { }
            if ($err.Trim()) { Add-LogText $logFile "`n--- stderr ---`n$err" }
            Remove-Item -LiteralPath $errFile -Force -ErrorAction SilentlyContinue
        }
        Add-LogText $logFile "`nself-update.ps1: update.ps1 -Mode $Mode exited $code$(if ($DryRun) { ' (dry run)' })`n"
        $status.exitCode = $code
        $status.state = if ($code -eq 0) { 'succeeded' } else { 'failed' }
        $status.message = if ($code -ne 0) { Get-FailureMessage $code $logFile }
        elseif ($DryRun) { 'Dry run finished; nothing was built, stopped or installed.' }
        else { 'Update installed.' }
    } catch {
        $status.state = 'failed'
        $status.message = "The update worker failed: $($_.Exception.Message)"
    } finally {
        $status.finishedAt = Get-Now
        try { Write-Status $status } catch { }
        if ($lockPath) { try { $null = Exit-TaskLock $lockPath $TaskName } catch { } }
        try { Remove-OwnTask $TaskName | Out-Null } catch { }
    }
    if ($status.state -eq 'succeeded') { 0 } else { 1 }
}

try {
    $StatusFile = Test-AbsolutePath $StatusFile 'StatusFile'
    $code = if ($Worker) { Invoke-Worker } else { Invoke-Schedule }
    exit $code
} catch {
    Write-Line $_.Exception.Message Red
    if ($Worker) {
        try { $null = Exit-TaskLock (Get-LockPath) $TaskName } catch { }
        try { Remove-OwnTask $TaskName | Out-Null } catch { }
    }
    exit 1
}
