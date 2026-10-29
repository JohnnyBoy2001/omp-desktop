<#
.SYNOPSIS
  Dev tool: measures how long `omp-desktop-host --apply-update` takes from launch until the new version is up and
  running, repeatedly, against an isolated install, test host and test GUI under .spike-tmp\. Never touches the real
  install, host, GUI or sessions.

.DESCRIPTION
  1. Builds the current tree twice with build-release.ps1's cargo invocations (host, then GUI with
     `--bins --features tauri/custom-protocol`, CARGO_INCREMENTAL=1, TAURI_CONFIG unset; `vite build` first when
     app\dist is missing or older than the frontend sources) in its own target dir target\measure-update-speed\
     (CARGO_TARGET_DIR: other builds in this checkout cannot race with or invalidate it): variant A stamped
     OMP_DESKTOP_BUILD_DIRTY=0, variant B stamped 1, both with commit = HEAD, so every apply installs exes that differ
     from the running ones. Each variant's payload (install-swap.ps1 Get-ReleasePayload sources, with the built host as
     the sidecar) is copied into
     <run>\builds\A|B\ in the repo-relative layout Write-UpdateStage reads. `--version` of both exes must show the
     variant's stamp, and the two variants' stamps must differ.
  2. Isolated environment in <repo>\.spike-tmp\update-speed-<yyyyMMdd-HHmmss>\: install\ (variant A laid out like
     the real install), data\host.json (OMP_DESKTOP_HOST_FILE), spawn\ (--test-spawn-dir), GUI instance `updspeed`.
     Starts the test host (`--background --test-only-own --test-spawn-dir`) and the test GUI from install\, waits for
     host.info guiConnects >= 1, then opens -Shells shell PTYs through the host WebSocket (client=activation, so the
     harness never counts as a GUI connection).
  3. Each run targets the variant that is not installed (GuiOnly: by the installed GUI's hash; Full: by the installed
     host's hash). Prepare (not measured): update-plan.ps1 Write-UpdateStage with the forced mode (Full via=swap),
     the TEST ONLY install dir and the installed host's stamp + SHA-256 as baseline, including its exe warm-up.
     Measured: launch `<stage>\applier\omp-desktop-host.exe --apply-update <stage> --expect-commit <HEAD>
     --expect-mode <mode> --install-dir <install> --host-arg --test-only-own --host-arg --test-spawn-dir
     --host-arg <spawn>` and stream its stdout.
     wallReadyMs = launch -> its `ready: GUI window visible and responding` line. The applier must then exit 0
     (GuiOnly: after its 5 s crash watch). status.json timings (readyMs, stopMs, swapMs, hostUpMs, guiConnectedMs) are
     recorded. Full: restoreMs = launch -> pty.list shows as many live shells as before the run (polled up to 10 s
     after ready; reported separately, not part of the limit).
  4. Verified after each run: installed files' SHA-256 equal the target variant's (GuiOnly: omp-desktop.exe; Full:
     every payload file); `--version` of the replaced exes shows the target stamp; GuiOnly: same host pid and the same
     live shell PTY ids; Full: new host pid, host.info commit/dirty of the target, the shells restored; exactly one
     GUI process from install\, with a visible, responding main window, and it is the GUI the applier started.
  5. Runs: -Runs GuiOnly runs, then -Runs Full runs (-Mode Both), so both modes alternate A/B. With an odd -Runs the
     GuiOnly series leaves the GUI on B, so the first Full run's GUI file is byte-identical (the applier logs it as
     unchanged).
  6. Writes <run>\results.json, prints a markdown table (one row per run) and per mode min/median/p90/max of
     wallReadyMs and readyMs. Exit 1 when any run fails verification or has wallReadyMs >= -LimitMs.
  7. Always (finally): `omp-desktop-host --quit` with the test env, kill every remaining process whose image is under
     the run dir, confirm data\host.json is gone, delete the run dir unless -Keep.

  Test GUI windows appear on the desktop while it runs. host.json contents are never printed.

.PARAMETER Runs
  Applies per mode (default 10).

.PARAMETER Mode
  GuiOnly, Full or Both (default).

.PARAMETER Shells
  Shell PTYs opened in the test host before the first run, so a Full restore has work (default 2).

.PARAMETER SkipBuild
  Reuse the builds of a kept earlier run (-Keep) instead of compiling: -BuildsFrom, else the newest
  .spike-tmp\update-speed-*\builds holding both variants. They are used in place (read-only).

.PARAMETER BuildsFrom
  With -SkipBuild: the builds dir (holding A\ and B\) to reuse.

.PARAMETER Keep
  Keep the run dir (builds, install, data with the apply logs, results.json).

.PARAMETER LimitMs
  A run fails when its wallReadyMs reaches this (default 5000).
