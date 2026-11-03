//! Locating and launching language server programs.
//!
//! Resolution honors `PATHEXT` (npm installs `.cmd` shims) and also probes the global tool folders
//! of dotnet (`%USERPROFILE%\.dotnet\tools`) and npm (`%APPDATA%\npm`, then `npm prefix -g`), since
//! the GUI's `PATH` may predate the install. Rust's `std::process::Command` runs a resolved
//! `.cmd`/`.bat` path through `cmd.exe` with argument escaping itself (Rust ≥ 1.77.2), so shims
//! need no explicit shell.
//!
//! Every server, and every install command, runs in its own kill-on-close job object (Windows):
//! dropping the job — on restart, settings change, the end of an install or GUI exit, including a
//! crash — terminates the whole process tree (`cmd.exe` → `node`, `roslyn-language-server` → its
//! build hosts). Children start suspended and are resumed only once assigned, so no grandchild can
//! escape the job.

use std::{
    ffi::OsString,
    io::Read,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Arc, mpsc},
    time::{Duration, Instant},
};

use parking_lot::Mutex;

use crate::panes::process::{self, Limits, ProcessOutput};

/// `npm prefix -g`, looked up once (and again after an install).
static NPM_PREFIX: Mutex<Option<Option<PathBuf>>> = Mutex::new(None);

const NPM_PREFIX_TIMEOUT: Duration = Duration::from_secs(15);
const INSTALL_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const MAX_INSTALL_OUTPUT: usize = 1024 * 1024;
/// How often an install checks whether its command exited after its output ended.
const INSTALL_POLL: Duration = Duration::from_millis(50);

fn path_exts() -> Vec<String> {
    if !cfg!(windows) {
        return vec![String::new()];
    }
    let exts: Vec<String> = std::env::var("PATHEXT")
        .unwrap_or_default()
        .split(';')
        .map(|ext| ext.trim().to_lowercase())
        .filter(|ext| ext.starts_with('.'))
        .collect();
    if exts.is_empty() {
        [".com", ".exe", ".bat", ".cmd"].map(String::from).to_vec()
    } else {
        exts
    }
}

/// `dir/name` with each executable extension (or as given when `name` already has one).
fn find_in(dir: &Path, name: &str, exts: &[String]) -> Option<PathBuf> {
    let has_ext = Path::new(name).extension().is_some_and(|ext| {
        let ext = format!(".{}", ext.to_string_lossy().to_lowercase());
        exts.contains(&ext)
    });
    if has_ext || exts.iter().all(String::is_empty) {
        let path = dir.join(name);
        return path.is_file().then_some(path);
    }
    exts.iter()
        .map(|ext| dir.join(format!("{name}{ext}")))
        .find(|path| path.is_file())
}

fn path_dirs() -> Vec<PathBuf> {
    std::env::var_os("PATH")
        .map(|path| std::env::split_paths(&path).collect())
        .unwrap_or_default()
}

fn env_dir(key: &str, rel: &[&str]) -> Option<PathBuf> {
    let base: OsString = std::env::var_os(key).filter(|v| !v.is_empty())?;
    let mut dir = PathBuf::from(base);
    dir.extend(rel);
    Some(dir)
}

fn npm_prefix() -> Option<PathBuf> {
    let mut cached = NPM_PREFIX.lock();
    if let Some(prefix) = cached.as_ref() {
        return prefix.clone();
    }
    let exts = path_exts();
    let prefix = path_dirs()
        .iter()
        .find_map(|dir| find_in(dir, "npm", &exts))
        .and_then(|npm| {
            let mut command = Command::new(npm);
            command.args(["prefix", "-g"]);
            process::run(command, 64 * 1024, &Limits::timeout(NPM_PREFIX_TIMEOUT)).ok()
        })
        .filter(ProcessOutput::ok)
        .map(|out| PathBuf::from(out.stdout_text().trim()))
        .filter(|dir| dir.is_absolute())
        // Global shims live in the prefix itself on Windows and in `<prefix>/bin` elsewhere.
        .map(|dir| if cfg!(windows) { dir } else { dir.join("bin") });
    *cached = Some(prefix.clone());
    prefix
}

