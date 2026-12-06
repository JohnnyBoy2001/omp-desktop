//! `--apply-update <stage dir>`: applies the update `scripts/prepare-update.ps1` (or `scripts/update.ps1`) staged in
//! `<data dir>\updates\stage\`. Validate the stage, copy its files next to their destinations, stop the app, swap the
//! files by renames (the replaced ones go to `updates\prev\`), start the new version and wait until it is ready.
//! Behavior: docs/host.md#apply-update; file formats: docs/protocol.md#update-stage-manifest.

use std::ffi::OsString;
use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::process::CommandExt;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::activation::{self, QuitOptions};
use crate::config::{
    EXIT_APPLY_LOCKED, EXIT_STAGE_INVALID, HOST_FILE_ENV, IfBusy, Paths, same_path,
};
use crate::secrets::write_atomic;
use crate::win::{self, Process};

const GUI_EXE: &str = "omp-desktop.exe";
const HOST_EXE: &str = "omp-desktop-host.exe";
const UNINSTALL_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\OMP Desktop";
/// Suffix of a pre-staged file next to its destination.
const NEW_SUFFIX: &str = ".update-new";
/// How long stopped processes get to exit (before, and again after, a forced termination).
const STOP_TIMEOUT: Duration = Duration::from_secs(5);
/// How long the old GUI's WebView2 processes get to exit by themselves ([`retire_webview`]).
const WEBVIEW_EXIT: Duration = Duration::from_secs(2);
const READY_TIMEOUT: Duration = Duration::from_secs(60);
const READY_POLL: Duration = Duration::from_millis(50);
/// GuiOnly: how long the new GUI must stay up after it is ready.
const CRASH_WATCH: Duration = Duration::from_secs(5);
const HOST_INFO_TIMEOUT: Duration = Duration::from_secs(1);
const INSTALLER_TIMEOUT: Duration = Duration::from_secs(600);
/// How long a timed-out installer's job gets to end after it is terminated.
const INSTALLER_KILL_TIMEOUT: Duration = Duration::from_secs(10);
/// Each git command of the checkout fast-forward.
const GIT_TIMEOUT: Duration = Duration::from_secs(30);
/// `updates\restore-backup\`: the saved restore of a Full apply, kept until it succeeds.
const RESTORE_BACKUP: &str = "restore-backup";
/// `apply.lock` may be held for a few ms by `Write-UpdateStage` (stage rename).
const LOCK_RETRY: Duration = Duration::from_secs(1);
const KEEP_LOGS: usize = 5;

const ERROR_ACCESS_DENIED: i32 = 5;
const ERROR_NOT_SAME_DEVICE: i32 = 17;
const ERROR_SHARING_VIOLATION: i32 = 32;
const FILE_SHARE_READ: u32 = 1;
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// `--apply-update` and its flags.
#[derive(Debug, Clone)]
pub struct ApplyOptions {
    pub stage: PathBuf,
    pub wait_idle: Duration,
    pub if_busy: IfBusy,
    /// TEST ONLY `--install-dir`.
    pub install_dir: Option<PathBuf>,
    /// TEST ONLY `--host-arg`s.
    pub host_args: Vec<OsString>,
    /// `--expect-commit`: the commit the user confirmed (lowercase 40 hex).
    pub expect_commit: String,
    /// `--expect-mode`: the mode the user confirmed.
    pub expect_mode: Mode,
}

// ── stage manifest ───────────────────────────────────────────────────────────────────────

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    GuiOnly,
    Full,
}

#[derive(Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Via {
    Swap,
    Installer,
}

/// `stage\manifest.json` (docs/protocol.md#update-stage). Unknown fields are ignored.
#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    version: u32,
    commit: String,
    mode: Mode,
    #[serde(default)]
    via: Option<Via>,
    #[serde(default)]
    baseline: Baseline,
    install_dir: PathBuf,
    #[serde(default)]
    files: Vec<StageFile>,
    #[serde(default)]
    installer: Option<String>,
    #[serde(default)]
    checkout: Option<PathBuf>,
}

#[derive(Deserialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
struct Baseline {
    #[serde(default)]
    commit: Option<String>,
    #[serde(default)]
    host_exe_sha256: Option<String>,
}

#[derive(Deserialize, Debug)]
struct StageFile {
    dest: String,
    size: u64,
    sha256: String,
}

fn is_hex(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// A relative path made of plain components only (no root, drive, `.`/`..`, or `:` streams).
fn plain_relative(s: &str) -> bool {
    let mut any = false;
    for part in Path::new(s).components() {
        match part {
            Component::Normal(n) if !n.as_encoded_bytes().contains(&b':') => any = true,
            _ => return false,
        }
    }
    any
}

impl Manifest {
    fn parse(text: &str) -> Result<Manifest, String> {
        serde_json::from_str(text.trim_start_matches('\u{feff}'))
            .map_err(|e| format!("manifest.json is malformed: {e}"))
    }

    fn installer_run(&self) -> bool {
        self.via == Some(Via::Installer)
    }

    /// Structural checks that need no file access.
    fn check(&self) -> Result<(), String> {
        if self.version != 1 {
            return Err(format!("unsupported manifest version {}", self.version));
        }
        if !is_hex(&self.commit, 40) {
            return Err("manifest commit is not a 40-hex commit".into());
        }
        if let Some(sha) = &self.baseline.host_exe_sha256
            && !is_hex(sha, 64)
        {
            return Err("baseline.hostExeSha256 is not a SHA-256 hex digest".into());
        }
        if !self.install_dir.is_absolute() {
            return Err("manifest installDir is not absolute".into());
        }
        match (self.mode, self.via) {
            (Mode::GuiOnly, None) | (Mode::Full, Some(_)) => {}
            (mode, via) => return Err(format!("mode {mode:?} with via {via:?} is not supported")),
        }
        if self.installer_run() {
            return match &self.installer {
                Some(path) if plain_relative(path) => Ok(()),
                _ => Err("via installer needs a relative installer path".into()),
            };
        }
        if self.files.is_empty() {
            return Err("the manifest lists no files".into());
        }
        let mut seen = Vec::new();
        for file in &self.files {
            if !plain_relative(&file.dest) {
                return Err(format!(
                    "file dest {:?} is not a plain relative path",
                    file.dest
                ));
            }
            if !is_hex(&file.sha256, 64) {
                return Err(format!("file {} has no SHA-256 hex digest", file.dest));
            }
            let key = file.dest.replace('/', "\\").to_lowercase();
            if seen.contains(&key) {
                return Err(format!("file {} is listed twice", file.dest));
            }
            seen.push(key);
        }
        if self.mode == Mode::GuiOnly && seen != [GUI_EXE] {
            return Err(format!("a GuiOnly stage must contain exactly {GUI_EXE}"));
        }
        Ok(())
    }

    /// The stage was prepared against the installed host exe that is there now.
    fn check_baseline(&self, installed_host_sha: Option<&str>) -> Result<(), String> {
        let expected = self.baseline.host_exe_sha256.as_deref();
        if expected.map(str::to_lowercase) == installed_host_sha.map(str::to_lowercase) {
            return Ok(());
        }
        let short = |s: Option<&str>| {
            s.map_or_else(|| "none".to_owned(), |s| s[..12.min(s.len())].to_owned())
        };
        Err(format!(
            "stale stage: the installed {HOST_EXE} changed since the stage was prepared (stage baseline {}, installed {})",
            short(expected),
            short(installed_host_sha)
        ))
    }

    /// The stage is the update the user confirmed (`--expect-commit`, `--expect-mode`).
    fn check_expected(&self, commit: &str, mode: Mode) -> Result<(), String> {
        if !self.commit.eq_ignore_ascii_case(commit) {
            return Err(format!(
                "the stage is for commit {}, not the confirmed {commit}",
                self.commit.to_lowercase()
            ));
        }
        if self.mode != mode {
            return Err(format!(
                "the stage is a {:?} update, not the confirmed {mode:?}",
                self.mode
            ));
        }
        Ok(())
    }
}

fn sha256_file(path: &Path) -> std::io::Result<String> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

/// File checks: every staged file has its size and hash, the baseline still matches the
/// installed host, a GuiOnly target has an installed GUI, an installer stage has its installer.
/// Returns the `dest`s whose installed file already equals the staged one (nothing to replace).
fn check_stage_files(stage: &Path, m: &Manifest, install: &Path) -> Result<Vec<String>, String> {
    let installed_host = install.join(HOST_EXE);
    let files_dir = stage.join("files");
    let (host_sha, file_results) = std::thread::scope(|s| {
        let host = s.spawn(|| {
            installed_host
                .is_file()
                .then(|| sha256_file(&installed_host))
        });
        let files: Vec<_> = if m.installer_run() {
            Vec::new()
        } else {
            m.files
                .iter()
                .map(|f| {
                    let path = files_dir.join(&f.dest);
                    let installed = install.join(&f.dest);
                    s.spawn(move || -> Result<bool, String> {
                        let len = std::fs::metadata(&path)
                            .map_err(|e| format!("staged {} is missing: {e}", f.dest))?
                            .len();
                        if len != f.size {
                            return Err(format!(
                                "staged {} has {len} bytes, the manifest says {}",
                                f.dest, f.size
                            ));
                        }
                        let sha = sha256_file(&path)
                            .map_err(|e| format!("cannot read staged {}: {e}", f.dest))?;
                        if !sha.eq_ignore_ascii_case(&f.sha256) {
                            return Err(format!("staged {} does not match its SHA-256", f.dest));
                        }
                        let same_size = std::fs::metadata(&installed).is_ok_and(|m| m.len() == len);
                        Ok(same_size
                            && sha256_file(&installed).is_ok_and(|i| i.eq_ignore_ascii_case(&sha)))
                    })
                })
                .collect()
        };
        let host = host.join();
        let files: Vec<_> = files.into_iter().map(|h| h.join()).collect();
        (host, files)
    });
    let mut unchanged = Vec::new();
    for (file, result) in m.files.iter().zip(file_results) {
        if result.map_err(|_| "file check panicked".to_owned())?? {
            unchanged.push(file.dest.clone());
        }
    }
    let host_sha = match host_sha.map_err(|_| "host hash panicked".to_owned())? {
        Some(Ok(sha)) => Some(sha),
        Some(Err(e)) => return Err(format!("cannot read the installed {HOST_EXE}: {e}")),
        None => None,
    };
    m.check_baseline(host_sha.as_deref())?;
    if m.mode == Mode::GuiOnly && !install.join(GUI_EXE).is_file() {
        return Err(format!("no installed {GUI_EXE} in {}", install.display()));
    }
    if let Some(installer) = m.installer.as_deref().filter(|_| m.installer_run())
        && !stage.join(installer).is_file()
    {
        return Err(format!("the staged installer {installer} is missing"));
    }
    Ok(unchanged)
}

/// Install dir like `scripts/update.ps1`: the installer's `InstallLocation` (quotes trimmed),
/// else `%LOCALAPPDATA%\OMP Desktop`.
fn resolve_install_dir() -> Result<PathBuf, String> {
    let from_key = win::reg_get_string(UNINSTALL_KEY, Some("InstallLocation"))
        .map(|v| v.trim().trim_matches('"').trim_end_matches('\\').to_owned())
        .filter(|v| !v.is_empty());
    match from_key {
        Some(dir) => Ok(PathBuf::from(dir)),
        None => std::env::var_os("LOCALAPPDATA")
            .filter(|v| !v.is_empty())
            .map(|v| PathBuf::from(v).join("OMP Desktop"))
            .ok_or_else(|| "LOCALAPPDATA is not set".to_owned()),
    }
}

fn same_dir(a: &Path, b: &Path) -> bool {
    let norm = |p: &Path| {
        let p = std::path::absolute(p).unwrap_or_else(|_| p.to_path_buf());
        PathBuf::from(p.to_string_lossy().trim_end_matches(['\\', '/']))
    };
    same_path(&norm(a), &norm(b))
}

// ── status.json and the apply log ────────────────────────────────────────────────────────

#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum RunState {
    Running,
    Succeeded,
    Failed,
}

