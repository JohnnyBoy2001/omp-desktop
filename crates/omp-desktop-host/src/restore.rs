//! Upgrade-time session restore (docs/protocol.md#restore-manifest).
//!
//! - Save: `host.quit {restore: true}` captures every running host-owned PTY into
//!   `<data dir>\restore\` (manifest last, as the commit point) before the host shuts down. A
//!   failed save leaves no manifest, and the host keeps running.
//! - Take: the next host start reads the manifest and its scrollback files, deletes the directory
//!   (a restore runs at most once), and discards a manifest that fails a guard.
//! - Run: shells are reopened in their cwd with the saved output seeded as scrollback; omp
//!   sessions are resumed from their journal (skipped without one). `host.restore` reports the
//!   old → new mapping to the GUI.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::config::{Paths, build_commit};
use crate::hub::{Hub, SHELL_SCROLLBACK_BYTES};
use crate::ptys::{PtyKind, now_ms};
use crate::secrets::{random_bytes, write_private_atomic};
use crate::win::UserOnlySecurity;

pub const MANIFEST_VERSION: u64 = 1;
/// Older manifests are discarded (one only survives a downgrade or a copied data dir).
pub const MAX_AGE: Duration = Duration::from_secs(7 * 24 * 60 * 60);
/// Clock skew tolerated for a manifest saved "in the future".
const MAX_FUTURE: Duration = Duration::from_secs(5 * 60);
/// How long omp restore waits for the registry's first pass (sessions live elsewhere already).
const REGISTRY_WAIT: Duration = Duration::from_secs(3);
const MANIFEST_FILE: &str = "manifest.json";

/// Leaves the alternate screen and resets scroll region, attributes, charset, cursor, keypad,
/// mouse and bracketed-paste modes a killed TUI may have left on. `CSI ?1049 l` restores the
/// saved cursor (top-left when nothing was saved, even on the normal screen) and `CSI r` homes
/// it, so both are bracketed by save/restore cursor: the separator then follows the last output
/// line instead of overwriting the top of the screen. After an alternate screen, the restore
/// lands where the TUI's `CSI ?1049 h` saved it (the save went to the alternate buffer).
const RESET: &[u8] = b"\x1b7\x1b[?1049l\x1b[r\x1b8\x1b[0m\x1b(B\x1b[?25h\x1b[?1l\x1b>\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l";
const SEPARATOR: &str = "\r\n\x1b[2m\u{2500}\u{2500} OMP Desktop was updated \u{b7} earlier output above \u{2500}\u{2500}\x1b[0m\r\n";

pub fn restore_dir(paths: &Paths) -> PathBuf {
    paths.data_dir.join("restore")
}

fn scrollback_name(pty_id: u32) -> String {
    format!("shell-{pty_id}.bin")
}

// ── manifest ──────────────────────────────────────────────────────────────────────────────

/// `--quit --wait-idle` outcome the quitting client passed along (diagnostics).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdleWait {
    pub waited_ms: u64,
    pub timed_out: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub v: u64,
    /// Report id: the GUI applies each restore once.
    pub id: String,
    pub saved_at: u64,
    /// `Paths.host_file` of the saving host.
    pub host_file: String,
    pub test_mode: bool,
    pub commit: Option<String>,
    /// Greater than every PTY id the saving host handed out.
    pub next_pty_id: u32,
    /// Live instanceId a GUI showed at quit.
    pub selected: Option<String>,
    pub idle: Option<IdleWait>,
    /// Running PTYs, ascending ptyId.
    pub ptys: Vec<SavedPty>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum SavedPty {
    Omp(SavedOmp),
    Shell(SavedShell),
}

