# Dot-sourced by build-release.ps1 and update.ps1; the caller defines Invoke-Checked.
#
# app\node_modules is current only when `npm ci` last ran against this exact app\package-lock.json. After `npm ci` the
# lock's SHA-256 goes into node_modules\.omp-lock.sha256, so a pull that changes the lock (for example a new
# dependency) triggers a fresh `npm ci` instead of building against stale packages.

function Get-AppLockHash {
    param([Parameter(Mandatory)][string]$App)
    (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $App 'package-lock.json')).Hash
}

function Test-AppDepsCurrent {
    param([Parameter(Mandatory)][string]$App)
    $stamp = Join-Path $App 'node_modules\.omp-lock.sha256'
    if (-not (Test-Path -LiteralPath (Join-Path $App 'node_modules\.bin\tauri.cmd'))) { return $false }
    if (-not (Test-Path -LiteralPath $stamp -PathType Leaf)) { return $false }
    (Get-Content -Raw -LiteralPath $stamp).Trim() -eq (Get-AppLockHash $App)
}

# Runs `npm ci` in $App (the current directory) unless node_modules is current, then records the lock hash.
function Sync-AppDeps {
    param([Parameter(Mandatory)][string]$App)
    if (Test-AppDepsCurrent $App) { return }
    Invoke-Checked npm @('ci', '--prefer-offline', '--no-audit', '--no-fund')
    Set-Content -NoNewline -LiteralPath (Join-Path $App 'node_modules\.omp-lock.sha256') -Value (Get-AppLockHash $App)
}