/// Milliseconds; offsets from the applier's start except `stopMs`/`swapMs` (step durations).
#[derive(Serialize, Debug, Default, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct Timings {
    ready_ms: Option<u64>,
    stop_ms: Option<u64>,
    swap_ms: Option<u64>,
    host_up_ms: Option<u64>,
    gui_connected_ms: Option<u64>,
    total_ms: Option<u64>,
}

/// `updates\status.json` (docs/protocol.md#update-status).
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
struct Status {
    state: RunState,
    mode: Option<Mode>,
    dry_run: bool,
    from_commit: Option<String>,
    to_commit: Option<String>,
    exit_code: Option<i32>,
    message: Option<String>,
    log_file: String,
    started_at: String,
    finished_at: Option<String>,
    timings: Timings,
    rolled_back: bool,
}

impl Status {
    fn running(log_file: &Path, started_at: String) -> Status {
        Status {
            state: RunState::Running,
            mode: None,
            dry_run: false,
            from_commit: None,
            to_commit: None,
            exit_code: None,
            message: None,
            log_file: log_file.to_string_lossy().into_owned(),
            started_at,
            finished_at: None,
            timings: Timings::default(),
            rolled_back: false,
        }
    }
}

/// UTC calendar fields of `t`: (year, month, day, hour, minute, second, millisecond).
fn utc_fields(t: SystemTime) -> (i64, i64, i64, i64, i64, i64, u32) {
    let since = t.duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs = i64::try_from(since.as_secs()).unwrap_or(i64::MAX);
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // Days to civil date (H. Hinnant, `civil_from_days`).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    (
        year,
        month,
        day,
        rem / 3600,
        rem % 3600 / 60,
        rem % 60,
        since.subsec_millis(),
    )
}

/// ISO 8601 UTC with milliseconds, e.g. `2026-10-29T12:34:56.789Z`.
fn iso_utc(t: SystemTime) -> String {
    let (y, mo, d, h, mi, s, ms) = utc_fields(t);
    format!("{y:04}-{mo:02}-{d:02}T{h:02}:{mi:02}:{s:02}.{ms:03}Z")
}

/// `yyyyMMdd-HHmmss` (UTC) for log file names.
fn file_stamp(t: SystemTime) -> String {
    let (y, mo, d, h, mi, s, _) = utc_fields(t);
    format!("{y:04}{mo:02}{d:02}-{h:02}{mi:02}{s:02}")
}

/// Keep the newest `KEEP_LOGS` `apply-*.log` files (names sort by time).
fn prune_logs(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut logs: Vec<PathBuf> = entries
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with("apply-") && n.ends_with(".log"))
        })
        .collect();
    logs.sort();
    let excess = logs.len().saturating_sub(KEEP_LOGS);
    for old in &logs[..excess] {
        let _ = std::fs::remove_file(old);
    }
}

/// One apply run: stdout + log output, and the status file.
struct Run {
    start: Instant,
    log: Option<File>,
    status_file: PathBuf,
    status: Status,
}

impl Run {
    fn ms(&self) -> u64 {
        u64::try_from(self.start.elapsed().as_millis()).unwrap_or(u64::MAX)
    }

    /// A line to stdout (the release host is GUI-subsystem: only a parent's pipe receives it) and the log.
    fn line(&mut self, text: &str) {
        let mut out = std::io::stdout().lock();
        let _ = writeln!(out, "{text}");
        let _ = out.flush();
        if let Some(log) = &mut self.log {
            let _ = writeln!(log, "{text}");
        }
    }

    /// `[+N.NNs] <stage>`.
    fn stage(&mut self, text: &str) {
        let line = format!("[+{:.2}s] {text}", self.start.elapsed().as_secs_f64());
        self.line(&line);
    }

    fn save(&mut self) {
        let bytes = serde_json::to_vec_pretty(&self.status).unwrap_or_default();
        if let Err(err) = write_atomic(&self.status_file, &bytes) {
            let line = format!("cannot write {}: {err:#}", self.status_file.display());
            self.line(&line);
        }
    }

    fn finish(&mut self, state: RunState, code: u8, message: String, rolled_back: bool) {
        self.status.state = state;
        self.status.exit_code = Some(i32::from(code));
        self.status.message = Some(message);
        self.status.rolled_back = rolled_back;
        self.status.timings.total_ms = Some(self.ms());
        self.status.finished_at = Some(iso_utc(SystemTime::now()));
        self.save();
    }
}

/// Why an apply stopped: exit code, message, and whether the install dir was put back.
#[derive(Debug)]
struct Fail {
    code: u8,
    message: String,
    rolled_back: bool,
}

impl Fail {
    fn new(code: u8, message: impl Into<String>) -> Fail {
        Fail {
            code,
            message: message.into(),
            rolled_back: false,
        }
    }

    fn error(message: impl Into<String>) -> Fail {
        Fail::new(1, message)
    }

    fn invalid(message: impl Into<String>) -> Fail {
        Fail::new(EXIT_STAGE_INVALID, message)
    }
}

// ── locks ────────────────────────────────────────────────────────────────────────────────

/// A lock file held open (write access, others may only read) and deleted when dropped.
struct HeldFile {
    file: Option<File>,
    path: PathBuf,
}

impl HeldFile {
    fn open(path: PathBuf, content: &Value) -> std::io::Result<HeldFile> {
        let mut file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .share_mode(FILE_SHARE_READ)
            .open(&path)?;
        let _ = writeln!(file, "{content}");
        let _ = file.flush();
        Ok(HeldFile {
            file: Some(file),
            path,
        })
    }
}

impl Drop for HeldFile {
    fn drop(&mut self) {
        drop(self.file.take());
        let _ = std::fs::remove_file(&self.path);
    }
}

enum LockError {
    Held,
    Io(std::io::Error),
}

