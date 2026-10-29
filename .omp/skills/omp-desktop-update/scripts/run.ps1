#Requires -Version 7.2
<#
.SYNOPSIS
  Supervisor for the omp-desktop-update skill. scripts\update.ps1 stays the only updater; this script previews it,
  runs it from a worker that outlives the invoking session, and verifies the result into a private evidence dir.

.DESCRIPTION
  -Preview
      Runs scripts\update.ps1 -WhatIf (passing -Mode, -AllowDirty, -IdleTimeoutSec, -IfBusy when given) and exits with
      its exit code. Creates no directory, registers no task, starts nothing, updates nothing.

  -Mode GuiOnly|Full   (real update; -Mode is mandatory)
      Foreground preflight: refuses test overrides and a dirty tree without -AllowDirty, checks Task Scheduler and the
      tools the task will find on its PATH, creates a current-user-only evidence dir, runs update.ps1 -WhatIf with the
      same options (its nonzero exit is returned), captures a read-only snapshot (inspect.mjs capture), refuses Full
      when host-owned PTYs exist but the host cannot save a restore, prints the affected inventory and the report
      path, then registers and starts a one-shot scheduled task (current user, interactive, limited, no password).
      The task runs this script with -Worker in a new PowerShell process, so the update and its verification survive
      the end of the invoking session (a Full update ends host-owned sessions). Exits 0 once the worker confirms its
      start; report.json then says "running" until the worker finishes.

  -Worker -TaskName <name> -EvidenceDir <dir>   (private; the scheduled task's action)
      Rechecks safety (HEAD, tree fingerprint, overrides), recaptures before.json, runs update.ps1 into update.log and
      keeps its exact exit code, waits for the app, reopens the installed GUI at most once if the GUI or host did not
      come up (recorded), runs inspect.mjs verify and the native GUI checks, writes the final report, then unregisters
      only its own task.

  -VerifyOnly -Mode GuiOnly|Full -Before <abs before.json>
      Read-only: inspect.mjs verify plus native window/capture checks into a new evidence dir. Never updates, schedules,
      starts or activates anything. -HostFile/-InstallDir go to the inspector only (isolated smoke); -InstallDir also
      selects which GUI executable the native checks look for.

  Report status (report.json "status"): scheduled|running while in progress; final blocked (nothing was changed),
  failed, or needs-visual-review (every automated check passed; the screenshot still has to be looked at). There is
  no automatic "working" status.

  Exit codes: -Preview: update.ps1's. Real run: 0 worker started, else 1 or the -WhatIf exit code. -VerifyOnly: 0
  needs-visual-review, 1 otherwise. Worker: 0 needs-visual-review, else 1.
#>
[CmdletBinding()]
param(
    [ValidateSet('GuiOnly', 'Full')][string]$Mode,
    [switch]$Preview,
    [switch]$VerifyOnly,
    [string]$Before,
    [string]$EvidenceDir,
    [switch]$AllowDirty,
    [ValidateRange(0, 86400)][int]$IdleTimeoutSec = 600,
    [ValidateSet('Abort', 'Quit')][string]$IfBusy = 'Abort',
    [string]$HostFile,
    [string]$InstallDir,
    [switch]$Worker,
    [string]$TaskName
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3.0

$bound = $PSBoundParameters
# This file is <repo>\.omp\skills\omp-desktop-update\scripts\run.ps1: scripts -> omp-desktop-update -> skills -> .omp -> repo.
$repo = $PSScriptRoot
foreach ($i in 1..4) { $repo = Split-Path -Parent $repo }
$updater = Join-Path $repo 'scripts\update.ps1'
$winProbe = Join-Path $repo 'app\scripts\win-probe.ps1'
$inspector = Join-Path $PSScriptRoot 'inspect.mjs'
$dataDir = Join-Path $env:LOCALAPPDATA 'OmpDesktop'
$realHostFile = Join-Path $dataDir 'host.json'
$uninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\OMP Desktop'
# The applier moves the files an apply replaced here (the last apply's only); scripts\update.ps1 prints the path.
$prevDir = Join-Path $dataDir 'updates\prev'
$applyStatusFile = Join-Path $dataDir 'updates\status.json'
$taskNamePattern = '^OmpDesktopUpdate-\d{8}-\d{6}-[0-9a-f]{8}$'
$pwshExe = (Get-Process -Id $PID).Path
$script:LogFile = $null
$script:Report = $null
$script:ExitCode = 1

# ---------------------------------------------------------------------------------------------------------------------
# Helpers

function Write-Line {
    param([string]$Message = '', [string]$Color)
    if ($script:LogFile) {
        try { Add-Content -LiteralPath $script:LogFile -Value "[$((Get-Date).ToString('o'))] $Message" } catch { }
    }
    if ($Color) { Write-Host $Message -ForegroundColor $Color } else { Write-Host $Message }
}

# Report/console text is metadata only. This is a backstop for messages the script did not write itself.
function Protect-Text {
    param([AllowNull()][object]$Value, [int]$Max = 400)
    if ($null -eq $Value) { return $null }
    $s = "$Value" -replace '(?i)\b[a-z][a-z0-9+.\-]*://\S+', '<url>'
    $s = $s -replace '(?i)\b(token|secret|password|authorization|bearer|api[_-]?key)\b(\s*[:=]\s*|\s+)\S+', '$1=<redacted>'
    $s = ($s -replace '[\r\n]+', ' ').Trim()
    if ($s.Length -gt $Max) { $s = $s.Substring(0, $Max) + '...' }
    $s
}

function New-Check {
    param([string]$Check, [bool]$Ok, [AllowNull()][string]$Detail)
    [ordered]@{ check = $Check; ok = $Ok; detail = (Protect-Text $Detail) }
}

function Get-Prop {
    param($Object, [string]$Name)
    if ($null -eq $Object) { return $null }
    if ($Object -is [System.Collections.IDictionary]) { return $Object[$Name] }
    $p = $Object.PSObject.Properties[$Name]
    if ($p) { $p.Value } else { $null }
}

function Get-List {
    param($Object, [string]$Name)
    @(Get-Prop $Object $Name | Where-Object { $null -ne $_ })
}

function ConvertTo-DirtyText {
    param($Value)
    if ($Value -is [bool]) { if ($Value) { 'true' } else { 'false' } }
    elseif ("$Value" -ceq 'true' -or "$Value" -ceq 'false') { "$Value" }
    else { $null }
}

function Get-Short {
    param($Commit)
    if ("$Commit".Length -ge 7) { "$Commit".Substring(0, 7) } elseif ($Commit) { "$Commit" } else { 'unknown' }
}

function Test-AbsolutePath {
    param([string]$Path, [string]$Name)
    if (-not $Path -or -not [IO.Path]::IsPathFullyQualified($Path)) { throw "-$Name must be an absolute path" }
    if ($Path.Contains('"')) { throw "-$Name must not contain a double quote" }
    [IO.Path]::GetFullPath($Path).TrimEnd('\')
}

# One command line for Start-Process / a task action. Quotes elements with spaces; a trailing backslash is doubled so
# it cannot escape the closing quote.
function ConvertTo-ArgString {
    param([string[]]$Arguments)
    ($Arguments | ForEach-Object {
            if ($_.Contains('"')) { throw 'an argument contains a double quote' }
            if ($_ -eq '' -or $_ -match '\s') { '"' + ($_ -replace '(\\+)$', '$1$1') + '"' } else { $_ }
        }) -join ' '
}

# Runs a direct child with stdout/stderr redirected to files and waits for THAT process only (its handle), never for
# GUI descendants it may start (the updater relaunches the GUI; the installer launches it with /R). The exit code is
# exact. A timeout kills only our own probe/inspector child; the updater is always waited for (TimeoutSec 0).
function Invoke-Child {
    param([string]$Exe, [string[]]$Arguments, [string]$OutFile, [string]$ErrFile, [int]$TimeoutSec = 0)
    $proc = Start-Process -FilePath $Exe -ArgumentList (ConvertTo-ArgString $Arguments) -WorkingDirectory $repo `
        -RedirectStandardOutput $OutFile -RedirectStandardError $ErrFile -NoNewWindow -PassThru
    $null = $proc.Handle   # keeps ExitCode readable after exit
    if ($TimeoutSec -gt 0) {
        if (-not $proc.WaitForExit($TimeoutSec * 1000)) {
            try { $proc.Kill() } catch { }
            return [pscustomobject]@{ ExitCode = $null; TimedOut = $true; Pid = $proc.Id }
        }
    } else {
        $proc.WaitForExit()
    }
    [pscustomobject]@{ ExitCode = $proc.ExitCode; TimedOut = $false; Pid = $proc.Id }
}

# Reads a log that a relaunched GUI may still hold an inherited handle to.
function Read-TextLines {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) { return @() }
    try {
        $fs = [IO.FileStream]::new($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]'ReadWrite, Delete')
        try { $text = [IO.StreamReader]::new($fs).ReadToEnd() } finally { $fs.Dispose() }
        @($text -split '\r?\n')
    } catch {
        @()
    }
}

function Get-TextHash {
    param([string]$Text)
    $bytes = [Text.Encoding]::UTF8.GetBytes($Text)
    [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)).ToLowerInvariant()
}

function Write-JsonFile {
    param([string]$Path, $Value)
    $tmp = "$Path.tmp"
    [IO.File]::WriteAllText($tmp, ($Value | ConvertTo-Json -Depth 12), [Text.UTF8Encoding]::new($false))
    [IO.File]::Move($tmp, $Path, $true)
}

# Same resolver as scripts\update-plan.ps1 and inspect.mjs: HKCU uninstall InstallLocation (quoted), else the per-user default.
function Get-InstallDir {
    $item = Get-ItemProperty -LiteralPath $uninstallKey -Name InstallLocation -ErrorAction SilentlyContinue
    $dir = if ($item) { "$($item.InstallLocation)".Trim().Trim('"') } else { '' }
    if (-not $dir) { $dir = Join-Path $env:LOCALAPPDATA 'OMP Desktop' }
    $dir.TrimEnd('\')
}

# The live real host's pid from host.json, or $null. Only `pid` is read: the file holds secrets.
function Get-HostPid {
    if (-not (Test-Path -LiteralPath $realHostFile)) { return $null }
    try { $hostPid = [int](Get-Content -LiteralPath $realHostFile -Raw | ConvertFrom-Json).pid } catch { return $null }
    $proc = Get-Process -Id $hostPid -ErrorAction SilentlyContinue
    if ($proc -and $proc.ProcessName -eq 'omp-desktop-host') { $hostPid } else { $null }
}

function Get-InstalledGui {
    param([string]$GuiExe)
    @(Get-Process -Name 'omp-desktop' -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path -ieq $GuiExe })
}

# Read-only git (--no-optional-locks: status does not rewrite the index). Hash tracked diffs and untracked file
# contents so the independent worker refuses source changes made after preflight, including new skill files.
function Get-GitState {
    $head = "$(& git -C $repo --no-optional-locks rev-parse HEAD)".Trim()
    if ($LASTEXITCODE -ne 0 -or $head -cnotmatch '^[0-9a-f]{40}$') { throw "git rev-parse HEAD failed in $repo" }
    $status = @(& git -C $repo --no-optional-locks status --porcelain)
    if ($LASTEXITCODE -ne 0) { throw "git status failed in $repo" }
    $fingerprint = $null
    if ($status.Count) {
        $diff = @(& git -C $repo --no-optional-locks diff --no-ext-diff --binary HEAD)
        if ($LASTEXITCODE -ne 0) { throw "git diff failed in $repo" }
        $untracked = @(& git -C $repo --no-optional-locks ls-files --others --exclude-standard -z)
        if ($LASTEXITCODE -ne 0) { throw "git ls-files failed in $repo" }
        $untrackedHashes = @(foreach ($file in (($untracked -join "`n").Split([char]0) | Where-Object { $_ })) {
                $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $repo $file)).Hash
                "$file $hash"
            })
        $fingerprint = Get-TextHash ((@($status) + '--tracked--' + @($diff) + '--untracked--' + $untrackedHashes) -join "`n")
    }
    [pscustomobject]@{ Head = $head; Dirty = [bool]$status.Count; DirtyCount = $status.Count; Fingerprint = $fingerprint }
}

