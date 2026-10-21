<#
.SYNOPSIS
  Updates the installed OMP Desktop from this checkout: a GUI-only hot swap when the host, bridge and packaging are
  unchanged since the installed host was built, else a Full update that saves and restores GUI-started sessions; a
  Full update replaces the installed files directly (same-layout swap) when the packaging is unchanged, else runs the
  NSIS installer.

.DESCRIPTION
  Everything except -WhatIf stops or replaces the REAL app (AGENTS.md, testing safety rules).

  1. Preflight. Refuses a test environment (OMP_DESKTOP_HOST_FILE naming any host.json but the real one, which
     sessions started by OMP Desktop carry; OMP_DESKTOP_INSTANCE) and, without -AllowDirty, a working tree with
     uncommitted or untracked files.
  2. Baseline. Runs the installed `omp-desktop-host.exe --version`, a pure print (no host.json, log or mutex). A
     host built before the stamp existed rejects the flag with exit 2: baseline unknown.
  3. Decide. GuiOnly needs a known, clean (dirty=false) baseline commit that exists in this repo, and no difference
     between it and the working tree (tracked or untracked) under the paths in scripts\host-paths.txt. Anything else
     is Full. Full then picks its variant: swap needs that baseline commit with dirty=false, no difference (tracked or
     untracked) under app/src-tauri/tauri.conf.json, tauri.release.conf.json and nsis\, every payload file
     (scripts\install-swap.ps1 Get-ReleasePayload) already in the install dir, the HKCU uninstall key, and no
     -UseInstaller. Else installer.
  4. Build. Nothing is stopped or replaced unless the build succeeds.
     GuiOnly: scripts\build-release.ps1 -GuiOnly (target\release\omp-desktop.exe), stamped with HEAD like Full.
     Full: scripts\build-release.ps1 (stamps the host and the GUI with this commit; swap adds -NoBundle: no
     installer). From here until the script ends it holds <data dir>\full-update.lock open, so the host opens new
     sessions in their own terminal window, where they survive the host restart.
  5. GuiOnly: stop only the GUI running from the install dir, back it up to .spike-tmp\gui-swap, copy the new exe,
     relaunch it, then watch up to 15 s: the GUI must stay up (else automatic rollback) and the host must keep its
     pid; a GUI that has run 3 s and shows a responding main window ends the watch early.
     Full: the NEW host exe runs --quit --restore --wait-idle <IdleTimeoutSec> --if-busy <IfBusy> (it waits for busy
     sessions; the running host then saves its sessions and exits, or keeps running when it cannot save them). Then
     swap: wait <= 10 s for the GUI, host and OpenConsole processes running from the install dir to exit (then
     Stop-Process -Force), back up the payload's installed files to .spike-tmp\full-swap\prev, replace them (any
     failure restores the backup, starts the previous GUI so it consumes the restore, and exits 1), and start the
     installed GUI. Installer: run it /S /R (it relaunches the GUI). Either way the new host must come up and its
     --version must report this commit.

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
#>
#Requires -Version 7.2
[CmdletBinding(SupportsShouldProcess)]
param(
    [ValidateSet('Auto', 'GuiOnly', 'Full')][string]$Mode = 'Auto',
    [ValidateRange(0, 86400)][int]$IdleTimeoutSec = 600,
    [ValidateSet('Abort', 'Quit')][string]$IfBusy = 'Abort',
    [switch]$AllowDirty,
    [switch]$UseInstaller
)
$clock = [Diagnostics.Stopwatch]::StartNew()
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$repo = Split-Path -Parent $PSScriptRoot
$app = Join-Path $repo 'app'
. (Join-Path $PSScriptRoot 'app-deps.ps1')
. (Join-Path $PSScriptRoot 'install-swap.ps1')
$dataDir = Join-Path $env:LOCALAPPDATA 'OmpDesktop'
$realHostFile = Join-Path $dataDir 'host.json'
$uninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\OMP Desktop'
$backupDir = Join-Path $repo '.spike-tmp\gui-swap'
$prevGui = Join-Path $backupDir 'omp-desktop.prev.exe'
# Full swap: the installed files it replaced (one set, overwritten by the next swap).
$swapBackupDir = Join-Path $repo '.spike-tmp\full-swap\prev'
# Packaging inputs: any difference since the installed host's commit needs the installer (Full swap eligibility).
$packagingPaths = @('app/src-tauri/tauri.conf.json', 'app/src-tauri/tauri.release.conf.json', 'app/src-tauri/nsis')
# What the host, bridge and installer are built from (scripts\host-paths.txt, shared with the GUI's Updates tab). Any
# difference here since the installed host's commit needs a full install.
$hostPathsFile = Join-Path $PSScriptRoot 'host-paths.txt'
$hostPaths = @(Get-Content -LiteralPath $hostPathsFile -ErrorAction SilentlyContinue | ForEach-Object { $_.Trim() } |
        Where-Object { $_ -and -not $_.StartsWith('#') })
