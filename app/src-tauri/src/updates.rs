//! Settings → Updates: detects that the source checkout's `origin/main` moved past the commit this
//! GUI was built from (its build stamp, `build.rs`), and starts `scripts/self-update.ps1`, which
//! runs `scripts/update.ps1` from a one-shot scheduled task so the update outlives this GUI and the
//! host it may restart. Progress is a status file under `<dataDir>\updates`; one update per
//! checkout at a time is enforced by a lock file in the checkout's git common dir.

use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    process::Command,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};

use crate::{
    host_bootstrap::data_dir,
    panes::{
        branch::redact_urls,
        error::{CmdError, CmdResult},
        fs::blocking,
        process::{self, Limits, ProcessOutput, git, git_limited},
        worktree::main_working_tree,
    },
};

/// Build stamp: the commit this GUI was built from (40 hex or `unknown`), whether that tree was
/// dirty (`true`/`false`/`unknown`), and the checkout that built it.
const BUILD_COMMIT: &str = env!("OMP_DESKTOP_GUI_COMMIT");
const BUILD_DIRTY: &str = env!("OMP_DESKTOP_GUI_DIRTY");
const SOURCE_DIR: &str = env!("OMP_DESKTOP_SOURCE_DIR");
/// Overrides the checkout to update (absolute path, used as-is): dev builds and tests.
const CHECKOUT_ENV: &str = "OMP_DESKTOP_UPDATE_CHECKOUT";
/// Set in test GUIs, which may only dry-run an update.
const INSTANCE_ENV: &str = "OMP_DESKTOP_INSTANCE";
/// A GUI connected to another host file than `%LOCALAPPDATA%\OmpDesktop\host.json` (a test host)
/// may only dry-run an update.
const HOST_FILE_ENV: &str = "OMP_DESKTOP_HOST_FILE";

const REMOTE: &str = "origin";
const BRANCH: &str = "main";
const TRACKED_REF: &str = "refs/remotes/origin/main";
const FETCH_REFSPEC: &str = "+refs/heads/main:refs/remotes/origin/main";
/// Host-side paths whose change since the installed host's commit needs a full install; shared
/// with `scripts/update.ps1`.
const HOST_PATHS_FILE: &str = "scripts/host-paths.txt";
/// Task names `scripts/self-update.ps1` creates: `<prefix><yyyyMMdd>-<HHmmss>-<8 hex>`.
const TASK_PREFIX: &str = "OmpDesktopSelfUpdate-";
/// The checkout's update lock, in its git common dir; shared with `scripts/self-update.ps1`.
const LOCK_NAME: &str = "omp-self-update.lock";
/// A task registered or started moments ago may still be `Ready`: a lock naming a task, or a
/// `scheduled`/`running` status, counts as orphaned only when its task is neither running nor
/// queued and the file has not been rewritten for this long.
const SCHEDULE_GRACE: Duration = Duration::from_secs(60);
/// A lock naming no task yet (`update_start` between taking it and scheduling: git status, fetch,
/// merge, `-Schedule`) is abandoned after this.
const START_LOCK_MAX: Duration = Duration::from_secs(300);
/// `schtasks /Query /V /FO CSV` `Last Result` (numeric, unlike the localized `Status`) while an
/// instance runs (`SCHED_S_TASK_RUNNING`) or waits in the queue (`SCHED_S_TASK_QUEUED`).
const TASK_RESULT_RUNNING: &str = "267009";
const TASK_RESULT_QUEUED: &str = "267045";
const ORPHAN_MESSAGE: &str = "Update was interrupted (the task ended without reporting); see log.";

const FETCH_TIMEOUT: Duration = Duration::from_secs(120);
const MERGE_TIMEOUT: Duration = Duration::from_secs(60);
/// `self-update.ps1 -Schedule` registers and starts the task, then waits briefly for the worker.
const SCHEDULE_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_OUTPUT: usize = 1024 * 1024;
const MAX_COMMITS: usize = 20;
/// Lines of `self-update.ps1` output quoted when scheduling fails.
const ERROR_TAIL_LINES: usize = 20;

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
    sha: String,
    subject: String,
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
    /// `origin/main` after the fetch.
    latest_commit: Option<String>,
    /// Commits on `origin/main` the installed commit lacks; `None` when git does not know the
    /// installed commit.
    behind: Option<u32>,
    /// Those commits, newest first, at most [`MAX_COMMITS`].
    commits: Vec<UpdateCommit>,
    /// Host, bridge or packaging paths differ between the running host's commit and
    /// `origin/main` (a full install that restarts the host); `None` when unknown.
    host_changed: Option<bool>,
    /// Milliseconds since the Unix epoch.
    checked_at: u64,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStartResult {
    status_file: String,
    log_file: String,
}

