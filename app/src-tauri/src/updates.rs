//! Settings → Updates: detects that the source checkout's `origin/main` moved past the commit this
//! GUI was built from (its build stamp, `build.rs`), prepares that commit in the background and
//! applies it on request.
//!
//! Prepare: checks the commit out in the stage worktree `<main working tree>\.worktrees\.omp-update-stage`
//! and starts its `scripts\prepare-update.ps1` (detached, hidden, below-normal priority), which
//! builds it and writes `<dataDir>\updates\stage\` (manifest + payload + applier) and reports in
//! `<dataDir>\updates\prepare.json`. Apply: starts the staged applier
//! `<stage>\applier\omp-desktop-host.exe --apply-update <stage>` detached; it swaps the files,
//! restarts what it must and reports in `<dataDir>\updates\status.json` while holding
//! `<dataDir>\updates\apply.lock`. See docs/release-and-install.md#self-update-from-the-gui.

use std::{
    ffi::OsString,
    fs::{self, OpenOptions},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::{
    host_bootstrap::data_dir,
    panes::{
        branch::redact_urls,
        error::{CmdError, CmdResult},
        fs::blocking,
        paths::simplify,
        process::{Limits, git, git_limited},
        worktree::{WORKTREES_DIR, ensure_excluded, main_working_tree, worktree_list},
    },
};

/// Build stamp: the commit this GUI was built from (40 hex or `unknown`), whether that tree was
/// dirty (`true`/`false`/`unknown`), and the checkout that built it.
const BUILD_COMMIT: &str = env!("OMP_DESKTOP_GUI_COMMIT");
const BUILD_DIRTY: &str = env!("OMP_DESKTOP_GUI_DIRTY");
const SOURCE_DIR: &str = env!("OMP_DESKTOP_SOURCE_DIR");
const BUILD_APP_VERSION: &str = env!("OMP_DESKTOP_APP_VERSION");
/// Overrides the checkout to update (absolute path, used as-is): dev builds and tests.
const CHECKOUT_ENV: &str = "OMP_DESKTOP_UPDATE_CHECKOUT";
/// Set in test GUIs, which may not prepare or apply an update.
const INSTANCE_ENV: &str = "OMP_DESKTOP_INSTANCE";
/// A GUI connected to another host file than `%LOCALAPPDATA%\OmpDesktop\host.json` (a test host)
/// may not prepare or apply an update.
const HOST_FILE_ENV: &str = "OMP_DESKTOP_HOST_FILE";

const REMOTE: &str = "origin";
const BRANCH: &str = "main";
const FETCH_REFSPEC: &str = "+refs/heads/main:refs/remotes/origin/main";
/// Host-side paths whose change since the installed host's commit needs a full install; shared
/// with `scripts/update.ps1`.
const HOST_PATHS_FILE: &str = "scripts/host-paths.txt";
/// The stage worktree's folder under `<main working tree>\.worktrees`.
const STAGE_WORKTREE: &str = ".omp-update-stage";
/// Under `<dataDir>\updates`: the staged update, the prepare report, the last apply's status and the
/// applier's lock (docs/protocol.md).
const STAGE_DIR: &str = "stage";
const PREPARE_FILE: &str = "prepare.json";
const STATUS_FILE: &str = "status.json";
const APPLY_LOCK: &str = "apply.lock";
const MANIFEST_VERSION: u32 = 1;
const INTERRUPTED_PREPARE: &str =
    "Preparing the update was interrupted (the prepare process ended without reporting); see log.";
const INTERRUPTED_APPLY: &str =
    "The update was interrupted (the updater ended without reporting); see log.";

const FETCH_TIMEOUT: Duration = Duration::from_secs(120);
/// `git worktree add` (first time: a full checkout) or `checkout` + `clean` of the stage worktree.
const STAGE_GIT_TIMEOUT: Duration = Duration::from_secs(300);
/// How long `update_prepare` waits for the new prepare process to report in `prepare.json`.
const PREPARE_REPORT_WAIT: Duration = Duration::from_secs(10);
/// How long `update_apply` waits for the applier to write `status.json` (it does so first thing).
const APPLY_REPORT_WAIT: Duration = Duration::from_secs(5);
const REPORT_POLL: Duration = Duration::from_millis(50);
const MAX_OUTPUT: usize = 1024 * 1024;
const MAX_COMMITS: usize = 20;

/// Serializes `update_prepare` and `update_apply` within this GUI: a stage checkout or spawn is
/// never interleaved with another.
static UPDATE_LOCK: Mutex<()> = Mutex::new(());

#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum CheckState {
    Unavailable,
    Current,
    Available,
    Error,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCommit {
    pub sha: String,
    pub subject: String,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatus {
    state: CheckState,
    /// Why the state is `unavailable` or `error`.
    reason: Option<String>,
    /// The main working tree updates are built from.
    checkout: Option<String>,
    installed_commit: Option<String>,
    installed_dirty: Option<bool>,
    installed_version: Option<String>,
    /// `origin/main` after the fetch.
    latest_commit: Option<String>,
    latest_version: Option<String>,
    /// Commits on `origin/main` the installed commit lacks; `None` when git does not know the
    /// installed commit.
    behind: Option<u32>,
    /// Those commits, newest first, at most [`MAX_COMMITS`].
    commits: Vec<UpdateCommit>,
    /// Consumer-facing versioned release notes from `release-notes.json`, newest first.
    releases: Vec<crate::release_updates::ReleaseNote>,
    /// Host, bridge or packaging paths differ between the running host's commit and
    /// `origin/main` (a full install that restarts the host); `None` when unknown.
    host_changed: Option<bool>,
    /// Milliseconds since the Unix epoch.
    checked_at: u64,
}

/// What a staged update restarts: `WebOnly` reloads the UI in place (no process restarts);
/// `GuiOnly` keeps the host and its PTYs running; `Full` restarts the host. The user confirms
/// one; `update_apply` refuses a stage of another mode.
#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpdateMode {
    WebOnly,
    GuiOnly,
    Full,
}

impl UpdateMode {
    fn parse(text: &str) -> Option<Self> {
        match text {
            "WebOnly" => Some(Self::WebOnly),
            "GuiOnly" => Some(Self::GuiOnly),
            "Full" => Some(Self::Full),
            _ => None,
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::WebOnly => "Web-only",
            Self::GuiOnly => "GUI-only",
            Self::Full => "Full",
        }
    }
}

#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PrepareKind {
    /// Nothing staged or being prepared.
    None,
    Preparing,
    /// `stage\manifest.json` is valid: `targetCommit`/`mode`/`via` are the manifest's.
    Ready,
    Failed,
}

/// Tauri `update_prepare_state`/`update_prepare` result: the stage and the prepare process, from
/// `<dataDir>\updates\stage\manifest.json` and `<dataDir>\updates\prepare.json`.
#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PrepareState {
    state: PrepareKind,
    target_commit: Option<String>,
    mode: Option<UpdateMode>,
    /// `ready`: the manifest's `via` (`swap`, `installer`, or null for GUI-only).
    via: Option<String>,
    /// ISO 8601 (`prepare.json`).
    started_at: Option<String>,
    finished_at: Option<String>,
    message: Option<String>,
    log_file: Option<String>,
    /// An applier holds `apply.lock`.
    applying: bool,
}

impl PrepareState {
    fn none(applying: bool) -> Self {
        Self {
            state: PrepareKind::None,
            target_commit: None,
            mode: None,
            via: None,
            started_at: None,
            finished_at: None,
            message: None,
            log_file: None,
            applying,
        }
    }
}

/// `<dataDir>\updates\prepare.json`, written by `scripts/prepare-update.ps1` (fields the GUI uses).
#[derive(Deserialize, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
struct PrepareFile {
    state: String,
    target_commit: Option<String>,
    mode: Option<String>,
    pid: Option<u32>,
    started_at: Option<String>,
    finished_at: Option<String>,
    message: Option<String>,
    log_file: Option<String>,
}

/// `<dataDir>\updates\stage\manifest.json` (fields the GUI uses; the applier validates the rest).
#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
struct StageManifest {
    version: u32,
    commit: String,
    mode: String,
    #[serde(default)]
    via: Option<String>,
    #[serde(default)]
    app_version: Option<String>,
}

/// A manifest the GUI can offer: version 1, a 40-hex commit and a known mode.
struct Staged {
    commit: String,
    mode: UpdateMode,
    via: Option<String>,
    app_version: Option<String>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UpdateApplyResult {
    status_file: String,
    /// The applier's log, once it has written `status.json`.
    log_file: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum RunState {
    Running,
    Succeeded,
    Failed,
}

/// `status.json` `timings`: `readyMs`, `hostUpMs`, `guiConnectedMs` and `totalMs` count from the
/// applier's start, `stopMs` and `swapMs` are step durations; null when not reached or not
/// applicable.
#[derive(Serialize, Deserialize, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct UpdateTimings {
    ready_ms: Option<u64>,
    stop_ms: Option<u64>,
    swap_ms: Option<u64>,
    host_up_ms: Option<u64>,
    gui_connected_ms: Option<u64>,
    total_ms: Option<u64>,
}

/// `<dataDir>\updates\status.json`, written by the applier (`omp-desktop-host --apply-update`).
#[derive(Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UpdateRunStatus {
    state: RunState,
    #[serde(default)]
    mode: Option<UpdateMode>,
    #[serde(default)]
    from_commit: Option<String>,
    #[serde(default)]
    to_commit: Option<String>,
    #[serde(default)]
    exit_code: Option<i32>,
    #[serde(default)]
    message: Option<String>,
    log_file: String,
    /// ISO 8601.
    started_at: String,
    #[serde(default)]
    finished_at: Option<String>,
    #[serde(default)]
    timings: Option<UpdateTimings>,
    /// A failed apply put the previous files back.
    #[serde(default)]
    rolled_back: bool,
}

fn valid_commit(c: &str) -> Option<String> {
    let c = c.trim();
    (c.len() == 40 && c.bytes().all(|b| b.is_ascii_hexdigit())).then(|| c.to_ascii_lowercase())
}

fn installed_stamp() -> (Option<String>, Option<bool>) {
    let dirty = match BUILD_DIRTY {
        "true" => Some(true),
        "false" => Some(false),
        _ => None,
    };
    (valid_commit(BUILD_COMMIT), dirty)
}

fn installed_app_version() -> Option<String> {
    let v = BUILD_APP_VERSION.trim();
    (!v.is_empty() && v != "unknown").then(|| v.to_owned())
}

/// The 40-hex commit (or `"unknown"`) compiled into this GUI binary (`build.rs`).
pub fn build_commit() -> &'static str {
    BUILD_COMMIT
}

