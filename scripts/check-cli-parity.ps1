<#
.SYNOPSIS
  Runs the full OMP Desktop <-> OMP CLI parity gate against a candidate `omp` binary.

.DESCRIPTION
  Runs Tier-1 (zero model calls, isolated sandbox home with mock provider) AND Tier-2 (live E2E
  prompts on github-copilot/gpt-6-luna inside isolated hosts/sessions) by default.

  Candidate selection:
    -OmpPath <path>         Pin a local omp.exe / launcher.
    -Version <ver|latest>   Download + SHA256SUMS-verify from can1357/oh-my-pi.
    (neither)               Use %LOCALAPPDATA%\omp\omp.exe (or `omp` on PATH).

  Outputs a structured `report.json` under `.spike-tmp\cli-parity\<run-id>\report.json` (and
  optionally `-ReportOut`) mapping any failed suite to its integration surface and owning files.
  With `-UpdateCompat`, updates `omp-cli-compat.json` and `README.md` only when ALL suites pass.
#>
[CmdletBinding()]
param(
    [string]$OmpPath,
    [string]$Version,
    [string]$Model = 'github-copilot/gpt-6-luna',
    [switch]$SkipPrompts,
    [switch]$SkipBuild,
    [switch]$WithUnitTests,
    [switch]$UpdateCompat,
    [string]$ReportOut,
    [switch]$KeepSandbox
)

$ErrorActionPreference = 'Stop'
if ($UpdateCompat -and $SkipPrompts) {
    throw '-UpdateCompat requires both Tier-1 and Tier-2; do not combine with -SkipPrompts.'
}
Set-StrictMode -Version Latest

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$parityDir = Join-Path $PSScriptRoot 'cli-parity'
$resolveScript = Join-Path $parityDir 'resolve-omp.ps1'
$syncScript = Join-Path $parityDir 'sync-compat.ps1'
$surfaceMapPath = Join-Path $parityDir 'surface-map.json'
$surfaceMap = (Get-Content -LiteralPath $surfaceMapPath -Raw | ConvertFrom-Json).suites

# 1. Resolve candidate OMP binary.
$resolveParams = @{}
if ($OmpPath) { $resolveParams['OmpPath'] = $OmpPath }
if ($Version) { $resolveParams['Version'] = $Version }
$candidate = & $resolveScript @resolveParams
Write-Host ("Candidate OMP: {0} ({1}) sha256={2} source={3}" -f $candidate.RawVersion, $candidate.Path, $candidate.Sha256.Substring(0, 12), $candidate.Source)

# 2. Ensure debug host + devtools binaries and collab-client tsx are built.
if (-not $SkipBuild) {
    Write-Host 'Building omp-desktop-host, omp-devtools, and omp-pty-holder (debug)...'
    Push-Location $repoRoot
    try {
        & cargo build -p omp-desktop-host -p omp-devtools -p omp-pty-holder
        if ($LASTEXITCODE -ne 0) { throw "cargo build failed with exit code $LASTEXITCODE" }
    } finally {
        Pop-Location
    }
}

$hostExe = Join-Path $repoRoot 'target\debug\omp-desktop-host.exe'
$launcherExe = Join-Path $repoRoot 'target\debug\omp-test-session.exe'
if (-not (Test-Path -LiteralPath $hostExe -PathType Leaf)) { throw "Missing $hostExe (re-run without -SkipBuild)" }
if (-not (Test-Path -LiteralPath $launcherExe -PathType Leaf)) { throw "Missing $launcherExe (re-run without -SkipBuild)" }

$collabDir = Join-Path $repoRoot 'packages\collab-client'
$tsxCli = Join-Path $collabDir 'node_modules\tsx\dist\cli.mjs'
if (-not (Test-Path -LiteralPath $tsxCli -PathType Leaf)) {
    Write-Host 'Installing packages/collab-client dependencies...'
    Push-Location $collabDir
    try {
        & npm ci --no-audit --no-fund
        if ($LASTEXITCODE -ne 0) { throw "npm ci in packages/collab-client failed ($LASTEXITCODE)" }
    } finally {
        Pop-Location
    }
}

# 3. Create run directory and Tier-1 isolated sandbox home (fake provider, zero real credentials).
$runId = "{0}-{1}" -f (Get-Date).ToUniversalTime().ToString('yyyyMMdd-HHmmss'), $PID
$runRoot = Join-Path $repoRoot ".spike-tmp\cli-parity\run-$runId"
$logsDir = Join-Path $runRoot 'logs'
$sandboxHome = Join-Path $runRoot 'sandbox-home'
$sandboxLocal = Join-Path $sandboxHome 'AppData\Local'
$sandboxAgent = Join-Path $sandboxHome '.omp\agent'
New-Item -ItemType Directory -Force -Path $logsDir, $sandboxLocal, $sandboxAgent | Out-Null