/// `update.ps1 -Mode` the user confirmed. Never `Auto`: a host change landing between the check and
/// the start must not turn a confirmed GUI-only update into a full one.
#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpdateMode {
    GuiOnly,
    Full,
}

impl UpdateMode {
    fn as_arg(self) -> &'static str {
        match self {
            Self::GuiOnly => "GuiOnly",
            Self::Full => "Full",
        }
    }
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum RunState {
    Scheduled,
    Running,
    Succeeded,
    Failed,
}

/// `<dataDir>\updates\status.json`, written by `scripts/self-update.ps1`.
#[derive(Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UpdateRunStatus {
    state: RunState,
    /// `update.ps1 -Mode` of this run.
    #[serde(default)]
    mode: Option<UpdateMode>,
    dry_run: bool,
    from_commit: Option<String>,
    to_commit: Option<String>,
    exit_code: Option<i32>,
    message: Option<String>,
    log_file: String,
    /// ISO 8601.
    started_at: String,
    finished_at: Option<String>,
    /// The scheduled task running the worker; read only to detect an orphaned run.
    #[serde(default, skip_serializing)]
    task_name: Option<String>,
    /// The checkout's update lock the run holds; read only to release it for an orphaned run.
    #[serde(default, skip_serializing)]
    lock_file: Option<String>,
}

impl UpdateRunStatus {
    fn in_progress(&self) -> bool {
        matches!(self.state, RunState::Scheduled | RunState::Running)
    }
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
    if !Path::new(SOURCE_DIR).is_dir() {
        return Err(format!(
            "the checkout this GUI was built from ({SOURCE_DIR}) no longer exists"
        ));
    }
    match main_working_tree(SOURCE_DIR) {
        Ok(Some(main)) => Ok(main),
        Ok(None) => Err(format!(
            "{SOURCE_DIR} is not in a git repository with a main working tree"
        )),
        Err(e) => Err(format!(
            "cannot resolve the main working tree of {SOURCE_DIR}: {}",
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
    Ok(Comparison {
        host_changed: host_changed(dir, host_commit, &latest)?,
        latest,
        behind,
        commits,
    })
}

fn check(host_commit: Option<String>) -> UpdateStatus {
    let (installed_commit, installed_dirty) = installed_stamp();
    let mut status = UpdateStatus {
        state: CheckState::Unavailable,
        reason: None,
        checkout: None,
        installed_commit,
        installed_dirty,
        latest_commit: None,
        behind: None,
        commits: Vec::new(),
        host_changed: None,
        checked_at: 0,
    };
    match resolve_checkout() {
        Err(reason) => status.reason = Some(reason),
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
                        status.behind = c.behind;
                        status.commits = c.commits;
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
pub async fn update_check(host_commit: Option<String>) -> CmdResult<UpdateStatus> {
    blocking(move || Ok(check(host_commit))).await
}

fn status_path(data_dir: &str) -> CmdResult<PathBuf> {
    let dir = Path::new(data_dir);
    if data_dir.is_empty() || !dir.is_absolute() {
        return Err(CmdError::invalid(format!(
            "dataDir must be an absolute path: {data_dir:?}"
        )));
    }
    Ok(dir.join("updates").join("status.json"))
}

fn parse_status(text: &str) -> serde_json::Result<UpdateRunStatus> {
    serde_json::from_str(text.trim_start_matches('\u{feff}'))
}

fn invalid_status(path: &Path, e: &serde_json::Error) -> CmdError {
    CmdError::new(
        "invalid_status",
        format!("{} is not a valid update status: {e}", path.display()),
    )
}

/// The text of `path` and the time since it was last written; `None` when it does not exist.
fn read_aged(path: &Path) -> CmdResult<Option<(String, Duration)>> {
    let text = match fs::read_to_string(path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(CmdError::io(path.display(), e)),
    };
    let age = fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.elapsed().ok())
        .unwrap_or_default();
    Ok(Some((text, age)))
}

/// Replaces `path` with `bytes` through a temporary file, so readers never see a partial file.
fn write_atomic(path: &Path, bytes: &[u8]) -> CmdResult<()> {
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(format!(".{}.tmp", std::process::id()));
    let tmp = PathBuf::from(tmp);
    fs::write(&tmp, bytes).map_err(|e| CmdError::io(tmp.display(), e))?;
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        CmdError::io(path.display(), e)
    })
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

fn valid_task_name(name: &str) -> bool {
    let Some(rest) = name.strip_prefix(TASK_PREFIX) else {
        return false;
    };
    let b = rest.as_bytes();
    b.len() == 24
        && b[..8].iter().all(u8::is_ascii_digit)
        && b[8] == b'-'
        && b[9..15].iter().all(u8::is_ascii_digit)
        && b[15] == b'-'
        && b[16..]
            .iter()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(c))
}

/// The fields of one CSV line (`"a","b ""c""",d`).
fn csv_fields(line: &str) -> Vec<String> {
    let mut fields = Vec::new();
    let mut field = String::new();
    let mut quoted = false;
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '"' if quoted && chars.peek() == Some(&'"') => {
                field.push('"');
                chars.next();
            }
            '"' => quoted = !quoted,
            ',' if !quoted => fields.push(std::mem::take(&mut field)),
            _ => field.push(c),
        }
    }
    fields.push(field);
    fields
}

