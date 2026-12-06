<#
.SYNOPSIS
  Builds the OMP Desktop per-user NSIS installer, the release payload without the installer (-NoBundle), or with
  -GuiOnly just the release GUI exe.

.DESCRIPTION
  1. Stamps the build with this commit and whether the working tree is dirty (env OMP_DESKTOP_BUILD_COMMIT /
     OMP_DESKTOP_BUILD_DIRTY; shown by `omp-desktop-host --version` and the GUI's Updates tab), then `npm ci` in app\
     unless node_modules is current (scripts\app-deps.ps1), and scripts\sherpa-onnx-libs.ps1 (the verified
     speech-to-text static libraries the GUI links; a no-op once they are in place).
  2. Starts the frontend in the background: `tsc` (typecheck only, noEmit) and `vite build` (app\dist) run as two
     concurrent node processes with their output captured; together they are `npm run build`.
  3. Meanwhile, Full only: cargo build --release of the host (omp-desktop-host.exe), staged as the Tauri sidecar
     app\src-tauri\binaries\omp-desktop-host-<target triple>.exe (the installer puts it next to omp-desktop.exe as
     omp-desktop-host.exe), and the vendored ConPTY check. Then, both modes: cargo build --release of the GUI lib
     (omp_desktop_lib), which does not depend on app\dist.
  4. Once vite is done: the GUI exe cargo build -> target\release\omp-desktop.exe with app\dist embedded
     (`tauri::generate_context!()` in app\src-tauri\src\main.rs). Steps 3 and 4 together are the cargo call
     `tauri build --no-bundle` makes (`--bins --features tauri/custom-protocol --release`), run directly: the frontend
     is already built, and the CLI would add ~3.5 s (npm, config/metadata discovery, its npm package version lookup)
     without changing the compile. TAURI_CONFIG is cleared, so the GUI build script sees the same config in both
     modes.
  5. Full only, unless -NoBundle: tauri bundle --bundles nsis with app\src-tauri\tauri.release.conf.json merged in,
     which packages the exe from step 4 without compiling. That overlay adds the sidecar, the bridge resource
     ($INSTDIR\bridge\omp-desktop-bridge.ts) and the bundled x64 ConPTY from vendor\conpty ($INSTDIR\conpty.dll,
     $INSTDIR\OpenConsole.exe, $INSTDIR\conpty-LICENSE.txt, next to the host exe). It is release-only on purpose: in
     `tauri dev` and debug builds, tauri-build would otherwise copy the staged host over
     target\debug\omp-desktop-host.exe and a bridge snapshot next to it, shadowing the dev layout (cargo-built host,
     repo bridge\; omp-pty's build.rs puts the ConPTY in target\<profile>\).
  6. Waits for tsc. The script fails unless every step and both frontend processes succeeded, and kills a frontend
     process it started that is still running when it fails.

  Stage boundaries print as `[+<seconds since start>s] <stage>`.

  Output: target\release\bundle\nsis\OMP Desktop_<version>_<arch>-setup.exe (per user, %LOCALAPPDATA%\OMP Desktop);
  with -NoBundle the installer's payload sources only (target\release\omp-desktop.exe, the staged sidecar, the
  resources in place); with -GuiOnly only target\release\omp-desktop.exe.

