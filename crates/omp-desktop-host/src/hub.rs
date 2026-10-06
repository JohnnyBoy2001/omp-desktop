//! Shared host state: event fan-out, session merging, PTY lifecycle, toasts, activation.

use std::collections::HashMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use omp_history::{HistoryIndex, Store};
use omp_pty::{PtySpec, omp_tui_env};
use omp_registry::Registry;
use serde_json::{Value, json};
use tokio::sync::{Notify, broadcast, watch};

use crate::bridge::{BridgeRow, Bridges};
use crate::config::{Args, Paths, exe_ancestors, exe_dir, first_file, search_path};
use crate::ptys::{PtyHost, PtyInfo, PtyKind};
use crate::restore::RestorePhase;
use crate::sessions::{LiveSession, merge, retain_own, starting_instance_id};
use crate::settings::Settings;
use crate::toast::{ToastRequest, Toaster};
use crate::unread::{Unread, is_turn_end};

/// Secrets published in host.json. Never logged.
pub struct Secrets {
    pub token: String,
    pub bridge_pipe: String,
    pub bridge_secret: String,
    pub bridge_key: Vec<u8>,
}

pub struct HostConfig {
    pub paths: Paths,
    pub args: Args,
    pub base_config_root: PathBuf,
    pub overlay_resume: PathBuf,
    pub overlay_new: PathBuf,
}

/// Debounce window for `sessions.changed` (contract: ≤100 ms).
const SESSIONS_DEBOUNCE: Duration = Duration::from_millis(40);
/// Exited PTYs stay listed (scrollback attachable) this long unless killed earlier.
const EXITED_PTY_RETENTION: Duration = Duration::from_secs(300);
/// Same-session, same-category toasts within this window are collapsed.
const TOAST_COOLDOWN: Duration = Duration::from_secs(5);
/// The merger re-evaluates the live list at least this often (prunes long-absent unread marks).
const UNREAD_PRUNE_TICK: Duration = Duration::from_secs(60);
/// Retained output per shell PTY (also the cap on a restored shell's saved scrollback).
pub const SHELL_SCROLLBACK_BYTES: usize = 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ToastKind {
    Ask,
    Approval,
    Error,
    Completion,
}

