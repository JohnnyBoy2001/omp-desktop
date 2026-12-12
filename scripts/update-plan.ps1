<#
.SYNOPSIS
  Shared library of scripts\update.ps1 and scripts\prepare-update.ps1: what an update of the installed app from this
  checkout would do, and the stage directory the applier (`omp-desktop-host --apply-update`) installs from.
  Dot-source it; it defines functions only (and dot-sources install-swap.ps1).

.DESCRIPTION
  Get-InstallDir           HKCU uninstall InstallLocation of "OMP Desktop", else %LOCALAPPDATA%\OMP Desktop.
  Get-HostStamp            `<host exe> --version` parsed into {Known, Commit, Dirty, Detail}.
  Get-HostPaths            the git pathspecs of scripts\host-paths.txt.
  Get-PackagingChange      installer-relevant differences between a baseline commit and the working tree.
  Get-UpdatePlan           mode (GuiOnly/Full) and Full variant (swap/installer) with their reasons.
  Get-InstallerPath        target\release\bundle\nsis\<installer>.exe for the working tree's version and the triple.
  Write-JsonFileAtomic     UTF-8 (no BOM) JSON via a temp file renamed over the target.
  Write-UpdateStage        builds <dataDir>\updates\stage from the build outputs (manifest, files, applier, installer).

  File formats: docs/protocol.md#update-stage-manifest, #update-prepare-status, #apply-lock.
#>

. (Join-Path $PSScriptRoot 'install-swap.ps1')

$script:UninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\OMP Desktop'
# Packaging the installer writes outside the payload files: any difference here since the installed host's commit
# needs the installer. tauri.conf.json counts only through the keys below (Get-PackagingChange); its other keys are
# compiled into the GUI exe, which the swap replaces anyway.
$script:InstallerPaths = @('app/src-tauri/tauri.release.conf.json', 'app/src-tauri/nsis')
$script:TauriConfPath = 'app/src-tauri/tauri.conf.json'
$script:InstallerConfKeys = @('productName', 'version', 'identifier', 'mainBinaryName', 'bundle')

# Read-only git in Repo. --no-optional-locks keeps `git status` from refreshing (rewriting) the index.
function Invoke-RepoGit {
    param([Parameter(Mandatory)][string]$Repo, [Parameter(Mandatory)][string[]]$GitArgs)
    & git -C $Repo --no-optional-locks @GitArgs
}

# Install dir from the uninstall key the installer writes (quoted), else the per-user default.
function Get-InstallDir {
    $item = Get-ItemProperty -LiteralPath $script:UninstallKey -Name InstallLocation -ErrorAction SilentlyContinue
    $dir = if ($item) { "$($item.InstallLocation)".Trim().Trim('"') } else { '' }
    if (-not $dir) { $dir = Join-Path $env:LOCALAPPDATA 'OMP Desktop' }
    $dir.TrimEnd('\')
}

# `<exe> --version` parsed into Known/Commit/Dirty/Detail. The helper mode is handled while parsing arguments, before
# the host resolves host.json, logs or takes its mutex, so it never touches a running host. A host built before it
# rejects the flag at that same point and exits 2. The pipe makes PowerShell wait for the GUI-subsystem exe.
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

# What the host, bridge and installer are built from (scripts\host-paths.txt, shared with the GUI's Updates tab).
function Get-HostPaths {
    $file = Join-Path $PSScriptRoot 'host-paths.txt'
    $paths = @(Get-Content -LiteralPath $file -ErrorAction SilentlyContinue | ForEach-Object { $_.Trim() } |
            Where-Object { $_ -and -not $_.StartsWith('#') })
    if (-not $paths.Count) { throw "$file is missing or lists no paths" }
    $paths
}

# `<gui exe> --version` parsed into Known/Commit/Dirty/Detail (mirrors Get-HostStamp).
function Get-GuiStamp {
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
        $stamp.Detail = "unknown: --version exit $code"
        return $stamp
    }
    if ($text -cmatch '^omp-desktop \S+ commit=([0-9a-f]{40}|unknown) dirty=(true|false|unknown)$') {
        $stamp.Commit = $Matches[1]
        $stamp.Dirty = $Matches[2]
        $stamp.Known = $Matches[1] -ne 'unknown'
        $stamp.Detail = "commit=$($Matches[1]) dirty=$($Matches[2])"
    } else {
        $stamp.Detail = "unknown: unrecognized --version output '$text'"
    }
    $stamp
}