.PARAMETER GuiOnly
  Build only the GUI exe (scripts\update.ps1's GUI-only hot swap): no host build, sidecar, ConPTY check or installer.

.PARAMETER NoBundle
  Full build without step 5 (no installer, no installer hash): scripts\update.ps1's same-layout Full swap copies the
  payload straight from the build outputs (scripts\install-swap.ps1 Get-ReleasePayload).
#>
#Requires -Version 7.2
[CmdletBinding()]
param(
    [switch]$WebOnly,
    [switch]$GuiOnly,
    [switch]$NoBundle
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$clock = [Diagnostics.Stopwatch]::StartNew()
if ($WebOnly -and ($GuiOnly -or $NoBundle)) { throw '-WebOnly cannot be combined with -GuiOnly or -NoBundle' }
if ($GuiOnly -and $NoBundle) { throw '-GuiOnly and -NoBundle cannot be combined (-GuiOnly never bundles)' }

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

# Starts `node <Arguments>` in app\ with stdout/stderr captured to files in $logDir.
function Start-Frontend {
    param([Parameter(Mandatory)][string]$Name, [Parameter(Mandatory)][string[]]$Arguments)
    $out = Join-Path $logDir "$Name.out.log"
    $err = Join-Path $logDir "$Name.err.log"
    Write-Host "> node $($Arguments -join ' ')   (background, $Name)" -ForegroundColor Cyan
    $proc = Start-Process -FilePath $node -ArgumentList $Arguments -WorkingDirectory $app -NoNewWindow -PassThru `
        -RedirectStandardOutput $out -RedirectStandardError $err
    $null = $proc.Handle   # keeps ExitCode readable after the process exits
    [pscustomobject]@{ Name = $Name; Process = $proc; Out = $out; Err = $err }
}

# Waits for a Start-Frontend process, prints its captured output, and throws when it failed.
function Wait-Frontend {
    param([Parameter(Mandatory)]$Job)
    $Job.Process.WaitForExit()
    $code = $Job.Process.ExitCode
    foreach ($file in $Job.Out, $Job.Err) {
        Get-Content -LiteralPath $file -ErrorAction SilentlyContinue | ForEach-Object { Write-Host "  [$($Job.Name)] $_" }
    }
    $seconds = ($Job.Process.ExitTime - $Job.Process.StartTime).TotalSeconds
    Write-Stage ('{0} done in {1:F2} s (exit {2})' -f $Job.Name, $seconds, $code)
    if ($code -ne 0) { throw "$($Job.Name) failed (exit $code)" }
}

$repo = Split-Path -Parent $PSScriptRoot
$app = Join-Path $repo 'app'
$tauriDir = Join-Path $app 'src-tauri'
. (Join-Path $PSScriptRoot 'app-deps.ps1')
Write-Stage "build-release.ps1 $(if ($WebOnly) { '-WebOnly' } elseif ($GuiOnly) { '-GuiOnly' } elseif ($NoBundle) { '(Full, -NoBundle)' } else { '(Full)' })"

if (-not $WebOnly) {
    if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) {
        $cargoBin = if ($env:CARGO_HOME) { Join-Path $env:CARGO_HOME 'bin' } else { Join-Path $env:USERPROFILE '.cargo\bin' }
        if (-not (Test-Path (Join-Path $cargoBin 'cargo.exe'))) { throw 'cargo not found (install Rust via rustup)' }
        $env:PATH = "$cargoBin;$env:PATH"
    }
    if (-not (Get-Command rustc -ErrorAction SilentlyContinue)) { throw 'rustc not found (install Rust via rustup: https://rustup.rs)' }
}
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { throw 'node not found (install Node.js 24+)' }

if (-not $WebOnly -and -not $GuiOnly) {
    $triple = (& rustc -vV | Select-String -Pattern '^host: (.+)$').Matches[0].Groups[1].Value.Trim()
    if (-not $triple) { throw 'cannot determine the rustc host target triple' }
    $arch = switch -Wildcard ($triple) {
        'x86_64-*' { 'x64' }
        'aarch64-*' { 'arm64' }
        'i686-*' { 'x86' }
        default { throw "unsupported NSIS target triple: $triple" }
    }
    $version = (Get-Content -Raw (Join-Path $tauriDir 'tauri.conf.json') | ConvertFrom-Json).version
}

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
# Incremental compilation of the workspace crates, for the cargo runs below (also those Tauri starts). The cargo here
# ignores `incremental` in [profile.release] and CARGO_PROFILE_RELEASE_INCREMENTAL; only CARGO_INCREMENTAL enables it.
$env:CARGO_INCREMENTAL = '1'

Push-Location $app
try {
    Sync-AppDeps $app
} finally {
    Pop-Location
}
Write-Stage 'app dependencies ready'
if (-not $WebOnly) {
    & (Join-Path $PSScriptRoot 'sherpa-onnx-libs.ps1')
    Write-Stage 'sherpa-onnx libraries ready'
}

$logDir = Join-Path ([IO.Path]::GetTempPath()) "omp-desktop-build-$PID"
New-Item -ItemType Directory -Force $logDir | Out-Null
$frontend = @()
try {
    # `npm run build` is `tsc && vite build`; tsc only typechecks (noEmit), so the two run side by side.
    $tsc = Start-Frontend 'tsc' @('node_modules/typescript/bin/tsc')
    $frontend += $tsc
    $vite = Start-Frontend 'vite' @('node_modules/vite/bin/vite.js', 'build')
    $frontend += $vite
    Write-Stage 'tsc and vite build started'

    if ($WebOnly) {
        Wait-Frontend $vite
        Wait-Frontend $tsc
    } else {
        # Rust, as two cargo calls: first everything that does not need app\dist (Full: the host exe; both modes: the GUI
        # lib, which does not embed app\dist because main.rs expands `tauri::generate_context!()`), while vite runs; then,
        # once app\dist is written, the GUI exe crate and its link. Every call names both packages and the same features,
        # so cargo resolves one feature set for all of them (as a plain workspace `cargo build` does; the host's manifest
        # makes that safe, docs/development.md#build-quirks) and the second call, and a later build in the other mode, find
        # the lib and dependencies fresh. For the GUI this is the cargo call `tauri build --no-bundle` makes (`--bins
        # --features tauri/custom-protocol --release`). tauri-build's build script still checks the tauri/tauri-build
        # features in app\src-tauri\Cargo.toml against tauri.conf.json and fails on a mismatch, but it ignores `tray-icon`
        # (the CLI adds that one): add it to Cargo.toml by hand if the config ever gets a tray icon. No --config overlay:
        # TAURI_CONFIG stays unset in both modes (a different value would rerun the GUI build script).
        Remove-Item Env:TAURI_CONFIG -ErrorAction SilentlyContinue
        $cargoBuild = if ($GuiOnly) {
            @('build', '--release', '--locked', '-p', 'omp-desktop-host', '-p', 'omp-desktop', '--features', 'tauri/custom-protocol')
        } else {
            @('build', '--release', '--locked', '-p', 'omp-desktop-host', '-p', 'omp-pty-holder', '-p', 'omp-desktop', '--features', 'tauri/custom-protocol')
        }
        $preDist = if ($GuiOnly) { @('--lib') } else { @('--bin', 'omp-desktop-host', '--bin', 'omp-pty-holder-v1', '--lib') }
        Write-Stage "cargo build: $(if ($GuiOnly) { 'GUI lib' } else { 'host + holder + GUI lib' })"
        Push-Location $repo
        try {
            Invoke-Checked cargo ($cargoBuild + $preDist)
        } finally {
            Pop-Location
        }
        Write-Stage 'pre-dist cargo build done'

        if (-not $GuiOnly) {
            $hostExe = Join-Path $repo 'target\release\omp-desktop-host.exe'
            $holderExe = Join-Path $repo 'target\release\omp-pty-holder-v1.exe'
            $binaries = Join-Path $tauriDir 'binaries'
            New-Item -ItemType Directory -Force $binaries | Out-Null
            $sidecar = Join-Path $binaries "omp-desktop-host-$triple.exe"
            $holderSidecar = Join-Path $binaries "omp-pty-holder-v1-$triple.exe"
            Copy-Item $hostExe $sidecar -Force
            Copy-Item $holderExe $holderSidecar -Force
            Write-Host "Staged sidecar $sidecar"
            Write-Host "Staged sidecar $holderSidecar"
            # The installer ships the vendored ConPTY next to the host (tauri.release.conf.json resources). It is x64 only:
            # on another architecture the x64 conpty.dll cannot load into the host, which then uses the inbox conhost.
            $conpty = Join-Path $repo 'vendor\conpty'
            foreach ($name in 'conpty.dll', 'OpenConsole.exe', 'LICENSE') {
                if (-not (Test-Path -LiteralPath (Join-Path $conpty $name) -PathType Leaf)) { throw "vendored ConPTY file missing: vendor\conpty\$name" }
            }
            if ($arch -ne 'x64') {
                Write-Host "Bundled ConPTY (vendor\conpty) is x64; a $arch host falls back to the Windows inbox conhost" -ForegroundColor Yellow
            }
            Write-Host "Bundled ConPTY: $conpty (conpty.dll, OpenConsole.exe)"
            Write-Stage 'sidecar staged'
        }

        Wait-Frontend $vite

        Write-Stage 'GUI cargo build'
        Push-Location $repo
        try {
            Invoke-Checked cargo ($cargoBuild + @('--bin', 'omp-desktop'))
        } finally {
            Pop-Location
        }
        Write-Stage 'GUI built'
        if (-not $GuiOnly -and -not $NoBundle) {
            Push-Location $app
            try {
                Write-Stage 'NSIS bundle (tauri bundle)'
                Invoke-Checked npm @('run', 'tauri', '--', 'bundle', '--bundles', 'nsis',
                    '--config', 'src-tauri/tauri.release.conf.json')
                Write-Stage 'bundled'
            } finally {
                Pop-Location
            }
        }

        Wait-Frontend $tsc
    }
} finally {
    foreach ($job in $frontend) {
        if (-not $job.Process.HasExited) {
            Write-Host "Stopping $($job.Name) (pid $($job.Process.Id))" -ForegroundColor Yellow
            try { $job.Process.Kill($true) } catch { }
        }
    }
    Remove-Item -LiteralPath $logDir -Recurse -Force -ErrorAction SilentlyContinue
}

if ($WebOnly) {
    $distIndex = Join-Path $app 'dist\index.html'
    if (-not (Test-Path -LiteralPath $distIndex -PathType Leaf)) { throw "frontend dist missing at $distIndex" }
    Write-Host ''
    Write-Host "Web dist: $(Join-Path $app 'dist')" -ForegroundColor Green
    Write-Stage 'done'
    return
}

if ($GuiOnly) {
    $gui = Join-Path $repo 'target\release\omp-desktop.exe'
    if (-not (Test-Path -LiteralPath $gui)) { throw "GUI exe not found at $gui" }
    Write-Host ''
    Write-Host "GUI exe: $gui" -ForegroundColor Green
    Write-Stage 'done'
    return
}

if ($NoBundle) {
    Write-Host ''
    Write-Host "GUI exe:  $(Join-Path $repo 'target\release\omp-desktop.exe')" -ForegroundColor Green
    Write-Host "Host exe: $hostExe (staged as $sidecar)" -ForegroundColor Green
    Write-Host 'No installer (-NoBundle).'
    Write-Stage 'done'
    return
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
Write-Stage 'done'