/// `omp-desktop.exe --version`: one stamp line, `omp-desktop <version> commit=<sha|unknown>
/// dirty=<true|false|unknown>` (the host's `--version` format). Printed by `main` before any app
/// state exists; preparing an update runs it once so the exe's first-run antivirus scan happens then.
pub fn version_line() -> String {
    format!(
        "omp-desktop {} commit={BUILD_COMMIT} dirty={BUILD_DIRTY}",
        env!("CARGO_PKG_VERSION")
    )
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

fn display(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// The checkout to update: `OMP_DESKTOP_UPDATE_CHECKOUT` as-is, else the main working tree of the
/// repository this GUI was built from. `Err` holds the human reason it is unavailable.
fn resolve_checkout() -> Result<PathBuf, String> {
    if let Some(dir) = std::env::var_os(CHECKOUT_ENV).filter(|v| !v.is_empty()) {
        let dir = PathBuf::from(dir);
        if !dir.is_absolute() {
            return Err(format!(
                "{CHECKOUT_ENV} must be an absolute path: {}",
                dir.display()
            ));
        }
        if !dir.is_dir() {
            return Err(format!(
                "{CHECKOUT_ENV} folder not found: {}",
                dir.display()
            ));
        }
        return Ok(dir);
    }
    checkout_of_source(Path::new(SOURCE_DIR))
}

/// Main working tree of the repository containing `source`. A `source` that no longer exists but
/// sat directly in a `<root>\.worktrees` folder (the update stage worktree, or a removed linked
/// worktree) resolves through `<root>` instead.
fn checkout_of_source(source: &Path) -> Result<PathBuf, String> {
    let shown = source.display();
    let repo = if source.is_dir() {
        source
    } else {
        source
            .parent()
            .filter(|p| {
                p.file_name()
                    .is_some_and(|n| n.eq_ignore_ascii_case(WORKTREES_DIR))
            })
            .and_then(Path::parent)
            .filter(|root| root.is_dir())
            .ok_or_else(|| {
                format!("the checkout this GUI was built from ({shown}) no longer exists")
            })?
    };
    match main_working_tree(&repo.to_string_lossy()) {
        Ok(Some(main)) => Ok(main),
        Ok(None) => Err(format!(
            "{} is not in a git repository with a main working tree",
            repo.display()
        )),
        Err(e) => Err(format!(
            "cannot resolve the main working tree of {}: {}",
            repo.display(),
            redact_urls(&e.message)
        )),
    }
}

/// Trimmed stdout of a successful `git <args>` in `dir`; failures carry `what` and redacted stderr.
fn git_text<const N: usize>(dir: &Path, args: [&str; N], what: &str) -> CmdResult<String> {
    let out = git(dir, args, MAX_OUTPUT)?;
    if !out.ok() {
        let err = out.into_error(what);
        return Err(CmdError::new(err.code, redact_urls(&err.message)));
    }
    Ok(out.stdout_text().trim().to_owned())
}

/// Fetches `main` from `origin` into `origin/main`.
fn fetch(dir: &Path) -> CmdResult<()> {
    let out = git_limited(
        dir,
        [
            "fetch",
            "--no-tags",
            "--no-write-fetch-head",
            "--quiet",
            REMOTE,
            FETCH_REFSPEC,
        ],
        MAX_OUTPUT,
        &Limits::timeout(FETCH_TIMEOUT),
    )?;
    if out.ok() {
        return Ok(());
    }
    let err = out.into_error(&format!("git fetch {REMOTE} {BRANCH}"));
    Err(CmdError::new(err.code, redact_urls(&err.message)))
}

/// Whether the object database has `commit` (40 hex, already validated).
fn has_commit(dir: &Path, commit: &str) -> CmdResult<bool> {
    let spec = format!("{commit}^{{commit}}");
    let out = git(dir, ["cat-file", "-e", spec.as_str()], MAX_OUTPUT)?;
    Ok(out.ok())
}

/// `git show origin/main:scripts/host-paths.txt`: one path per line, blank lines and `#` comment
/// lines ignored.
fn parse_host_paths(text: &str) -> Vec<String> {
    text.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .map(str::to_owned)
        .collect()
}

/// `git log --format=%H%x1f%s` lines.
fn parse_log(text: &str) -> Vec<UpdateCommit> {
    text.lines()
        .filter_map(|l| {
            let (sha, subject) = l.split_once('\x1f')?;
            Some(UpdateCommit {
                sha: valid_commit(sha)?,
                subject: subject.to_owned(),
            })
        })
        .collect()
}

/// Whether the host-side paths differ between the running host's commit and `latest`. A host
/// commit git does not know means a full install anyway: `Some(true)`. No host-paths file in
/// `latest`: `None`.
fn host_changed(dir: &Path, host_commit: Option<&str>, latest: &str) -> CmdResult<Option<bool>> {
    let Some(host) = host_commit.and_then(valid_commit) else {
        return Ok(Some(true));
    };
    if !has_commit(dir, &host)? {
        return Ok(Some(true));
    }
    let spec = format!("{latest}:{HOST_PATHS_FILE}");
    let file = git(dir, ["show", spec.as_str()], MAX_OUTPUT)?;
    if !file.ok() {
        return Ok(None);
    }
    let paths = parse_host_paths(&file.stdout_text());
    if paths.is_empty() {
        return Ok(None);
    }
    let mut args = vec![
        "diff".to_owned(),
        "--quiet".to_owned(),
        host,
        latest.to_owned(),
        "--".to_owned(),
    ];
    args.extend(paths);
    let diff = git(dir, &args, MAX_OUTPUT)?;
    match diff.status.code() {
        Some(0) => Ok(Some(false)),
        Some(1) => Ok(Some(true)),
        _ => {
            let err = diff.into_error("git diff");
            Err(CmdError::new(err.code, redact_urls(&err.message)))
        }
    }
}

struct Comparison {
    latest: String,
    behind: Option<u32>,
    commits: Vec<UpdateCommit>,
    installed_version: Option<String>,
    latest_version: Option<String>,
    releases: Vec<crate::release_updates::ReleaseNote>,
    host_changed: Option<bool>,
}

fn compare(dir: &Path, installed: &str, host_commit: Option<&str>) -> CmdResult<Comparison> {
    fetch(dir)?;
    let latest = git_text(
        dir,
        [
            "rev-parse",
            "--verify",
            "--quiet",
            "refs/remotes/origin/main^{commit}",
        ],
        "git rev-parse origin/main",
    )?;
    let latest = valid_commit(&latest)
        .ok_or_else(|| CmdError::new("git_failed", format!("{REMOTE}/{BRANCH} is not a commit")))?;
    let (behind, commits) = if has_commit(dir, installed)? {
        let range = format!("{installed}..{latest}");
        let count = git_text(dir, ["rev-list", "--count", range.as_str()], "git rev-list")?;
        let count = count.parse::<u32>().map_err(|_| {
            CmdError::new(
                "git_failed",
                format!("git rev-list --count printed {count:?}"),
            )
        })?;
        let max = MAX_COMMITS.to_string();
        let log = git_text(
            dir,
            [
                "log",
                "-n",
                max.as_str(),
                "--format=%H%x1f%s",
                range.as_str(),
            ],
            "git log",
        )?;
        (Some(count), parse_log(&log))
    } else {
        (None, Vec::new())
    };
    let releases = git_text(
        dir,
        ["show", "refs/remotes/origin/main:release-notes.json"],
        "git show release-notes.json",
    )
    .ok()
    .and_then(|text| crate::release_updates::parse_release_notes(&text).ok())
    .map(|f| f.releases.into_iter().take(MAX_COMMITS).collect::<Vec<_>>())
    .unwrap_or_default();
    let latest_version = releases.first().map(|r| r.version.clone());
    let installed_version = git_text(
        dir,
        ["show", &format!("{installed}:release-notes.json")],
        "git show installed release-notes.json",
    )
    .ok()
    .and_then(|text| crate::release_updates::parse_release_notes(&text).ok())
    .and_then(|f| f.releases.into_iter().next())
    .map(|r| r.version);
    Ok(Comparison {
        host_changed: host_changed(dir, host_commit, &latest)?,
        latest,
        behind,
        commits,
        installed_version,
        latest_version,
        releases,
    })
}

/// Resolves the displayed installed version, avoiding the base binary's compile-time
/// `BUILD_APP_VERSION` when a newer external `WebOnly` bundle is active.
fn resolve_installed_version(
    is_current: bool,
    latest_version: Option<&str>,
    active_web_commit: Option<&str>,
    active_web_version: Option<&str>,
    bin_commit: Option<&str>,
    bin_version: Option<&str>,
    releases: &[crate::release_updates::ReleaseNote],
) -> Option<String> {
    if is_current {
        if let Some(v) = latest_version {
            return Some(v.to_owned());
        }
    }
    if let Some(v) = active_web_version {
        return Some(v.to_owned());
    }
    if let Some(web_c) = active_web_commit {
        if let Some(rel) = releases.iter().find(|r| {
            r.commit
                .as_deref()
                .and_then(valid_commit)
                .is_some_and(|c| c.eq_ignore_ascii_case(web_c))
        }) {
            return Some(rel.version.clone());
        }
        if bin_commit.is_some_and(|b| b.eq_ignore_ascii_case(web_c)) {
            return bin_version.map(str::to_owned);
        }
        return None;
    }
    bin_version.map(str::to_owned)
}

fn check_from_release(
    repo: &str,
    host_commit: Option<&str>,
    installed_commit: Option<String>,
    installed_dirty: Option<bool>,
    active_web_commit: Option<&str>,
    active_web_version: Option<&str>,
    bin_commit: Option<&str>,
) -> Result<UpdateStatus, String> {
    let manifest = crate::release_updates::fetch_manifest(repo)?;
    let latest = valid_commit(&manifest.commit)
        .ok_or_else(|| format!("release manifest has invalid commit {:?}", manifest.commit))?;
    let is_current = installed_commit
        .as_deref()
        .is_some_and(|c| c.eq_ignore_ascii_case(&latest));
    let commits = if is_current {
        Vec::new()
    } else {
        crate::release_updates::to_update_commits(&manifest, installed_commit.as_deref())
    };
    let behind = if is_current {
        Some(0)
    } else if !commits.is_empty() {
        Some(u32::try_from(commits.len()).unwrap_or(u32::MAX))
    } else {
        None
    };
    let host_changed = match (
        host_commit.and_then(valid_commit),
        manifest.min_host_commit.as_deref().and_then(valid_commit),
    ) {
        (Some(h), Some(min_h)) => Some(h != min_h),
        _ => Some(true),
    };
    let releases: Vec<_> = manifest.releases.iter().take(MAX_COMMITS).cloned().collect();
    let latest_version = manifest
        .app_version
        .clone()
        .or_else(|| releases.first().map(|r| r.version.clone()));
    let bin_version = installed_app_version();
    let installed_version = resolve_installed_version(
        is_current,
        latest_version.as_deref(),
        active_web_commit,
        active_web_version,
        bin_commit,
        bin_version.as_deref(),
        &releases,
    );
    Ok(UpdateStatus {
        state: if is_current {
            CheckState::Current
        } else {
            CheckState::Available
        },
        reason: None,
        checkout: Some(format!("github:{repo}")),
        installed_commit,
        installed_dirty,
        installed_version,
        latest_commit: Some(latest),
        latest_version,
        behind,
        commits,
        releases,
        host_changed,
        checked_at: now_ms(),
    })
}

fn check(
    host_commit: Option<String>,
    active_web_commit: Option<String>,
    active_web_version: Option<String>,
) -> UpdateStatus {
    let (bin_commit, bin_dirty) = installed_stamp();
    let installed_commit = active_web_commit.clone().or_else(|| bin_commit.clone());
    let installed_dirty = if installed_commit.is_some() && bin_dirty == Some(true) {
        Some(true)
    } else {
        bin_dirty
    };
    let bin_version = installed_app_version();
    let fallback_installed_version = resolve_installed_version(
        false,
        None,
        active_web_commit.as_deref(),
        active_web_version.as_deref(),
        bin_commit.as_deref(),
        bin_version.as_deref(),
        &[],
    );
    let checkout_override = std::env::var_os(CHECKOUT_ENV).is_some_and(|v| !v.is_empty());
    let source = crate::release_updates::configured_source(checkout_override);
    let mut release_err: Option<String> = None;

    if matches!(
        source,
        crate::release_updates::UpdateSource::Release | crate::release_updates::UpdateSource::Auto
    ) {
        let repo = crate::release_updates::release_repo();
        match check_from_release(
            &repo,
            host_commit.as_deref(),
            installed_commit.clone(),
            installed_dirty,
            active_web_commit.as_deref(),
            active_web_version.as_deref(),
            bin_commit.as_deref(),
        ) {
            Ok(st) => return st,
            Err(err) => {
                if source == crate::release_updates::UpdateSource::Release {
                    return UpdateStatus {
                        state: CheckState::Error,
                        reason: Some(redact_urls(&err)),
                        checkout: Some(format!("github:{repo}")),
                        installed_commit,
                        installed_dirty,
                        installed_version: fallback_installed_version,
                        latest_version: None,
                        latest_commit: None,
                        behind: None,
                        commits: Vec::new(),
                        releases: Vec::new(),
                        host_changed: None,
                        checked_at: now_ms(),
                    };
                }
                release_err = Some(err);
            }
        }
    }

    let mut status = UpdateStatus {
        state: CheckState::Unavailable,
        reason: None,
        checkout: None,
        installed_commit,
        installed_dirty,
        installed_version: fallback_installed_version,
        latest_commit: None,
        latest_version: None,
        behind: None,
        commits: Vec::new(),
        releases: Vec::new(),
        host_changed: None,
        checked_at: 0,
    };
    match resolve_checkout() {
        Err(reason) => {
            status.reason = Some(match release_err {
                Some(re) => format!(
                    "GitHub release check failed ({}); local checkout unavailable ({reason})",
                    redact_urls(&re)
                ),
                None => reason,
            });
        }
        Ok(checkout) => {
            status.checkout = Some(display(&checkout));
            match status.installed_commit.as_deref() {
                None => status.reason = Some("build commit unknown".into()),
                Some(installed) => match compare(&checkout, installed, host_commit.as_deref()) {
                    Ok(c) => {
                        status.state = if c.behind == Some(0) {
                            CheckState::Current
                        } else {
                            CheckState::Available
                        };
                        status.latest_commit = Some(c.latest);
                        status.latest_version = c.latest_version;
                        if c.behind == Some(0) && status.latest_version.is_some() {
                            status.installed_version = status.latest_version.clone();
                        } else if c.installed_version.is_some() {
                            status.installed_version = c.installed_version;
                        }
                        status.behind = c.behind;
                        status.commits = c.commits;
                        status.releases = c.releases;
                        status.host_changed = c.host_changed;
                    }
                    Err(e) => {
                        status.state = CheckState::Error;
                        status.reason = Some(redact_urls(&e.message));
                    }
                },
            }
        }
    }
    status.checked_at = now_ms();
    status
}

/// Fetches `origin/main` and compares it with this GUI's build commit. `hostCommit` is the running
/// host's commit (`host.info`), used for `hostChanged`. Never fails: problems are reported as the
/// `unavailable`/`error` states.
#[tauri::command]
pub async fn update_check(
    app: tauri::AppHandle,
    host_commit: Option<String>,
) -> CmdResult<UpdateStatus> {
    use tauri::Manager;
    let web = app.state::<crate::web_assets::WebAssetsState>();
    let active_web = web.active_commit();
    let active_web_version = web.active_app_version();
    blocking(move || Ok(check(host_commit, active_web, active_web_version))).await
}

fn updates_dir(data_dir: &str) -> CmdResult<PathBuf> {
    let dir = Path::new(data_dir);
    if data_dir.is_empty() || !dir.is_absolute() {
        return Err(CmdError::invalid(format!(
            "dataDir must be an absolute path: {data_dir:?}"
        )));
    }
    Ok(dir.join("updates"))
}

fn commit_arg(commit: &str) -> CmdResult<String> {
    valid_commit(commit)
        .ok_or_else(|| CmdError::invalid(format!("not a 40-hex commit: {commit:?}")))
}

fn short(sha: &str) -> &str {
    sha.get(..7).unwrap_or(sha)
}

/// JSON a script or the applier wrote (UTF-8, maybe with a BOM); `None` when the file does not
/// exist. Also returns when it was last written.
fn read_json<T: for<'de> Deserialize<'de>>(path: &Path) -> CmdResult<Option<(T, SystemTime)>> {
    let text = match fs::read_to_string(path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(CmdError::io(path.display(), e)),
    };
    let written = fs::metadata(path)
        .and_then(|m| m.modified())
        .unwrap_or(UNIX_EPOCH);
    let value = serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|e| {
        CmdError::new(
            "invalid_status",
            format!("{} is not valid: {e}", path.display()),
        )
    })?;
    Ok(Some((value, written)))
}

fn modified(path: &Path) -> Option<SystemTime> {
    fs::metadata(path).and_then(|m| m.modified()).ok()
}

/// `ms` since the Unix epoch as ISO 8601 UTC (`2026-10-17T19:34:39.123Z`).
fn iso_utc(ms: u64) -> String {
    let secs = ms / 1000;
    let (days, rem) = (secs / 86_400, secs % 86_400);
    // Civil date from days since 1970-01-01 (Howard Hinnant's `civil_from_days`).
    let z = days + 719_468;
    let era = z / 146_097;
    let doe = z % 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + u64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60,
        ms % 1000
    )
}

