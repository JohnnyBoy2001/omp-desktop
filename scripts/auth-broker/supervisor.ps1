<#
.SYNOPSIS
  Keeps `omp auth-broker serve` running for the shared OMP auth broker.

.DESCRIPTION
  Runs `omp.exe --profile <profile> auth-broker serve --bind=<bind>` and restarts it whenever it exits, with
  exponential backoff (1 s doubling to 60 s; reset after a run of at least 60 s). The child's stdout/stderr and the
  supervisor's own messages are appended to a size-capped, rotating log (<LogDir>\broker.log, broker.1.log, ...).

  Single instance: exits immediately (code 0) when another supervisor in this logon session holds the named mutex,
  or when the broker health endpoint already answers.

  No orphans: the supervisor places itself in a Windows job object with KILL_ON_JOB_CLOSE before starting omp, so
  omp (which inherits the job) is killed whenever the supervisor exits for any reason, including a hard kill. With
  -ExitWithParent (passed by the scheduled-task launcher) it also exits when its parent process goes away, which is
  how stopping the "OMP Auth Broker" task stops omp.

  Installed and started by install.ps1; normally not run by hand. Windows PowerShell 5.1 compatible, ASCII only.
#>
[CmdletBinding()]
param(
    [string]$OmpExe = (Join-Path $env:LOCALAPPDATA 'omp\omp.exe'),
    [string]$BrokerProfile = 'auth-broker',
    [string]$Bind = '127.0.0.1:8765',
    [string]$LogDir = (Join-Path $env:LOCALAPPDATA 'OmpAuthBroker\logs'),
    [long]$MaxLogBytes = 5MB,
    [int]$MaxLogFiles = 5,
    [switch]$ExitWithParent
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$minBackoffSeconds = 1
$maxBackoffSeconds = 60
$stableRunSeconds = 60
$healthUrl = "http://$Bind/v1/healthz"

function Test-BrokerHealth {
    try {
        $request = [System.Net.HttpWebRequest]::Create($healthUrl)
        $request.Proxy = $null
        $request.Timeout = 2000
        $response = $request.GetResponse()
        try { return ([int]$response.StatusCode -eq 200) } finally { $response.Close() }
    } catch {
        return $false
    }
}

$mutexCreated = $false
$mutex = New-Object System.Threading.Mutex($true, 'Local\OmpAuthBrokerSupervisor', [ref]$mutexCreated)
if (-not $mutexCreated) { exit 0 }

Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

namespace OmpAuthBroker {
    public sealed class RotatingLog {
        private readonly object gate = new object();
        private readonly string path;
        private readonly long maxBytes;
        private readonly int maxFiles;
        private StreamWriter writer;

        public RotatingLog(string path, long maxBytes, int maxFiles) {
            this.path = path;
            this.maxBytes = maxBytes;
            this.maxFiles = Math.Max(1, maxFiles);
            Open();
        }

        private void Open() {
            FileStream stream = new FileStream(path, FileMode.Append, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete);
            writer = new StreamWriter(stream, new UTF8Encoding(false));
            writer.AutoFlush = true;
        }

        public void Write(string source, string line) {
            if (line == null) return;
            string text = DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ") + " [" + source + "] " + line;
            lock (gate) {
                try {
                    if (writer.BaseStream.Length >= maxBytes) Rotate();
                    writer.WriteLine(text);
                } catch (IOException) {
                    // Logging must never take the broker down.
                }
            }
        }

        private void Rotate() {
            writer.Dispose();
            try {
                string dir = Path.GetDirectoryName(path);
                string stem = Path.GetFileNameWithoutExtension(path);
                string ext = Path.GetExtension(path);
                Func<int, string> numbered = i => Path.Combine(dir, stem + "." + i + ext);
                if (maxFiles == 1) {
                    File.Delete(path);
                } else {
                    File.Delete(numbered(maxFiles - 1));
                    for (int i = maxFiles - 2; i >= 1; i--) {
                        if (File.Exists(numbered(i))) File.Move(numbered(i), numbered(i + 1));
                    }
                    File.Move(path, numbered(1));
                }
            } catch (IOException) {
            } catch (UnauthorizedAccessException) {
            }
            Open();
        }
    }

    public static class Supervisor {
        [StructLayout(LayoutKind.Sequential)]
        private struct BasicLimitInformation {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct IoCounters {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct ExtendedLimitInformation {
            public BasicLimitInformation BasicLimitInformation;
            public IoCounters IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        private const int JobObjectExtendedLimitInformation = 9;
        private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CreateJobObject(IntPtr attributes, string name);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedLimitInformation info, int length);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

        [DllImport("kernel32.dll")]
        private static extern IntPtr GetCurrentProcess();

        // Deliberately never closed: the kernel closes it when this process exits, which kills every process
        // still in the job (omp and anything it spawned).
        private static IntPtr job = IntPtr.Zero;

        public static void ContainCurrentProcess() {
            if (job != IntPtr.Zero) return;
            IntPtr handle = CreateJobObject(IntPtr.Zero, null);
            if (handle == IntPtr.Zero) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            ExtendedLimitInformation info = new ExtendedLimitInformation();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if (!SetInformationJobObject(handle, JobObjectExtendedLimitInformation, ref info, Marshal.SizeOf(typeof(ExtendedLimitInformation)))) {
                throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            }
            if (!AssignProcessToJobObject(handle, GetCurrentProcess())) {
                throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            }
            job = handle;
        }

        public static Process Start(string exe, string arguments, RotatingLog log) {
            ProcessStartInfo info = new ProcessStartInfo(exe, arguments);
            info.UseShellExecute = false;
            info.CreateNoWindow = true;
            info.RedirectStandardOutput = true;
            info.RedirectStandardError = true;
            info.StandardOutputEncoding = Encoding.UTF8;
            info.StandardErrorEncoding = Encoding.UTF8;
            info.EnvironmentVariables["NO_COLOR"] = "1";
            Process process = new Process();
            process.StartInfo = info;
            process.OutputDataReceived += (sender, e) => log.Write("omp", e.Data);
            process.ErrorDataReceived += (sender, e) => log.Write("omp:err", e.Data);
            process.Start();
            process.BeginOutputReadLine();
            process.BeginErrorReadLine();
            return process;
        }
    }
}
'@

New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$log = New-Object OmpAuthBroker.RotatingLog((Join-Path $LogDir 'broker.log'), $MaxLogBytes, $MaxLogFiles)
function Write-Log([string]$Message) { $log.Write('supervisor', $Message) }

try {
    $parent = $null
    if ($ExitWithParent) {
        $parentId = (Get-CimInstance Win32_Process -Filter "ProcessId=$PID").ParentProcessId
        $parent = Get-Process -Id $parentId -ErrorAction SilentlyContinue
        if (-not $parent) { Write-Log "parent process $parentId already gone; exiting"; exit 0 }
        $null = $parent.Handle # pin a handle so a recycled PID can never be mistaken for the parent
    }
    function Test-ParentGone { return ($null -ne $parent -and $parent.HasExited) }

    # Waits up to $Seconds; returns $true if the parent went away meanwhile.
    function Wait-OrParentGone([int]$Seconds) {
        for ($i = 0; $i -lt $Seconds; $i++) {
            if (Test-ParentGone) { return $true }
            Start-Sleep -Seconds 1
        }
        return (Test-ParentGone)
    }

    if (Test-BrokerHealth) {
        Write-Log "broker already answers at $healthUrl; another instance owns it, exiting"
        exit 0
    }

    [OmpAuthBroker.Supervisor]::ContainCurrentProcess()
    $arguments = "--profile $BrokerProfile auth-broker serve --bind=$Bind"
    Write-Log "supervisor started (pid $PID); command: `"$OmpExe`" $arguments"

    $backoff = $minBackoffSeconds
    while ($true) {
        if (Test-Path -LiteralPath $OmpExe -PathType Leaf) {
            $startedAt = Get-Date
            $child = [OmpAuthBroker.Supervisor]::Start($OmpExe, $arguments, $log)
            Write-Log "omp started (pid $($child.Id))"
            while (-not $child.WaitForExit(1000)) {
                if (Test-ParentGone) {
                    Write-Log 'parent process exited; stopping (job object terminates omp)'
                    exit 0
                }
            }
            $child.WaitForExit() # drain redirected output
            $uptime = [int]((Get-Date) - $startedAt).TotalSeconds
            if ($uptime -ge $stableRunSeconds) { $backoff = $minBackoffSeconds }
            Write-Log "omp (pid $($child.Id)) exited with code $($child.ExitCode) after ${uptime}s; restarting in ${backoff}s"
            $child.Dispose()
        } else {
            Write-Log "omp executable not found at $OmpExe; retrying in ${backoff}s"
        }
        if (Wait-OrParentGone $backoff) {
            Write-Log 'parent process exited; stopping'
            exit 0
        }
        $backoff = [Math]::Min($backoff * 2, $maxBackoffSeconds)
    }
} catch {
    Write-Log "supervisor failed: $($_.Exception.Message)"
    exit 1
}