/// Drops the cached `npm prefix -g` so the next lookup asks npm again.
pub fn forget_npm_prefix() {
    *NPM_PREFIX.lock() = None;
}

/// Absolute path of `command`: as given when absolute, else the first hit on `PATH`, in the
/// dotnet and npm global tool folders.
pub fn find_program(command: &str) -> Option<PathBuf> {
    let exts = path_exts();
    let given = Path::new(command);
    if given.is_absolute() {
        return find_in(given.parent()?, given.file_name()?.to_str()?, &exts);
    }
    if given.components().count() != 1 {
        return None;
    }
    let fixed = path_dirs()
        .into_iter()
        .chain(env_dir("USERPROFILE", &[".dotnet", "tools"]))
        .chain(env_dir("HOME", &[".dotnet", "tools"]))
        .chain(env_dir("APPDATA", &["npm"]));
    for dir in fixed {
        if let Some(found) = find_in(&dir, command, &exts) {
            return Some(found);
        }
    }
    find_in(&npm_prefix()?, command, &exts)
}

/// A kill-on-close job object owning one process tree (a server or an install command).
#[cfg(windows)]
pub struct Job(windows_sys::Win32::Foundation::HANDLE);

// SAFETY: a job handle is a process-wide kernel handle usable from any thread.
#[cfg(windows)]
unsafe impl Send for Job {}
#[cfg(windows)]
unsafe impl Sync for Job {}

#[cfg(windows)]
impl Job {
    pub fn new() -> std::io::Result<Self> {
        use windows_sys::Win32::System::JobObjects::{
            CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
            SetInformationJobObject,
        };
        // SAFETY: null attributes and name create an anonymous, non-inheritable job.
        let handle = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if handle.is_null() {
            return Err(std::io::Error::last_os_error());
        }
        let job = Self(handle);
        // SAFETY: all-zero is a valid JOBOBJECT_EXTENDED_LIMIT_INFORMATION (plain integers).
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // SAFETY: `info` is a live struct of the size passed.
        let ok = unsafe {
            SetInformationJobObject(
                job.0,
                JobObjectExtendedLimitInformation,
                (&raw const info).cast(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if ok == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(job)
    }

    fn assign(&self, child: &Child) -> std::io::Result<()> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;
        // SAFETY: both handles are open for the duration of the call.
        if unsafe { AssignProcessToJobObject(self.0, child.as_raw_handle()) } == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }

    /// Kills every process in the job now.
    pub fn terminate(&self) {
        use windows_sys::Win32::System::JobObjects::TerminateJobObject;
        // SAFETY: the handle is owned and open.
        unsafe { TerminateJobObject(self.0, 1) };
    }
}

#[cfg(windows)]
impl Drop for Job {
    fn drop(&mut self) {
        // SAFETY: the handle is owned and closed exactly once; closing the last handle of a
        // kill-on-close job terminates every process in it.
        unsafe { windows_sys::Win32::Foundation::CloseHandle(self.0) };
    }
}

/// Resumes every thread of the suspended process `pid` (a fresh process has only its main
/// thread; std does not hand out its handle).
#[cfg(windows)]
fn resume(pid: u32) -> std::io::Result<()> {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, INVALID_HANDLE_VALUE},
        System::{
            Diagnostics::ToolHelp::{
                CreateToolhelp32Snapshot, TH32CS_SNAPTHREAD, THREADENTRY32, Thread32First,
                Thread32Next,
            },
            Threading::{OpenThread, ResumeThread, THREAD_SUSPEND_RESUME},
        },
    };
    // SAFETY: plain Win32 calls on handles owned by this function; `entry` is sized correctly.
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return Err(std::io::Error::last_os_error());
        }
        let mut entry: THREADENTRY32 = std::mem::zeroed();
        entry.dwSize = size_of::<THREADENTRY32>() as u32;
        let mut resumed = 0;
        let mut more = Thread32First(snapshot, &mut entry) != 0;
        while more {
            if entry.th32OwnerProcessID == pid {
                let thread = OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID);
                if !thread.is_null() {
                    if ResumeThread(thread) != u32::MAX {
                        resumed += 1;
                    }
                    CloseHandle(thread);
                }
            }
            more = Thread32Next(snapshot, &mut entry) != 0;
        }
        CloseHandle(snapshot);
        if resumed == 0 {
            return Err(std::io::Error::other(format!(
                "could not resume process {pid}"
            )));
        }
    }
    Ok(())
}