if (-not $hostPaths.Count) {
    Write-Host "update.ps1: $hostPathsFile is missing or lists no paths" -ForegroundColor Red
    exit 1
}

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

# Read-only git in the repo. --no-optional-locks keeps `git status` from refreshing (rewriting) the index.
function Invoke-Git {
    param([Parameter(Mandatory)][string[]]$GitArgs)
    & git -C $repo --no-optional-locks @GitArgs
}

function Exit-Update {
    param([Parameter(Mandatory)][string]$Message, [int]$Code = 1)
    Write-Host "update.ps1: $Message" -ForegroundColor Red
    exit $Code
}

# Install dir from the uninstall key the installer writes (quoted), else the per-user default.
function Get-InstallDir {
    $item = Get-ItemProperty -LiteralPath $uninstallKey -Name InstallLocation -ErrorAction SilentlyContinue
    $dir = if ($item) { "$($item.InstallLocation)".Trim().Trim('"') } else { '' }
    if (-not $dir) { $dir = Join-Path $env:LOCALAPPDATA 'OMP Desktop' }
    $dir.TrimEnd('\')
}

# `<exe> --version` parsed into Known/Commit/Dirty/Detail. The helper mode is handled while parsing arguments, before
# the host resolves host.json, logs or takes its mutex, so it never touches a running host. A host built before it
# rejects the flag at that same point and exits 2.
function Get-HostStamp {
    param([Parameter(Mandatory)][string]$Exe)
    $stamp = [pscustomobject]@{ Known = $false; Commit = $null; Dirty = $null; Detail = '' }
    try {
        $lines = @(& $Exe --version 2>&1 | ForEach-Object { "$_" })
        $code = $LASTEXITCODE
    } catch {
        $stamp.Detail = "cannot run --version: $($_.Exception.Message)"
        return $stamp
    }
    $text = ($lines -join "`n").Trim()
    if ($code -ne 0) {
        $first = if ($lines.Count) { $lines[0].Trim() } else { '' }
        $stamp.Detail = if ($code -eq 2) {
            "unknown: no --version (exit 2, built before the stamp: $first)"
        } else {
            "unknown: --version exit $code"
        }
        return $stamp
    }
    if ($text -cmatch '^omp-desktop-host \S+ commit=([0-9a-f]{40}|unknown) dirty=(true|false|unknown)$') {
        $stamp.Commit = $Matches[1]
        $stamp.Dirty = $Matches[2]
        $stamp.Known = $Matches[1] -ne 'unknown'
        $stamp.Detail = "commit=$($Matches[1]) dirty=$($Matches[2])"
    } else {
        $stamp.Detail = "unknown: unrecognized --version output '$text'"
    }
    $stamp
}

function Test-HostAlive {
    param([Parameter(Mandatory)][int]$HostPid)
    $proc = Get-Process -Id $HostPid -ErrorAction SilentlyContinue
    [bool]($proc -and $proc.ProcessName -eq 'omp-desktop-host')
}

# The running real host's pid from host.json, or $null. Only `pid` is used: the file also holds secrets, and nothing
# else from it is printed. host.json outlives a crashed host, so the pid must be a live omp-desktop-host.
function Get-HostPid {
    if (-not (Test-Path -LiteralPath $realHostFile)) { return $null }
    try {
        $hostPid = [int](Get-Content -LiteralPath $realHostFile -Raw | ConvertFrom-Json).pid
    } catch {
        return $null
    }
    if (Test-HostAlive $hostPid) { $hostPid } else { $null }
}

# Warns when the running host is not the installed exe (a dev build acting as the real host).
function Test-InstalledHost {
    param([Parameter(Mandatory)][int]$HostPid)
    $proc = Get-Process -Id $HostPid -ErrorAction SilentlyContinue
    $path = if ($proc) { $proc.Path } else { $null }
    if (-not $path -or $path -ine $instHost) {
        Write-Warning "The running host (pid $HostPid) is $(if ($path) { $path } else { 'an unknown exe' }), not $instHost."
    }
}

# Only GUI processes running the installed exe (never dev or other copies). Callers wrap the result in @(): a
# function returns an empty array as $null.
function Get-InstalledGui {
    Get-Process -Name 'omp-desktop' -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path -ieq $instGui }
}

