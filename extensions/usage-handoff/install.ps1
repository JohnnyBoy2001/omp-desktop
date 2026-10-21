<#
.SYNOPSIS
  Installs the usage-handoff OMP extension and registers it in every OMP profile except the auth-broker vault.

.DESCRIPTION
  Copies the extension sources to a stable directory (default %LOCALAPPDATA%\OmpUsageHandoff\extension) and adds
  that directory to the `extensions:` list of ~/.omp/agent/config.yml and of every
  ~/.omp/profiles/<name>/agent/config.yml except the `auth-broker` profile. Existing entries and comments are kept;
  each config file that is changed is first copied to config.yml.bak-usage-handoff. Running it again only refreshes
  the copied files. A usage-handoff.config.json already in the destination is left untouched.
  Windows PowerShell 5.1 compatible.

.PARAMETER Destination
  Install directory for the extension files.

.PARAMETER OmpHome
  The OMP home directory (default: $env:PI_CONFIG_DIR under the user profile, else ~/.omp).

.PARAMETER DryRun
  Print what would change without writing anything.
#>
[CmdletBinding()]
param(
	[string]$Destination = (Join-Path $env:LOCALAPPDATA 'OmpUsageHandoff\extension'),
	[string]$OmpHome = '',
	[switch]$DryRun
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0

$ExcludedProfiles = @('auth-broker')
$SourceDir = $PSScriptRoot
$SourceFiles = @('index.ts', 'config.ts', 'docs.ts', 'git.ts', 'log.ts', 'transcript.ts', 'usage.ts', 'policy.ts', 'package.json', 'README.md', 'usage-handoff.config.example.json')
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

if (-not $OmpHome) {
	$configDirName = if ($env:PI_CONFIG_DIR) { $env:PI_CONFIG_DIR } else { '.omp' }
	$OmpHome = Join-Path $env:USERPROFILE $configDirName
}

function Get-ProfileConfigs {
	param([string]$Root)
	$list = New-Object System.Collections.Generic.List[object]
	$default = Join-Path $Root 'agent\config.yml'
	if (Test-Path -LiteralPath $default) { $list.Add([pscustomobject]@{ Name = '(default)'; Path = $default }) }
	$profilesDir = Join-Path $Root 'profiles'
	if (Test-Path -LiteralPath $profilesDir) {
		foreach ($dir in Get-ChildItem -LiteralPath $profilesDir -Directory) {
			$file = Join-Path $dir.FullName 'agent\config.yml'
			if (Test-Path -LiteralPath $file) { $list.Add([pscustomobject]@{ Name = $dir.Name; Path = $file }) }
		}
	}
	return $list
}

function Normalize-Entry {
	param([string]$Value)
	$v = $Value.Trim()
	$hash = $v.IndexOf(' #')
	if ($hash -ge 0) { $v = $v.Substring(0, $hash).Trim() }
	if (($v.StartsWith('"') -and $v.EndsWith('"')) -or ($v.StartsWith("'") -and $v.EndsWith("'"))) { $v = $v.Substring(1, $v.Length - 2) }
	$v = $v -replace '\\\\', '\'
	return $v.Replace('/', '\').TrimEnd('\').ToLowerInvariant()
}

# Returns @{ Changed = bool; Text = string; Note = string } for the extensions: list of one YAML document.
function Add-ExtensionEntry {
	param([string]$Text, [string]$Entry)
	$newline = if ($Text.Contains("`r`n")) { "`r`n" } else { "`n" }
	$lines = New-Object System.Collections.Generic.List[string]
	$lines.AddRange([string[]]($Text -split "\r?\n"))
	$target = Normalize-Entry $Entry
	$keyIndex = -1
	for ($i = 0; $i -lt $lines.Count; $i++) {
		if ($lines[$i] -match '^extensions\s*:(.*)$') { $keyIndex = $i; break }
	}
	if ($keyIndex -lt 0) {
		while ($lines.Count -gt 0 -and $lines[$lines.Count - 1] -eq '') { $lines.RemoveAt($lines.Count - 1) }
		$lines.Add('extensions:')
		$lines.Add("  - $Entry")
		$lines.Add('')
		return @{ Changed = $true; Text = ($lines -join $newline); Note = 'created extensions: list' }
	}
	$rest = ($lines[$keyIndex] -replace '^extensions\s*:', '').Trim()
	$restNoComment = ($rest -replace '\s+#.*$', '').Trim()
	if ($restNoComment.StartsWith('[')) {
		# Flow list: rewrite as a block list, keeping its items.
		$inner = $restNoComment.TrimStart('[').TrimEnd(']').Trim()
		$items = @()
		if ($inner) { $items = @($inner -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ }) }
		foreach ($item in $items) { if ((Normalize-Entry $item) -eq $target) { return @{ Changed = $false; Text = $Text; Note = 'already registered' } } }
		$block = New-Object System.Collections.Generic.List[string]
		$block.Add('extensions:')
		foreach ($item in $items) { $block.Add("  - $item") }
		$block.Add("  - $Entry")
		$lines.RemoveAt($keyIndex)
		$lines.InsertRange($keyIndex, $block)
		return @{ Changed = $true; Text = ($lines -join $newline); Note = 'converted flow list and appended' }
	}
	if ($restNoComment) { throw "extensions: has an unsupported inline value '$rest'" }
	$lastItem = -1
	$indent = '  '
	for ($j = $keyIndex + 1; $j -lt $lines.Count; $j++) {
		$line = $lines[$j]
		if ($line -match '^(\s*)-\s*(.*)$') {
			if ($Matches[1].Length -eq 0 -and $lastItem -lt 0 -and $j -ne $keyIndex + 1) { break }
			$indent = $Matches[1]
			if ((Normalize-Entry $Matches[2]) -eq $target) { return @{ Changed = $false; Text = $Text; Note = 'already registered' } }
			$lastItem = $j
			continue
		}
		if ($line -match '^\s*$' -or $line -match '^\s+#') { continue }
		break
	}
	$insertAt = if ($lastItem -ge 0) { $lastItem + 1 } else { $keyIndex + 1 }
	$lines.Insert($insertAt, "$indent- $Entry")
	return @{ Changed = $true; Text = ($lines -join $newline); Note = 'appended' }
}

Write-Host "usage-handoff install"
Write-Host "  source:      $SourceDir"
Write-Host "  destination: $Destination"
Write-Host "  omp home:    $OmpHome"

foreach ($file in $SourceFiles) {
	if (-not (Test-Path -LiteralPath (Join-Path $SourceDir $file))) { throw "missing source file $file in $SourceDir" }
}
if (-not $DryRun) {
	New-Item -ItemType Directory -Force -Path $Destination | Out-Null
	foreach ($file in $SourceFiles) { Copy-Item -LiteralPath (Join-Path $SourceDir $file) -Destination (Join-Path $Destination $file) -Force }
}
Write-Host "  copied $($SourceFiles.Count) files$(if ($DryRun) { ' (dry run)' })"

$entry = (Resolve-Path -LiteralPath $Destination -ErrorAction SilentlyContinue)
$entry = if ($entry) { $entry.ProviderPath } else { $Destination }
$configs = Get-ProfileConfigs -Root $OmpHome
if ($configs.Count -eq 0) { Write-Warning "no OMP config.yml found under $OmpHome" }
foreach ($config in $configs) {
	if ($ExcludedProfiles -contains $config.Name) {
		Write-Host ("  {0,-20} skipped (broker vault profile)" -f $config.Name)
		continue
	}
	$text = [System.IO.File]::ReadAllText($config.Path, $Utf8NoBom)
	if ($text.Length -gt 0 -and $text[0] -eq [char]0xFEFF) { $text = $text.Substring(1) }
	$result = Add-ExtensionEntry -Text $text -Entry $entry
	if ($result.Changed -and -not $DryRun) {
		Copy-Item -LiteralPath $config.Path -Destination ($config.Path + '.bak-usage-handoff') -Force
		[System.IO.File]::WriteAllText($config.Path, $result.Text, $Utf8NoBom)
	}
	Write-Host ("  {0,-20} {1}{2}" -f $config.Name, $result.Note, $(if ($result.Changed -and $DryRun) { ' (dry run)' } else { '' }))
}
Write-Host "done. New omp sessions load the extension; check with /usage-handoff-status."