#[cfg(not(windows))]
pub struct Job;

#[cfg(not(windows))]
impl Job {
    pub fn terminate(&self) {}
}

/// Spawns `command` (no console window) inside a new job; dropping the job kills the tree.
pub fn spawn_in_job(command: &mut Command) -> std::io::Result<(Child, Job)> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::System::Threading::CREATE_SUSPENDED;
        command.creation_flags(process::CREATE_NO_WINDOW | CREATE_SUSPENDED);
        let job = Job::new()?;
        let mut child = command.spawn()?;
        if let Err(err) = job.assign(&child).and_then(|()| resume(child.id())) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(err);
        }
        Ok((child, job))
    }
    #[cfg(not(windows))]
    {
        Ok((command.spawn()?, Job))
    }
}

/// Output of an install command.
pub struct InstallOutput {
    /// Exit code 0 and neither limit hit.
    pub success: bool,
    /// Stdout and stderr interleaved as they arrived, at most `MAX_INSTALL_OUTPUT` bytes.
    pub output: String,
    pub timed_out: bool,
    pub truncated: bool,
}

/// Runs a configured install command line through the shell (`cmd /d /s /c "<line>"`) in the
/// user's profile folder, in its own job (see [`run_in_job`]).
pub fn run_install(line: &str) -> std::io::Result<InstallOutput> {
    #[cfg(windows)]
    let mut command = {
        use std::os::windows::process::CommandExt;
        let shell = std::env::var_os("ComSpec").unwrap_or_else(|| "cmd.exe".into());
        let mut command = Command::new(shell);
        command
            .args(["/d", "/s", "/c"])
            .raw_arg(format!("\"{line}\""));
        command
    };
    #[cfg(not(windows))]
    let mut command = {
        let mut command = Command::new("sh");
        command.args(["-c", line]);
        command
    };
    if let Some(home) = env_dir("USERPROFILE", &[]).or_else(|| env_dir("HOME", &[])) {
        command.current_dir(home);
    }
    run_in_job(command, INSTALL_TIMEOUT, MAX_INSTALL_OUTPUT)
}