function Get-EnvOverrideChecks {
    $checks = [Collections.Generic.List[object]]::new()
    $hf = $env:OMP_DESKTOP_HOST_FILE
    $isReal = $false
    if ($hf) { try { $isReal = [IO.Path]::GetFullPath($hf) -ieq [IO.Path]::GetFullPath($realHostFile) } catch { } }
    $checks.Add((New-Check 'env-host-file' (-not $hf -or $isReal) $(if (-not $hf) { 'not set' }
                elseif ($isReal) { 'names the real host file (cleared by update.ps1 for its children)' }
                else { 'OMP_DESKTOP_HOST_FILE names a test host; unset it for a real update' })))
    $checks.Add((New-Check 'env-test-instance' (-not $env:OMP_DESKTOP_INSTANCE) $(if ($env:OMP_DESKTOP_INSTANCE) {
                    'OMP_DESKTOP_INSTANCE is set (test GUI); unset it' } else { 'not set' })))
    $stampSet = [bool]($env:OMP_DESKTOP_BUILD_COMMIT -or $env:OMP_DESKTOP_BUILD_DIRTY)
    $checks.Add((New-Check 'env-build-stamp' (-not $stampSet) $(if ($stampSet) {
                    'OMP_DESKTOP_BUILD_COMMIT/OMP_DESKTOP_BUILD_DIRTY are set; unset them' } else { 'not set' })))
    , $checks
}

function Get-NodeExe {
    $cmd = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $cmd) { throw 'node was not found on PATH (inspect.mjs needs Node >= 24)' }
    $version = "$(& $cmd.Source --version)".Trim()
    if ($version -notmatch '^v(\d+)\.' -or [int]$Matches[1] -lt 24) { throw "inspect.mjs needs Node >= 24 (found '$version')" }
    if (-not (Test-Path -LiteralPath $inspector)) { throw "inspector missing: $inspector" }
    $cmd.Source
}

# The scheduled task gets the PATH stored in the registry, not this session's. The build and the inspector need these.
function Get-TaskPathCheck {
    $dirs = @(@([Environment]::GetEnvironmentVariable('Path', 'Machine'), [Environment]::GetEnvironmentVariable('Path', 'User')) -join ';' -split ';' |
            Where-Object { $_ } | ForEach-Object { [Environment]::ExpandEnvironmentVariables($_.Trim().Trim('"')) })
    $missing = @(foreach ($tool in 'git.exe', 'node.exe', 'npm.cmd', 'cargo.exe') {
            if (-not ($dirs | Where-Object { Test-Path -LiteralPath (Join-Path $_ $tool) } | Select-Object -First 1)) { $tool }
        })
    New-Check 'task-path-tools' (-not $missing.Count) $(if ($missing.Count) {
            "not on the registry PATH the scheduled task gets: $($missing -join ', ')" } else { 'git, node, npm, cargo found on the registry PATH' })
}

function New-PrivateDirectory {
    param([string]$Path)
    if (Test-Path -LiteralPath $Path) { throw "evidence dir already exists: $Path (pass a new -EvidenceDir)" }
    $parent = Split-Path -Parent $Path
    if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent | Out-Null }
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $sec = [Security.AccessControl.DirectorySecurity]::new()
    $sec.SetAccessRuleProtection($true, $false)
    $sec.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,
            [Security.AccessControl.FileSystemRights]::FullControl,
            [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit',
            [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow))
    [IO.FileSystemAclExtensions]::Create([IO.DirectoryInfo]::new($Path), $sec)
}

function Resolve-EvidenceDir {
    param([string]$Suffix = '')
    if ($EvidenceDir) { return (Test-AbsolutePath $EvidenceDir 'EvidenceDir') }
    $base = Join-Path $repo ".spike-tmp\update-$(Get-Date -Format 'yyyyMMdd-HHmmss')$Suffix"
    $dir = $base
    for ($n = 2; Test-Path -LiteralPath $dir; $n++) { $dir = "$base-$n" }
    $dir
}

# ---------------------------------------------------------------------------------------------------------------------
# Snapshot, inventory, inspector

function Get-Inventory {
    param($Snapshot)
    $hostInfo = Get-Prop $Snapshot 'host'
    $ptys = @(Get-List $Snapshot 'ptys')
    $sessions = @(Get-List $Snapshot 'sessions')
    $ptyIds = @($ptys | ForEach-Object { "$(Get-Prop $_ 'ptyId')" })
    $external = @($sessions | Where-Object { $id = Get-Prop $_ 'ptyId'; $null -eq $id -or $ptyIds -notcontains "$id" })
    [ordered]@{
        hostPid = Get-Prop $hostInfo 'pid'
        hostCommit = Get-Prop $hostInfo 'commit'
        hostDirty = ConvertTo-DirtyText (Get-Prop $hostInfo 'dirty')
        restoreSupported = Get-Prop $Snapshot 'restoreSupported'
        ptyCount = $ptys.Count
        ptys = @($ptys | ForEach-Object {
                [ordered]@{ ptyId = Get-Prop $_ 'ptyId'; kind = Get-Prop $_ 'kind'; profile = Get-Prop $_ 'profile'
                    pid = Get-Prop $_ 'pid'; cwd = Get-Prop $_ 'cwd' }
            })
        sessionCount = $sessions.Count
        externalSessionCount = $external.Count
        sessions = @($sessions | ForEach-Object {
                [ordered]@{ instanceId = Get-Prop $_ 'instanceId'; status = Get-Prop $_ 'status'; ptyId = Get-Prop $_ 'ptyId'
                    profile = Get-Prop $_ 'profile'; hadBridge = Get-Prop $_ 'hadBridge'; relayConnected = Get-Prop $_ 'relayConnected'
                    cwd = Get-Prop $_ 'cwd' }
            })
    }
}

function Write-Inventory {
    param($Inv, [string]$RunMode)
    Write-Line 'Affected inventory (read-only snapshot):' Green
    if ($null -eq $Inv.hostPid) {
        Write-Line '  host: not running'
    } else {
        Write-Line "  host: pid $($Inv.hostPid), commit $(Get-Short $Inv.hostCommit), dirty=$($Inv.hostDirty), restore supported: $($Inv.restoreSupported)"
    }
    Write-Line "  host-owned PTYs: $($Inv.ptyCount)"
    foreach ($p in $Inv.ptys) {
        Write-Line ("    pty {0}  kind={1}  profile={2}  pid={3}  cwd={4}" -f $p.ptyId, $p.kind, $p.profile, $p.pid, $p.cwd)
    }
    Write-Line "  live sessions: $($Inv.sessionCount) ($($Inv.externalSessionCount) not host-owned)"
    foreach ($s in $Inv.sessions) {
        Write-Line ("    session {0}  status={1}  pty={2}  profile={3}  bridge={4}  relay={5}" -f $s.instanceId, $s.status,
            $(if ($null -eq $s.ptyId) { 'external' } else { $s.ptyId }), $s.profile, $s.hadBridge, $s.relayConnected)
    }
    if ($RunMode -eq 'GuiOnly') {
        Write-Line '  Effect (GuiOnly): only the installed GUI is stopped, replaced and relaunched; the host and its PTYs keep running. Unsaved Files-tab edits are lost.' Yellow
    } else {
        Write-Line "  Effect (Full): the host saves a restore and quits; all $($Inv.ptyCount) host-owned PTYs end. The new host resumes journal-backed omp sessions in new processes and reopens shells (scrollback only); interrupted turns, background jobs, MCP processes and Collab links do not survive. Sessions not owned by the host keep running and reconnect. This invoking session may end; the scheduled worker continues." Yellow
    }
}

