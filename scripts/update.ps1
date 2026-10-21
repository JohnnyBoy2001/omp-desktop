<#
.SYNOPSIS
  Updates the installed OMP Desktop from this checkout: a GUI-only hot swap when the host, bridge and packaging are
  unchanged since the installed host was built, else a full install that saves and restores GUI-started sessions.

.DESCRIPTION
  Everything except -WhatIf stops or replaces the REAL app (AGENTS.md, testing safety rules).

  1. Preflight. Refuses a test environment (OMP_DESKTOP_HOST_FILE naming any host.json but the real one, which
     sessions started by OMP Desktop carry; OMP_DESKTOP_INSTANCE) and, without -AllowDirty, a working tree with
     uncommitted or untracked files.
  2. Baseline. Runs the installed `omp-desktop-host.exe --version`, a pure print (no host.json, log or mutex). A
     host built before the stamp existed rejects the flag with exit 2: baseline unknown.
  3. Decide. GuiOnly needs a known, clean (dirty=false) baseline commit that exists in this repo, and no difference
     between it and the working tree (tracked or untracked) under the paths in scripts\host-paths.txt. Anything else
     is Full.
  4. Build. Nothing is stopped or replaced unless the build succeeds.
     GuiOnly: npm run tauri -- build --no-bundle (target\release\omp-desktop.exe), stamped with HEAD like Full.
     Full: scripts\build-release.ps1 (stamps the host and the GUI with this commit).
  5. GuiOnly: stop only the GUI running from the install dir, back it up to .spike-tmp\gui-swap, copy the new exe,
     relaunch it, then watch 15 s: the GUI must stay up (else automatic rollback) and the host must keep its pid.
     Full: the NEW host exe runs --quit --restore --wait-idle <IdleTimeoutSec> --if-busy <IfBusy> (it waits for busy
     sessions; the running host then saves its sessions and exits, or keeps running when it cannot save them), the
     installer runs /S /R, and the new host's --version must report this commit.

  -WhatIf prints the decision, the eligibility diff and the commands, then exits 0 (1 when a real run would refuse
  the dirty tree). It runs only read-only git commands, the installed host's --version, and (for Full) rustc -vV.

  Exit codes: 0 done; 1 error, or GuiOnly requested but not eligible; 3 sessions still busy with -IfBusy Abort; 4 the
  running host could not save its sessions for restore. After 3 and 4 nothing was stopped or installed.

.PARAMETER Mode
  Auto (default) picks GuiOnly when eligible, else Full. GuiOnly exits 1 when not eligible. Full always installs.

.PARAMETER IdleTimeoutSec
  Full: how long to wait for sessions that are busy on a turn or waiting for input (default 600).

.PARAMETER IfBusy
  Full: Abort (default) exits 3 with the host untouched when sessions are still busy after IdleTimeoutSec. Quit stops
  them anyway: their turn is interrupted, and they resume from their last saved message.

.PARAMETER AllowDirty
  Build from a working tree with uncommitted or untracked files. A Full install then stamps dirty=true, so the next
  update is Full again.
