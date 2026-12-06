//! Out-of-process ConPTY holder (`omp-pty-holder-v1.exe`) and its `v1` named-pipe protocol.
//!
//! Keeps Windows ConPTY handles, `KILL_ON_JOB_CLOSE` job objects, child process handles, and
//! scrollback rings alive across `omp-desktop-host.exe` restarts and upgrades.

pub mod client;
pub mod protocol;
pub mod security;
pub mod server;

use std::path::{Path, PathBuf};

/// Protocol version spoken by `omp-pty-holder-v1.exe`.
pub const PROTOCOL_VERSION: u32 = 1;
/// Shipped executable name for protocol v1.
pub const HOLDER_EXE_NAME: &str = "omp-pty-holder-v1.exe";
/// Discovery file name inside `<dataDir>`.
pub const HOLDER_FILE_NAME: &str = "holder-v1.json";

/// Stable 64-bit FNV-1a hex hash of `<dataDir>` (lowercased on Windows) for scoping the mutex
/// and named pipe to one host data directory.
pub fn scope_hash(data_dir: &Path) -> String {
    let norm = data_dir.to_string_lossy().to_lowercase();
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in norm.as_bytes() {
        h ^= u64::from(*b);
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{h:016x}")
}

/// Single-instance mutex name scoped to `<dataDir>` + protocol `v1`.
pub fn mutex_name(data_dir: &Path) -> String {
    format!("Local\\OmpPtyHolder-v{PROTOCOL_VERSION}-{}", scope_hash(data_dir))
}

/// Path to `<dataDir>\holder-v1.json`.
pub fn holder_file(data_dir: &Path) -> PathBuf {
    data_dir.join(HOLDER_FILE_NAME)
}

/// Bare pipe name (without `\\.\pipe\`) scoped to `<dataDir>` + protocol `v1` + random suffix.
pub fn pipe_name(data_dir: &Path, random_suffix: &str) -> String {
    format!(
        "omp-pty-holder-v{PROTOCOL_VERSION}-{}-{random_suffix}",
        scope_hash(data_dir)
    )
}

/// Full Windows named pipe path (`\\.\pipe\<name>`).
pub fn full_pipe_path(pipe: &str) -> String {
    format!(r"\\.\pipe\{pipe}")
}