/// `updates\apply.lock`: one apply at a time; `Write-UpdateStage` never replaces the stage while it is held.
fn take_apply_lock(updates: &Path, stage: &Path) -> Result<HeldFile, LockError> {
    let content = json!({
        "pid": std::process::id(),
        "startedAt": iso_utc(SystemTime::now()),
        "stage": stage,
    });
    let deadline = Instant::now() + LOCK_RETRY;
    loop {
        match HeldFile::open(updates.join("apply.lock"), &content) {
            Ok(lock) => return Ok(lock),
            Err(e)
                if matches!(
                    e.raw_os_error(),
                    Some(ERROR_SHARING_VIOLATION | ERROR_ACCESS_DENIED)
                ) =>
            {
                if Instant::now() >= deadline {
                    return Err(LockError::Held);
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(e) => return Err(LockError::Io(e)),
        }
    }
}

// ── rename swap ──────────────────────────────────────────────────────────────────────────

/// How a file went from one place to another.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Transfer {
    /// Renamed: the same file (Defender's scan result stays valid).
    Moved,
    /// Copied, because the two places are on different volumes; the source stays.
    Copied,
    /// A second name (hard link) for the same file; the source name stays.
    Linked,
}

/// Rename `from` to `to` (replacing it); across volumes copy instead and leave `from`.
fn transfer(from: &Path, to: &Path) -> std::io::Result<Transfer> {
    create_parent(to)?;
    match std::fs::rename(from, to) {
        Ok(()) => Ok(Transfer::Moved),
        Err(e) if e.raw_os_error() == Some(ERROR_NOT_SAME_DEVICE) => {
            std::fs::copy(from, to).map(|_| Transfer::Copied)
        }
        Err(e) => Err(e),
    }
}

#[derive(Debug)]
struct SwapEntry {
    rel: String,
    /// `stage\files\<rel>`.
    source: PathBuf,
    dest: PathBuf,
    /// `<dest>.update-new`.
    staged: PathBuf,
    prev: PathBuf,
    /// How `source` became `staged`; `None`: not (or no longer) pre-staged.
    staged_by: Option<Transfer>,
    /// How `dest` was backed up to `prev`: `Some(None)`: there was no `dest`; `None`: not yet.
    backup: Option<Option<Transfer>>,
    /// `dest` renamed aside (to `<prev>.in-use`) because a running process still mapped it, so
    /// it could not be replaced.
    aside: Option<PathBuf>,
    installed: bool,
}

fn swap_entries(files_dir: &Path, install: &Path, prev: &Path, rels: &[&str]) -> Vec<SwapEntry> {
    rels.iter()
        .map(|rel| {
            let dest = install.join(rel);
            let mut staged = dest.clone().into_os_string();
            staged.push(NEW_SUFFIX);
            SwapEntry {
                rel: (*rel).to_owned(),
                source: files_dir.join(rel),
                dest,
                staged: PathBuf::from(staged),
                prev: prev.join(rel),
                staged_by: None,
                backup: None,
                aside: None,
                installed: false,
            }
        })
        .collect()
}

fn create_parent(path: &Path) -> std::io::Result<()> {
    match path.parent() {
        Some(dir) => std::fs::create_dir_all(dir),
        None => Ok(()),
    }
}

/// Return every pre-staged file that was not installed to the stage (a copy is deleted);
/// returns the failures.
fn unstage(entries: &mut [SwapEntry]) -> Vec<String> {
    let mut problems = Vec::new();
    for e in entries.iter_mut().filter(|e| !e.installed) {
        let result = match e.staged_by {
            Some(Transfer::Moved) => std::fs::rename(&e.staged, &e.source),
            Some(Transfer::Copied | Transfer::Linked) => std::fs::remove_file(&e.staged),
            None => continue,
        };
        match result {
            Ok(()) => e.staged_by = None,
            Err(err) => problems.push(format!("unstage {}: {err}", e.rel)),
        }
    }
    problems
}

/// Empty `prev\` at once: rename it to `prev.old-<pid>`; [`sweep_old_prev`] deletes that once the
/// apply is over. Deleting it here (inline ~0.5 s, or on a thread) made the renames of executables
/// during the swap take seconds (measured): antivirus/EDR scans executables that are deleted or
/// renamed, and the swap's renames waited behind the deletion's.
fn clear_prev(prev: &Path) -> Result<(), String> {
    let (Some(parent), Some(name)) = (prev.parent(), prev.file_name()) else {
        return Err(format!("{} has no parent", prev.display()));
    };
    if prev.exists() {
        let aside = parent.join(format!(
            "{}.old-{}",
            name.to_string_lossy(),
            std::process::id()
        ));
        if std::fs::rename(prev, &aside).is_err() {
            std::fs::remove_dir_all(prev)
                .map_err(|e| format!("cannot clear {}: {e}", prev.display()))?;
        }
    }
    Ok(())
}

/// Delete what [`clear_prev`] set aside (`prev.old-*`, also leftovers of earlier applies).
fn sweep_old_prev(prev: &Path) {
    let (Some(parent), Some(name)) = (prev.parent(), prev.file_name()) else {
        return;
    };
    let prefix = format!("{}.old-", name.to_string_lossy());
    let Ok(entries) = std::fs::read_dir(parent) else {
        return;
    };
    for dir in entries.filter_map(|e| e.ok().map(|e| e.path())) {
        if dir
            .file_name()
            .is_some_and(|n| n.to_string_lossy().starts_with(&prefix))
        {
            let _ = std::fs::remove_dir_all(dir);
        }
    }
}

/// Empty `prev\`, then move each `files\<dest>` to `<dest>.update-new` (copy across volumes).
/// Moving keeps the file Defender scanned when the prepare ran it once; a copy would be scanned
/// again at its first start, during the downtime. On failure everything moved goes back and
/// nothing in the install dir has changed. Returns the bytes staged.
fn pre_stage(prev: &Path, entries: &mut [SwapEntry]) -> Result<u64, String> {
    clear_prev(prev)?;
    let mut bytes = 0;
    for i in 0..entries.len() {
        let e = &mut entries[i];
        match transfer(&e.source, &e.staged) {
            Ok(how) => {
                e.staged_by = Some(how);
                bytes += std::fs::metadata(&e.staged).map_or(0, |m| m.len());
            }
            Err(err) => {
                let cause = format!("pre-staging {} failed: {err}", e.rel);
                let problems = unstage(entries);
                return Err(if problems.is_empty() {
                    cause
                } else {
                    format!("{cause}; {}", problems.join("; "))
                });
            }
        }
    }
    Ok(bytes)
}

/// Back up every existing destination to `prev\` as a hard link (a copy across volumes or when
/// linking fails). This works while the old version still runs and leaves the installed files in
/// place: renaming an executable that ran took up to 8 s in measurements (antivirus/EDR inspect
/// renames of executables), while a hard link and a replace by the new file took 1-3 ms.
fn backup(entries: &mut [SwapEntry]) -> Result<(), String> {
    for e in entries.iter_mut().filter(|e| e.backup.is_none()) {
        if !e.dest.exists() {
            e.backup = Some(None);
            continue;
        }
        create_parent(&e.prev).map_err(|err| format!("backing up {} failed: {err}", e.rel))?;
        let how = match std::fs::hard_link(&e.dest, &e.prev) {
            Ok(()) => Transfer::Linked,
            Err(_) => std::fs::copy(&e.dest, &e.prev)
                .map(|_| Transfer::Copied)
                .map_err(|err| format!("backing up {} failed: {err}", e.rel))?,
        };
        e.backup = Some(Some(how));
    }
    Ok(())
}

/// Per file: back it up ([`backup`], when not done yet), then rename the staged file over the
/// destination. A destination a running process still maps cannot be replaced; it is renamed
/// aside to `<prev>.in-use` first. Any failure undoes every file done, returns the staged files to
/// the stage and says why.
fn swap(entries: &mut [SwapEntry]) -> Result<(), String> {
    let mut failure = backup(entries).err();
    if failure.is_none() {
        for e in entries.iter_mut() {
            if let Err(first) = std::fs::rename(&e.staged, &e.dest) {
                let mut aside = e.prev.clone().into_os_string();
                aside.push(".in-use");
                let aside = PathBuf::from(aside);
                if let Err(err) = std::fs::rename(&e.dest, &aside) {
                    failure = Some(format!("replacing {} failed: {first}; {err}", e.rel));
                    break;
                }
                if let Err(err) = std::fs::rename(&e.staged, &e.dest) {
                    // Put the installed file back under its name before the undo.
                    let _ = std::fs::rename(&aside, &e.dest);
                    failure = Some(format!("replacing {} failed: {first}; {err}", e.rel));
                    break;
                }
                e.aside = Some(aside);
            }
            e.installed = true;
        }
    }
    let Some(cause) = failure else { return Ok(()) };
    let mut problems = undo(entries);
    problems.extend(unstage(entries));
    Err(if problems.is_empty() {
        format!("{cause}; rolled back, the install dir is as before")
    } else {
        format!("{cause}; ROLLBACK INCOMPLETE: {}", problems.join("; "))
    })
}

/// Put back every destination `swap` changed, newest first: the new file returns to the stage
/// (a copy is deleted), the previous one returns (from its aside name, else from `prev\`).
/// Returns the failures.
fn undo(entries: &mut [SwapEntry]) -> Vec<String> {
    let mut problems = Vec::new();
    for e in entries.iter_mut().rev() {
        if e.installed {
            let back = match e.staged_by {
                Some(Transfer::Moved) => std::fs::rename(&e.dest, &e.source),
                _ => std::fs::remove_file(&e.dest),
            };
            if let Err(err) = back {
                problems.push(format!("take back the new {}: {err}", e.rel));
                continue;
            }
            e.installed = false;
            e.staged_by = None;
            let result = match (&e.aside, e.backup) {
                (Some(aside), _) => std::fs::rename(aside, &e.dest),
                (None, Some(Some(Transfer::Linked | Transfer::Moved))) => {
                    std::fs::rename(&e.prev, &e.dest)
                }
                (None, Some(Some(Transfer::Copied))) => std::fs::copy(&e.prev, &e.dest).map(drop),
                (None, _) => Ok(()),
            };
            match result {
                Ok(()) => e.aside = None,
                Err(err) => {
                    problems.push(format!("restore {}: {err}", e.rel));
                    continue;
                }
            }
        }
        // The installed file is in place again (or was never touched): its backup is not needed.
        if let Some(Some(_)) = e.backup {
            let _ = std::fs::remove_file(&e.prev);
        }
        e.backup = None;
    }
    problems
}

// ── the apply ────────────────────────────────────────────────────────────────────────────

/// Everything the steps share.
struct Ctx<'a> {
    opts: &'a ApplyOptions,
    paths: &'a Paths,
    install: PathBuf,
    rt: tokio::runtime::Runtime,
    /// Removed from the started processes' environment (the real host file in real mode).
    env_remove: &'static [&'static str],
}