/// Runs `command` (stdin closed) in a new kill-on-close job, collecting its output. Past `timeout`
/// or `max_output` bytes the whole process tree is killed, and the job is closed on return, so
/// nothing the command started outlives the run; the GUI exiting meanwhile closes it too.
fn run_in_job(
    mut command: Command,
    timeout: Duration,
    max_output: usize,
) -> std::io::Result<InstallOutput> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let deadline = Instant::now() + timeout;
    let (mut child, job) = spawn_in_job(&mut command)?;
    let output = Arc::new(Mutex::new(Vec::new()));
    // One message per stream: `true` = the output limit was reached, `false` = end of stream.
    let (events, ended) = mpsc::channel::<bool>();
    let streams: [Box<dyn Read + Send>; 2] = [
        Box::new(child.stdout.take().expect("piped stdout")),
        Box::new(child.stderr.take().expect("piped stderr")),
    ];
    for mut stream in streams {
        let output = output.clone();
        let events = events.clone();
        std::thread::spawn(move || {
            let mut chunk = [0u8; 8192];
            let over = loop {
                match stream.read(&mut chunk) {
                    Ok(0) | Err(_) => break false,
                    Ok(n) => {
                        let mut output = output.lock();
                        output.extend_from_slice(&chunk[..n]);
                        if output.len() > max_output {
                            break true;
                        }
                    }
                }
            };
            let _ = events.send(over);
        });
    }
    drop(events);
    let (mut timed_out, mut truncated) = (false, false);
    let mut open = 2;
    while open > 0 {
        match ended.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(false) => open -= 1,
            Ok(true) => {
                truncated = true;
                break;
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                timed_out = true;
                break;
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    let status = loop {
        if timed_out || truncated {
            job.terminate();
            let _ = child.kill();
            break child.wait()?;
        }
        if let Some(status) = child.try_wait()? {
            break status;
        }
        timed_out = Instant::now() >= deadline;
        if !timed_out {
            std::thread::sleep(INSTALL_POLL);
        }
    };
    // Closing the job kills whatever the command left running.
    drop(job);
    let mut output = std::mem::take(&mut *output.lock());
    output.truncate(max_output);
    Ok(InstallOutput {
        success: status.success() && !timed_out && !truncated,
        output: String::from_utf8_lossy(&output).into_owned(),
        timed_out,
        truncated,
    })
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    /// A timed-out run kills grandchildren too: `ping` (started by `cmd.exe`) stops writing its
    /// log once the run returns.
    #[test]
    fn timed_out_run_kills_the_process_tree() {
        use std::os::windows::process::CommandExt;
        let dir = std::env::temp_dir().join(format!("omp-lsp-install {}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let log = dir.join("ping.txt");
        let mut command = Command::new("cmd.exe");
        command
            .args(["/d", "/c"])
            .raw_arg(format!("ping -n 30 127.0.0.1 > \"{}\"", log.display()));
        let started = Instant::now();
        let out = run_in_job(command, Duration::from_millis(1500), 1024).unwrap();
        assert!(out.timed_out && !out.success);
        assert!(started.elapsed() < Duration::from_secs(10));
        let size = || std::fs::metadata(&log).map_or(0, |m| m.len());
        let before = size();
        assert!(before > 0, "ping ran");
        std::thread::sleep(Duration::from_millis(2500));
        assert_eq!(size(), before, "ping still running after the run returned");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// The job owns grandchildren too: `cmd.exe` starts `ping`, both hold the stdout pipe, and the
    /// pipe only reaches EOF once dropping the job has killed both.
    #[test]
    fn dropping_the_job_kills_the_process_tree() {
        let mut command = Command::new("cmd.exe");
        command
            .args(["/d", "/c", "ping -n 60 127.0.0.1"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let (mut child, job) = spawn_in_job(&mut command).unwrap();
        let mut stdout = child.stdout.take().unwrap();
        let mut first = [0u8; 1];
        stdout.read_exact(&mut first).unwrap(); // ping is running and writing
        let started = Instant::now();
        drop(job);
        let mut rest = Vec::new();
        let _ = stdout.read_to_end(&mut rest);
        assert!(started.elapsed() < Duration::from_secs(10));
        assert!(child.wait().is_ok());
    }

    #[test]
    fn finds_and_runs_cmd_shims_through_pathext() {
        let dir = std::env::temp_dir().join(format!("omp-lsp-find {}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("tool-x.cmd"), "@echo off\r\necho shim %1\r\n").unwrap();
        std::fs::write(dir.join("tool-x"), "#!/bin/sh").unwrap();
        let exts = path_exts();
        assert_eq!(
            find_in(&dir, "tool-x", &exts).unwrap(),
            dir.join("tool-x.cmd")
        );
        let shim = find_program(dir.join("tool-x").to_str().unwrap()).unwrap();
        assert_eq!(shim, dir.join("tool-x.cmd"));
        assert!(find_in(&dir, "tool-y", &exts).is_none());

        // A resolved `.cmd` path (in a folder with a space) runs directly, suspended-then-resumed.
        let mut command = Command::new(&shim);
        command
            .arg("--stdio")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let (mut child, _job) = spawn_in_job(&mut command).unwrap();
        let mut out = String::new();
        child
            .stdout
            .take()
            .unwrap()
            .read_to_string(&mut out)
            .unwrap();
        assert!(child.wait().unwrap().success());
        assert_eq!(out.trim(), "shim --stdio");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