impl SavedPty {
    fn pty_id(&self) -> u32 {
        match self {
            SavedPty::Omp(o) => o.pty_id,
            SavedPty::Shell(s) => s.pty_id,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedOmp {
    pub pty_id: u32,
    /// Spawn cwd.
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
    pub profile: String,
    /// `PtyInfo.instanceId` at save (`pty:<id>` while still starting).
    pub instance_id: Option<String>,
    pub session_id: Option<String>,
    /// Bridge `sessionFile` (may not exist on disk).
    pub session_file: Option<String>,
    pub title: Option<String>,
    pub busy: bool,
    pub input_required: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedShell {
    pub pty_id: u32,
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
    /// `shell-<ptyId>.bin` beside the manifest; `None` when the ring was empty.
    pub scrollback: Option<String>,
    /// The ring had evicted older output (the file starts mid-stream).
    pub truncated: bool,
}

// ── report ────────────────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Outcome {
    /// omp resumed from its journal.
    Resumed,
    /// Shell started again with its saved scrollback.
    Reopened,
    /// The omp session runs already (resumed elsewhere); nothing spawned.
    AlreadyLive,
    Skipped,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreEntry {
    pub kind: PtyKind,
    pub old_pty_id: u32,
    pub old_instance_id: Option<String>,
    pub session_id: Option<String>,
    /// The journal resumed (or that a skip refers to); `None` when none exists.
    pub session_file: Option<String>,
    pub profile: Option<String>,
    pub title: Option<String>,
    /// omp: busy or waiting for input at save (its turn was interrupted).
    pub was_busy: bool,
    pub outcome: Outcome,
    pub new_pty_id: Option<u32>,
    /// `alreadyLive`: the existing live row.
    pub instance_id: Option<String>,
    pub reason: Option<String>,
}

impl RestoreEntry {
    fn new(kind: PtyKind, old_pty_id: u32) -> RestoreEntry {
        RestoreEntry {
            kind,
            old_pty_id,
            old_instance_id: None,
            session_id: None,
            session_file: None,
            profile: None,
            title: None,
            was_busy: false,
            outcome: Outcome::Failed,
            new_pty_id: None,
            instance_id: None,
            reason: None,
        }
    }

    fn omp(o: &SavedOmp) -> RestoreEntry {
        RestoreEntry {
            old_instance_id: o.instance_id.clone(),
            session_id: o.session_id.clone(),
            session_file: o.session_file.clone(),
            profile: Some(o.profile.clone()),
            title: o.title.clone(),
            was_busy: o.busy || o.input_required,
            ..RestoreEntry::new(PtyKind::Omp, o.pty_id)
        }
    }

    fn ended(self, outcome: Outcome, reason: impl Into<String>) -> RestoreEntry {
        RestoreEntry {
            outcome,
            reason: Some(reason.into()),
            ..self
        }
    }
}

/// `host.restore` result.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreReport {
    pub id: String,
    pub saved_at: u64,
    pub restored_at: u64,
    /// Every PTY id below this belongs to an earlier host run.
    pub first_pty_id: u32,
    pub selected: Option<String>,
    /// Manifest order.
    pub entries: Vec<RestoreEntry>,
}

/// This host run's startup restore.
#[derive(Debug, Clone)]
pub enum RestorePhase {
    Pending,
    /// `None`: no valid manifest this run.
    Done(Option<Arc<RestoreReport>>),
}

/// `host.quit {restore: true}` result (`{restore: RestoreAck}`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreAck {
    /// `false`: nothing was saved and the host did not quit.
    pub saved: bool,
    pub omp: usize,
    pub shells: usize,
    pub error: Option<String>,
}

// ── save ──────────────────────────────────────────────────────────────────────────────────

/// Capture every running host-owned PTY and write the manifest. Blocking (file I/O). On failure
/// nothing is committed (the manifest is written last) and the partial directory is removed, so
/// the caller can keep the host running.
pub fn save(hub: &Hub, idle: Option<IdleWait>) -> RestoreAck {
    let (manifest, scrollback) = capture(hub, idle);
    let omp = manifest
        .ptys
        .iter()
        .filter(|p| matches!(p, SavedPty::Omp(_)))
        .count();
    let shells = manifest.ptys.len() - omp;
    let dir = restore_dir(&hub.cfg.paths);
    match write(&dir, &manifest, &scrollback) {
        Ok(()) => {
            tracing::info!(
                omp,
                shells,
                "restore: saved sessions for the next host start"
            );
            RestoreAck {
                saved: true,
                omp,
                shells,
                error: None,
            }
        }
        Err(err) => {
            tracing::warn!("restore: save failed: {err:#}");
            // Scrollback files of an uncommitted save; the next `take` also removes leftovers.
            if let Err(err) = remove_dir(&dir) {
                tracing::warn!("restore: {err:#}");
            }
            RestoreAck {
                saved: false,
                omp: 0,
                shells: 0,
                error: Some(format!("{err:#}")),
            }
        }
    }
}

fn capture(hub: &Hub, idle: Option<IdleWait>) -> (Manifest, HashMap<u32, Vec<u8>>) {
    let sessions = hub.sessions();
    let mut ptys = Vec::new();
    let mut scrollback = HashMap::new();
    for info in hub.pty_infos().into_iter().filter(|p| !p.exited) {
        let Some((cols, rows)) = hub.ptys.size(info.pty_id) else {
            continue;
        };
        match info.kind {
            PtyKind::Omp => {
                let row = sessions.iter().find(|s| s.pty_id == Some(info.pty_id));
                let bridge_str = |key: &str| {
                    row.and_then(|r| r.bridge.as_ref())
                        .and_then(|b| b.get(key))
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                };
                ptys.push(SavedPty::Omp(SavedOmp {
                    pty_id: info.pty_id,
                    cwd: info.cwd,
                    cols,
                    rows,
                    profile: info
                        .profile
                        .unwrap_or_else(|| omp_history::DEFAULT_PROFILE.to_owned()),
                    instance_id: info.instance_id,
                    session_id: row
                        .and_then(|r| r.session_id.clone())
                        .or_else(|| bridge_str("sessionId")),
                    session_file: bridge_str("sessionFile"),
                    title: row.and_then(|r| r.name.clone()),
                    busy: row.and_then(|r| r.busy).unwrap_or(false),
                    input_required: row.is_some_and(|r| r.input_required),
                }));
            }
            PtyKind::Shell => {
                let (bytes, truncated) = hub.ptys.scrollback(info.pty_id).unwrap_or_default();
                let file = (!bytes.is_empty()).then(|| scrollback_name(info.pty_id));
                if file.is_some() {
                    scrollback.insert(info.pty_id, bytes);
                }
                ptys.push(SavedPty::Shell(SavedShell {
                    pty_id: info.pty_id,
                    cwd: info.cwd,
                    cols,
                    rows,
                    scrollback: file,
                    truncated,
                }));
            }
        }
    }
    let manifest = Manifest {
        v: MANIFEST_VERSION,
        id: URL_SAFE_NO_PAD.encode(random_bytes::<16>()),
        saved_at: now_ms(),
        host_file: hub.cfg.paths.host_file.display().to_string(),
        test_mode: hub.cfg.paths.test_mode,
        commit: build_commit().map(str::to_owned),
        next_pty_id: hub.ptys.next_id(),
        selected: hub.unread.selected_instance(),
        idle,
        ptys,
    };
    (manifest, scrollback)
}

/// Replace `dir` with the scrollback files and then the manifest (the commit point), each with
/// a user-only DACL: scrollback can hold secrets a shell printed.
fn write(dir: &Path, manifest: &Manifest, scrollback: &HashMap<u32, Vec<u8>>) -> Result<()> {
    remove_dir(dir)?;
    std::fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
    let security = UserOnlySecurity::new()?;
    for (pty_id, bytes) in scrollback {
        write_private_atomic(&dir.join(scrollback_name(*pty_id)), bytes, &security)?;
    }
    let body = serde_json::to_vec(manifest).context("serialize manifest")?;
    write_private_atomic(&dir.join(MANIFEST_FILE), &body, &security)
}

fn remove_dir(dir: &Path) -> Result<()> {
    match std::fs::remove_dir_all(dir) {
        Err(err) if err.kind() != std::io::ErrorKind::NotFound => {
            Err(err).with_context(|| format!("remove {}", dir.display()))
        }
        _ => Ok(()),
    }
}

/// Replace `to` with a copy of the saved restore in `from` (scrollback files first, the manifest
/// last as the commit point, each with a fresh user-only DACL). `Ok(false)`: `from` holds no
/// manifest, and `to` is just removed. The applier keeps the snapshot a Full apply's new host
/// consumes, to put it back if it rolls back (docs/host.md#apply-update).
pub fn copy_saved(from: &Path, to: &Path) -> Result<bool> {
    remove_dir(to)?;
    let manifest = from.join(MANIFEST_FILE);
    if !manifest.is_file() {
        return Ok(false);
    }
    std::fs::create_dir_all(to).with_context(|| format!("create {}", to.display()))?;
    let security = UserOnlySecurity::new()?;
    for entry in std::fs::read_dir(from).with_context(|| format!("read {}", from.display()))? {
        let path = entry?.path();
        if path.is_file() && path != manifest {
            let bytes = std::fs::read(&path).with_context(|| format!("read {}", path.display()))?;
            write_private_atomic(
                &to.join(path.file_name().unwrap_or_default()),
                &bytes,
                &security,
            )?;
        }
    }
    let body = std::fs::read(&manifest).with_context(|| format!("read {}", manifest.display()))?;
    write_private_atomic(&to.join(MANIFEST_FILE), &body, &security)?;
    Ok(true)
}

// ── take ──────────────────────────────────────────────────────────────────────────────────

/// A consumed manifest that passed every guard, with its scrollback files.
pub struct Taken {
    pub manifest: Manifest,
    scrollback: HashMap<u32, Vec<u8>>,
}

impl Taken {
    /// New PTY ids start here: above every id of the saving host.
    pub fn first_pty_id(&self) -> u32 {
        self.manifest
            .ptys
            .iter()
            .map(|p| p.pty_id().saturating_add(1))
            .fold(self.manifest.next_pty_id.max(1), u32::max)
    }
}

/// Startup (after the instance mutex, before any PTY can spawn): read the manifest and its
/// scrollback, then delete `restore\`, so a restore runs at most once.
pub fn take(paths: &Paths) -> Option<Taken> {
    take_from(
        &restore_dir(paths),
        &paths.host_file,
        paths.test_mode,
        now_ms(),
    )
}

fn take_from(dir: &Path, host_file: &Path, test_mode: bool, now: u64) -> Option<Taken> {
    let raw = match std::fs::read(dir.join(MANIFEST_FILE)) {
        Ok(raw) => raw,
        Err(err) => {
            if err.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!("restore: cannot read the manifest: {err}");
            }
            // No manifest: leftovers of an interrupted save (never committed), if anything.
            if let Err(err) = remove_dir(dir) {
                tracing::warn!("restore: {err:#}");
            }
            return None;
        }
    };
    let parsed = parse(&raw);
    let scrollback = parsed
        .as_ref()
        .map(|m| read_scrollback(dir, m))
        .unwrap_or_default();
    // Read-then-delete: a crash from here on loses this restore but never repeats it.
    if let Err(err) = remove_dir(dir) {
        tracing::warn!("restore: not restoring, it could repeat: {err:#}");
        return None;
    }
    let verdict = parsed.and_then(|m| check(&m, host_file, test_mode, now).map(|()| m));
    match verdict {
        Ok(manifest) => Some(Taken {
            manifest,
            scrollback,
        }),
        Err(why) => {
            tracing::info!("restore: manifest discarded: {why}");
            None
        }
    }
}

fn parse(raw: &[u8]) -> Result<Manifest, String> {
    let value: Value = serde_json::from_slice(raw).map_err(|e| format!("unreadable: {e}"))?;
    match value.get("v").and_then(Value::as_u64) {
        Some(MANIFEST_VERSION) => {}
        v => return Err(format!("unsupported version {v:?}")),
    }
    serde_json::from_value(value).map_err(|e| format!("malformed: {e}"))
}

/// Why this host must not restore `m`, if it must not.
fn check(m: &Manifest, host_file: &Path, test_mode: bool, now: u64) -> Result<(), String> {
    if m.host_file.to_lowercase() != host_file.display().to_string().to_lowercase() {
        return Err(format!("saved for another host file ({})", m.host_file));
    }
    if m.test_mode != test_mode {
        return Err(format!("saved with testMode {}", m.test_mode));
    }
    if m.saved_at > now.saturating_add(MAX_FUTURE.as_millis() as u64) {
        return Err("saved in the future".into());
    }
    if now.saturating_sub(m.saved_at) > MAX_AGE.as_millis() as u64 {
        return Err(format!("older than {} days", MAX_AGE.as_secs() / 86_400));
    }
    Ok(())
}

/// Scrollback files the manifest names (only the names `save` writes; missing or larger than a
/// shell ring ⇒ that shell gets none).
fn read_scrollback(dir: &Path, m: &Manifest) -> HashMap<u32, Vec<u8>> {
    let mut out = HashMap::new();
    for p in &m.ptys {
        let SavedPty::Shell(s) = p else {
            continue;
        };
        if s.scrollback.as_deref() != Some(scrollback_name(s.pty_id).as_str()) {
            continue;
        }
        let path = dir.join(scrollback_name(s.pty_id));
        let fits = std::fs::metadata(&path)
            .is_ok_and(|meta| meta.is_file() && meta.len() <= SHELL_SCROLLBACK_BYTES as u64);
        if let Some(bytes) = fits.then(|| std::fs::read(&path).ok()).flatten() {
            out.insert(s.pty_id, bytes);
        }
    }
    out
}

// ── run ───────────────────────────────────────────────────────────────────────────────────

/// Startup restore task: respawn, publish the PTYs, then release `host.restore` waiters.
pub async fn run(hub: Arc<Hub>, taken: Taken) {
    let (report, timing) = restore(&hub, taken).await;
    let count = |o: Outcome| report.entries.iter().filter(|e| e.outcome == o).count();
    tracing::info!(
        "restore: {} resumed, {} reopened, {} alreadyLive, {} skipped, {} failed",
        count(Outcome::Resumed),
        count(Outcome::Reopened),
        count(Outcome::AlreadyLive),
        count(Outcome::Skipped),
        count(Outcome::Failed),
    );
    tracing::info!(
        registry_wait_ms = timing.registry_wait_ms,
        registry_ready = timing.registry_ready,
        shells_ms = timing.shells_ms,
        omp_spawn_ms = timing.omp_spawn_ms,
        total_ms = timing.total_ms,
        entries = report.entries.len(),
        "restore.timing"
    );
    for e in report.entries.iter().filter(|e| e.reason.is_some()) {
        tracing::info!(
            old_pty_id = e.old_pty_id,
            outcome = ?e.outcome,
            reason = e.reason.as_deref().unwrap_or(""),
            "restore entry"
        );
    }
    hub.recompute_now();
    hub.restore
        .send_replace(RestorePhase::Done(Some(Arc::new(report))));
}

struct RestoreTiming {
    shells_ms: u64,
    registry_wait_ms: u64,
    registry_ready: bool,
    omp_spawn_ms: u64,
    total_ms: u64,
}

async fn restore(hub: &Arc<Hub>, taken: Taken) -> (RestoreReport, RestoreTiming) {
    let total_start = Instant::now();
    let first_pty_id = taken.first_pty_id();
    let Taken {
        manifest,
        mut scrollback,
    } = taken;
    let mut entries: Vec<Option<RestoreEntry>> = vec![None; manifest.ptys.len()];
    // Shells first: they need nothing from the registry.
    let shells_start = Instant::now();
    for (slot, p) in entries.iter_mut().zip(&manifest.ptys) {
        if let SavedPty::Shell(s) = p {
            let saved = scrollback.remove(&s.pty_id).unwrap_or_default();
            *slot = Some(restore_shell(hub, s, &saved));
        }
    }
    let shells_ms = u64::try_from(shells_start.elapsed().as_millis()).unwrap_or(u64::MAX);
    let mut registry_wait_ms = 0u64;
    let mut registry_ready = true;
    let mut omp_spawn_ms = 0u64;
    if manifest.ptys.iter().any(|p| matches!(p, SavedPty::Omp(_))) {
        let reg_start = Instant::now();
        registry_ready = hub.registry.wait_first_scan(REGISTRY_WAIT).await;
        registry_wait_ms = u64::try_from(reg_start.elapsed().as_millis()).unwrap_or(u64::MAX);
        if !registry_ready {
            tracing::info!("restore: registry still scanning; live sessions may be resumed twice");
        }
        let omp_start = Instant::now();
        let live: HashMap<String, String> = hub
            .registry
            .hosts()
            .iter()
            .map(|h| {
                (
                    h.snapshot.session_id.clone(),
                    h.snapshot.instance_id.clone(),
                )
            })
            .collect();
        let mut journals = Journals::new(hub.clone());
        let mut claimed = HashSet::new();
        for (slot, p) in entries.iter_mut().zip(&manifest.ptys) {
            if let SavedPty::Omp(o) = p {
                *slot = Some(restore_omp(hub, o, &live, &mut journals, &mut claimed).await);
            }
        }
        omp_spawn_ms = u64::try_from(omp_start.elapsed().as_millis()).unwrap_or(u64::MAX);
    }
    let total_ms = u64::try_from(total_start.elapsed().as_millis()).unwrap_or(u64::MAX);
    (
        RestoreReport {
            id: manifest.id,
            saved_at: manifest.saved_at,
            restored_at: now_ms(),
            first_pty_id,
            selected: manifest.selected,
            entries: entries.into_iter().flatten().collect(),
        },
        RestoreTiming {
            shells_ms,
            registry_wait_ms,
            registry_ready,
            omp_spawn_ms,
            total_ms,
        },
    )
}

fn restore_shell(hub: &Arc<Hub>, s: &SavedShell, saved: &[u8]) -> RestoreEntry {
    let entry = RestoreEntry::new(PtyKind::Shell, s.pty_id);
    let saved_cwd = Path::new(&s.cwd);
    let (cwd, reason) = if saved_cwd.is_absolute() && saved_cwd.is_dir() {
        (saved_cwd.to_path_buf(), None)
    } else {
        match std::env::var_os("USERPROFILE")
            .map(PathBuf::from)
            .filter(|home| home.is_absolute() && home.is_dir())
        {
            Some(home) => (home, Some("cwd_fallback_home")),
            None => return entry.ended(Outcome::Failed, "cwd_missing"),
        }
    };
    let size = (s.cols.max(1), s.rows.max(1));
    let seed = seed(saved, s.truncated, size.1, SHELL_SCROLLBACK_BYTES);
    match hub.spawn_shell(&cwd, Some(size), seed) {
        Ok(pty_id) => RestoreEntry {
            outcome: Outcome::Reopened,
            new_pty_id: Some(pty_id),
            reason: reason.map(str::to_owned),
            ..entry
        },
        Err(err) => entry.ended(Outcome::Failed, format!("spawn_failed: {err:#}")),
    }
}

async fn restore_omp(
    hub: &Arc<Hub>,
    o: &SavedOmp,
    live: &HashMap<String, String>,
    journals: &mut Journals,
    claimed: &mut HashSet<String>,
) -> RestoreEntry {
    let entry = RestoreEntry::omp(o);
    if let Some(instance_id) = o.session_id.as_ref().and_then(|id| live.get(id)) {
        return RestoreEntry {
            outcome: Outcome::AlreadyLive,
            instance_id: Some(instance_id.clone()),
            ..entry
        };
    }
    let Some(journal) = journals
        .find(o.session_file.as_deref(), o.session_id.as_deref())
        .await
    else {
        // Nothing on disk to resume; an empty replacement session is not wanted.
        return RestoreEntry {
            session_file: None,
            ..entry.ended(Outcome::Skipped, "no_journal")
        };
    };
    let journal = journal.display().to_string();
    let entry = RestoreEntry {
        session_file: Some(journal.clone()),
        ..entry
    };
    if !claimed.insert(journal.to_lowercase()) {
        return entry.ended(Outcome::Skipped, "duplicate_journal");
    }
    let cwd = Path::new(&o.cwd);
    if !cwd.is_absolute() || !cwd.is_dir() {
        return entry.ended(Outcome::Skipped, "cwd_missing");
    }
    if hub.omp_path().is_none() {
        return entry.ended(Outcome::Failed, "omp_not_found");
    }
    let size = (o.cols.max(1), o.rows.max(1));
    crate::broker::before_launch(hub, &o.profile).await;
    match hub.spawn_omp(cwd, &o.profile, Some(&journal), Some(size)) {
        Ok(pty_id) => RestoreEntry {
            outcome: Outcome::Resumed,
            new_pty_id: Some(pty_id),
            ..entry
        },
        Err(err) => entry.ended(Outcome::Failed, format!("spawn_failed: {err:#}")),
    }
}

/// Resolves an omp session's journal: its bridge `sessionFile` when on disk, else its `sessionId`
/// through the history index (refreshed once per resolver, on first need).
pub(crate) struct Journals {
    hub: Arc<Hub>,
    refreshed: bool,
}

impl Journals {
    pub(crate) fn new(hub: Arc<Hub>) -> Journals {
        Journals {
            hub,
            refreshed: false,
        }
    }