$mockModelsYml = @"
providers:
  parity-mock:
    baseUrl: http://127.0.0.1:9/v1
    apiKey: parity-mock-key
    api: openai-completions
    models:
      - id: model-a
        name: Parity Mock A
        reasoning: true
        input: [text, image]
        contextWindow: 128000
        maxTokens: 4096
      - id: model-b
        name: Parity Mock B
        reasoning: false
        input: [text]
        contextWindow: 64000
        maxTokens: 4096
      - id: model-c
        name: Parity Mock C
        reasoning: true
        input: [text]
        contextWindow: 32000
        maxTokens: 4096
"@
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
[System.IO.File]::WriteAllText((Join-Path $sandboxAgent 'models.yml'), $mockModelsYml, $utf8NoBom)
$mockConfigYml = @"
modelRoles:
  default: parity-mock/model-a
  smol: parity-mock/model-b
  slow: parity-mock/model-c
"@
[System.IO.File]::WriteAllText((Join-Path $sandboxAgent 'config.yml'), $mockConfigYml, $utf8NoBom)
$tier1Model = 'parity-mock/model-a'

function Get-SurfaceInfo {
    param([string]$SuiteName)
    $prop = $surfaceMap.PSObject.Properties[$SuiteName]
    if ($prop) {
        return [PSCustomObject]@{
            Surface = [string]$prop.Value.surface
            Owners  = @($prop.Value.owners)
        }
    }
    return [PSCustomObject]@{ Surface = 'general'; Owners = @() }
}

function Invoke-Suite {
    param(
        [string]$Name,
        [string]$Tier,
        [string]$FilePath,
        [string[]]$Arguments,
        [hashtable]$EnvOverrides,
        [string]$WorkingDir = $repoRoot,
        [int]$TimeoutSec = 300
    )

    $surface = Get-SurfaceInfo $Name
    $logFile = Join-Path $logsDir "$Name.log"
    Write-Host ("[{0}] Running {1}..." -f $Tier, $Name)

    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = $FilePath
    foreach ($arg in $Arguments) { [void]$psi.ArgumentList.Add($arg) }
    $psi.WorkingDirectory = $WorkingDir
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true

    # Scrub inherited OMP_/PI_ session vars before applying suite overrides.
    $toRemove = @()
    foreach ($k in $psi.Environment.Keys) {
        if ($k -match '^(OMP|PI)_') { $toRemove += $k }
    }
    foreach ($k in $toRemove) { [void]$psi.Environment.Remove($k) }
    foreach ($k in $EnvOverrides.Keys) {
        $psi.Environment[$k] = [string]$EnvOverrides[$k]
    }

    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $proc = [System.Diagnostics.Process]::Start($psi)
    $outTask = $proc.StandardOutput.ReadToEndAsync()
    $errTask = $proc.StandardError.ReadToEndAsync()
    $timedOut = -not $proc.WaitForExit($TimeoutSec * 1000)
    if ($timedOut) {
        try { $proc.Kill($true) } catch {}
    }
    $sw.Stop()
    $stdout = $outTask.GetAwaiter().GetResult()
    $stderr = $errTask.GetAwaiter().GetResult()
    $exitCode = if ($timedOut) { 124 } else { $proc.ExitCode }

    $combined = "=== STDOUT ===`n$stdout`n=== STDERR ===`n$stderr`n"
    [System.IO.File]::WriteAllText($logFile, $combined, $utf8NoBom)

    # Extract failed check names if stdout contains JSON check lines or a summary JSON object.
    $failedChecks = @()
    foreach ($line in ($stdout -split "`r?`n")) {
        $trimmed = $line.Trim()
        if (-not $trimmed.StartsWith('{')) { continue }
        try {
            $obj = $trimmed | ConvertFrom-Json -ErrorAction Stop
            if ($obj.PSObject.Properties['ok'] -and $obj.ok -eq $false -and $obj.PSObject.Properties['name']) {
                $failedChecks += [string]$obj.name
            } elseif ($obj.PSObject.Properties['checks'] -and $obj.checks) {
                foreach ($c in $obj.checks) {
                    if ($c.ok -eq $false -and $c.name) { $failedChecks += [string]$c.name }
                }
            }
        } catch {}
    }
    if ($timedOut) { $failedChecks += "timeout after ${TimeoutSec}s" }
    $failedChecks = @($failedChecks | Select-Object -Unique)

    $passed = ($exitCode -eq 0) -and (-not $timedOut)
    $statusText = if ($passed) { 'PASS' } else { "FAIL (exit=$exitCode)" }
    Write-Host ("[{0}] {1}: {2} ({3:N1}s)" -f $Tier, $Name, $statusText, $sw.Elapsed.TotalSeconds)

    return [PSCustomObject]@{
        name         = $Name
        tier         = $Tier
        surface      = $surface.Surface
        owners       = $surface.Owners
        passed       = $passed
        exitCode     = $exitCode
        durationMs   = [int]$sw.ElapsedMilliseconds
        logFile      = $logFile
        failedChecks = $failedChecks
    }
}