/// Whether task `\<name>` in `schtasks /Query /V /FO CSV /NH` output (HostName, TaskName, Next Run
/// Time, Status, Logon Mode, Last Run Time, Last Result, ...) is running or queued; `None` when
/// it is not listed.
fn parse_task_active(text: &str, name: &str) -> Option<bool> {
    text.lines()
        .map(csv_fields)
        .find(|f| f.get(1).and_then(|n| n.strip_prefix('\\')) == Some(name))
        .map(|f| {
            matches!(
                f.get(6).map(String::as_str),
                Some(TASK_RESULT_RUNNING | TASK_RESULT_QUEUED)
            )
        })
}

/// The action arguments in `schtasks /Query /XML` output. (The CSV `Task To Run` column is cut
/// at 260 characters.)
fn task_xml_arguments(xml: &str) -> Option<String> {
    let start = xml.find("<Arguments>")? + "<Arguments>".len();
    let end = start + xml[start..].find("</Arguments>")?;
    Some(
        xml[start..end]
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&quot;", "\"")
            .replace("&apos;", "'")
            .replace("&amp;", "&"),
    )
}

fn schtasks<const N: usize>(args: [&str; N]) -> CmdResult<ProcessOutput> {
    let mut command = Command::new("schtasks.exe");
    command.args(args);
    process::run(command, MAX_OUTPUT, &Limits::timeout(MERGE_TIMEOUT))
        .map_err(|e| CmdError::io("run schtasks.exe", e))
}

/// Whether task `name` (one `self-update.ps1` creates) is running or queued; `None` when it does
/// not exist.
fn query_task(name: &str) -> CmdResult<Option<bool>> {
    if !valid_task_name(name) {
        return Ok(None);
    }
    let path = format!("\\{name}");
    let out = schtasks(["/Query", "/TN", &path, "/V", "/FO", "CSV", "/NH"])?;
    if out.ok() {
        return parse_task_active(&out.stdout_text(), name)
            .map(Some)
            .ok_or_else(|| CmdError::new("schtasks", format!("schtasks.exe did not list {path}")));
    }
    // A failed query is normally "not found"; the full list tells that apart from schtasks failing.
    let all = schtasks(["/Query", "/FO", "CSV", "/NH"])?;
    if !all.ok()
        || all
            .stdout_text()
            .lines()
            .any(|l| csv_fields(l).first() == Some(&path))
    {
        return Err(CmdError::new(
            "schtasks",
            format!("schtasks.exe could not query {path}: {}", out.stderr.trim()),
        ));
    }
    Ok(None)
}

/// Whether task `name` runs or waits in the queue. Merely registered (never started, or its
/// instance ended or was killed) is not active.
fn task_active(name: &str) -> CmdResult<bool> {
    Ok(query_task(name)? == Some(true))
}

/// Whether a task's action arguments are a `self-update.ps1 -Worker` for `status_file`.
fn worker_command_for(arguments: &str, status_file: &Path) -> bool {
    let arguments = arguments.to_lowercase();
    arguments.split_whitespace().any(|a| a == "-worker")
        && arguments.contains(&display(status_file).to_lowercase())
}

/// Unregisters task `name` when it is not active and its action is the worker for `status_file`.
fn remove_orphan_task(name: &str, status_file: &Path) -> CmdResult<()> {
    if query_task(name)? != Some(false) {
        return Ok(());
    }
    let path = format!("\\{name}");
    let xml = schtasks(["/Query", "/TN", &path, "/XML"])?;
    if !xml.ok() {
        return Err(xml.into_error(&format!("schtasks /Query {path} /XML")));
    }
    if !task_xml_arguments(&xml.stdout_text()).is_some_and(|a| worker_command_for(&a, status_file))
    {
        return Ok(());
    }
    let out = schtasks(["/Delete", "/TN", &path, "/F"])?;
    if out.ok() {
        Ok(())
    } else {
        Err(out.into_error(&format!("schtasks /Delete {path}")))
    }
}