impl Ctx<'_> {
    fn gui_exe(&self) -> PathBuf {
        self.install.join(GUI_EXE)
    }

    fn host_exe(&self) -> PathBuf {
        self.install.join(HOST_EXE)
    }

    fn restore_backup(&self) -> PathBuf {
        self.paths.data_dir.join("updates").join(RESTORE_BACKUP)
    }

    /// The running host's (pid, `host.info` reply), if one answers within 1 s.
    fn host_info(&self) -> Option<(u32, Value)> {
        self.rt
            .block_on(async {
                tokio::time::timeout(
                    HOST_INFO_TIMEOUT,
                    activation::host_info(&self.paths.host_file),
                )
                .await
            })
            .ok()?
            .ok()
    }

    fn spawn(&self, exe: &Path, args: &[OsString]) -> Result<Process, String> {
        win::spawn_detached_process(exe, args, &self.install, self.env_remove)
            .map_err(|e| format!("cannot start {}: {e:#}", exe.display()))
    }

    fn start_host(&self) -> Result<Process, String> {
        let mut args = vec![OsString::from("--background")];
        args.extend(self.opts.host_args.iter().cloned());
        self.spawn(&self.host_exe(), &args)
    }

    fn start_gui(&self) -> Result<Process, String> {
        self.spawn(&self.gui_exe(), &[])
    }

    /// Best effort after a failure: start what ran before (Full: host and GUI, which consume the
    /// restore manifest; GuiOnly: the GUI).
    fn restart_previous(&self, run: &mut Run, full: bool) {
        if full && let Err(err) = self.start_host() {
            run.line(&err);
        }
        match self.start_gui() {
            Ok(gui) => run.stage(&format!("started the previous GUI (pid {})", gui.pid)),
            Err(err) => run.line(&err),
        }
    }

    /// Wait up to `grace` for processes running `images` to exit, terminate the rest, wait 5 s more.
    fn stop_images(
        &self,
        run: &mut Run,
        images: &[PathBuf],
        grace: Duration,
    ) -> Result<(), String> {
        self.stop_pids(run, &win::processes_with_image(images), grace)?;
        let still = win::processes_with_image(images);
        if still.is_empty() {
            Ok(())
        } else {
            Err(format!(
                "pids {still:?} still run from {}",
                self.install.display()
            ))
        }
    }

    /// Wait up to `grace` for `pids` to exit, terminate the rest, wait 5 s more.
    fn stop_pids(&self, run: &mut Run, pids: &[u32], grace: Duration) -> Result<(), String> {
        let deadline = Instant::now() + grace;
        let mut left = Vec::new();
        for &pid in pids {
            if !win::wait_process_exit(pid, deadline.saturating_duration_since(Instant::now())) {
                left.push(pid);
            }
        }
        if !left.is_empty() {
            if !grace.is_zero() {
                run.line(&format!(
                    "terminating pids {left:?} (still running after {} s)",
                    grace.as_secs()
                ));
            }
            for &pid in &left {
                win::terminate_process(pid);
            }
            let deadline = Instant::now() + STOP_TIMEOUT;
            for &pid in &left {
                win::wait_process_exit(pid, deadline.saturating_duration_since(Instant::now()));
            }
        }
        let still: Vec<u32> = pids
            .iter()
            .copied()
            .filter(|&pid| !win::wait_process_exit(pid, Duration::ZERO))
            .collect();
        if still.is_empty() {
            Ok(())
        } else {
            Err(format!(
                "pids {still:?} still run from {}",
                self.install.display()
            ))
        }
    }
}

/// `--apply-update`: returns the process exit code.
pub fn run(paths: &Paths, opts: &ApplyOptions) -> u8 {
    let start = Instant::now();
    let started = SystemTime::now();
    win::raise_own_priority();
    let updates = paths.data_dir.join("updates");
    if let Err(err) = std::fs::create_dir_all(&updates) {
        eprintln!(
            "omp-desktop-host --apply-update: cannot create {}: {err}",
            updates.display()
        );
        return 1;
    }
    let lock = match take_apply_lock(&updates, &opts.stage) {
        Ok(lock) => lock,
        Err(LockError::Held) => {
            eprintln!(
                "omp-desktop-host --apply-update: another apply holds {}",
                updates.join("apply.lock").display()
            );
            return EXIT_APPLY_LOCKED;
        }
        Err(LockError::Io(err)) => {
            eprintln!("omp-desktop-host --apply-update: cannot take apply.lock: {err}");
            return 1;
        }
    };
    let log_file = updates.join(format!("apply-{}.log", file_stamp(started)));
    let log = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_file)
        .ok();
    prune_logs(&updates);
    let mut run = Run {
        start,
        log,
        status_file: updates.join("status.json"),
        status: Status::running(&log_file, iso_utc(started)),
    };
    run.save();
    run.line(&format!(
        "{} --apply-update {} (pid {}, started {})",
        crate::config::version_line(),
        opts.stage.display(),
        std::process::id(),
        run.status.started_at
    ));
    let code = match apply(&mut run, paths, opts) {
        Ok(fast_forward_to) => {
            // Checkout maintenance runs without update ownership: a hung git never blocks the
            // next prepare or apply.
            drop(lock);
            if let Some((checkout, commit)) = fast_forward_to {
                fast_forward(&mut run, &checkout, &commit);
            }
            0
        }
        Err(fail) => {
            run.stage(&format!("FAILED (exit {}): {}", fail.code, fail.message));
            run.finish(RunState::Failed, fail.code, fail.message, fail.rolled_back);
            fail.code
        }
    };
    sweep_old_prev(&updates.join("prev"));
    code
}