/// Whether two absolute paths name the same file: normalized like `GetFullPathName` (separators,
/// `.`/`..`), compared case-insensitively. Mirrors `update.ps1`'s host-file check.
fn same_path(a: &Path, b: &Path) -> bool {
    let norm = |p: &Path| {
        std::path::absolute(p).map(|p| {
            p.to_string_lossy()
                .trim_end_matches(['\\', '/'])
                .to_lowercase()
        })
    };
    matches!((norm(a), norm(b)), (Ok(a), Ok(b)) if a == b)
}

/// Why this GUI may not prepare or apply an update: it is a test GUI (`instance` set) or connects
/// to a test host (`host_file` naming another file than `real_host_file`).
fn test_host_reason_from(
    instance: Option<OsString>,
    host_file: Option<OsString>,
    real_host_file: &Path,
) -> Option<String> {
    if instance.is_some_and(|v| !v.is_empty()) {
        return Some(format!("{INSTANCE_ENV} is set (test GUI)"));
    }
    let host_file = PathBuf::from(host_file.filter(|v| !v.is_empty())?);
    (!same_path(&host_file, real_host_file)).then(|| {
        format!(
            "{HOST_FILE_ENV} names a test host ({})",
            host_file.display()
        )
    })
}

/// Refuses in a test GUI (`OMP_DESKTOP_INSTANCE`) or with a test host (`OMP_DESKTOP_HOST_FILE`
/// naming another file than the real `host.json`): preparing and applying act on the real install.
fn refuse_test_host(what: &str) -> CmdResult<()> {
    match test_host_reason_from(
        std::env::var_os(INSTANCE_ENV),
        std::env::var_os(HOST_FILE_ENV),
        &data_dir().join("host.json"),
    ) {
        Some(reason) => Err(CmdError::new(
            "test_instance",
            format!("{reason}: {what} is refused"),
        )),
        None => Ok(()),
    }
}

/// Children started for an update must find the real host the default way: an
/// `OMP_DESKTOP_HOST_FILE` naming the real host file is dropped (a test host was refused before).
fn drop_real_host_file(command: &mut Command) {
    if std::env::var_os(HOST_FILE_ENV)
        .is_some_and(|f| same_path(Path::new(&f), &data_dir().join("host.json")))
    {
        command.env_remove(HOST_FILE_ENV);
    }
}

/// `ERROR_SHARING_VIOLATION`: another handle has the file open.
#[cfg(windows)]
const SHARING_VIOLATION: i32 = 32;

/// Whether an applier holds `<updates>\apply.lock`: the file exists and cannot be opened
/// exclusively. A leftover file nobody holds (a crashed applier) is not held.
#[cfg(windows)]
fn apply_lock_held(updates: &Path) -> CmdResult<bool> {
    use std::os::windows::fs::OpenOptionsExt;
    let path = updates.join(APPLY_LOCK);
    match OpenOptions::new().read(true).share_mode(0).open(&path) {
        Ok(_) => Ok(false),
        Err(e) if e.raw_os_error() == Some(SHARING_VIOLATION) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(CmdError::io(path.display(), e)),
    }
}

#[cfg(not(windows))]
fn apply_lock_held(_updates: &Path) -> CmdResult<bool> {
    Ok(false)
}

/// When process `pid` was created, if it is still running.
#[cfg(windows)]
fn live_process_created(pid: u32) -> Option<SystemTime> {
    use windows_sys::Win32::Foundation::{CloseHandle, FILETIME, STILL_ACTIVE};
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    /// 100 ns intervals between 1601-01-01 (`FILETIME`) and 1970-01-01.
    const EPOCH_DIFF: u64 = 116_444_736_000_000_000;
    let zero = FILETIME {
        dwLowDateTime: 0,
        dwHighDateTime: 0,
    };
    let (mut created, mut exited, mut kernel, mut user) = (zero, zero, zero, zero);
    // SAFETY: plain Win32 calls on a handle we own and close before returning.
    let live = unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        let mut code = 0u32;
        let live = GetExitCodeProcess(handle, &mut code) != 0
            && code == STILL_ACTIVE as u32
            && GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user) != 0;
        CloseHandle(handle);
        live
    };
    let ticks = (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
    live.then(|| UNIX_EPOCH + Duration::from_nanos(ticks.saturating_sub(EPOCH_DIFF) * 100))
}

#[cfg(not(windows))]
fn live_process_created(_pid: u32) -> Option<SystemTime> {
    None
}

/// Whether the prepare process that last wrote `prepare.json` (at `written`) still runs: `pid` is
/// alive and was created before that write (a later process reusing the pid does not count).
fn prepare_alive(pid: u32, written: SystemTime) -> bool {
    live_process_created(pid).is_some_and(|created| created <= written)
}

fn read_staged(updates: &Path) -> Option<Staged> {
    let path = updates.join(STAGE_DIR).join("manifest.json");
    // A stage being swapped in (renamed over) or a broken manifest reads as nothing staged.
    let (manifest, _) = read_json::<StageManifest>(&path).ok()??;
    if manifest.version != MANIFEST_VERSION {
        return None;
    }
    Some(Staged {
        commit: valid_commit(&manifest.commit)?,
        mode: UpdateMode::parse(&manifest.mode)?,
        via: manifest.via,
        app_version: manifest.app_version,
    })
}