function Invoke-Capture {
    param([string]$NodeExe, [string]$Out, [string]$Dir, [string]$HostFileArg, [string]$InstallDirArg)
    $name = [IO.Path]::GetFileNameWithoutExtension($Out)
    $argv = @($inspector, 'capture', '--out', $Out)
    if ($HostFileArg) { $argv += '--host-file', $HostFileArg }
    if ($InstallDirArg) { $argv += '--install-dir', $InstallDirArg }
    $res = Invoke-Child $NodeExe $argv (Join-Path $Dir "$name.log") (Join-Path $Dir "$name.err.log") 180
    $snap = $null
    if (Test-Path -LiteralPath $Out) { try { $snap = Get-Content -LiteralPath $Out -Raw | ConvertFrom-Json } catch { } }
    $ok = (-not $res.TimedOut) -and $res.ExitCode -eq 0 -and $snap -and (Get-Prop $snap 'status') -eq 'ok'
    $detail = if ($res.TimedOut) { 'inspect.mjs capture timed out after 180 s' }
    elseif (-not $ok) { "inspect.mjs capture failed (exit $($res.ExitCode)): $(Protect-Text (Get-Prop $snap 'error'))" }
    else { "captured $Out" }
    [pscustomobject]@{ Ok = [bool]$ok; Snapshot = $snap; Check = (New-Check 'snapshot-capture' ([bool]$ok) $detail) }
}

# Expected stamp for inspect verify: Full = this checkout (HEAD + dirty); GuiOnly = the BASELINE host stamp, because
# a GUI-only swap leaves the host unchanged.
function Get-ExpectedStamp {
    param($Snapshot, [string]$RunMode, [string]$Head, [bool]$SourceDirty)
    if ($RunMode -eq 'Full') {
        return [ordered]@{ commit = $Head; dirty = $(if ($SourceDirty) { 'true' } else { 'false' }); source = 'checkout HEAD and tree state' }
    }
    $hostInfo = Get-Prop $Snapshot 'host'
    $commit = Get-Prop $hostInfo 'commit'
    $dirty = ConvertTo-DirtyText (Get-Prop $hostInfo 'dirty')
    $source = 'baseline running host stamp'
    # Same rule as inspect.mjs: a baseline with a running host uses its stamp; only a host-less baseline falls back to
    # the installed host's stamp.
    if ($null -eq $hostInfo) {
        $stamp = Get-Prop (Get-Prop $Snapshot 'artifacts') 'hostStamp'
        $commit = Get-Prop $stamp 'commit'
        $dirty = ConvertTo-DirtyText (Get-Prop $stamp 'dirty')
        $source = 'baseline installed host stamp'
    }
    if ("$commit" -cnotmatch '^[0-9a-f]{40}$' -or -not $dirty) { return $null }
    [ordered]@{ commit = "$commit"; dirty = $dirty; source = $source }
}

function Invoke-Health {
    param([string]$NodeExe, [string]$BeforeFile, [string]$RunMode, $Expected, [string]$Dir, [string]$Name = 'health',
        [string]$HostFileArg, [string]$InstallDirArg)
    $out = Join-Path $Dir "$Name.json"
    $result = [ordered]@{ ran = $true; name = $Name; exitCode = $null; timedOut = $false; status = 'error'; passed = $false
        file = $out; log = (Join-Path $Dir "$Name.log"); expected = $Expected; hostPid = $null; checks = @() }
    if (-not $Expected) {
        $result.ran = $false
        $result.status = 'failed'
        $result.checks = @(New-Check 'expected-host-stamp' $false 'the baseline host stamp is unknown, so a GuiOnly verify has nothing to compare against')
        return $result
    }
    $argv = @($inspector, 'verify', '--before', $BeforeFile, '--mode', $RunMode, '--expected-commit', $Expected.commit,
        '--expected-dirty', $Expected.dirty, '--out', $out, '--timeout-sec', '90')
    if ($HostFileArg) { $argv += '--host-file', $HostFileArg }
    if ($InstallDirArg) { $argv += '--install-dir', $InstallDirArg }
    $res = Invoke-Child $NodeExe $argv $result.log (Join-Path $Dir "$Name.err.log") 300
    $result.exitCode = $res.ExitCode
    $result.timedOut = $res.TimedOut
    $json = $null
    if (Test-Path -LiteralPath $out) { try { $json = Get-Content -LiteralPath $out -Raw | ConvertFrom-Json } catch { } }
    if ($json) {
        $result.status = "$(Get-Prop $json 'status')"
        $result.hostPid = Get-Prop (Get-Prop $json 'host') 'pid'
        $result.checks = @(Get-List $json 'checks' | ForEach-Object {
                $d = Get-Prop $_ 'detail'
                if ($null -ne $d -and $d -isnot [string]) { $d = $d | ConvertTo-Json -Compress -Depth 4 }
                New-Check "$(Get-Prop $_ 'check')" ([bool](Get-Prop $_ 'ok')) $d
            })
    }
    $result.passed = (-not $res.TimedOut) -and $res.ExitCode -eq 0 -and $result.status -eq 'passed'
    if (-not $json) {
        $why = if ($res.TimedOut) { 'inspect.mjs verify timed out after 300 s' } else { "inspect.mjs verify wrote no result (exit $($res.ExitCode))" }
        $result.checks = @(New-Check 'inspector' $false $why)
    }
    $result
}

# ---------------------------------------------------------------------------------------------------------------------
# Native GUI checks: installed GUI by full path, Responding, window via win-probe.ps1 -Action windows, screenshot via
# -Action capture (PrintWindow; no activation). A running process alone never passes; a good capture still needs a
# human/agent look (visualReview = pending).

function Test-ImageNonBlank {
    param([string]$Png)
    Add-Type -AssemblyName System.Drawing
    $bmp = [System.Drawing.Bitmap]::FromFile($Png)
    try {
        $colors = [Collections.Generic.HashSet[int]]::new()
        $w = $bmp.Width; $h = $bmp.Height
        for ($y = 0; $y -lt 16; $y++) {
            for ($x = 0; $x -lt 16; $x++) {
                [void]$colors.Add($bmp.GetPixel([int][math]::Floor(($x + 0.5) * $w / 16), [int][math]::Floor(($y + 0.5) * $h / 16)).ToArgb())
            }
        }
        New-Check 'gui-capture-content' ($w -ge 200 -and $h -ge 150 -and $colors.Count -ge 4) "${w}x${h}, $($colors.Count) distinct colors in a 16x16 sample (a blank or tiny image fails)"
    } finally {
        $bmp.Dispose()
    }
}