#>
#Requires -Version 7.2
[CmdletBinding()]
param(
    [ValidateRange(1, 1000)][int]$Runs = 10,
    [ValidateSet('GuiOnly', 'Full', 'Both')][string]$Mode = 'Both',
    [ValidateRange(0, 32)][int]$Shells = 2,
    [switch]$SkipBuild,
    [string]$BuildsFrom,
    [switch]$Keep,
    [ValidateRange(1, 3600000)][int]$LimitMs = 5000
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$clock = [Diagnostics.Stopwatch]::StartNew()

$repo = Split-Path -Parent $PSScriptRoot
$app = Join-Path $repo 'app'
# The harness's own cargo target dir: builds of other agents/tools in this checkout's target\ neither race with nor
# invalidate it (the first build compiles every dependency once).
$TargetDir = Join-Path $repo 'target\measure-update-speed'
. (Join-Path $PSScriptRoot 'app-deps.ps1')
. (Join-Path $PSScriptRoot 'update-plan.ps1')

$Instance = 'updspeed'
$ReadyLine = 'ready: GUI window visible and responding'
$ApplierTimeoutMs = 120000
$RestoreGraceMs = 10000

function Write-Stage {
    param([Parameter(Mandatory)][string]$Text)
    Write-Host ('[+{0:F1}s] {1}' -f $clock.Elapsed.TotalSeconds, $Text) -ForegroundColor DarkCyan
}

function Invoke-Checked {
    param([Parameter(Mandatory)][string]$Exe, [string[]]$Arguments = @())
    Write-Host "> $Exe $($Arguments -join ' ')" -ForegroundColor Cyan
    & $Exe @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Exe failed (exit $LASTEXITCODE)" }
}

function Get-Sha256 {
    param([Parameter(Mandatory)][string]$Path)
    (Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash.ToLowerInvariant()
}

# `<exe> --version` of the host or the GUI: `<name> <version> commit=<sha|unknown> dirty=<true|false|unknown>`.
# The pipe makes PowerShell wait for the GUI-subsystem exes.
function Get-ExeStamp {
    param([Parameter(Mandatory)][string]$Exe)
    $lines = @(& $Exe --version 2>&1 | ForEach-Object { "$_" })
    $code = $LASTEXITCODE
    $text = ($lines -join "`n").Trim()
    if ($code -ne 0 -or $text -cnotmatch '^(omp-desktop(?:-host)?) (\S+) commit=(\S+) dirty=(\S+)$') {
        throw "$Exe --version: exit $code, output '$text'"
    }
    [pscustomobject]@{ Name = $Matches[1]; Version = $Matches[2]; Commit = $Matches[3]; Dirty = $Matches[4]; Text = $text }
}

# Polls Test (a scriptblock returning a truthy value when done) every PollMs until TimeoutMs; returns its value, or
# $null on timeout. Exceptions inside Test count as not done.
function Wait-Until {
    param([Parameter(Mandatory)][scriptblock]$Test, [Parameter(Mandatory)][int]$TimeoutMs, [int]$PollMs = 100)
    $sw = [Diagnostics.Stopwatch]::StartNew()
    while ($true) {
        $value = try { & $Test } catch { $null }
        if ($value) { return $value }
        if ($sw.ElapsedMilliseconds -ge $TimeoutMs) { return $null }
        Start-Sleep -Milliseconds $PollMs
    }
}

# ---- Host WebSocket (docs/protocol.md#connection-and-auth). The token stays in memory; never printed. ----------

function Invoke-HostRpc {
    param([Parameter(Mandatory)][string]$Method, $Params = $null, [int]$TimeoutMs = 5000)
    $endpoint = Get-Content -Raw -LiteralPath $script:hostFile | ConvertFrom-Json
    $token = [string]$endpoint.token
    $port = [int]$endpoint.port
    $ws = [Net.WebSockets.ClientWebSocket]::new()
    $cts = [Threading.CancellationTokenSource]::new($TimeoutMs)
    try {
        # client=activation: not counted in guiConnects, never sent ui.quit.
        $uri = [Uri]::new("ws://127.0.0.1:$port/v1?client=activation&token=$([Uri]::EscapeDataString($token))")
        try {
            $null = $ws.ConnectAsync($uri, $cts.Token).GetAwaiter().GetResult()   # PowerShell surfaces a VoidTaskResult
        } catch {
            $why = $_.Exception.GetBaseException().Message
            if ($token) { $why = $why.Replace($token, '<token>') }
            throw "${Method}: cannot connect to the test host on port ${port}: $why"
        }
        $request = [ordered]@{ t = 'req'; id = 1; m = $Method; p = $Params } | ConvertTo-Json -Depth 10 -Compress
        $bytes = [Text.Encoding]::UTF8.GetBytes($request)
        $null = $ws.SendAsync([ArraySegment[byte]]::new($bytes), [Net.WebSockets.WebSocketMessageType]::Text, $true,
            $cts.Token).GetAwaiter().GetResult()
        $buffer = [byte[]]::new(65536)
        while ($true) {
            $message = [IO.MemoryStream]::new()
            do {
                $got = $ws.ReceiveAsync([ArraySegment[byte]]::new($buffer), $cts.Token).GetAwaiter().GetResult()
                if ($got.MessageType -eq [Net.WebSockets.WebSocketMessageType]::Close) { throw "${Method}: the host closed the connection" }
                $message.Write($buffer, 0, $got.Count)
            } while (-not $got.EndOfMessage)
            if ($got.MessageType -ne [Net.WebSockets.WebSocketMessageType]::Text) { continue }
            $frame = [Text.Encoding]::UTF8.GetString($message.ToArray()) | ConvertFrom-Json
            if ($frame.t -ne 'res' -or $frame.id -ne 1) { continue }
            if ($frame.ok) {
                # An array result (pty.list) stays one array; an object result is returned as itself.
                if ($frame.r -is [array]) { return , $frame.r }
                return $frame.r
            }
            throw "${Method}: $($frame.e.code): $($frame.e.message)"
        }
    } finally {
        if ($ws.State -eq [Net.WebSockets.WebSocketState]::Open) {
            try { $null = $ws.CloseAsync([Net.WebSockets.WebSocketCloseStatus]::NormalClosure, '', [Threading.CancellationToken]::None).Wait(1000) } catch { }
        }
        $ws.Dispose()
        $cts.Dispose()
    }
}

function Get-HostInfo {
    try { Invoke-HostRpc 'host.info' } catch { $null }
}

# Live (not exited) shell PTYs of the test host, ascending ptyId.
function Get-LiveShells {
    $ptys = Invoke-HostRpc 'pty.list'   # one array object: assign, then enumerate
    @($ptys | Where-Object { $_.kind -eq 'shell' -and -not $_.exited } | Sort-Object ptyId)
}

# ---- Processes -----------------------------------------------------------------------------------------------

function Get-ImageProcesses {
    param([Parameter(Mandatory)][string]$Exe)
    @(Get-Process -Name ([IO.Path]::GetFileNameWithoutExtension($Exe)) -ErrorAction SilentlyContinue |
            Where-Object { $_.Path -and [string]::Equals($_.Path, $Exe, [StringComparison]::OrdinalIgnoreCase) })
}

# Starts an exe detached through ShellExecute (no inherited stdio handles), with this process's environment.
function Start-Detached {
    param([Parameter(Mandatory)][string]$Exe, [string[]]$Arguments = @(), [Parameter(Mandatory)][string]$WorkingDirectory)
    $psi = [Diagnostics.ProcessStartInfo]::new($Exe)
    foreach ($a in $Arguments) { $psi.ArgumentList.Add($a) }
    $psi.UseShellExecute = $true
    $psi.WorkingDirectory = $WorkingDirectory
    [Diagnostics.Process]::Start($psi)
}

# Visible, unowned main window that answers (Process.MainWindowHandle / Responding).
function Test-GuiWindow {
    param([Parameter(Mandatory)][Diagnostics.Process]$Process)
    $Process.Refresh()
    -not $Process.HasExited -and $Process.MainWindowHandle -ne [IntPtr]::Zero -and $Process.Responding
}

# ---- Builds --------------------------------------------------------------------------------------------------

# Newest mtime of the frontend inputs vs app\dist\index.html.
function Test-DistStale {
    $index = Join-Path $app 'dist\index.html'
    if (-not (Test-Path -LiteralPath $index -PathType Leaf)) { return $true }
    $built = (Get-Item -LiteralPath $index).LastWriteTimeUtc
    $inputs = @('app\src', 'app\public', 'packages\collab-client\src', 'app\index.html', 'app\vite.config.ts',
        'app\package.json', 'app\tsconfig.json') | ForEach-Object { Join-Path $repo $_ } | Where-Object { Test-Path -LiteralPath $_ }
    $newer = @(Get-ChildItem -LiteralPath $inputs -Recurse -File -ErrorAction SilentlyContinue |
            Where-Object { $_.LastWriteTimeUtc -gt $built } | Select-Object -First 1)
    [bool]$newer.Count
}

# Copies the release payload sources of the just-built tree into Dir in their repo-relative layout (GUI and host
# sidecar from the harness's own target dir, the other files from the checkout, plus target\release\omp-desktop-host.exe
# for a Full applier and the two Tauri configs), so Get-ReleasePayload / Write-UpdateStage can use Dir as the repo.
function Copy-BuildOutputs {
    param([Parameter(Mandatory)][string]$Dir, [Parameter(Mandatory)][string]$Triple)
    $hostExe = Join-Path $TargetDir 'release\omp-desktop-host.exe'
    $guiRel = 'target\release\omp-desktop.exe'
    $copies = [Collections.Generic.List[object]]::new()
    $payload = Get-ReleasePayload -Repo $repo -Triple $Triple -NoSourceCheck   # one array object: assign, then enumerate
    foreach ($entry in $payload) {
        $rel = [IO.Path]::GetRelativePath($repo, $entry.Source)
        $source = if ($entry.Dest -eq 'omp-desktop-host.exe') {
            $hostExe
        } elseif ($rel -eq $guiRel) {
            Join-Path $TargetDir 'release\omp-desktop.exe'
        } else {
            $entry.Source
        }
        $copies.Add([pscustomobject]@{ From = $source; To = Join-Path $Dir $rel })
    }
    $copies.Add([pscustomobject]@{ From = $hostExe; To = Join-Path $Dir 'target\release\omp-desktop-host.exe' })
    foreach ($conf in 'tauri.conf.json', 'tauri.release.conf.json') {
        $copies.Add([pscustomobject]@{ From = Join-Path $repo "app\src-tauri\$conf"; To = Join-Path $Dir "app\src-tauri\$conf" })
    }
    foreach ($c in $copies) {
        $null = New-Item -ItemType Directory -Force -Path (Split-Path -Parent $c.To)
        [IO.File]::Copy($c.From, $c.To, $true)
    }
}

function Invoke-VariantBuild {
    param([Parameter(Mandatory)][string]$Name, [Parameter(Mandatory)][string]$Commit, [Parameter(Mandatory)][string]$Dirty,
        [Parameter(Mandatory)][string]$Dir, [Parameter(Mandatory)][string]$Triple)
    $names = 'OMP_DESKTOP_BUILD_COMMIT', 'OMP_DESKTOP_BUILD_DIRTY', 'CARGO_INCREMENTAL', 'TAURI_CONFIG', 'CARGO_TARGET_DIR'
    $saved = @{}
    foreach ($n in $names) { $saved[$n] = [Environment]::GetEnvironmentVariable($n) }
    try {
        $env:OMP_DESKTOP_BUILD_COMMIT = $Commit
        $env:OMP_DESKTOP_BUILD_DIRTY = $Dirty
        $env:CARGO_INCREMENTAL = '1'
        $env:CARGO_TARGET_DIR = $TargetDir
        Remove-Item Env:TAURI_CONFIG -ErrorAction SilentlyContinue
        Push-Location $repo
        try {
            Write-Stage "variant ${Name}: host cargo build (OMP_DESKTOP_BUILD_DIRTY=$Dirty)"
            Invoke-Checked cargo @('build', '--release', '--locked', '-p', 'omp-desktop-host')
            Write-Stage "variant ${Name}: GUI cargo build"
            Invoke-Checked cargo @('build', '--release', '--locked', '-p', 'omp-desktop', '--bins', '--features', 'tauri/custom-protocol')
        } finally {
            Pop-Location
        }
    } finally {
        foreach ($n in $names) { [Environment]::SetEnvironmentVariable($n, $saved[$n]) }
    }
    Copy-BuildOutputs -Dir $Dir -Triple $Triple
    Write-Stage "variant ${Name}: copied to $Dir"
}

# Reads a builds\<variant> dir: payload hashes and both exes' stamps; writes build.json.
function Get-Variant {
    param([Parameter(Mandatory)][string]$Name, [Parameter(Mandatory)][string]$Dir, [Parameter(Mandatory)][string]$Triple)
    $payload = Get-ReleasePayload -Repo $Dir -Triple $Triple
    $files = [ordered]@{}
    foreach ($entry in $payload) { $files[$entry.Dest] = Get-Sha256 $entry.Source }
    $hostStamp = Get-ExeStamp (Join-Path $Dir 'target\release\omp-desktop-host.exe')
    $guiStamp = Get-ExeStamp (Join-Path $Dir 'target\release\omp-desktop.exe')
    $variant = [pscustomobject]@{
        Name = $Name; Dir = $Dir; Payload = $payload; Files = $files
        Commit = $hostStamp.Commit; Dirty = $hostStamp.Dirty
        HostStamp = $hostStamp.Text; GuiStamp = $guiStamp.Text
    }
    if ($guiStamp.Commit -ne $hostStamp.Commit -or $guiStamp.Dirty -ne $hostStamp.Dirty) {
        throw "variant ${Name}: host and GUI stamps disagree ('$($hostStamp.Text)' vs '$($guiStamp.Text)')"
    }
    [IO.File]::WriteAllText((Join-Path $Dir 'build.json'), ([ordered]@{
                variant = $Name; commit = $variant.Commit; dirty = $variant.Dirty; hostStamp = $variant.HostStamp
                guiStamp = $variant.GuiStamp; files = $files
            } | ConvertTo-Json -Depth 5), [Text.UTF8Encoding]::new($false))
    $variant
}

# ---- Statistics ----------------------------------------------------------------------------------------------

function Get-Stats {
    param([AllowEmptyCollection()][double[]]$Values)
    $v = @($Values | Sort-Object)
    if (-not $v.Count) { return [pscustomobject]@{ n = 0; min = $null; median = $null; p90 = $null; max = $null } }
    $mid = [int][math]::Floor($v.Count / 2)
    $median = if ($v.Count % 2) { $v[$mid] } else { ($v[$mid - 1] + $v[$mid]) / 2 }
    $p90 = $v[[math]::Max(0, [int][math]::Ceiling(0.9 * $v.Count) - 1)]   # nearest rank
    [pscustomobject]@{ n = $v.Count; min = $v[0]; median = $median; p90 = $p90; max = $v[-1] }
}

function Format-Ms {
    param($Value)
    if ($null -eq $Value) { '–' } else { '{0:0}' -f [double]$Value }
}

# ---- Main ----------------------------------------------------------------------------------------------------

$runStamp = (Get-Date).ToString('yyyyMMdd-HHmmss')
$runDir = Join-Path $repo ".spike-tmp\update-speed-$runStamp"
$installDir = Join-Path $runDir 'install'
$dataDir = Join-Path $runDir 'data'
$spawnDir = Join-Path $runDir 'spawn'
$script:hostFile = Join-Path $dataDir 'host.json'
$instHost = Join-Path $installDir 'omp-desktop-host.exe'
$instGui = Join-Path $installDir 'omp-desktop.exe'
$realHostFile = Join-Path $env:LOCALAPPDATA 'OmpDesktop\host.json'
$resultsFile = Join-Path $runDir 'results.json'

$records = [Collections.Generic.List[object]]::new()
$failures = [Collections.Generic.List[string]]::new()
$variants = @{}
$started = $false
$commit = $null

try {
    if (-not [IO.Path]::IsPathFullyQualified($script:hostFile)) { throw "test host file $($script:hostFile) is not absolute" }
    if ([string]::Equals([IO.Path]::GetFullPath($script:hostFile), [IO.Path]::GetFullPath($realHostFile), [StringComparison]::OrdinalIgnoreCase)) {
        throw 'the test host file resolves to the real host file'
    }
    foreach ($d in $installDir, $dataDir, $spawnDir) { $null = New-Item -ItemType Directory -Force -Path $d }
    Write-Stage "run dir $runDir"

    $commit = "$(git -C $repo rev-parse HEAD)".Trim()
    if ($LASTEXITCODE -ne 0 -or $commit -cnotmatch '^[0-9a-f]{40}$') { throw 'git rev-parse HEAD failed' }
    $triple = Get-RustHostTriple

    # 1. Builds.
    if ($SkipBuild) {
        $buildsDir = if ($BuildsFrom) {
            [IO.Path]::GetFullPath($BuildsFrom)
        } else {
            Get-ChildItem -LiteralPath (Join-Path $repo '.spike-tmp') -Directory -Filter 'update-speed-*' -ErrorAction SilentlyContinue |
                Where-Object { $_.FullName -ne $runDir } | Sort-Object Name -Descending |
                ForEach-Object { Join-Path $_.FullName 'builds' } |
                Where-Object { (Test-Path (Join-Path $_ 'A\build.json')) -and (Test-Path (Join-Path $_ 'B\build.json')) } |
                Select-Object -First 1
        }
        if (-not $buildsDir) { throw '-SkipBuild: no kept .spike-tmp\update-speed-*\builds with A and B (run once with -Keep, or pass -BuildsFrom)' }
        Write-Stage "reusing builds in $buildsDir"
    } else {
        $buildsDir = Join-Path $runDir 'builds'
        Push-Location $app
        try { Sync-AppDeps $app } finally { Pop-Location }
        & (Join-Path $PSScriptRoot 'sherpa-onnx-libs.ps1')
        if (Test-DistStale) {
            Write-Stage 'app\dist missing or older than the frontend sources: vite build'
            Push-Location $app
            try { Invoke-Checked node @('node_modules/vite/bin/vite.js', 'build') } finally { Pop-Location }
        } else {
            Write-Stage 'app\dist is current'
        }
        Invoke-VariantBuild -Name 'A' -Commit $commit -Dirty '0' -Dir (Join-Path $buildsDir 'A') -Triple $triple
        Invoke-VariantBuild -Name 'B' -Commit $commit -Dirty '1' -Dir (Join-Path $buildsDir 'B') -Triple $triple
    }
    foreach ($name in 'A', 'B') { $variants[$name] = Get-Variant -Name $name -Dir (Join-Path $buildsDir $name) -Triple $triple }
    $wantDirty = @{ A = 'false'; B = 'true' }
    foreach ($name in 'A', 'B') {
        $v = $variants[$name]
        Write-Host "  ${name}: $($v.HostStamp) | $($v.GuiStamp)"
        if (-not $SkipBuild -and ($v.Commit -ne $commit -or $v.Dirty -ne $wantDirty[$name])) {
            throw "variant ${name}: stamp commit=$($v.Commit) dirty=$($v.Dirty), expected commit=$commit dirty=$($wantDirty[$name])"
        }
    }
    if ($variants.A.HostStamp -eq $variants.B.HostStamp -or $variants.A.GuiStamp -eq $variants.B.GuiStamp) { throw 'variants A and B carry the same stamp' }
    foreach ($exe in 'omp-desktop.exe', 'omp-desktop-host.exe') {
        if ($variants.A.Files[$exe] -eq $variants.B.Files[$exe]) { throw "variants A and B have the same $exe" }
    }

    # 2. Isolated install (variant A), test host, test GUI, shells.
    foreach ($entry in $variants.A.Payload) {
        $to = Join-Path $installDir $entry.Dest
        $null = New-Item -ItemType Directory -Force -Path (Split-Path -Parent $to)
        [IO.File]::Copy($entry.Source, $to, $true)
    }
    $env:OMP_DESKTOP_HOST_FILE = $script:hostFile
    $env:OMP_DESKTOP_INSTANCE = $Instance
    $started = $true
    $hostProc = Start-Detached -Exe $instHost -Arguments @('--background', '--test-only-own', '--test-spawn-dir', $spawnDir) -WorkingDirectory $installDir
    $info = Wait-Until -TimeoutMs 30000 -Test { $i = Get-HostInfo; if ($i -and $i.pid -eq $hostProc.Id) { $i } }
    if (-not $info) { throw "the test host (pid $($hostProc.Id)) did not answer host.info within 30 s" }
    $hostLog = Join-Path $dataDir 'logs\host.log'
    $listening = @(Select-String -LiteralPath $hostLog -SimpleMatch 'listening' -ErrorAction SilentlyContinue |
            Where-Object { $_.Line.Contains("host_file=$($script:hostFile)") })
    if (-not $listening.Count) { throw "the test host's log ($hostLog) does not name host_file=$($script:hostFile)" }
    $cmdline = "$((Get-CimInstance Win32_Process -Filter "ProcessId = $($hostProc.Id)").CommandLine)"
    if (-not $cmdline.Contains('--test-only-own') -or -not $cmdline.Contains("--test-spawn-dir")) {
        throw "the test host's command line lacks the test flags: $cmdline"
    }
    Write-Stage "test host pid $($info.pid) on the test host file ($($info.version) commit=$($info.commit) dirty=$($info.dirty))"

    $guiProc = Start-Detached -Exe $instGui -WorkingDirectory $installDir
    $ok = Wait-Until -TimeoutMs 120000 -PollMs 200 -Test {
        $i = Get-HostInfo
        $i -and $i.guiConnects -ge 1 -and (Test-GuiWindow $guiProc)
    }
    if (-not $ok) { throw "the test GUI (pid $($guiProc.Id)) did not connect and show a window within 120 s" }
    Write-Stage "test GUI pid $($guiProc.Id) connected"

    for ($i = 0; $i -lt $Shells; $i++) {
        $r = Invoke-HostRpc 'pty.spawnShell' @{ cwd = $spawnDir; cols = 120; rows = 30 } -TimeoutMs 15000
        Write-Host "  shell ptyId $($r.ptyId)"
    }
    if ($Shells -and -not (Wait-Until -TimeoutMs 15000 -Test { @(Get-LiveShells).Count -eq $Shells })) {
        throw "pty.list does not show $Shells live shells"
    }
    Write-Stage "$Shells shell PTY(s) live"

    # 3.-5. Runs.
    $modes = switch ($Mode) {
        'GuiOnly' { @('GuiOnly') * $Runs }
        'Full' { @('Full') * $Runs }
        default { @('GuiOnly') * $Runs + @('Full') * $Runs }
    }
    $index = 0
    foreach ($runMode in $modes) {
        $index++
        $rec = [ordered]@{
            run = $index; mode = $runMode; from = $null; to = $null; ok = $false; wallReadyMs = $null
            readyMs = $null; stopMs = $null; swapMs = $null; hostUpMs = $null; guiConnectedMs = $null; totalMs = $null
            restoreMs = $null; prepareMs = $null; warmUp = @(); exitCode = $null; applyLog = $null; failures = @()
            applierLines = @()
        }
        $records.Add($rec)
        $problems = [Collections.Generic.List[string]]::new()
        try {
            # Installed variants by hash.
            $guiHash = Get-Sha256 $instGui
            $hostHash = Get-Sha256 $instHost
            $guiVariant = @('A', 'B' | Where-Object { $variants[$_].Files['omp-desktop.exe'] -eq $guiHash })
            $hostVariant = @('A', 'B' | Where-Object { $variants[$_].Files['omp-desktop-host.exe'] -eq $hostHash })
            if ($guiVariant.Count -ne 1 -or $hostVariant.Count -ne 1) { throw 'the installed exes match neither variant' }
            $from = if ($runMode -eq 'GuiOnly') { $guiVariant[0] } else { $hostVariant[0] }
            $to = if ($from -eq 'A') { 'B' } else { 'A' }
            $rec.from = "host $($hostVariant[0]), GUI $($guiVariant[0])"
            $rec.to = $to
            $target = $variants[$to]
            Write-Stage "run $index/$($modes.Count): $runMode -> $to (installed host $($hostVariant[0]), GUI $($guiVariant[0]))"

            # Prepare (not measured).
            $plan = [pscustomobject]@{
                Repo = $target.Dir; Head = $commit; TreeDirty = ($target.Dirty -eq 'true'); InstallDir = $installDir
                InstHost = $instHost; InstGui = $instGui; Installed = $true; Stamp = (Get-HostStamp $instHost)
                HostExeSha256 = $hostHash
                Eligible = $true; Reason = 'measure-update-speed.ps1: forced'; Mode = $runMode
                Via = if ($runMode -eq 'Full') { 'swap' } else { $null }; Triple = $triple
            }
            $prep = [Diagnostics.Stopwatch]::StartNew()
            $stage = Write-UpdateStage -DataDir $dataDir -Plan $plan -Checkout $null
            $rec.prepareMs = $prep.ElapsedMilliseconds
            $rec.warmUp = @($stage.Warm | ForEach-Object { (Format-WarmResult $_).Text })
            $rec.warmUp | ForEach-Object { Write-Host "  prepare: $_" -ForegroundColor DarkGray }

            # Before.
            $before = Get-HostInfo
            if (-not $before) { throw 'the test host does not answer host.info before the apply' }
            $shellsBefore = @(Get-LiveShells | ForEach-Object { [int]$_.ptyId })

            # Measured apply.
            $applier = Join-Path $stage.StageDir 'applier\omp-desktop-host.exe'
            $psi = [Diagnostics.ProcessStartInfo]::new($applier)
            foreach ($a in @('--apply-update', $stage.StageDir, '--expect-commit', $commit, '--expect-mode', $runMode,
                    '--install-dir', $installDir, '--host-arg', '--test-only-own', '--host-arg', '--test-spawn-dir',
                    '--host-arg', $spawnDir)) { $psi.ArgumentList.Add($a) }
            $psi.UseShellExecute = $false
            $psi.CreateNoWindow = $true
            $psi.RedirectStandardOutput = $true
            $psi.RedirectStandardError = $true
            $psi.StandardOutputEncoding = [Text.UTF8Encoding]::new($false)
            $psi.StandardErrorEncoding = [Text.UTF8Encoding]::new($false)
            $psi.WorkingDirectory = $installDir
            # status.json of the previous run must not stand in for this one (exit 2/6 write none).
            Remove-Item -LiteralPath (Join-Path $dataDir 'updates\status.json') -Force -ErrorAction SilentlyContinue
            $lines = [Collections.Generic.List[string]]::new()
            $sw = [Diagnostics.Stopwatch]::StartNew()
            $proc = [Diagnostics.Process]::Start($psi)
            try {
                $errTask = $proc.StandardError.ReadToEndAsync()
                $restoreChecked = $runMode -ne 'Full'
                $timedOut = $false
                while ($true) {
                    $remaining = $ApplierTimeoutMs - $sw.ElapsedMilliseconds
                    $read = $proc.StandardOutput.ReadLineAsync()
                    if ($remaining -le 0 -or -not $read.Wait([int][math]::Max(0, $remaining))) { $timedOut = $true; break }
                    $line = $read.Result
                    if ($null -eq $line) { break }
                    $at = $sw.ElapsedMilliseconds
                    $lines.Add(('{0,6} ms  {1}' -f $at, $line))
                    Write-Host ('  {0,6} ms  {1}' -f $at, $line) -ForegroundColor DarkGray
                    if ($null -eq $rec.wallReadyMs -and $line.EndsWith($ReadyLine)) {
                        $rec.wallReadyMs = $at
                        if (-not $restoreChecked) {
                            # Full: the shells of the old host come back in the new one (new ids).
                            $restoreChecked = $true
                            $want = $shellsBefore.Count
                            $deadline = $at + $RestoreGraceMs
                            while ($sw.ElapsedMilliseconds -le $deadline) {
                                $live = try { @(Get-LiveShells) } catch { $null }
                                if ($null -ne $live -and $live.Count -ge $want) { $rec.restoreMs = $sw.ElapsedMilliseconds; break }
                                Start-Sleep -Milliseconds 100
                            }
                            if ($null -eq $rec.restoreMs) { $problems.Add("restore: $want shell(s) not live within $($RestoreGraceMs / 1000) s after ready") }
                        }
                    }
                }
                if ($timedOut) {
                    $problems.Add("the applier did not finish within $($ApplierTimeoutMs / 1000) s (killed)")
                    try { $proc.Kill($true) } catch { }
                }
                if (-not $proc.WaitForExit(30000)) { $problems.Add('the applier did not exit after closing stdout') }
                $rec.exitCode = if ($proc.HasExited) { $proc.ExitCode } else { $null }
                if ($errTask.Wait(5000) -and $errTask.Result.Trim()) {
                    foreach ($l in $errTask.Result.Trim() -split "`r?`n") { $lines.Add("stderr: $l"); Write-Host "  stderr: $l" -ForegroundColor Yellow }
                }
            } finally {
                $proc.Dispose()
            }
            $rec.applierLines = $lines.ToArray()
            if ($rec.exitCode -ne 0) { $problems.Add("applier exit $($rec.exitCode)") }
            if ($null -eq $rec.wallReadyMs) { $problems.Add('no ready line') }

            $statusFile = Join-Path $dataDir 'updates\status.json'
            if (Test-Path -LiteralPath $statusFile) {
                $status = Get-Content -Raw -LiteralPath $statusFile | ConvertFrom-Json
                foreach ($k in 'readyMs', 'stopMs', 'swapMs', 'hostUpMs', 'guiConnectedMs', 'totalMs') { $rec[$k] = $status.timings.$k }
                $rec.applyLog = $status.logFile
                if ($status.state -ne 'succeeded') { $problems.Add("status.json state $($status.state): $($status.message)") }
            } else {
                $problems.Add('no status.json')
            }

            # Verify.
            $dests = if ($runMode -eq 'GuiOnly') { @('omp-desktop.exe') } else { @($target.Files.Keys) }
            foreach ($dest in $dests) {
                $hash = Get-Sha256 (Join-Path $installDir $dest)
                if ($hash -ne $target.Files[$dest]) { $problems.Add("installed $dest sha256 is not variant $to's") }
            }
            $exes = if ($runMode -eq 'GuiOnly') { @($instGui) } else { @($instGui, $instHost) }
            foreach ($exe in $exes) {
                $s = Get-ExeStamp $exe
                if ($s.Commit -ne $target.Commit -or $s.Dirty -ne $target.Dirty) { $problems.Add("$(Split-Path -Leaf $exe) --version: '$($s.Text)', expected commit=$($target.Commit) dirty=$($target.Dirty)") }
            }
            $after = Get-HostInfo
            if (-not $after) {
                $problems.Add('the test host does not answer host.info after the apply')
            } elseif ($runMode -eq 'GuiOnly') {
                if ($after.pid -ne $before.pid) { $problems.Add("host pid changed: $($before.pid) -> $($after.pid)") }
                $shellsAfter = @(Get-LiveShells | ForEach-Object { [int]$_.ptyId })
                if (($shellsBefore -join ',') -ne ($shellsAfter -join ',')) { $problems.Add("live shell ptyIds changed: [$($shellsBefore -join ',')] -> [$($shellsAfter -join ',')]") }
            } else {
                if ($after.pid -eq $before.pid) { $problems.Add("host pid unchanged ($($after.pid))") }
                $wantDirtyBool = $target.Dirty -eq 'true'
                if ($after.commit -ne $target.Commit -or $after.dirty -ne $wantDirtyBool) { $problems.Add("host.info commit=$($after.commit) dirty=$($after.dirty), expected $($target.Commit) / $wantDirtyBool") }
                $shellsAfter = @(Get-LiveShells)
                if ($shellsAfter.Count -ne $shellsBefore.Count) { $problems.Add("live shells: $($shellsBefore.Count) before, $($shellsAfter.Count) after") }
            }
            $guis = @(Get-ImageProcesses $instGui)
            $startedGui = ($lines | Select-String -Pattern 'started (?:host pid \d+, )?GUI pid (\d+)' | Select-Object -Last 1)
            $startedPid = if ($startedGui) { [int]$startedGui.Matches[0].Groups[1].Value } else { $null }
            if ($guis.Count -ne 1) {
                $problems.Add("$($guis.Count) GUI processes run from install\ (pids $($guis.Id -join ', '))")
            } else {
                if ($startedPid -and $guis[0].Id -ne $startedPid) { $problems.Add("the running GUI is pid $($guis[0].Id), the applier started $startedPid") }
                if (-not (Test-GuiWindow $guis[0])) { $problems.Add("GUI pid $($guis[0].Id) has no visible, responding main window") }
            }
            if ($null -ne $rec.wallReadyMs -and $rec.wallReadyMs -ge $LimitMs) { $problems.Add("wallReadyMs $($rec.wallReadyMs) >= $LimitMs") }
        } catch {
            $problems.Add("error: $($_.Exception.Message)")
        }
        $rec.failures = $problems.ToArray()
        $rec.ok = -not $problems.Count
        $color = if ($rec.ok) { 'Green' } else { 'Red' }
        Write-Host ('  run {0} {1}: wallReadyMs={2} readyMs={3} restoreMs={4} prepareMs={5} {6}' -f $index, $runMode,
            (Format-Ms $rec.wallReadyMs), (Format-Ms $rec.readyMs), (Format-Ms $rec.restoreMs), (Format-Ms $rec.prepareMs),
            $(if ($rec.ok) { 'OK' } else { 'FAILED: ' + ($problems -join '; ') })) -ForegroundColor $color
        foreach ($p in $problems) { $failures.Add("run ${index} ($runMode): $p") }
        if (-not (Get-HostInfo)) {
            $failures.Add("run ${index}: the test host is gone; remaining runs skipped")
            break
        }
    }
} catch {
    $failures.Add("harness: $($_.Exception.Message)")
    Write-Host "measure-update-speed.ps1: $($_.Exception.Message)" -ForegroundColor Red
} finally {
    # 6. Results.
    $summary = [ordered]@{}
    foreach ($m in 'GuiOnly', 'Full') {
        $ofMode = @($records | Where-Object { $_.mode -eq $m })
        if (-not $ofMode.Count) { continue }
        $summary[$m] = [ordered]@{
            runs = $ofMode.Count
            failed = @($ofMode | Where-Object { -not $_.ok }).Count
            wallReadyMs = Get-Stats @($ofMode | Where-Object { $null -ne $_.wallReadyMs } | ForEach-Object { [double]$_.wallReadyMs })
            readyMs = Get-Stats @($ofMode | Where-Object { $null -ne $_.readyMs } | ForEach-Object { [double]$_.readyMs })
            restoreMs = Get-Stats @($ofMode | Where-Object { $null -ne $_.restoreMs } | ForEach-Object { [double]$_.restoreMs })
        }
    }
    if ($records.Count) {
        Write-Host ''
        Write-Host '| # | mode | installed before | to | wallReadyMs | readyMs | stopMs | swapMs | hostUpMs | guiConnectedMs | restoreMs | prepareMs | exit | result |'
        Write-Host '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|'
        foreach ($r in $records) {
            $result = if ($r.ok) { 'ok' } else { 'FAIL: ' + ($r.failures -join '; ') }
            Write-Host ('| {0} | {1} | {2} | {3} | {4} | {5} | {6} | {7} | {8} | {9} | {10} | {11} | {12} | {13} |' -f $r.run, $r.mode,
                $r.from, $r.to, (Format-Ms $r.wallReadyMs), (Format-Ms $r.readyMs), (Format-Ms $r.stopMs), (Format-Ms $r.swapMs),
                (Format-Ms $r.hostUpMs), (Format-Ms $r.guiConnectedMs), (Format-Ms $r.restoreMs), (Format-Ms $r.prepareMs),
                $(if ($null -eq $r.exitCode) { '–' } else { $r.exitCode }), $result)
        }
        Write-Host ''
        Write-Host '| mode | metric | n | min | median | p90 | max |'
        Write-Host '|---|---|---|---|---|---|---|'
        foreach ($m in $summary.Keys) {
            foreach ($metric in 'wallReadyMs', 'readyMs', 'restoreMs') {
                $s = $summary[$m][$metric]
                if (-not $s.n) { continue }
                Write-Host ('| {0} | {1} | {2} | {3} | {4} | {5} | {6} |' -f $m, $metric, $s.n, (Format-Ms $s.min), (Format-Ms $s.median),
                    (Format-Ms $s.p90), (Format-Ms $s.max))
            }
        }
        Write-Host ''
    }
    if (Test-Path -LiteralPath $runDir) {
        $results = [ordered]@{
            commit = $commit; limitMs = $LimitMs; shells = $Shells; runDir = $runDir
            variants = [ordered]@{}; summary = $summary; runs = $records.ToArray(); failures = $failures.ToArray()
        }
        foreach ($name in $variants.Keys | Sort-Object) {
            $results.variants[$name] = [ordered]@{ dir = $variants[$name].Dir; hostStamp = $variants[$name].HostStamp; guiStamp = $variants[$name].GuiStamp }
        }
        [IO.File]::WriteAllText($resultsFile, ($results | ConvertTo-Json -Depth 8), [Text.UTF8Encoding]::new($false))
        Write-Stage "results: $resultsFile"
    }

    # 7. Cleanup: quit the test host, kill what is left under the run dir, check host.json, delete the run dir.
    if ($started) {
        $quitExe = if (Test-Path -LiteralPath $instHost) { $instHost } else { $null }
        if ($quitExe -and (Test-Path -LiteralPath $script:hostFile)) {
            $out = @(& $quitExe --quit 2>&1 | ForEach-Object { "$_" })
            Write-Stage "test host --quit: exit $LASTEXITCODE $($out -join ' ')"
        }
        $prefix = $runDir.TrimEnd('\') + '\'
        $left = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) })
        foreach ($p in $left) {
            Write-Host "  killing pid $($p.Id) $($p.Path)" -ForegroundColor Yellow
            try { $p.Kill($true) } catch { }
        }
        foreach ($p in $left) { try { $null = $p.WaitForExit(5000) } catch { } }
        if (Wait-Until -TimeoutMs 5000 -Test { -not (Test-Path -LiteralPath $script:hostFile) }) {
            Write-Stage 'test host.json is gone'
        } else {
            $failures.Add("cleanup: $($script:hostFile) still exists")
            Write-Host "cleanup: $($script:hostFile) still exists" -ForegroundColor Red
        }
        Remove-Item Env:OMP_DESKTOP_INSTANCE -ErrorAction SilentlyContinue
    }
    if (-not $Keep -and (Test-Path -LiteralPath $runDir)) {
        # WebView2 processes of the test GUI may hold its profile for a moment after the GUI exits.
        $removed = Wait-Until -TimeoutMs 30000 -PollMs 1000 -Test {
            Remove-Item -LiteralPath $runDir -Recurse -Force -ErrorAction SilentlyContinue
            -not (Test-Path -LiteralPath $runDir)
        }
        if ($removed) { Write-Stage "deleted $runDir" } else { Write-Host "cleanup: could not delete $runDir" -ForegroundColor Yellow }
    } elseif ($Keep) {
        Write-Stage "kept $runDir"
    }
}

$slow = @($records | Where-Object { $null -ne $_.wallReadyMs -and $_.wallReadyMs -ge $LimitMs }).Count
if ($failures.Count -or -not $records.Count) {
    Write-Host "FAILED: $($failures.Count) problem(s), $slow run(s) at or over $LimitMs ms" -ForegroundColor Red
    $failures | ForEach-Object { Write-Host "  $_" -ForegroundColor Red }
    exit 1
}
Write-Host "OK: $($records.Count) run(s), every wallReadyMs < $LimitMs ms" -ForegroundColor Green
exit 0