/// The last [`ERROR_TAIL_LINES`] non-empty lines of a script's stdout and stderr.
fn tail(stdout: &str, stderr: &str) -> String {
    let lines: Vec<&str> = stdout
        .lines()
        .chain(stderr.lines())
        .map(str::trim_end)
        .filter(|l| !l.trim().is_empty())
        .collect();
    let start = lines.len().saturating_sub(ERROR_TAIL_LINES);
    redact_urls(&lines[start..].join("\n"))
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

/// Why this GUI may only dry-run: it is a test GUI (`OMP_DESKTOP_INSTANCE`) or connects to a test
/// host (`OMP_DESKTOP_HOST_FILE` naming another file than the real `host.json`). The scheduled task
/// does not inherit this environment, so `update.ps1`'s own refusal would not see it.
fn test_host_reason() -> Option<String> {
    if std::env::var_os(INSTANCE_ENV).is_some_and(|v| !v.is_empty()) {
        return Some(format!("{INSTANCE_ENV} is set (test GUI)"));
    }
    let host_file = PathBuf::from(std::env::var_os(HOST_FILE_ENV).filter(|v| !v.is_empty())?);
    (!same_path(&host_file, &data_dir().join("host.json"))).then(|| {
        format!(
            "{HOST_FILE_ENV} names a test host ({})",
            host_file.display()
        )
    })
}

/// The checkout's update lock: JSON naming the run that holds it. `self-update.ps1` writes the same
/// fields plus `updatedAt`.
#[derive(Serialize, Deserialize, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
struct LockInfo {
    /// Unique per acquisition: a holder's release removes only its own lock.
    id: String,
    /// The holder's process: `update_start`'s GUI, then `-Schedule`, then the worker.
    pid: u32,
    owner: String,
    /// The worker's task once `-Schedule` registered it.
    task_name: Option<String>,
    status_file: Option<String>,
    created_at: Option<String>,
}

/// A lock file that is empty (still being written) or not JSON reads as one naming no task.
fn parse_lock(text: &str) -> LockInfo {
    serde_json::from_str(text.trim_start_matches('\u{feff}')).unwrap_or_default()
}

/// Whether a lock last written `age` ago is abandoned. Naming no task, it is held for
/// [`START_LOCK_MAX`]; naming a task, while that task runs or is queued and for
/// [`SCHEDULE_GRACE`] after the last rewrite. `task_active` is asked only when it matters.
fn lock_stale(
    lock: &LockInfo,
    age: Duration,
    task_active: impl FnOnce(&str) -> CmdResult<bool>,
) -> CmdResult<bool> {
    match lock.task_name.as_deref().filter(|n| valid_task_name(n)) {
        Some(task) => Ok(age > SCHEDULE_GRACE && !task_active(task)?),
        None => Ok(age > START_LOCK_MAX),
    }
}

fn lock_path(checkout: &Path) -> CmdResult<PathBuf> {
    let dir = git_text(
        checkout,
        ["rev-parse", "--git-common-dir"],
        "git rev-parse --git-common-dir",
    )?;
    Ok(checkout.join(dir).join(LOCK_NAME))
}

/// Removes the lock at `path` when its text satisfies `matches`. The file is moved aside first and
/// checked there, so a lock someone created in its place meanwhile is never removed; a moved lock
/// that does not match is put back.
fn remove_lock_if(path: &Path, matches: impl Fn(&str) -> bool) -> CmdResult<bool> {
    let mut aside = path.as_os_str().to_owned();
    aside.push(format!(".{}-{}", std::process::id(), now_ms()));
    let aside = PathBuf::from(aside);
    match fs::rename(path, &aside) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(CmdError::io(path.display(), e)),
    }
    let text = fs::read_to_string(&aside).unwrap_or_default();
    if matches(&text) {
        let _ = fs::remove_file(&aside);
        return Ok(true);
    }
    if path.exists() || fs::rename(&aside, path).is_err() {
        let _ = fs::remove_file(&aside);
    }
    Ok(false)
}

/// The checkout's update lock held by `update_start`; released when dropped unless handed over to
/// the scheduled worker.
struct CheckoutLock {
    path: PathBuf,
    id: String,
    held: bool,
}

