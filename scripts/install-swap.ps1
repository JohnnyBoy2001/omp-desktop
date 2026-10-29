<#
.SYNOPSIS
  Release payload helpers for scripts\update-plan.ps1 (the Full update's same-layout swap, which the applier
  `omp-desktop-host --apply-update` performs from the stage). Dot-source it; it defines functions only.

.DESCRIPTION
  Get-RustHostTriple       rustc's host target triple (rustc on PATH, else %CARGO_HOME%\bin).
  Get-ReleasePayload       the files the NSIS installer puts in the install dir, derived from the Tauri configs, each
                           as {Source, Dest} (Dest relative to the install dir).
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