# Native checks. HostPid is the running host the health check saw (fallback: the real host.json pid); its executable
# must be the installed host, because a dev build can report the same stamp.
function Invoke-NativeChecks {
    param([string]$GuiExe, [string]$HostExe, $HostPid, [string]$Dir, [bool]$Diagnostic = $false)
    $checks = [Collections.Generic.List[object]]::new()
    $native = [ordered]@{ ran = $true; diagnostic = $Diagnostic; guiExe = $GuiExe; hostExe = $HostExe; hostPid = $HostPid
        guiPids = @(); guiPid = $null; windowsFile = $null; checks = $checks }
    $shot = [ordered]@{ path = $null; captured = $false; visualReview = 'not-available' }
    if ($null -eq $HostPid) {
        $checks.Add((New-Check 'host-process-path' $false 'no running host pid to check'))
    } else {
        $hp = Get-Process -Id ([int]$HostPid) -ErrorAction SilentlyContinue
        $hostPath = if ($hp) { $hp.Path } else { $null }
        $checks.Add((New-Check 'host-process-path' ([bool]($hostPath -and $hostPath -ieq $HostExe)) $(if (-not $hp) { "host pid $HostPid is not running" }
                    elseif ($hostPath -ieq $HostExe) { "host pid $HostPid runs $HostExe" }
                    else { "host pid $HostPid runs $(if ($hostPath) { $hostPath } else { 'an unknown exe' }), not $HostExe" })))
    }
    $guis = @(Get-InstalledGui $GuiExe)
    $native.guiPids = @($guis | ForEach-Object { $_.Id })
    $checks.Add((New-Check 'gui-process' ($guis.Count -gt 0) $(if ($guis.Count) { "installed GUI running (pid $($native.guiPids -join ', '))" } else { "no process running $GuiExe" })))
    if (-not $guis.Count) {
        $checks.Add((New-Check 'gui-window' $false 'not attempted: no installed GUI process'))
        $checks.Add((New-Check 'gui-capture' $false 'not attempted: no installed GUI process'))
        return @{ Native = $native; Shot = $shot }
    }

    # The window may appear a few seconds after a relaunch.
    $chosen = $null; $windowLine = $null
    for ($attempt = 0; $attempt -lt 4 -and -not $chosen; $attempt++) {
        if ($attempt) { Start-Sleep -Seconds 5 }
        foreach ($g in @(Get-InstalledGui $GuiExe)) {
            $out = Join-Path $Dir "windows-$($g.Id).txt"
            $res = Invoke-Child $pwshExe @('-NoProfile', '-NonInteractive', '-File', $winProbe, '-Action', 'windows', '-AppPid', "$($g.Id)") $out "$out.err" 60
            if ($res.ExitCode -ne 0) { continue }
            $line = Read-TextLines $out | Where-Object { $_ -match '^\s*\d+\s+OMP Desktop(\s|$)' } | Select-Object -First 1
            if ($line) { $chosen = $g; $windowLine = $line; $native.windowsFile = $out; break }
        }
    }
    if (-not $chosen) {
        $checks.Add((New-Check 'gui-window' $false 'no visible top-level "OMP Desktop" window in any installed GUI process tree (win-probe windows, 4 attempts over ~15 s)'))
        $checks.Add((New-Check 'gui-capture' $false 'not attempted: no window'))
        return @{ Native = $native; Shot = $shot }
    }
    $native.guiPid = $chosen.Id
    $minimized = $windowLine -match '-32000'
    $checks.Add((New-Check 'gui-window' (-not $minimized) $(if ($minimized) { "pid $($chosen.Id): window is minimized" } else { "pid $($chosen.Id): visible 'OMP Desktop' window" })))

    $responding = $true
    for ($i = 0; $i -lt 3; $i++) {
        $p = Get-Process -Id $chosen.Id -ErrorAction SilentlyContinue
        if (-not $p -or -not $p.Responding) { $responding = $false; break }
        Start-Sleep -Seconds 2
    }
    $checks.Add((New-Check 'gui-responding' $responding $(if ($responding) { "pid $($chosen.Id) responding over ~6 s" } else { "pid $($chosen.Id) not responding or exited" })))

    $png = Join-Path $Dir 'gui.png'
    $capOut = Join-Path $Dir 'capture.txt'
    $res = Invoke-Child $pwshExe @('-NoProfile', '-NonInteractive', '-File', $winProbe, '-Action', 'capture', '-AppPid', "$($chosen.Id)", '-Out', $png) $capOut "$capOut.err" 60
    $captured = (-not $res.TimedOut) -and $res.ExitCode -eq 0 -and (Test-Path -LiteralPath $png) -and (Get-Item -LiteralPath $png).Length -gt 0
    $checks.Add((New-Check 'gui-capture' $captured $(if ($captured) { "screenshot written: $png" } elseif ($res.TimedOut) { 'win-probe capture timed out' } else { "win-probe capture failed (exit $($res.ExitCode))" })))
    if ($captured) {
        $shot.path = $png
        $shot.captured = $true
        $shot.visualReview = 'pending'
        try { $checks.Add((Test-ImageNonBlank $png)) } catch { $checks.Add((New-Check 'gui-capture-content' $false "cannot read the screenshot: $($_.Exception.Message)")) }
    }
    @{ Native = $native; Shot = $shot }
}

# ---------------------------------------------------------------------------------------------------------------------
# Report

function New-Report {
    param([string]$RunKind, [string]$Dir, [string]$RunMode)
    $script:Report = [ordered]@{
        schema = 'omp-desktop-update-report/1'
        status = 'preflight'
        statusReason = ''
        phase = 'preflight'
        runKind = $RunKind
        mode = $RunMode
        evidenceDir = $Dir
        reportJson = Join-Path $Dir 'report.json'
        reportMd = Join-Path $Dir 'report.md'
        createdAt = (Get-Date).ToString('o')
        updatedAt = $null
        finishedAt = $null
        repo = [ordered]@{ path = $repo; head = $null; dirty = $null; dirtyCount = $null; allowDirty = [bool]$AllowDirty }
        expected = $null
        options = [ordered]@{ idleTimeoutSec = $IdleTimeoutSec; ifBusy = $IfBusy }
        preflight = [ordered]@{ checks = @(); whatIfExitCode = $null; whatIfLog = $null; snapshot = $null; inventory = $null }
        task = [ordered]@{ name = $null; launch = 'not-attempted'; registered = $false; startRequested = $false; workerConfirmed = $false
            executionLimitHours = $null; lastTaskResult = $null; removal = $null }
        worker = $null
        workerRecheck = [ordered]@{ checks = @(); snapshot = $null; inventory = $null }
        updater = [ordered]@{ ran = $false; exitCode = $null; meaning = $null; log = $null; errLog = $null; messages = @() }
        recovery = [ordered]@{ attempted = $false; reason = $null; guiPid = $null; detail = $null }
        health = [ordered]@{ ran = $false; status = 'not-run'; passed = $false; checks = @() }
        native = [ordered]@{ ran = $false; diagnostic = $false; checks = @() }
        screenshot = [ordered]@{ path = $null; captured = $false; visualReview = 'not-available' }
        verifyContext = $null
        recommendations = @()
        error = $null
    }
}

function Format-Cell {
    param($Value)
    if ($null -eq $Value) { '' } else { ("$Value" -replace '\|', '\|' -replace '[\r\n]+', ' ') }
}

function Add-CheckTable {
    param($Md, $Checks)
    $list = @($Checks | Where-Object { $null -ne $_ })
    if (-not $list.Count) { $Md.Add('_none_'); return }
    $Md.Add('| Check | Result | Detail |')
    $Md.Add('|---|---|---|')
    foreach ($c in $list) {
        $Md.Add("| $(Format-Cell (Get-Prop $c 'check')) | $(if (Get-Prop $c 'ok') { 'pass' } else { '**FAIL**' }) | $(Format-Cell (Get-Prop $c 'detail')) |")
    }
}

function ConvertTo-ReportMarkdown {
    param($R)
    $md = [Collections.Generic.List[string]]::new()
    $md.Add('# OMP Desktop update report')
    $md.Add('')
    $md.Add("**Status: $("$($R.status)".ToUpperInvariant())** - $(Format-Cell $R.statusReason)")
    $md.Add('')
    switch ($R.status) {
        'needs-visual-review' { $md.Add('> Every automated check passed. This is NOT proof that the UI works: open the screenshot and review it. Visual review: **PENDING**.') }
        'failed' { $md.Add('> Do not treat OMP Desktop as updated and working. See the failed checks and recommendations below.') }
        'blocked' { $md.Add('> Nothing was stopped, replaced or installed by this run.') }
        default { $md.Add("> In progress (phase: $($R.phase)). If this does not change, the worker was interrupted: read worker.log in this directory.") }
    }
    $md.Add('')
    $md.Add("- Run: $($R.runKind), mode $($R.mode)")
    $md.Add("- Evidence dir: ``$($R.evidenceDir)``")
    $md.Add("- Created: $($R.createdAt); updated: $($R.updatedAt); finished: $($R.finishedAt)")
    $md.Add("- Checkout: HEAD $($R.repo.head), dirty=$($R.repo.dirty) ($($R.repo.dirtyCount) file(s)), AllowDirty=$($R.repo.allowDirty)")
    if ($R.expected) { $md.Add("- Expected host stamp: commit $($R.expected.commit), dirty=$($R.expected.dirty) ($($R.expected.source))") }
    $md.Add('')
    $md.Add('## Preflight')
    Add-CheckTable $md $R.preflight.checks
    if ($null -ne $R.preflight.whatIfExitCode) { $md.Add(''); $md.Add("update.ps1 -WhatIf exit: $($R.preflight.whatIfExitCode) (``$($R.preflight.whatIfLog)``)") }
    $inv = $R.preflight.inventory
    if ($inv) {
        $md.Add('')
        $md.Add("Snapshot ``$($R.preflight.snapshot)``: host pid $($inv.hostPid), commit $(Get-Short $inv.hostCommit), restore supported $($inv.restoreSupported), $($inv.ptyCount) host-owned PTY(s), $($inv.sessionCount) live session(s) ($($inv.externalSessionCount) not host-owned).")
        foreach ($p in @($inv.ptys)) { $md.Add("- pty $(Format-Cell (Get-Prop $p 'ptyId')) kind=$(Format-Cell (Get-Prop $p 'kind')) profile=$(Format-Cell (Get-Prop $p 'profile')) cwd=``$(Format-Cell (Get-Prop $p 'cwd'))``") }
    }
    if ($R.runKind -eq 'update') {
        $md.Add('')
        $md.Add('## Scheduled task')
        $t = $R.task
        $md.Add("- Name: $($t.name); launch: **$($t.launch)**; registered=$($t.registered); start requested=$($t.startRequested); worker confirmed=$($t.workerConfirmed); execution limit $($t.executionLimitHours) h; last result $($t.lastTaskResult); removal: $($t.removal)")
        if ($R.worker) { $md.Add("- Worker pid $($R.worker.pid), started $($R.worker.startedAt)") }
        $md.Add('')
        $md.Add('## Worker recheck')
        Add-CheckTable $md $R.workerRecheck.checks
        if ($R.workerRecheck.snapshot) { $md.Add(''); $md.Add("Baseline for verification: ``$($R.workerRecheck.snapshot)``") }
        $md.Add('')
        $md.Add('## Updater (scripts/update.ps1)')
        if ($R.updater.ran) {
            $md.Add("- Exit code: **$($R.updater.exitCode)** - $($R.updater.meaning)")
            $md.Add("- Log: ``$($R.updater.log)`` (stderr ``$($R.updater.errLog)``)")
            foreach ($m in @($R.updater.messages)) { $md.Add("- $(Format-Cell $m)") }
        } else {
            $md.Add('Not run.')
        }
        $md.Add('')
        $md.Add('## Recovery')
        if ($R.recovery.attempted) { $md.Add("Reopened the installed GUI once (pid $($R.recovery.guiPid)): $($R.recovery.reason). $($R.recovery.detail)") } else { $md.Add('None.') }
    }
    if ($R.verifyContext) {
        $md.Add('')
        $md.Add('## Verification context')
        $md.Add("Before: ``$($R.verifyContext.before)``")
        Add-CheckTable $md $R.verifyContext.checks
    }
    $md.Add('')
    $md.Add('## Health checks (inspect.mjs verify; host/API/inventory/artifacts, no visual verification)')
    $md.Add("Status: $($R.health.status); exit $(Get-Prop $R.health 'exitCode'); file ``$(Get-Prop $R.health 'file')``")
    Add-CheckTable $md $R.health.checks
    $md.Add('')
    $md.Add("## Native GUI checks$(if ($R.native.diagnostic) { ' (diagnostic only, after a failed/aborted update)' })")
    Add-CheckTable $md $R.native.checks
    $md.Add('')
    $md.Add('## Screenshot')
    if ($R.screenshot.captured) {
        $md.Add("``$($R.screenshot.path)`` - visual review: **$($R.screenshot.visualReview)**. Private: it may show user content; do not copy it elsewhere.")
    } else {
        $md.Add('No screenshot was captured.')
    }
    $md.Add('')
    $md.Add('## Recommendations')
    foreach ($rec in @($R.recommendations)) { $md.Add("- $rec") }
    if ($R.error) { $md.Add(''); $md.Add('## Error'); $md.Add((Format-Cell $R.error)) }
    $md -join "`n"
}