#[derive(Default)]
struct ToastState {
    last: HashMap<(String, &'static str), Instant>,
    input_required: HashMap<String, bool>,
}

pub struct HistoryState {
    pub index: HistoryIndex,
    pub refreshed: Option<Instant>,
}

pub struct Hub {
    pub cfg: HostConfig,
    pub secrets: Secrets,
    pub settings: Settings,
    pub registry: Registry,
    pub bridges: Bridges,
    pub ptys: PtyHost,
    pub history: Mutex<HistoryState>,
    events: broadcast::Sender<Arc<str>>,
    sessions: RwLock<Arc<Vec<LiveSession>>>,
    sessions_json: Mutex<String>,
    pty_list_json: Mutex<String>,
    dirty: Notify,
    gui_clients: AtomicUsize,
    /// Open WebSocket connections (GUIs and activations) whose writer has not finished.
    ws_conns: AtomicUsize,
    /// Tray Quit: connected GUIs are told to exit with the host (`ui.quit`).
    quit_gui: AtomicBool,
    toaster: Option<Toaster>,
    toast_state: Mutex<ToastState>,
    pub unread: Unread,
    pub shutdown: watch::Sender<bool>,
    /// This run's startup restore (`host.restore` waits for `Done`).
    pub restore: watch::Sender<RestorePhase>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl Hub {
    pub fn new(
        cfg: HostConfig,
        secrets: Secrets,
        settings: Settings,
        registry: Registry,
        toaster: Option<Toaster>,
    ) -> Arc<Hub> {
        // Isolated test hosts also index their own throwaway session dirs. Rows carry profile
        // "default" (the profile they were launched under) so Resume never creates a profile.
        let extra: Vec<Store> = cfg
            .args
            .test_spawn_dir
            .iter()
            .chain(&cfg.args.test_history_dirs)
            .map(|dir| Store {
                profile: omp_history::DEFAULT_PROFILE.to_owned(),
                sessions_root: dir.clone(),
                agent_dir: cfg.base_config_root.join("agent"),
            })
            .collect();
        let index = HistoryIndex::new(cfg.base_config_root.clone()).with_extra_stores(extra);
        let unread = Unread::load(cfg.paths.data_dir.join("unread.json"));
        Arc::new(Hub {
            cfg,
            secrets,
            settings,
            registry,
            bridges: Bridges::default(),
            ptys: PtyHost::default(),
            history: Mutex::new(HistoryState {
                index,
                refreshed: None,
            }),
            events: broadcast::channel(1024).0,
            sessions: RwLock::new(Arc::new(Vec::new())),
            sessions_json: Mutex::new(String::new()),
            pty_list_json: Mutex::new(String::new()),
            dirty: Notify::new(),
            gui_clients: AtomicUsize::new(0),
            ws_conns: AtomicUsize::new(0),
            quit_gui: AtomicBool::new(false),
            toaster,
            toast_state: Mutex::default(),
            unread,
            shutdown: watch::channel(false).0,
            restore: watch::channel(RestorePhase::Pending).0,
        })
    }

    // ── events ────────────────────────────────────────────────────────────────────────────

    pub fn subscribe_events(&self) -> broadcast::Receiver<Arc<str>> {
        self.events.subscribe()
    }

    pub fn emit(&self, name: &str, payload: Value) {
        let frame = json!({"t": "evt", "e": name, "p": payload}).to_string();
        let _ = self.events.send(Arc::from(frame));
    }

    pub fn gui_connected(&self) -> bool {
        self.gui_clients.load(Ordering::Relaxed) > 0
    }

    pub fn gui_client_added(self: &Arc<Self>) {
        self.gui_clients.fetch_add(1, Ordering::Relaxed);
        // The first cold scan reads every session file head/tail; do it before the GUI asks.
        let hub = self.clone();
        tokio::task::spawn_blocking(move || {
            let mut state = hub.history.lock().unwrap_or_else(|e| e.into_inner());
            if state.refreshed.is_none() {
                state.index.refresh();
                state.refreshed = Some(Instant::now());
            }
        });
    }

    pub fn gui_client_removed(&self) {
        self.gui_clients.fetch_sub(1, Ordering::Relaxed);
    }

    /// RAII count of an open WebSocket connection; shutdown waits for these to flush and close.
    pub fn ws_conn_guard(self: &Arc<Self>) -> WsConnGuard {
        self.ws_conns.fetch_add(1, Ordering::AcqRel);
        WsConnGuard(self.clone())
    }

    pub fn ws_conns(&self) -> usize {
        self.ws_conns.load(Ordering::Acquire)
    }

    /// Tray Quit: quit the GUI too, else a visible GUI would relaunch the host it just lost.
    pub fn request_gui_quit(&self) {
        self.quit_gui.store(true, Ordering::Release);
    }

    pub fn gui_quit_requested(&self) -> bool {
        self.quit_gui.load(Ordering::Acquire)
    }

    // ── sessions ──────────────────────────────────────────────────────────────────────────

    pub fn mark_dirty(&self) {
        self.dirty.notify_one();
    }

    pub fn sessions(&self) -> Arc<Vec<LiveSession>> {
        self.sessions
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn session(&self, instance_id: &str) -> Option<LiveSession> {
        self.sessions()
            .iter()
            .find(|s| s.instance_id == instance_id)
            .cloned()
    }

    /// Debounced merger: registry changes, `mark_dirty` or the unread prune tick → recompute →
    /// `sessions.changed` (only when the list changed).
    pub async fn run_merger(self: Arc<Self>) {
        let mut reg = self.registry.subscribe();
        let mut shutdown = self.shutdown.subscribe();
        let mut prune = tokio::time::interval_at(
            tokio::time::Instant::now() + UNREAD_PRUNE_TICK,
            UNREAD_PRUNE_TICK,
        );
        self.recompute();
        loop {
            tokio::select! {
                changed = reg.changed() => if changed.is_err() { return },
                _ = self.dirty.notified() => {}
                _ = prune.tick() => {}
                _ = shutdown.changed() => return,
            }
            tokio::time::sleep(SESSIONS_DEBOUNCE).await;
            reg.borrow_and_update();
            self.recompute();
        }
    }

    /// Merge now instead of after the debounce (the startup restore publishes its PTYs).
    pub fn recompute_now(&self) {
        self.recompute();
    }

    fn recompute(&self) {
        let hosts = self.registry.hosts();
        let snapshots: Vec<_> = hosts.iter().map(|h| &h.snapshot).collect();
        let bridges = self.bridges.rows();
        let ptys = self.ptys.records();
        let mut live = merge(&snapshots, &bridges, &ptys);
        if self.cfg.args.test_only_own {
            retain_own(&mut live, &bridges);
        }
        self.unread.observe(&mut live, Instant::now());

        let json = serde_json::to_string(&live).unwrap_or_default();
        let changed = {
            let mut last = lock(&self.sessions_json);
            if *last == json {
                false
            } else {
                *last = json.clone();
                true
            }
        };
        if changed {
            self.toast_registry_edges(&live);
            *self.sessions.write().unwrap_or_else(|e| e.into_inner()) = Arc::new(live);
            let frame = format!(r#"{{"t":"evt","e":"sessions.changed","p":{{"live":{json}}}}}"#);
            let _ = self.events.send(Arc::from(frame));
            for s in self.sessions().iter() {
                if let Some(conn) = s.bridge_conn {
                    for event in self.bridges.take_unrouted(conn) {
                        self.emit(
                            "bridge.event",
                            json!({"instanceId": s.instance_id, "event": event}),
                        );
                    }
                }
            }
        }
        self.emit_pty_list_if_changed();
    }

    // ── PTYs ──────────────────────────────────────────────────────────────────────────────

    pub fn pty_infos(&self) -> Vec<PtyInfo> {
        let sessions = self.sessions();
        self.ptys
            .records()
            .into_iter()
            .map(|r| PtyInfo {
                instance_id: (r.kind == PtyKind::Omp)
                    .then(|| {
                        sessions
                            .iter()
                            .find(|s| s.pty_id == Some(r.pty_id))
                            .map(|s| s.instance_id.clone())
                    })
                    .flatten(),
                pty_id: r.pty_id,
                pid: r.pid,
                kind: r.kind,
                cwd: r.cwd,
                profile: r.profile,
                started_at: r.started_at,
                exited: r.exited,
                exit_code: r.exit_code,
            })
            .collect()
    }

    fn emit_pty_list_if_changed(&self) {
        let infos = self.pty_infos();
        let json = serde_json::to_string(&infos).unwrap_or_default();
        let mut last = lock(&self.pty_list_json);
        if *last != json {
            *last = json.clone();
            let frame = format!(r#"{{"t":"evt","e":"pty.list","p":{{"ptys":{json}}}}}"#);
            let _ = self.events.send(Arc::from(frame));
        }
    }

    pub fn omp_path(&self) -> Option<PathBuf> {
        self.cfg
            .args
            .omp
            .clone()
            .or_else(|| self.settings.path("ompPath"))
            .filter(|p| p.is_file())
            .or_else(|| {
                std::env::var_os("LOCALAPPDATA")
                    .map(|d| PathBuf::from(d).join("omp").join("omp.exe"))
                    .filter(|p| p.is_file())
            })
            .or_else(|| search_path("omp.exe"))
    }

    pub fn bridge_path(&self) -> Option<PathBuf> {
        const FILE: &str = "omp-desktop-bridge.ts";
        let explicit = self
            .cfg
            .args
            .bridge
            .clone()
            .or_else(|| self.settings.path("bridgePath"));
        let mut candidates: Vec<PathBuf> = explicit.into_iter().collect();
        if let Some(dir) = exe_dir() {
            candidates.push(dir.join(FILE));
            candidates.push(dir.join("bridge").join(FILE));
        }
        // Dev layout: <repo>\target\<profile>\omp-desktop-host.exe → <repo>\bridge\.
        candidates.extend(
            exe_ancestors()
                .into_iter()
                .map(|d| d.join("bridge").join(FILE)),
        );
        first_file(candidates)
    }

    pub fn spawn_omp(
        self: &Arc<Self>,
        cwd: &Path,
        profile: &str,
        resume: Option<&str>,
        size: Option<(u16, u16)>,
    ) -> Result<u32> {
        if !valid_profile(profile) {
            bail!("invalid profile name");
        }
        if !cwd.is_absolute() || !cwd.is_dir() {
            bail!("cwd must be an existing absolute directory");
        }
        let omp = self.omp_path().context("omp executable not found")?;
        let mut args: Vec<OsString> = vec![
            "launch".into(),
            "--profile".into(),
            profile.into(),
            "--cwd".into(),
            cwd.into(),
            "--config".into(),
            if resume.is_some() {
                self.cfg.overlay_resume.clone().into()
            } else {
                self.cfg.overlay_new.clone().into()
            },
        ];
        match self.bridge_path() {
            Some(bridge) => {
                args.push("-e".into());
                args.push(bridge.into());
            }
            None => tracing::warn!("bridge extension not found; launching omp without it"),
        }
        if let Some(r) = resume {
            let r = r.trim();
            if r.is_empty() {
                bail!("resume must name a session file or id");
            }
            args.push("--resume".into());
            args.push(r.into());
        }

        let tui = omp_tui_env();
        let mut env_remove = tui.remove;
        let test_dir = self.cfg.args.test_spawn_dir.clone();
        if test_dir.is_some() {
            // Throwaway session: nothing from the invoking agent/profile may leak in.
            env_remove.extend(std::env::vars_os().map(|(k, _)| k).filter(|k| {
                let k = k.to_string_lossy().to_ascii_uppercase();
                k.starts_with("OMP_") || k.starts_with("PI_")
            }));
        }
        // Markers of an enclosing agent session and per-launch storage relocation.
        for k in [
            "OMPCODE",
            "CLAUDECODE",
            "AGENT",
            "OMP_PROFILE",
            "PI_PROFILE",
            "PI_CODING_AGENT_SESSION_DIR",
        ] {
            env_remove.push(k.into());
        }
        let mut env = tui.set;
        env.push((
            crate::config::HOST_FILE_ENV.into(),
            self.cfg.paths.host_file.clone().into(),
        ));

        let mut spec = PtySpec::new(omp, cwd);
        if let Some((cols, rows)) = size {
            spec.cols = cols;
            spec.rows = rows;
        }
        spec.env = env;
        spec.env_remove = env_remove;
        spec.args = args;
        if let Some(dir) = &test_dir {
            // A resumed test session keeps writing into its own dir; resuming anything outside
            // the test dirs would modify a real session, so it is refused.
            let slot = match resume.map(Path::new) {
                Some(file) => {
                    let inside = std::iter::once(dir)
                        .chain(&self.cfg.args.test_history_dirs)
                        .any(|root| file.starts_with(root));
                    if !inside || !file.is_file() {
                        bail!("test host only resumes session files under its test dirs");
                    }
                    file.parent()
                        .context("resume file has no parent")?
                        .to_path_buf()
                }
                None => {
                    let slot = dir.join(format!("pty-{}", crate::ptys::now_ms()));
                    std::fs::create_dir_all(&slot)?;
                    slot
                }
            };
            spec.args.extend([
                OsString::from("--no-extensions"),
                "--no-skills".into(),
                "--thinking".into(),
                "off".into(),
                "--model".into(),
                self.cfg.args.test_model.clone().into(),
                "--session-dir".into(),
                slot.into(),
            ]);
        }
        let (pty_id, exit) = self
            .ptys
            .spawn(spec, PtyKind::Omp, Some(profile.to_owned()))?;
        tracing::info!(pty_id, profile, resume = resume.is_some(), "spawned omp");
        self.watch_exit(pty_id, exit);
        self.mark_dirty();
        Ok(pty_id)
    }

    /// A shell tab. `seed` is placed in its scrollback ahead of any output (restored terminal).
    pub fn spawn_shell(
        self: &Arc<Self>,
        cwd: &Path,
        size: Option<(u16, u16)>,
        seed: Vec<u8>,
    ) -> Result<u32> {
        if !cwd.is_absolute() || !cwd.is_dir() {
            bail!("cwd must be an existing absolute directory");
        }
        let shell = search_path("pwsh.exe")
            .or_else(|| search_path("powershell.exe"))
            .or_else(|| {
                std::env::var_os("SystemRoot").map(|r| {
                    PathBuf::from(r).join(r"System32\WindowsPowerShell\v1.0\powershell.exe")
                })
            })
            .context("no PowerShell found")?;
        let tui = omp_tui_env();
        let mut spec = PtySpec::new(shell, cwd);
        spec.args = vec!["-NoLogo".into()];
        spec.env = tui.set;
        spec.env_remove = tui.remove;
        spec.scrollback_bytes = SHELL_SCROLLBACK_BYTES;
        spec.scrollback_seed = seed;
        if let Some((cols, rows)) = size {
            spec.cols = cols;
            spec.rows = rows;
        }
        let (pty_id, exit) = self.ptys.spawn(spec, PtyKind::Shell, None)?;
        tracing::info!(pty_id, "spawned shell");
        self.watch_exit(pty_id, exit);
        self.mark_dirty();
        Ok(pty_id)
    }

    fn watch_exit(self: &Arc<Self>, pty_id: u32, mut exit: watch::Receiver<Option<Option<u32>>>) {
        let hub = self.clone();
        tokio::spawn(async move {
            let code = match exit.wait_for(Option::is_some).await {
                Ok(v) => v.flatten(),
                Err(_) => None,
            };
            let forget_now = hub.ptys.mark_exited(pty_id, code);
            tracing::info!(pty_id, ?code, "pty exited");
            hub.emit("pty.exit", json!({"ptyId": pty_id, "code": code}));
            if forget_now {
                hub.ptys.forget(pty_id);
            }
            hub.mark_dirty();
            if !forget_now {
                tokio::time::sleep(EXITED_PTY_RETENTION).await;
                if hub.ptys.get(pty_id).is_some_and(|r| r.exited) {
                    hub.ptys.forget(pty_id);
                    hub.mark_dirty();
                }
            }
        });
    }

    // ── bridge ────────────────────────────────────────────────────────────────────────────

    /// Row a bridge belongs to: registry row by pid+sessionId, else a starting row by pid.
    fn instance_for_bridge(&self, row: &BridgeRow) -> Option<String> {
        if let Some(h) = self
            .registry
            .hosts()
            .iter()
            .find(|h| h.snapshot.pid == row.pid && h.snapshot.session_id == row.session_id)
        {
            return Some(h.snapshot.instance_id.clone());
        }
        let registered = self
            .registry
            .hosts()
            .iter()
            .any(|h| h.snapshot.pid == row.pid);
        if registered {
            return None;
        }
        self.ptys
            .records()
            .iter()
            .find(|p| p.kind == PtyKind::Omp && !p.exited && p.pid == row.pid)
            .map(|p| starting_instance_id(p.pty_id))
    }

    pub fn bridge_state_changed(&self, row: &BridgeRow) {
        if let Some(instance_id) = self.instance_for_bridge(row) {
            self.emit(
                "bridge.state",
                json!({"instanceId": instance_id, "state": row.state}),
            );
        }
        self.mark_dirty();
    }

    pub fn bridge_event(&self, row: &BridgeRow, event: Value) {
        // Keyed by sessionId, so a turn that ends before the row is listed still counts.
        if is_turn_end(&event) && self.unread.turn_ended(&row.session_id, Instant::now()) {
            self.mark_dirty();
        }
        let Some(instance_id) = self.instance_for_bridge(row) else {
            // No row yet (bridge welcomed before registry publication): replay on join.
            self.bridges.queue_unrouted(row.conn, event);
            return;
        };
        let name = event.get("name").and_then(Value::as_str).unwrap_or("");
        let toast = match name {
            "ask" => Some((
                ToastKind::Ask,
                text_field(&event, "title").map_or_else(
                    || "Needs your input".to_owned(),
                    |t| format!("Needs input: {t}"),
                ),
            )),
            "approval" => Some((
                ToastKind::Approval,
                text_field(&event, "tool").map_or_else(
                    || "Approval needed".to_owned(),
                    |t| format!("Approval needed: {t}"),
                ),
            )),
            "prompt_error" => Some((
                ToastKind::Error,
                text_field(&event, "message")
                    .map_or_else(|| "Prompt failed".to_owned(), |m| format!("Error: {m}")),
            )),
            "agent_end" => {
                let error = event.get("error").filter(|e| !e.is_null());
                let failed = error.is_some()
                    || event.get("stopReason").and_then(Value::as_str) == Some("error");
                if failed {
                    let msg = error
                        .and_then(|e| {
                            e.as_str().map(str::to_owned).or_else(|| {
                                e.get("message").and_then(Value::as_str).map(str::to_owned)
                            })
                        })
                        .unwrap_or_else(|| "Turn ended with an error".into());
                    Some((ToastKind::Error, format!("Error: {msg}")))
                } else if event.get("willContinue").and_then(Value::as_bool) != Some(true) {
                    Some((ToastKind::Completion, "Finished".to_owned()))
                } else {
                    None
                }
            }
            _ => None,
        };
        self.emit(
            "bridge.event",
            json!({"instanceId": instance_id, "event": event}),
        );
        if let Some((kind, body)) = toast {
            self.toast(&instance_id, kind, body);
        }
    }

    // ── toasts ────────────────────────────────────────────────────────────────────────────

    fn toast_registry_edges(&self, live: &[LiveSession]) {
        let mut rising = Vec::new();
        {
            let mut st = lock(&self.toast_state);
            let mut next = HashMap::with_capacity(live.len());
            for s in live {
                let was = st
                    .input_required
                    .get(&s.instance_id)
                    .copied()
                    .unwrap_or(false);
                if s.input_required && !was {
                    rising.push(s.instance_id.clone());
                }
                next.insert(s.instance_id.clone(), s.input_required);
            }
            st.input_required = next;
        }
        for id in rising {
            self.toast_with(live, &id, ToastKind::Ask, "Needs your input".into());
        }
    }

    pub fn toast(&self, instance_id: &str, kind: ToastKind, body: String) {
        let live = self.sessions();
        self.toast_with(&live, instance_id, kind, body);
    }

    fn toast_with(&self, live: &[LiveSession], instance_id: &str, kind: ToastKind, body: String) {
        let Some(toaster) = &self.toaster else {
            return;
        };
        let prefs = self.settings.toasts();
        let enabled = match kind {
            ToastKind::Ask => prefs.ask,
            ToastKind::Approval => prefs.approval,
            ToastKind::Error => prefs.error,
            ToastKind::Completion => prefs.completion,
        };
        if !enabled {
            return;
        }
        let row = live.iter().find(|s| s.instance_id == instance_id);
        // An isolated test host must not toast for the user's real sessions: only sessions it
        // owns or whose bridge connected to it.
        if self.cfg.paths.test_mode
            && !row.is_some_and(|r| r.pty_id.is_some() || self.bridges.has_pid(r.pid))
        {
            return;
        }
        let category = match kind {
            ToastKind::Ask | ToastKind::Approval => "needs-input",
            ToastKind::Error => "error",
            ToastKind::Completion => "completion",
        };
        {
            let mut st = lock(&self.toast_state);
            let key = (instance_id.to_owned(), category);
            if st
                .last
                .get(&key)
                .is_some_and(|t| t.elapsed() < TOAST_COOLDOWN)
            {
                return;
            }
            st.last.retain(|_, t| t.elapsed() < TOAST_COOLDOWN);
            st.last.insert(key, Instant::now());
        }
        let title = row
            .and_then(|r| r.name.clone().filter(|n| !n.trim().is_empty()))
            .or_else(|| {
                row.and_then(|r| {
                    Path::new(&r.cwd)
                        .file_name()
                        .map(|f| f.to_string_lossy().into_owned())
                })
            })
            .unwrap_or_else(|| "OMP session".into());
        let mut launch = format!(
            "{}:open?instanceId={}",
            crate::integration::PROTOCOL,
            percent_encode(instance_id)
        );
        if self.cfg.paths.test_mode {
            launch.push_str("&hostFile=");
            launch.push_str(&percent_encode(
                &self.cfg.paths.host_file.display().to_string(),
            ));
        }
        toaster.show(ToastRequest {
            title,
            body: truncate_chars(&body, 200),
            launch,
            tag: instance_id.to_owned(),
            group: category.into(),
        });
    }

    // ── GUI activation ────────────────────────────────────────────────────────────────────

    /// Toast click / tray Open: tell a connected GUI, else launch the GUI exe.
    pub fn activate(&self, instance_id: Option<&str>) {
        if self.gui_connected() {
            match instance_id {
                Some(id) => self.emit("ui.openSession", json!({"instanceId": id})),
                None => self.emit("ui.show", json!({})),
            }
            return;
        }
        let Some(gui) = self.gui_path() else {
            tracing::warn!("OMP Desktop GUI executable not found");
            return;
        };
        let args: Vec<&str> = match instance_id {
            Some(id) => vec!["--open-session", id],
            None => Vec::new(),
        };
        match crate::win::spawn_detached(&gui, &args) {
            Ok(pid) => tracing::info!(pid, gui = %gui.display(), "launched GUI"),
            Err(err) => tracing::warn!(%err, gui = %gui.display(), "cannot launch GUI"),
        }
    }

    pub fn gui_path(&self) -> Option<PathBuf> {
        const EXE: &str = "omp-desktop.exe";
        let mut candidates: Vec<PathBuf> = self.settings.path("guiPath").into_iter().collect();
        if let Some(dir) = exe_dir() {
            candidates.push(dir.join(EXE));
        }
        for root in exe_ancestors() {
            for profile in ["debug", "release"] {
                candidates.push(root.join("target").join(profile).join(EXE));
                candidates.push(
                    root.join("app")
                        .join("src-tauri")
                        .join("target")
                        .join(profile)
                        .join(EXE),
                );
            }
        }
        first_file(candidates)
    }
}

pub struct WsConnGuard(Arc<Hub>);

impl Drop for WsConnGuard {
    fn drop(&mut self) {
        self.0.ws_conns.fetch_sub(1, Ordering::AcqRel);
    }
}

fn text_field(v: &Value, key: &str) -> Option<String> {
    v.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn truncate_chars(s: &str, max: usize) -> String {
    let mut out: String = s.chars().take(max).collect();
    if s.chars().count() > max {
        out.push('…');
    }
    out
}

/// OMP profile names: `default` or `[a-z0-9][a-z0-9._-]{0,63}` not ending with `.`.
pub fn valid_profile(p: &str) -> bool {
    let bytes = p.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 64
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes.iter().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-')
        })
        && !p.ends_with('.')
}

/// RFC 3986 unreserved characters pass through; everything else is %XX (UTF-8).
pub fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

pub fn percent_decode(s: &str) -> String {
    fn hex(b: u8) -> Option<u8> {
        (b as char).to_digit(16).map(|d| d as u8)
    }
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let decoded = (bytes[i] == b'%' && i + 2 < bytes.len())
            .then(|| Some((hex(bytes[i + 1])? << 4) | hex(bytes[i + 2])?))
            .flatten();
        match (decoded, bytes[i]) {
            (Some(v), _) => {
                out.push(v);
                i += 3;
            }
            (None, b'+') => {
                out.push(b' ');
                i += 1;
            }
            (None, b) => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profile_names() {
        for ok in ["default", "agency-full", "a", "p1.x_y-z"] {
            assert!(valid_profile(ok), "{ok}");
        }
        for bad in ["", "Agency", "-x", "x.", "a/b", "..", &"a".repeat(65)] {
            assert!(!valid_profile(bad), "{bad}");
        }
    }

    #[test]
    fn percent_roundtrip() {
        let s = r"C:\Users\x y\host.json&a=b";
        let enc = percent_encode(s);
        assert!(!enc.contains(['\\', ' ', '&', '=']));
        assert_eq!(percent_decode(&enc), s);
        assert_eq!(percent_decode("a%2"), "a%2");
        assert_eq!(percent_decode("%zz"), "%zz");
    }
}
