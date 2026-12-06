<#
.SYNOPSIS
  Updates the installed OMP Desktop from this checkout: a GUI-only hot swap when the host, bridge and packaging are
  unchanged since the installed host was built, else a Full update that saves and restores GUI-started sessions; a
  Full update replaces the installed files directly (same-layout swap) when the installer would write nothing else,
  else runs the NSIS installer. The applier (`omp-desktop-host --apply-update`) does the stop, swap and start.

.DESCRIPTION
  Everything except -WhatIf stops or replaces the REAL app (AGENTS.md, testing safety rules).

  1. Preflight. Refuses a test environment (OMP_DESKTOP_HOST_FILE naming any host.json but the real one, which
     sessions started by OMP Desktop carry; OMP_DESKTOP_INSTANCE) unless TEST ONLY -InstallDir is given, and, without
     -AllowDirty, a working tree with uncommitted or untracked files.
  2. Plan (scripts\update-plan.ps1 Get-UpdatePlan, shared with scripts\prepare-update.ps1). Baseline: the installed
     `omp-desktop-host.exe --version`, a pure print (no host.json, log or mutex). GuiOnly needs a known, clean
     (dirty=false) baseline commit that exists in this repo, no difference between it and the working tree (tracked or
     untracked) under the paths in scripts\host-paths.txt, and the installed GUI. Anything else is Full. Full via swap
     needs that baseline, no installer-relevant change (any change under tauri.release.conf.json or nsis\, or of
     tauri.conf.json's productName, version, identifier, mainBinaryName or bundle), every payload file
     (scripts\install-swap.ps1 Get-ReleasePayload) already in the install dir, the HKCU uninstall key, and no
     -UseInstaller. Else via installer.
  3. Build in this checkout: scripts\build-release.ps1 -GuiOnly | -NoBundle (swap) | (installer). Nothing is stopped
     or replaced unless the build succeeds.
  4. Stage: Write-UpdateStage writes <data dir>\updates\stage (manifest, files, applier, installer; no checkout to
     fast-forward), replacing a stage the GUI prepared, then runs each staged exe once with --version so the
     antivirus first-run scan happens now, not during the apply. Refused while another apply runs (apply.lock).
  5. Apply: runs <stage>\applier\omp-desktop-host.exe --apply-update <stage> --wait-idle <IdleTimeoutSec>
     --if-busy <IfBusy> --expect-commit <HEAD> --expect-mode <mode> [--install-dir <InstallDir>] [--host-arg <arg>...]
     (the applier refuses a stage that is not this run's, exit 5), streams its `[+N.NNs] <stage>` lines and waits for
     it. It quits (Full: restore quit, holding full-update.lock) or kills (GuiOnly: the GUI only), swaps the files
     (backups in <data dir>\updates\prev) or runs the installer, starts the new version, waits until it is ready and
     rolls back on failure (docs/release-and-install.md#prepare-and-apply-stage).

  Stage boundaries print as `[+<seconds since start>s] <stage>`.

  -WhatIf prints the decision, the eligibility diff and the commands, then exits 0 (1 when a real run would refuse
  the dirty tree). It runs only read-only git commands, the installed host's --version, and (for Full) rustc -vV.

  Exit codes: 0 done; 1 error, or GuiOnly requested but not eligible; 3 sessions still busy with -IfBusy Abort; 4 the
  running host could not save its sessions for restore. After 3 and 4 nothing was stopped or installed.

.PARAMETER Mode
  Auto (default) picks GuiOnly when eligible, else Full. GuiOnly exits 1 when not eligible. Full always replaces the
  host (by swap or installer, see -UseInstaller).

.PARAMETER IdleTimeoutSec
  Full: how long to wait for sessions that are busy on a turn or waiting for input (default 600).

.PARAMETER IfBusy
  Full: Abort (default) exits 3 with the host untouched when sessions are still busy after IdleTimeoutSec. Quit stops
  them anyway: their turn is interrupted, and they resume from their last saved message.

.PARAMETER AllowDirty
  Build from a working tree with uncommitted or untracked files. A Full install then stamps dirty=true, so the next
  update is Full again.

.PARAMETER UseInstaller
  Full: always run the NSIS installer, even when the same-layout swap is eligible.

.PARAMETER InstallDir
  TEST ONLY: update this install dir (absolute) instead of the installed app. Requires OMP_DESKTOP_HOST_FILE naming a
  test host file (absolute, not %LOCALAPPDATA%\OmpDesktop\host.json) and OMP_DESKTOP_INSTANCE (the GUI the applier
  starts is a test GUI). Then the data dir is the test host file's directory, the variable is kept for the build and
  the applier, the HKCU uninstall entry is not required for a swap, the applier gets --install-dir, and a Full update
  via the installer (which would install the real app) is refused, as is -UseInstaller.

.PARAMETER HostArg
  TEST ONLY, needs -InstallDir: arguments for the host a Full apply starts, each passed as --host-arg (e.g.
  '--test-only-own', '--test-spawn-dir', '<abs dir>').
#>
#Requires -Version 7.2
[CmdletBinding(SupportsShouldProcess)]
param(
    [ValidateSet('Auto', 'WebOnly', 'GuiOnly', 'Full')][string]$Mode = 'Auto',
    [ValidateRange(0, 86400)][int]$IdleTimeoutSec = 600,
    [ValidateSet('Abort', 'Quit')][string]$IfBusy = 'Abort',
    [switch]$AllowDirty,
    [switch]$UseInstaller,
    [string]$InstallDir,
    [string[]]$HostArg
)
$clock = [Diagnostics.Stopwatch]::StartNew()
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$repo = Split-Path -Parent $PSScriptRoot
$app = Join-Path $repo 'app'
. (Join-Path $PSScriptRoot 'app-deps.ps1')
. (Join-Path $PSScriptRoot 'update-plan.ps1')
$realDataDir = Join-Path $env:LOCALAPPDATA 'OmpDesktop'
$realHostFile = Join-Path $realDataDir 'host.json'

function Invoke-Checked {
    param([Parameter(Mandatory)][string]$Exe, [string[]]$Arguments = @())
    Write-Host "> $Exe $($Arguments -join ' ')" -ForegroundColor Cyan
    & $Exe @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Exe failed (exit $LASTEXITCODE)" }
}

function Write-Stage {
    param([Parameter(Mandatory)][string]$Text)
    Write-Host ('[+{0:F1}s] {1}' -f $clock.Elapsed.TotalSeconds, $Text) -ForegroundColor DarkCyan
}

# Runs an exe, echoes its stdout and stderr lines as they arrive, and returns its exit code. The pipe also makes
# PowerShell wait for GUI-subsystem exes such as the release host; a bare `&` would return at once, without output.
function Invoke-Streamed {
    param([Parameter(Mandatory)][string]$Exe, [string[]]$Arguments = @())
    Write-Host "> `"$Exe`" $($Arguments -join ' ')" -ForegroundColor Cyan
    & $Exe @Arguments 2>&1 | ForEach-Object { Write-Host "  $_" }
    $LASTEXITCODE
}

function Exit-Update {
    param([Parameter(Mandatory)][string]$Message, [int]$Code = 1)
    Write-Host "update.ps1: $Message" -ForegroundColor Red
    exit $Code
}

$hostFileEnv = $env:OMP_DESKTOP_HOST_FILE
try {
    # 1. Preflight.
    $testHostFile = $null
    if ($hostFileEnv) {
        $isReal = $false
        try { $isReal = [IO.Path]::GetFullPath($hostFileEnv) -ieq [IO.Path]::GetFullPath($realHostFile) } catch { }
        if ($isReal) {
            # Sessions started by OMP Desktop carry the real host's path. Keep it from everything started below (the
            # applier drops it too). Restored in `finally`.
            [Environment]::SetEnvironmentVariable('OMP_DESKTOP_HOST_FILE', $null)
        } elseif (-not $InstallDir) {
            Exit-Update "OMP_DESKTOP_HOST_FILE names a test host ($hostFileEnv). This script only updates the real install; unset it."
        } elseif (-not [IO.Path]::IsPathFullyQualified($hostFileEnv)) {
            Exit-Update "OMP_DESKTOP_HOST_FILE ($hostFileEnv) is not an absolute path"
        } else {
            # TEST ONLY: the build and the applier keep the test host file (the applier refuses --install-dir without it).
            $testHostFile = [IO.Path]::GetFullPath($hostFileEnv)
        }
    }
    if ($InstallDir) {
        if (-not $testHostFile) { Exit-Update '-InstallDir is TEST ONLY: set OMP_DESKTOP_HOST_FILE to a test host file' }
        if (-not [IO.Path]::IsPathFullyQualified($InstallDir)) { Exit-Update '-InstallDir must be an absolute path' }
        if (-not $env:OMP_DESKTOP_INSTANCE) { Exit-Update '-InstallDir needs OMP_DESKTOP_INSTANCE: without it the GUI the applier starts hands off to the installed GUI' }
        if ($UseInstaller) { Exit-Update '-UseInstaller is refused with -InstallDir: the installer installs the real app' }
    } else {
        if ($HostArg) { Exit-Update '-HostArg is TEST ONLY and needs -InstallDir' }
        if ($env:OMP_DESKTOP_INSTANCE) {
            Exit-Update 'OMP_DESKTOP_INSTANCE is set (test GUI). This script only updates the real install; unset it.'
        }
    }
    $dataDir = if ($testHostFile) { Split-Path -Parent $testHostFile } else { $realDataDir }
    $updatesDir = Join-Path $dataDir 'updates'
    $stageDir = Join-Path $updatesDir 'stage'
    $applier = Join-Path $stageDir 'applier\omp-desktop-host.exe'
    $prevDir = Join-Path $updatesDir 'prev'

    # 2. Plan.
    $planInstallDir = if ($InstallDir) { [IO.Path]::GetFullPath($InstallDir).TrimEnd('\') } else { Get-InstallDir }
    $plan = Get-UpdatePlan -Repo $repo -InstallDir $planInstallDir -Mode $Mode -UseInstaller:$UseInstaller -NoUninstallKeyCheck:([bool]$InstallDir)
    $head = $plan.Head
    $headShort = $head.Substring(0, 7)
    $dirtyFiles = $plan.DirtyFiles
    # -WhatIf still previews a dirty tree, then exits 1 like the real run.
    $refuseDirty = $dirtyFiles.Count -and -not $AllowDirty
    if ($dirtyFiles.Count) {
        Write-Host "The working tree has $($dirtyFiles.Count) uncommitted or untracked file(s):" -ForegroundColor Yellow
        $dirtyFiles | Select-Object -First 40 | ForEach-Object { Write-Host "  $_" }
        if ($dirtyFiles.Count -gt 40) { Write-Host "  ... $($dirtyFiles.Count - 40) more" }
        if ($refuseDirty -and -not $WhatIfPreference) {
            Exit-Update 'refusing a dirty working tree: commit or stash it, or pass -AllowDirty'
        }
    }
    $inst = $plan.InstallDir
    $chosen = $plan.Mode
    $baseline = $plan.Baseline

    Write-Host ''
    Write-Host 'OMP Desktop update' -ForegroundColor Green
    $treeNote = if ($AllowDirty) { '(-AllowDirty)' } else { '(refused without -AllowDirty)' }
    Write-Host "  HEAD:      $head$(if ($dirtyFiles.Count) { " + uncommitted changes $treeNote" })"
    if ($InstallDir) { Write-Host "  TEST ONLY: install dir $inst, data dir $dataDir, host args: $(if ($HostArg) { $HostArg -join ' ' } else { 'none' })" -ForegroundColor Yellow }
    Write-Host "  installed: $(if ($plan.Installed) { $inst } else { "no ($inst)" })"
    Write-Host "  baseline:  $(if ($plan.Stamp) { $plan.Stamp.Detail } else { 'n/a' })"
    $modeText = if ($chosen -eq 'WebOnly') { 'WebOnly (in-place UI bundle)' } elseif ($chosen -eq 'GuiOnly') { 'GuiOnly (hot swap)' } else { "Full ($($plan.Via))" }
    Write-Host "  mode:      $modeText [-Mode $Mode]"
    Write-Host "  reason:    $($plan.Reason)"
    if ($plan.Via) { Write-Host "  full via:  $($plan.Via) ($($plan.ViaReason))" }
    Write-Host "Eligibility paths: $($plan.HostPaths -join ' ')"
    if ($baseline) {
        $stat = @(Invoke-RepoGit $repo (@('diff', '--stat=160', $baseline, '--') + $plan.HostPaths))
        if ($stat.Count -or $plan.Untracked.Count) {
            Write-Host "Changes since $($baseline.Substring(0, 7)) (its tree vs this working tree):"
            $stat | ForEach-Object { Write-Host "  $_" }
            $plan.Untracked | ForEach-Object { Write-Host "  untracked: $_" }
        } else {
            Write-Host "No changes in those paths since $($baseline.Substring(0, 7))."
        }
    } else {
        Write-Host '  (no diff: the installed host commit is unknown or not in this repository)'
    }
    if ($Mode -eq 'WebOnly' -and -not $plan.WebEligible) { Exit-Update "-Mode WebOnly refused: $($plan.WebReason)" }
    if ($Mode -eq 'GuiOnly' -and -not $plan.Eligible) { Exit-Update "-Mode GuiOnly refused: $($plan.Reason)" }
    if ($InstallDir -and $plan.Via -eq 'installer') { Exit-Update "TEST ONLY -InstallDir refuses a Full update via the installer (it installs the real app): $($plan.ViaReason)" }

    $buildArgs = @('-NoProfile', '-File', (Join-Path $PSScriptRoot 'build-release.ps1'))
    if ($chosen -eq 'WebOnly') { $buildArgs += '-WebOnly' } elseif ($chosen -eq 'GuiOnly') { $buildArgs += '-GuiOnly' } elseif ($plan.Via -eq 'swap') { $buildArgs += '-NoBundle' }
    $applyArgs = @('--apply-update', $stageDir, '--wait-idle', "$IdleTimeoutSec", '--if-busy', $IfBusy.ToLowerInvariant(),
        '--expect-commit', $head, '--expect-mode', $chosen)
    if ($InstallDir) {
        $applyArgs += @('--install-dir', $inst)
        foreach ($a in $HostArg) { $applyArgs += @('--host-arg', $a) }
    }

    Write-Host ''
    if ($chosen -eq 'WebOnly') {
        Write-Host 'Plan (no process restarts — frontend bundle only):' -ForegroundColor Green
        Write-Host "  > pwsh $($buildArgs -join ' ')   (tsc + vite build only; no cargo)"
        if (-not (Test-AppDepsCurrent $app)) { Write-Host "    (runs npm ci in $app first: node_modules missing or not installed from the current package-lock.json)" }
        Write-Host "  stage ${stageDir}: web\dist + web\manifest.json"
        Write-Host "  activate $dataDir\web\bundles\$head + current.json (GUI picks it up on reload/launch)"
    } elseif ($chosen -eq 'GuiOnly') {
        Write-Host 'Plan (the host and its sessions keep running):' -ForegroundColor Green
        Write-Host "  > pwsh $($buildArgs -join ' ')   (tsc + vite build, GUI cargo build; build stamp $headShort)"
        if (-not (Test-AppDepsCurrent $app)) { Write-Host "    (runs npm ci in $app first: node_modules missing or not installed from the current package-lock.json)" }
        Write-Host "  stage ${stageDir}: files\omp-desktop.exe, applier = a copy of $($plan.InstHost)"
        Write-Host '  run each staged exe once with --version (moves the antivirus first-run scan out of the apply)'
        Write-Host "  > `"$applier`" $($applyArgs -join ' ')"
        Write-Host "    (kill the GUI running $($plan.InstGui), swap omp-desktop.exe (previous in $prevDir), start it, wait until it is connected and responding, watch 5 s more (rollback on failure))"
    } else {
        Write-Host 'Plan (GUI-started sessions are saved and restored by the new host):' -ForegroundColor Green
        Write-Host "  > pwsh $($buildArgs -join ' ')"
        if ($plan.Via -eq 'swap') {
            Write-Host "  stage ${stageDir}: files\ = the payload, applier = the new host"
            $plan.Payload | ForEach-Object { Write-Host "    $($_.Source) -> files\$($_.Dest)" }
        } else {
            Write-Host "  stage ${stageDir}: installer\$(Split-Path -Leaf (Get-InstallerPath -Repo $repo -Triple $plan.Triple)), applier = the new host"
        }
        Write-Host '  run each staged exe once with --version (moves the antivirus first-run scan out of the apply)'
        Write-Host "  > `"$applier`" $($applyArgs -join ' ')"
        $applyText = if ($plan.Via -eq 'swap') {
            "restore quit (wait <= $IdleTimeoutSec s for busy sessions, -IfBusy $IfBusy), swap the payload files (previous in $prevDir), start the new host and GUI, wait until ready (rollback on failure)"
        } else {
            "restore quit (wait <= $IdleTimeoutSec s for busy sessions, -IfBusy $IfBusy), run the installer /S, start the new host and GUI, wait until ready"
        }
        Write-Host "    ($applyText)"
    }
    if ($WhatIfPreference) {
        Write-Host ''
        if ($refuseDirty) {
            Exit-Update 'WhatIf: a real run stops at the dirty working tree (commit or stash it, or pass -AllowDirty). Nothing was built, stopped or changed.'
        }
        Write-Host 'WhatIf: nothing was built, stopped or changed.'
        exit 0
    }
    Write-Stage 'preflight done'

    # 3. Build.
    $buildWhat = switch ($true) {
        ($chosen -eq 'WebOnly') { 'Build the frontend bundle (scripts\build-release.ps1 -WebOnly)' }
        ($chosen -eq 'GuiOnly') { 'Build the GUI exe (scripts\build-release.ps1 -GuiOnly)' }
        ($plan.Via -eq 'swap') { 'Build the host and the GUI (scripts\build-release.ps1 -NoBundle)' }
        default { 'Build the host and the installer (scripts\build-release.ps1)' }
    }
    if (-not $PSCmdlet.ShouldProcess($repo, $buildWhat)) { Exit-Update 'cancelled; nothing changed' }
    Write-Stage 'build'
    Invoke-Checked (Get-Process -Id $PID).Path $buildArgs
    Write-Stage 'built'

    # 4. Stage, 5. apply.
    $applyWhat = if ($chosen -eq 'WebOnly') { 'Stage and activate the new frontend bundle (no process restart)' } elseif ($chosen -eq 'GuiOnly') { 'Stage the new GUI, then stop, replace and relaunch the installed GUI' } else { 'Stage the build, then stop OMP Desktop (sessions saved for restore), replace it and start it' }
    if (-not $PSCmdlet.ShouldProcess($inst, $applyWhat)) { Exit-Update 'cancelled after the build; nothing was staged, stopped or replaced' }
    Write-Stage 'stage'
    $staged = Write-UpdateStage -DataDir $dataDir -Plan $plan -Checkout $null
    Write-Host "Staged $($staged.StageDir) ($(@($staged.Manifest.files).Count) file(s)$(if ($staged.Manifest.webManifest) { ', web bundle' })$(if ($staged.Manifest.installer) { ", $($staged.Manifest.installer)" }))"
    foreach ($line in @($staged.Warm | ForEach-Object { Format-WarmResult $_ })) {
        if ($line.Ok) { Write-Host $line.Text } else { Write-Warning $line.Text }
    }
    if ($chosen -eq 'WebOnly') {
        Write-Stage 'activate'
        $activated = Install-WebBundleFromStage -DataDir $dataDir -StageDir $stageDir -Commit $head -BaseGuiCommit $plan.GuiBaseline
        Write-Stage 'done'
        Write-Host "Activated WebOnly bundle $headShort at $activated (reload or relaunch the GUI to use it)." -ForegroundColor Green
        exit 0
    }
    Write-Stage 'apply'
    $code = Invoke-Streamed $applier $applyArgs
    $statusFile = Join-Path $updatesDir 'status.json'
    switch ($code) {
        0 {
            Write-Stage 'done'
            Write-Host "Updated to $headShort ($modeText). Previous files: $prevDir. Status: $statusFile" -ForegroundColor Green
            if ($chosen -eq 'Full') { Write-Host "Restore summary: the 'restore:' line in $dataDir\logs\host.log" }
            exit 0
        }
        3 {
            Write-Host "Sessions are still busy after $IdleTimeoutSec s. Nothing changed: the host keeps running and nothing was replaced. Re-run later, or pass -IfBusy Quit to interrupt them." -ForegroundColor Yellow
            exit 3
        }
        4 {
            Write-Host "The running host could not save its sessions for restore (reason above; also $dataDir\logs\host.log). Nothing changed: the host and its sessions keep running and nothing was replaced. Fix the cause and re-run." -ForegroundColor Red
            exit 4
        }
        5 { Exit-Update "the applier rejected the stage as invalid or stale (exit 5); nothing changed. Re-run to rebuild it." }
        6 { Exit-Update 'another update is being applied (apply.lock is held; exit 6); nothing changed by this run.' }
        default { Exit-Update "the applier failed (exit $code); see the lines above and $statusFile. Previous files: $prevDir" }
    }
} catch {
    Write-Host "update.ps1: $($_.Exception.Message)" -ForegroundColor Red
    exit 1
} finally {
    if ($hostFileEnv) { [Environment]::SetEnvironmentVariable('OMP_DESKTOP_HOST_FILE', $hostFileEnv) }
}
