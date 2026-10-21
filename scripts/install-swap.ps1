<#
.SYNOPSIS
  Library for scripts\update.ps1's same-layout Full swap: replaces the installed app's files without the NSIS
  installer. Dot-source it; it defines functions only.

.DESCRIPTION
  Get-RustHostTriple       rustc's host target triple (rustc on PATH, else %CARGO_HOME%\bin).
  Get-ReleasePayload       the files the NSIS installer puts in the install dir, derived from the Tauri configs, each
                           as {Source, Dest} (Dest relative to the install dir).
  Stop-InstalledProcesses  waits for, then force-stops, processes whose executable is <InstallDir>\<image>.
  Invoke-PayloadSwap       backs up and replaces the payload's files; restores the backup on any failure.
#>

function Get-RustHostTriple {
    $rustc = Get-Command rustc -ErrorAction SilentlyContinue
    if (-not $rustc) {
        $cargoBin = if ($env:CARGO_HOME) { Join-Path $env:CARGO_HOME 'bin' } else { Join-Path $env:USERPROFILE '.cargo\bin' }
        $rustc = Get-Command (Join-Path $cargoBin 'rustc.exe') -ErrorAction SilentlyContinue
    }
    if (-not $rustc) { throw 'rustc not found (install Rust via rustup: https://rustup.rs)' }
    $match = & $rustc -vV | Select-String -Pattern '^host: (.+)$' | Select-Object -First 1
    $triple = if ($match) { $match.Matches[0].Groups[1].Value.Trim() } else { '' }
    if (-not $triple) { throw 'cannot determine the rustc host target triple' }
    $triple
}