/// Steps 2-9 up to the final status; `Ok(Some((checkout, commit)))`: fast-forward that checkout
/// once `apply.lock` is released.
fn apply(
    run: &mut Run,
    paths: &Paths,
    opts: &ApplyOptions,
) -> Result<Option<(PathBuf, String)>, Fail> {
    // 2. Validate.
    let manifest_path = opts.stage.join("manifest.json");
    let text = std::fs::read_to_string(&manifest_path)
        .map_err(|e| Fail::invalid(format!("cannot read {}: {e}", manifest_path.display())))?;
    let m = Manifest::parse(&text).map_err(Fail::invalid)?;
    run.status.mode = Some(m.mode);
    run.status.from_commit = m.baseline.commit.clone();
    run.status.to_commit = Some(m.commit.to_lowercase());
    run.save();
    m.check().map_err(Fail::invalid)?;
    // The stage may have been replaced between the user's confirmation and `apply.lock`.
    m.check_expected(&opts.expect_commit, opts.expect_mode)
        .map_err(Fail::invalid)?;
    let install = match &opts.install_dir {
        Some(dir) => dir.clone(),
        None => resolve_install_dir().map_err(Fail::error)?,
    };
    if !same_dir(&m.install_dir, &install) {
        return Err(Fail::invalid(format!(
            "the stage targets {}, the install dir is {}",
            m.install_dir.display(),
            install.display()
        )));
    }
    let unchanged = check_stage_files(&opts.stage, &m, &install).map_err(Fail::invalid)?;
    let short =
        |c: Option<&str>| c.map_or("unknown".to_owned(), |c| c[..7.min(c.len())].to_owned());
    run.stage(&format!(
        "validated: {:?} {} -> {} ({})",
        m.mode,
        short(m.baseline.commit.as_deref()),
        short(Some(&m.commit)),
        match m.via {
            None => "GUI only",
            Some(Via::Swap) => "swap",
            Some(Via::Installer) => "installer",
        }
    ));

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| Fail::error(format!("tokio runtime: {e}")))?;
    let ctx = Ctx {
        opts,
        paths,
        install,
        rt,
        env_remove: if paths.test_mode {
            &[]
        } else {
            &[HOST_FILE_ENV]
        },
    };
    let prev = paths.data_dir.join("updates").join("prev");

    // 3. Pre-stage; files already installed byte-identical are left alone.
    if !unchanged.is_empty() {
        run.line(&format!(
            "unchanged, not replaced: {}",
            unchanged.join(", ")
        ));
    }
    let rels: Vec<&str> = if m.installer_run() {
        Vec::new()
    } else {
        m.files
            .iter()
            .map(|f| f.dest.as_str())
            .filter(|d| !unchanged.iter().any(|u| u == d))
            .collect()
    };
    let mut entries = swap_entries(&opts.stage.join("files"), &ctx.install, &prev, &rels);
    let bytes = pre_stage(&prev, &mut entries).map_err(Fail::error)?;
    if !entries.is_empty() {
        let copied = entries
            .iter()
            .filter(|e| e.staged_by == Some(Transfer::Copied))
            .count();
        run.stage(&format!(
            "pre-staged {} file(s), {:.1} MB ({copied} copied across volumes)",
            entries.len(),
            bytes as f64 / 1_048_576.0
        ));
    }

    match m.mode {
        Mode::GuiOnly => apply_gui_only(run, &ctx, &mut entries)?,
        Mode::Full => apply_full(run, &ctx, &m, &mut entries)?,
    }

    // 9. Done: the stage is consumed (its files moved into the install dir), so nobody offers it again.
    let manifest_done = opts.stage.join("applied.json");
    if let Err(err) = std::fs::rename(&manifest_path, &manifest_done) {
        run.line(&format!(
            "cannot rename the manifest to {}: {err}",
            manifest_done.display()
        ));
    }
    let ready = run.status.timings.ready_ms.unwrap_or_default();
    let message = format!(
        "Updated to {} in {:.2} s",
        short(Some(&m.commit)),
        ready as f64 / 1000.0
    );
    run.finish(RunState::Succeeded, 0, message, false);
    run.stage(&format!(
        "ready in {:.2} s (readyMs={ready})",
        ready as f64 / 1000.0
    ));
    Ok(m.checkout.clone().map(|c| (c, m.commit.clone())))
}

fn apply_gui_only(run: &mut Run, ctx: &Ctx, entries: &mut [SwapEntry]) -> Result<(), Fail> {
    // 4. Back up the installed GUI as a hard link while it still runs, stop it (by pid), then
    // rename the new exe over it ([`backup`]: renaming the exe that ran took up to 8 s, measured).
    let gui = [ctx.gui_exe()];
    let pids = win::processes_with_image(&gui);
    let webview = win::webview_descendants(&pids);
    if let Err(err) = backup(entries) {
        let mut problems = undo(entries);
        problems.extend(unstage(entries));
        return Err(Fail::error(if problems.is_empty() {
            err
        } else {
            format!("{err}; {}", problems.join("; "))
        }));
    }
    run.stage("stop: GUI");
    let stop = Instant::now();
    if let Err(err) = ctx.stop_pids(run, &pids, Duration::ZERO) {
        run.stage(&format!("{err}; rolling back"));
        let rolled_back = roll_back(run, ctx, entries, false, None);
        return Err(Fail {
            rolled_back,
            ..Fail::error(err)
        });
    }
    run.status.timings.stop_ms = Some(elapsed_ms(stop));
    run.stage(&format!("stopped GUI pids {pids:?}"));

    // 5. Swap.
    let t = Instant::now();
    if let Err(err) = swap(entries) {
        ctx.restart_previous(run, false);
        return Err(Fail {
            rolled_back: !err.contains("INCOMPLETE"),
            ..Fail::error(err)
        });
    }
    run.status.timings.swap_ms = Some(elapsed_ms(t));
    run.stage("swapped");

    // The baseline is read once the old GUI is gone, so its own reconnect cannot count as the new
    // GUI's connection. No host: the new GUI starts one, which must then count >= 1.
    let connects_before = match ctx.host_info() {
        None => {
            run.line("no host answers host.info; the new GUI starts one");
            0
        }
        Some((pid, info)) => match info.get("guiConnects").and_then(Value::as_u64) {
            Some(n) => {
                run.line(&format!("host pid {pid}, guiConnects {n}"));
                n
            }
            None => {
                let err = format!(
                    "host pid {pid} predates host.info guiConnects: the new GUI's connection cannot be verified"
                );
                run.stage(&format!("{err}; rolling back"));
                let rolled_back = roll_back(run, ctx, entries, false, None);
                return Err(Fail {
                    rolled_back,
                    ..Fail::error(err)
                });
            }
        },
    };
    let note = retire_webview(&webview);
    run.stage(&note);

    // 6.-8. Start, ready, crash watch; any failure rolls back.
    let result = (|| -> Result<(), String> {
        let gui = ctx.start_gui()?;
        gui.set_boosted(true);
        run.stage(&format!("started GUI pid {}", gui.pid));
        let target = Target {
            gui: &gui,
            new_host_after: None,
            connects_before,
        };
        let ready = wait_ready(run, ctx, &target, &mut None);
        gui.set_boosted(false);
        ready?;
        run.save();
        if let Some(code) = gui.wait(CRASH_WATCH) {
            return Err(format!(
                "the new GUI exited (code {code}) within {} s of being ready",
                CRASH_WATCH.as_secs()
            ));
        }
        run.stage("crash watch passed");
        Ok(())
    })();
    if let Err(err) = result {
        run.stage(&format!("{err}; rolling back"));
        let rolled_back = roll_back(run, ctx, entries, false, None);
        return Err(Fail {
            rolled_back,
            ..Fail::error(err)
        });
    }
    Ok(())
}

fn apply_full(
    run: &mut Run,
    ctx: &Ctx,
    m: &Manifest,
    entries: &mut [SwapEntry],
) -> Result<(), Fail> {
    // 4. Stop: restore quit while new sessions open outside the host.
    run.stage("stop: restore quit");
    let stop = Instant::now();
    let old_host = crate::live_owner(&ctx.paths.host_file);
    let webview = win::webview_descendants(&win::processes_with_image(&[ctx.gui_exe()]));
    // Link the backups while the old version runs ([`backup`]); only the replace is left for the
    // downtime.
    if !m.installer_run() {
        let t = Instant::now();
        if let Err(err) = backup(entries) {
            unstage_logged(run, entries);
            return Err(Fail::error(err));
        }
        run.line(&format!("backups linked in {} ms", elapsed_ms(t)));
    }
    let gate = HeldFile::open(
        ctx.paths.data_dir.join(crate::update_gate::LOCK_FILE),
        &json!({"pid": std::process::id(), "startedAt": iso_utc(SystemTime::now()), "head": m.commit}),
    );
    let mut gate = match gate {
        Ok(gate) => Some(gate),
        Err(e) => {
            unstage_logged(run, entries);
            return Err(Fail::error(format!("cannot hold full-update.lock: {e}")));
        }
    };
    let quit = QuitOptions {
        restore: true,
        detach: true,
        wait_idle: ctx.opts.wait_idle,
        if_busy: ctx.opts.if_busy,
    };
    let exit = activation::quit_exit(activation::run_quit(&ctx.paths.host_file, &quit), &quit);
    run.line(&exit.text);
    match exit.code {
        0 => {}
        1 if old_host.is_none_or(|pid| win::wait_process_exit(pid, Duration::ZERO)) => {
            run.line("continuing: the host is gone");
        }
        code => {
            unstage_logged(run, entries);
            return Err(Fail::new(code, exit.text));
        }
    }
    let images = [ctx.gui_exe(), ctx.host_exe()];
    if let Err(err) = ctx.stop_images(run, &images, STOP_TIMEOUT) {
        unstage_logged(run, entries);
        ctx.restart_previous(run, true);
        return Err(Fail::error(err));
    }
    // The new host consumes (deletes) the saved restore at its start. Keep a copy, so a rollback
    // hands the previous version the complete snapshot rather than whatever the new host managed
    // to restore and could save again.
    let backup = ctx.restore_backup();
    let have_backup =
        match crate::restore::copy_saved(&crate::restore::restore_dir(ctx.paths), &backup) {
            Ok(saved) => saved,
            Err(err) => {
                unstage_logged(run, entries);
                ctx.restart_previous(run, true);
                return Err(Fail::error(format!(
                    "cannot back up the restore snapshot: {err:#}"
                )));
            }
        };
    run.status.timings.stop_ms = Some(elapsed_ms(stop));
    run.stage(if have_backup {
        "stopped; restore snapshot backed up"
    } else {
        "stopped; no restore snapshot"
    });

    // 5. Swap or install.
    let t = Instant::now();
    if m.installer_run() {
        if let Err(err) = run_installer(run, ctx, m) {
            ctx.restart_previous(run, true);
            return Err(Fail::error(err));
        }
    } else if let Err(err) = swap(entries) {
        ctx.restart_previous(run, true);
        return Err(Fail {
            rolled_back: !err.contains("INCOMPLETE"),
            ..Fail::error(err)
        });
    }
    run.status.timings.swap_ms = Some(elapsed_ms(t));
    run.stage(if m.installer_run() {
        "installed"
    } else {
        "swapped"
    });

    // 6.-7. Start host and GUI together, wait until ready.
    let result = (|| -> Result<(), String> {
        // In parallel: each first start of a new exe may wait for an antivirus scan. The GUI starts
        // once the old GUI's WebView2 processes are gone ([`retire_webview`]); the host does not wait.
        let (host, gui, note) = std::thread::scope(|s| {
            let host = s.spawn(|| ctx.start_host());
            let note = retire_webview(&webview);
            let gui = ctx.start_gui();
            let host = host
                .join()
                .unwrap_or_else(|_| Err("starting the host panicked".to_owned()));
            (host, gui, note)
        });
        run.stage(&note);
        let (host, gui) = (host?, gui?);
        // Above normal until ready, so other busy processes cannot starve the restart.
        host.set_boosted(true);
        gui.set_boosted(true);
        run.stage(&format!(
            "started host pid {}, GUI pid {}",
            host.pid, gui.pid
        ));
        let target = Target {
            gui: &gui,
            new_host_after: Some(old_host),
            connects_before: 0,
        };
        let ready = wait_ready(run, ctx, &target, &mut gate);
        host.set_boosted(false);
        gui.set_boosted(false);
        ready
    })();
    drop(gate);
    if let Err(err) = result {
        run.stage(&format!("{err}; rolling back"));
        // An installer cannot be undone: the installed version restarts with the snapshot.
        let rolled_back = roll_back(run, ctx, entries, true, have_backup.then_some(&backup))
            && !m.installer_run();
        return Err(Fail {
            rolled_back,
            ..Fail::error(err)
        });
    }
    if have_backup && let Err(err) = std::fs::remove_dir_all(&backup) {
        run.line(&format!("cannot remove {}: {err}", backup.display()));
    }
    Ok(())
}

