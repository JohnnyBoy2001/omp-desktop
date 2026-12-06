<#
.SYNOPSIS
  Updates omp-cli-compat.json and the Supported OMP CLI section in README.md.

.DESCRIPTION
  Called after a green parity run (either manually via -UpdateCompat or automatically by the
  30-minute parity watcher when both Tier-1 and Tier-2 pass with zero failures).
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Version,
    [string]$Sha256,
    [string]$DesktopCommit,
    [string]$VerifiedAt,
    [bool]$Tier1 = $true,
    [bool]$Tier2 = $true,
    [string]$Notes = 'Verified by scripts/check-cli-parity.ps1',
    [string]$RepoRoot
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

if (-not $RepoRoot) {
    $RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
}
$compatPath = Join-Path $RepoRoot 'omp-cli-compat.json'
$readmePath = Join-Path $RepoRoot 'README.md'

if (-not (Test-Path -LiteralPath $compatPath -PathType Leaf)) {
    throw "Missing $compatPath"
}
if (-not (Test-Path -LiteralPath $readmePath -PathType Leaf)) {
    throw "Missing $readmePath"
}

$existing = Get-Content -LiteralPath $compatPath -Raw | ConvertFrom-Json
$upstreamRepo = if ($existing.upstreamRepo) { [string]$existing.upstreamRepo } else { 'can1357/oh-my-pi' }

if (-not $DesktopCommit) {
    $DesktopCommit = (& git -C $RepoRoot rev-parse --short HEAD 2>$null | Out-String).Trim()
    if (-not $DesktopCommit) { $DesktopCommit = 'unknown' }
}
if (-not $VerifiedAt) {
    $VerifiedAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
}

$cleanVersion = $Version.TrimStart('v')
$tag = "v$cleanVersion"

$manifest = [ordered]@{
    schemaVersion    = 1
    upstreamRepo     = $upstreamRepo
    supportedVersion = $cleanVersion
    verifiedAt       = $VerifiedAt
    desktopCommit    = $DesktopCommit
    sha256           = if ($Sha256) { $Sha256.ToLowerInvariant() } else { $null }
    verification     = [ordered]@{
        tier1 = $Tier1
        tier2 = $Tier2
        notes = $Notes
    }
}

$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
$jsonText = ($manifest | ConvertTo-Json -Depth 5) + "`n"
[System.IO.File]::WriteAllText($compatPath, $jsonText, $utf8NoBom)

$readme = [System.IO.File]::ReadAllText($readmePath)
$startMarker = '<!-- omp-cli-compat:start -->'
$endMarker = '<!-- omp-cli-compat:end -->'
$startIdx = $readme.IndexOf($startMarker, [System.StringComparison]::Ordinal)
$endIdx = $readme.IndexOf($endMarker, [System.StringComparison]::Ordinal)
if ($startIdx -lt 0 -or $endIdx -lt 0 -or $endIdx -lt $startIdx) {
    throw "README.md is missing '$startMarker' / '$endMarker' markers."
}

$eol = if ($readme.Contains("`r`n")) { "`r`n" } else { "`n" }
$blockLines = @(
    $startMarker,
    "- **Verified ``omp`` CLI version:** ``$cleanVersion`` (upstream [``$upstreamRepo``](https://github.com/$upstreamRepo/releases/tag/$tag))",
    "- **Last verified:** ``$VerifiedAt`` on Desktop commit ``$DesktopCommit``",
    '- **Source of truth:** [`omp-cli-compat.json`](omp-cli-compat.json) — verified with `pwsh -NoProfile -File scripts\check-cli-parity.ps1`',
    $endMarker
)
$replacement = $blockLines -join $eol
$updated = $readme.Substring(0, $startIdx) + $replacement + $readme.Substring($endIdx + $endMarker.Length)
[System.IO.File]::WriteAllText($readmePath, $updated, $utf8NoBom)

[PSCustomObject]@{
    CompatPath       = $compatPath
    ReadmePath       = $readmePath
    SupportedVersion = $cleanVersion
    DesktopCommit    = $DesktopCommit
    VerifiedAt       = $VerifiedAt
}