#>
#Requires -Version 7.2
[CmdletBinding(SupportsShouldProcess)]
param(
    [ValidateSet('Auto', 'GuiOnly', 'Full')][string]$Mode = 'Auto',
    [ValidateRange(0, 86400)][int]$IdleTimeoutSec = 600,
    [ValidateSet('Abort', 'Quit')][string]$IfBusy = 'Abort',
    [switch]$AllowDirty
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$repo = Split-Path -Parent $PSScriptRoot
$app = Join-Path $repo 'app'
. (Join-Path $PSScriptRoot 'app-deps.ps1')
$dataDir = Join-Path $env:LOCALAPPDATA 'OmpDesktop'
$realHostFile = Join-Path $dataDir 'host.json'
$uninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\OMP Desktop'
$backupDir = Join-Path $repo '.spike-tmp\gui-swap'
$prevGui = Join-Path $backupDir 'omp-desktop.prev.exe'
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
    # OMP_DESKTOP_BUILD_DIRTY for the GuiOnly build stamp (build-release.ps1 computes the same for Full).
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

    Write-Host ''
    Write-Host 'OMP Desktop update' -ForegroundColor Green
    $treeNote = if ($AllowDirty) { '(-AllowDirty)' } else { '(refused without -AllowDirty)' }
    Write-Host "  HEAD:      $head$(if ($dirtyFiles.Count) { " + uncommitted changes $treeNote" })"
    Write-Host "  installed: $(if ($installed) { $inst } else { "no ($inst)" })"
    Write-Host "  baseline:  $(if ($stamp) { $stamp.Detail } else { 'n/a' })"
    Write-Host "  mode:      $(if ($chosen -eq 'GuiOnly') { 'GuiOnly (hot swap)' } else { 'Full (install)' }) [-Mode $Mode]"
    Write-Host "  reason:    $reason"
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
        if (-not (Test-AppDepsCurrent $app)) { Write-Host "  > npm ci   (in $app; node_modules missing or not installed from the current package-lock.json)" }
        Write-Host "  > npm run tauri -- build --no-bundle -- --locked   (in $app; build stamp $headShort dirty=$guiDirty)"
        Write-Host "  Stop-Process -Force: omp-desktop processes running $instGui"
        Write-Host "  Copy $instGui -> $prevGui (+ omp-desktop.<yyyyMMdd-HHmmss>-$headShort.exe)"
        Write-Host "  Copy $newGui -> $instGui"
        Write-Host "  Start-Process $instGui; watch 15 s (GUI stays up, else roll back; host pid unchanged)"
    } else {
        $rustc = Get-Command rustc -ErrorAction SilentlyContinue
        if (-not $rustc) {
            $cargoBin = if ($env:CARGO_HOME) { Join-Path $env:CARGO_HOME 'bin' } else { Join-Path $env:USERPROFILE '.cargo\bin' }
            $rustc = Get-Command (Join-Path $cargoBin 'rustc.exe') -ErrorAction SilentlyContinue
        }
        if (-not $rustc) { throw 'rustc not found (install Rust via rustup: https://rustup.rs)' }
        $triple = (& $rustc -vV | Select-String -Pattern '^host: (.+)$').Matches[0].Groups[1].Value.Trim()
        if (-not $triple) { throw 'cannot determine the rustc host target triple' }
        $arch = switch -Wildcard ($triple) {
            'x86_64-*' { 'x64' }
            'aarch64-*' { 'arm64' }
            'i686-*' { 'x86' }
            default { throw "unsupported NSIS target triple: $triple" }
        }
        $version = (Get-Content -Raw (Join-Path $app 'src-tauri\tauri.conf.json') | ConvertFrom-Json).version
        $installer = Join-Path $repo "target\release\bundle\nsis\OMP Desktop_${version}_${arch}-setup.exe"
        Write-Host 'Plan (GUI-started sessions are saved and restored by the new host):' -ForegroundColor Green
        Write-Host "  > pwsh -NoProfile -File $(Join-Path $PSScriptRoot 'build-release.ps1')"
        Write-Host "  > `"$newHost`" $($quitArgs -join ' ')"
        Write-Host "  > `"$installer`" /S /R"
        Write-Host "  wait <= 60 s for the new host; `"$instHost`" --version must report commit=$head"
    }
    if ($WhatIfPreference) {
        Write-Host ''
        if ($refuseDirty) {
            Exit-Update 'WhatIf: a real run stops at the dirty working tree (commit or stash it, or pass -AllowDirty). Nothing was built, stopped or changed.'
        }
        Write-Host 'WhatIf: nothing was built, stopped or changed.'
        exit 0
    }

    if ($chosen -eq 'GuiOnly') {
        # 4. Build.
        if (-not $PSCmdlet.ShouldProcess($app, 'Build the GUI exe')) { Exit-Update 'cancelled; nothing changed' }
        Push-Location $app
        try {
            Sync-AppDeps $app
            # GUI build stamp (app/src-tauri/build.rs) for the Updates tab; build-release.ps1 exports the same for Full.
            $env:OMP_DESKTOP_BUILD_COMMIT = $head
            $env:OMP_DESKTOP_BUILD_DIRTY = $guiDirty
            # Arguments after the second `--` go to `cargo build`.
            Invoke-Checked npm @('run', 'tauri', '--', 'build', '--no-bundle', '--', '--locked')
        } finally {
            Pop-Location
        }
        if (-not (Test-Path -LiteralPath $newGui)) { throw "GUI exe not found at $newGui" }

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
        try {
            Copy-Item -LiteralPath $newGui -Destination $instGui -Force -Confirm:$false
        } catch {
            Write-Host "Copying the new GUI failed: $($_.Exception.Message)" -ForegroundColor Red
            Restore-PreviousGui
            exit 1
        }
        Write-Host "Starting $instGui"
        Start-Process -FilePath $instGui -WorkingDirectory $inst -Confirm:$false
        for ($i = 0; $i -lt 15; $i++) {
            Start-Sleep -Seconds 1
            if (-not @(Get-InstalledGui).Count) {
                Write-Host 'The new GUI exited. Rolling back.' -ForegroundColor Red
                Restore-PreviousGui
                exit 1
            }
            if ($hostBefore -and -not (Test-HostAlive $hostBefore)) {
                Exit-Update "host pid $hostBefore exited during the swap; its GUI-started sessions ended (cannot be undone). Check $dataDir\logs\host.log."
            }
        }
        if ($hostBefore) { Write-Host "host pid $hostBefore unchanged" }
        Write-Host "GUI hot-swapped to $headShort. Roll back: copy $prevGui over $instGui (GUI stopped)." -ForegroundColor Green
        exit 0
    }

    # 4. Build (Full).
    if (-not $PSCmdlet.ShouldProcess($repo, 'Build the host and the installer (scripts\build-release.ps1)')) {
        Exit-Update 'cancelled; nothing changed'
    }
    Invoke-Checked (Get-Process -Id $PID).Path @('-NoProfile', '-File', (Join-Path $PSScriptRoot 'build-release.ps1'))
    foreach ($file in $newHost, $installer) {
        if (-not (Test-Path -LiteralPath $file)) { throw "build output not found: $file" }
    }

    # 5. Restore quit with the NEW exe, so the idle wait and the restore request work against an older running host
    # too (one that predates restore replies without saving), then install.
    if (-not $PSCmdlet.ShouldProcess('the running OMP Desktop', 'Stop it (sessions saved for restore) and install')) {
        Exit-Update 'cancelled after the build; nothing was stopped or installed'
    }
    $oldHostPid = Get-HostPid
    if ($oldHostPid) { Test-InstalledHost $oldHostPid }
    $code = Invoke-Streamed $newHost $quitArgs
    if ($code -eq 3) {
        Write-Host "Sessions are still busy after $IdleTimeoutSec s. Nothing changed: the host keeps running and nothing was installed. Re-run later, or pass -IfBusy Quit to interrupt them." -ForegroundColor Yellow
        exit 3
    }
    if ($code -eq 4) {
        Write-Host "The running host could not save its sessions for restore (reason above; also $dataDir\logs\host.log). Nothing changed: the host and its sessions keep running and nothing was installed. Fix the cause and re-run, or run `"$installer`" and choose Continue to install without saving them (the sessions end)." -ForegroundColor Red
        exit 4
    }
    if ($code -ne 0) { Exit-Update "the restore quit failed (exit $code); nothing was installed" }

    # Not -Wait: that would also wait for the GUI the installer relaunches (docs/release-and-install.md).
    Write-Host "> `"$installer`" /S /R" -ForegroundColor Cyan
    $proc = Start-Process -FilePath $installer -ArgumentList '/S', '/R' -PassThru -Confirm:$false
    $null = $proc.Handle   # keeps ExitCode readable after the process exits
    $proc.WaitForExit()
    if ($proc.ExitCode -ne 0) {
        Exit-Update "the installer failed (exit $($proc.ExitCode)). OMP Desktop is stopped; its restore manifest is kept, so starting OMP Desktop (Start menu) restores the sessions."
    }

    $inst = Get-InstallDir
    $instHost = Join-Path $inst 'omp-desktop-host.exe'
    Write-Host 'Installed. Waiting up to 60 s for the new host...'
    $newPid = $null
    for ($i = 0; $i -lt 60 -and -not $newPid; $i++) {
        $current = Get-HostPid
        if ($current -and $current -ne $oldHostPid) { $newPid = $current } else { Start-Sleep -Seconds 1 }
    }
    if ($newPid) {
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
    exit 0
} catch {
    Write-Host "update.ps1: $($_.Exception.Message)" -ForegroundColor Red
    exit 1
} finally {
    if ($hostFileEnv) { [Environment]::SetEnvironmentVariable('OMP_DESKTOP_HOST_FILE', $hostFileEnv) }
}