impl CheckoutLock {
    fn acquire(path: PathBuf, status_file: &Path) -> CmdResult<Self> {
        let pid = std::process::id();
        let id = format!("{pid:x}-{:x}", now_ms());
        let info = LockInfo {
            id: id.clone(),
            pid,
            owner: "update_start".into(),
            task_name: None,
            status_file: Some(display(status_file)),
            created_at: Some(iso_utc(now_ms())),
        };
        let body = serde_json::to_vec_pretty(&info)
            .map_err(|e| CmdError::new("lock", format!("cannot encode the update lock: {e}")))?;
        for _ in 0..2 {
            match OpenOptions::new().write(true).create_new(true).open(&path) {
                Ok(mut file) => {
                    if let Err(e) = file.write_all(&body) {
                        drop(file);
                        let _ = fs::remove_file(&path);
                        return Err(CmdError::io(path.display(), e));
                    }
                    return Ok(Self {
                        path,
                        id,
                        held: true,
                    });
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    let Some((text, age)) = read_aged(&path)? else {
                        continue;
                    };
                    let holder = parse_lock(&text);
                    if !lock_stale(&holder, age, task_active)? {
                        return Err(busy(&path, &holder));
                    }
                    remove_lock_if(&path, |t| t == text)?;
                }
                Err(e) => return Err(CmdError::io(path.display(), e)),
            }
        }
        Err(CmdError::new(
            "busy",
            format!(
                "another update keeps taking the update lock {}",
                path.display()
            ),
        ))
    }

    /// `-Schedule` started the worker, which releases the lock when it ends.
    fn hand_over(mut self) {
        self.held = false;
    }
}

impl Drop for CheckoutLock {
    fn drop(&mut self) {
        if self.held {
            let _ = remove_lock_if(&self.path, |t| parse_lock(t).id == self.id);
        }
    }
}

fn busy(path: &Path, holder: &LockInfo) -> CmdError {
    let what = match &holder.task_name {
        Some(task) => format!("running (task \\{task})"),
        None => format!("being started (pid {})", holder.pid),
    };
    CmdError::new(
        "busy",
        format!(
            "an update of this checkout is already {what}; lock {}",
            path.display()
        ),
    )
}

/// Marks an orphaned run failed: `scheduled`/`running`, unchanged for [`SCHEDULE_GRACE`], and its
/// task neither running nor queued (killed at its time limit, Windows shut down, task deleted).
/// Then unregisters that task and releases the lock it holds. `text` is the status as read; a
/// status file replaced meanwhile is left alone. Returns the status to report.
fn reconcile_orphan(
    path: &Path,
    text: &str,
    age: Duration,
    run: UpdateRunStatus,
) -> CmdResult<UpdateRunStatus> {
    if !run.in_progress()
        || age <= SCHEDULE_GRACE
        || run.task_name.as_deref().map_or(Ok(false), task_active)?
    {
        return Ok(run);
    }
    let mut json: serde_json::Value = serde_json::from_str(text.trim_start_matches('\u{feff}'))
        .map_err(|e| invalid_status(path, &e))?;
    let Some(fields) = json.as_object_mut() else {
        return Ok(run);
    };
    let finished = iso_utc(now_ms());
    fields.insert("state".into(), "failed".into());
    fields.insert("message".into(), ORPHAN_MESSAGE.into());
    fields.insert("finishedAt".into(), finished.clone().into());
    if fs::read_to_string(path).map_or(true, |now| now != text) {
        return Ok(run);
    }
    let body = serde_json::to_vec_pretty(&json).map_err(|e| invalid_status(path, &e))?;
    write_atomic(path, &body)?;
    if let Some(task) = run.task_name.as_deref() {
        // Best effort: an orphan's leftover task or lock is inactive and replaced as stale anyway.
        let _ = remove_orphan_task(task, path);
        if let Some(lock) = run
            .lock_file
            .as_deref()
            .map(Path::new)
            .filter(|l| l.is_absolute() && l.file_name().is_some_and(|n| n == LOCK_NAME))
        {
            let _ = remove_lock_if(lock, |t| parse_lock(t).task_name.as_deref() == Some(task));
        }
    }
    Ok(UpdateRunStatus {
        state: RunState::Failed,
        message: Some(ORPHAN_MESSAGE.into()),
        finished_at: Some(finished),
        ..run
    })
}

/// The status file, with an orphaned run reconciled to `failed`.
fn run_status(data_dir: &str) -> CmdResult<Option<UpdateRunStatus>> {
    let path = status_path(data_dir)?;
    let Some((text, age)) = read_aged(&path)? else {
        return Ok(None);
    };
    let run = parse_status(&text).map_err(|e| invalid_status(&path, &e))?;
    reconcile_orphan(&path, &text, age, run).map(Some)
}