/// The prepare state from `prepare.json` (as written at the given time), the stage manifest and
/// whether an applier runs. A live `preparing` process wins; a dead one reads as `failed`
/// (interrupted). Otherwise a `failed` prepare of another commit than the stage's is reported;
/// else a valid stage is `ready` (also one `scripts/update.ps1` wrote, which leaves
/// `prepare.json` alone), else `none`.
fn derive_prepare_state(
    prepare: Option<(PrepareFile, SystemTime)>,
    staged: Option<Staged>,
    applying: bool,
    alive: impl Fn(u32, SystemTime) -> bool,
) -> PrepareState {
    if let Some((file, written)) = prepare {
        let target = file.target_commit.as_deref().and_then(valid_commit);
        let report = |state, message| PrepareState {
            state,
            target_commit: target.clone(),
            mode: file.mode.as_deref().and_then(UpdateMode::parse),
            via: None,
            started_at: file.started_at.clone(),
            finished_at: file.finished_at.clone(),
            message,
            log_file: file.log_file.clone(),
            applying,
        };
        match file.state.as_str() {
            "preparing" if file.pid.is_some_and(|pid| alive(pid, written)) => {
                return report(PrepareKind::Preparing, None);
            }
            "preparing" => {
                return report(PrepareKind::Failed, Some(INTERRUPTED_PREPARE.into()));
            }
            // A failure before the target was known (no `targetCommit`) is a failure too.
            "failed"
                if target.is_none() || staged.as_ref().map(|s| &s.commit) != target.as_ref() =>
            {
                let message = file.message.clone().or_else(|| Some("see log".into()));
                return report(PrepareKind::Failed, message);
            }
            _ => {}
        }
        if let Some(staged) = staged {
            // The prepare report belongs to this stage only when it names the same commit.
            let own = target.as_deref() == Some(staged.commit.as_str());
            return PrepareState {
                state: PrepareKind::Ready,
                target_commit: Some(staged.commit),
                mode: Some(staged.mode),
                via: staged.via,
                started_at: own.then(|| file.started_at.clone()).flatten(),
                finished_at: own.then(|| file.finished_at.clone()).flatten(),
                message: None,
                log_file: own.then(|| file.log_file.clone()).flatten(),
                applying,
            };
        }
        return PrepareState::none(applying);
    }
    match staged {
        Some(staged) => PrepareState {
            state: PrepareKind::Ready,
            target_commit: Some(staged.commit),
            mode: Some(staged.mode),
            via: staged.via,
            ..PrepareState::none(applying)
        },
        None => PrepareState::none(applying),
    }
}

fn prepare_state(updates: &Path) -> CmdResult<PrepareState> {
    // A prepare.json being replaced or broken reads as no report; the next poll sees the new one.
    let prepare = read_json::<PrepareFile>(&updates.join(PREPARE_FILE))
        .ok()
        .flatten();
    Ok(derive_prepare_state(
        prepare,
        read_staged(updates),
        apply_lock_held(updates)?,
        prepare_alive,
    ))
}

/// Runs a git command that changes the stage worktree; failures carry `what` and redacted stderr.
fn git_change<I, S>(dir: &Path, args: I, what: &str) -> CmdResult<()>
where
    I: IntoIterator<Item = S>,
    S: AsRef<std::ffi::OsStr>,
{
    let out = git_limited(dir, args, MAX_OUTPUT, &Limits::timeout(STAGE_GIT_TIMEOUT))?;
    if out.ok() {
        return Ok(());
    }
    let err = out.into_error(what);
    Err(CmdError::new(err.code, redact_urls(&err.message)))
}

/// Whether `meta` is a symbolic link, junction or other reparse point.
fn is_link(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

fn stage_invalid(stage: &Path, why: impl std::fmt::Display) -> CmdError {
    CmdError::new(
        "stage_invalid",
        format!(
            "{} is not this repository's update stage worktree ({why}); nothing was changed. Delete that folder, then check for updates again",
            stage.display()
        ),
    )
}

/// Refuses `.worktrees` or the stage folder being a link or junction: the stage must be exactly
/// that folder, never something it points to.
fn refuse_link(path: &Path, stage: &Path) -> CmdResult<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) if is_link(&meta) => Err(stage_invalid(
            stage,
            format_args!("{} is a link or junction", path.display()),
        )),
        _ => Ok(()),
    }
}

/// Before any `checkout --force` or `clean` in `stage`: it must resolve to exactly
/// `<canonical checkout>\.worktrees\.omp-update-stage` (no link on the way), be its own git
/// toplevel with `common` (the checkout's) as its git common dir, and be listed by
/// `git worktree list` there: a linked worktree of this repository, never the checkout itself or
/// anything else.
fn verify_stage(checkout: &Path, common: &Path, stage: &Path) -> CmdResult<()> {
    refuse_link(&checkout.join(WORKTREES_DIR), stage)?;
    refuse_link(stage, stage)?;
    let canonical = |p: &Path| {
        fs::canonicalize(p)
            .map(simplify)
            .map_err(|e| stage_invalid(stage, format_args!("{}: {e}", p.display())))
    };
    let real = canonical(stage)?;
    let main = canonical(checkout)?;
    if same_path(&real, &main) || !same_path(&real, &main.join(WORKTREES_DIR).join(STAGE_WORKTREE))
    {
        return Err(stage_invalid(
            stage,
            format_args!("it resolves to {}", real.display()),
        ));
    }
    let out = git_text(
        &real,
        [
            "rev-parse",
            "--path-format=absolute",
            "--show-toplevel",
            "--git-common-dir",
        ],
        "git rev-parse (stage worktree)",
    )
    .map_err(|e| stage_invalid(stage, e.message))?;
    let mut lines = out.lines();
    let (Some(top), Some(stage_common)) = (lines.next(), lines.next()) else {
        return Err(stage_invalid(stage, "git rev-parse printed no toplevel"));
    };
    if !same_path(&canonical(Path::new(top))?, &real) {
        return Err(stage_invalid(
            stage,
            format_args!("its git toplevel is {top}"),
        ));
    }
    if !same_path(&canonical(Path::new(stage_common))?, &canonical(common)?) {
        return Err(stage_invalid(stage, "it belongs to another repository"));
    }
    let listed = worktree_list(checkout)?.iter().skip(1).any(|w| {
        !w.prunable
            && fs::canonicalize(&w.path)
                .map(simplify)
                .is_ok_and(|p| same_path(&p, &real))
    });
    if !listed {
        return Err(stage_invalid(
            stage,
            "git worktree list does not name it as a linked worktree",
        ));
    }
    Ok(())
}

/// Puts the stage worktree `<checkout>\.worktrees\.omp-update-stage` at `commit` (detached), with
/// no tracked change and no untracked file (ignored build output such as `target\` and
/// `node_modules\` stays, so builds are incremental). Created with `git worktree add` the first
/// time; a leftover folder that is no worktree is deleted first. The destructive `checkout
/// --force` and `clean` run only after [`verify_stage`].
fn ensure_stage(checkout: &Path, commit: &str) -> CmdResult<PathBuf> {
    let common = git_text(
        checkout,
        ["rev-parse", "--path-format=absolute", "--git-common-dir"],
        "git rev-parse --git-common-dir",
    )?;
    let common = Path::new(&common);
    let stage = checkout.join(WORKTREES_DIR).join(STAGE_WORKTREE);
    refuse_link(&checkout.join(WORKTREES_DIR), &stage)?;
    refuse_link(&stage, &stage)?;
    ensure_excluded(checkout, common)?;
    if stage.join(".git").exists() {
        verify_stage(checkout, common, &stage)?;
        git_change(
            &stage,
            ["checkout", "--detach", "--force", "--quiet", commit],
            "git checkout (stage worktree)",
        )?;
    } else {
        if fs::symlink_metadata(&stage).is_ok() {
            fs::remove_dir_all(&stage).map_err(|e| CmdError::io(stage.display(), e))?;
        }
        fs::create_dir_all(checkout.join(WORKTREES_DIR))
            .map_err(|e| CmdError::io(checkout.join(WORKTREES_DIR).display(), e))?;
        git_change(
            checkout,
            [
                "worktree".as_ref(),
                "add".as_ref(),
                "--detach".as_ref(),
                "--force".as_ref(),
                "--quiet".as_ref(),
                stage.as_os_str(),
                commit.as_ref(),
            ],
            "git worktree add (stage worktree)",
        )?;
        verify_stage(checkout, common, &stage)?;
    }
    git_change(&stage, ["clean", "-fdq"], "git clean (stage worktree)")?;
    Ok(stage)
}

/// Starts `command` with no stdio, outside this GUI's job (it may be the host's kill-on-close job,
/// and an apply stops this GUI and maybe the host); a job that forbids breaking away gets a plain
/// launch, the best available.
#[cfg(windows)]
fn spawn_detached(command: &mut Command, flags: u32) -> std::io::Result<Child> {
    use std::os::windows::process::CommandExt;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
    let flags = flags | CREATE_NEW_PROCESS_GROUP;
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    command
        .creation_flags(flags | CREATE_BREAKAWAY_FROM_JOB)
        .spawn()
        .or_else(|_| command.creation_flags(flags).spawn())
}

#[cfg(not(windows))]
fn spawn_detached(command: &mut Command, _flags: u32) -> std::io::Result<Child> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
}

/// Waits up to [`PREPARE_REPORT_WAIT`] for `child` to report in `prepare.json`. A prepare that
/// has not reported yet reads as preparing `commit`.
fn await_prepare_report(updates: &Path, mut child: Child, commit: &str) -> CmdResult<PrepareState> {
    let path = updates.join(PREPARE_FILE);
    let pid = child.id();
    let started = iso_utc(now_ms());
    let deadline = Instant::now() + PREPARE_REPORT_WAIT;
    loop {
        let exited = child.try_wait().ok().flatten();
        let own = read_json::<PrepareFile>(&path)
            .ok()
            .flatten()
            .is_some_and(|(f, _)| f.pid == Some(pid));
        if own {
            return prepare_state(updates);
        }
        if let Some(status) = exited {
            return Err(CmdError::new(
                "prepare_failed",
                format!(
                    "prepare-update.ps1 exited ({status}) without reporting in {}; see the prepare logs in {}",
                    path.display(),
                    updates.display()
                ),
            ));
        }
        if Instant::now() >= deadline {
            return Ok(PrepareState {
                state: PrepareKind::Preparing,
                target_commit: Some(commit.to_owned()),
                started_at: Some(started),
                ..PrepareState::none(false)
            });
        }
        std::thread::sleep(REPORT_POLL);
    }
}

/// Writes `prepare.json` atomically.
fn write_prepare_json(path: &Path, value: &serde_json::Value) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("create {}: {e}", parent.display()))?;
    }
    let tmp = path.with_extension(format!("json.tmp-{}", std::process::id()));
    let text = serde_json::to_string_pretty(value).map_err(|e| format!("serialize: {e}"))?;
    fs::write(&tmp, text.as_bytes()).map_err(|e| format!("write {}: {e}", tmp.display()))?;
    if fs::rename(&tmp, path).is_err() {
        let _ = fs::remove_file(path);
        fs::rename(&tmp, path).map_err(|e| format!("rename {}: {e}", path.display()))?;
    }
    Ok(())
}

/// Reads the installed host exe's `--version` commit and SHA-256 for staging a prebuilt release.
fn installed_host_baseline(install_dir: &Path) -> (Option<String>, Option<String>) {
    let host_exe = install_dir.join("omp-desktop-host.exe");
    let sha = crate::release_updates::file_sha256(&host_exe).ok();
    let mut cmd = Command::new(&host_exe);
    cmd.arg("--version");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(crate::panes::process::CREATE_NO_WINDOW);
    }
    let commit = cmd.output().ok().and_then(|out| {
        if !out.status.success() {
            return None;
        }
        let text = String::from_utf8_lossy(&out.stdout);
        text.split_whitespace()
            .find_map(|tok| tok.strip_prefix("commit="))
            .and_then(valid_commit)
    });
    (commit, sha)
}