function Save-Report {
    $r = $script:Report
    if (-not $r) { return }
    $r.updatedAt = (Get-Date).ToString('o')
    Write-JsonFile $r.reportJson $r
    $tmp = "$($r.reportMd).tmp"
    [IO.File]::WriteAllText($tmp, (ConvertTo-ReportMarkdown $r), [Text.UTF8Encoding]::new($false))
    [IO.File]::Move($tmp, $r.reportMd, $true)
}

function Get-UpdaterMeaning {
    param($Code)
    switch ($Code) {
        0 { 'completed' }
        1 { 'error, refusal, GuiOnly not eligible, or the applier failed (rolled back when possible; see update.log)' }
        3 { 'sessions still busy after the idle wait (-IfBusy Abort); nothing was stopped, replaced or installed' }
        4 { 'the running host could not save its sessions for restore; nothing was stopped, replaced or installed' }
        default { "unexpected exit code $Code" }
    }
}

function Set-FinalStatus {
    $r = $script:Report
    $failedNames = @(@($r.health.checks) + @($r.native.checks) + @(Get-List $r.verifyContext 'checks') |
            Where-Object { $null -ne $_ -and -not (Get-Prop $_ 'ok') } | ForEach-Object { Get-Prop $_ 'check' })
    if ($r.updater.ran -and $r.updater.exitCode -ne 0) {
        if ($r.updater.exitCode -in 3, 4) {
            $r.status = 'blocked'
            $r.statusReason = "update.ps1 exited $($r.updater.exitCode): $($r.updater.meaning)"
        } else {
            $r.status = 'failed'
            $r.statusReason = "update.ps1 exited $($r.updater.exitCode); the update did not complete"
        }
    } elseif (-not $r.health.passed -or $failedNames.Count -or -not $r.native.ran) {
        $r.status = 'failed'
        $r.statusReason = if ($failedNames.Count) { "failed checks: $($failedNames -join ', ')" } else { "health status '$($r.health.status)'" }
    } else {
        $r.status = 'needs-visual-review'
        $r.statusReason = 'health and native checks passed; screenshot review pending'
    }
}

function Set-Recommendations {
    $r = $script:Report
    $recs = [Collections.Generic.List[string]]::new()
    $code = $r.updater.exitCode
    if ($r.status -eq 'blocked' -and -not $r.updater.ran) {
        $recs.Add("Fix the blocking reason ($($r.statusReason)) and run the skill again; nothing was changed.")
    }
    if ($r.updater.ran -and $code -eq 3) {
        $recs.Add('Sessions were still busy after the idle wait; nothing changed. Re-run later, or choose -IfBusy Quit explicitly (busy turns are interrupted and resume from their last saved message).')
    }
    if ($r.updater.ran -and $code -eq 4) {
        $recs.Add("The running host could not save its sessions for restore; nothing changed. Read the 'restore NOT saved' line in update.log and 'restore: save failed' in $dataDir\logs\host.log, fix the cause, then re-run.")
    }
    if ($r.updater.ran -and $code -notin 0, 3, 4) {
        if ($r.mode -eq 'GuiOnly') {
            $recs.Add("The GUI-only update failed; read update.log and $applyStatusFile (rolledBack). The applier rolls back by itself when the swap fails, the new GUI does not become ready, or it exits within 5 s. Manual rollback: stop the installed GUI, copy $prevDir\omp-desktop.exe over the installed omp-desktop.exe, relaunch it. If the host died during the swap its sessions ended (cannot be undone).")
        } else {
            $recs.Add("The full update failed; read update.log and $applyStatusFile (rolledBack). If it failed after the host quit (installer failure, a failed file swap or a new version that did not become ready, which the applier rolls back from $prevDir and then starts the previous GUI itself), start OMP Desktop from the Start menu if it is not running: the retained restore manifest resumes saved sessions on the next host start. Retrying with update.ps1 -UseInstaller avoids the file swap.")
        }
    }
    if ($r.health.ran -and -not $r.health.passed) {
        $recs.Add("Health verification failed: read the failed checks in $(Get-Prop $r.health 'file'). After a Full update check the 'restore:' summary in $dataDir\logs\host.log. Journal-backed conversations may be resumed through Previous sessions -> Resume; entries without a journal cannot be recovered this way.")
    }
    if ($r.native.ran -and -not $r.native.diagnostic) {
        $nativeFailed = @($r.native.checks | Where-Object { -not (Get-Prop $_ 'ok') })
        if (@($nativeFailed | Where-Object { (Get-Prop $_ 'check') -eq 'host-process-path' }).Count) {
            $recs.Add('The host endpoint/process identity could not be verified. Inspect the recorded PID and actual installed host path without changing host.json or stopping live sessions; do not treat an unreachable inventory as empty.')
        }
        if (@($nativeFailed | Where-Object { (Get-Prop $_ 'check') -like 'gui-*' }).Count) {
            $recs.Add('Native GUI checks failed: make sure the OMP Desktop window is open and not minimized, then re-run read-only verification with -VerifyOnly (see SKILL.md).')
        }
    }
    if ($r.status -eq 'needs-visual-review') {
        $recs.Add("Open $($r.screenshot.path) and confirm the OMP Desktop UI rendered correctly. Until then the update is not confirmed working.")
    }
    if ($r.recovery.attempted) { $recs.Add('The installed GUI was reopened once by the worker; see Recovery. No further restarts were attempted.') }
    $recs.Add('No automatic uninstall, data reset, repeated restart or rollback of a full update was performed.')
    $r.recommendations = @($recs)
}

# ---------------------------------------------------------------------------------------------------------------------
# Scheduled task (current user, interactive, limited, no password, no trigger: started explicitly once)

function Remove-OwnTask {
    param([string]$Name, [string]$Dir)
    if ($Name -cnotmatch $taskNamePattern) { return 'refused: not a task name this script creates' }
    $t = Get-ScheduledTask -TaskPath '\' -TaskName $Name -ErrorAction SilentlyContinue
    if (-not $t) { return 'not found (already removed)' }
    $actionArgs = "$(@($t.Actions)[0].Arguments)"
    if ($actionArgs -notmatch '(^|\s)-Worker(\s|$)' -or $actionArgs.IndexOf($Dir, [StringComparison]::OrdinalIgnoreCase) -lt 0) {
        return 'refused: the task action does not match this run'
    }
    Unregister-ScheduledTask -TaskPath '\' -TaskName $Name -Confirm:$false
    'removed'
}