/// `stage\<installer> /S` (no `/R`: the applier starts the app itself), started from the
/// installer's own directory (the install dir may not exist yet) in a job object. After 10 min
/// it is stopped with every process it started before the app restarts.
fn run_installer(run: &mut Run, ctx: &Ctx, m: &Manifest) -> Result<(), String> {
    let installer = ctx
        .opts
        .stage
        .join(m.installer.as_deref().unwrap_or_default());
    let dir = installer.parent().unwrap_or(&ctx.opts.stage);
    run.stage(&format!("install: {} /S", installer.display()));
    let job = win::spawn_detached_in_job(&installer, &[OsString::from("/S")], dir, ctx.env_remove)
        .map_err(|e| format!("cannot start {}: {e:#}", installer.display()))?;
    match job.process.wait(INSTALLER_TIMEOUT) {
        Some(0) => Ok(()),
        Some(code) => Err(format!("the installer failed (exit {code})")),
        None if job.kill_all(INSTALLER_KILL_TIMEOUT) => Err(format!(
            "the installer did not finish in {} min; it and its child processes were stopped",
            INSTALLER_TIMEOUT.as_secs() / 60
        )),
        None => Err(format!(
            "the installer did not finish in {} min and some of its processes could not be stopped",
            INSTALLER_TIMEOUT.as_secs() / 60
        )),
    }
}

/// Before the swap: drop any backup links ([`undo`] of entries not installed) and return the
/// pre-staged files to the stage; logs the failures.
fn unstage_logged(run: &mut Run, entries: &mut [SwapEntry]) {
    let mut problems = undo(entries);
    problems.extend(unstage(entries));
    for problem in problems {
        run.line(&problem);
    }
}

/// After a failed start: terminate the new processes (never a restore quit: the new host's
/// startup restore may still be pending, so its save could be partial), put the backed-up restore
/// snapshot back, put the files back, start the previous version. Returns whether everything was
/// put back.
fn roll_back(
    run: &mut Run,
    ctx: &Ctx,
    entries: &mut [SwapEntry],
    full: bool,
    restore_backup: Option<&Path>,
) -> bool {
    let mut images = vec![ctx.gui_exe()];
    if full {
        images.push(ctx.host_exe());
    }
    let mut problems = Vec::new();
    if let Err(err) = ctx.stop_images(run, &images, Duration::ZERO) {
        problems.push(err);
    }
    if let Some(backup) = restore_backup {
        match crate::restore::copy_saved(backup, &crate::restore::restore_dir(ctx.paths)) {
            Ok(_) => run.line("put the restore snapshot back"),
            Err(err) => problems.push(format!("cannot put the restore snapshot back: {err:#}")),
        }
    }
    problems.extend(undo(entries));
    problems.extend(unstage(entries));
    let ok = problems.is_empty();
    if ok {
        run.stage("rolled back");
    } else {
        run.stage(&format!("ROLLBACK INCOMPLETE: {}", problems.join("; ")));
    }
    ctx.restart_previous(run, full);
    ok
}

fn elapsed_ms(since: Instant) -> u64 {
    u64::try_from(since.elapsed().as_millis()).unwrap_or(u64::MAX)
}

/// Before a new GUI starts: wait up to [`WEBVIEW_EXIT`] for the old GUI's WebView2 processes to
/// exit by themselves, then terminate the rest. A GUI that starts while they still run attaches to
/// that exiting browser and can stall for 5-12 s (measured); one that starts after a forced kill
/// needs 2.4-3.4 s (WebView2 recovers the profile), after a natural exit (0.2-1 s) 1.1-1.6 s.
fn retire_webview(webview: &[win::Process]) -> String {
    let t = Instant::now();
    let deadline = t + WEBVIEW_EXIT;
    let mut killed = 0;
    for p in webview {
        if p.wait(deadline.saturating_duration_since(Instant::now()))
            .is_none()
        {
            p.terminate();
            killed += 1;
        }
    }
    for p in webview {
        p.wait(STOP_TIMEOUT);
    }
    format!(
        "old GUI's {} WebView2 process(es) gone after {} ms ({killed} terminated)",
        webview.len(),
        elapsed_ms(t)
    )
}

/// What "ready" means for this apply.
struct Target<'a> {
    gui: &'a Process,
    /// Full: a host other than this pid (`None`: no host ran) must serve `host.info`.
    new_host_after: Option<Option<u32>>,
    /// `host.info.guiConnects` must exceed this; a host without the field never counts.
    connects_before: u64,
}

/// Poll every 50 ms (up to 60 s) until the target holds; records the timings. `gate` (the
/// full-update lock) is released once the new host is up.
fn wait_ready(
    run: &mut Run,
    ctx: &Ctx,
    target: &Target,
    gate: &mut Option<HeldFile>,
) -> Result<(), String> {
    let deadline = Instant::now() + READY_TIMEOUT;
    let mut host_up = target.new_host_after.is_none();
    let mut connected = false;
    loop {
        if let Some(code) = target.gui.wait(Duration::ZERO) {
            return Err(format!(
                "the new GUI exited (code {code}) before it was ready"
            ));
        }
        let info = ctx.host_info();
        if !host_up
            && let (Some(old), Some((pid, reply))) = (target.new_host_after, &info)
            && Some(*pid) != old
            && reply.get("pid").and_then(Value::as_u64) == Some(u64::from(*pid))
        {
            host_up = true;
            run.status.timings.host_up_ms = Some(run.ms());
            run.stage(&format!("host up (pid {pid})"));
            drop(gate.take());
        }
        if host_up
            && !connected
            && let Some((_, reply)) = &info
            && let Some(now) = reply.get("guiConnects").and_then(Value::as_u64)
            && now > target.connects_before
        {
            connected = true;
            run.status.timings.gui_connected_ms = Some(run.ms());
            run.stage(&format!("GUI connected (guiConnects {now})"));
        }
        if connected && win::has_responding_main_window(target.gui.pid) {
            run.status.timings.ready_ms = Some(run.ms());
            run.stage("ready: GUI window visible and responding");
            return Ok(());
        }
        if Instant::now() >= deadline {
            let missing = if !host_up {
                "no new host answered host.info"
            } else if !connected {
                "the new GUI did not connect to the host"
            } else {
                "the new GUI shows no responding window"
            };
            return Err(format!(
                "not ready within {} s: {missing}",
                READY_TIMEOUT.as_secs()
            ));
        }
        std::thread::sleep(READY_POLL);
    }
}

/// A finished git command's success and output.
struct GitOut {
    ok: bool,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
}