/// Prepares an update by downloading verified prebuilt assets from GitHub Releases `latest-main`
/// on a background thread, writing the standard `prepare.json` and `<updates>\stage\`.
fn start_release_prepare(
    updates: &Path,
    repo: String,
    manifest: crate::release_updates::ReleaseManifest,
    commit: String,
) -> CmdResult<PrepareState> {
    fs::create_dir_all(updates).map_err(|e| CmdError::io(updates.display(), e))?;
    let install_dir = crate::release_updates::install_dir_for_current_exe();
    let (host_commit, host_sha) = installed_host_baseline(&install_dir);
    let gui_bin_commit = valid_commit(BUILD_COMMIT);
    let plan = crate::release_updates::plan_mode(
        &manifest,
        host_commit.as_deref(),
        gui_bin_commit.as_deref(),
    )
    .map_err(|e| CmdError::new("prepare_failed", e))?;

    let started_at = iso_utc(now_ms());
    let log_path = updates.join(format!("prepare-release-{}.log", now_ms()));
    let prepare_path = updates.join(PREPARE_FILE);
    let pid = std::process::id();
    let mode_str = match plan.mode {
        UpdateMode::WebOnly => "WebOnly",
        UpdateMode::GuiOnly => "GuiOnly",
        UpdateMode::Full => "Full",
    };
    let init_json = serde_json::json!({
        "state": "preparing",
        "targetCommit": commit,
        "mode": mode_str,
        "via": plan.via,
        "pid": pid,
        "startedAt": started_at,
        "finishedAt": null,
        "message": format!("Downloading prebuilt {mode_str} update from github:{repo}"),
        "logFile": display(&log_path),
    });
    write_prepare_json(&prepare_path, &init_json)
        .map_err(|e| CmdError::new("prepare_failed", e))?;

    let updates_bg = updates.to_path_buf();
    let commit_bg = commit.clone();
    let started_bg = started_at.clone();
    let log_bg = log_path.clone();
    let plan_bg = plan.clone();
    std::thread::spawn(move || {
        let mut log_lines = vec![format!(
            "prepare-release: repo={repo} commit={commit_bg} mode={mode_str} via={:?}",
            plan_bg.via
        )];
        let result: Result<(), String> = (|| {
            let tmp = updates_bg.join(format!("stage.tmp-{pid}"));
            let _ = fs::remove_dir_all(&tmp);
            fs::create_dir_all(&tmp).map_err(|e| format!("create {}: {e}", tmp.display()))?;

            let mut files_json: Vec<serde_json::Value> = Vec::new();
            let mut web_manifest_rel: Option<&str> = None;
            let mut installer_rel: Option<String> = None;
            let mut warm_exes: Vec<PathBuf> = Vec::new();

            match plan_bg.mode {
                UpdateMode::WebOnly => {
                    let asset = manifest
                        .assets
                        .web
                        .as_ref()
                        .ok_or_else(|| "release manifest missing web asset".to_owned())?;
                    let archive = tmp.join(&asset.name);
                    log_lines.push(format!("downloading {} ({} bytes)", asset.name, asset.size));
                    crate::release_updates::download_asset(&repo, &asset.name, &archive)?;
                    crate::release_updates::verify_file(&archive, asset.size, &asset.sha256)?;
                    let web_dir = tmp.join("web");
                    crate::web_assets::extract_web_archive(&archive, &web_dir)?;
                    let _ = fs::remove_file(&archive);
                    crate::web_assets::verify_bundle_dir(&web_dir, &commit_bg)?;
                    web_manifest_rel = Some("web\\manifest.json");
                }
                UpdateMode::GuiOnly => {
                    let asset = manifest
                        .assets
                        .gui_exe
                        .as_ref()
                        .ok_or_else(|| "release manifest missing guiExe asset".to_owned())?;
                    let gui_dest = tmp.join("files").join("omp-desktop.exe");
                    log_lines.push(format!("downloading {} ({} bytes)", asset.name, asset.size));
                    crate::release_updates::download_asset(&repo, &asset.name, &gui_dest)?;
                    crate::release_updates::verify_file(&gui_dest, asset.size, &asset.sha256)?;
                    files_json.push(serde_json::json!({
                        "dest": "omp-desktop.exe",
                        "size": asset.size,
                        "sha256": asset.sha256,
                    }));
                    let applier_dst = tmp.join("applier").join("omp-desktop-host.exe");
                    fs::create_dir_all(applier_dst.parent().unwrap())
                        .map_err(|e| format!("create applier dir: {e}"))?;
                    fs::copy(install_dir.join("omp-desktop-host.exe"), &applier_dst)
                        .map_err(|e| format!("copy installed host applier: {e}"))?;
                    warm_exes.push(PathBuf::from("applier\\omp-desktop-host.exe"));
                    warm_exes.push(PathBuf::from("files\\omp-desktop.exe"));
                }
                UpdateMode::Full => {
                    let host_asset = manifest
                        .assets
                        .host_exe
                        .as_ref()
                        .ok_or_else(|| "release manifest missing hostExe asset".to_owned())?;
                    let applier_dst = tmp.join("applier").join("omp-desktop-host.exe");
                    log_lines.push(format!("downloading {} ({} bytes)", host_asset.name, host_asset.size));
                    crate::release_updates::download_asset(&repo, &host_asset.name, &applier_dst)?;
                    crate::release_updates::verify_file(&applier_dst, host_asset.size, &host_asset.sha256)?;
                    warm_exes.push(PathBuf::from("applier\\omp-desktop-host.exe"));

                    if plan_bg.via.as_deref() == Some("swap") {
                        for item in &manifest.assets.payload {
                            let dest = tmp.join("files").join(item.dest.replace('/', "\\"));
                            if item.asset_name == host_asset.name {
                                if let Some(parent) = dest.parent() {
                                    fs::create_dir_all(parent)
                                        .map_err(|e| format!("create dir: {e}"))?;
                                }
                                fs::copy(&applier_dst, &dest)
                                    .map_err(|e| format!("copy host payload: {e}"))?;
                            } else {
                                log_lines.push(format!("downloading {} -> {}", item.asset_name, item.dest));
                                crate::release_updates::download_asset(&repo, &item.asset_name, &dest)?;
                                crate::release_updates::verify_file(&dest, item.size, &item.sha256)?;
                            }
                            files_json.push(serde_json::json!({
                                "dest": item.dest,
                                "size": item.size,
                                "sha256": item.sha256,
                            }));
                        }
                        warm_exes.push(PathBuf::from("files\\omp-desktop-host.exe"));
                        warm_exes.push(PathBuf::from("files\\omp-desktop.exe"));
                    } else if let Some(inst) = manifest.assets.installer.as_ref() {
                        let rel = format!("installer\\{}", inst.name);
                        let dest = tmp.join(&rel);
                        log_lines.push(format!("downloading {} ({} bytes)", inst.name, inst.size));
                        crate::release_updates::download_asset(&repo, &inst.name, &dest)?;
                        crate::release_updates::verify_file(&dest, inst.size, &inst.sha256)?;
                        installer_rel = Some(rel);
                    }
                }
            }

            let stage_app_version = manifest
                .app_version
                .clone()
                .or_else(|| manifest.releases.first().map(|r| r.version.clone()));
            let stage_manifest = serde_json::json!({
                "version": MANIFEST_VERSION,
                "commit": commit_bg,
                "appVersion": stage_app_version,
                "dirty": false,
                "mode": mode_str,
                "via": plan_bg.via,
                "baseline": {
                    "commit": host_commit,
                    "dirty": "false",
                    "hostExeSha256": host_sha,
                    "guiCommit": gui_bin_commit,
                },
                "installDir": display(&install_dir),
                "files": files_json,
                "webManifest": web_manifest_rel,
                "installer": installer_rel,
                "checkout": null,
                "preparedAt": iso_utc(now_ms()),
            });
            write_prepare_json(&tmp.join("manifest.json"), &stage_manifest)?;

            if apply_lock_held(&updates_bg).map_err(|e| e.message)? {
                return Err("an update is currently being applied".into());
            }
            let stage_dir = updates_bg.join(STAGE_DIR);
            let old = updates_bg.join(format!("stage.old-{pid}"));
            let _ = fs::remove_dir_all(&old);
            let had_old = stage_dir.exists();
            if had_old {
                fs::rename(&stage_dir, &old).map_err(|e| format!("move old stage: {e}"))?;
            }
            if let Err(e) = fs::rename(&tmp, &stage_dir) {
                if had_old {
                    let _ = fs::rename(&old, &stage_dir);
                }
                let _ = fs::remove_dir_all(&tmp);
                return Err(format!("activate stage: {e}"));
            }
            let _ = fs::remove_dir_all(&old);

            for rel in warm_exes {
                let exe = stage_dir.join(&rel);
                if exe.is_file() {
                    log_lines.push(format!("warming {}", exe.display()));
                    crate::release_updates::warm_exe(&exe);
                }
            }
            Ok(())
        })();

        let finished_at = iso_utc(now_ms());
        let final_json = match result {
            Ok(()) => {
                log_lines.push("ready".into());
                serde_json::json!({
                    "state": "ready",
                    "targetCommit": commit_bg,
                    "mode": mode_str,
                    "via": plan_bg.via,
                    "pid": pid,
                    "startedAt": started_bg,
                    "finishedAt": finished_at,
                    "message": format!("Ready: {mode_str} update to {} (prebuilt)", short(&commit_bg)),
                    "logFile": display(&log_bg),
                })
            }
            Err(err) => {
                log_lines.push(format!("failed: {err}"));
                serde_json::json!({
                    "state": "failed",
                    "targetCommit": commit_bg,
                    "mode": mode_str,
                    "via": plan_bg.via,
                    "pid": pid,
                    "startedAt": started_bg,
                    "finishedAt": finished_at,
                    "message": redact_urls(&err),
                    "logFile": display(&log_bg),
                })
            }
        };
        let _ = fs::write(&log_bg, log_lines.join("\n") + "\n");
        let _ = write_prepare_json(&updates_bg.join(PREPARE_FILE), &final_json);
    });

    Ok(PrepareState {
        state: PrepareKind::Preparing,
        target_commit: Some(commit),
        mode: Some(plan.mode),
        via: plan.via,
        started_at: Some(started_at),
        finished_at: None,
        message: None,
        log_file: Some(display(&log_path)),
        applying: false,
    })
}