function Get-SchedulerCheck {
    if (-not (Get-Command Register-ScheduledTask -ErrorAction SilentlyContinue)) {
        return @{ Check = (New-Check 'task-scheduler' $false 'the ScheduledTasks module is unavailable'); Leftover = @() }
    }
    $svc = Get-Service -Name Schedule -ErrorAction SilentlyContinue
    if (-not $svc -or $svc.Status -ne 'Running') {
        return @{ Check = (New-Check 'task-scheduler' $false 'the Task Scheduler service is not running'); Leftover = @() }
    }
    $ours = @(Get-ScheduledTask -TaskPath '\' -ErrorAction SilentlyContinue | Where-Object { $_.TaskName -cmatch $taskNamePattern })
    $running = @($ours | Where-Object { "$($_.State)" -eq 'Running' })
    if ($running.Count) {
        return @{ Check = (New-Check 'task-scheduler' $false "another update worker is running: $($running.TaskName -join ', ')"); Leftover = @() }
    }
    @{ Check = (New-Check 'task-scheduler' $true 'available; no update worker running'); Leftover = @($ours | ForEach-Object { $_.TaskName }) }
}

# ---------------------------------------------------------------------------------------------------------------------
# Modes

function Invoke-Preview {
    foreach ($n in 'VerifyOnly', 'Before', 'EvidenceDir', 'HostFile', 'InstallDir', 'Worker', 'TaskName') {
        if ($bound.ContainsKey($n)) { throw "-$n cannot be combined with -Preview" }
    }
    $argv = @('-NoProfile', '-NonInteractive', '-File', $updater, '-WhatIf')
    if ($Mode) { $argv += '-Mode', $Mode }
    if ($bound.ContainsKey('IdleTimeoutSec')) { $argv += '-IdleTimeoutSec', "$IdleTimeoutSec" }
    if ($bound.ContainsKey('IfBusy')) { $argv += '-IfBusy', $IfBusy }
    if ($AllowDirty) { $argv += '-AllowDirty' }
    & $pwshExe @argv
    $script:ExitCode = $LASTEXITCODE
}

function Invoke-VerifyOnly {
    foreach ($n in 'Preview', 'Worker', 'TaskName', 'AllowDirty', 'IdleTimeoutSec', 'IfBusy') {
        if ($bound.ContainsKey($n)) { throw "-$n cannot be combined with -VerifyOnly" }
    }
    if (-not $Mode) { throw '-VerifyOnly requires -Mode GuiOnly|Full' }
    $beforeFile = Test-AbsolutePath $Before 'Before'
    if (-not (Test-Path -LiteralPath $beforeFile -PathType Leaf)) { throw "-Before not found: $beforeFile" }
    $hostFileArg = if ($HostFile) { Test-AbsolutePath $HostFile 'HostFile' } else { $null }
    $installDirArg = if ($InstallDir) { Test-AbsolutePath $InstallDir 'InstallDir' } else { $null }
    if (-not $hostFileArg -and $env:OMP_DESKTOP_HOST_FILE) {
        $isReal = $false
        try { $isReal = [IO.Path]::GetFullPath($env:OMP_DESKTOP_HOST_FILE) -ieq [IO.Path]::GetFullPath($realHostFile) } catch { }
        if (-not $isReal) { throw 'OMP_DESKTOP_HOST_FILE names a test host: pass it explicitly with -HostFile, or unset it' }
    }
    $nodeExe = Get-NodeExe
    $git = Get-GitState
    $before = Get-Content -LiteralPath $beforeFile -Raw | ConvertFrom-Json
    $dir = Resolve-EvidenceDir '-verify'
    New-PrivateDirectory $dir
    $script:LogFile = Join-Path $dir 'run.log'
    New-Report 'verify-only' $dir $Mode
    $r = $script:Report
    $r.options = $null
    $r.repo.head = $git.Head; $r.repo.dirty = $git.Dirty; $r.repo.dirtyCount = $git.DirtyCount; $r.repo.allowDirty = $null
    $r.phase = 'verify'

    # The run that produced -Before (plan.json next to it, if any) must match this checkout and mode.
    $ctx = [Collections.Generic.List[object]]::new()
    $planFile = Join-Path (Split-Path -Parent $beforeFile) 'plan.json'
    if (Test-Path -LiteralPath $planFile) {
        $plan = Get-Content -LiteralPath $planFile -Raw | ConvertFrom-Json
        $ctx.Add((New-Check 'baseline-run-mode' ((Get-Prop $plan 'mode') -eq $Mode) "baseline run mode $(Get-Prop $plan 'mode'), verifying $Mode"))
        $ctx.Add((New-Check 'baseline-run-checkout' ((Get-Prop $plan 'head') -ceq $git.Head -and [bool](Get-Prop $plan 'dirty') -eq $git.Dirty -and (Get-Prop $plan 'fingerprint') -eq $git.Fingerprint) `
                    "baseline run HEAD $(Get-Short (Get-Prop $plan 'head')) dirty=$(Get-Prop $plan 'dirty'); this checkout HEAD $(Get-Short $git.Head) dirty=$($git.Dirty)"))
    } else {
        $ctx.Add((New-Check 'baseline-run-checkout' $true 'no plan.json next to -Before (standalone baseline); checkout match not checked'))
    }
    $r.verifyContext = [ordered]@{ before = $beforeFile; hostFile = $hostFileArg; installDir = $installDirArg; checks = @($ctx) }
    $r.preflight.snapshot = $beforeFile
    $r.preflight.inventory = Get-Inventory $before
    $r.expected = Get-ExpectedStamp $before $Mode $git.Head $git.Dirty
    Save-Report

    Write-Line "Verifying ($Mode, read-only) against $beforeFile; evidence: $dir"
    $r.health = Invoke-Health $nodeExe $beforeFile $Mode $r.expected $dir 'health' $hostFileArg $installDirArg
    Save-Report
    $instDir = if ($installDirArg) { $installDirArg } else { Get-InstallDir }
    $snapInstall = Get-Prop $before 'installDir'
    $hostExeDir = if ($snapInstall) { "$snapInstall".TrimEnd('\') } else { $instDir }
    $hostPid = $r.health.hostPid
    if ($null -eq $hostPid -and -not $hostFileArg) { $hostPid = Get-HostPid }
    $nat = Invoke-NativeChecks (Join-Path $instDir 'omp-desktop.exe') (Join-Path $hostExeDir 'omp-desktop-host.exe') $hostPid $dir
    $r.native = $nat.Native
    $r.screenshot = $nat.Shot
    Set-FinalStatus
    Set-Recommendations
    $r.phase = 'done'
    $r.finishedAt = (Get-Date).ToString('o')
    Save-Report
    Write-Summary
    $script:ExitCode = if ($r.status -eq 'needs-visual-review') { 0 } else { 1 }
}

function Write-Summary {
    $r = $script:Report
    $color = switch ($r.status) { 'needs-visual-review' { 'Yellow' } default { 'Red' } }
    Write-Line ''
    Write-Line "Status: $($r.status) - $($r.statusReason)" $color
    foreach ($c in @(@($r.health.checks) + @($r.native.checks)) | Where-Object { $null -ne $_ -and -not (Get-Prop $_ 'ok') }) {
        Write-Line "  FAIL $(Get-Prop $c 'check'): $(Get-Prop $c 'detail')" Red
    }
    if ($r.screenshot.captured) { Write-Line "Screenshot (visual review $($r.screenshot.visualReview)): $($r.screenshot.path)" }
    Write-Line "Report: $($r.reportMd)"
    Write-Line "        $($r.reportJson)"
}

function Invoke-Schedule {
    foreach ($n in 'Before', 'HostFile', 'InstallDir', 'TaskName') {
        if ($bound.ContainsKey($n)) { throw "-$n is not allowed for a real update (real host and install only)" }
    }
    if (-not $Mode) { throw 'a real update requires -Mode GuiOnly|Full (choose it from -Preview)' }
    $envChecks = Get-EnvOverrideChecks
    foreach ($c in $envChecks) { if (-not $c.ok) { throw "refused: $($c.detail)" } }
    $git = Get-GitState
    if ($git.Dirty -and -not $AllowDirty) {
        throw "refused: the working tree has $($git.DirtyCount) uncommitted or untracked file(s); commit or stash them, or pass -AllowDirty"
    }
    $nodeExe = Get-NodeExe
    $sched = Get-SchedulerCheck
    if (-not $sched.Check.ok) { throw "refused: $($sched.Check.detail)" }
    $pathCheck = Get-TaskPathCheck
    if (-not $pathCheck.ok) { throw "refused: $($pathCheck.detail)" }

    $dir = Resolve-EvidenceDir
    New-PrivateDirectory $dir
    $script:LogFile = Join-Path $dir 'run.log'
    New-Report 'update' $dir $Mode
    $r = $script:Report
    $r.repo.head = $git.Head; $r.repo.dirty = $git.Dirty; $r.repo.dirtyCount = $git.DirtyCount
    $checks = [Collections.Generic.List[object]]::new()
    foreach ($c in $envChecks) { $checks.Add($c) }
    $checks.Add((New-Check 'tree' $true $(if ($git.Dirty) { "$($git.DirtyCount) dirty file(s), -AllowDirty" } else { 'clean' })))
    $checks.Add($sched.Check)
    if ($sched.Leftover.Count) { $checks.Add((New-Check 'leftover-tasks' $true "not removed (not created by this run): $($sched.Leftover -join ', ')")) }
    $checks.Add($pathCheck)
    $r.preflight.checks = @($checks)
    Save-Report
    Write-Line "Evidence (private): $dir" Green

    # update.ps1 -WhatIf with the exact options the worker will use.
    $whatIfLog = Join-Path $dir 'whatif.log'
    $argv = @('-NoProfile', '-NonInteractive', '-File', $updater, '-WhatIf', '-Mode', $Mode, '-IdleTimeoutSec', "$IdleTimeoutSec", '-IfBusy', $IfBusy)
    if ($AllowDirty) { $argv += '-AllowDirty' }
    $res = Invoke-Child $pwshExe $argv $whatIfLog (Join-Path $dir 'whatif.err.log') 300
    Read-TextLines $whatIfLog | ForEach-Object { Write-Host "  $_" }
    $r.preflight.whatIfExitCode = $res.ExitCode
    $r.preflight.whatIfLog = $whatIfLog
    if ($res.TimedOut -or $res.ExitCode -ne 0) {
        $checks.Add((New-Check 'update-whatif' $false $(if ($res.TimedOut) { 'update.ps1 -WhatIf timed out' } else { "update.ps1 -WhatIf exited $($res.ExitCode)" })))
        $r.preflight.checks = @($checks)
        Stop-Blocked "update.ps1 -WhatIf refused or failed (exit $($res.ExitCode))" $(if ($res.TimedOut) { 1 } else { $res.ExitCode })
        return
    }
    $checks.Add((New-Check 'update-whatif' $true 'update.ps1 -WhatIf exited 0'))

    $snapFile = Join-Path $dir 'preflight-before.json'
    $cap = Invoke-Capture $nodeExe $snapFile $dir
    $checks.Add($cap.Check)
    $r.preflight.checks = @($checks)
    if (-not $cap.Ok) { Stop-Blocked 'the baseline snapshot could not be captured' 1; return }
    $r.preflight.snapshot = $snapFile
    $inv = Get-Inventory $cap.Snapshot
    $r.preflight.inventory = $inv
    if ($Mode -eq 'Full' -and $inv.ptyCount -gt 0 -and $inv.restoreSupported -ne $true) {
        $checks.Add((New-Check 'restore-support' $false "the running host cannot save a restore (host.restore unsupported) and owns $($inv.ptyCount) PTY(s); a Full update would end them with no resume"))
        $r.preflight.checks = @($checks)
        Stop-Blocked 'Full update refused: host-owned PTYs exist but the running host cannot save them for restore' 1
        return
    }
    $checks.Add((New-Check 'restore-support' $true $(if ($Mode -eq 'GuiOnly') { 'GuiOnly keeps the host running' }
                elseif ($inv.ptyCount) { 'the running host supports host.restore' } else { 'no host-owned PTYs to restore' })))
    $r.preflight.checks = @($checks)
    Write-Line ''
    Write-Inventory $inv $Mode

    $name = "OmpDesktopUpdate-$(Get-Date -Format 'yyyyMMdd-HHmmss')-$([guid]::NewGuid().ToString('N').Substring(0, 8))"
    $limit = New-TimeSpan -Seconds (4 * 3600 + $IdleTimeoutSec)
    $plan = [ordered]@{
        schema = 'omp-desktop-update-plan/1'; mode = $Mode; head = $git.Head; dirty = $git.Dirty; dirtyCount = $git.DirtyCount
        fingerprint = $git.Fingerprint; allowDirty = [bool]$AllowDirty; idleTimeoutSec = $IdleTimeoutSec; ifBusy = $IfBusy
        taskName = $name; evidenceDir = $dir; createdAt = (Get-Date).ToString('o'); parentPid = $PID
    }
    Write-JsonFile (Join-Path $dir 'plan.json') $plan
    $r.expected = Get-ExpectedStamp $cap.Snapshot $Mode $git.Head $git.Dirty
    $r.task.name = $name
    $r.task.executionLimitHours = [math]::Round($limit.TotalHours, 2)
    $r.task.launch = 'registering'
    $r.status = 'scheduled'
    $r.statusReason = 'preflight passed; starting the update worker'
    $r.phase = 'scheduling'
    Set-Recommendations
    Save-Report
    Write-Line ''
    Write-Line "Report: $($r.reportMd)" Green
    Write-Line "        $($r.reportJson)" Green
    Write-Line "Scheduling worker task \$name (limit $($r.task.executionLimitHours) h)..."

    $confirmed = $false
    try {
        $actionArgs = ConvertTo-ArgString @('-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-File', $PSCommandPath,
            '-Worker', '-TaskName', $name, '-EvidenceDir', $dir)
        $action = New-ScheduledTaskAction -Execute $pwshExe -Argument $actionArgs -WorkingDirectory $repo
        $principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
        $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -DontStopOnIdleEnd `
            -ExecutionTimeLimit $limit -MultipleInstances IgnoreNew
        $task = New-ScheduledTask -Action $action -Principal $principal -Settings $settings `
            -Description "One-shot OMP Desktop update worker; removes itself when done. Evidence: $dir"
        try {
            Register-ScheduledTask -TaskPath '\' -TaskName $name -InputObject $task | Out-Null
        } catch {
            $r.task.launch = 'register-failed'
            throw "registering the scheduled task failed: $($_.Exception.Message)"
        }
        $r.task.registered = $true
        $r.task.launch = 'registered'
        Save-Report
        try {
            Start-ScheduledTask -TaskPath '\' -TaskName $name
        } catch {
            $r.task.launch = 'start-failed'
            throw "starting the scheduled task failed: $($_.Exception.Message)"
        }
        $r.task.startRequested = $true
        $r.task.launch = 'start-requested'
        $marker = Join-Path $dir 'worker.json'
        for ($i = 0; $i -lt 90 -and -not $confirmed; $i++) {
            if (Test-Path -LiteralPath $marker) { $confirmed = $true } else { Start-Sleep -Seconds 1 }
        }
        if ($confirmed) {
            $r.task.workerConfirmed = $true
            $r.task.launch = 'worker-confirmed'
            Write-Line ''
            Write-Line "Worker started (task \$name). It runs independently of this session and writes the final report." Green
            Write-Line "Poll $($r.reportJson) until status is blocked, failed or needs-visual-review (scheduled/running = in progress)."
            $script:ExitCode = 0
            return
        }
        $info = Get-ScheduledTaskInfo -TaskPath '\' -TaskName $name -ErrorAction SilentlyContinue
        $scheduled = Get-ScheduledTask -TaskPath '\' -TaskName $name -ErrorAction SilentlyContinue
        $state = if ($scheduled) { "$($scheduled.State)" } else { 'not found' }
        if ($info) { $r.task.lastTaskResult = $info.LastTaskResult }
        if ($state -eq 'Running') {
            # The worker may still come up; do not remove a task that is running. The worker owns the report from here.
            $r.task.launch = 'running-unconfirmed'
            Write-Line "The task is running but the worker has not confirmed its start within 90 s. Do not start another update; poll $($r.reportJson)." Yellow
            $confirmed = $true   # leave the task for its worker to remove
            $script:ExitCode = 0
            return
        }
        $r.task.launch = 'worker-not-started'
        throw "the worker did not start (task state '$state', last result $($r.task.lastTaskResult))"
    } finally {
        if (-not $confirmed -and $r.task.registered) {
            try { $r.task.removal = Remove-OwnTask $name $dir } catch { $r.task.removal = "failed: $(Protect-Text $_.Exception.Message)" }
            Save-Report
        }
    }
}

function Stop-Blocked {
    param([string]$Reason, [int]$Code)
    $r = $script:Report
    $r.status = 'blocked'
    $r.statusReason = $Reason
    $r.phase = 'done'
    $r.finishedAt = (Get-Date).ToString('o')
    Set-Recommendations
    Save-Report
    Write-Line "Blocked: $Reason. Nothing was changed. Report: $($r.reportMd)" Red
    $script:ExitCode = if ($Code) { $Code } else { 1 }
}

function Invoke-WorkerRun {
    if ($TaskName -cnotmatch $taskNamePattern) { throw 'invalid -TaskName' }
    $dir = Test-AbsolutePath $EvidenceDir 'EvidenceDir'
    try {
        $plan = Get-Content -LiteralPath (Join-Path $dir 'plan.json') -Raw | ConvertFrom-Json
        if ((Get-Prop $plan 'taskName') -cne $TaskName -or (Get-Prop $plan 'evidenceDir') -ine $dir) { throw 'plan.json does not belong to this task' }
        $script:LogFile = Join-Path $dir 'worker.log'
        $runMode = "$(Get-Prop $plan 'mode')"
        if ($runMode -notin 'GuiOnly', 'Full') { throw 'plan.json has no valid mode' }
        New-Report 'update' $dir $runMode
        $r = $script:Report
        # Keep the foreground preflight record; this worker owns the report from now on.
        $parent = $null
        try { $parent = Get-Content -LiteralPath $r.reportJson -Raw | ConvertFrom-Json -AsHashtable } catch { }
        if ($parent) {
            foreach ($k in 'createdAt', 'preflight', 'task', 'expected') { if ($parent.ContainsKey($k)) { $r[$k] = $parent[$k] } }
        }
        $r.repo.allowDirty = [bool](Get-Prop $plan 'allowDirty')
        $r.options = [ordered]@{ idleTimeoutSec = [int](Get-Prop $plan 'idleTimeoutSec'); ifBusy = "$(Get-Prop $plan 'ifBusy')" }
        $r.task.name = $TaskName
        $r.task.workerConfirmed = $true
        $r.task.startRequested = $true
        $r.task.launch = 'worker-confirmed'
        $r.worker = [ordered]@{ pid = $PID; startedAt = (Get-Date).ToString('o') }
        $r.status = 'running'
        $r.statusReason = 'worker running'
        $r.phase = 'worker-recheck'
        Save-Report
        Write-JsonFile (Join-Path $dir 'worker.json') ([ordered]@{ pid = $PID; startedAt = $r.worker.startedAt; taskName = $TaskName })
        Write-Line "Worker started (pid $PID, task $TaskName, mode $runMode)"
        Invoke-WorkerSteps $plan $runMode $dir
    } catch {
        if ($script:Report) {
            # Nothing is changed before update.ps1 starts, so an error before then is "blocked", after it "failed".
            $script:Report.status = if ($script:Report.updater.ran) { 'failed' } else { 'blocked' }
            $script:Report.statusReason = 'the worker hit an unexpected error'
            $script:Report.error = Protect-Text $_.Exception.Message
        }
        Write-Line "Worker error: $(Protect-Text $_.Exception.Message)"
    } finally {
        if ($script:Report) {
            $r = $script:Report
            $r.phase = 'done'
            $r.finishedAt = (Get-Date).ToString('o')
            Set-Recommendations
            $r.task.removal = 'pending'
            try { Save-Report } catch { }
            try { $r.task.removal = Remove-OwnTask $TaskName $dir } catch { $r.task.removal = "failed: $(Protect-Text $_.Exception.Message)" }
            try { Save-Report } catch { }
            $script:ExitCode = if ($r.status -eq 'needs-visual-review') { 0 } else { 1 }
            Write-Line "Worker finished: $($r.status) - $($r.statusReason)"
        } else {
            try { Remove-OwnTask $TaskName $dir | Out-Null } catch { }
        }
    }
}

function Invoke-WorkerSteps {
    param($Plan, [string]$RunMode, [string]$Dir)
    $r = $script:Report
    # 1. Recheck: overrides, same HEAD and tree as preflight, dirty only with AllowDirty.
    $checks = [Collections.Generic.List[object]]::new()
    foreach ($c in (Get-EnvOverrideChecks)) { $checks.Add($c) }
    $git = Get-GitState
    $r.repo.head = $git.Head; $r.repo.dirty = $git.Dirty; $r.repo.dirtyCount = $git.DirtyCount
    $checks.Add((New-Check 'same-head' ($git.Head -ceq (Get-Prop $Plan 'head')) "HEAD $(Get-Short $git.Head), preflight $(Get-Short (Get-Prop $Plan 'head'))"))
    $checks.Add((New-Check 'same-tree' ($git.Dirty -eq [bool](Get-Prop $Plan 'dirty') -and $git.Fingerprint -eq (Get-Prop $Plan 'fingerprint')) $(if ($git.Dirty) { "$($git.DirtyCount) dirty file(s)" } else { 'clean' })))
    $checks.Add((New-Check 'dirty-allowed' (-not $git.Dirty -or $r.repo.allowDirty) $(if ($git.Dirty -and -not $r.repo.allowDirty) { 'dirty tree without -AllowDirty' } else { 'ok' })))
    $nodeExe = $null
    try { $nodeExe = Get-NodeExe; $checks.Add((New-Check 'node' $true 'Node >= 24 found')) } catch { $checks.Add((New-Check 'node' $false $_.Exception.Message)) }
    $r.workerRecheck.checks = @($checks)
    $failed = @($checks | Where-Object { -not $_.ok })
    if ($failed.Count) {
        $r.status = 'blocked'
        $r.statusReason = "worker safety recheck failed: $(($failed | ForEach-Object { $_.check }) -join ', ')"
        return
    }
    # update.ps1 clears a real-file override for its children; the recovery launch below must not carry it either.
    if ($env:OMP_DESKTOP_HOST_FILE) { [Environment]::SetEnvironmentVariable('OMP_DESKTOP_HOST_FILE', $null) }

    # 2. Fresh baseline immediately before the build.
    $r.phase = 'capture'
    Save-Report
    $beforeFile = Join-Path $Dir 'before.json'
    $cap = Invoke-Capture $nodeExe $beforeFile $Dir
    $checks.Add($cap.Check)
    if ($cap.Ok) {
        $inv = Get-Inventory $cap.Snapshot
        $r.workerRecheck.inventory = $inv
        $r.workerRecheck.snapshot = $beforeFile
        if ($RunMode -eq 'Full' -and $inv.ptyCount -gt 0 -and $inv.restoreSupported -ne $true) {
            $checks.Add((New-Check 'restore-support' $false "the running host cannot save a restore and owns $($inv.ptyCount) PTY(s)"))
        }
        $r.expected = Get-ExpectedStamp $cap.Snapshot $RunMode (Get-Prop $Plan 'head') ([bool](Get-Prop $Plan 'dirty'))
    }
    $r.workerRecheck.checks = @($checks)
    $failed = @($checks | Where-Object { -not $_.ok })
    if ($failed.Count) {
        $r.status = 'blocked'
        $r.statusReason = "worker baseline check failed: $(($failed | ForEach-Object { $_.check }) -join ', ')"
        return
    }

    # 3. The update itself (update.ps1 builds before stopping anything).
    $r.phase = 'update'
    $u = $r.updater
    $u.ran = $true
    $u.log = Join-Path $Dir 'update.log'
    $u.errLog = Join-Path $Dir 'update.err.log'
    $u.startedAt = (Get-Date).ToString('o')
    Save-Report
    $argv = @('-NoProfile', '-NonInteractive', '-File', $updater, '-Mode', $RunMode, '-IdleTimeoutSec', "$($r.options.idleTimeoutSec)", '-IfBusy', $r.options.ifBusy)
    if ($r.repo.allowDirty) { $argv += '-AllowDirty' }
    Write-Line "Running update.ps1 -Mode $RunMode -IdleTimeoutSec $($r.options.idleTimeoutSec) -IfBusy $($r.options.ifBusy)$(if ($r.repo.allowDirty) { ' -AllowDirty' })"
    $res = Invoke-Child $pwshExe $argv $u.log $u.errLog 0
    $u.exitCode = $res.ExitCode
    $u.meaning = Get-UpdaterMeaning $res.ExitCode
    $u.finishedAt = (Get-Date).ToString('o')
    $u.messages = @(Read-TextLines $u.log | Where-Object { $_ -match '^\s*(update\.ps1:|WARNING:)' -or $_ -match 'restore NOT saved' } |
            Select-Object -Last 6 | ForEach-Object { Protect-Text $_ 300 })
    Write-Line "update.ps1 exited $($res.ExitCode): $($u.meaning)"
    Save-Report

    $instDir = Get-InstallDir
    $guiExe = Join-Path $instDir 'omp-desktop.exe'
    $snapInstall = Get-Prop $cap.Snapshot 'installDir'
    $hostExe = Join-Path $(if ($snapInstall) { "$snapInstall".TrimEnd('\') } else { $instDir }) 'omp-desktop-host.exe'
    if ($res.ExitCode -ne 0) {
        # Diagnostics only: no recovery and no health verdict after a failed or aborted update.
        $r.phase = 'native-diagnostics'
        Save-Report
        $nat = Invoke-NativeChecks $guiExe $hostExe (Get-HostPid) $Dir $true
        $r.native = $nat.Native
        $r.screenshot = $nat.Shot
        Set-FinalStatus
        return
    }

    # 4. Wait for the GUI and host; reopen the installed GUI once if either did not come up.
    $r.phase = 'startup-wait'
    Save-Report
    $up = Wait-AppUp $guiExe 45
    if (-not ($up.Gui -and $up.Host)) {
        $r.recovery.attempted = $true
        $r.recovery.reason = "after the update: installed GUI running=$($up.Gui), live host=$($up.Host)"
        if (Test-Path -LiteralPath $guiExe) {
            $p = Start-Process -FilePath $guiExe -WorkingDirectory $instDir -PassThru
            $r.recovery.guiPid = $p.Id
            $up = Wait-AppUp $guiExe 60
            $r.recovery.detail = "after reopening: installed GUI running=$($up.Gui), live host=$($up.Host)"
        } else {
            $r.recovery.detail = "installed GUI missing ($guiExe); not reopened"
        }
        Write-Line "Recovery: $($r.recovery.reason); $($r.recovery.detail)"
        Save-Report
    }

    # 5. Health (inspector) and native GUI checks.
    $r.phase = 'health'
    Save-Report
    $r.health = Invoke-Health $nodeExe $beforeFile $RunMode $r.expected $Dir
    $r.phase = 'native'
    Save-Report
    $hostPid = $r.health.hostPid
    if ($null -eq $hostPid) { $hostPid = Get-HostPid }
    $nat = Invoke-NativeChecks $guiExe $hostExe $hostPid $Dir
    $r.native = $nat.Native
    $r.screenshot = $nat.Shot
    Set-FinalStatus
}

function Wait-AppUp {
    param([string]$GuiExe, [int]$Seconds)
    for ($i = 0; $i -lt $Seconds; $i++) {
        if (@(Get-InstalledGui $GuiExe).Count -and (Get-HostPid)) { return [pscustomobject]@{ Gui = $true; Host = $true } }
        Start-Sleep -Seconds 1
    }
    [pscustomobject]@{ Gui = [bool]@(Get-InstalledGui $GuiExe).Count; Host = [bool](Get-HostPid) }
}

# ---------------------------------------------------------------------------------------------------------------------
# Dispatch

try {
    if (-not (Test-Path -LiteralPath $updater) -or -not (Test-Path -LiteralPath (Join-Path $repo '.git'))) {
        throw "repository root not found from $PSScriptRoot (expected scripts\update.ps1 under $repo)"
    }
    if ($Worker) {
        Invoke-WorkerRun
    } else {
        if ($TaskName) { throw '-TaskName is only used with -Worker' }
        if ($Preview -and $VerifyOnly) { throw '-Preview and -VerifyOnly are exclusive' }
        if ($Preview) { Invoke-Preview }
        elseif ($VerifyOnly) { Invoke-VerifyOnly }
        else { Invoke-Schedule }
    }
} catch {
    $message = Protect-Text $_.Exception.Message
    Write-Line "run.ps1: $message" Red
    $r = $script:Report
    if ($r -and $r.status -notin 'blocked', 'failed', 'needs-visual-review') {
        # Before the worker took over nothing was changed; a VerifyOnly error is a failed verification.
        if ($r.runKind -eq 'update') { $r.status = 'blocked' } else { $r.status = 'failed' }
        $r.statusReason = $message
        $r.error = $message
        $r.phase = 'done'
        $r.finishedAt = (Get-Date).ToString('o')
        try { Set-Recommendations; Save-Report; Write-Line "Report: $($r.reportMd)" } catch { }
    }
    $script:ExitCode = 1
}
exit $script:ExitCode