/// `git --no-optional-locks -C <checkout> <args>` without a console window, killed after 30 s
/// (a hook that never exits must not keep the applier alive).
fn git_bounded(checkout: &Path, args: &[&str]) -> Result<GitOut, String> {
    let mut child = Command::new("git")
        .arg("--no-optional-locks")
        .arg("-C")
        .arg(checkout)
        .args(args)
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("git: {e}"))?;
    // Pipes are drained on threads (a full pipe would stall git); a hook's leftover child may
    // keep one open, so the reads are awaited only until the deadline.
    let (tx, rx) = std::sync::mpsc::channel();
    let pipes: [(bool, Option<Box<dyn Read + Send>>); 2] = [
        (
            true,
            child
                .stdout
                .take()
                .map(|p| Box::new(p) as Box<dyn Read + Send>),
        ),
        (
            false,
            child
                .stderr
                .take()
                .map(|p| Box::new(p) as Box<dyn Read + Send>),
        ),
    ];
    for (is_stdout, pipe) in pipes {
        let tx = tx.clone();
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            if let Some(mut pipe) = pipe {
                let _ = pipe.read_to_end(&mut buf);
            }
            let _ = tx.send((is_stdout, buf));
        });
    }
    let deadline = Instant::now() + GIT_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!(
                    "git {} did not finish in {} s; killed",
                    args.join(" "),
                    GIT_TIMEOUT.as_secs()
                ));
            }
            Err(e) => return Err(format!("git: {e}")),
        }
    };
    let mut out = GitOut {
        ok: status.success(),
        stdout: Vec::new(),
        stderr: Vec::new(),
    };
    for _ in 0..2 {
        let wait = deadline
            .saturating_duration_since(Instant::now())
            .max(Duration::from_secs(1));
        match rx.recv_timeout(wait) {
            Ok((true, buf)) => out.stdout = buf,
            Ok((false, buf)) => out.stderr = buf,
            Err(_) => break,
        }
    }
    Ok(out)
}