/// `force` (Retry, or a stage the applier found stale) prepares `commit` again even when it is
/// already staged.
fn prepare(data_dir: &str, commit: &str, force: bool) -> CmdResult<PrepareState> {
    refuse_test_host("preparing an update")?;
    let updates = updates_dir(data_dir)?;
    let commit = commit_arg(commit)?;
    let _serial = UPDATE_LOCK.lock();
    let state = prepare_state(&updates)?;
    if state.applying {
        return Err(CmdError::new("busy", "an update is being applied"));
    }
    let target = state.target_commit.as_deref();
    match state.state {
        PrepareKind::Preparing if target == Some(commit.as_str()) => return Ok(state),
        PrepareKind::Preparing => {
            return Err(CmdError::new(
                "busy",
                format!(
                    "an update to {} is being prepared",
                    target.map_or("another commit", short)
                ),
            ));
        }
        PrepareKind::Ready if !force && target == Some(commit.as_str()) => return Ok(state),
        _ => {}
    }
    let checkout_override = std::env::var_os(CHECKOUT_ENV).is_some_and(|v| !v.is_empty());
    let source = crate::release_updates::configured_source(checkout_override);
    if matches!(
        source,
        crate::release_updates::UpdateSource::Release | crate::release_updates::UpdateSource::Auto
    ) {
        let repo = crate::release_updates::release_repo();
        match crate::release_updates::fetch_manifest(&repo) {
            Ok(manifest) if manifest.commit.eq_ignore_ascii_case(&commit) => {
                return start_release_prepare(&updates, repo, manifest, commit);
            }
            Ok(_) if source == crate::release_updates::UpdateSource::Release => {
                return Err(CmdError::new(
                    "not_found",
                    format!(
                        "github:{repo} latest-main release does not match commit {}; check for updates again",
                        short(&commit)
                    ),
                ));
            }
            Err(err) if source == crate::release_updates::UpdateSource::Release => {
                return Err(CmdError::new("prepare_failed", redact_urls(&err)));
            }
            _ => {}
        }
    }
    let checkout = resolve_checkout().map_err(|r| CmdError::new("unavailable", r))?;
    if !has_commit(&checkout, &commit)? {
        return Err(CmdError::new(
            "not_found",
            format!(
                "{} does not have commit {}; check for updates again",
                checkout.display(),
                short(&commit)
            ),
        ));
    }
    let stage = ensure_stage(&checkout, &commit)?;
    let script = stage.join("scripts").join("prepare-update.ps1");
    if !script.is_file() {
        return Err(CmdError::new(
            "not_found",
            format!(
                "{} not found: commit {} cannot be prepared",
                script.display(),
                short(&commit)
            ),
        ));
    }
    fs::create_dir_all(&updates).map_err(|e| CmdError::io(updates.display(), e))?;
    let mut command = Command::new("pwsh");
    command
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
        ])
        .arg(&script)
        .arg("-Checkout")
        .arg(&checkout)
        .current_dir(&stage);
    drop_real_host_file(&mut command);
    // A hidden console (inherited by cargo, npm and the rest of the build) at below-normal
    // priority, which the build's processes inherit too.
    #[cfg(windows)]
    let flags = crate::panes::process::CREATE_NO_WINDOW | 0x0000_4000; // BELOW_NORMAL_PRIORITY_CLASS
    #[cfg(not(windows))]
    let flags = 0;
    let child = spawn_detached(&mut command, flags).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            CmdError::new("pwsh_missing", "PowerShell 7 (pwsh) was not found on PATH")
        } else {
            CmdError::io("run pwsh", e)
        }
    })?;
    await_prepare_report(&updates, child, &commit)
}

/// The applier's exit codes before it reported (docs/protocol.md).
fn applier_exit_message(code: Option<i32>) -> String {
    match code {
        Some(2) => "the updater refused its arguments".into(),
        Some(3) => "sessions stayed busy; nothing was changed".into(),
        Some(4) => "the sessions could not be saved; nothing was changed".into(),
        Some(5) => "the staged update is invalid or stale; nothing was changed".into(),
        Some(6) => "another update is being applied".into(),
        Some(code) => format!("the updater failed (exit code {code})"),
        None => "the updater was terminated".into(),
    }
}

/// Waits up to [`APPLY_REPORT_WAIT`] for the applier to (re)write `status.json` after `before`.
fn await_apply_report(
    status_file: &Path,
    before: Option<SystemTime>,
    mut child: Child,
) -> CmdResult<UpdateApplyResult> {
    let deadline = Instant::now() + APPLY_REPORT_WAIT;
    loop {
        let exited = child.try_wait().ok().flatten();
        if modified(status_file).is_some_and(|m| Some(m) != before)
            && let Ok(Some((run, _))) = read_json::<UpdateRunStatus>(status_file)
        {
            return Ok(UpdateApplyResult {
                status_file: display(status_file),
                log_file: Some(run.log_file),
            });
        }
        if let Some(status) = exited {
            return Err(CmdError::new(
                "apply_failed",
                applier_exit_message(status.code()),
            ));
        }
        if Instant::now() >= deadline {
            return Ok(UpdateApplyResult {
                status_file: display(status_file),
                log_file: None,
            });
        }
        std::thread::sleep(REPORT_POLL);
    }
}

fn apply_web_only(
    app: &tauri::AppHandle,
    data_dir: &Path,
    updates: &Path,
    stage: &Path,
    commit: &str,
    app_version: Option<&str>,
) -> CmdResult<UpdateApplyResult> {
    use tauri::Manager;
    let started = Instant::now();
    let started_iso = iso_utc(now_ms());
    let web_assets = app.state::<crate::web_assets::WebAssetsState>();
    let from_commit = web_assets
        .active_commit()
        .or_else(|| installed_stamp().0);
    let base_gui = valid_commit(BUILD_COMMIT).ok_or_else(|| {
        CmdError::new(
            "apply_failed",
            "cannot apply a WebOnly update when this GUI binary has no build commit",
        )
    })?;
    let stage_web = stage.join("web");
    let bundle = crate::web_assets::activate_from_stage(
        data_dir,
        &stage_web,
        commit,
        &base_gui,
        &started_iso,
        app_version,
    )
    .map_err(|e| CmdError::new("apply_failed", format!("WebOnly activation failed: {e}")))?;
    web_assets.swap(bundle);

    let _ = fs::rename(stage.join("manifest.json"), stage.join("applied.json"));
    let elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    let finished_iso = iso_utc(now_ms());
    let status_file = updates.join(STATUS_FILE);
    let log_file = updates.join(format!("apply-web-{}.log", now_ms()));
    let _ = fs::write(
        &log_file,
        format!("WebOnly update to {commit} activated in {elapsed_ms} ms\n"),
    );
    let status = UpdateRunStatus {
        state: RunState::Succeeded,
        mode: Some(UpdateMode::WebOnly),
        from_commit,
        to_commit: Some(commit.to_owned()),
        exit_code: Some(0),
        message: Some(format!("Reloaded UI to {}", short(commit))),
        log_file: display(&log_file),
        started_at: started_iso,
        finished_at: Some(finished_iso),
        timings: Some(UpdateTimings {
            ready_ms: Some(elapsed_ms),
            stop_ms: Some(0),
            swap_ms: Some(elapsed_ms),
            host_up_ms: None,
            gui_connected_ms: None,
            total_ms: Some(elapsed_ms),
        }),
        rolled_back: false,
    };
    if let Ok(json) = serde_json::to_string_pretty(&status) {
        let tmp = status_file.with_extension(format!("json.tmp-{}", std::process::id()));
        if fs::write(&tmp, json.as_bytes()).is_ok() {
            if fs::rename(&tmp, &status_file).is_err() {
                let _ = fs::remove_file(&status_file);
                let _ = fs::rename(&tmp, &status_file);
            }
        }
    }

    // Reload the main webview shortly after returning so the IPC promise resolves cleanly first.
    let app_handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(80));
        if let Some(webview) = app_handle.get_webview(crate::window::MAIN) {
            let _ = webview.reload();
        }
    });

    Ok(UpdateApplyResult {
        status_file: display(&status_file),
        log_file: Some(display(&log_file)),
    })
}

fn apply(
    app: &tauri::AppHandle,
    data_dir: &str,
    commit: &str,
    mode: UpdateMode,
) -> CmdResult<UpdateApplyResult> {
    refuse_test_host("applying an update")?;
    let updates = updates_dir(data_dir)?;
    let commit = commit_arg(commit)?;
    let _serial = UPDATE_LOCK.lock();
    let state = prepare_state(&updates)?;
    if state.applying {
        return Err(CmdError::new("busy", "an update is already being applied"));
    }
    if state.state == PrepareKind::Preparing {
        return Err(CmdError::new("busy", "the update is still being prepared"));
    }
    let Some(staged) = read_staged(&updates) else {
        return Err(CmdError::new("not_ready", "no update is staged"));
    };
    if staged.commit != commit {
        return Err(CmdError::new(
            "stale",
            format!(
                "the staged update is {}, not {}",
                short(&staged.commit),
                short(&commit)
            ),
        ));
    }
    if staged.mode != mode {
        return Err(CmdError::new(
            "mode_changed",
            format!(
                "the staged update is a {} update, not {}; confirm it again",
                staged.mode.label(),
                mode.label()
            ),
        ));
    }
    let stage = updates.join(STAGE_DIR);
    if mode == UpdateMode::WebOnly {
        return apply_web_only(
            app,
            Path::new(data_dir),
            &updates,
            &stage,
            &commit,
            staged.app_version.as_deref(),
        );
    }
    let applier = stage.join("applier").join("omp-desktop-host.exe");
    if !applier.is_file() {
        return Err(CmdError::new(
            "not_found",
            format!("{} not found", applier.display()),
        ));
    }
    let status_file = updates.join(STATUS_FILE);
    let before = modified(&status_file);
    let mode_arg = match mode {
        UpdateMode::WebOnly => unreachable!(),
        UpdateMode::GuiOnly => "GuiOnly",
        UpdateMode::Full => "Full",
    };
    let mut command = Command::new(&applier);
    // The applier re-checks the confirmed commit and mode under `apply.lock`: a stage replaced
    // after the checks above exits 5 with nothing changed.
    command
        .arg("--apply-update")
        .arg(&stage)
        .args([
            "--expect-commit",
            commit.as_str(),
            "--expect-mode",
            mode_arg,
        ])
        .current_dir(&updates);
    drop_real_host_file(&mut command);
    #[cfg(windows)]
    let flags = 0x0000_0008; // DETACHED_PROCESS
    #[cfg(not(windows))]
    let flags = 0;
    let child = spawn_detached(&mut command, flags)
        .map_err(|e| CmdError::io(format!("start {}", applier.display()), e))?;
    await_apply_report(&status_file, before, child)
}

/// A `running` status while no applier holds `apply.lock` was left by an applier that died
/// (killed, Windows shut down): reported as failed, the file is left as it is.
fn reconcile_interrupted(mut run: UpdateRunStatus, applying: bool) -> UpdateRunStatus {
    if run.state == RunState::Running && !applying {
        run.state = RunState::Failed;
        run.message = Some(INTERRUPTED_APPLY.into());
    }
    run
}

fn run_status(data_dir: &str) -> CmdResult<Option<UpdateRunStatus>> {
    let updates = updates_dir(data_dir)?;
    let path = updates.join(STATUS_FILE);
    let Some((run, _)) = read_json::<UpdateRunStatus>(&path)? else {
        return Ok(None);
    };
    if run.state != RunState::Running || apply_lock_held(&updates)? {
        return Ok(Some(run));
    }
    // The applier writes its final status before it releases the lock: it may have finished
    // between the read and the lock check, so read again before calling the run interrupted.
    let Some((run, _)) = read_json::<UpdateRunStatus>(&path)? else {
        return Ok(None);
    };
    let applying = run.state == RunState::Running && apply_lock_held(&updates)?;
    Ok(Some(reconcile_interrupted(run, applying)))
}

/// The staged update and the background prepare (`<dataDir>\updates\stage\manifest.json`,
/// `prepare.json`, `apply.lock`). `dataDir` is the host's data directory (`host.info`).
#[tauri::command]
pub async fn update_prepare_state(data_dir: String) -> CmdResult<PrepareState> {
    blocking(move || prepare_state(&updates_dir(&data_dir)?)).await
}

/// Prepares `commit` (40 hex, fetched by `update_check`) in the background: checks it out in the
/// stage worktree and starts its `scripts\prepare-update.ps1` detached at below-normal priority.
/// Returns the current state without starting anything when that commit is being prepared, or
/// already staged unless `force` (Retry; a stage the applier found stale). Refused in a test GUI
/// or with a test host, while another commit is being prepared, or while an update is being
/// applied.
#[tauri::command]
pub async fn update_prepare(
    data_dir: String,
    commit: String,
    force: bool,
) -> CmdResult<PrepareState> {
    blocking(move || prepare(&data_dir, &commit, force)).await
}

