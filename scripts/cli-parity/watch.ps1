<#
.SYNOPSIS
  Silent 12-hour watcher that checks for new upstream OMP CLI releases and runs the parity workflow.

.DESCRIPTION
  Designed to run headlessly (no console popups) via Windows Task Scheduler (`install-watcher.ps1`).
  1. Acquires a single-instance file lock under %LOCALAPPDATA%\OmpCliParity\.
  2. Compares `omp-cli-compat.json` (on origin/main) with the latest `can1357/oh-my-pi` release.
  3. If different and not already handled in state.json:
     - Prepares a clean worktree at `<main-repo>\.worktrees\cli-parity-watcher` at `origin/main`.
     - Runs `scripts/check-cli-parity.ps1 -Version <latest>` (Tier-1 + Tier-2).
     - If ALL suites pass: bumps `omp-cli-compat.json` + `README.md`, commits, and pushes directly
       to `origin/main` (unless -DryRun is set).
     - If ANY suite fails: runs `omp -p --session-dir "%LOCALAPPDATA%\OmpCliParity\omp-sessions"`
       with `.omp/skills/omp-cli-parity/SKILL.md` to diagnose, fix on a branch, verify, and open a PR.
#>
[CmdletBinding()]
param(
    [string]$RepoRoot,
    [string]$StateRoot,
    [switch]$Force,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

if (-not $StateRoot) {
    $StateRoot = Join-Path $env:LOCALAPPDATA 'OmpCliParity'
}
$logDir = Join-Path $StateRoot 'logs'
$sessionsDir = Join-Path $StateRoot 'omp-sessions'
$configPath = Join-Path $StateRoot 'config.json'
$statePath = Join-Path $StateRoot 'state.json'
$lockPath = Join-Path $StateRoot 'watcher.lock'
$logPath = Join-Path $logDir 'watcher.log'
New-Item -ItemType Directory -Force -Path $StateRoot, $logDir, $sessionsDir | Out-Null

$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
function Write-Log {
    param([string]$Message)
    $line = "[{0}] {1}" -f (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'), $Message
    [System.IO.File]::AppendAllText($logPath, $line + "`n", $utf8NoBom)
}

# Load persisted repoRoot + sessionDir from installer config if present.
if ((Test-Path -LiteralPath $configPath -PathType Leaf)) {
    $cfg = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
    if (-not $RepoRoot -and $cfg.repoRoot) { $RepoRoot = [string]$cfg.repoRoot }
    if ($cfg.sessionDir) { $sessionsDir = [string]$cfg.sessionDir }
}
if (-not $RepoRoot) {
    $RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
}

# Resolve main working tree root (per AGENTS.md worktree rule: never nest .worktrees inside a linked worktree).
$wtLines = & git -C $RepoRoot worktree list --porcelain 2>$null
$mainRoot = $RepoRoot
foreach ($l in $wtLines) {
    if ($l -like 'worktree *') {
        $mainRoot = $l.Substring('worktree '.Length).Trim()
        break
    }
}

# Acquire exclusive lock so overlapping ticks exit quietly.
$lockStream = $null
try {
    $lockStream = [System.IO.File]::Open($lockPath, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
} catch {
    Write-Log 'Another parity watcher run is already active; skipping tick.'
    exit 0
}

try {
    # Load watcher state (tracks already-processed failing versions so we do not loop every tick).
    $state = [ordered]@{
        lastCheckedAt       = $null
        lastSupported       = $null
        lastUpstream        = $null
        lastAttempted       = $null
        lastOutcome         = $null
    }
    if (Test-Path -LiteralPath $statePath -PathType Leaf) {
        try {
            $loaded = Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json
            foreach ($p in $loaded.PSObject.Properties) { $state[$p.Name] = $p.Value }
        } catch {}
    }

    function Save-State {
        $state['lastCheckedAt'] = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
        [System.IO.File]::WriteAllText($statePath, (($state | ConvertTo-Json -Depth 5) + "`n"), $utf8NoBom)
    }

    # Fetch latest origin/main metadata without touching the user's working tree.
    & git -C $mainRoot fetch origin main --quiet 2>$null
    if ($LASTEXITCODE -ne 0) {
        Write-Log 'git fetch origin main failed; will retry next tick.'
        Save-State
        exit 0
    }

    # Read omp-cli-compat.json from origin/main (fallback to local working tree if not yet merged).
    $compatRaw = (& git -C $mainRoot show 'origin/main:omp-cli-compat.json' 2>$null | Out-String).Trim()
    if (-not $compatRaw) {
        $localCompat = Join-Path $RepoRoot 'omp-cli-compat.json'
        if (-not (Test-Path -LiteralPath $localCompat -PathType Leaf)) {
            Write-Log 'omp-cli-compat.json not found on origin/main or local checkout; skipping.'
            Save-State
            exit 0
        }
        $compatRaw = Get-Content -LiteralPath $localCompat -Raw
    }
    $compat = $compatRaw | ConvertFrom-Json
    $supportedVersion = ([string]$compat.supportedVersion).TrimStart('v')
    $upstreamRepo = if ($compat.upstreamRepo) { [string]$compat.upstreamRepo } else { 'can1357/oh-my-pi' }
    $state['lastSupported'] = $supportedVersion

    # Query latest upstream release tag.
    $latestTag = $null
    try {
        $headers = @{ 'Accept' = 'application/vnd.github+json'; 'User-Agent' = 'omp-desktop-cli-parity-watcher' }
        if ($env:GITHUB_TOKEN) { $headers['Authorization'] = "Bearer $($env:GITHUB_TOKEN)" }
        $rel = Invoke-RestMethod -Uri "https://api.github.com/repos/$upstreamRepo/releases/latest" -Headers $headers -TimeoutSec 20
        $latestTag = [string]$rel.tag_name
    } catch {
        $gh = Get-Command gh -ErrorAction SilentlyContinue
        if ($gh) {
            $raw = & $gh.Source api "repos/$upstreamRepo/releases/latest" --jq '.tag_name' 2>$null
            if ($LASTEXITCODE -eq 0 -and $raw) { $latestTag = ($raw | Out-String).Trim() }
        }
    }
    if (-not $latestTag) {
        Write-Log "Could not query latest release for $upstreamRepo; will retry next tick."
        Save-State
        exit 0
    }
    $latestVersion = $latestTag.TrimStart('v')
    $state['lastUpstream'] = $latestVersion

    if (-not $Force -and $latestVersion -eq $supportedVersion) {
        Write-Log "Up to date: supported=$supportedVersion latest=$latestVersion"
        Save-State
        exit 0
    }
    if (-not $Force -and $state['lastAttempted'] -eq $latestVersion) {
        Write-Log "Already attempted latest=$latestVersion (outcome=$($state['lastOutcome'])); skipping duplicate run."
        Save-State
        exit 0
    }

    Write-Log "New OMP CLI version detected: supported=$supportedVersion -> latest=$latestVersion. Starting parity check."
    $state['lastAttempted'] = $latestVersion
    $state['lastOutcome'] = 'running'
    Save-State

    # Prepare clean dedicated watcher worktree at <mainRoot>\.worktrees\cli-parity-watcher.
    $watcherWt = Join-Path $mainRoot '.worktrees\cli-parity-watcher'
    if (-not (Test-Path -LiteralPath $watcherWt -PathType Container)) {
        New-Item -ItemType Directory -Force -Path (Join-Path $mainRoot '.worktrees') | Out-Null
        & git -C $mainRoot worktree add --detach $watcherWt origin/main 2>&1 | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Failed to create watcher worktree at $watcherWt" }
    } else {
        & git -C $watcherWt reset --hard --quiet origin/main
        & git -C $watcherWt clean -fd --quiet -e .spike-tmp
        & git -C $watcherWt checkout --detach --quiet origin/main
    }

    $parityScript = Join-Path $watcherWt 'scripts\check-cli-parity.ps1'
    if (-not (Test-Path -LiteralPath $parityScript -PathType Leaf)) {
        # Before this branch is merged to main, fall back to the invoking checkout's script.
        $parityScript = Join-Path $RepoRoot 'scripts\check-cli-parity.ps1'
    }

    $reportOut = Join-Path $StateRoot "report-$latestVersion.json"
    $pwsh = (Get-Command pwsh -ErrorAction SilentlyContinue)?.Source
    if (-not $pwsh) { $pwsh = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe' }

    & $pwsh -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $parityScript `
        -Version $latestVersion -ReportOut $reportOut *> (Join-Path $logDir "parity-$latestVersion.log")
    $parityExit = $LASTEXITCODE

    if ($parityExit -eq 0) {
        Write-Log "Parity gate PASSED for omp $latestVersion (Tier-1 + Tier-2 green)."
        if ($DryRun) {
            Write-Log "DryRun enabled: skipping direct bump and push to origin/main."
            $state['lastOutcome'] = 'passed-dryrun'
            Save-State
            exit 0
        }

        $report = Get-Content -LiteralPath $reportOut -Raw | ConvertFrom-Json
        $syncScript = Join-Path $watcherWt 'scripts\cli-parity\sync-compat.ps1'
        if (-not (Test-Path -LiteralPath $syncScript -PathType Leaf)) {
            $syncScript = Join-Path $RepoRoot 'scripts\cli-parity\sync-compat.ps1'
        }
        $verifiedAt = if ($report.timestamp -is [DateTime]) {
            $report.timestamp.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
        } else {
            [string]$report.timestamp
        }
        & $syncScript `
            -Version $latestVersion -Sha256 $report.candidate.sha256 `
            -DesktopCommit $report.desktopCommit -VerifiedAt $verifiedAt `
            -Tier1 ([bool]$report.tier1Passed) -Tier2 ([bool]$report.tier2Passed) `
            -RepoRoot $watcherWt | Out-Null
        & git -C $watcherWt add omp-cli-compat.json README.md
        if ($LASTEXITCODE -ne 0) {
            Write-Log "git add failed after syncing compat for $latestVersion (exit=$LASTEXITCODE)."
            $state['lastOutcome'] = 'commit-failed'
            Save-State
            exit 1
        }
        & git -C $watcherWt commit -m "chore(compat): verify omp $latestVersion parity" --quiet
        if ($LASTEXITCODE -ne 0) {
            Write-Log "git commit failed after syncing compat for $latestVersion (exit=$LASTEXITCODE)."
            $state['lastOutcome'] = 'commit-failed'
            Save-State
            exit 1
        }
        & git -C $watcherWt push origin HEAD:main --quiet
        if ($LASTEXITCODE -eq 0) {
            Write-Log "Directly bumped omp-cli-compat.json + README.md to $latestVersion on origin/main."
            $state['lastOutcome'] = 'bumped-main'
        } else {
            Write-Log "Direct push to origin/main failed (branch protection or race); leaving commit in $watcherWt."
            $state['lastOutcome'] = 'push-failed'
        }
        Save-State
        exit 0
    }

    # Parity gate FAILED -> launch unattended `omp -p` with separate session dir to diagnose, fix, and open PR.
    Write-Log "Parity gate FAILED for omp $latestVersion (exit=$parityExit). Triggering agent fix/PR workflow."
    $state['lastOutcome'] = 'failed-agent-triggered'
    Save-State

    if ($DryRun) {
        Write-Log "DryRun enabled: skipping omp -p agent trigger."
        exit 0
    }

    $ompBin = Join-Path $env:LOCALAPPDATA 'omp\omp.exe'
    if (-not (Test-Path -LiteralPath $ompBin -PathType Leaf)) {
        $ompBin = (Get-Command omp -ErrorAction SilentlyContinue)?.Source
    }
    if (-not $ompBin) {
        Write-Log 'omp executable not found; cannot launch unattended fix agent.'
        exit 1
    }

    $prompt = "Read .omp/skills/omp-cli-parity/SKILL.md and follow it for failing candidate OMP CLI version $latestVersion. " +
        "The failure report is at $reportOut. Diagnose the failures, create branch chore/omp-cli-parity-$latestVersion from origin/main, " +
        "implement the fix, re-run scripts/check-cli-parity.ps1 -Version $latestVersion -UpdateCompat until Tier-1 and Tier-2 pass, " +
        "and open a PR using skill://pr-description."

    $agentLog = Join-Path $logDir "agent-$latestVersion.log"
    Push-Location $watcherWt
    try {
        & $ompBin -p --session-dir $sessionsDir $prompt *> $agentLog
        Write-Log "Unattended parity fix agent exited with code $LASTEXITCODE (log: $agentLog)."
    } finally {
        Pop-Location
    }
} finally {
    if ($lockStream) { $lockStream.Dispose() }
}
