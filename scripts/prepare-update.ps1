<#
.SYNOPSIS
  Prepares an update of the installed OMP Desktop in the background: plans it against the installed app, builds it
  in this checkout (the GUI's stage worktree, at the target commit) and writes <dataDir>\updates\stage for the applier.
  Never stops, replaces or starts anything of the installed app.

.DESCRIPTION
  Settings -> Updates runs it detached at below-normal priority from the stage worktree
  <main working tree>\.worktrees\.omp-update-stage, checked out at origin/main:
    pwsh -NoProfile -NonInteractive -ExecutionPolicy Bypass -File <stage>\scripts\prepare-update.ps1 -Checkout <main>

  1. Writes the status file `preparing` (docs/protocol.md#update-prepare-status) and opens
     <dataDir>\updates\prepare-<yyyyMMdd-HHmmss>.log (the newest 5 are kept).
  2. Refuses a dirty checkout (git status --porcelain not empty), and a test OMP_DESKTOP_HOST_FILE unless TEST ONLY
     -InstallDir is given.
  3. Plans like scripts\update.ps1 -Mode Auto (scripts\update-plan.ps1 Get-UpdatePlan): GuiOnly, Full via swap, or
     Full via installer.
  4. Builds with scripts\build-release.ps1 -GuiOnly | -NoBundle | (installer), output into the log.
  5. Write-UpdateStage: <dataDir>\updates\stage (docs/protocol.md#update-stage-manifest) with manifest.checkout =
     -Checkout. Refused while an applier holds apply.lock (docs/protocol.md#apply-lock).
  6. Writes `ready` (or `failed` with the message, at any step) with buildSeconds.

  dataDir is the directory of the host file: %LOCALAPPDATA%\OmpDesktop, or the test OMP_DESKTOP_HOST_FILE's directory.

  Exit codes: 0 ready; 1 failed (the status file says why).

.PARAMETER Checkout
  The main working tree the applier fast-forwards to the staged commit after a successful apply (manifest.checkout).
  Omitted: no fast-forward.

.PARAMETER StatusFile
  Default <dataDir>\updates\prepare.json.

.PARAMETER InstallDir
  TEST ONLY: plan against this install dir instead of the installed app. Requires OMP_DESKTOP_HOST_FILE naming a test
  host file (not %LOCALAPPDATA%\OmpDesktop\host.json); then a dirty checkout is accepted (manifest dirty=true) and the
  HKCU uninstall entry is not required for a swap.
#>
#Requires -Version 7.2
[CmdletBinding()]
param(
    [string]$Checkout,
    [string]$StatusFile,
    [string]$InstallDir
)
$clock = [Diagnostics.Stopwatch]::StartNew()
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$repo = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot 'update-plan.ps1')

$realHostFile = Join-Path $env:LOCALAPPDATA 'OmpDesktop\host.json'
$hostFileEnv = $env:OMP_DESKTOP_HOST_FILE
$testHostFile = $null
$hostFileError = $null
if ($hostFileEnv) {
    try {
        if (-not [IO.Path]::IsPathFullyQualified($hostFileEnv)) { throw 'not an absolute path' }
        $full = [IO.Path]::GetFullPath($hostFileEnv)
        if ($full -ine [IO.Path]::GetFullPath($realHostFile)) { $testHostFile = $full }
    } catch {
        $hostFileError = "OMP_DESKTOP_HOST_FILE ($hostFileEnv) is invalid: $($_.Exception.Message)"
    }
}
$dataDir = if ($testHostFile) { Split-Path -Parent $testHostFile } else { Split-Path -Parent $realHostFile }
$updatesDir = Join-Path $dataDir 'updates'
if (-not $StatusFile) { $StatusFile = Join-Path $updatesDir 'prepare.json' }

$status = [ordered]@{
    state = 'preparing'
    targetCommit = $null
    mode = $null
    via = $null
    pid = $PID
    startedAt = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
    finishedAt = $null
    message = 'Preparing the update'
    logFile = $null
    buildSeconds = $null
}
$log = $null

function Write-Log {
    param([Parameter(Mandatory)][AllowEmptyString()][string]$Text)
    $line = '[+{0:F1}s] {1}' -f $clock.Elapsed.TotalSeconds, $Text
    Write-Host $line
    if ($log) { $log.WriteLine($line) }
}

function Save-Status { Write-JsonFileAtomic -Path $StatusFile -Value $status }

try {
    $null = New-Item -ItemType Directory -Force -Path $updatesDir
    $logPath = Join-Path $updatesDir "prepare-$([DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss')).log"
    $log = [IO.StreamWriter]::new($logPath, $true, [Text.UTF8Encoding]::new($false))
    $log.AutoFlush = $true
    $status.logFile = $logPath
    Get-ChildItem -LiteralPath $updatesDir -File -Filter 'prepare-*.log' | Where-Object { $_.Name -match '^prepare-\d{8}-\d{6}\.log$' } |
        Sort-Object Name -Descending | Select-Object -Skip 5 |
        ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue }
    Save-Status
    Write-Log "prepare-update.ps1 in $repo (pid $PID, status $StatusFile)"

    # 2. Refusals.
    if ($hostFileError) { throw $hostFileError }
    if ($InstallDir) {
        if (-not $testHostFile) { throw '-InstallDir is TEST ONLY: set OMP_DESKTOP_HOST_FILE to a test host file' }
        if (-not [IO.Path]::IsPathFullyQualified($InstallDir)) { throw '-InstallDir must be an absolute path' }
        $inst = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\')
    } elseif ($testHostFile) {
        throw "OMP_DESKTOP_HOST_FILE names a test host ($testHostFile); prepare targets the real install (TEST ONLY: pass -InstallDir)"
    } else {
        $inst = Get-InstallDir
    }
    if ($Checkout -and -not [IO.Path]::IsPathFullyQualified($Checkout)) { throw '-Checkout must be an absolute path' }
    $checkoutDir = if ($Checkout) { [IO.Path]::GetFullPath($Checkout).TrimEnd('\') } else { $null }

    # 3. Plan.
    $plan = Get-UpdatePlan -Repo $repo -InstallDir $inst -NoUninstallKeyCheck:([bool]$InstallDir)
    $status.targetCommit = $plan.Head
    if ($plan.TreeDirty) {
        if (-not $InstallDir) { throw "the checkout $repo has $($plan.DirtyFiles.Count) uncommitted or untracked file(s)" }
        Write-Log "TEST ONLY: building a dirty tree ($($plan.DirtyFiles.Count) file(s)); the stage says dirty=true"
    }
    $status.mode = $plan.Mode
    $status.via = $plan.Via
    $status.message = "Building $($plan.Mode)$(if ($plan.Via) { " ($($plan.Via))" }) update to $($plan.Head.Substring(0, 7))"
    Save-Status
    Write-Log "install dir: $inst"
    Write-Log "baseline:    $(if ($plan.Stamp) { $plan.Stamp.Detail } else { 'not installed' })"
    Write-Log "mode:        $($plan.Mode) ($($plan.Reason))"
    if ($plan.Via) { Write-Log "full via:    $($plan.Via) ($($plan.ViaReason))" }

    # 4. Build.
    $buildArgs = @('-NoProfile', '-NonInteractive', '-File', (Join-Path $PSScriptRoot 'build-release.ps1'))
    if ($plan.Mode -eq 'WebOnly') { $buildArgs += '-WebOnly' } elseif ($plan.Mode -eq 'GuiOnly') { $buildArgs += '-GuiOnly' } elseif ($plan.Via -eq 'swap') { $buildArgs += '-NoBundle' }
    Write-Log "build: pwsh $($buildArgs -join ' ')"
    $buildClock = [Diagnostics.Stopwatch]::StartNew()
    & (Get-Process -Id $PID).Path @buildArgs *>&1 | ForEach-Object { $log.WriteLine("  $_") }
    $buildCode = $LASTEXITCODE
    $status.buildSeconds = [math]::Round($buildClock.Elapsed.TotalSeconds, 1)
    if ($buildCode -ne 0) { throw "build-release.ps1 failed (exit $buildCode); see the log" }
    Write-Log "built in $($status.buildSeconds) s"

    # 5. Stage.
    $staged = Write-UpdateStage -DataDir $dataDir -Plan $plan -Checkout $checkoutDir
    Write-Log "staged $($staged.StageDir): $(@($staged.Manifest.files).Count) file(s)$(if ($staged.Manifest.installer) { ", $($staged.Manifest.installer)" })"
    foreach ($line in @($staged.Warm | ForEach-Object { Format-WarmResult $_ })) {
        Write-Log $(if ($line.Ok) { $line.Text } else { "WARNING: $($line.Text)" })
    }

    # 6. Ready.
    $status.state = 'ready'
    $status.message = "Ready: $($plan.Mode)$(if ($plan.Via) { " ($($plan.Via))" }) update to $($plan.Head.Substring(0, 7))"
    $status.finishedAt = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
    Save-Status
    Write-Log $status.message
    exit 0
} catch {
    $message = $_.Exception.Message
    try { Write-Log "failed: $message" } catch { }
    $status.state = 'failed'
    $status.message = $message
    $status.finishedAt = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
    try { Save-Status } catch { Write-Host "prepare-update.ps1: cannot write ${StatusFile}: $($_.Exception.Message)" -ForegroundColor Red }
    Write-Host "prepare-update.ps1: $message" -ForegroundColor Red
    exit 1
} finally {
    if ($log) { $log.Dispose() }
}