function Restore-PreviousGui {
    $guis = @(Get-InstalledGui)
    if ($guis.Count) {
        $guis | Stop-Process -Force -ErrorAction SilentlyContinue -Confirm:$false
        $guis | Wait-Process -Timeout 15 -ErrorAction SilentlyContinue
    }
    Copy-Item -LiteralPath $prevGui -Destination $instGui -Force -Confirm:$false
    Start-Process -FilePath $instGui -WorkingDirectory $inst -Confirm:$false
    Write-Host "Rolled back to $prevGui and relaunched it." -ForegroundColor Yellow
}

$hostFileEnv = $env:OMP_DESKTOP_HOST_FILE
# Held open for a whole Full update; while it is, the host opens new sessions in their own console window, since the
# update ends by restarting the host and its PTY sessions (contract: docs/protocol.md#full-update-lock).
$updateLockPath = Join-Path $dataDir 'full-update.lock'
$updateLock = $null
try {
    # 1. Preflight.
    if ($hostFileEnv) {
        $isReal = $false
        try { $isReal = [IO.Path]::GetFullPath($hostFileEnv) -ieq [IO.Path]::GetFullPath($realHostFile) } catch { }
        if (-not $isReal) {
            Exit-Update "OMP_DESKTOP_HOST_FILE names a test host ($hostFileEnv). This script only updates the real install; unset it."
        }
        # Sessions started by OMP Desktop carry the real host's path. Keep it from everything started below: a GUI
        # started with it set never launches a host. Restored in `finally`.
        [Environment]::SetEnvironmentVariable('OMP_DESKTOP_HOST_FILE', $null)
    }
    if ($env:OMP_DESKTOP_INSTANCE) {
        Exit-Update 'OMP_DESKTOP_INSTANCE is set (test GUI). This script only updates the real install; unset it.'
    }

    $head = "$(Invoke-Git @('rev-parse', 'HEAD'))".Trim()
    if ($LASTEXITCODE -ne 0 -or $head -cnotmatch '^[0-9a-f]{40}$') { Exit-Update "git rev-parse HEAD failed in $repo" }
    $headShort = $head.Substring(0, 7)
    $dirtyFiles = @(Invoke-Git @('status', '--porcelain'))
    if ($LASTEXITCODE -ne 0) { Exit-Update "git status failed in $repo" }
    # OMP_DESKTOP_BUILD_DIRTY as build-release.ps1 stamps it, for the GuiOnly plan.
    $guiDirty = if ($dirtyFiles.Count) { '1' } else { '0' }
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
    $newHost = Join-Path $repo 'target\release\omp-desktop-host.exe'
    $newGui = Join-Path $repo 'target\release\omp-desktop.exe'

    # 2. Install dir and baseline.
    $inst = Get-InstallDir
    $instHost = Join-Path $inst 'omp-desktop-host.exe'
    $instGui = Join-Path $inst 'omp-desktop.exe'
    $installed = Test-Path -LiteralPath $instHost
    $stamp = if ($installed) { Get-HostStamp $instHost } else { $null }

    # 3. Decide.
    $eligible = $false
    $baseline = $null        # the installed host's commit, when it exists in this repo
    $untracked = @()
    if (-not $installed) {
        $reason = "not installed ($instHost is missing)"
    } elseif (-not $stamp.Known) {
        $reason = "the installed host's commit is unknown"
    } else {
        & git -C $repo cat-file -e "$($stamp.Commit)^{commit}" 2>$null
        if ($LASTEXITCODE -ne 0) {
            $reason = "the installed host's commit $($stamp.Commit) is not in this repository"
        } else {
            $baseline = $stamp.Commit
            Invoke-Git (@('diff', '--quiet', $baseline, '--') + $hostPaths)
            $diffCode = $LASTEXITCODE
            if ($diffCode -gt 1) { Exit-Update "git diff failed (exit $diffCode)" }
            $untracked = @(Invoke-Git (@('ls-files', '--others', '--exclude-standard', '--') + $hostPaths))
            if ($LASTEXITCODE -ne 0) { Exit-Update 'git ls-files failed' }
            $since = "the installed host's commit $($baseline.Substring(0, 7))"
            if ($stamp.Dirty -ne 'false') {
                $reason = "the installed host was built from a dirty tree (dirty=$($stamp.Dirty))"
            } elseif ($diffCode -eq 1 -or $untracked.Count) {
                $reason = "host, bridge or packaging files changed since $since"
            } elseif (-not (Test-Path -LiteralPath $instGui)) {
                $reason = "the installed GUI ($instGui) is missing"
            } else {
                $eligible = $true
                $reason = "no host, bridge or packaging changes since $since"
            }
        }
    }
    $chosen = switch ($Mode) {
        'Auto' { if ($eligible) { 'GuiOnly' } else { 'Full' } }
        default { $Mode }
    }
    $quitArgs = @('--quit', '--restore', '--wait-idle', "$IdleTimeoutSec", '--if-busy', $IfBusy.ToLowerInvariant())

    # 3b. Full variant: swap the installed files when the install has the layout this checkout's installer would
    # write (a clean installed build whose packaging inputs match this tree, every payload file present), else the
    # installer.
    $fullVariant = $null
    $fullReason = $null
    $triple = $null
    $payload = @()
    $swapChanges = @()
    if ($chosen -eq 'Full') {
        $triple = Get-RustHostTriple
        $payload = Get-ReleasePayload -Repo $repo -Triple $triple -NoSourceCheck
        $fullVariant = 'installer'
        if ($UseInstaller) {
            $fullReason = '-UseInstaller'
        } elseif (-not $baseline) {
            $fullReason = "the installed host's commit is unknown or not in this repository"
        } elseif ($stamp.Dirty -ne 'false') {
            $fullReason = "the installed host was built from a dirty tree (dirty=$($stamp.Dirty)), so its packaging is not known from its commit"
        } elseif (-not (Test-Path -LiteralPath $uninstallKey)) {
            $fullReason = "no uninstall entry ($uninstallKey): not installed by the installer"
        } else {
            Invoke-Git (@('diff', '--quiet', $baseline, '--') + $packagingPaths)
            $packagingCode = $LASTEXITCODE
            if ($packagingCode -gt 1) { Exit-Update "git diff failed (exit $packagingCode)" }
            $packagingUntracked = @(Invoke-Git (@('ls-files', '--others', '--exclude-standard', '--') + $packagingPaths))
            if ($LASTEXITCODE -ne 0) { Exit-Update 'git ls-files failed' }
            $missingDest = @($payload | Where-Object { -not (Test-Path -LiteralPath (Join-Path $inst $_.Dest) -PathType Leaf) })
            if ($packagingCode -eq 1 -or $packagingUntracked.Count) {
                $swapChanges = @(Invoke-Git (@('diff', '--name-only', $baseline, '--') + $packagingPaths)) +
                    @($packagingUntracked | ForEach-Object { "$_ (untracked)" })
                $fullReason = "packaging changed since $($baseline.Substring(0, 7)): $($swapChanges -join ', ')"
            } elseif ($missingDest.Count) {
                $fullReason = "payload file(s) not installed yet: $($missingDest.Dest -join ', ')"
            } else {
                $fullVariant = 'swap'
                $fullReason = "same layout: no packaging changes since $($baseline.Substring(0, 7)) and all $($payload.Count) payload files installed"
            }
        }
    }

    Write-Host ''
    Write-Host 'OMP Desktop update' -ForegroundColor Green
    $treeNote = if ($AllowDirty) { '(-AllowDirty)' } else { '(refused without -AllowDirty)' }
    Write-Host "  HEAD:      $head$(if ($dirtyFiles.Count) { " + uncommitted changes $treeNote" })"
    Write-Host "  installed: $(if ($installed) { $inst } else { "no ($inst)" })"
    Write-Host "  baseline:  $(if ($stamp) { $stamp.Detail } else { 'n/a' })"
    $modeText = if ($chosen -eq 'GuiOnly') { 'GuiOnly (hot swap)' } else { "Full ($fullVariant)" }
    Write-Host "  mode:      $modeText [-Mode $Mode]"
    Write-Host "  reason:    $reason"
    if ($fullVariant) { Write-Host "  full via:  $fullVariant ($fullReason)" }
    Write-Host "Eligibility paths: $($hostPaths -join ' ')"
    if ($baseline) {
        $stat = @(Invoke-Git (@('diff', '--stat=160', $baseline, '--') + $hostPaths))
        if ($stat.Count -or $untracked.Count) {
            Write-Host "Changes since $($baseline.Substring(0, 7)) (its tree vs this working tree):"
            $stat | ForEach-Object { Write-Host "  $_" }
            $untracked | ForEach-Object { Write-Host "  untracked: $_" }
        } else {
            Write-Host "No changes in those paths since $($baseline.Substring(0, 7))."
        }
    } else {
        Write-Host '  (no diff: the installed host commit is unknown or not in this repository)'
    }
    if ($Mode -eq 'GuiOnly' -and -not $eligible) { Exit-Update "-Mode GuiOnly refused: $reason" }

    Write-Host ''
    if ($chosen -eq 'GuiOnly') {
        Write-Host 'Plan (the host and its sessions keep running):' -ForegroundColor Green
        Write-Host "  > pwsh -NoProfile -File $(Join-Path $PSScriptRoot 'build-release.ps1') -GuiOnly   (tsc + vite build, GUI cargo build; build stamp $headShort dirty=$guiDirty)"
        if (-not (Test-AppDepsCurrent $app)) { Write-Host "    (runs npm ci in $app first: node_modules missing or not installed from the current package-lock.json)" }
        Write-Host "  Stop-Process -Force: omp-desktop processes running $instGui"
        Write-Host "  Copy $instGui -> $prevGui (+ omp-desktop.<yyyyMMdd-HHmmss>-$headShort.exe)"
        Write-Host "  Copy $newGui -> $instGui"
        Write-Host "  Start-Process $instGui; watch <= 15 s (GUI stays up, else roll back; host pid unchanged; done early once it shows a responding window after 3 s)"
    } else {
        $arch = switch -Wildcard ($triple) {
            'x86_64-*' { 'x64' }
            'aarch64-*' { 'arm64' }
            'i686-*' { 'x86' }
            default { throw "unsupported NSIS target triple: $triple" }
        }
        $version = (Get-Content -Raw (Join-Path $app 'src-tauri\tauri.conf.json') | ConvertFrom-Json).version
        $installer = Join-Path $repo "target\release\bundle\nsis\OMP Desktop_${version}_${arch}-setup.exe"
        Write-Host 'Plan (GUI-started sessions are saved and restored by the new host):' -ForegroundColor Green
        if ($fullVariant -eq 'swap') {
            Write-Host "  > pwsh -NoProfile -File $(Join-Path $PSScriptRoot 'build-release.ps1') -NoBundle   (host, sidecar, GUI; no installer)"
            Write-Host "  > `"$newHost`" $($quitArgs -join ' ')"
            Write-Host "  wait <= 10 s, then Stop-Process -Force: $($payload[0].Dest), omp-desktop-host.exe, OpenConsole.exe processes running from $inst"
            Write-Host "  back up the installed files to $swapBackupDir, then replace (any failure restores them):"
            $payload | ForEach-Object { Write-Host "    $($_.Source) -> $(Join-Path $inst $_.Dest)" }
            Write-Host "  Start-Process $instGui"
        } else {
            Write-Host "  > pwsh -NoProfile -File $(Join-Path $PSScriptRoot 'build-release.ps1')"
            Write-Host "  > `"$newHost`" $($quitArgs -join ' ')"
            Write-Host "  > `"$installer`" /S /R"
        }
        Write-Host "  wait <= 60 s for the new host (polled every 250 ms); `"$instHost`" --version must report commit=$head"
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

    if ($chosen -eq 'GuiOnly') {
        # 4. Build.
        if (-not $PSCmdlet.ShouldProcess($app, 'Build the GUI exe')) { Exit-Update 'cancelled; nothing changed' }
        Write-Stage 'build'
        Invoke-Checked (Get-Process -Id $PID).Path @('-NoProfile', '-File', (Join-Path $PSScriptRoot 'build-release.ps1'), '-GuiOnly')
        if (-not (Test-Path -LiteralPath $newGui)) { throw "GUI exe not found at $newGui" }
        Write-Stage 'built'

        # 5. Swap.
        if (-not $PSCmdlet.ShouldProcess($instGui, 'Stop, replace and relaunch the installed GUI')) {
            Exit-Update 'cancelled after the build; nothing was stopped or replaced'
        }
        $hostBefore = Get-HostPid
        if ($hostBefore) {
            Test-InstalledHost $hostBefore
        } else {
            Write-Warning 'No host is running: skipping the host pid check (the relaunched GUI starts one).'
        }
        Write-Stage 'stop'
        $guis = @(Get-InstalledGui)
        if ($guis.Count) {
            Write-Host "Stopping the installed GUI (pid $($guis.Id -join ', '))"
            $guis | Stop-Process -Force -ErrorAction SilentlyContinue -Confirm:$false
            $guis | Wait-Process -Timeout 15
        }
        New-Item -ItemType Directory -Force -Path $backupDir -Confirm:$false | Out-Null
        Copy-Item -LiteralPath $instGui -Destination $prevGui -Force -Confirm:$false
        # The exe this commit replaced, kept per swap.
        $dated = Join-Path $backupDir "omp-desktop.$(Get-Date -Format 'yyyyMMdd-HHmmss')-$headShort.exe"
        Copy-Item -LiteralPath $instGui -Destination $dated -Confirm:$false
        Write-Host "Backed up the installed GUI to $prevGui and $dated"
        Write-Stage 'install (copy the new GUI)'
        try {
            Copy-Item -LiteralPath $newGui -Destination $instGui -Force -Confirm:$false
        } catch {
            Write-Host "Copying the new GUI failed: $($_.Exception.Message)" -ForegroundColor Red
            Restore-PreviousGui
            exit 1
        }
        Write-Host "Starting $instGui"
        $watch = [Diagnostics.Stopwatch]::StartNew()
        Start-Process -FilePath $instGui -WorkingDirectory $inst -Confirm:$false
        Write-Stage 'start'
        # Up to 15 s, every 250 ms: the GUI must stay up and the host keep its pid. A GUI that has run 3 s and shows a
        # responding main window (window.rs shows it at startup) passes early; one that never does passes by staying up.
        $shown = $false
        while (-not $shown -and $watch.Elapsed.TotalSeconds -lt 15) {
            Start-Sleep -Milliseconds 250
            $running = @(Get-InstalledGui)
            if (-not $running.Count) {
                Write-Host 'The new GUI exited. Rolling back.' -ForegroundColor Red
                Restore-PreviousGui
                exit 1
            }
            if ($hostBefore -and -not (Test-HostAlive $hostBefore)) {
                Exit-Update "host pid $hostBefore exited during the swap; its GUI-started sessions ended (cannot be undone). Check $dataDir\logs\host.log."
            }
            $shown = $watch.Elapsed.TotalSeconds -ge 3 -and
                @($running | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero -and $_.Responding }).Count -gt 0
        }
        Write-Stage $(if ($shown) { 'verified: the new GUI shows a responding window' } else { 'verified: the new GUI stayed up 15 s' })
        if ($hostBefore) { Write-Host "host pid $hostBefore unchanged" }
        Write-Host "GUI hot-swapped to $headShort. Roll back: copy $prevGui over $instGui (GUI stopped)." -ForegroundColor Green
        exit 0
    }

    # 4. Build (Full).
    $swap = $fullVariant -eq 'swap'
    $buildWhat = if ($swap) { 'Build the host and the GUI (scripts\build-release.ps1 -NoBundle)' } else { 'Build the host and the installer (scripts\build-release.ps1)' }
    if (-not $PSCmdlet.ShouldProcess($repo, $buildWhat)) {
        Exit-Update 'cancelled; nothing changed'
    }
    $null = New-Item -ItemType Directory -Force -Path $dataDir -Confirm:$false
    $updateLock = [System.IO.File]::Open($updateLockPath, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::Read)
    $lockLine = [ordered]@{ pid = $PID; startedAt = (Get-Date).ToUniversalTime().ToString('o'); head = $head } | ConvertTo-Json -Compress
    $lockBytes = [System.Text.Encoding]::UTF8.GetBytes($lockLine + "`n")
    $updateLock.Write($lockBytes, 0, $lockBytes.Length)
    $updateLock.Flush()
    Write-Host 'Full update in progress: new sessions open in their own terminal window until it finishes.' -ForegroundColor Cyan
    Write-Stage 'build'
    $buildArgs = @('-NoProfile', '-File', (Join-Path $PSScriptRoot 'build-release.ps1'))
    if ($swap) { $buildArgs += '-NoBundle' }
    Invoke-Checked (Get-Process -Id $PID).Path $buildArgs
    $outputs = if ($swap) { @($newHost) } else { @($newHost, $installer) }
    foreach ($file in $outputs) {
        if (-not (Test-Path -LiteralPath $file)) { throw "build output not found: $file" }
    }
    # Every payload source must exist now.
    if ($swap) { $payload = Get-ReleasePayload -Repo $repo -Triple $triple }
    Write-Stage 'built'
    $replaceWord = if ($swap) { 'replaced' } else { 'installed' }

    # 5. Restore quit with the NEW exe, so the idle wait and the restore request work against an older running host
    # too (one that predates restore replies without saving), then swap or install.
    $stopWhat = if ($swap) { 'Stop it (sessions saved for restore) and replace its files' } else { 'Stop it (sessions saved for restore) and install' }
    if (-not $PSCmdlet.ShouldProcess('the running OMP Desktop', $stopWhat)) {
        Exit-Update "cancelled after the build; nothing was stopped or $replaceWord"
    }
    $oldHostPid = Get-HostPid
    if ($oldHostPid) { Test-InstalledHost $oldHostPid }
    Write-Stage 'quit (restore quit)'
    $code = Invoke-Streamed $newHost $quitArgs
    if ($code -eq 3) {
        Write-Host "Sessions are still busy after $IdleTimeoutSec s. Nothing changed: the host keeps running and nothing was $replaceWord. Re-run later, or pass -IfBusy Quit to interrupt them." -ForegroundColor Yellow
        exit 3
    }
    if ($code -eq 4) {
        $installAnyway = if ($swap) {
            'or build the installer (scripts\build-release.ps1), run it and choose Continue to install without saving them (the sessions end)'
        } else {
            "or run `"$installer`" and choose Continue to install without saving them (the sessions end)"
        }
        Write-Host "The running host could not save its sessions for restore (reason above; also $dataDir\logs\host.log). Nothing changed: the host and its sessions keep running and nothing was $replaceWord. Fix the cause and re-run, $installAnyway." -ForegroundColor Red
        exit 4
    }
    if ($code -ne 0) { Exit-Update "the restore quit failed (exit $code); nothing was $replaceWord" }

    if ($swap) {
        # The quit already ended the host (and with it its OpenConsole children) and the GUI (ui.quit); anything else
        # running from the install dir would keep a payload file locked.
        Write-Stage 'stop (installed processes)'
        $images = @($payload[0].Dest, 'omp-desktop-host.exe', 'OpenConsole.exe')
        try {
            $stopped = Stop-InstalledProcesses -InstallDir $inst -Images $images -TimeoutSec 10
        } catch {
            Exit-Update "$($_.Exception.Message). Nothing was replaced; the restore manifest is kept. Re-run with -UseInstaller (its hooks force-stop through Restart Manager), or start OMP Desktop to restore the sessions."
        }
        if ($stopped.Forced.Count) { Write-Warning "Force-stopped after 10 s: $($stopped.Forced -join ', ')" }

        Write-Stage 'swap'
        try {
            $swapped = Invoke-PayloadSwap -InstallDir $inst -Payload $payload -BackupDir $swapBackupDir
        } catch {
            Write-Host "update.ps1: the file swap failed: $($_.Exception.Message)" -ForegroundColor Red
            Write-Host "Starting the installed OMP Desktop so it restores the saved sessions. Retry with -UseInstaller." -ForegroundColor Yellow
            try {
                Start-Process -FilePath $instGui -WorkingDirectory $inst -Confirm:$false
            } catch {
                Write-Host "Could not start ${instGui}: $($_.Exception.Message). Start OMP Desktop from the Start menu; the restore manifest waits for it." -ForegroundColor Red
            }
            exit 1
        }
        Write-Host ("Replaced {0} files ({1:N1} MB) in {2}; the previous files are in {3}" -f $swapped.Files, ($swapped.Bytes / 1MB), $inst, $swapBackupDir)
        Write-Stage 'start'
        Start-Process -FilePath $instGui -WorkingDirectory $inst -Confirm:$false
        Write-Host 'Swapped. Waiting up to 60 s for the new host...'
    } else {
        # Not -Wait: that would also wait for the GUI the installer relaunches (docs/release-and-install.md).
        Write-Stage 'install'
        Write-Host "> `"$installer`" /S /R" -ForegroundColor Cyan
        $proc = Start-Process -FilePath $installer -ArgumentList '/S', '/R' -PassThru -Confirm:$false
        $null = $proc.Handle   # keeps ExitCode readable after the process exits
        $proc.WaitForExit()
        if ($proc.ExitCode -ne 0) {
            Exit-Update "the installer failed (exit $($proc.ExitCode)). OMP Desktop is stopped; its restore manifest is kept, so starting OMP Desktop (Start menu) restores the sessions."
        }

        $inst = Get-InstallDir
        $instHost = Join-Path $inst 'omp-desktop-host.exe'
        Write-Stage 'start (installer done)'
        Write-Host 'Installed. Waiting up to 60 s for the new host...'
    }

    $newPid = $null
    $wait = [Diagnostics.Stopwatch]::StartNew()
    while (-not $newPid -and $wait.Elapsed.TotalSeconds -lt 60) {
        $current = Get-HostPid
        if ($current -and $current -ne $oldHostPid) { $newPid = $current } else { Start-Sleep -Milliseconds 250 }
    }
    if ($newPid) {
        Write-Stage 'host up'
        Write-Host "host running (pid $newPid)"
    } else {
        Write-Warning 'No new host within 60 s. Start OMP Desktop from the Start menu; the restore manifest waits for it.'
    }
    $after = Get-HostStamp $instHost
    $expectDirty = if ($dirtyFiles.Count) { 'true' } else { 'false' }
    if ($after.Commit -eq $head -and $after.Dirty -eq $expectDirty) {
        Write-Host "Installed host: $($after.Detail)" -ForegroundColor Green
    } else {
        Write-Warning "The installed host reports $($after.Detail); expected commit=$head dirty=$expectDirty."
    }
    Write-Host "Restore summary: the 'restore:' line in $dataDir\logs\host.log"
    Write-Stage 'verified'
    exit 0
} catch {
    Write-Host "update.ps1: $($_.Exception.Message)" -ForegroundColor Red
    exit 1
} finally {
    if ($hostFileEnv) { [Environment]::SetEnvironmentVariable('OMP_DESKTOP_HOST_FILE', $hostFileEnv) }
    if ($updateLock) {
        $updateLock.Dispose()
        Remove-Item -LiteralPath $updateLockPath -Force -ErrorAction SilentlyContinue -Confirm:$false
    }
}