$tier1Env = @{
    OMP              = $candidate.Path
    HOST_EXE         = $hostExe
    OMP_TEST_SESSION = $launcherExe
    OMP_TEST_MODEL   = $tier1Model
    USERPROFILE      = $sandboxHome
    HOME             = $sandboxHome
    LOCALAPPDATA     = $sandboxLocal
}

$tier2Env = @{
    OMP              = $candidate.Path
    HOST_EXE         = $hostExe
    OMP_TEST_SESSION = $launcherExe
    OMP_TEST_MODEL   = $Model
}

$suiteResults = New-Object System.Collections.Generic.List[object]

# ── Tier-1 Suites (Zero Model Calls, Sandboxed Home) ─────────────────────────────────────
$suiteResults.Add((Invoke-Suite -Name 'probe-cli-subcommands' -Tier 'tier1' -FilePath 'node' `
    -Arguments @('scripts/cli-parity/probes/probe-cli-subcommands.mjs', '--model', $tier1Model) -EnvOverrides $tier1Env))

$suiteResults.Add((Invoke-Suite -Name 'bridge-pipe-harness' -Tier 'tier1' -FilePath 'node' `
    -Arguments @('bridge/test/pipe-harness.mjs', '--skip-prompts', '--model', $tier1Model) -EnvOverrides $tier1Env))

$suiteResults.Add((Invoke-Suite -Name 'bridge-host-e2e' -Tier 'tier1' -FilePath 'node' `
    -Arguments @('bridge/test/host-e2e.mjs', '--host', $hostExe, '--model', $tier1Model) -EnvOverrides $tier1Env))

$suiteResults.Add((Invoke-Suite -Name 'probe-dir-bridge' -Tier 'tier1' -FilePath 'node' `
    -Arguments @('scripts/cli-parity/probes/probe-dir-bridge.mjs') -EnvOverrides $tier1Env))

$suiteResults.Add((Invoke-Suite -Name 'probe-usage-handoff' -Tier 'tier1' -FilePath 'node' `
    -Arguments @('scripts/cli-parity/probes/probe-usage-handoff.mjs', '--model', $tier1Model) -EnvOverrides $tier1Env))

$suiteResults.Add((Invoke-Suite -Name 'host-smoke' -Tier 'tier1' -FilePath 'node' `
    -Arguments @('crates/omp-desktop-host/smoke/host-smoke.mjs', '--omp-session') -EnvOverrides $tier1Env))

$suiteResults.Add((Invoke-Suite -Name 'restore-smoke' -Tier 'tier1' -FilePath 'node' `
    -Arguments @('crates/omp-desktop-host/smoke/restore-smoke.mjs') -EnvOverrides $tier1Env))

$suiteResults.Add((Invoke-Suite -Name 'probe-collab-history' -Tier 'tier1' -FilePath 'node' `
    -Arguments @($tsxCli, (Join-Path $repoRoot 'scripts\cli-parity\probes\probe-collab-history.ts')) `
    -EnvOverrides $tier1Env -WorkingDir $collabDir))

# ── Tier-2 Suites (Real E2E Prompts on Cheap Model, Enabled By Default) ──────────────────
if (-not $SkipPrompts) {
    $suiteResults.Add((Invoke-Suite -Name 'bridge-pipe-prompts' -Tier 'tier2' -FilePath 'node' `
        -Arguments @('bridge/test/pipe-harness.mjs', '--model', $Model) -EnvOverrides $tier2Env -TimeoutSec 420))

    $suiteResults.Add((Invoke-Suite -Name 'host-smoke-prompt' -Tier 'tier2' -FilePath 'node' `
        -Arguments @('crates/omp-desktop-host/smoke/host-smoke.mjs', '--omp-session', '--prompt') -EnvOverrides $tier2Env -TimeoutSec 300))

    $suiteResults.Add((Invoke-Suite -Name 'collab-client-e2e' -Tier 'tier2' -FilePath 'node' `
        -Arguments @('scripts/cli-parity/probes/probe-collab-e2e.mjs', '--model', $Model) -EnvOverrides $tier2Env -TimeoutSec 300))
}