# What the GUI's Rust binary is built from outside the frontend (scripts\gui-rust-paths.txt).
function Get-GuiRustPaths {
    $file = Join-Path $PSScriptRoot 'gui-rust-paths.txt'
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { return @('app/src-tauri', 'Cargo.toml', 'Cargo.lock') }
    $paths = @(Get-Content -LiteralPath $file -ErrorAction SilentlyContinue | ForEach-Object { $_.Trim() } |
            Where-Object { $_ -and -not $_.StartsWith('#') })
    if (-not $paths.Count) { return @('app/src-tauri', 'Cargo.toml', 'Cargo.lock') }
    $paths
}

# Installer-relevant differences between Baseline (a commit in Repo) and Repo's working tree, as descriptions: any
# tracked or untracked difference under tauri.release.conf.json and nsis\, and a change of one of tauri.conf.json's
# productName, version, identifier, mainBinaryName or bundle (its parsed JSON in the commit vs the working tree).
# Empty = the installer would write nothing the payload swap does not.
function Get-PackagingChange {
    param([Parameter(Mandatory)][string]$Repo, [Parameter(Mandatory)][string]$Baseline)
    $short = $Baseline.Substring(0, 7)
    $changes = [Collections.Generic.List[string]]::new()
    $tracked = @(Invoke-RepoGit $Repo (@('diff', '--name-only', $Baseline, '--') + $script:InstallerPaths))
    if ($LASTEXITCODE -ne 0) { throw "git diff failed (exit $LASTEXITCODE)" }
    $untracked = @(Invoke-RepoGit $Repo (@('ls-files', '--others', '--exclude-standard', '--') + $script:InstallerPaths))
    if ($LASTEXITCODE -ne 0) { throw "git ls-files failed (exit $LASTEXITCODE)" }
    $tracked | ForEach-Object { $changes.Add("$_") }
    $untracked | ForEach-Object { $changes.Add("$_ (untracked)") }

    # git prints the blob in UTF-8; decode it as such so non-ASCII values compare equal.
    $encoding = [Console]::OutputEncoding
    try {
        [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
        $oldText = (@(Invoke-RepoGit $Repo @('show', "${Baseline}:$($script:TauriConfPath)") 2>$null) -join "`n")
        $showCode = $LASTEXITCODE
    } finally {
        [Console]::OutputEncoding = $encoding
    }
    if ($showCode -ne 0) {
        $changes.Add("$($script:TauriConfPath) (not in $short)")
        return , $changes.ToArray()
    }
    $old = $oldText | ConvertFrom-Json
    $new = Get-Content -Raw -LiteralPath (Join-Path $Repo $script:TauriConfPath) | ConvertFrom-Json
    foreach ($key in $script:InstallerConfKeys) {
        $a = $old.PSObject.Properties[$key]?.Value | ConvertTo-Json -Depth 64 -Compress
        $b = $new.PSObject.Properties[$key]?.Value | ConvertTo-Json -Depth 64 -Compress
        if ($a -cne $b) { $changes.Add("$($script:TauriConfPath) $key") }
    }
    , $changes.ToArray()
}

# The update plan for Repo's working tree against the app installed in InstallDir:
#   GuiOnly needs a known, clean (dirty=false) installed host commit that exists in Repo, no tracked or untracked
#   difference between it and the working tree under scripts\host-paths.txt, and the installed GUI. Else Full.
#   Full: swap needs that clean baseline, no Get-PackagingChange, every payload destination already installed, the
#   HKCU uninstall entry (unless -NoUninstallKeyCheck, for a TEST ONLY install dir) and no -UseInstaller. Else installer.
# Mode: Auto picks GuiOnly when eligible. An ineligible explicit GuiOnly comes back with Mode GuiOnly and
# Eligible $false: the caller refuses it. HostExeSha256 is the installed host's hash, taken with its stamp (the stage
# baseline; Write-UpdateStage refuses a host that changed since). Throws on git failures.
function Get-UpdatePlan {
    param(
        [Parameter(Mandatory)][string]$Repo,
        [Parameter(Mandatory)][string]$InstallDir,
        [ValidateSet('Auto', 'WebOnly', 'GuiOnly', 'Full')][string]$Mode = 'Auto',
        [switch]$UseInstaller,
        [switch]$NoUninstallKeyCheck
    )
    $hostPaths = Get-HostPaths
    $guiRustPaths = Get-GuiRustPaths
    $head = "$(Invoke-RepoGit $Repo @('rev-parse', 'HEAD'))".Trim()
    if ($LASTEXITCODE -ne 0 -or $head -cnotmatch '^[0-9a-f]{40}$') { throw "git rev-parse HEAD failed in $Repo" }
    $dirtyFiles = @(Invoke-RepoGit $Repo @('status', '--porcelain'))
    if ($LASTEXITCODE -ne 0) { throw "git status failed in $Repo" }

    $instHost = Join-Path $InstallDir 'omp-desktop-host.exe'
    $instGui = Join-Path $InstallDir 'omp-desktop.exe'
    $installed = Test-Path -LiteralPath $instHost -PathType Leaf
    $stamp = if ($installed) { Get-HostStamp $instHost } else { $null }
    $hostExeSha256 = if ($installed) { (Get-FileHash -Algorithm SHA256 -LiteralPath $instHost).Hash.ToLowerInvariant() } else { $null }

    $eligible = $false
    $baseline = $null        # the installed host's commit, when it exists in Repo
    $untracked = @()
    if (-not $installed) {
        $reason = "not installed ($instHost is missing)"
    } elseif (-not $stamp.Known) {
        $reason = "the installed host's commit is unknown"
    } else {
        & git -C $Repo cat-file -e "$($stamp.Commit)^{commit}" 2>$null
        if ($LASTEXITCODE -ne 0) {
            $reason = "the installed host's commit $($stamp.Commit) is not in this repository"
        } else {
            $baseline = $stamp.Commit
            Invoke-RepoGit $Repo (@('diff', '--quiet', $baseline, '--') + $hostPaths)
            $diffCode = $LASTEXITCODE
            if ($diffCode -gt 1) { throw "git diff failed (exit $diffCode)" }
            $untracked = @(Invoke-RepoGit $Repo (@('ls-files', '--others', '--exclude-standard', '--') + $hostPaths))
            if ($LASTEXITCODE -ne 0) { throw 'git ls-files failed' }
            $since = "the installed host's commit $($baseline.Substring(0, 7))"
            if ($stamp.Dirty -ne 'false') {
                $reason = "the installed host was built from a dirty tree (dirty=$($stamp.Dirty))"
            } elseif ($diffCode -eq 1 -or $untracked.Count) {
                $reason = "host, bridge or packaging files changed since $since"
            } elseif (-not (Test-Path -LiteralPath $instGui -PathType Leaf)) {
                $reason = "the installed GUI ($instGui) is missing"
            } else {
                $eligible = $true
                $reason = "no host, bridge or packaging changes since $since"
            }
        }
    }
    $guiStamp = if (Test-Path -LiteralPath $instGui -PathType Leaf) { Get-GuiStamp $instGui } else { $null }
    $guiBaseline = $null
    $webEligible = $false
    $webReason = $reason
    if ($eligible) {
        if (-not $guiStamp -or -not $guiStamp.Known) {
            $webReason = 'the installed GUI commit is unknown'
        } elseif ($guiStamp.Dirty -ne 'false') {
            $webReason = "the installed GUI was built from a dirty tree (dirty=$($guiStamp.Dirty))"
        } else {
            & git -C $Repo cat-file -e "$($guiStamp.Commit)^{commit}" 2>$null
            if ($LASTEXITCODE -ne 0) {
                $webReason = "the installed GUI's commit $($guiStamp.Commit) is not in this repository"
            } else {
                $guiBaseline = $guiStamp.Commit
                Invoke-RepoGit $Repo (@('diff', '--quiet', $guiBaseline, '--') + $guiRustPaths)
                $guiDiffCode = $LASTEXITCODE
                if ($guiDiffCode -gt 1) { throw "git diff (gui-rust) failed (exit $guiDiffCode)" }
                $guiUntracked = @(Invoke-RepoGit $Repo (@('ls-files', '--others', '--exclude-standard', '--') + $guiRustPaths))
                if ($LASTEXITCODE -ne 0) { throw 'git ls-files (gui-rust) failed' }
                $sinceGui = "the installed GUI's commit $($guiBaseline.Substring(0, 7))"
                if ($guiDiffCode -eq 1 -or $guiUntracked.Count) {
                    $webReason = "GUI Rust files changed since $sinceGui"
                } else {
                    $webEligible = $true
                    $webReason = "no host, bridge, packaging or GUI Rust changes since $sinceGui"
                }
            }
        }
    }
    $chosen = switch ($Mode) {
        'Auto' { if ($webEligible) { 'WebOnly' } elseif ($eligible) { 'GuiOnly' } else { 'Full' } }
        default { $Mode }
    }
    if ($chosen -eq 'WebOnly') { $reason = $webReason }

    $via = $null
    $viaReason = $null
    $triple = $null
    $payload = @()
    $packagingChanges = @()
    if ($chosen -eq 'Full') {
        $triple = Get-RustHostTriple
        $payload = Get-ReleasePayload -Repo $Repo -Triple $triple -NoSourceCheck
        $via = 'installer'
        if ($UseInstaller) {
            $viaReason = '-UseInstaller'
        } elseif (-not $baseline) {
            $viaReason = "the installed host's commit is unknown or not in this repository"
        } elseif ($stamp.Dirty -ne 'false') {
            $viaReason = "the installed host was built from a dirty tree (dirty=$($stamp.Dirty)), so its packaging is not known from its commit"
        } elseif (-not $NoUninstallKeyCheck -and -not (Test-Path -LiteralPath $script:UninstallKey)) {
            $viaReason = "no uninstall entry ($($script:UninstallKey)): not installed by the installer"
        } else {
            $packagingChanges = Get-PackagingChange -Repo $Repo -Baseline $baseline
            $missingDest = @($payload | Where-Object { -not (Test-Path -LiteralPath (Join-Path $InstallDir $_.Dest) -PathType Leaf) })
            if ($packagingChanges.Count) {
                $viaReason = "packaging changed since $($baseline.Substring(0, 7)): $($packagingChanges -join ', ')"
            } elseif ($missingDest.Count) {
                $viaReason = "payload file(s) not installed yet: $($missingDest.Dest -join ', ')"
            } else {
                $via = 'swap'
                $viaReason = "same layout: no packaging changes since $($baseline.Substring(0, 7)) and all $($payload.Count) payload files installed"
            }
        }
    }

    [pscustomobject]@{
        Repo = $Repo
        Head = $head
        DirtyFiles = $dirtyFiles
        TreeDirty = [bool]$dirtyFiles.Count
        InstallDir = $InstallDir
        InstHost = $instHost
        InstGui = $instGui
        Installed = $installed
        Stamp = $stamp
        HostExeSha256 = $hostExeSha256
        Baseline = $baseline
        GuiStamp = $guiStamp
        GuiBaseline = $guiBaseline
        HostPaths = $hostPaths
        GuiRustPaths = $guiRustPaths
        Untracked = $untracked
        Eligible = $eligible
        WebEligible = $webEligible
        WebReason = $webReason
        Reason = $reason
        RequestedMode = $Mode
        Mode = $chosen
        Via = $via
        ViaReason = $viaReason
        Triple = $triple
        Payload = $payload
        PackagingChanges = $packagingChanges
    }
}

# The installer build-release.ps1 writes for Repo's working tree (version from tauri.conf.json, arch from Triple).
function Get-InstallerPath {
    param([Parameter(Mandatory)][string]$Repo, [Parameter(Mandatory)][string]$Triple)
    $arch = switch -Wildcard ($Triple) {
        'x86_64-*' { 'x64' }
        'aarch64-*' { 'arm64' }
        'i686-*' { 'x86' }
        default { throw "unsupported NSIS target triple: $Triple" }
    }
    $version = (Get-Content -Raw -LiteralPath (Join-Path $Repo $script:TauriConfPath) | ConvertFrom-Json).version
    Join-Path $Repo "target\release\bundle\nsis\OMP Desktop_${version}_${arch}-setup.exe"
}

# Writes Value as JSON (UTF-8, no BOM) to <Path>.tmp-<pid>, then renames it over Path.
function Write-JsonFileAtomic {
    param([Parameter(Mandatory)][string]$Path, [Parameter(Mandatory)]$Value)
    $dir = Split-Path -Parent $Path
    if ($dir) { $null = New-Item -ItemType Directory -Force -Path $dir -Confirm:$false }
    $tmp = "$Path.tmp-$PID"
    [IO.File]::WriteAllText($tmp, ($Value | ConvertTo-Json -Depth 16), [Text.UTF8Encoding]::new($false))
    [IO.File]::Move($tmp, $Path, $true)
}

# Opens <UpdatesDir>\apply.lock exclusively and returns the handle, so no applier can start while the caller holds it
# (a few milliseconds around the stage rename; the applier retries its open for about 1 s). The applier keeps the file
# open while it runs and deletes it on exit: it is held when it exists and an open with FileShare.None fails with a
# sharing violation; an unheld leftover file counts as free. Opened with DeleteOnClose, so this hold leaves no file.
# Throws when an applier holds it (docs/protocol.md#apply-lock).
function Lock-ApplyLock {
    param([Parameter(Mandatory)][string]$UpdatesDir)
    $path = Join-Path $UpdatesDir 'apply.lock'
    try {
        [IO.FileStream]::new($path, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None, 1,
            [IO.FileOptions]::DeleteOnClose)
    } catch [IO.IOException] {
        if (($_.Exception.HResult -band 0xFFFF) -ne 32) { throw }
        throw "an update is being applied ($path is held); the stage is not replaced while it runs"
    }
}

# True when the pid suffix of a stage.tmp-<pid> / stage.old-<pid> name is this process or not running.
function Test-StaleStageDir {
    param([Parameter(Mandatory)][string]$Name)
    if ($Name -notmatch '-(\d+)$') { return $false }
    $owner = [int]$Matches[1]
    $owner -eq $PID -or -not (Get-Process -Id $owner -ErrorAction SilentlyContinue)
}

# Runs `<Exe> --version` once and waits for it (TimeoutSec at most, then kills its process tree). The point is the
# side effect: Defender scans an exe on its first execution (measured: 3.8 s inside CreateProcess for the 39 MB GUI,
# 1.5-2.4 s for the host) and caches the verdict for that file, which a rename keeps and a copy loses. Running each
# staged exe here moves that scan out of the apply, whose rename-based swap keeps the warm files. Both the host and
# the GUI exit right after printing their --version. Returns {Exe, Seconds, ExitCode ($null on timeout), TimedOut,
# Error}; never throws.
function Invoke-WarmExe {
    param([Parameter(Mandatory)][string]$Exe, [int]$TimeoutSec = 10)
    $result = [pscustomobject]@{ Exe = $Exe; Seconds = $null; ExitCode = $null; TimedOut = $false; Error = $null }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    try {
        $psi = [Diagnostics.ProcessStartInfo]::new($Exe)
        $psi.ArgumentList.Add('--version')
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $psi.WorkingDirectory = Split-Path -Parent $Exe
        $proc = [Diagnostics.Process]::Start($psi)
        try {
            # Drained in the background so a chatty child cannot block on a full pipe.
            $null = $proc.StandardOutput.ReadToEndAsync()
            $null = $proc.StandardError.ReadToEndAsync()
            if ($proc.WaitForExit($TimeoutSec * 1000)) {
                $result.ExitCode = $proc.ExitCode
            } else {
                $result.TimedOut = $true
                try { $proc.Kill($true) } catch { }
                $null = $proc.WaitForExit(5000)
            }
        } finally {
            $proc.Dispose()
        }
    } catch {
        $result.Error = $_.Exception.Message
    }
    $result.Seconds = [math]::Round($clock.Elapsed.TotalSeconds, 2)
    $result
}

# Warms (Invoke-WarmExe) the stage's executables: the applier, then files\omp-desktop-host.exe and
# files\omp-desktop.exe when staged. Returns the results.
function Invoke-StageWarmUp {
    param([Parameter(Mandatory)][string]$StageDir)
    $results = foreach ($rel in 'applier\omp-desktop-host.exe', 'files\omp-desktop-host.exe', 'files\omp-desktop.exe') {
        $exe = Join-Path $StageDir $rel
        if (Test-Path -LiteralPath $exe -PathType Leaf) { Invoke-WarmExe $exe }
    }
    , @($results)
}

# One log line per Invoke-StageWarmUp result: `warmed <path>: <s> s (exit N)`, or a warning text on timeout/failure
# (a warm-up never fails the stage). Ok = $false marks the warnings.
function Format-WarmResult {
    param([Parameter(Mandatory)]$Result)
    $name = $Result.Exe
    if ($Result.Error) { return [pscustomobject]@{ Ok = $false; Text = "warm-up of $name failed: $($Result.Error)" } }
    if ($Result.TimedOut) { return [pscustomobject]@{ Ok = $false; Text = "warm-up of $name did not exit within its timeout (killed after $($Result.Seconds) s)" } }
    $text = "warmed ${name}: $($Result.Seconds) s (exit $($Result.ExitCode))"
    [pscustomobject]@{ Ok = $Result.ExitCode -eq 0; Text = $text }
}

# Builds <DataDir>\updates\stage for Plan (Get-UpdatePlan) from Plan.Repo's build outputs
# (docs/protocol.md#update-stage-manifest):
#   files\<dest>   GuiOnly: omp-desktop.exe; Full via swap: the Get-ReleasePayload files; via installer: none.
#   applier\omp-desktop-host.exe   Full: the new host; GuiOnly: a copy of the installed host.
#   installer\<setup>.exe          via installer only.
#   manifest.json                  sizes and SHA-256 of the copied files, baseline = the installed host's stamp and hash.
# Everything is written to updates\stage.tmp-<pid> first, then, holding apply.lock (refused while an applier holds it),
# the old stage is renamed aside, the new one renamed into place and the old one deleted. Then each staged exe is run
# once (Invoke-StageWarmUp: Defender's first-execution scan happens now, not during the apply); a failed warm-up is
# only reported. Leftover stage.tmp-* / stage.old-* dirs of processes that are gone are deleted first.
# Returns {StageDir, Manifest, Warm}.
function Write-UpdateStage {
    param(
        [Parameter(Mandatory)][string]$DataDir,
        [Parameter(Mandatory)]$Plan,
        [AllowNull()][string]$Checkout
    )
    if ($Plan.Mode -eq 'WebOnly' -and -not $Plan.WebEligible) { throw "WebOnly is not eligible: $($Plan.WebReason)" }
    if ($Plan.Mode -eq 'GuiOnly' -and -not $Plan.Eligible) { throw "GuiOnly is not eligible: $($Plan.Reason)" }
    $repo = $Plan.Repo
    $updatesDir = Join-Path $DataDir 'updates'
    $stageDir = Join-Path $updatesDir 'stage'
    $null = New-Item -ItemType Directory -Force -Path $updatesDir -Confirm:$false
    foreach ($leftover in @(Get-ChildItem -LiteralPath $updatesDir -Directory -ErrorAction SilentlyContinue |
                Where-Object { $_.Name -match '^stage\.(tmp|old)-\d+$' -and (Test-StaleStageDir $_.Name) })) {
        Remove-Item -LiteralPath $leftover.FullName -Recurse -Force -ErrorAction SilentlyContinue -Confirm:$false
    }

    # What goes into files\ (none for an installer-only stage), the applier and the installer.
    $isWebOnly = $Plan.Mode -eq 'WebOnly'
    # What goes into files\ (none for WebOnly or installer-only stages), the applier and the installer.
    $files = @(switch ($Plan.Mode) {
            'WebOnly' { }
            'GuiOnly' { [pscustomobject]@{ Source = (Join-Path $repo 'target\release\omp-desktop.exe'); Dest = 'omp-desktop.exe' } }
            default { if ($Plan.Via -eq 'swap') { Get-ReleasePayload -Repo $repo -Triple $Plan.Triple | ForEach-Object { $_ } } }   # unroll its one array object
        })
    $applierSource = if ($isWebOnly) { $null } elseif ($Plan.Mode -eq 'Full') { Join-Path $repo 'target\release\omp-desktop-host.exe' } else { $Plan.InstHost }
    $installerSource = if ($Plan.Via -eq 'installer') { Get-InstallerPath -Repo $repo -Triple $Plan.Triple } else { $null }
    foreach ($source in @($files | ForEach-Object { $_.Source }) + @($applierSource, $installerSource) | Where-Object { $_ }) {
        if (-not (Test-Path -LiteralPath $source -PathType Leaf)) { throw "stage source missing: $source" }
    }
    $distDir = Join-Path $repo 'app\dist'
    if ($isWebOnly -and -not (Test-Path -LiteralPath (Join-Path $distDir 'index.html') -PathType Leaf)) {
        throw "frontend dist missing: $distDir\index.html"
    }
    # The baseline is the installed host the plan saw; a different one now (an install during the build) would make
    # the manifest describe a mix of both.
    $hostNow = if (Test-Path -LiteralPath $Plan.InstHost -PathType Leaf) { (Get-FileHash -Algorithm SHA256 -LiteralPath $Plan.InstHost).Hash.ToLowerInvariant() } else { $null }
    if ($hostNow -ne $Plan.HostExeSha256) { throw "the installed app changed during the build ($($Plan.InstHost)); re-run" }

    $tmp = Join-Path $updatesDir "stage.tmp-$PID"
    if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Recurse -Force -Confirm:$false }
    try {
        $entries = @()
        $webManifestRel = $null
        $appVersion = $null
        $notesPath = Join-Path $repo 'release-notes.json'
        if (Test-Path -LiteralPath $notesPath -PathType Leaf) {
            try {
                $notes = Get-Content -LiteralPath $notesPath -Raw -Encoding utf8 | ConvertFrom-Json
                if ($notes.releases -and $notes.releases.Count -gt 0 -and $notes.releases[0].version) {
                    $appVersion = [string]$notes.releases[0].version
                }
            } catch {}
        }
        if ($isWebOnly) {
            $webStageDir = Join-Path $tmp 'web'
            $webDistDir = Join-Path $webStageDir 'dist'
            $null = New-Item -ItemType Directory -Force -Path $webDistDir -Confirm:$false
            $distFull = [IO.Path]::GetFullPath($distDir).TrimEnd('\')
            $webFiles = @(Get-ChildItem -LiteralPath $distFull -File -Recurse | Sort-Object FullName | ForEach-Object {
                    $rel = $_.FullName.Substring($distFull.Length + 1).Replace('\', '/')
                    $target = Join-Path $webDistDir ($rel.Replace('/', '\'))
                    $null = New-Item -ItemType Directory -Force -Path (Split-Path -Parent $target) -Confirm:$false
                    [IO.File]::Copy($_.FullName, $target, $true)
                    [ordered]@{
                        path = $rel
                        size = $_.Length
                        sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $target).Hash.ToLowerInvariant()
                    }
                })
            $webManifest = [ordered]@{
                version = 1
                commit = $Plan.Head
                files = $webFiles
            }
            if ($appVersion) { $webManifest.appVersion = $appVersion }
            Write-JsonFileAtomic -Path (Join-Path $webStageDir 'manifest.json') -Value $webManifest
            $webManifestRel = 'web\manifest.json'
        } else {
            $entries = @(foreach ($file in $files) {
                    $target = Join-Path $tmp "files\$($file.Dest)"
                    $null = New-Item -ItemType Directory -Force -Path (Split-Path -Parent $target) -Confirm:$false
                    [IO.File]::Copy($file.Source, $target, $true)
                    [ordered]@{
                        dest = $file.Dest
                        size = (Get-Item -LiteralPath $target).Length
                        sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $target).Hash.ToLowerInvariant()
                    }
                })
            $null = New-Item -ItemType Directory -Force -Path (Join-Path $tmp 'applier') -Confirm:$false
            [IO.File]::Copy($applierSource, (Join-Path $tmp 'applier\omp-desktop-host.exe'), $true)
        }
        $installerRel = $null
        if ($installerSource) {
            $installerRel = "installer\$(Split-Path -Leaf $installerSource)"
            $null = New-Item -ItemType Directory -Force -Path (Join-Path $tmp 'installer') -Confirm:$false
            [IO.File]::Copy($installerSource, (Join-Path $tmp $installerRel), $true)
        }

        $stamp = $Plan.Stamp
        $manifest = [ordered]@{
            version = 1
            commit = $Plan.Head
            appVersion = $appVersion
            dirty = $Plan.TreeDirty
            mode = $Plan.Mode
            via = $Plan.Via
            baseline = [ordered]@{
                commit = if ($stamp -and $stamp.Commit -cmatch '^[0-9a-f]{40}$') { $stamp.Commit } else { $null }
                dirty = if ($stamp -and $stamp.Dirty) { $stamp.Dirty } else { 'unknown' }
                hostExeSha256 = $Plan.HostExeSha256
                guiCommit = $Plan.GuiBaseline
            }
            installDir = [IO.Path]::GetFullPath($Plan.InstallDir).TrimEnd('\')
            files = @($entries)
            webManifest = $webManifestRel
            installer = $installerRel
            checkout = if ($Checkout) { $Checkout } else { $null }
            preparedAt = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
        }
        Write-JsonFileAtomic -Path (Join-Path $tmp 'manifest.json') -Value $manifest

        $lock = Lock-ApplyLock $updatesDir
        try {
            $old = $null
            if (Test-Path -LiteralPath $stageDir) {
                $old = Join-Path $updatesDir "stage.old-$PID"
                [IO.Directory]::Move($stageDir, $old)
            }
            try {
                [IO.Directory]::Move($tmp, $stageDir)
            } catch {
                if ($old) { [IO.Directory]::Move($old, $stageDir) }
                throw
            }
        } finally {
            $lock.Dispose()
        }
        if ($old) { Remove-Item -LiteralPath $old -Recurse -Force -ErrorAction SilentlyContinue -Confirm:$false }
    } finally {
        if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue -Confirm:$false }
    }
    $warm = if ($isWebOnly) { @() } else { Invoke-StageWarmUp -StageDir $stageDir }
    [pscustomobject]@{ StageDir = $stageDir; Manifest = $manifest; Warm = $warm }
}

# Activates a staged WebOnly bundle into <DataDir>\web\bundles\<commit> and writes <DataDir>\web\current.json.
function Install-WebBundleFromStage {
    param(
        [Parameter(Mandatory)][string]$DataDir,
        [Parameter(Mandatory)][string]$StageDir,
        [Parameter(Mandatory)][string]$Commit,
        [Parameter(Mandatory)][string]$BaseGuiCommit
    )
    $stageWeb = Join-Path $StageDir 'web'
    if (-not (Test-Path -LiteralPath (Join-Path $stageWeb 'manifest.json') -PathType Leaf)) {
        throw "staged web manifest missing in $stageWeb"
    }
    $webDir = Join-Path $DataDir 'web'
    $bundlesDir = Join-Path $webDir 'bundles'
    $null = New-Item -ItemType Directory -Force -Path $bundlesDir -Confirm:$false
    $dest = Join-Path $bundlesDir $Commit
    $tmp = Join-Path $bundlesDir "$Commit.tmp-$PID"
    if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Recurse -Force -Confirm:$false }
    Copy-Item -LiteralPath $stageWeb -Destination $tmp -Recurse -Force -Confirm:$false
    if (Test-Path -LiteralPath $dest) { Remove-Item -LiteralPath $dest -Recurse -Force -Confirm:$false }
    [IO.Directory]::Move($tmp, $dest)
    $stageManifest = Get-Content -LiteralPath (Join-Path $stageWeb 'manifest.json') -Raw -Encoding utf8 | ConvertFrom-Json
    $pointer = [ordered]@{
        version = 1
        commit = $Commit
        baseGuiCommit = $BaseGuiCommit
        activatedAt = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
    }
    if ($stageManifest.appVersion) { $pointer.appVersion = [string]$stageManifest.appVersion }
    Write-JsonFileAtomic -Path (Join-Path $webDir 'current.json') -Value $pointer
    $dest
}
