<#
.SYNOPSIS
  Builds the OMP Desktop per-user NSIS installer.

.DESCRIPTION
  1. cargo build --release of the host (omp-desktop-host.exe), stamped with this commit and whether the working tree
     is dirty (env OMP_DESKTOP_BUILD_COMMIT / OMP_DESKTOP_BUILD_DIRTY; shown by `omp-desktop-host --version`).
  2. Stages it as the Tauri sidecar app\src-tauri\binaries\omp-desktop-host-<target triple>.exe; the installer
     puts it next to omp-desktop.exe as omp-desktop-host.exe.
  3. tauri build --bundles nsis with app\src-tauri\tauri.release.conf.json merged in. That overlay adds the sidecar,
     the bridge resource ($INSTDIR\bridge\omp-desktop-bridge.ts) and the bundled x64 ConPTY from vendor\conpty
     ($INSTDIR\conpty.dll, $INSTDIR\OpenConsole.exe, $INSTDIR\conpty-LICENSE.txt, next to the host exe). It is
     release-only on purpose: in `tauri dev` and debug builds, tauri-build would otherwise copy the staged host over
     target\debug\omp-desktop-host.exe and a bridge snapshot next to it, shadowing the dev layout (cargo-built host,
     repo bridge\; omp-pty's build.rs puts the ConPTY in target\<profile>\).

  Output: target\release\bundle\nsis\OMP Desktop_<version>_<arch>-setup.exe (per user, %LOCALAPPDATA%\OMP Desktop).
#>
#Requires -Version 7.2
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Invoke-Checked {
    param([Parameter(Mandatory)][string]$Exe, [string[]]$Arguments = @())
    Write-Host "> $Exe $($Arguments -join ' ')" -ForegroundColor Cyan
    & $Exe @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Exe failed (exit $LASTEXITCODE)" }
}

$repo = Split-Path -Parent $PSScriptRoot
$app = Join-Path $repo 'app'
$tauriDir = Join-Path $app 'src-tauri'

if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) {
    $cargoBin = if ($env:CARGO_HOME) { Join-Path $env:CARGO_HOME 'bin' } else { Join-Path $env:USERPROFILE '.cargo\bin' }
    if (-not (Test-Path (Join-Path $cargoBin 'cargo.exe'))) { throw 'cargo not found (install Rust via rustup)' }
    $env:PATH = "$cargoBin;$env:PATH"
}

if (-not (Get-Command rustc -ErrorAction SilentlyContinue)) { throw 'rustc not found (install Rust via rustup: https://rustup.rs)' }
$triple = (& rustc -vV | Select-String -Pattern '^host: (.+)$').Matches[0].Groups[1].Value.Trim()
if (-not $triple) { throw 'cannot determine the rustc host target triple' }
$arch = switch -Wildcard ($triple) {
    'x86_64-*' { 'x64' }
    'aarch64-*' { 'arm64' }
    'i686-*' { 'x86' }
    default { throw "unsupported NSIS target triple: $triple" }
}
$version = (Get-Content -Raw (Join-Path $tauriDir 'tauri.conf.json') | ConvertFrom-Json).version

# Build stamp for `omp-desktop-host --version` and host.info (crates/omp-desktop-host/build.rs) and the GUI's Updates
# tab (app/src-tauri/build.rs): the commit, and whether the working tree (untracked files included) differs from it.
# Left unset when git fails: both then report unknown. Cleared first so a stamp from an earlier run in this shell cannot
# leak in.
Remove-Item Env:OMP_DESKTOP_BUILD_COMMIT, Env:OMP_DESKTOP_BUILD_DIRTY -ErrorAction SilentlyContinue
try {
    $commit = "$(git -C $repo rev-parse HEAD)".Trim()
    if ($LASTEXITCODE -eq 0 -and $commit -cmatch '^[0-9a-f]{40}$') {
        $status = @(git -C $repo --no-optional-locks status --porcelain)
        if ($LASTEXITCODE -eq 0) {
            $env:OMP_DESKTOP_BUILD_COMMIT = $commit
            $env:OMP_DESKTOP_BUILD_DIRTY = if ($status.Count) { '1' } else { '0' }
        }
    }
} catch {
    # git is not installed: no stamp.
}
if (Test-Path Env:OMP_DESKTOP_BUILD_COMMIT) {
    Write-Host "Build stamp: OMP_DESKTOP_BUILD_COMMIT=$env:OMP_DESKTOP_BUILD_COMMIT OMP_DESKTOP_BUILD_DIRTY=$env:OMP_DESKTOP_BUILD_DIRTY"
} else {
    Write-Host 'Build stamp: git failed, OMP_DESKTOP_BUILD_COMMIT/OMP_DESKTOP_BUILD_DIRTY unset (host reports unknown)' -ForegroundColor Yellow
}

Push-Location $repo
try {
    Invoke-Checked cargo @('build', '--release', '--locked', '-p', 'omp-desktop-host')
} finally {
    Pop-Location
}

$hostExe = Join-Path $repo 'target\release\omp-desktop-host.exe'
$binaries = Join-Path $tauriDir 'binaries'
New-Item -ItemType Directory -Force $binaries | Out-Null
$sidecar = Join-Path $binaries "omp-desktop-host-$triple.exe"
Copy-Item $hostExe $sidecar -Force
Write-Host "Staged sidecar $sidecar"

# The installer ships the vendored ConPTY next to the host (tauri.release.conf.json resources). It is x64 only: on
# another architecture the x64 conpty.dll cannot load into the host, which then uses the inbox conhost.
$conpty = Join-Path $repo 'vendor\conpty'
foreach ($name in 'conpty.dll', 'OpenConsole.exe', 'LICENSE') {
    if (-not (Test-Path -LiteralPath (Join-Path $conpty $name) -PathType Leaf)) { throw "vendored ConPTY file missing: vendor\conpty\$name" }
}
if ($arch -ne 'x64') {
    Write-Host "Bundled ConPTY (vendor\conpty) is x64; a $arch host falls back to the Windows inbox conhost" -ForegroundColor Yellow
}
Write-Host "Bundled ConPTY: $conpty (conpty.dll, OpenConsole.exe)"

Push-Location $app
try {
    if (-not (Test-Path (Join-Path $app 'node_modules\.bin\tauri.cmd'))) {
        Invoke-Checked npm @('ci')
    }
    # Arguments after `--` go to `cargo build`.
    Invoke-Checked npm @('run', 'tauri', '--', 'build', '--bundles', 'nsis',
        '--config', 'src-tauri/tauri.release.conf.json', '--', '--locked')
} finally {
    Pop-Location
}

$installer = Join-Path $repo "target\release\bundle\nsis\OMP Desktop_${version}_${arch}-setup.exe"
if (-not (Test-Path $installer)) { throw "installer not found at $installer" }
$item = Get-Item $installer
$hash = (Get-FileHash -Algorithm SHA256 $installer).Hash
Write-Host ''
Write-Host "Installer: $($item.FullName)" -ForegroundColor Green
Write-Host ("Size:      {0:N1} MB" -f ($item.Length / 1MB))
Write-Host "SHA256:    $hash"
Write-Host 'Silent per-user install: & $installer /S   (add /R to launch OMP Desktop afterwards)'
