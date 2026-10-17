#Requires -Version 7.2
# Window/process probe for a running OMP Desktop process tree, used by .omp/skills/omp-desktop-update/scripts/run.ps1.
# Usage: pwsh -NoProfile -File win-probe.ps1 -Action <tree|ports|windows|capture|usage|click|resize> -AppPid <pid>
#          [-Out file.png] [-Seconds 30] [-Name "button name"] [-Width 1000 -Height 700]
param(
  [Parameter(Mandatory)][ValidateSet("tree", "ports", "windows", "capture", "usage", "click", "resize")][string]$Action,
  [Parameter(Mandatory)][int]$AppPid,
  [string]$Out,
  [int]$Seconds = 30,
  [string]$Name,
  [int]$Width,
  [int]$Height
)
$ErrorActionPreference = "Stop"

Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Collections -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class SpikeWin {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  public class Win { public IntPtr Handle; public uint Pid; public string Title; public string Class; public string Rect; }
  public static List<Win> TopLevel(HashSet<uint> pids) {
    var list = new List<Win>();
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (!pids.Contains(pid) || !IsWindowVisible(h)) return true;
      var t = new StringBuilder(512); GetWindowText(h, t, 512);
      var c = new StringBuilder(256); GetClassName(h, c, 256);
      RECT r; GetWindowRect(h, out r);
      list.Add(new Win { Handle = h, Pid = pid, Title = t.ToString(), Class = c.ToString(),
        Rect = String.Format("{0},{1} {2}x{3}", r.L, r.T, r.R - r.L, r.B - r.T) });
      return true;
    }, IntPtr.Zero);
    return list;
  }
  public static int[] Size(IntPtr h) { RECT r; GetWindowRect(h, out r); return new[] { r.R - r.L, r.B - r.T }; }
}
"@

function Get-Tree([int]$root) {
  $all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, CommandLine
  $ids = [System.Collections.Generic.HashSet[uint32]]::new()
  [void]$ids.Add([uint32]$root)
  do {
    $added = $false
    foreach ($p in $all) {
      if ($ids.Contains([uint32]$p.ParentProcessId) -and $ids.Add([uint32]$p.ProcessId)) { $added = $true }
    }
  } while ($added)
  $all | Where-Object { $ids.Contains([uint32]$_.ProcessId) }
}

function Get-Role($cmd) {
  if ($cmd -match "--type=([\w-]+)") { $Matches[1] } elseif ($cmd -match "msedgewebview2") { "browser" } else { "app" }
}

function Get-UserDataDir($cmd) {
  if ($cmd -match '--user-data-dir="?([^"]+?)"?(\s--|$)') { $Matches[1] } else { "" }
}

$tree = @(Get-Tree $AppPid)
$pidSet = [System.Collections.Generic.HashSet[uint32]]::new()
$tree | ForEach-Object { [void]$pidSet.Add([uint32]$_.ProcessId) }

