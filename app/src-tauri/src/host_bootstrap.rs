//! Host discovery and bootstrap: read `host.json`, verify the host is alive, and launch the host sidecar
//! when it is missing or stale.

use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

const HOST_EXE: &str = "omp-desktop-host.exe";
const LAUNCH_TIMEOUT: Duration = Duration::from_secs(5);
const LAUNCH_POLL: Duration = Duration::from_millis(100);
const PROBE_TIMEOUT: Duration = Duration::from_millis(300);

/// Serializes launches so concurrent `host_endpoint` calls never spawn two hosts.
static LAUNCH_LOCK: Mutex<()> = Mutex::new(());

/// The fields of `host.json` the GUI needs. The bridge pipe and its secret are deliberately not read.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostFile {
    v: u32,
    pid: u32,
    port: u16,
    token: String,
    #[serde(default)]
    started_at: u64,
}

/// What the frontend needs to open `ws://127.0.0.1:<port>/v1?token=<token>`.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct HostEndpoint {
    pid: u32,
    port: u16,
    token: String,
    started_at: u64,
}

/// `%LOCALAPPDATA%\OmpDesktop`.
pub fn data_dir() -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("USERPROFILE").map(|p| PathBuf::from(p).join("AppData").join("Local")))
        .unwrap_or_else(std::env::temp_dir);
    base.join("OmpDesktop")
}

/// `OMP_DESKTOP_HOST_FILE` when set (tests), else `%LOCALAPPDATA%\OmpDesktop\host.json`.
pub fn host_file_path() -> PathBuf {
    match std::env::var_os("OMP_DESKTOP_HOST_FILE") {
        Some(path) if !path.is_empty() => PathBuf::from(path),
        _ => data_dir().join("host.json"),
    }
}

/// Returns the running host's endpoint, launching the host first when `launch` is set and no live host exists.
pub fn resolve_endpoint(launch: bool) -> Result<HostEndpoint, String> {
    let path = host_file_path();
    if let Some(endpoint) = read_live(&path) {
        return Ok(endpoint);
    }
    if !launch {
        return Err("OMP Desktop host is not running".into());
    }
    let _guard = LAUNCH_LOCK.lock();
    // Another caller may have finished launching while we waited for the lock.
    if let Some(endpoint) = read_live(&path) {
        return Ok(endpoint);
    }
    let exe = locate_host_exe()?;
    spawn_detached(&exe)?;
    let deadline = Instant::now() + LAUNCH_TIMEOUT;
    loop {
        if let Some(endpoint) = read_live(&path) {
            return Ok(endpoint);
        }
        if Instant::now() >= deadline {
            return Err(format!(
                "OMP Desktop host did not start within {} s ({})",
                LAUNCH_TIMEOUT.as_secs(),
                exe.display()
            ));
        }
        std::thread::sleep(LAUNCH_POLL);
    }
}

/// Parses `host.json` and accepts it only if its pid is alive and its port accepts connections.
fn read_live(path: &Path) -> Option<HostEndpoint> {
    let text = std::fs::read_to_string(path).ok()?;
    let file: HostFile = serde_json::from_str(&text).ok()?;
    if file.v != 1 || file.port == 0 || file.token.is_empty() || !process_alive(file.pid) {
        return None;
    }
    let addr = SocketAddr::from(([127, 0, 0, 1], file.port));
    TcpStream::connect_timeout(&addr, PROBE_TIMEOUT).ok()?;
    Some(HostEndpoint {
        pid: file.pid,
        port: file.port,
        token: file.token,
        started_at: file.started_at,
    })
}

/// Release: the host ships next to the GUI. Debug: also the workspace `target\debug` (the GUI may run from
/// elsewhere, e.g. a copied build).
fn locate_host_exe() -> Result<PathBuf, String> {
    let mut candidates = Vec::new();
    if let Some(dir) = std::env::current_exe().ok().as_deref().and_then(Path::parent) {
        candidates.push(dir.join(HOST_EXE));
    }
    #[cfg(debug_assertions)]
    candidates.push(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("target")
            .join("debug")
            .join(HOST_EXE),
    );
    candidates.iter().find(|path| path.is_file()).cloned().ok_or_else(|| {
        let looked: Vec<String> = candidates.iter().map(|p| p.display().to_string()).collect();
        format!("{HOST_EXE} not found (looked in: {})", looked.join("; "))
    })
}

#[cfg(windows)]
fn spawn_detached(exe: &Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const DETACHED_PROCESS: u32 = 0x0000_0008;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;

    let spawn = |flags: u32| {
        Command::new(exe)
            .arg("--background")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(flags)
            .spawn()
    };
    // The host must outlive the GUI; breaking away from the GUI's job (e.g. `tauri dev`) is denied when the job
    // forbids it, in which case a plain detached launch is the best available.
    let base = DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP;
    spawn(base | CREATE_BREAKAWAY_FROM_JOB)
        .or_else(|_| spawn(base))
        .map(drop)
        .map_err(|e| format!("failed to launch {}: {e}", exe.display()))
}

#[cfg(not(windows))]
fn spawn_detached(exe: &Path) -> Result<(), String> {
    Command::new(exe)
        .arg("--background")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(drop)
        .map_err(|e| format!("failed to launch {}: {e}", exe.display()))
}

#[cfg(windows)]
fn process_alive(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    // SAFETY: plain Win32 calls on a handle we own and close before returning.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return false;
        }
        let mut code = 0u32;
        let ok = GetExitCodeProcess(handle, &mut code) != 0;
        CloseHandle(handle);
        ok && code == STILL_ACTIVE as u32
    }
}

#[cfg(not(windows))]
fn process_alive(_pid: u32) -> bool {
    true
}

/// Profiles: `default` plus every `~/.omp/profiles/<name>` that contains an `agent` directory.
pub fn list_profiles() -> Vec<String> {
    let mut profiles = vec!["default".to_string()];
    let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) else {
        return profiles;
    };
    let root = PathBuf::from(home).join(".omp").join("profiles");
    let Ok(entries) = std::fs::read_dir(root) else {
        return profiles;
    };
    let mut found: Vec<String> = entries
        .filter_map(Result::ok)
        .filter(|entry| entry.path().join("agent").is_dir())
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| name != "default")
        .collect();
    found.sort();
    profiles.extend(found);
    profiles
}
