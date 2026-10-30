<#
.SYNOPSIS
  Provides the sherpa-onnx native static libraries (speech-to-text) that the GUI links, verified by SHA-256.

.DESCRIPTION
  .cargo\config.toml points SHERPA_ONNX_LIB_DIR at target\sherpa-onnx\<archive>\lib, so the sherpa-onnx-sys build
  script links these files instead of downloading its own unverified copy. This script fills that folder:

  1. Nothing to do when the folder exists and its .verified file names the pinned archive hash.
  2. A linked worktree (such as the GUI's update stage worktree) whose main working tree already has a verified copy
     gets that copy as hard links (a plain copy where linking fails), so it never downloads.
  3. Otherwise downloads the pinned release archive (about 118 MB) into target\sherpa-onnx\ with Windows' curl.exe
     (retried, aborted when it stays below 50 KB/s for 60 s, progress logged every 15 s), checks its size and
     SHA-256, unpacks it (Windows tar.exe) into a staging folder, writes the .verified marker, and renames the staging
     folder into place, so the folder only ever appears complete. The archive is deleted afterwards (the libraries
     take about 1 GB unpacked).

  Leftover download/staging files of runs whose process is gone are removed first. scripts\build-release.ps1 and
  `npm run tauri dev|build` (app\scripts\tauri.mjs) run this script; a plain `cargo build` / `cargo test` of the GUI
  crate needs it to have run once in this checkout (and again after `cargo clean`).

  The pinned version must match the sherpa-onnx crate version in app\src-tauri\Cargo.toml (the archive's library
  names are what that crate's build script links). x64 only.
#>
#Requires -Version 7.2
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$version = '2.0.1'
$name = "sherpa-onnx-v$version-win-x64-static-MT-Release-lib"
$url = "https://github.com/k2-fsa/sherpa-onnx/releases/download/v$version/$name.tar.bz2"
$sha256 = '23e7b986b197eda0bbc47ff3d7d5c87afd6ef2b9077214ba26b0f1ec52ef0e66'
$size = 122863596

$repo = Split-Path -Parent $PSScriptRoot
$root = Join-Path $repo 'target\sherpa-onnx'
$final = Join-Path $root $name

function Test-Verified([string]$dir) {
    $file = Join-Path $dir '.verified'
    (Test-Path -LiteralPath $file -PathType Leaf) -and (Get-Content -Raw -LiteralPath $file).Trim() -eq $sha256
}

if (Test-Verified $final) {
    Write-Host "sherpa-onnx libraries: $final\lib (verified)"
    return
}

# The main working tree of this repository (the parent of the git common dir), when this is a linked worktree.
$mainCopy = $null
$common = git -C $repo rev-parse --path-format=absolute --git-common-dir 2>$null
if ($LASTEXITCODE -eq 0 -and $common) {
    $main = Split-Path -Parent ([IO.Path]::GetFullPath($common.Trim()))
    $candidate = Join-Path $main "target\sherpa-onnx\$name"
    if ([IO.Path]::GetFullPath($candidate) -ne [IO.Path]::GetFullPath($final) -and (Test-Verified $candidate)) {
        $mainCopy = $candidate
    }
}

New-Item -ItemType Directory -Force $root | Out-Null
# Leftovers of interrupted runs (named .download-<pid>.tar.bz2 / .staging-<pid>) whose process is gone.
Get-ChildItem -LiteralPath $root -Force -Filter '.*' | Where-Object {
    $_.Name -match '^\.(download|staging)-(\d+)' -and -not (Get-Process -Id ([int]$Matches[2]) -ErrorAction SilentlyContinue)
} | Remove-Item -Recurse -Force

$archive = Join-Path $root ".download-$PID.tar.bz2"
$staging = Join-Path $root ".staging-$PID"
$clock = [Diagnostics.Stopwatch]::StartNew()
try {
    if ($mainCopy) {
        # The main tree's copy was verified when it was unpacked; its .verified marker comes along.
        Write-Host "Linking the verified copy in $mainCopy"
        $unpacked = Join-Path $staging $name
        $sourceRoot = [IO.Path]::GetFullPath($mainCopy)
        foreach ($item in Get-ChildItem -LiteralPath $sourceRoot -Recurse -Force -File) {
            $dest = Join-Path $unpacked $item.FullName.Substring($sourceRoot.Length + 1)
            New-Item -ItemType Directory -Force (Split-Path -Parent $dest) | Out-Null
            try {
                New-Item -ItemType HardLink -Path $dest -Target $item.FullName -ErrorAction Stop | Out-Null
            } catch {
                Copy-Item -LiteralPath $item.FullName -Destination $dest
            }
        }
    } else {
        Write-Host "Downloading $url"
        $curl = Join-Path $env:SystemRoot 'System32\curl.exe'
        $start = [Diagnostics.ProcessStartInfo]::new($curl)
        foreach ($arg in @('--fail', '--location', '--silent', '--show-error', '--retry', '5', '--retry-all-errors',
                '--connect-timeout', '30', '--speed-limit', '51200', '--speed-time', '60', '--output', $archive, $url)) {
            $start.ArgumentList.Add($arg)
        }
        $start.UseShellExecute = $false
        $download = [Diagnostics.Process]::Start($start)
        while (-not $download.WaitForExit(15000)) {
            $got = if (Test-Path -LiteralPath $archive) { (Get-Item -LiteralPath $archive).Length } else { 0 }
            Write-Host ("  downloaded {0:N1} of {1:N1} MB ({2:N0} s)" -f ($got / 1MB), ($size / 1MB), $clock.Elapsed.TotalSeconds)
        }
        $download.WaitForExit()
        if ($download.ExitCode -ne 0) { throw "curl.exe failed (exit $($download.ExitCode)) downloading $url" }
        $got = (Get-Item -LiteralPath $archive).Length
        if ($got -ne $size) { throw "sherpa-onnx archive: got $got bytes, expected $size ($url)" }
        $hash = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($hash -ne $sha256) { throw "sherpa-onnx archive: SHA-256 $hash, expected $sha256 ($url)" }
        Write-Host ("Downloaded and verified in {0:N0} s; unpacking" -f $clock.Elapsed.TotalSeconds)

        New-Item -ItemType Directory -Force $staging | Out-Null
        # Windows' own bsdtar (bzip2 built in); a Git-for-Windows tar earlier on PATH may lack it.
        $tar = Join-Path $env:SystemRoot 'System32\tar.exe'
        & $tar -xjf $archive -C $staging
        if ($LASTEXITCODE -ne 0) { throw "tar failed (exit $LASTEXITCODE) unpacking $archive" }
        $unpacked = Join-Path $staging $name
        Set-Content -LiteralPath (Join-Path $unpacked '.verified') -Value $sha256 -NoNewline
    }
    if (-not (Test-Path -LiteralPath (Join-Path $unpacked 'lib\sherpa-onnx-c-api.lib') -PathType Leaf)) {
        throw "sherpa-onnx libraries: $unpacked has no lib\sherpa-onnx-c-api.lib"
    }
    if (Test-Path -LiteralPath $final) { Remove-Item -LiteralPath $final -Recurse -Force }
    Move-Item -LiteralPath $unpacked -Destination $final
    Write-Host ("sherpa-onnx libraries: $final\lib (installed in {0:N0} s, SHA-256 $sha256)" -f $clock.Elapsed.TotalSeconds)
} finally {
    Remove-Item -LiteralPath $archive, $staging -Recurse -Force -ErrorAction SilentlyContinue
}