# The payload of `tauri bundle --bundles nsis --config src-tauri/tauri.release.conf.json`, in the installer's File
# order: the main binary (tauri.conf.json mainBinaryName, from target\release), the release overlay's
# bundle.resources (source relative to app\src-tauri -> dest), then its bundle.externalBin sidecars
# (app\src-tauri\<path>-<triple>.exe -> <basename>.exe). Throws on a source that is missing unless -NoSourceCheck
# (planning before a build).
function Get-ReleasePayload {
    param(
        [Parameter(Mandatory)][string]$Repo,
        [string]$Triple,
        [switch]$NoSourceCheck
    )
    $tauriDir = Join-Path $Repo 'app\src-tauri'
    $base = Get-Content -Raw -LiteralPath (Join-Path $tauriDir 'tauri.conf.json') | ConvertFrom-Json
    $release = Get-Content -Raw -LiteralPath (Join-Path $tauriDir 'tauri.release.conf.json') | ConvertFrom-Json
    if (-not $Triple) { $Triple = Get-RustHostTriple }

    $mainName = "$($base.PSObject.Properties['mainBinaryName']?.Value)".Trim()
    if (-not $mainName) { throw 'tauri.conf.json has no mainBinaryName' }
    $entries = [Collections.Generic.List[object]]::new()
    $entries.Add([pscustomobject]@{
            Source = [IO.Path]::GetFullPath((Join-Path $Repo "target\release\$mainName.exe"))
            Dest = "$mainName.exe"
        })

    $bundle = $release.PSObject.Properties['bundle']?.Value
    $resources = if ($bundle) { $bundle.PSObject.Properties['resources']?.Value } else { $null }
    if ($null -ne $resources) {
        if ($resources -isnot [pscustomobject]) {
            throw 'tauri.release.conf.json bundle.resources must be a source -> destination map'
        }
        foreach ($prop in $resources.PSObject.Properties) {
            if ($prop.Name -match '[*?]') { throw "tauri.release.conf.json bundle.resources: glob '$($prop.Name)' is not supported" }
            $entries.Add([pscustomobject]@{
                    Source = [IO.Path]::GetFullPath((Join-Path $tauriDir $prop.Name))
                    Dest = "$($prop.Value)".Replace('/', '\').TrimStart('\')
                })
        }
    }
    $bins = if ($bundle) { $bundle.PSObject.Properties['externalBin']?.Value } else { $null }
    foreach ($bin in @($bins | Where-Object { $_ })) {
        $entries.Add([pscustomobject]@{
                Source = [IO.Path]::GetFullPath((Join-Path $tauriDir "$bin-$Triple.exe"))
                Dest = "$([IO.Path]::GetFileName("$bin".Replace('/', '\'))).exe"
            })
    }

    $dupes = @($entries | Group-Object { $_.Dest.ToLowerInvariant() } | Where-Object Count -GT 1)
    if ($dupes.Count) { throw "release payload has duplicate destinations: $($dupes.Name -join ', ')" }
    if (-not $NoSourceCheck) {
        $missing = @($entries | Where-Object { -not (Test-Path -LiteralPath $_.Source -PathType Leaf) })
        if ($missing.Count) { throw "release payload source missing: $($missing.Source -join ', ')" }
    }
    , $entries.ToArray()
}

# Processes whose executable is exactly <InstallDir>\<image> (full path, case-insensitive). Other copies of the same
# exe names (dev builds, other worktrees, test dirs) never match.
function Get-InstalledProcess {
    param([Parameter(Mandatory)][string]$InstallDir, [Parameter(Mandatory)][string[]]$Images)
    $paths = @($Images | ForEach-Object { [IO.Path]::GetFullPath((Join-Path $InstallDir $_)) })
    $names = @($Images | ForEach-Object { [IO.Path]::GetFileNameWithoutExtension($_) })
    Get-Process -Name $names -ErrorAction SilentlyContinue | Where-Object {
        $path = $null
        try { $path = $_.Path } catch { }
        $path -and ($paths -icontains [IO.Path]::GetFullPath($path))
    }
}

# Waits up to TimeoutSec for the install dir's processes to exit, then Stop-Process -Force on the rest and waits up to
# 5 s more. Throws when any is still running. Returns {Waited, Forced} (process descriptions).
function Stop-InstalledProcesses {
    param(
        [Parameter(Mandatory)][string]$InstallDir,
        [Parameter(Mandatory)][string[]]$Images,
        [ValidateRange(0, 3600)][int]$TimeoutSec = 10
    )
    $describe = { param($p) "$($p.ProcessName) pid $($p.Id)" }
    $initial = @(Get-InstalledProcess -InstallDir $InstallDir -Images $Images)
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $left = $initial
    while ($left.Count -and $clock.Elapsed.TotalSeconds -lt $TimeoutSec) {
        Start-Sleep -Milliseconds 100
        $left = @(Get-InstalledProcess -InstallDir $InstallDir -Images $Images)
    }
    $forced = @()
    if ($left.Count) {
        $forced = @($left | ForEach-Object { & $describe $_ })
        $left | Stop-Process -Force -ErrorAction SilentlyContinue -Confirm:$false
        $left | Wait-Process -Timeout 5 -ErrorAction SilentlyContinue
        $still = @(Get-InstalledProcess -InstallDir $InstallDir -Images $Images)
        if ($still.Count) {
            throw "still running from ${InstallDir} after Stop-Process -Force: $(@($still | ForEach-Object { & $describe $_ }) -join ', ')"
        }
    }
    [pscustomobject]@{
        Waited = @($initial | ForEach-Object { & $describe $_ })
        Forced = $forced
        Seconds = [math]::Round($clock.Elapsed.TotalSeconds, 2)
    }
}

# Replaces the payload's files in InstallDir.
#  1. Backup: BackupDir is emptied, then every existing dest is copied to BackupDir\<Dest>.
#  2. Stage: each source is copied next to its dest as <dest>.swap-new (creating missing dirs), so a full disk or an
#     unreadable source fails before anything is replaced.
#  3. Replace: each staged file is renamed over its dest (MoveFileEx REPLACE_EXISTING: the dest is either replaced
#     whole or left untouched, e.g. while another process has it open).
# Any failure removes the staged files, puts every already-replaced dest back from the backup (deleting dests that did
# not exist before) and throws naming the file that failed. Returns {Files, Bytes, Replaced, Created, BackupDir}.
function Invoke-PayloadSwap {
    param(
        [Parameter(Mandatory)][string]$InstallDir,
        [Parameter(Mandatory)][object[]]$Payload,
        [Parameter(Mandatory)][string]$BackupDir
    )
    $items = @($Payload | ForEach-Object {
            $dest = [IO.Path]::GetFullPath((Join-Path $InstallDir $_.Dest))
            [pscustomobject]@{
                Rel = $_.Dest
                Source = $_.Source
                Dest = $dest
                Staged = "$dest.swap-new"
                Backup = [IO.Path]::GetFullPath((Join-Path $BackupDir $_.Dest))
                Existed = Test-Path -LiteralPath $dest -PathType Leaf
                Done = $false
            }
        })

    # 1. Backup (nothing changed in the install dir yet).
    if (Test-Path -LiteralPath $BackupDir) { Remove-Item -LiteralPath $BackupDir -Recurse -Force -Confirm:$false }
    $null = New-Item -ItemType Directory -Force -Path $BackupDir -Confirm:$false
    foreach ($it in $items | Where-Object Existed) {
        try {
            $null = New-Item -ItemType Directory -Force -Path (Split-Path -Parent $it.Backup) -Confirm:$false
            [IO.File]::Copy($it.Dest, $it.Backup, $true)
        } catch {
            throw "backing up $($it.Rel) to $BackupDir failed: $($_.Exception.Message). Nothing was replaced."
        }
    }

    $step = 'staging'
    $current = $null
    try {
        # 2. Stage.
        foreach ($it in $items) {
            $current = $it
            $null = New-Item -ItemType Directory -Force -Path (Split-Path -Parent $it.Dest) -Confirm:$false
            [IO.File]::Copy($it.Source, $it.Staged, $true)
        }
        # 3. Replace.
        $step = 'replacing'
        foreach ($it in $items) {
            $current = $it
            [IO.File]::Move($it.Staged, $it.Dest, $true)
            $it.Done = $true
        }
    } catch {
        $cause = $_.Exception.Message
        $problems = [Collections.Generic.List[string]]::new()
        foreach ($it in $items) {
            if (Test-Path -LiteralPath $it.Staged) {
                try { [IO.File]::Delete($it.Staged) } catch { $problems.Add("remove $($it.Staged): $($_.Exception.Message)") }
            }
        }
        $restored = 0
        foreach ($it in $items | Where-Object Done) {
            try {
                if ($it.Existed) { [IO.File]::Copy($it.Backup, $it.Dest, $true) } else { [IO.File]::Delete($it.Dest) }
                $restored++
            } catch {
                $problems.Add("restore $($it.Rel): $($_.Exception.Message)")
            }
        }
        $rollback = if ($problems.Count) {
            "ROLLBACK INCOMPLETE ($restored file(s) restored from $BackupDir; failed: $($problems -join '; '))"
        } else {
            "rolled back: $restored replaced file(s) restored from $BackupDir; the install dir is as before"
        }
        throw "$step $($current.Rel) failed: $cause. $rollback."
    }
    [pscustomobject]@{
        Files = $items.Count
        Bytes = [long](($items | ForEach-Object { (Get-Item -LiteralPath $_.Dest).Length } | Measure-Object -Sum).Sum)
        Replaced = @($items | Where-Object Existed | ForEach-Object Rel)
        Created = @($items | Where-Object { -not $_.Existed } | ForEach-Object Rel)
        BackupDir = $BackupDir
    }
}