fn start(data_dir: &str, dry_run: bool, mode: UpdateMode) -> CmdResult<UpdateStartResult> {
    if !dry_run && let Some(reason) = test_host_reason() {
        return Err(CmdError::new(
            "test_instance",
            format!("{reason}: only a dry run can be started"),
        ));
    }
    let status_file = status_path(data_dir)?;
    let checkout = resolve_checkout().map_err(|r| CmdError::new("unavailable", r))?;
    let shown = display(&checkout);
    // Held from before the fetch until the worker ends, dry runs included: another GUI on the same
    // checkout must not fast-forward it under a running build.
    let lock = CheckoutLock::acquire(lock_path(&checkout)?, &status_file)?;
    let branch = git_text(
        &checkout,
        ["symbolic-ref", "--quiet", "--short", "HEAD"],
        "git symbolic-ref HEAD",
    )
    .map_err(|_| {
        CmdError::new(
            "not_main",
            format!("{shown} is not on a branch (detached HEAD); check out {BRANCH} first"),
        )
    })?;
    if branch != BRANCH {
        return Err(CmdError::new(
            "not_main",
            format!("{shown} is on branch {branch}; check out {BRANCH} first"),
        ));
    }
    let dirty = git_text(&checkout, ["status", "--porcelain"], "git status")?;
    if !dirty.is_empty() {
        return Err(CmdError::new(
            "dirty",
            format!(
                "{shown} has {} uncommitted or untracked file(s); commit or stash them first",
                dirty.lines().count()
            ),
        ));
    }
    fetch(&checkout)?;
    let from = git_text(&checkout, ["rev-parse", "HEAD"], "git rev-parse HEAD")?;
    let merge = git_limited(
        &checkout,
        ["merge", "--ff-only", "--quiet", TRACKED_REF],
        MAX_OUTPUT,
        &Limits::timeout(MERGE_TIMEOUT),
    )?;
    if !merge.ok() {
        let err = merge.into_error(&format!("git merge --ff-only {REMOTE}/{BRANCH}"));
        return Err(CmdError::new(err.code, redact_urls(&err.message)));
    }

    let script = checkout.join("scripts").join("self-update.ps1");
    if !script.is_file() {
        return Err(CmdError::new(
            "not_found",
            format!("{} not found", script.display()),
        ));
    }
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
        .arg("-Schedule")
        .arg("-StatusFile")
        .arg(&status_file)
        .arg("-Mode")
        .arg(mode.as_arg())
        .arg("-FromCommit")
        .arg(&from)
        .arg("-LockId")
        .arg(&lock.id)
        .current_dir(&checkout);
    if dry_run {
        command.arg("-DryRun");
    }
    let out =
        process::run(command, MAX_OUTPUT, &Limits::timeout(SCHEDULE_TIMEOUT)).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                CmdError::new("pwsh_missing", "PowerShell 7 (pwsh) was not found on PATH")
            } else {
                CmdError::io("run pwsh", e)
            }
        })?;
    if out.timed_out {
        return Err(CmdError::new(
            "timeout",
            format!(
                "self-update.ps1 -Schedule did not finish within {} s",
                SCHEDULE_TIMEOUT.as_secs()
            ),
        ));
    }
    if !out.ok() {
        return Err(CmdError::new(
            "schedule_failed",
            format!(
                "self-update.ps1 -Schedule failed (exit status {}):\n{}",
                out.status,
                tail(&out.stdout_text(), &out.stderr)
            ),
        ));
    }
    lock.hand_over();
    let Some((text, _)) = read_aged(&status_file)? else {
        return Err(CmdError::new(
            "schedule_failed",
            format!(
                "self-update.ps1 -Schedule wrote no {}",
                status_file.display()
            ),
        ));
    };
    let run = parse_status(&text).map_err(|e| invalid_status(&status_file, &e))?;
    Ok(UpdateStartResult {
        status_file: display(&status_file),
        log_file: run.log_file,
    })
}

/// Takes the checkout's update lock, fast-forwards the clean `main` checkout to `origin/main`, then
/// schedules `scripts/self-update.ps1`, which runs `scripts/update.ps1 -Mode <mode>` (`-WhatIf`
/// when `dryRun`) detached from this GUI and releases the lock when it ends. `dataDir` is the
/// host's data directory (`host.info`). A non-dry run is refused in a test GUI or with a test host.
#[tauri::command]
pub async fn update_start(
    data_dir: String,
    dry_run: bool,
    mode: UpdateMode,
) -> CmdResult<UpdateStartResult> {
    blocking(move || start(&data_dir, dry_run, mode)).await
}

