<#
.SYNOPSIS
  Reverses install.ps1: unregisters the usage-handoff extension from every OMP profile and removes the installed copy.

.DESCRIPTION
  Removes the `extensions:` list item naming the install directory from ~/.omp/agent/config.yml and from every
  ~/.omp/profiles/<name>/agent/config.yml (other entries and comments are kept; a list left empty is removed with its
  key). Each changed file is first copied to config.yml.bak-usage-handoff-uninstall. Then deletes the install
  directory unless -KeepFiles is given. Logs under %LOCALAPPDATA%\OmpUsageHandoff\logs are kept.
  Windows PowerShell 5.1 compatible.
#>
[CmdletBinding()]
param(
	[string]$Destination = (Join-Path $env:LOCALAPPDATA 'OmpUsageHandoff\extension'),
	[string]$OmpHome = '',
	[switch]$KeepFiles,
	[switch]$DryRun
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

if (-not $OmpHome) {
	$configDirName = if ($env:PI_CONFIG_DIR) { $env:PI_CONFIG_DIR } else { '.omp' }
	$OmpHome = Join-Path $env:USERPROFILE $configDirName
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

function Remove-ExtensionEntry {
	param([string]$Text, [string]$Entry)
	$newline = if ($Text.Contains("`r`n")) { "`r`n" } else { "`n" }
	$lines = New-Object System.Collections.Generic.List[string]
	$lines.AddRange([string[]]($Text -split "\r?\n"))
	$target = Normalize-Entry $Entry
	$keyIndex = -1
	for ($i = 0; $i -lt $lines.Count; $i++) {
		if ($lines[$i] -match '^extensions\s*:\s*(#.*)?$') { $keyIndex = $i; break }
	}
	if ($keyIndex -lt 0) { return @{ Changed = $false; Text = $Text; Note = 'not registered' } }
	$removed = $false
	$items = 0
	$j = $keyIndex + 1
	while ($j -lt $lines.Count) {
		$line = $lines[$j]
		if ($line -match '^(\s*)-\s*(.*)$') {
			if ($Matches[1].Length -eq 0 -and $j -ne $keyIndex + 1 -and $items -eq 0) { break }
			if ((Normalize-Entry $Matches[2]) -eq $target) { $lines.RemoveAt($j); $removed = $true; continue }
			$items++
			$j++
			continue
		}
		if ($line -match '^\s*$' -or $line -match '^\s+#') { $j++; continue }
		break
	}
	if (-not $removed) { return @{ Changed = $false; Text = $Text; Note = 'not registered' } }
	if ($items -eq 0) { $lines.RemoveAt($keyIndex) }
	return @{ Changed = $true; Text = ($lines -join $newline); Note = $(if ($items -eq 0) { 'removed (list was emptied, key removed)' } else { 'removed' }) }
}

$configs = New-Object System.Collections.Generic.List[object]
$default = Join-Path $OmpHome 'agent\config.yml'
if (Test-Path -LiteralPath $default) { $configs.Add([pscustomobject]@{ Name = '(default)'; Path = $default }) }
$profilesDir = Join-Path $OmpHome 'profiles'
if (Test-Path -LiteralPath $profilesDir) {
	foreach ($dir in Get-ChildItem -LiteralPath $profilesDir -Directory) {
		$file = Join-Path $dir.FullName 'agent\config.yml'
		if (Test-Path -LiteralPath $file) { $configs.Add([pscustomobject]@{ Name = $dir.Name; Path = $file }) }
	}
}

Write-Host "usage-handoff uninstall ($Destination)"
foreach ($config in $configs) {
	$text = [System.IO.File]::ReadAllText($config.Path, $Utf8NoBom)
	if ($text.Length -gt 0 -and $text[0] -eq [char]0xFEFF) { $text = $text.Substring(1) }
	$result = Remove-ExtensionEntry -Text $text -Entry $Destination
	if ($result.Changed -and -not $DryRun) {
		Copy-Item -LiteralPath $config.Path -Destination ($config.Path + '.bak-usage-handoff-uninstall') -Force
		[System.IO.File]::WriteAllText($config.Path, $result.Text, $Utf8NoBom)
	}
	Write-Host ("  {0,-20} {1}{2}" -f $config.Name, $result.Note, $(if ($result.Changed -and $DryRun) { ' (dry run)' } else { '' }))
}
if (-not $KeepFiles -and (Test-Path -LiteralPath $Destination)) {
	if (-not $DryRun) { Remove-Item -LiteralPath $Destination -Recurse -Force }
	Write-Host "  removed $Destination$(if ($DryRun) { ' (dry run)' })"
}
Write-Host "done."