# ── Optional Repo Unit Tests ─────────────────────────────────────────────────────────────
if ($WithUnitTests) {
    $suiteResults.Add((Invoke-Suite -Name 'unit-bridge-control' -Tier 'unit' -FilePath 'node' `
        -Arguments @('--test', 'bridge/test/bridge-control.test.mjs') -EnvOverrides @{}))
}

$tier1Suites = @($suiteResults | Where-Object { $_.tier -eq 'tier1' })
$tier2Suites = @($suiteResults | Where-Object { $_.tier -eq 'tier2' })
$tier1Passed = (@($tier1Suites | Where-Object { -not $_.passed }).Count -eq 0)
$tier2Passed = if ($SkipPrompts) { $false } else { (@($tier2Suites | Where-Object { -not $_.passed }).Count -eq 0) }
$allPassed = (@($suiteResults | Where-Object { -not $_.passed }).Count -eq 0)

$failedSurfaces = New-Object System.Collections.Generic.List[object]
foreach ($s in ($suiteResults | Where-Object { -not $_.passed })) {
    $failedSurfaces.Add([PSCustomObject]@{
        suite        = $s.name
        tier         = $s.tier
        surface      = $s.surface
        owners       = $s.owners
        failedChecks = $s.failedChecks
        logFile      = $s.logFile
    })
}

$desktopCommit = (& git -C $repoRoot rev-parse --short HEAD 2>$null | Out-String).Trim()
if (-not $desktopCommit) { $desktopCommit = 'unknown' }
$timestamp = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')

$report = [ordered]@{
    schemaVersion  = 1
    passed         = $allPassed
    timestamp      = $timestamp
    desktopCommit  = $desktopCommit
    skipPrompts    = [bool]$SkipPrompts
    tier1Passed    = $tier1Passed
    tier2Passed    = $tier2Passed
    candidate      = [ordered]@{
        path       = $candidate.Path
        rawVersion = $candidate.RawVersion
        version    = $candidate.Version
        tag        = $candidate.Tag
        sha256     = $candidate.Sha256
        source     = $candidate.Source
    }
    suites         = $suiteResults.ToArray()
    failedSurfaces = $failedSurfaces.ToArray()
}

$reportPath = Join-Path $runRoot 'report.json'
$reportJson = ($report | ConvertTo-Json -Depth 8) + "`n"
[System.IO.File]::WriteAllText($reportPath, $reportJson, $utf8NoBom)
if ($ReportOut) {
    $outParent = Split-Path -Parent $ReportOut
    if ($outParent) { New-Item -ItemType Directory -Force -Path $outParent | Out-Null }
    [System.IO.File]::WriteAllText($ReportOut, $reportJson, $utf8NoBom)
}

if ($allPassed -and $UpdateCompat) {
    $syncResult = & $syncScript -Version $candidate.Version -Sha256 $candidate.Sha256 `
        -DesktopCommit $desktopCommit -VerifiedAt $timestamp -Tier1 $tier1Passed -Tier2 $tier2Passed `
        -RepoRoot $repoRoot
    Write-Host ("Updated omp-cli-compat.json and README.md -> omp {0}" -f $syncResult.SupportedVersion)
}

if (-not $KeepSandbox) {
    Remove-Item -LiteralPath $sandboxHome -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host ''
Write-Host ("=== CLI PARITY SUMMARY: {0} (omp {1}, Tier-1={2}, Tier-2={3}) ===" -f `
    ($(if ($allPassed) { 'PASS' } else { 'FAIL' })), $candidate.Version, $tier1Passed, ($(if ($SkipPrompts) { 'SKIPPED' } else { $tier2Passed })))
Write-Host "Report: $reportPath"
if ($failedSurfaces.Count -gt 0) {
    Write-Host 'Failed surfaces:'
    foreach ($f in $failedSurfaces) {
        Write-Host ("  - {0} [{1}] owners: {2} (log: {3})" -f $f.suite, $f.surface, ($f.owners -join ', '), $f.logFile)
    }
    exit 1
}
exit 0