/// The last scheduled update's status file, or `None` when no update ran. A `scheduled`/`running`
/// run whose task ended without reporting is reconciled to `failed` first.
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

    #[test]
    fn parses_powershell_status_file() {
        // ConvertTo-Json output: nulls, extra fields, and a BOM some editors add.
        let text = "\u{feff}{\n  \"state\": \"failed\",\n  \"mode\": \"GuiOnly\",\n  \"dryRun\": true,\n  \
\"fromCommit\": null,\n  \"toCommit\": \"0123456789abcdef0123456789abcdef01234567\",\n  \"exitCode\": 3,\n  \
\"message\": \"Sessions stayed busy\",\n  \"logFile\": \"C:\\\\d\\\\updates\\\\update-20261017-101500.log\",\n  \
\"startedAt\": \"2026-10-17T10:15:00.0000000+02:00\",\n  \"finishedAt\": null,\n  \
\"taskName\": \"OmpDesktopSelfUpdate-20261017-101500-0a1b2c3d\",\n  \
\"lockFile\": \"C:\\\\r\\\\.git\\\\omp-self-update.lock\",\n  \"schema\": 1\n}";
        let run = parse_status(text).unwrap();
        assert_eq!(run.state, RunState::Failed);
        assert_eq!(run.mode, Some(UpdateMode::GuiOnly));
        assert!(run.dry_run);
        assert_eq!(run.exit_code, Some(3));
        assert_eq!(run.from_commit, None);
        assert_eq!(run.log_file, r"C:\d\updates\update-20261017-101500.log");
        assert_eq!(
            run.task_name.as_deref(),
            Some("OmpDesktopSelfUpdate-20261017-101500-0a1b2c3d")
        );
        assert_eq!(
            run.lock_file.as_deref(),
            Some(r"C:\r\.git\omp-self-update.lock")
        );
        assert!(!run.in_progress());
        let json = serde_json::to_value(&run).unwrap();
        assert_eq!(json["dryRun"], true);
        assert_eq!(json["mode"], "GuiOnly");
        assert_eq!(json["finishedAt"], serde_json::Value::Null);
        assert!(json.get("taskName").is_none() && json.get("lockFile").is_none());
        // A missing optional field reads as null; an unknown state is rejected.
        let minimal = r#"{"state":"running","dryRun":false,"logFile":"l","startedAt":"s"}"#;
        let minimal = parse_status(minimal).unwrap();
        assert!(minimal.in_progress());
        assert_eq!(
            serde_json::to_value(&minimal).unwrap()["mode"],
            serde_json::Value::Null
        );
        assert!(
            parse_status(r#"{"state":"done","dryRun":false,"logFile":"l","startedAt":"s"}"#)
                .is_err()
        );
    }

    #[test]
    fn validates_task_names() {
        assert!(valid_task_name(
            "OmpDesktopSelfUpdate-20261017-101500-0a1b2c3d"
        ));
        assert!(!valid_task_name(
            "OmpDesktopSelfUpdate-20261017-101500-0A1B2C3D"
        ));
        assert!(!valid_task_name(
            "OmpDesktopUpdate-20261017-101500-0a1b2c3d"
        ));
        assert!(!valid_task_name(
            "OmpDesktopSelfUpdate-20261017-101500-0a1b2c3d\" /F"
        ));
    }

    #[test]
    fn tails_and_redacts_script_output() {
        let stdout = (1..=25).map(|i| format!("line {i}\n")).collect::<String>();
        let out = tail(&stdout, "fatal: https://u:tok@host/x\n");
        assert!(out.starts_with("line 7\n"));
        assert!(out.ends_with("fatal: https://***@host/x"));
        assert_eq!(out.lines().count(), ERROR_TAIL_LINES);
    }

    #[test]
    fn formats_iso_utc() {
        assert_eq!(iso_utc(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_utc(1_792_265_679_123), "2026-10-17T19:34:39.123Z");
        assert_eq!(iso_utc(1_709_251_199_999), "2024-02-29T23:59:59.999Z");
        assert_eq!(iso_utc(951_868_800_000), "2000-03-01T00:00:00.000Z");
    }

    #[test]
    fn parses_schtasks_output() {
        // `schtasks /Query /TN <name> /V /FO CSV /NH`: Status is localized, Last Result is not.
        let name = "OmpDesktopSelfUpdate-20261017-101500-0a1b2c3d";
        let row = |status: &str, result: &str| {
            format!(
                "\"PC\",\"\\{name}\",\"N/A\",\"{status}\",\"Interactive only\",\"10/17/2026 9:34:39 PM\",\
\"{result}\",\"N/A\",\"C:\\pwsh.exe -File \"\"C:\\a b\\self-update.ps1\"\" -Worker\",\"N/A\"\r\n"
            )
        };
        assert_eq!(parse_task_active(&row("Ready", "0"), name), Some(false));
        assert_eq!(
            parse_task_active(&row("Wird ausgeführt", "267009"), name),
            Some(true)
        );
        assert_eq!(
            parse_task_active(&row("Queued", "267045"), name),
            Some(true)
        );
        assert_eq!(
            parse_task_active(&row("Ready", "267011"), name),
            Some(false)
        );
        assert_eq!(
            parse_task_active(
                &row("Ready", "0"),
                "OmpDesktopSelfUpdate-20261017-101500-ffffffff"
            ),
            None
        );
        assert_eq!(csv_fields(r#""a,b",,"""q""""#), ["a,b", "", r#""q""#]);
        let xml = "<?xml version=\"1.0\" encoding=\"UTF-16\"?>\r\r\n<Task><Actions><Exec>\
<Command>C:\\pwsh.exe</Command><Arguments>-File \"C:\\R&amp;D\\self-update.ps1\" -Worker</Arguments>\
</Exec></Actions></Task>";
        assert_eq!(
            task_xml_arguments(xml).as_deref(),
            Some(r#"-File "C:\R&D\self-update.ps1" -Worker"#)
        );
        assert_eq!(task_xml_arguments("<Task></Task>"), None);
    }

    #[test]
    fn matches_worker_command_to_status_file() {
        let status = Path::new(r"C:\Users\Me\AppData\Local\OmpDesktop\updates\status.json");
        let command = r#"C:\pwsh.exe -NoProfile -File C:\r\scripts\self-update.ps1 -Worker -TaskName X -StatusFile C:\users\me\appdata\local\ompdesktop\updates\status.json -Mode Full"#;
        assert!(worker_command_for(command, status));
        assert!(!worker_command_for(
            &command.replace("-Worker", "-Schedule"),
            status
        ));
        assert!(!worker_command_for(
            command,
            Path::new(r"C:\j\.spike-tmp\updates\status.json")
        ));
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
    fn parses_lock_files() {
        let text = "\u{feff}{\"id\":\"1a-2b\",\"pid\":4242,\"owner\":\"self-update -Worker\",\
\"taskName\":\"OmpDesktopSelfUpdate-20261017-101500-0a1b2c3d\",\"statusFile\":\"C:\\\\d\\\\status.json\",\
\"createdAt\":\"2026-10-17T10:15:00Z\",\"updatedAt\":\"2026-10-17T10:15:05Z\"}";
        let lock = parse_lock(text);
        assert_eq!(lock.id, "1a-2b");
        assert_eq!(lock.pid, 4242);
        assert_eq!(
            lock.task_name.as_deref(),
            Some("OmpDesktopSelfUpdate-20261017-101500-0a1b2c3d")
        );
        // Empty (being written) or garbage: a lock naming no task.
        assert_eq!(parse_lock(""), LockInfo::default());
        assert_eq!(parse_lock("{not json"), LockInfo::default());
        let round = parse_lock(&serde_json::to_string(&lock).unwrap());
        assert_eq!(round, lock);
    }

    #[test]
    fn decides_lock_staleness() {
        let secs = Duration::from_secs;
        let starting = LockInfo::default();
        let never = |_: &str| -> CmdResult<bool> { panic!("task state is not needed") };
        assert!(!lock_stale(&starting, secs(299), never).unwrap());
        assert!(lock_stale(&starting, secs(301), never).unwrap());
        // A malformed task name counts as no task.
        let bad = LockInfo {
            task_name: Some("OmpDesktopSelfUpdate-x\" /F".into()),
            ..LockInfo::default()
        };
        assert!(!lock_stale(&bad, secs(120), never).unwrap());
        let scheduled = LockInfo {
            task_name: Some("OmpDesktopSelfUpdate-20261017-101500-0a1b2c3d".into()),
            ..LockInfo::default()
        };
        // Within the grace window a task that is still `Ready` holds the lock.
        assert!(!lock_stale(&scheduled, secs(59), never).unwrap());
        assert!(!lock_stale(&scheduled, secs(3600), |_| Ok(true)).unwrap());
        assert!(lock_stale(&scheduled, secs(61), |_| Ok(false)).unwrap());
        // A failed task query never breaks the lock.
        assert!(
            lock_stale(&scheduled, secs(61), |_| Err(CmdError::new(
                "schtasks", "x"
            )))
            .is_err()
        );
    }
}
