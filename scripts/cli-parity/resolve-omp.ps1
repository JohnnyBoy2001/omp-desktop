<#
.SYNOPSIS
  Resolves, downloads (if requested), and SHA-256 verifies a candidate OMP CLI binary.

.DESCRIPTION
  Accepts one of:
    -OmpPath <path>        Explicit local omp.exe / launcher path.
    -Version <ver|latest>  Downloads omp-windows-x64.exe + SHA256SUMS.txt from can1357/oh-my-pi
                           into <repo>\.spike-tmp\cli-parity\cache\<tag>\ and verifies its SHA-256.
    (neither)              Uses %LOCALAPPDATA%\omp\omp.exe or `omp` on PATH.

  Outputs a PSCustomObject: { Path, RawVersion, Version, Tag, Sha256, Source }.
#>
[CmdletBinding()]
param(
    [string]$OmpPath,
    [string]$Version,
    [string]$UpstreamRepo = 'can1357/oh-my-pi',
    [string]$CacheRoot
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
if (-not $CacheRoot) {
    $CacheRoot = Join-Path $repoRoot '.spike-tmp\cli-parity\cache'
}

function Invoke-GitHubReleaseApi {
    param([string]$Repo, [string]$Endpoint)
    $uri = "https://api.github.com/repos/$Repo/$Endpoint"
    $headers = @{
        'Accept'     = 'application/vnd.github+json'
        'User-Agent' = 'omp-desktop-cli-parity'
    }
    if ($env:GITHUB_TOKEN) {
        $headers['Authorization'] = "Bearer $($env:GITHUB_TOKEN)"
    }
    try {
        return Invoke-RestMethod -Uri $uri -Headers $headers -TimeoutSec 30
    } catch {
        # Fallback to authenticated `gh api` when available (avoids anonymous rate limits).
        $gh = Get-Command gh -ErrorAction SilentlyContinue
        if ($gh) {
            $raw = & $gh.Source api "repos/$Repo/$Endpoint" 2>&1
            if ($LASTEXITCODE -eq 0) {
                return ($raw -join "`n") | ConvertFrom-Json
            }
        }
        throw "Failed to query GitHub release API ($uri): $_"
    }
}

function Get-FileSha256Hex {
    param([string]$FilePath)
    return (Get-FileHash -LiteralPath $FilePath -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Parse-OmpVersion {
    param([string]$Executable)
    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = $Executable
    $psi.Arguments = '--version'
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $proc = [System.Diagnostics.Process]::Start($psi)
    if (-not $proc.WaitForExit(15000)) {
        try { $proc.Kill($true) } catch {}
        throw "Timed out running '$Executable --version'"
    }
    $stdout = $proc.StandardOutput.ReadToEnd().Trim()
    $stderr = $proc.StandardError.ReadToEnd().Trim()
    if ($proc.ExitCode -ne 0) {
        throw "'$Executable --version' exited $($proc.ExitCode): $stderr"
    }
    $firstLine = ($stdout -split "`r?`n" | Where-Object { $_.Trim() } | Select-Object -First 1)
    if (-not $firstLine) {
        throw "'$Executable --version' produced empty stdout"
    }
    $ver = if ($firstLine -match '(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)') { $Matches[1] } else { $firstLine }
    return [PSCustomObject]@{
        Raw     = $firstLine
        Version = $ver
    }
}

$resolvedPath = $null
$source = $null
$tag = $null

if ($OmpPath -and $Version) {
    throw 'Specify either -OmpPath or -Version, not both.'
}

if ($OmpPath) {
    if (-not (Test-Path -LiteralPath $OmpPath -PathType Leaf)) {
        throw "Candidate OMP binary not found: $OmpPath"
    }
    $resolvedPath = (Resolve-Path -LiteralPath $OmpPath).Path
    $source = 'local-explicit'
} elseif ($Version) {
    $endpoint = if ($Version -eq 'latest') {
        'releases/latest'
    } else {
        $normalizedTag = if ($Version.StartsWith('v')) { $Version } else { "v$Version" }
        "releases/tags/$normalizedTag"
    }
    $release = Invoke-GitHubReleaseApi -Repo $UpstreamRepo -Endpoint $endpoint
    $tag = [string]$release.tag_name
    if (-not $tag) { throw "GitHub release response missing tag_name for $endpoint" }

    $assetName = 'omp-windows-x64.exe'
    $exeAsset = $release.assets | Where-Object { $_.name -eq $assetName } | Select-Object -First 1
    $sumAsset = $release.assets | Where-Object { $_.name -eq 'SHA256SUMS.txt' } | Select-Object -First 1
    if (-not $exeAsset) { throw "Release $tag is missing asset '$assetName'" }
    if (-not $sumAsset) { throw "Release $tag is missing asset 'SHA256SUMS.txt'" }

    $tagDir = Join-Path $CacheRoot ($tag -replace '[^A-Za-z0-9._-]', '_')
    New-Item -ItemType Directory -Force -Path $tagDir | Out-Null
    $exeDest = Join-Path $tagDir 'omp.exe'
    $sumDest = Join-Path $tagDir 'SHA256SUMS.txt'

    $dlHeaders = @{ 'User-Agent' = 'omp-desktop-cli-parity' }
    if ($env:GITHUB_TOKEN) { $dlHeaders['Authorization'] = "Bearer $($env:GITHUB_TOKEN)" }

    Invoke-WebRequest -Uri $sumAsset.browser_download_url -Headers $dlHeaders -OutFile $sumDest -TimeoutSec 60
    $sumLines = Get-Content -LiteralPath $sumDest
    $expectedHash = $null
    foreach ($line in $sumLines) {
        if ($line -match '^\s*([0-9a-fA-F]{64})\s+\*?(.+?)\s*$') {
            $hash = $Matches[1].ToLowerInvariant()
            $name = $Matches[2].Trim()
            if ($name -eq $assetName) {
                $expectedHash = $hash
                break
            }
        }
    }
    if (-not $expectedHash) {
        throw "SHA256SUMS.txt for $tag does not contain an entry for $assetName"
    }

    $needsDownload = $true
    if (Test-Path -LiteralPath $exeDest -PathType Leaf) {
        if ((Get-FileSha256Hex $exeDest) -eq $expectedHash) {
            $needsDownload = $false
        }
    }
    if ($needsDownload) {
        $tmpExe = "$exeDest.tmp.$PID"
        try {
            Invoke-WebRequest -Uri $exeAsset.browser_download_url -Headers $dlHeaders -OutFile $tmpExe -TimeoutSec 300
            $actualHash = Get-FileSha256Hex $tmpExe
            if ($actualHash -ne $expectedHash) {
                throw "SHA-256 mismatch for $assetName ($tag): expected $expectedHash, got $actualHash"
            }
            Move-Item -LiteralPath $tmpExe -Destination $exeDest -Force
        } finally {
            if (Test-Path -LiteralPath $tmpExe) { Remove-Item -LiteralPath $tmpExe -Force -ErrorAction SilentlyContinue }
        }
    }

    $resolvedPath = (Resolve-Path -LiteralPath $exeDest).Path
    $source = "github:$UpstreamRepo@$tag"
} else {
    $defaultInstalled = if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'omp\omp.exe' } else { $null }
    if ($defaultInstalled -and (Test-Path -LiteralPath $defaultInstalled -PathType Leaf)) {
        $resolvedPath = (Resolve-Path -LiteralPath $defaultInstalled).Path
        $source = 'local-installed'
    } else {
        $cmd = Get-Command omp -ErrorAction SilentlyContinue
        if (-not $cmd) { throw 'Could not find omp.exe in %LOCALAPPDATA%\omp\omp.exe or on PATH. Pass -OmpPath or -Version.' }
        $resolvedPath = $cmd.Source
        $source = 'local-path'
    }
}

$verInfo = Parse-OmpVersion -Executable $resolvedPath
$sha256 = Get-FileSha256Hex -FilePath $resolvedPath
if (-not $tag) { $tag = "v$($verInfo.Version)" }

[PSCustomObject]@{
    Path       = $resolvedPath
    RawVersion = $verInfo.Raw
    Version    = $verInfo.Version
    Tag        = $tag
    Sha256     = $sha256
    Source     = $source
}