/// Applies the staged update: checks that the stage is `commit` in the `mode` the user confirmed,
/// then starts `<dataDir>\updates\stage\applier\omp-desktop-host.exe --apply-update <stage>`
/// detached and waits briefly for its `status.json`. Refused in a test GUI or with a test host,
/// while preparing, or while another apply runs.
#[tauri::command]
pub async fn update_apply(
    app: tauri::AppHandle,
    data_dir: String,
    commit: String,
    mode: UpdateMode,
) -> CmdResult<UpdateApplyResult> {
    blocking(move || apply(&app, &data_dir, &commit, mode)).await
}

/// The last apply's `status.json`, or `None` when no update was applied. A `running` status no
/// applier holds `apply.lock` for reads as failed (interrupted).
#[tauri::command]
pub async fn update_status(data_dir: String) -> CmdResult<Option<UpdateRunStatus>> {
    blocking(move || run_status(&data_dir)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_host_paths() {
        let text = "# Host-side paths\r\ncrates\r\n\r\n  bridge  \n# app/src\nCargo.lock\n";
        assert_eq!(parse_host_paths(text), ["crates", "bridge", "Cargo.lock"]);
        assert!(parse_host_paths("# only comments\n\n").is_empty());
    }

    #[test]
    fn parses_log_lines() {
        let a = "a".repeat(40);
        let text = format!(
            "{a}\x1ffix: x | y\n{}\x1f\nnot a commit\x1fsubject\n",
            "B".repeat(40)
        );
        assert_eq!(
            parse_log(&text),
            [
                UpdateCommit {
                    sha: a,
                    subject: "fix: x | y".into()
                },
                UpdateCommit {
                    sha: "b".repeat(40),
                    subject: String::new()
                },
            ]
        );
    }

    fn parse_status(text: &str) -> serde_json::Result<UpdateRunStatus> {
        serde_json::from_str(text.trim_start_matches('\u{feff}'))
    }

    #[test]
    fn parses_applier_status_file() {
        let text = "\u{feff}{\"state\":\"succeeded\",\"mode\":\"GuiOnly\",\"dryRun\":false,\
\"fromCommit\":null,\"toCommit\":\"0123456789abcdef0123456789abcdef01234567\",\"exitCode\":0,\
\"message\":null,\"logFile\":\"C:\\\\d\\\\updates\\\\apply-20261029-101500.log\",\
\"startedAt\":\"2026-10-29T10:15:00.000Z\",\"finishedAt\":\"2026-10-29T10:15:03.000Z\",\
\"timings\":{\"readyMs\":2345,\"stopMs\":120,\"swapMs\":15,\"hostUpMs\":null,\"guiConnectedMs\":2300,\
\"totalMs\":7400},\"rolledBack\":false,\"schema\":1}";
        let run = parse_status(text).unwrap();
        assert_eq!(run.state, RunState::Succeeded);
        assert_eq!(run.mode, Some(UpdateMode::GuiOnly));
        assert_eq!(run.log_file, r"C:\d\updates\apply-20261029-101500.log");
        let timings = run.timings.as_ref().unwrap();
        assert_eq!(timings.ready_ms, Some(2345));
        assert_eq!(timings.host_up_ms, None);
        let json = serde_json::to_value(&run).unwrap();
        assert_eq!(json["timings"]["readyMs"], 2345);
        assert_eq!(json["rolledBack"], false);
        assert!(json.get("dryRun").is_none());
        // Missing optional fields read as null/false; the retired `scheduled` state is rejected.
        let minimal = parse_status(r#"{"state":"running","logFile":"l","startedAt":"s"}"#).unwrap();
        assert!(minimal.timings.is_none() && !minimal.rolled_back && minimal.mode.is_none());
        assert!(parse_status(r#"{"state":"scheduled","logFile":"l","startedAt":"s"}"#).is_err());
    }

    #[test]
    fn reconciles_an_interrupted_apply() {
        let running =
            || parse_status(r#"{"state":"running","logFile":"l","startedAt":"s"}"#).unwrap();
        let held = reconcile_interrupted(running(), true);
        assert_eq!(held.state, RunState::Running);
        let gone = reconcile_interrupted(running(), false);
        assert_eq!(gone.state, RunState::Failed);
        assert_eq!(gone.message.as_deref(), Some(INTERRUPTED_APPLY));
        let done = parse_status(r#"{"state":"succeeded","logFile":"l","startedAt":"s"}"#).unwrap();
        assert_eq!(
            reconcile_interrupted(done, false).state,
            RunState::Succeeded
        );
    }

    #[test]
    fn prints_one_version_stamp_line() {
        let line = version_line();
        let prefix = format!("omp-desktop {} commit=", env!("CARGO_PKG_VERSION"));
        let (commit, dirty) = line
            .strip_prefix(&prefix)
            .and_then(|rest| rest.split_once(" dirty="))
            .unwrap();
        assert!(
            commit == "unknown" || valid_commit(commit).is_some(),
            "{line}"
        );
        assert!(["true", "false", "unknown"].contains(&dirty), "{line}");
    }

    #[test]
    fn formats_iso_utc() {
        assert_eq!(iso_utc(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_utc(1_792_265_679_123), "2026-10-17T19:34:39.123Z");
        assert_eq!(iso_utc(1_709_251_199_999), "2024-02-29T23:59:59.999Z");
        assert_eq!(iso_utc(951_868_800_000), "2000-03-01T00:00:00.000Z");
    }

    #[test]
    fn compares_host_file_paths() {
        let real = Path::new(r"C:\Users\Me\AppData\Local\OmpDesktop\host.json");
        for same in [
            r"c:\users\me\appdata\local\ompdesktop\host.json",
            "C:/Users/Me/AppData/Local/OmpDesktop/./host.json",
            r"C:\Users\Me\AppData\Local\OmpDesktop\sub\..\host.json",
        ] {
            assert!(same_path(Path::new(same), real), "{same}");
        }
        for other in [
            r"C:\Users\Me\AppData\Local\OmpDesktop\.spike-tmp\host.json",
            r"C:\j\omp-desktop\.spike-tmp\me\host.json",
            r"D:\Users\Me\AppData\Local\OmpDesktop\host.json",
        ] {
            assert!(!same_path(Path::new(other), real), "{other}");
        }
    }

    #[test]
    fn refuses_test_guis_and_test_hosts() {
        let real = Path::new(r"C:\Users\Me\AppData\Local\OmpDesktop\host.json");
        let os = |s: &str| Some(OsString::from(s));
        assert_eq!(test_host_reason_from(None, None, real), None);
        assert_eq!(test_host_reason_from(os(""), os(""), real), None);
        assert_eq!(
            test_host_reason_from(
                None,
                os(r"c:\users\me\appdata\local\ompdesktop\host.json"),
                real
            ),
            None
        );
        let reason = test_host_reason_from(None, os(r"C:\j\.spike-tmp\t\host.json"), real).unwrap();
        assert!(reason.contains("test host"), "{reason}");
        let reason = test_host_reason_from(os("t1"), None, real).unwrap();
        assert!(reason.contains("test GUI"), "{reason}");
    }

    const A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    fn prepare_file(state: &str, target: &str, pid: u32) -> Option<(PrepareFile, SystemTime)> {
        Some((
            PrepareFile {
                state: state.into(),
                target_commit: Some(target.to_uppercase()),
                mode: Some("Full".into()),
                pid: Some(pid),
                started_at: Some("2026-10-29T10:00:00Z".into()),
                finished_at: None,
                message: (state == "failed").then(|| "build failed".into()),
                log_file: Some(r"C:\d\updates\prepare-1.log".into()),
            },
            UNIX_EPOCH,
        ))
    }

    fn staged(commit: &str, mode: UpdateMode) -> Option<Staged> {
        Some(Staged {
            commit: commit.into(),
            mode,
            via: Some("swap".into()),
            app_version: None,
        })
    }

    #[test]
    fn resolves_installed_version_for_web_only_updates() {
        let releases = vec![
            crate::release_updates::ReleaseNote {
                version: "0.3.7".into(),
                date: None,
                commit: None,
                summary: None,
                features: vec![],
                changes: vec![],
                fixes: vec![],
            },
            crate::release_updates::ReleaseNote {
                version: "0.3.6".into(),
                date: None,
                commit: Some(B.into()),
                summary: None,
                features: vec![],
                changes: vec![],
                fixes: vec![],
            },
        ];
        // Active WebOnly bundle at 0.3.6 on top of a 0.3.3 binary when 0.3.7 is available.
        assert_eq!(
            resolve_installed_version(
                false,
                Some("0.3.7"),
                Some(B),
                Some("0.3.6"),
                Some(A),
                Some("0.3.3"),
                &releases,
            )
            .as_deref(),
            Some("0.3.6")
        );
        // Legacy WebOnly bundle without appVersion falls back to matching release commit, not stale binary version.
        assert_eq!(
            resolve_installed_version(
                false,
                Some("0.3.7"),
                Some(B),
                None,
                Some(A),
                Some("0.3.3"),
                &releases,
            )
            .as_deref(),
            Some("0.3.6")
        );
        // Legacy WebOnly bundle at an unmatched commit never reports the stale base binary version.
        let c = "c".repeat(40);
        assert_eq!(
            resolve_installed_version(
                false,
                Some("0.3.7"),
                Some(&c),
                None,
                Some(A),
                Some("0.3.3"),
                &releases,
            ),
            None
        );
        // Embedded assets (no WebOnly override) use the binary's build version.
        assert_eq!(
            resolve_installed_version(
                false,
                Some("0.3.7"),
                None,
                None,
                Some(A),
                Some("0.3.3"),
                &releases,
            )
            .as_deref(),
            Some("0.3.3")
        );
        // Up-to-date always reports latest_version.
        assert_eq!(
            resolve_installed_version(
                true,
                Some("0.3.7"),
                Some(B),
                Some("0.3.6"),
                Some(A),
                Some("0.3.3"),
                &releases,
            )
            .as_deref(),
            Some("0.3.7")
        );
    }

    #[test]
    fn derives_the_prepare_state() {
        let alive = |pid: u32, _: SystemTime| pid == 7;
        let none = derive_prepare_state(None, None, false, alive);
        assert_eq!(none, PrepareState::none(false));

        let preparing = derive_prepare_state(
            prepare_file("preparing", B, 7),
            staged(A, UpdateMode::GuiOnly),
            true,
            alive,
        );
        assert_eq!(preparing.state, PrepareKind::Preparing);
        assert_eq!(preparing.target_commit.as_deref(), Some(B));
        assert_eq!(preparing.mode, Some(UpdateMode::Full));
        assert!(preparing.applying);

        let died = derive_prepare_state(prepare_file("preparing", B, 8), None, false, alive);
        assert_eq!(died.state, PrepareKind::Failed);
        assert_eq!(died.message.as_deref(), Some(INTERRUPTED_PREPARE));

        // A failed prepare of a newer commit wins over an older stage.
        let failed = derive_prepare_state(
            prepare_file("failed", B, 8),
            staged(A, UpdateMode::Full),
            false,
            alive,
        );
        assert_eq!(failed.state, PrepareKind::Failed);
        assert_eq!(failed.message.as_deref(), Some("build failed"));
        assert_eq!(
            failed.log_file.as_deref(),
            Some(r"C:\d\updates\prepare-1.log")
        );

        // Ready comes from the manifest, also when update.ps1 restaged another commit.
        let ready = derive_prepare_state(
            prepare_file("ready", A, 8),
            staged(A, UpdateMode::GuiOnly),
            false,
            alive,
        );
        assert_eq!(ready.state, PrepareKind::Ready);
        assert_eq!(ready.mode, Some(UpdateMode::GuiOnly));
        assert_eq!(ready.via.as_deref(), Some("swap"));
        assert!(ready.log_file.is_some());
        let restaged = derive_prepare_state(
            prepare_file("ready", A, 8),
            staged(B, UpdateMode::Full),
            false,
            alive,
        );
        assert_eq!(restaged.state, PrepareKind::Ready);
        assert_eq!(restaged.target_commit.as_deref(), Some(B));
        assert!(restaged.log_file.is_none() && restaged.started_at.is_none());
        let only_stage = derive_prepare_state(None, staged(B, UpdateMode::Full), false, alive);
        assert_eq!(only_stage.state, PrepareKind::Ready);

        // A ready report whose stage is gone (or invalid) is nothing staged.
        let gone = derive_prepare_state(prepare_file("ready", A, 8), None, false, alive);
        assert_eq!(gone.state, PrepareKind::None);

        // A failure before the target was known stays a failure (with its log), stage or not.
        let early = || {
            Some((
                PrepareFile {
                    state: "failed".into(),
                    message: Some("Rust not found".into()),
                    log_file: Some(r"C:\d\updates\prepare-2.log".into()),
                    ..PrepareFile::default()
                },
                UNIX_EPOCH,
            ))
        };
        for stage in [None, staged(A, UpdateMode::Full)] {
            let failed = derive_prepare_state(early(), stage, false, alive);
            assert_eq!(failed.state, PrepareKind::Failed);
            assert_eq!(failed.target_commit, None);
            assert_eq!(failed.message.as_deref(), Some("Rust not found"));
            assert_eq!(
                failed.log_file.as_deref(),
                Some(r"C:\d\updates\prepare-2.log")
            );
        }
    }

    /// A scratch folder (`%TEMP%` unless `TMP` points elsewhere), removed when dropped.
    struct Scratch(PathBuf);

    impl Scratch {
        fn new(name: &str) -> Self {
            let dir =
                std::env::temp_dir().join(format!("omp-updates-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn git(&self, cwd: &Path, args: &[&str]) -> String {
            let out = Command::new("git")
                .args([
                    "-c",
                    "user.name=t",
                    "-c",
                    "user.email=t@t",
                    "-c",
                    "core.autocrlf=false",
                ])
                .args([
                    "-c",
                    "init.defaultBranch=main",
                    "-c",
                    "commit.gpgsign=false",
                ])
                .args(args)
                .current_dir(cwd)
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "git {args:?}: {}",
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8_lossy(&out.stdout).trim().to_owned()
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn reads_the_stage_manifest_and_apply_lock() {
        let tmp = Scratch::new("stage");
        let updates = tmp.0.join("updates");
        assert!(read_staged(&updates).is_none());
        assert!(!apply_lock_held(&updates).unwrap());
        fs::create_dir_all(updates.join(STAGE_DIR)).unwrap();
        let manifest = |version: u32, mode: &str| {
            format!(
                "\u{feff}{{\"version\":{version},\"commit\":\"{}\",\"dirty\":false,\"mode\":\"{mode}\",\
\"via\":null,\"files\":[],\"preparedAt\":\"2026-10-29T10:00:00Z\"}}",
                A.to_uppercase()
            )
        };
        let path = updates.join(STAGE_DIR).join("manifest.json");
        fs::write(&path, manifest(1, "GuiOnly")).unwrap();
        let s = read_staged(&updates).unwrap();
        assert_eq!(
            (s.commit.as_str(), s.mode, s.via),
            (A, UpdateMode::GuiOnly, None)
        );
        fs::write(&path, manifest(2, "GuiOnly")).unwrap();
        assert!(read_staged(&updates).is_none());
        fs::write(&path, manifest(1, "Auto")).unwrap();
        assert!(read_staged(&updates).is_none());
        fs::write(&path, "{not json").unwrap();
        assert!(read_staged(&updates).is_none());

        let lock = updates.join(APPLY_LOCK);
        let held = fs::File::create(&lock).unwrap();
        assert!(apply_lock_held(&updates).unwrap());
        drop(held);
        assert!(!apply_lock_held(&updates).unwrap());
    }

    #[test]
    fn keeps_the_stage_worktree_at_the_target_commit() {
        let tmp = Scratch::new("worktree");
        let main = tmp.0.join("main");
        fs::create_dir_all(&main).unwrap();
        tmp.git(&main, &["init", "-q"]);
        tmp.git(&main, &["config", "core.autocrlf", "false"]);
        fs::write(main.join(".gitignore"), "target/\n").unwrap();
        fs::write(main.join("a.txt"), "one\n").unwrap();
        tmp.git(&main, &["add", "."]);
        tmp.git(&main, &["commit", "-qm", "one"]);
        let first = tmp.git(&main, &["rev-parse", "HEAD"]);
        fs::write(main.join("a.txt"), "two\n").unwrap();
        tmp.git(&main, &["commit", "-qam", "two"]);
        let second = tmp.git(&main, &["rev-parse", "HEAD"]);

        let stage = ensure_stage(&main, &first).unwrap();
        assert_eq!(stage, main.join(".worktrees").join(STAGE_WORKTREE));
        assert_eq!(tmp.git(&stage, &["rev-parse", "HEAD"]), first);
        assert_eq!(fs::read_to_string(stage.join("a.txt")).unwrap(), "one\n");
        // The checkout stays clean: `.worktrees/` is excluded locally, never via .gitignore.
        assert_eq!(tmp.git(&main, &["status", "--porcelain"]), "");
        assert!(
            fs::read_to_string(main.join(".git/info/exclude"))
                .unwrap()
                .contains(".worktrees/")
        );

        // Leftovers of a build: a tracked change, an untracked file, ignored output.
        fs::write(stage.join("a.txt"), "edited\n").unwrap();
        fs::write(stage.join("new.txt"), "x").unwrap();
        fs::create_dir_all(stage.join("target")).unwrap();
        fs::write(stage.join("target").join("cache"), "keep").unwrap();
        assert_eq!(ensure_stage(&main, &second).unwrap(), stage);
        assert_eq!(tmp.git(&stage, &["rev-parse", "HEAD"]), second);
        assert_eq!(fs::read_to_string(stage.join("a.txt")).unwrap(), "two\n");
        assert!(!stage.join("new.txt").exists());
        assert!(stage.join("target").join("cache").is_file());
        assert_eq!(tmp.git(&stage, &["status", "--porcelain"]), "");
        // Detached: no branch is created or moved.
        assert_eq!(
            tmp.git(&main, &["branch", "--format=%(refname:short)"]),
            "main"
        );

        // A deleted stage folder (still registered) and a stray folder are both recreated.
        fs::remove_dir_all(&stage).unwrap();
        ensure_stage(&main, &first).unwrap();
        assert_eq!(tmp.git(&stage, &["rev-parse", "HEAD"]), first);
        tmp.git(
            &main,
            &["worktree", "remove", "--force", stage.to_str().unwrap()],
        );
        fs::create_dir_all(stage.join("junk")).unwrap();
        ensure_stage(&main, &second).unwrap();
        assert_eq!(tmp.git(&stage, &["rev-parse", "HEAD"]), second);
    }

    #[test]
    fn resolves_the_checkout_of_a_removed_source_worktree() {
        let tmp = Scratch::new("source");
        let main = tmp.0.join("main");
        fs::create_dir_all(&main).unwrap();
        tmp.git(&main, &["init", "-q"]);
        tmp.git(&main, &["commit", "-q", "--allow-empty", "-m", "one"]);
        let canonical = |p: &Path| dunce_like(fs::canonicalize(p).unwrap());
        let resolved = |p: &Path| dunce_like(checkout_of_source(p).unwrap());
        let stage = main.join(WORKTREES_DIR).join(STAGE_WORKTREE);
        tmp.git(
            &main,
            &["worktree", "add", "-q", "--detach", stage.to_str().unwrap()],
        );
        assert_eq!(resolved(&stage), canonical(&main));
        // Built in the stage worktree, which was removed since: still the main working tree.
        tmp.git(
            &main,
            &["worktree", "remove", "--force", stage.to_str().unwrap()],
        );
        assert!(!stage.exists());
        assert_eq!(resolved(&stage), canonical(&main));
        // A missing folder outside `.worktrees` stays unavailable.
        let err = checkout_of_source(&tmp.0.join("gone").join("repo")).unwrap_err();
        assert!(err.contains("no longer exists"), "{err}");
    }

    /// `\\?\C:\…` and `C:\…` compare equal.
    fn dunce_like(p: PathBuf) -> String {
        p.to_string_lossy()
            .trim_start_matches(r"\\?\")
            .to_ascii_lowercase()
    }

    #[test]
    fn refuses_a_stage_that_is_not_its_own_linked_worktree() {
        let tmp = Scratch::new("stage-guard");
        let main = tmp.0.join("main");
        fs::create_dir_all(&main).unwrap();
        tmp.git(&main, &["init", "-q"]);
        tmp.git(&main, &["config", "core.autocrlf", "false"]);
        fs::write(main.join("a.txt"), "one\n").unwrap();
        tmp.git(&main, &["add", "."]);
        tmp.git(&main, &["commit", "-qm", "one"]);
        let commit = tmp.git(&main, &["rev-parse", "HEAD"]);
        // Work the user must never lose: a tracked edit and an untracked file.
        fs::write(main.join("a.txt"), "edited\n").unwrap();
        fs::write(main.join("keep.txt"), "x").unwrap();
        let stage = main.join(WORKTREES_DIR).join(STAGE_WORKTREE);
        fs::create_dir_all(main.join(WORKTREES_DIR)).unwrap();
        let untouched = |main: &Path| {
            assert_eq!(fs::read_to_string(main.join("a.txt")).unwrap(), "edited\n");
            assert!(main.join("keep.txt").is_file());
        };

        // Another repository at the stage path.
        fs::create_dir_all(&stage).unwrap();
        tmp.git(&stage, &["init", "-q"]);
        fs::write(stage.join("stray.txt"), "x").unwrap();
        let err = ensure_stage(&main, &commit).unwrap_err();
        assert_eq!(err.code, "stage_invalid", "{}", err.message);
        assert!(stage.join("stray.txt").is_file());
        untouched(&main);
        fs::remove_dir_all(&stage).unwrap();

        // A junction to the checkout itself.
        #[cfg(windows)]
        {
            let out = Command::new("cmd")
                .args(["/c", "mklink", "/J"])
                .arg(&stage)
                .arg(&main)
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "{}",
                String::from_utf8_lossy(&out.stderr)
            );
            let err = ensure_stage(&main, &commit).unwrap_err();
            assert_eq!(err.code, "stage_invalid", "{}", err.message);
            untouched(&main);
            fs::remove_dir(&stage).unwrap();
            assert!(main.join("a.txt").is_file());
        }

        // The real stage worktree passes.
        ensure_stage(&main, &commit).unwrap();
        assert_eq!(tmp.git(&stage, &["rev-parse", "HEAD"]), commit);
        untouched(&main);
    }
}