switch ($Action) {
  "tree" {
    $tree | ForEach-Object {
      $port = if ($_.CommandLine -match "--remote-debugging-port=(\d+)") { $Matches[1] } else { "" }
      [pscustomobject]@{
        Pid = $_.ProcessId; Parent = $_.ParentProcessId; Name = $_.Name; Role = Get-Role $_.CommandLine
        DebugPort = $port; UserDataDir = Get-UserDataDir $_.CommandLine
      }
    } | Format-Table -AutoSize | Out-String -Width 400
  }
  "ports" {
    Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
      Where-Object { $pidSet.Contains([uint32]$_.OwningProcess) } |
      ForEach-Object {
        $proc = $tree | Where-Object ProcessId -Eq $_.OwningProcess
        [pscustomobject]@{ Address = $_.LocalAddress; Port = $_.LocalPort; Pid = $_.OwningProcess; Role = Get-Role $proc.CommandLine; UserDataDir = Get-UserDataDir $proc.CommandLine }
      } | Format-Table -AutoSize | Out-String -Width 400
  }
  "windows" {
    [SpikeWin]::TopLevel($pidSet) | Select-Object Pid, Title, Class, Rect | Format-Table -AutoSize | Out-String -Width 400
  }
  "click" {
    # UI Automation: invoke a named button inside the app UI webview (exercises the real UI path).
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
    $win = [SpikeWin]::TopLevel($pidSet) | Where-Object { $_.Title -eq "OMP Desktop" } | Select-Object -First 1
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($win.Handle)
    $cond = [System.Windows.Automation.AndCondition]::new(
      [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty, $Name),
      [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button))
    $button = $null
    for ($i = 0; $i -lt 20 -and -not $button; $i++) {
      $button = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cond)
      if (-not $button) { Start-Sleep -Milliseconds 250 }
    }
    if (-not $button) { throw "button '$Name' not found" }
    $button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
    "invoked '$Name'"
  }
  "resize" {
    $win = [SpikeWin]::TopLevel($pidSet) | Where-Object { $_.Title -eq "OMP Desktop" } | Select-Object -First 1
    [void][SpikeWin]::SetWindowPos($win.Handle, [IntPtr]::Zero, 0, 0, $Width, $Height, 0x0016) # NOMOVE|NOZORDER|NOACTIVATE
    "resized to ${Width}x${Height}"
  }
  "capture" {
    $win = [SpikeWin]::TopLevel($pidSet) | Where-Object { $_.Title -eq "OMP Desktop" } | Select-Object -First 1
    if (-not $win) { throw "OMP Desktop window not found" }
    $size = [SpikeWin]::Size($win.Handle)
    $bmp = [System.Drawing.Bitmap]::new($size[0], $size[1])
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $hdc = $g.GetHdc()
    [void][SpikeWin]::PrintWindow($win.Handle, $hdc, 2) # PW_RENDERFULLCONTENT: includes WebView2 composition
    $g.ReleaseHdc($hdc)
    $g.Dispose()
    $bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
    "captured $Out ($($win.Rect))"
  }
  "usage" {
    $before = @{}
    Get-Process -Id @($pidSet) -ErrorAction SilentlyContinue | ForEach-Object { $before[$_.Id] = $_.TotalProcessorTime.TotalMilliseconds }
    Start-Sleep -Seconds $Seconds
    $procs = Get-Process -Id @($pidSet) -ErrorAction SilentlyContinue
    $cpuMs = 0
    $rows = foreach ($p in $procs) {
      $delta = $p.TotalProcessorTime.TotalMilliseconds - ($before[$p.Id] ?? 0)
      $cpuMs += $delta
      $cmd = ($tree | Where-Object ProcessId -Eq $p.Id).CommandLine
      [pscustomobject]@{
        Pid = $p.Id; Name = $p.ProcessName; Role = Get-Role $cmd
        Profile = if ((Get-UserDataDir $cmd) -match "\\OmpDesktop\\browser\\") { "pane" } elseif ($p.ProcessName -eq "msedgewebview2") { "app-ui" } else { "" }
        WorkingSetMB = [math]::Round($p.WorkingSet64 / 1MB, 1); PrivateMB = [math]::Round($p.PrivateMemorySize64 / 1MB, 1)
        CpuMs = [math]::Round($delta, 0)
      }
    }
    $rows | Sort-Object Profile, Role | Format-Table -AutoSize | Out-String -Width 400
    $cores = [Environment]::ProcessorCount
    "processes={0} workingSetMB={1:N1} privateMB={2:N1} cpuMs={3:N0} over {4}s => avgCpu={5:N2}% of one core, {6:N2}% of {7} cores" -f `
      $procs.Count, (($procs | Measure-Object WorkingSet64 -Sum).Sum / 1MB), (($procs | Measure-Object PrivateMemorySize64 -Sum).Sum / 1MB), `
      $cpuMs, $Seconds, ($cpuMs / ($Seconds * 10)), ($cpuMs / ($Seconds * 10 * $cores)), $cores
  }
}
