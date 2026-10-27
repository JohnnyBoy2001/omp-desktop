<#
.SYNOPSIS
  Provides the sherpa-onnx native static libraries (speech-to-text) that the GUI links, verified by SHA-256.

.DESCRIPTION
  .cargo\config.toml points SHERPA_ONNX_LIB_DIR at target\sherpa-onnx\<archive>\lib, so the sherpa-onnx-sys build
  script links these files instead of downloading its own unverified copy. This script fills that folder:

  1. Nothing to do when the folder exists and its .verified file names the pinned archive hash.
  2. Otherwise downloads the pinned release archive (about 118 MB) into target\sherpa-onnx\, checks its size and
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
$marker = Join-Path $final '.verified'

if ((Test-Path -LiteralPath $marker -PathType Leaf) -and (Get-Content -Raw -LiteralPath $marker).Trim() -eq $sha256) {
    Write-Host "sherpa-onnx libraries: $final\lib (verified)"
    return
}

New-Item -ItemType Directory -Force $root | Out-Null
# Leftovers of interrupted runs (named .download-<pid>.tar.bz2 / .staging-<pid>) whose process is gone.
Get-ChildItem -LiteralPath $root -Force -Filter '.*' | Where-Object {
    $_.Name -match '^\.(download|staging)-(\d+)' -and -not (Get-Process -Id ([int]$Matches[2]) -ErrorAction SilentlyContinue)
} | Remove-Item -Recurse -Force

$archive = Join-Path $root ".download-$PID.tar.bz2"
$staging = Join-Path $root ".staging-$PID"
try {
    Write-Host "Downloading $url"
    $ProgressPreference = 'SilentlyContinue'
    $timeouts = @{}
    # pwsh 7.4+: a stalled connection or read fails instead of hanging (7.2/7.3 only have the whole-request -TimeoutSec).
    if ((Get-Command Invoke-WebRequest).Parameters.ContainsKey('OperationTimeoutSeconds')) {
        $timeouts = @{ ConnectionTimeoutSeconds = 30; OperationTimeoutSeconds = 60 }
    }
    Invoke-WebRequest -Uri $url -OutFile $archive -MaximumRetryCount 2 @timeouts
    $got = (Get-Item -LiteralPath $archive).Length
    if ($got -ne $size) { throw "sherpa-onnx archive: got $got bytes, expected $size ($url)" }
    $hash = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($hash -ne $sha256) { throw "sherpa-onnx archive: SHA-256 $hash, expected $sha256 ($url)" }

    New-Item -ItemType Directory -Force $staging | Out-Null
    # Windows' own bsdtar (bzip2 built in); a Git-for-Windows tar earlier on PATH may lack it.
    $tar = Join-Path $env:SystemRoot 'System32\tar.exe'
    & $tar -xjf $archive -C $staging
    if ($LASTEXITCODE -ne 0) { throw "tar failed (exit $LASTEXITCODE) unpacking $archive" }
    $unpacked = Join-Path $staging $name
    if (-not (Test-Path -LiteralPath (Join-Path $unpacked 'lib\sherpa-onnx-c-api.lib') -PathType Leaf)) {
        throw "sherpa-onnx archive does not contain $name\lib"
    }
    Set-Content -LiteralPath (Join-Path $unpacked '.verified') -Value $sha256 -NoNewline
    if (Test-Path -LiteralPath $final) { Remove-Item -LiteralPath $final -Recurse -Force }
    Move-Item -LiteralPath $unpacked -Destination $final
    Write-Host "sherpa-onnx libraries: $final\lib (installed, SHA-256 $sha256)"
} finally {
    Remove-Item -LiteralPath $archive, $staging -Recurse -Force -ErrorAction SilentlyContinue
}