/// Best effort, after `apply.lock` is released: fast-forward the main checkout to the applied
/// commit when it is on `main`, clean, and behind it. Logs the outcome; never fails the apply.
fn fast_forward(run: &mut Run, checkout: &Path, commit: &str) {
    let reason = (|| -> Result<&'static str, String> {
        let branch = git_bounded(checkout, &["symbolic-ref", "--short", "-q", "HEAD"])?;
        if String::from_utf8_lossy(&branch.stdout).trim() != "main" {
            return Ok("skipped: not on main");
        }
        let status = git_bounded(checkout, &["status", "--porcelain"])?;
        if !status.ok || !status.stdout.is_empty() {
            return Ok("skipped: the working tree is not clean");
        }
        if !git_bounded(checkout, &["merge-base", "--is-ancestor", "HEAD", commit])?.ok {
            return Ok("skipped: HEAD is not an ancestor of the applied commit");
        }
        let merge = git_bounded(checkout, &["merge", "--ff-only", "--quiet", commit])?;
        if merge.ok {
            Ok("fast-forwarded")
        } else {
            Err(String::from_utf8_lossy(&merge.stderr).trim().to_owned())
        }
    })();
    let line = match reason {
        Ok(what) => format!("checkout {}: {what}", checkout.display()),
        Err(err) => format!(
            "checkout {}: fast-forward failed: {err}",
            checkout.display()
        ),
    };
    run.stage(&line);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::restore::tests::TempDir;

    const SHA_A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const SHA_B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    fn manifest(extra: Value) -> Manifest {
        let mut base = json!({
            "version": 1,
            "commit": "0123456789abcdef0123456789abcdef01234567",
            "dirty": false,
            "mode": "GuiOnly",
            "via": null,
            "baseline": {"commit": null, "dirty": "unknown", "hostExeSha256": SHA_A},
            "installDir": r"C:\Users\u\AppData\Local\OMP Desktop",
            "files": [{"dest": "omp-desktop.exe", "size": 3, "sha256": SHA_B}],
            "installer": null,
            "checkout": null,
            "preparedAt": "2026-10-29T00:00:00Z",
        });
        for (k, v) in extra.as_object().unwrap() {
            base[k] = v.clone();
        }
        Manifest::parse(&format!("\u{feff}{base}")).unwrap()
    }

    /// A stage replaced after the user confirmed another commit or mode is not applied.
    #[test]
    fn stage_must_be_the_confirmed_commit_and_mode() {
        let m = manifest(json!({}));
        let commit = "0123456789ABCDEF0123456789abcdef01234567";
        assert_eq!(m.check_expected(commit, Mode::GuiOnly), Ok(()));
        let other = "1123456789abcdef0123456789abcdef01234567";
        assert!(
            m.check_expected(other, Mode::GuiOnly)
                .unwrap_err()
                .contains("not the confirmed")
        );
        assert!(
            m.check_expected(commit, Mode::Full)
                .unwrap_err()
                .contains("GuiOnly update, not the confirmed Full")
        );
    }

    #[test]
    fn manifest_checks_reject_unsafe_or_inconsistent_stages() {
        assert_eq!(manifest(json!({})).check(), Ok(()));
        let full = json!({"mode": "Full", "via": "swap", "files": [
            {"dest": "omp-desktop.exe", "size": 1, "sha256": SHA_B},
            {"dest": "bridge\\omp-desktop-bridge.ts", "size": 1, "sha256": SHA_B},
        ]});
        assert_eq!(manifest(full).check(), Ok(()));
        let installer = json!({"mode": "Full", "via": "installer", "files": [], "installer": "installer\\setup.exe"});
        assert_eq!(manifest(installer).check(), Ok(()));
        for (bad, why) in [
            (json!({"version": 2}), "version"),
            (json!({"commit": "abc"}), "commit"),
            (
                json!({"baseline": {"hostExeSha256": "xyz"}}),
                "hostExeSha256",
            ),
            (json!({"installDir": r"OMP Desktop"}), "absolute"),
            (json!({"via": "swap"}), "not supported"),
            (json!({"mode": "Full"}), "not supported"),
            (json!({"files": []}), "no files"),
            (
                json!({"files": [{"dest": "omp-desktop-host.exe", "size": 1, "sha256": SHA_B}]}),
                "exactly",
            ),
            (
                json!({"mode": "Full", "via": "swap", "files": [{"dest": "..\\x.exe", "size": 1, "sha256": SHA_B}]}),
                "plain",
            ),
            (
                json!({"mode": "Full", "via": "swap", "files": [{"dest": r"C:\x.exe", "size": 1, "sha256": SHA_B}]}),
                "plain",
            ),
            (
                json!({"mode": "Full", "via": "swap", "files": [{"dest": "x.exe:ads", "size": 1, "sha256": SHA_B}]}),
                "plain",
            ),
            (
                json!({"mode": "Full", "via": "swap", "files": [
                    {"dest": "a.exe", "size": 1, "sha256": SHA_B},
                    {"dest": "A.EXE", "size": 1, "sha256": SHA_B},
                ]}),
                "twice",
            ),
            (
                json!({"files": [{"dest": "omp-desktop.exe", "size": 1, "sha256": "nope"}]}),
                "SHA-256",
            ),
            (
                json!({"mode": "Full", "via": "installer", "installer": "..\\setup.exe"}),
                "installer",
            ),
        ] {
            let err = manifest(bad.clone()).check().unwrap_err();
            assert!(err.contains(why), "{bad}: {err}");
        }
        assert!(Manifest::parse("{").is_err());
        assert!(Manifest::parse(r#"{"version":1,"mode":"Sideways"}"#).is_err());
    }

    #[test]
    fn baseline_must_match_the_installed_host() {
        let m = manifest(json!({}));
        assert_eq!(m.check_baseline(Some(SHA_A)), Ok(()));
        assert_eq!(m.check_baseline(Some(&SHA_A.to_uppercase())), Ok(()));
        assert!(
            m.check_baseline(Some(SHA_B))
                .unwrap_err()
                .starts_with("stale stage")
        );
        assert!(
            m.check_baseline(None)
                .unwrap_err()
                .contains("installed none")
        );
        let fresh = manifest(json!({"baseline": {"hostExeSha256": null}}));
        assert_eq!(fresh.check_baseline(None), Ok(()));
        assert!(fresh.check_baseline(Some(SHA_A)).is_err());
    }

    #[test]
    fn stage_files_must_match_size_and_hash() {
        let tmp = TempDir::new("apply-stage");
        let (stage, install) = (tmp.0.join("stage"), tmp.0.join("install"));
        std::fs::create_dir_all(stage.join("files")).unwrap();
        std::fs::create_dir_all(&install).unwrap();
        std::fs::write(stage.join("files").join(GUI_EXE), b"new").unwrap();
        std::fs::write(install.join(GUI_EXE), b"old").unwrap();
        std::fs::write(install.join(HOST_EXE), b"host").unwrap();
        let host_sha = sha256_file(&install.join(HOST_EXE)).unwrap();
        let new_sha = sha256_file(&stage.join("files").join(GUI_EXE)).unwrap();
        let good = |size: u64, sha: &str| {
            manifest(json!({
                "baseline": {"hostExeSha256": host_sha},
                "files": [{"dest": GUI_EXE, "size": size, "sha256": sha}],
            }))
        };
        assert_eq!(
            check_stage_files(&stage, &good(3, &new_sha), &install),
            Ok(vec![])
        );
        assert!(
            check_stage_files(&stage, &good(4, &new_sha), &install)
                .unwrap_err()
                .contains("bytes")
        );
        assert!(
            check_stage_files(&stage, &good(3, SHA_B), &install)
                .unwrap_err()
                .contains("SHA-256")
        );
        // A byte-identical installed file is reported as unchanged (it is not replaced).
        std::fs::write(install.join(GUI_EXE), b"new").unwrap();
        assert_eq!(
            check_stage_files(&stage, &good(3, &new_sha), &install),
            Ok(vec![GUI_EXE.to_owned()])
        );
        std::fs::write(install.join(HOST_EXE), b"other host").unwrap();
        assert!(
            check_stage_files(&stage, &good(3, &new_sha), &install)
                .unwrap_err()
                .starts_with("stale stage")
        );
    }

    fn tree(install: &Path) -> Vec<(String, String)> {
        let mut out = Vec::new();
        let mut dirs = vec![install.to_path_buf()];
        while let Some(dir) = dirs.pop() {
            for e in std::fs::read_dir(&dir).unwrap() {
                let p = e.unwrap().path();
                if p.is_dir() {
                    dirs.push(p);
                } else {
                    let rel = p
                        .strip_prefix(install)
                        .unwrap()
                        .to_string_lossy()
                        .into_owned();
                    out.push((rel, std::fs::read_to_string(&p).unwrap()));
                }
            }
        }
        out.sort();
        out
    }

    fn pairs(items: &[(&str, &str)]) -> Vec<(String, String)> {
        items
            .iter()
            .map(|(a, b)| ((*a).to_owned(), (*b).to_owned()))
            .collect()
    }

    struct Fixture {
        _tmp: TempDir,
        install: PathBuf,
        files: PathBuf,
        prev: PathBuf,
        entries: Vec<SwapEntry>,
    }

    const OLD_INSTALL: [(&str, &str); 3] = [
        ("a.exe", "old a"),
        ("keep.txt", "untouched"),
        (r"sub\b.ts", "old b"),
    ];
    const STAGE_FILES: [(&str, &str); 3] = [
        ("a.exe", "new a"),
        ("c.dll", "new c"),
        (r"sub\b.ts", "new b"),
    ];

    /// install: a.exe, sub\b.ts (old); stage: new a.exe, sub\b.ts, and c.dll (new file),
    /// pre-staged (moved) next to their destinations.
    fn swap_fixture(tag: &str) -> Fixture {
        let tmp = TempDir::new(tag);
        let (install, files, prev) = (
            tmp.0.join("install"),
            tmp.0.join("files"),
            tmp.0.join("prev"),
        );
        for dir in [install.join("sub"), files.join("sub"), prev.join("stale")] {
            std::fs::create_dir_all(dir).unwrap();
        }
        for (rel, text) in OLD_INSTALL {
            std::fs::write(install.join(rel), text).unwrap();
        }
        for (rel, text) in STAGE_FILES {
            std::fs::write(files.join(rel), text).unwrap();
        }
        let mut entries = swap_entries(&files, &install, &prev, &["a.exe", r"sub\b.ts", "c.dll"]);
        assert_eq!(pre_stage(&prev, &mut entries), Ok(15));
        assert!(!prev.exists(), "pre-stage clears prev");
        assert!(entries.iter().all(|e| e.staged_by == Some(Transfer::Moved)));
        assert!(install.join("a.exe.update-new").is_file());
        assert!(install.join(r"sub\b.ts.update-new").is_file());
        assert!(tree(&files).is_empty(), "the stage files were moved");
        Fixture {
            _tmp: tmp,
            install,
            files,
            prev,
            entries,
        }
    }

    #[test]
    fn swap_backs_up_to_prev_and_undo_restores_install_dir_and_stage() {
        let mut f = swap_fixture("apply-swap");
        swap(&mut f.entries).unwrap();
        assert_eq!(
            tree(&f.install),
            pairs(&[
                ("a.exe", "new a"),
                ("c.dll", "new c"),
                ("keep.txt", "untouched"),
                (r"sub\b.ts", "new b"),
            ])
        );
        assert_eq!(
            tree(&f.prev),
            pairs(&[("a.exe", "old a"), (r"sub\b.ts", "old b")])
        );
        assert!(f.entries.iter().all(|e| e.installed));
        assert_eq!(f.entries[2].backup, Some(None));

        // A failed start after the swap: the new files go back to the stage (a retry needs no
        // new prepare), the previous ones back to the install dir.
        assert!(undo(&mut f.entries).is_empty());
        assert!(unstage(&mut f.entries).is_empty());
        assert_eq!(tree(&f.install), pairs(&OLD_INSTALL));
        assert_eq!(tree(&f.files), pairs(&STAGE_FILES));
        assert!(
            f.entries
                .iter()
                .all(|e| !e.installed && e.backup.is_none() && e.staged_by.is_none())
        );
    }

    #[test]
    fn failed_swap_rolls_back_every_done_file() {
        let mut f = swap_fixture("apply-swap-fail");
        // sub\b.ts is open without delete sharing, so it can neither be replaced nor renamed
        // aside; a.exe is already replaced by then.
        let held = OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .open(f.install.join(r"sub\b.ts"))
            .unwrap();
        let err = swap(&mut f.entries).unwrap_err();
        drop(held);
        assert!(err.starts_with(r"replacing sub\b.ts failed"), "{err}");
        assert!(
            err.ends_with("rolled back, the install dir is as before"),
            "{err}"
        );
        assert_eq!(tree(&f.install), pairs(&OLD_INSTALL));
        assert_eq!(tree(&f.files), pairs(&STAGE_FILES));
    }

    #[test]
    fn failed_pre_stage_returns_the_moved_files() {
        let tmp = TempDir::new("apply-prestage-fail");
        let (install, files, prev) = (
            tmp.0.join("install"),
            tmp.0.join("files"),
            tmp.0.join("prev"),
        );
        std::fs::create_dir_all(&install).unwrap();
        std::fs::create_dir_all(&files).unwrap();
        std::fs::write(files.join("a.exe"), "new a").unwrap();
        let mut entries = swap_entries(&files, &install, &prev, &["a.exe", "missing.dll"]);
        let err = pre_stage(&prev, &mut entries).unwrap_err();
        assert!(err.starts_with("pre-staging missing.dll failed"), "{err}");
        assert_eq!(tree(&files), pairs(&[("a.exe", "new a")]));
        assert!(tree(&install).is_empty());
    }

    #[test]
    fn status_serializes_as_documented() {
        let mut status = Status::running(
            Path::new(r"C:\d\updates\apply-20261029-101500.log"),
            "2026-10-29T10:15:00.000Z".into(),
        );
        let v = serde_json::to_value(&status).unwrap();
        assert_eq!(
            v,
            json!({
                "state": "running", "mode": null, "dryRun": false, "fromCommit": null, "toCommit": null,
                "exitCode": null, "message": null, "logFile": r"C:\d\updates\apply-20261029-101500.log",
                "startedAt": "2026-10-29T10:15:00.000Z", "finishedAt": null,
                "timings": {"readyMs": null, "stopMs": null, "swapMs": null, "hostUpMs": null,
                            "guiConnectedMs": null, "totalMs": null},
                "rolledBack": false,
            })
        );
        status.state = RunState::Succeeded;
        status.mode = Some(Mode::GuiOnly);
        status.timings.ready_ms = Some(1234);
        let v = serde_json::to_value(&status).unwrap();
        assert_eq!(v["state"], "succeeded");
        assert_eq!(v["mode"], "GuiOnly");
        assert_eq!(v["timings"]["readyMs"], 1234);
    }

    #[test]
    fn utc_formatting() {
        let t = UNIX_EPOCH + Duration::from_millis(1_700_000_000_123);
        assert_eq!(iso_utc(t), "2023-11-14T22:13:20.123Z");
        assert_eq!(file_stamp(t), "20231114-221320");
        assert_eq!(
            iso_utc(UNIX_EPOCH + Duration::from_secs(1_709_164_800)),
            "2024-02-29T00:00:00.000Z"
        );
        assert_eq!(
            iso_utc(UNIX_EPOCH + Duration::from_secs(951_782_400)),
            "2000-02-29T00:00:00.000Z"
        );
        assert_eq!(iso_utc(UNIX_EPOCH), "1970-01-01T00:00:00.000Z");
    }

    #[test]
    fn apply_lock_is_exclusive_and_removed_on_drop() {
        let tmp = TempDir::new("apply-lock");
        let lock = take_apply_lock(&tmp.0, Path::new(r"C:\s")).ok().unwrap();
        assert!(matches!(
            take_apply_lock(&tmp.0, Path::new(r"C:\s")),
            Err(LockError::Held)
        ));
        // Readers (the GUI, prepare) may read the holder's line.
        assert!(
            std::fs::read_to_string(tmp.0.join("apply.lock"))
                .unwrap()
                .contains("\"pid\"")
        );
        drop(lock);
        assert!(!tmp.0.join("apply.lock").exists());
        assert!(take_apply_lock(&tmp.0, Path::new(r"C:\s")).is_ok());
    }
}