    pub(crate) async fn find(
        &mut self,
        session_file: Option<&str>,
        session_id: Option<&str>,
    ) -> Option<PathBuf> {
        if let Some(file) = session_file
            .map(PathBuf::from)
            .filter(|f| f.is_absolute() && f.is_file())
        {
            return Some(file);
        }
        let session_id = session_id?.to_owned();
        let refresh = !std::mem::replace(&mut self.refreshed, true);
        let hub = self.hub.clone();
        tokio::task::spawn_blocking(move || {
            let mut state = hub.history.lock().unwrap_or_else(|e| e.into_inner());
            if refresh {
                state.index.refresh();
                state.refreshed = Some(Instant::now());
            }
            state.index.path_for_session_id(&session_id)
        })
        .await
        .ok()
        .flatten()
        .filter(|f| f.is_file())
    }
}

/// Scrollback for a reopened shell: the saved output (its leading partial line dropped when the
/// ring had wrapped, so it never starts mid-escape or mid-character), a terminal-mode reset, a
/// separator line, then `rows` line feeds and cursor-home. The feeds push the old output into
/// the emulator's scrollback and leave a blank viewport with the cursor at (1,1), where the new
/// ConPTY paints (the host answers its startup cursor query with (1,1)). Fits in `capacity`.
pub fn seed(saved: &[u8], truncated: bool, rows: u16, capacity: usize) -> Vec<u8> {
    let mut tail = Vec::with_capacity(RESET.len() + SEPARATOR.len() + usize::from(rows) + 16);
    tail.extend_from_slice(RESET);
    tail.extend_from_slice(SEPARATOR.as_bytes());
    tail.extend_from_slice(b"\x1b[999;1H");
    tail.resize(tail.len() + usize::from(rows), b'\n');
    tail.extend_from_slice(b"\x1b[H");
    let budget = capacity.saturating_sub(tail.len());
    let mut body = saved;
    let mut cut = truncated;
    if body.len() > budget {
        body = &body[body.len() - budget..];
        cut = true;
    }
    if cut {
        body = body
            .iter()
            .position(|&b| b == b'\n')
            .map_or(&[][..], |nl| &body[nl + 1..]);
    }
    let mut out = Vec::with_capacity(body.len() + tail.len());
    out.extend_from_slice(body);
    out.extend_from_slice(&tail);
    out
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use serde_json::json;

    use crate::config::Args;
    use crate::hub::{HostConfig, Secrets};
    use crate::settings::Settings;

    const DAY_MS: u64 = 24 * 60 * 60 * 1000;
    const NOW: u64 = 1_800_000_000_000;

    /// A fresh directory under %TEMP%, removed on drop (also used by `ws` tests).
    pub(crate) struct TempDir(pub(crate) PathBuf);

    impl TempDir {
        pub(crate) fn new(tag: &str) -> TempDir {
            static NEXT: AtomicUsize = AtomicUsize::new(0);
            let dir = std::env::temp_dir().join(format!(
                "omp-host-restore-{tag}-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            TempDir(dir)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn omp(pty_id: u32, cwd: &str) -> SavedOmp {
        SavedOmp {
            pty_id,
            cwd: cwd.into(),
            cols: 140,
            rows: 40,
            profile: "default".into(),
            instance_id: Some("a1b2c3d4e5f60789".into()),
            session_id: Some("sid-1".into()),
            session_file: Some(r"C:\nowhere\x.jsonl".into()),
            title: Some("Fix the tests".into()),
            busy: true,
            input_required: false,
        }
    }

    fn manifest(host_file: &Path, saved_at: u64) -> Manifest {
        Manifest {
            v: MANIFEST_VERSION,
            id: "report-id".into(),
            saved_at,
            host_file: host_file.display().to_string(),
            test_mode: true,
            commit: None,
            next_pty_id: 17,
            selected: Some("a1b2c3d4e5f60789".into()),
            idle: Some(IdleWait {
                waited_ms: 4200,
                timed_out: false,
            }),
            ptys: vec![
                SavedPty::Omp(omp(3, r"C:\j\proj")),
                SavedPty::Shell(SavedShell {
                    pty_id: 5,
                    cwd: r"C:\j\proj".into(),
                    cols: 120,
                    rows: 30,
                    scrollback: Some(scrollback_name(5)),
                    truncated: true,
                }),
            ],
        }
    }

    #[test]
    fn manifest_roundtrips_in_the_documented_shape() {
        let m = manifest(
            Path::new(r"C:\Users\u\AppData\Local\OmpDesktop\host.json"),
            NOW,
        );
        let value = serde_json::to_value(&m).unwrap();
        assert_eq!(value["v"], 1);
        assert_eq!(value["savedAt"], NOW);
        assert_eq!(value["nextPtyId"], 17);
        assert_eq!(value["idle"], json!({"waitedMs": 4200, "timedOut": false}));
        assert_eq!(
            value["ptys"][0],
            json!({"kind": "omp", "ptyId": 3, "cwd": r"C:\j\proj", "cols": 140, "rows": 40,
                   "profile": "default", "instanceId": "a1b2c3d4e5f60789", "sessionId": "sid-1",
                   "sessionFile": r"C:\nowhere\x.jsonl", "title": "Fix the tests",
                   "busy": true, "inputRequired": false})
        );
        assert_eq!(
            value["ptys"][1],
            json!({"kind": "shell", "ptyId": 5, "cwd": r"C:\j\proj", "cols": 120, "rows": 30,
                   "scrollback": "shell-5.bin", "truncated": true})
        );
        let back: Manifest = serde_json::from_value(value).unwrap();
        assert_eq!(back, m);
        let raw = serde_json::to_vec(&m).unwrap();
        assert_eq!(parse(&raw).unwrap(), m);
    }

    /// `write` then `take_from` with the given saving/consuming host files.
    fn save_and_take(
        tmp: &TempDir,
        m: &Manifest,
        host_file: &Path,
        test_mode: bool,
    ) -> Option<Taken> {
        let dir = tmp.0.join("restore");
        let scrollback = HashMap::from([(5, b"line one\r\nline two\r\n".to_vec())]);
        write(&dir, m, &scrollback).unwrap();
        assert!(dir.join("shell-5.bin").is_file());
        let taken = take_from(&dir, host_file, test_mode, NOW);
        assert!(!dir.exists(), "take always consumes the directory");
        taken
    }

    #[test]
    fn take_consumes_a_valid_manifest_once() {
        let tmp = TempDir::new("valid");
        let host_file = tmp.0.join("host.json");
        let m = manifest(&host_file, NOW - DAY_MS);
        let taken = save_and_take(&tmp, &m, &host_file, true).unwrap();
        assert_eq!(taken.manifest, m);
        assert_eq!(taken.scrollback[&5], b"line one\r\nline two\r\n");
        assert_eq!(taken.first_pty_id(), 17);
        // Already consumed.
        assert!(take_from(&tmp.0.join("restore"), &host_file, true, NOW).is_none());
        // The host file compares case-insensitively.
        let upper = PathBuf::from(host_file.display().to_string().to_uppercase());
        assert!(save_and_take(&tmp, &m, &upper, true).is_some());
    }

    /// The applier's backup: a consumed snapshot put back is taken again, complete.
    #[test]
    fn a_copied_snapshot_survives_its_consumption() {
        let tmp = TempDir::new("copy-saved");
        let host_file = tmp.0.join("host.json");
        let (dir, backup) = (
            tmp.0.join("restore"),
            tmp.0.join("updates").join("restore-backup"),
        );
        let m = manifest(&host_file, NOW - DAY_MS);
        write(&dir, &m, &HashMap::from([(5, b"scroll".to_vec())])).unwrap();
        std::fs::create_dir_all(&backup).unwrap();
        std::fs::write(backup.join("stale.bin"), b"old").unwrap();
        assert!(copy_saved(&dir, &backup).unwrap());
        assert!(
            !backup.join("stale.bin").exists(),
            "the copy replaces the old backup"
        );
        // The new host consumes the original, then a rollback puts the copy back.
        assert!(take_from(&dir, &host_file, true, NOW).is_some());
        assert!(copy_saved(&backup, &dir).unwrap());
        let again = take_from(&dir, &host_file, true, NOW).unwrap();
        assert_eq!(again.manifest, m);
        assert_eq!(again.scrollback[&5], b"scroll");
        // Nothing saved: no backup.
        assert!(!copy_saved(&dir, &backup).unwrap());
        assert!(!backup.exists());
    }

    #[test]
    fn take_discards_stale_or_foreign_manifests() {
        let tmp = TempDir::new("guards");
        let host_file = tmp.0.join("host.json");
        let ok = manifest(&host_file, NOW);
        let cases = [
            ("8 days old", NOW - 8 * DAY_MS, &host_file, true),
            (
                "10 min in the future",
                NOW + 10 * 60 * 1000,
                &host_file,
                true,
            ),
            (
                "other host file",
                NOW,
                &tmp.0.join("other").join("host.json"),
                true,
            ),
            (
                "real host consuming a test manifest",
                NOW,
                &host_file,
                false,
            ),
        ];
        for (why, saved_at, consumer, test_mode) in cases {
            let m = Manifest {
                saved_at,
                ..ok.clone()
            };
            assert!(
                save_and_take(&tmp, &m, consumer, test_mode).is_none(),
                "{why}"
            );
        }
        // Just inside the limits.
        let m = Manifest {
            saved_at: NOW - 7 * DAY_MS + 1000,
            ..ok.clone()
        };
        assert!(save_and_take(&tmp, &m, &host_file, true).is_some());
        let m = Manifest {
            saved_at: NOW + 60 * 1000,
            ..ok.clone()
        };
        assert!(save_and_take(&tmp, &m, &host_file, true).is_some());

        // Unknown version, malformed, and garbage manifests: discarded, directory removed.
        let dir = tmp.0.join("restore");
        let mut v2 = serde_json::to_value(&ok).unwrap();
        v2["v"] = json!(2);
        let mut missing = serde_json::to_value(&ok).unwrap();
        missing.as_object_mut().unwrap().remove("nextPtyId");
        for raw in [v2.to_string(), missing.to_string(), "not json".into()] {
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join(MANIFEST_FILE), raw).unwrap();
            assert!(take_from(&dir, &host_file, true, NOW).is_none());
            assert!(!dir.exists());
        }
    }

    #[test]
    fn take_cleans_up_an_uncommitted_save_and_bad_scrollback() {
        let tmp = TempDir::new("leftovers");
        let host_file = tmp.0.join("host.json");
        let dir = tmp.0.join("restore");
        // Interrupted save: scrollback written, manifest never.
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("shell-5.bin"), b"x").unwrap();
        assert!(take_from(&dir, &host_file, true, NOW).is_none());
        assert!(!dir.exists());

        // An oversized file and a name the save never writes get no scrollback.
        let mut m = manifest(&host_file, NOW);
        m.ptys.push(SavedPty::Shell(SavedShell {
            pty_id: 6,
            cwd: r"C:\j".into(),
            cols: 80,
            rows: 24,
            scrollback: Some(r"..\host.json".into()),
            truncated: false,
        }));
        write(&dir, &m, &HashMap::new()).unwrap();
        std::fs::write(
            dir.join("shell-5.bin"),
            vec![b'x'; SHELL_SCROLLBACK_BYTES + 1],
        )
        .unwrap();
        let taken = take_from(&dir, &host_file, true, NOW).unwrap();
        assert!(taken.scrollback.is_empty());
        assert_eq!(taken.manifest.ptys.len(), 3);
    }

    #[test]
    fn first_pty_id_is_above_every_saved_id() {
        let tmp = TempDir::new("first-id");
        let mut m = manifest(&tmp.0.join("host.json"), NOW);
        m.next_pty_id = 2;
        let taken = Taken {
            manifest: m,
            scrollback: HashMap::new(),
        };
        assert_eq!(taken.first_pty_id(), 6);
    }

    #[test]
    fn seed_puts_saved_output_and_separator_before_a_blank_viewport() {
        let s = seed(b"$ echo hi\r\nhi\r\n", false, 3, 1024);
        let sep = SEPARATOR.as_bytes();
        let at = |needle: &[u8]| s.windows(needle.len()).position(|w| w == needle).unwrap();
        assert!(s.starts_with(b"$ echo hi\r\nhi\r\n"));
        assert!(at(b"hi\r\n") < at(RESET));
        assert!(at(RESET) < at(sep));
        assert!(s.ends_with(b"\x1b[999;1H\n\n\n\x1b[H"));
        assert_eq!(
            at(sep) + sep.len(),
            s.len() - b"\x1b[999;1H\n\n\n\x1b[H".len()
        );
        // The separator follows the last output line: the cursor-homing resets (`CSI ?1049 l`
        // restores the saved cursor, `CSI r` homes it) sit between save and restore cursor.
        let (save, restore) = (at(b"\x1b7"), at(b"\x1b8"));
        assert!(at(RESET) == save && save < at(b"\x1b[?1049l") && at(b"\x1b[r") < restore);
        assert!(restore < at(sep) && !s[restore..at(sep)].contains(&b'H'));
        // Empty saved output still gets the reset, separator and blank viewport.
        assert!(seed(b"", false, 3, 1024).starts_with(RESET));
    }

    #[test]
    fn seed_drops_a_partial_first_line_and_fits_the_ring() {
        let s = seed(b"[1mid-escape\r\nwhole line\r\n", true, 2, 1024);
        assert!(s.starts_with(b"whole line\r\n"), "{s:?}");
        // Wrapped ring without any newline: nothing of it is safe to show.
        assert!(seed(b"no newline at all", true, 2, 1024).starts_with(RESET));
        // Larger than the ring: the oldest bytes go, then the partial line they leave.
        let saved = b"aaaa\nbbbb\ncccc\n".repeat(100);
        let tail_len = seed(b"", false, 2, 4096).len();
        let s = seed(&saved, false, 2, tail_len + 12);
        assert!(s.len() <= tail_len + 12);
        assert!(
            s.starts_with(b"bbbb\ncccc\n"),
            "{:?}",
            String::from_utf8_lossy(&s)
        );
    }

    // ── run (no PTY is spawned: every entry ends before a spawn) ──────────────────────────

    /// A test-mode hub (inside a runtime: the registry poller is spawned).
    pub(crate) fn test_hub(tmp: &TempDir, history_dir: PathBuf) -> Arc<Hub> {
        test_hub_with(tmp, history_dir, None)
    }

    /// [`test_hub`] running `relay` as its local Collab relay.
    pub(crate) fn test_hub_with(
        tmp: &TempDir,
        history_dir: PathBuf,
        relay: Option<omp_relay::Relay>,
    ) -> Arc<Hub> {
        let host_file = tmp.0.join("host.json");
        let args = Args {
            test_history_dirs: vec![history_dir],
            ..Args::default()
        };
        let cfg = HostConfig {
            paths: Paths {
                host_file: host_file.clone(),
                data_dir: tmp.0.clone(),
                test_mode: true,
            },
            args,
            // No real OMP stores: the history index sees only the test dir.
            base_config_root: tmp.0.join("omp-base"),
            overlay_resume: tmp.0.join("omp-overlay.yml"),
            overlay_new: tmp.0.join("omp-overlay-new.yml"),
        };
        let secrets = Secrets {
            token: "t".into(),
            bridge_pipe: "p".into(),
            bridge_secret: "s".into(),
            bridge_key: vec![1],
        };
        let registry = omp_registry::Registry::spawn(
            tmp.0.join("collab-hosts"),
            omp_registry::RegistryOptions::default(),
        );
        Hub::new(
            cfg,
            secrets,
            Settings::load(tmp.0.join("settings.json")),
            registry,
            None,
            relay,
        )
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn omp_entries_without_a_resumable_journal_are_skipped() {
        let tmp = TempDir::new("run");
        let hist = tmp.0.join("hist");
        let bucket = hist.join("-proj");
        std::fs::create_dir_all(&bucket).unwrap();
        let header = json!({"type": "session", "version": 3, "id": "sid-on-disk",
            "timestamp": "2026-01-01T00:00:00.000Z", "cwd": r"C:\gone"});
        let journal = bucket.join("j.jsonl");
        std::fs::write(&journal, format!("{header}\n")).unwrap();
        let hub = test_hub(&tmp, hist);

        let gone_cwd = tmp.0.join("deleted-cwd").display().to_string();
        let ptys = vec![
            // sessionFile missing and sessionId unknown: no journal (skipped, not started fresh).
            SavedPty::Omp(SavedOmp {
                session_id: Some("sid-never-written".into()),
                ..omp(3, &gone_cwd)
            }),
            // Nothing known at all (spawned seconds before the quit).
            SavedPty::Omp(SavedOmp {
                session_id: None,
                session_file: None,
                instance_id: Some("pty:4".into()),
                busy: false,
                input_required: true,
                ..omp(4, &gone_cwd)
            }),
            // Journal found by sessionId through the history index, but its cwd is gone.
            SavedPty::Omp(SavedOmp {
                session_id: Some("sid-on-disk".into()),
                ..omp(7, &gone_cwd)
            }),
            // Same journal again, by file: a duplicate.
            SavedPty::Omp(SavedOmp {
                session_id: None,
                session_file: Some(journal.display().to_string()),
                ..omp(9, &gone_cwd)
            }),
        ];
        let taken = Taken {
            manifest: Manifest {
                ptys,
                next_pty_id: 12,
                ..manifest(&hub.cfg.paths.host_file, NOW)
            },
            scrollback: HashMap::new(),
        };
        run(hub.clone(), taken).await;
        let RestorePhase::Done(Some(report)) = hub.restore.borrow().clone() else {
            panic!("restore did not finish with a report");
        };
        assert_eq!(report.id, "report-id");
        assert_eq!(report.first_pty_id, 12);
        assert_eq!(report.selected.as_deref(), Some("a1b2c3d4e5f60789"));
        let got: Vec<_> = report
            .entries
            .iter()
            .map(|e| (e.old_pty_id, e.outcome, e.reason.as_deref(), e.new_pty_id))
            .collect();
        assert_eq!(
            got,
            [
                (3, Outcome::Skipped, Some("no_journal"), None),
                (4, Outcome::Skipped, Some("no_journal"), None),
                (7, Outcome::Skipped, Some("cwd_missing"), None),
                (9, Outcome::Skipped, Some("duplicate_journal"), None),
            ]
        );
        // A skip without a journal names none, so the GUI drops the panel instead of keeping a
        // previous-transcript key for a file that does not exist.
        assert_eq!(report.entries[0].session_file, None);
        let journal = journal.display().to_string();
        assert_eq!(
            report.entries[2].session_file.as_deref(),
            Some(journal.as_str())
        );
        assert_eq!(
            report.entries[3].session_file.as_deref(),
            Some(journal.as_str())
        );
        assert!(report.entries[0].was_busy, "busy at save");
        assert!(report.entries[1].was_busy, "waiting for input at save");
        assert_eq!(report.entries[1].old_instance_id.as_deref(), Some("pty:4"));
        assert!(hub.ptys.records().is_empty(), "nothing was spawned");

        let wire = serde_json::to_value(&*report).unwrap();
        assert_eq!(wire["firstPtyId"], 12);
        assert_eq!(wire["entries"][0]["kind"], "omp");
        assert_eq!(wire["entries"][0]["outcome"], "skipped");
        assert_eq!(wire["entries"][0]["oldPtyId"], 3);
        assert_eq!(wire["entries"][0]["wasBusy"], true);
        assert!(wire["entries"][0]["newPtyId"].is_null());
        let _ = hub.shutdown.send(true);
    }

    #[test]
    fn outcomes_serialize_camel_case() {
        assert_eq!(
            serde_json::to_value(Outcome::AlreadyLive).unwrap(),
            "alreadyLive"
        );
        assert_eq!(serde_json::to_value(Outcome::Reopened).unwrap(), "reopened");
        let ack = RestoreAck {
            saved: true,
            omp: 2,
            shells: 1,
            error: None,
        };
        assert_eq!(
            serde_json::to_value(&ack).unwrap(),
            json!({"saved": true, "omp": 2, "shells": 1, "error": null})
        );
    }
}
