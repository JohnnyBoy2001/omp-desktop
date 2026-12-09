//! Shared host state: event fan-out, session merging, PTY lifecycle, toasts, activation.

use std::collections::{HashMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use omp_history::{HistoryIndex, Store};
use omp_pty::{PtySpec, find_omp, omp_command, omp_tui_env, powershell, search_path};
use omp_registry::Registry;
use serde_json::{Value, json};
use tokio::sync::{Notify, broadcast, watch};

use crate::bridge::{BridgeRow, Bridges};
use crate::config::{Args, Paths, exe_ancestors, exe_dir, first_file};
use crate::ptys::{PtyHost, PtyInfo, PtyKind};
use crate::restore::{Journals, RestorePhase};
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
/// `pty.moveToTerminal`: how long the bridge may take to answer `session.shutdown` (it answers
/// before ending the process), the session then to exit, and a killed one to report its exit.
const MOVE_SHUTDOWN_REPLY: Duration = Duration::from_secs(5);
const MOVE_SHUTDOWN_GRACE: Duration = Duration::from_secs(15);
const MOVE_KILL_GRACE: Duration = Duration::from_secs(5);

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
    /// GUI connections accepted since start (`host.info.guiConnects`; monotonic).
    gui_connects: AtomicU64,
    /// Open WebSocket connections (GUIs and activations) whose writer has not finished.
    ws_conns: AtomicUsize,
    /// Tray Quit: connected GUIs are told to exit with the host (`ui.quit`).
    quit_gui: AtomicBool,
    /// Upgrade detach: leave `omp-pty-holder-v1` and its live PTYs running on host shutdown.
    detach_on_shutdown: AtomicBool,
    toaster: Option<Toaster>,
    toast_state: Mutex<ToastState>,
    pub unread: Unread,
    pub shutdown: watch::Sender<bool>,
    /// This run's startup restore (`host.restore` waits for `Done`).
    pub restore: watch::Sender<RestorePhase>,
    /// PTYs a `pty.moveToTerminal` is moving (a second move of one is `busy`).
    moving: Mutex<HashSet<u32>>,
    /// Auth broker status and pre-launch start bookkeeping.
    pub broker: crate::broker::Broker,
    /// Latest usage-limit handoff status per omp process.
    handoffs: crate::handoff::Handoffs,
    /// The local Collab relay (`None`: disabled by settings, its port stayed taken, or a test hub).
    pub relay: Option<omp_relay::RelayHandle>,
    /// Held across a `settings.set` commit and its live side effects, so concurrent sets apply in
    /// commit order (the relay's upstream flag always matches the last saved settings).
    settings_commit: Mutex<()>,
    /// Pending `models.visibility` proposals (in memory; approval writes `modelVisibility`).
    pub visibility: crate::visibility::Proposals,
    /// Serializes `models.visibility.changed` snapshots with their sends, so the last event a GUI
    /// receives is never older than the last change.
    visibility_events: Mutex<()>,
    /// Per-PTY boot milestone tracker (spawn -> Collab registered -> relay connected -> bridge).
    pty_boot: Mutex<HashMap<u32, PtyBootState>>,
    /// Persistent per-skill / per-repo skill categorization cache (`skill-groups.json`).
    pub skills: crate::skills::SkillGroups,
}

struct PtyBootState {
    spawned_at: Instant,
    resume: bool,
    registered_ms: Option<u64>,
    relay_ms: Option<u64>,
    bridge_ms: Option<u64>,
}


fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl Hub {
    /// `relay`: a bound local Collab relay, spawned here on the host shutdown watch (needs a
    /// Tokio runtime).
    #[cfg(test)]
    pub fn new(
        cfg: HostConfig,
        secrets: Secrets,
        settings: Settings,
        registry: Registry,
        toaster: Option<Toaster>,
        relay: Option<omp_relay::Relay>,
    ) -> Arc<Hub> {
        Self::with_ptys(cfg, secrets, settings, registry, toaster, relay, PtyHost::default())
    }

    pub fn with_ptys(
        cfg: HostConfig,
        secrets: Secrets,
        settings: Settings,
        registry: Registry,
        toaster: Option<Toaster>,
        relay: Option<omp_relay::Relay>,
        ptys: PtyHost,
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
        let skills = crate::skills::SkillGroups::load(cfg.paths.data_dir.join("skill-groups.json"));
        let shutdown = watch::channel(false).0;
        let relay = relay.map(|r| r.spawn(shutdown.subscribe()));
        Arc::new(Hub {
            cfg,
            secrets,
            settings,
            registry,
            bridges: Bridges::default(),
            ptys,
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
            gui_connects: AtomicU64::new(0),
            ws_conns: AtomicUsize::new(0),
            quit_gui: AtomicBool::new(false),
            detach_on_shutdown: AtomicBool::new(false),
            toaster,
            toast_state: Mutex::default(),
            unread,
            shutdown,
            restore: watch::channel(RestorePhase::Pending).0,
            moving: Mutex::default(),
            broker: crate::broker::Broker::default(),
            handoffs: crate::handoff::Handoffs::default(),
            relay,
            settings_commit: Mutex::default(),
            visibility: crate::visibility::Proposals::default(),
            visibility_events: Mutex::default(),
            pty_boot: Mutex::default(),
            skills,
        })
    }

    pub fn request_detach_shutdown(&self) {
        self.detach_on_shutdown.store(true, Ordering::SeqCst);
    }

    pub fn is_detach_shutdown(&self) -> bool {
        self.detach_on_shutdown.load(Ordering::SeqCst)
    }

    /// Start exit-watcher tasks for PTYs re-adopted from `omp-pty-holder-v1` on startup.
    pub fn adopt_ptys(
        self: &Arc<Self>,
        live_exits: Vec<(u32, watch::Receiver<Option<Option<u32>>>)>,
    ) {
        for (pty_id, exit) in live_exits {
            self.watch_exit(pty_id, exit);
        }
        if !self.ptys.records().is_empty() {
            self.recompute_now();
        }
    }

    /// `settings.set`: saves `value`, then applies its live host-side effects under one lock:
    /// `localRelay.upstream` to the relay, and a broker wake (`authBrokerUrl`/`authBrokerMonitor`).
    /// `modelVisibility` is host-owned: the stored value replaces whatever `value` carries (only
    /// [`Hub::approve_visibility`] changes it), so this never changes the visibility policy.
    pub fn set_settings(&self, value: Value) -> Result<()> {
        let _commit = lock(&self.settings_commit);
        let value = crate::visibility::keep_stored(value, &self.settings.get());
        self.settings.set(value)?;
        if let Some(relay) = &self.relay {
            relay.set_upstream_enabled(self.settings.local_relay_upstream());
        }
        self.broker.wake();
        Ok(())
    }

    // ── model visibility ──────────────────────────────────────────────────────────────────

    /// The approved visibility policy, and why the stored one was ignored when it is invalid.
    pub fn visibility_policy(&self) -> (crate::visibility::Policy, Option<String>) {
        crate::visibility::stored(&self.settings.get())
    }

    /// `models.visibility.get` result and `models.visibility.changed` payload:
    /// `{policy, proposals, policyError?}`.
    pub fn visibility_state(&self) -> Value {
        let (policy, error) = self.visibility_policy();
        let mut state = json!({
            "policy": policy.to_value(),
            "proposals": self.visibility.wire(),
        });
        if let Some(error) = error {
            state["policyError"] = Value::String(error);
        }
        state
    }

    pub fn emit_visibility(&self) {
        let _order = lock(&self.visibility_events);
        self.emit("models.visibility.changed", self.visibility_state());
    }

    /// `models.visibility.approve`: writes the proposal's frozen policy as `modelVisibility`
    /// (other settings unchanged) and consumes the proposal, only while the approved policy is
    /// still the proposal's base. A stale proposal is consumed without writing. Emits
    /// `models.visibility.changed` unless nothing changed (unknown id, failed write).
    pub fn approve_visibility(&self, proposal_id: &str) -> Result<Value, ApproveError> {
        let commit = lock(&self.settings_commit);
        let proposal = self
            .visibility
            .get(proposal_id)
            .ok_or(ApproveError::NotFound)?;
        let mut settings = self.settings.get();
        let (current, _) = crate::visibility::stored(&settings);
        if current != proposal.base {
            self.visibility.remove(proposal_id);
            drop(commit);
            self.emit_visibility();
            return Err(ApproveError::Stale);
        }
        let policy = proposal.policy.to_value();
        if let Some(obj) = settings.as_object_mut() {
            obj.insert(crate::visibility::SETTINGS_KEY.to_owned(), policy.clone());
        }
        self.settings.set(settings).map_err(ApproveError::Save)?;
        self.visibility.remove(proposal_id);
        drop(commit);
        self.emit_visibility();
        Ok(policy)
    }

    /// `models.visibility.dismiss`: removes a pending proposal without any write. Takes the same
    /// commit lock as [`Hub::approve_visibility`], so a dismissal and an approval of one proposal
    /// are ordered: whichever runs second finds it gone (`false` / `NotFound`), and a dismissal
    /// that succeeded is never followed by that proposal's write. Emits after unlocking.
    pub fn dismiss_visibility(&self, proposal_id: &str) -> bool {
        let removed = {
            let _commit = lock(&self.settings_commit);
            self.visibility.remove(proposal_id)
        };
        if removed {
            self.emit_visibility();
        }
        removed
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
        self.gui_connects.fetch_add(1, Ordering::Relaxed);
        // Fresh broker status for the new GUI (the poller only probes while a GUI is connected).
        self.broker.wake();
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

    /// GUI connections accepted since this host started (activation clients excluded).
    pub fn gui_connects(&self) -> u64 {
        self.gui_connects.load(Ordering::Relaxed)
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
        let mut candidates = HashSet::with_capacity(snapshots.len() + bridges.len());
        for s in &snapshots {
            candidates.insert(s.pid);
        }
        for b in &bridges {
            candidates.insert(b.pid);
        }
        self.ptys.find_omp_pids_in(&candidates);
        let ptys = self.ptys.records();
        let mut live = merge(&snapshots, &bridges, &ptys);
        if self.cfg.args.test_only_own {
            retain_own(&mut live, &bridges);
        }
        self.handoffs.apply(&mut live);
        let finished = self.unread.observe(&mut live, Instant::now());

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
            self.observe_pty_boot(&live, &ptys);
            self.toast_registry_edges(&live);
            let live = Arc::new(live);
            *self.sessions.write().unwrap_or_else(|e| e.into_inner()) = live.clone();
            let frame = format!(r#"{{"t":"evt","e":"sessions.changed","p":{{"live":{json}}}}}"#);
            let _ = self.events.send(Arc::from(frame));
            for s in live.iter() {
                if let Some(conn) = s.bridge_conn {
                    for event in self.bridges.take_unrouted(conn) {
                        let toast = bridge_event_toast(&event);
                        self.emit(
                            "bridge.event",
                            json!({"instanceId": s.instance_id, "event": event}),
                        );
                        if let Some((kind, body)) = toast {
                            self.toast_with(&live, &s.instance_id, kind, body);
                        }
                    }
                }
            }
        }
        // Unbridged sessions have no `agent_end`: their registry busy edge is the turn end.
        for instance_id in finished {
            self.toast(&instance_id, ToastKind::Completion, FINISHED.into());
        }
        self.emit_pty_list_if_changed();
    }

    /// Logs one `session.ready` timing line per host-spawned omp PTY once it reaches registry +
    /// relay + bridge (or exits before completing), measuring boot latency from `spawn_omp`.
    fn observe_pty_boot(&self, live: &[LiveSession], ptys: &[crate::ptys::PtyRecord]) {
        let mut boot = lock(&self.pty_boot);
        if boot.is_empty() {
            return;
        }
        let mut done = Vec::new();
        for (&pty_id, st) in boot.iter_mut() {
            let elapsed = u64::try_from(st.spawned_at.elapsed().as_millis()).unwrap_or(u64::MAX);
            if let Some(row) = live.iter().find(|s| s.pty_id == Some(pty_id)) {
                if !row.instance_id.starts_with("pty:") && st.registered_ms.is_none() {
                    st.registered_ms = Some(elapsed);
                }
                if row.relay_connected && st.relay_ms.is_none() {
                    st.relay_ms = Some(elapsed);
                }
                if row.bridge.is_some() && st.bridge_ms.is_none() {
                    st.bridge_ms = Some(elapsed);
                }
                if st.registered_ms.is_some() && st.relay_ms.is_some() && st.bridge_ms.is_some() {
                    tracing::info!(
                        pty_id,
                        instance_id = %row.instance_id,
                        resume = st.resume,
                        registered_ms = st.registered_ms,
                        relay_ms = st.relay_ms,
                        bridge_ms = st.bridge_ms,
                        "session.ready"
                    );
                    done.push(pty_id);
                }
            } else if ptys.iter().find(|r| r.pty_id == pty_id).is_none_or(|r| r.exited) {
                tracing::info!(
                    pty_id,
                    resume = st.resume,
                    registered_ms = st.registered_ms,
                    relay_ms = st.relay_ms,
                    bridge_ms = st.bridge_ms,
                    exited_ms = elapsed,
                    "session.ready.exited"
                );
                done.push(pty_id);
            }
        }
        for pty_id in done {
            boot.remove(&pty_id);
        }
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
                program: r.program,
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

    /// `--omp`, else the `ompPath` setting, else [`find_omp`]'s defaults. May be a launcher
    /// script, which [`omp_command`] runs.
    pub fn omp_path(&self) -> Option<PathBuf> {
        find_omp(
            self.cfg
                .args
                .omp
                .clone()
                .or_else(|| self.settings.path("ompPath")),
        )
    }

    /// Shell for new terminal tabs: the `terminalShell` setting, else PowerShell.
    pub fn shell_path(&self) -> Result<PathBuf> {
        let setting = self
            .settings
            .get()
            .get("terminalShell")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        match setting {
            Some(setting) => resolve_shell(&setting),
            None => powershell().context("no PowerShell found"),
        }
    }

    pub fn bridge_path(&self) -> Option<PathBuf> {
        let explicit = self
            .cfg
            .args
            .bridge
            .clone()
            .or_else(|| self.settings.path("bridgePath"));
        let mut candidates: Vec<PathBuf> = explicit.into_iter().collect();
        if let Some(dir) = exe_dir() {
            candidates.push(dir.join(BRIDGE_FILE));
            candidates.push(dir.join("bridge").join(BRIDGE_FILE));
        }
        // Dev layout: <repo>\target\<profile>\omp-desktop-host.exe → <repo>\bridge\.
        candidates.extend(
            exe_ancestors()
                .into_iter()
                .map(|d| d.join("bridge").join(BRIDGE_FILE)),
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
        let omp = self.omp_path().context("omp executable not found")?;
        let open = resume.map_or(OmpOpen::New, OmpOpen::Resume);
        let args = launch_args(&self.cfg, self.bridge_path(), cwd, profile, open)?;
        let command = omp_command(&omp, args)?;

        let tui = omp_tui_env();
        let mut env_remove = tui.remove;
        env_remove.extend(omp_env_remove(&self.cfg));
        let mut env = tui.set;
        env.push((
            crate::config::HOST_FILE_ENV.into(),
            self.cfg.paths.host_file.clone().into(),
        ));
        env.extend(command.env);
        let mut spec = PtySpec::new(command.program, cwd);
        if let Some((cols, rows)) = size {
            spec.cols = cols;
            spec.rows = rows;
        }
        spec.env = env;
        spec.env_remove = env_remove;
        spec.args = command.args;
        let (pty_id, exit) = self
            .ptys
            .spawn(spec, PtyKind::Omp, Some(profile.to_owned()))?;
        tracing::info!(pty_id, profile, resume = resume.is_some(), "spawned omp");
        lock(&self.pty_boot).insert(
            pty_id,
            PtyBootState {
                spawned_at: Instant::now(),
                resume: resume.is_some(),
                registered_ms: None,
                relay_ms: None,
                bridge_ms: None,
            },
        );
        self.watch_exit(pty_id, exit);
        self.mark_dirty();
        Ok(pty_id)
    }

    /// `pty.spawnOmp` during a Full update: the same omp launch as [`Self::spawn_omp`], but in a
    /// new console window outside every host job (like `pty.moveToTerminal`), so it outlives the
    /// host restart that ends the update. Returns the launched program's pid; its bridge lists it
    /// as a terminal session.
    pub fn spawn_omp_external(
        &self,
        cwd: &Path,
        profile: &str,
        resume: Option<&str>,
    ) -> Result<u32> {
        let omp = self.omp_path().context("omp executable not found")?;
        let open = resume.map_or(OmpOpen::New, OmpOpen::Resume);
        let args = launch_args(&self.cfg, self.bridge_path(), cwd, profile, open)?;
        let command = omp_command(&omp, args)?;
        let env = console_env(&self.cfg, command.env);
        let pid = crate::win::spawn_console(&command.program, &command.args, cwd, &env)?;
        tracing::info!(
            pid,
            profile,
            resume = resume.is_some(),
            "full update in progress: launched omp in a terminal"
        );
        Ok(pid)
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
        let shell = self.shell_path()?;
        let tui = omp_tui_env();
        let is_powershell = shell
            .file_stem()
            .and_then(|s| s.to_str())
            .is_some_and(|s| ["pwsh", "powershell"].contains(&s.to_ascii_lowercase().as_str()));
        let mut spec = PtySpec::new(shell, cwd);
        if is_powershell {
            spec.args = vec!["-NoLogo".into()];
        }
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
            let exited = hub.ptys.mark_exited(pty_id, code);
            tracing::info!(pty_id, ?code, unexpected = exited.unexpected, "pty exited");
            hub.emit("pty.exit", json!({"ptyId": pty_id, "code": code}));
            // Host shutdown also marks every PTY expected; the flag covers exits racing it.
            if exited.unexpected && !*hub.shutdown.borrow() {
                hub.toast_exit(pty_id, code);
            }
            if exited.forget {
                hub.ptys.forget(pty_id);
            }
            hub.mark_dirty();
            if !exited.forget {
                tokio::time::sleep(EXITED_PTY_RETENTION).await;
                if hub.ptys.get(pty_id).is_some_and(|r| r.exited) {
                    hub.ptys.forget(pty_id);
                    hub.mark_dirty();
                }
            }
        });
    }

    // ── move to terminal ──────────────────────────────────────────────────────────────────

    /// `pty.moveToTerminal`: end a host-owned omp session and reopen its journal with the same
    /// omp, profile, cwd and bridge in a new console window outside every host job, so it
    /// outlives the host; its bridge reconnects and it is listed again as a terminal session.
    /// The old PTY is closed like `pty.kill`. Nothing is stopped unless the relaunch can be built.
    pub async fn move_to_terminal(self: &Arc<Self>, pty_id: u32) -> Result<Moved, MoveError> {
        let _moving = self.begin_move(pty_id)?;
        let rec = self
            .ptys
            .get(pty_id)
            .filter(|r| r.kind == PtyKind::Omp && !r.exited)
            .ok_or_else(|| MoveError::new("not_found", format!("no running omp PTY {pty_id}")))?;
        let row = self
            .sessions()
            .iter()
            .find(|s| s.pty_id == Some(pty_id))
            .cloned();
        let bridge_str = |key: &str| {
            row.as_ref()
                .and_then(|r| r.bridge.as_ref())
                .and_then(|b| b.get(key))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        };
        // Bridge cwd, else registry cwd, else the spawn cwd (`launch_args` checks the last).
        let cwd = [bridge_str("cwd"), row.as_ref().map(|r| r.cwd.clone())]
            .into_iter()
            .flatten()
            .map(PathBuf::from)
            .find(|p| p.is_absolute() && p.is_dir())
            .unwrap_or_else(|| PathBuf::from(&rec.cwd));
        let profile = rec
            .profile
            .clone()
            .unwrap_or_else(|| omp_history::DEFAULT_PROFILE.to_owned());
        let session_id = row
            .as_ref()
            .and_then(|r| r.session_id.clone())
            .or_else(|| bridge_str("sessionId"));
        let journal = Journals::new(self.clone())
            .find(bridge_str("sessionFile").as_deref(), session_id.as_deref())
            .await
            .ok_or_else(|| {
                MoveError::new(
                    "no_journal",
                    "the session has no journal on disk yet; it keeps running here",
                )
            })?
            .display()
            .to_string();
        let not_moved = |e: anyhow::Error| {
            MoveError::new(
                "spawn_failed",
                format!("{e:#}; the session keeps running here"),
            )
        };
        let omp = self
            .omp_path()
            .context("omp executable not found")
            .map_err(not_moved)?;
        // A busy session is restored (its turn continues), any other resumed. omp's `--restore`
        // only continues a turn its last process left without a normal exit, but the bridge's
        // `session.shutdown` aborts the turn and omp then records one, so a busy session is
        // killed instead. An idle one shuts down gracefully; a turn it started after its last
        // state push is aborted by that shutdown and so has nothing left to continue.
        let restore = row.as_ref().and_then(|r| r.busy).unwrap_or(false);
        let open = if restore {
            OmpOpen::Restore(&journal)
        } else {
            OmpOpen::Resume(&journal)
        };
        let command = launch_args(&self.cfg, self.bridge_path(), &cwd, &profile, open)
            .and_then(|args| omp_command(&omp, args))
            .map_err(not_moved)?;
        // The new process signs in through the profile's auth broker, if it uses one.
        crate::broker::before_launch(self, &profile).await;

        let mut exit = self
            .ptys
            .exit_watch(pty_id)
            .map_err(|e| MoveError::new("not_found", e.to_string()))?;
        let mut stopped = false;
        // Ending it here is this move's doing, not a crash.
        self.ptys.expect_exit(pty_id);
        if let Some(conn) = row
            .as_ref()
            .and_then(|r| r.bridge_conn)
            .filter(|_| !restore)
        {
            match self
                .bridges
                .call(conn, "session.shutdown", json!({}), MOVE_SHUTDOWN_REPLY)
                .await
            {
                Ok(_) => stopped = exited_within(&mut exit, MOVE_SHUTDOWN_GRACE).await,
                Err(err) => tracing::warn!(
                    pty_id,
                    code = %err.code,
                    message = %err.message,
                    "move: session.shutdown failed; killing the session"
                ),
            }
        }
        // Closed like `pty.kill`: forgotten once its exit is published, killed if still running.
        let _ = self.ptys.kill(pty_id);
        if !stopped && !exited_within(&mut exit, MOVE_KILL_GRACE).await {
            self.mark_dirty();
            return Err(MoveError::new(
                "stop_failed",
                "the session did not exit, so it was not moved",
            ));
        }
        self.mark_dirty();

        let env = console_env(&self.cfg, command.env);
        let pid = crate::win::spawn_console(&command.program, &command.args, &cwd, &env).map_err(
            |e| {
                MoveError::new(
                    "launch_failed",
                    format!(
                        "the session was stopped but could not be opened in a terminal ({e:#}); \
                         resume it from History"
                    ),
                )
            },
        )?;
        tracing::info!(pty_id, pid, restore, "moved omp session to a terminal");
        Ok(Moved { pid, restore })
    }

    fn begin_move(&self, pty_id: u32) -> Result<MoveGuard<'_>, MoveError> {
        if !lock(&self.moving).insert(pty_id) {
            return Err(MoveError::new(
                "busy",
                "this session is already being moved to a terminal",
            ));
        }
        Ok(MoveGuard { hub: self, pty_id })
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
        // A launcher-started omp joins its PTY once its bridge or registry row is seen.
        if self.ptys.find_omp_pids(|pid| {
            pid == row.pid
                || self.bridges.has_pid(pid)
                || self.registry.hosts().iter().any(|h| h.snapshot.pid == pid)
        }) {
            self.mark_dirty();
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
        if event.get("name").and_then(Value::as_str) == Some("handoff") {
            self.bridge_handoff(row, event.get("status").unwrap_or(&Value::Null));
            return;
        }
        let Some(instance_id) = self.instance_for_bridge(row) else {
            // No row yet (bridge welcomed before registry publication): replayed, and toasted,
            // when the row joins (`recompute`).
            self.bridges.queue_unrouted(row.conn, event);
            return;
        };
        let toast = bridge_event_toast(&event);
        self.emit(
            "bridge.event",
            json!({"instanceId": instance_id, "event": event}),
        );
        if let Some((kind, body)) = toast {
            self.toast(&instance_id, kind, body);
        }
    }

    /// `handoff` bridge event: keep it per pid (survives the handoff's in-process session switch and reaches a GUI
    /// connecting later through `LiveSession.handoff`), push `handoff.status`, toast outcomes.
    fn bridge_handoff(&self, row: &BridgeRow, status: &Value) {
        if !self.handoffs.record(row.pid, status) {
            return;
        }
        self.mark_dirty();
        let Some(instance_id) = self.instance_for_bridge(row) else {
            // Not listed yet: the row carries it once it is.
            return;
        };
        self.emit(
            "handoff.status",
            json!({"instanceId": instance_id, "pid": row.pid, "status": status}),
        );
        if let Some((kind, body)) = crate::handoff::toast_for(status, crate::ptys::now_ms()) {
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
        let row = live.iter().find(|s| s.instance_id == instance_id);
        // An isolated test host must not toast for the user's real sessions: only sessions it
        // owns or whose bridge connected to it.
        if self.cfg.paths.test_mode
            && !row.is_some_and(|r| r.pty_id.is_some() || self.bridges.has_pid(r.pid))
        {
            return;
        }
        let title = toast_title(
            row.and_then(|r| r.name.as_deref()),
            row.map(|r| r.cwd.as_str()),
        );
        self.show_toast(instance_id, title, kind, body);
    }

    /// A host-owned omp PTY exited on its own with a failure code. Its row (still the listed one:
    /// the merger has not run since) names the toast; clicking it later finds no such session,
    /// so activation just shows the GUI ([`resolve_activation`]).
    fn toast_exit(&self, pty_id: u32, code: Option<u32>) {
        let live = self.sessions();
        let row = live.iter().find(|s| s.pty_id == Some(pty_id));
        let cwd = self.ptys.get(pty_id).map(|r| r.cwd);
        let instance_id =
            row.map_or_else(|| starting_instance_id(pty_id), |r| r.instance_id.clone());
        let title = toast_title(
            row.and_then(|r| r.name.as_deref()),
            row.map(|r| r.cwd.as_str()).or(cwd.as_deref()),
        );
        self.show_toast(&instance_id, title, ToastKind::Error, exit_toast_body(code));
    }

    /// Category preference, viewed suppression (Completion only), per-category cooldown, show.
    fn show_toast(&self, instance_id: &str, title: String, kind: ToastKind, body: String) {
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
        // The user already sees a session they are looking at finish; questions and failures
        // still toast.
        if kind == ToastKind::Completion && self.unread.viewing(instance_id) {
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

    /// Toast click / tray Open / a skill's visibility proposal: tell a connected GUI, else launch
    /// the GUI exe ([`Hub::activation_gui`]). A session that is no longer listed (it exited) only
    /// shows the GUI.
    pub fn activate(&self, instance_id: Option<&str>) {
        let target = instance_id.and_then(|id| resolve_activation(&self.sessions(), id));
        let resolved = target.as_deref();
        let gui_connected = self.gui_connected();
        tracing::info!(
            requested = instance_id.unwrap_or(""),
            resolved = resolved.unwrap_or(""),
            gui_connected,
            "GUI activation requested"
        );
        if gui_connected {
            match resolved {
                Some(id) => self.emit("ui.openSession", json!({"instanceId": id})),
                None => self.emit("ui.show", json!({})),
            }
            return;
        }
        let instance_id = resolved;
        let Some(gui) = self.activation_gui() else {
            tracing::warn!(
                test_host = self.cfg.paths.test_mode,
                "no OMP Desktop GUI executable to launch"
            );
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

    /// The GUI exe [`Hub::activate`] may launch: [`Hub::gui_path`]; on an isolated test host only
    /// its own `guiPath` setting naming an existing file, never the installed or a dev GUI (which
    /// would join the user's real host).
    fn activation_gui(&self) -> Option<PathBuf> {
        if self.cfg.paths.test_mode {
            self.settings.path("guiPath").filter(|p| p.is_file())
        } else {
            self.gui_path()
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

/// `models.visibility.approve` failure.
#[derive(Debug)]
pub enum ApproveError {
    /// No pending proposal with that id (approved, dismissed, stale, or the host restarted).
    NotFound,
    /// The approved policy changed after the proposal was made; it was discarded unapplied.
    Stale,
    /// Writing settings.json failed; the proposal stays pending.
    Save(anyhow::Error),
}

/// `pty.moveToTerminal` result.
#[derive(Debug)]
pub struct Moved {
    pub pid: u32,
    /// Opened with `--restore` (the interrupted turn continues) rather than `--resume`.
    pub restore: bool,
}

/// `pty.moveToTerminal` failure: its WebSocket error code and message.
#[derive(Debug)]
pub struct MoveError {
    pub code: &'static str,
    pub message: String,
}

impl MoveError {
    fn new(code: &'static str, message: impl Into<String>) -> MoveError {
        MoveError {
            code,
            message: message.into(),
        }
    }
}

/// Marks a PTY as being moved until dropped.
struct MoveGuard<'a> {
    hub: &'a Hub,
    pty_id: u32,
}

impl Drop for MoveGuard<'_> {
    fn drop(&mut self) {
        lock(&self.hub.moving).remove(&self.pty_id);
    }
}

/// Whether the PTY's exit is published within `limit` (a closed watch: the PTY is gone).
async fn exited_within(exit: &mut watch::Receiver<Option<Option<u32>>>, limit: Duration) -> bool {
    tokio::time::timeout(limit, exit.wait_for(Option::is_some))
        .await
        .is_ok()
}

/// File name of the bridge extension (`bridge_path` candidates).
const BRIDGE_FILE: &str = "omp-desktop-bridge.ts";
/// The product skill the bridge directory ships (`skills/<name>/SKILL.md`).
const BRIDGE_SKILL: &str = "omp-desktop-models";

/// The `-e` target for the bridge: the bridge's directory when it is the shipped
/// `omp-desktop-bridge.ts` beside its `package.json` and the Desktop model skill (omp then loads
/// the bridge through the package manifest and the skill from `skills/`), else the file itself
/// (a custom bridge, or a layout without the skill).
fn bridge_extension(bridge: PathBuf) -> PathBuf {
    let package_dir = bridge
        .parent()
        .filter(|dir| {
            bridge.file_name() == Some(OsStr::new(BRIDGE_FILE))
                && dir.join("package.json").is_file()
                && dir
                    .join("skills")
                    .join(BRIDGE_SKILL)
                    .join("SKILL.md")
                    .is_file()
        })
        .map(Path::to_path_buf);
    package_dir.unwrap_or(bridge)
}

/// How a launched omp opens its session.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OmpOpen<'a> {
    New,
    /// `--resume <session file or id>`.
    Resume(&'a str),
    /// `--restore <session file>`: resume and continue the turn the previous process was in.
    Restore(&'a str),
}

/// `omp` argv shared by PTY spawns and terminal launches: profile, cwd, overlay config, bridge
/// extension, the session to open and, on a test host, the throwaway-session flags.
fn launch_args(
    cfg: &HostConfig,
    bridge: Option<PathBuf>,
    cwd: &Path,
    profile: &str,
    open: OmpOpen<'_>,
) -> Result<Vec<OsString>> {
    if !valid_profile(profile) {
        bail!("invalid profile name");
    }
    if !cwd.is_absolute() || !cwd.is_dir() {
        bail!("cwd must be an existing absolute directory");
    }
    let session = match open {
        OmpOpen::New => None,
        OmpOpen::Resume(s) => Some(("--resume", s.trim())),
        OmpOpen::Restore(s) => Some(("--restore", s.trim())),
    };
    if session.is_some_and(|(_, s)| s.is_empty()) {
        bail!("resume must name a session file or id");
    }
    let mut args: Vec<OsString> = vec![
        "launch".into(),
        "--profile".into(),
        profile.into(),
        "--cwd".into(),
        cwd.into(),
        "--config".into(),
        if session.is_some() {
            cfg.overlay_resume.clone().into()
        } else {
            cfg.overlay_new.clone().into()
        },
    ];
    match bridge {
        Some(bridge) => {
            args.push("-e".into());
            args.push(bridge_extension(bridge).into());
        }
        None => tracing::warn!("bridge extension not found; launching omp without it"),
    }
    if let Some((flag, target)) = session {
        args.push(flag.into());
        args.push(target.into());
    }
    if let Some(dir) = &cfg.args.test_spawn_dir {
        // A resumed test session keeps writing into its own dir; resuming anything outside
        // the test dirs would modify a real session, so it is refused.
        let slot = match session.map(|(_, target)| Path::new(target)) {
            Some(file) => {
                let inside = std::iter::once(dir)
                    .chain(&cfg.args.test_history_dirs)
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
        args.extend([
            OsString::from("--no-extensions"),
            "--no-skills".into(),
            "--thinking".into(),
            "off".into(),
            "--model".into(),
            cfg.args.test_model.clone().into(),
            "--session-dir".into(),
            slot.into(),
        ]);
    }
    Ok(args)
}

/// Variables an omp launch (sessions and `usage.accounts`' `omp usage`) must not inherit:
/// markers of an enclosing agent session, per-launch storage relocation and, on a test host,
/// every `OMP_*`/`PI_*`.
pub fn omp_env_remove(cfg: &HostConfig) -> Vec<OsString> {
    let mut remove: Vec<OsString> = Vec::new();
    if cfg.args.test_spawn_dir.is_some() {
        // Throwaway session: nothing from the invoking agent/profile may leak in.
        remove.extend(std::env::vars_os().map(|(k, _)| k).filter(|k| {
            let k = k.to_string_lossy().to_ascii_uppercase();
            k.starts_with("OMP_") || k.starts_with("PI_")
        }));
    }
    remove.extend(
        [
            "OMPCODE",
            "CLAUDECODE",
            "AGENT",
            "OMP_PROFILE",
            "PI_PROFILE",
            "PI_CODING_AGENT_SESSION_DIR",
        ]
        .map(OsString::from),
    );
    remove
}

/// Full environment of a terminal launch: this process's minus `omp_env_remove`, plus the host
/// file its bridge connects through and the launcher's `launch` variables. No `omp_tui_env`: a
/// real terminal identifies itself.
fn console_env(cfg: &HostConfig, launch: Vec<(OsString, OsString)>) -> Vec<(OsString, OsString)> {
    let host_file = OsString::from(crate::config::HOST_FILE_ENV);
    let mut remove = omp_env_remove(cfg);
    remove.push(host_file.clone());
    remove.extend(launch.iter().map(|(k, _)| k.clone()));
    let mut env: Vec<(OsString, OsString)> = std::env::vars_os()
        .filter(|(k, _)| !remove.iter().any(|r| r.eq_ignore_ascii_case(k)))
        .collect();
    env.push((host_file, cfg.paths.host_file.clone().into()));
    env.extend(launch);
    env
}

/// `terminalShell`: an absolute path to an existing file, or a program name on PATH (`.exe`
/// added when it has no extension). Anything else is an error naming the setting, never a
/// silent fallback to PowerShell.
fn resolve_shell(setting: &str) -> Result<PathBuf> {
    let path = Path::new(setting);
    let found = if path.is_absolute() {
        path.is_file().then(|| path.to_owned())
    } else if path.components().count() == 1 {
        search_path(setting).or_else(|| {
            path.extension()
                .is_none()
                .then(|| search_path(&format!("{setting}.exe")))
                .flatten()
        })
    } else {
        None
    };
    found.with_context(|| {
        format!("terminalShell setting \"{setting}\" is not an existing file or a program on PATH")
    })
}

fn text_field(v: &Value, key: &str) -> Option<String> {
    v.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

/// Body of every turn-completion toast.
const FINISHED: &str = "Finished";

/// The toast a routed (or replayed) bridge event raises, if any. A turn the user aborted, or
/// one the agent continues on its own, does not toast; an error always does.
fn bridge_event_toast(event: &Value) -> Option<(ToastKind, String)> {
    match event.get("name").and_then(Value::as_str)? {
        "ask" => Some((
            ToastKind::Ask,
            text_field(event, "title").map_or_else(
                || "Needs your input".to_owned(),
                |t| format!("Needs input: {t}"),
            ),
        )),
        "approval" => Some((
            ToastKind::Approval,
            text_field(event, "tool").map_or_else(
                || "Approval needed".to_owned(),
                |t| format!("Approval needed: {t}"),
            ),
        )),
        "prompt_error" => Some((
            ToastKind::Error,
            text_field(event, "message")
                .map_or_else(|| "Prompt failed".to_owned(), |m| format!("Error: {m}")),
        )),
        "agent_end" => {
            let error = event.get("error").filter(|e| !e.is_null());
            let stop_reason = event.get("stopReason").and_then(Value::as_str);
            if error.is_some() || stop_reason == Some("error") {
                let msg = error
                    .and_then(|e| {
                        e.as_str()
                            .map(str::to_owned)
                            .or_else(|| e.get("message").and_then(Value::as_str).map(str::to_owned))
                    })
                    .unwrap_or_else(|| "Turn ended with an error".into());
                Some((ToastKind::Error, format!("Error: {msg}")))
            } else if event.get("willContinue").and_then(Value::as_bool) == Some(true)
                || stop_reason == Some("aborted")
            {
                None
            } else {
                Some((ToastKind::Completion, FINISHED.to_owned()))
            }
        }
        _ => None,
    }
}

/// Body of the toast for a host-owned omp that exited unexpectedly. Windows status codes
/// (`0xC0000005`…) read better in hex.
fn exit_toast_body(code: Option<u32>) -> String {
    match code {
        Some(code) if code >= 0x1000_0000 => {
            format!("Session exited unexpectedly (code 0x{code:08X})")
        }
        Some(code) => format!("Session exited unexpectedly (code {code})"),
        None => "Session exited unexpectedly".to_owned(),
    }
}

/// Toast title: the session name, else the cwd's last path component, else "OMP session". Also
/// the `source.label` of a `models.*` catalog.
pub(crate) fn toast_title(name: Option<&str>, cwd: Option<&str>) -> String {
    name.filter(|n| !n.trim().is_empty())
        .map(str::to_owned)
        .or_else(|| {
            cwd.and_then(|c| Path::new(c).file_name())
                .map(|f| f.to_string_lossy().into_owned())
        })
        .unwrap_or_else(|| "OMP session".into())
}

/// The live instance a toast click opens: the listed instance, else the row that replaced a
/// `pty:<id>` starting row (same PTY), else none (the session ended: just show the GUI).
fn resolve_activation(live: &[LiveSession], instance_id: &str) -> Option<String> {
    if live.iter().any(|s| s.instance_id == instance_id) {
        return Some(instance_id.to_owned());
    }
    let pty_id = instance_id.strip_prefix("pty:")?.parse::<u32>().ok()?;
    live.iter()
        .find(|s| s.pty_id == Some(pty_id))
        .map(|s| s.instance_id.clone())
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
    use crate::restore::tests::TempDir;

    fn launch_cfg(dir: &Path, test_spawn_dir: Option<PathBuf>) -> HostConfig {
        HostConfig {
            paths: Paths {
                host_file: dir.join("host.json"),
                data_dir: dir.to_path_buf(),
                test_mode: test_spawn_dir.is_some(),
            },
            args: Args {
                test_spawn_dir,
                test_model: "cheap".into(),
                ..Args::default()
            },
            base_config_root: dir.join("omp-base"),
            overlay_resume: dir.join("omp-overlay.yml"),
            overlay_new: dir.join("omp-overlay-new.yml"),
        }
    }

    fn strings(args: Vec<OsString>) -> Vec<String> {
        args.into_iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect()
    }

    #[test]
    fn launch_args_open_new_resume_or_restore() {
        let tmp = TempDir::new("launch-args");
        let cfg = launch_cfg(&tmp.0, None);
        let bridge = tmp.0.join("bridge.ts");
        let args = |open: OmpOpen<'_>| {
            strings(launch_args(&cfg, Some(bridge.clone()), &tmp.0, "default", open).unwrap())
        };
        let head = |config: &Path| -> Vec<String> {
            vec![
                "launch".into(),
                "--profile".into(),
                "default".into(),
                "--cwd".into(),
                tmp.0.display().to_string(),
                "--config".into(),
                config.display().to_string(),
                "-e".into(),
                bridge.display().to_string(),
            ]
        };
        assert_eq!(args(OmpOpen::New), head(&cfg.overlay_new));
        let mut resume = head(&cfg.overlay_resume);
        resume.extend(["--resume", r"C:\s\j.jsonl"].map(String::from));
        assert_eq!(args(OmpOpen::Resume(r" C:\s\j.jsonl ")), resume);
        let mut restore = head(&cfg.overlay_resume);
        restore.extend(["--restore", r"C:\s\j.jsonl"].map(String::from));
        assert_eq!(args(OmpOpen::Restore(r"C:\s\j.jsonl")), restore);

        let fails = |cwd: &Path, profile: &str, open: OmpOpen<'_>| {
            launch_args(&cfg, None, cwd, profile, open).is_err()
        };
        assert!(fails(&tmp.0, "default", OmpOpen::Restore("  ")));
        assert!(fails(&tmp.0, "Bad", OmpOpen::New));
        assert!(fails(&tmp.0.join("missing"), "default", OmpOpen::New));
    }

    #[test]
    fn shipped_bridge_loads_as_its_package_directory() {
        let tmp = TempDir::new("launch-bridge-dir");
        let dir = tmp.0.join("bridge");
        let skill = dir.join("skills").join(BRIDGE_SKILL);
        std::fs::create_dir_all(&skill).unwrap();
        let bridge = dir.join(BRIDGE_FILE);
        std::fs::write(&bridge, b"").unwrap();
        // Without the package manifest and the skill the file itself loads.
        assert_eq!(bridge_extension(bridge.clone()), bridge);
        std::fs::write(dir.join("package.json"), b"{}").unwrap();
        assert_eq!(bridge_extension(bridge.clone()), bridge);
        std::fs::write(skill.join("SKILL.md"), b"").unwrap();
        assert_eq!(bridge_extension(bridge.clone()), dir);
        // A custom bridge file in the same directory stays a file extension.
        let custom = dir.join("my-bridge.ts");
        assert_eq!(bridge_extension(custom.clone()), custom);

        let cfg = launch_cfg(&tmp.0, None);
        let args =
            strings(launch_args(&cfg, Some(bridge), &tmp.0, "default", OmpOpen::New).unwrap());
        assert!(
            args.ends_with(&["-e".to_owned(), dir.display().to_string()]),
            "{args:?}"
        );
    }

    fn proposal(hub: &Hub, id: &str, policy: Value) -> crate::visibility::Proposal {
        let (base, _) = hub.visibility_policy();
        crate::visibility::Proposal {
            id: id.into(),
            base,
            policy: crate::visibility::Policy::parse(&policy).unwrap(),
            wire: json!({"id": id}),
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn visibility_approval_is_frozen_and_survives_stale_settings_saves() {
        let tmp = TempDir::new("visibility-approve");
        let hub = crate::restore::tests::test_hub(&tmp, tmp.0.join("hist"));
        hub.set_settings(json!({"theme": "dark", "modelFavorites": ["a/b"]}))
            .unwrap();
        let gpt5 =
            json!({"v": 1, "rules": [{"family": "gpt", "minimumGeneration": 5}], "overrides": []});
        let claude4 = json!({"v": 1, "rules": [{"family": "claude", "minimumGeneration": 4}], "overrides": []});
        let first = proposal(&hub, "p1", gpt5.clone());
        let second = proposal(&hub, "p2", claude4);
        assert!(hub.visibility.insert(first));
        assert!(hub.visibility.insert(second));
        let mut events = hub.subscribe_events();

        // Approval writes only the frozen policy and keeps the other settings.
        assert_eq!(hub.approve_visibility("p1").unwrap(), gpt5);
        let on_disk: Value =
            serde_json::from_slice(&std::fs::read(tmp.0.join("settings.json")).unwrap()).unwrap();
        assert_eq!(on_disk["modelVisibility"], gpt5);
        assert_eq!(on_disk["modelFavorites"], json!(["a/b"]));
        assert!(
            events
                .recv()
                .await
                .unwrap()
                .contains("models.visibility.changed")
        );
        assert!(matches!(
            hub.approve_visibility("p1"),
            Err(ApproveError::NotFound)
        ));

        // p2 was made against the old policy: refused, discarded, nothing written.
        assert!(matches!(
            hub.approve_visibility("p2"),
            Err(ApproveError::Stale)
        ));
        assert!(hub.visibility.get("p2").is_none());
        assert_eq!(
            hub.visibility_policy().0,
            crate::visibility::Policy::parse(&gpt5).unwrap()
        );

        // A whole-settings save from a stale GUI copy cannot roll the approval back or inject one.
        hub.set_settings(
            json!({"theme": "light", "modelVisibility": {"v": 1, "rules": [], "overrides": []}}),
        )
        .unwrap();
        assert_eq!(hub.settings.get()["modelVisibility"], gpt5);
        assert_eq!(hub.settings.get()["theme"], "light");

        // Dismissing changes nothing persisted.
        assert!(hub.visibility.insert(proposal(
            &hub,
            "p3",
            json!({"v": 1, "rules": [], "overrides": []})
        )));
        assert!(hub.dismiss_visibility("p3"));
        assert_eq!(hub.settings.get()["modelVisibility"], gpt5);
        assert_eq!(hub.visibility_state()["proposals"], json!([]));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn dismissal_and_approval_of_one_proposal_are_exclusive() {
        let tmp = TempDir::new("visibility-dismiss");
        let hub = crate::restore::tests::test_hub(&tmp, tmp.0.join("hist"));
        let gpt = |min: u32| json!({"v": 1, "rules": [{"family": "gpt", "minimumGeneration": min}], "overrides": []});
        let stored = || hub.settings.get().get("modelVisibility").cloned();

        // Dismissed first: a later approval finds nothing and writes nothing.
        assert!(hub.visibility.insert(proposal(&hub, "d1", gpt(5))));
        assert!(hub.dismiss_visibility("d1"));
        assert!(!hub.dismiss_visibility("d1"));
        assert!(matches!(
            hub.approve_visibility("d1"),
            Err(ApproveError::NotFound)
        ));
        assert_eq!(stored(), None);

        // A dismissal waits for an approval holding the commit lock instead of slipping between
        // its proposal check and its write.
        assert!(hub.visibility.insert(proposal(&hub, "d2", gpt(5))));
        let (tx, rx) = std::sync::mpsc::channel();
        let commit = lock(&hub.settings_commit);
        let dismisser = {
            let hub = hub.clone();
            std::thread::spawn(move || tx.send(hub.dismiss_visibility("d2")).unwrap())
        };
        assert!(
            rx.recv_timeout(Duration::from_millis(200)).is_err(),
            "dismissal must wait for the commit lock"
        );
        assert!(hub.visibility.get("d2").is_some());
        drop(commit);
        assert!(rx.recv_timeout(Duration::from_secs(5)).unwrap());
        dismisser.join().unwrap();
        assert_eq!(stored(), None);

        // Racing approval and dismissal: exactly one wins and the stored policy follows it.
        for round in 0..40u32 {
            let id = format!("r{round}");
            let target = gpt(round % 9 + 1);
            assert!(hub.visibility.insert(proposal(&hub, &id, target.clone())));
            let before = stored();
            let start = std::sync::Barrier::new(2);
            let (approved, dismissed) = std::thread::scope(|s| {
                let a = s.spawn(|| {
                    start.wait();
                    hub.approve_visibility(&id)
                });
                let d = s.spawn(|| {
                    start.wait();
                    hub.dismiss_visibility(&id)
                });
                (a.join().unwrap(), d.join().unwrap())
            });
            match approved {
                Ok(_) => {
                    assert!(!dismissed, "round {round}");
                    assert_eq!(stored(), Some(target), "round {round}");
                }
                Err(ApproveError::NotFound) => {
                    assert!(dismissed, "round {round}");
                    assert_eq!(stored(), before, "round {round}");
                }
                Err(other) => panic!("round {round}: {other:?}"),
            }
            assert!(hub.visibility.get(&id).is_none());
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_hosts_launch_only_their_own_configured_gui() {
        let tmp = TempDir::new("activation-gui");
        let hub = crate::restore::tests::test_hub(&tmp, tmp.0.join("hist"));
        assert!(hub.cfg.paths.test_mode);
        // No installed or dev GUI found next to the test binary is ever a candidate.
        assert_eq!(hub.activation_gui(), None);
        hub.set_settings(json!({"guiPath": tmp.0.join("missing.exe")}))
            .unwrap();
        assert_eq!(hub.activation_gui(), None);
        let gui = tmp.0.join("isolated-gui.exe");
        std::fs::write(&gui, b"").unwrap();
        hub.set_settings(json!({"guiPath": gui})).unwrap();
        assert_eq!(hub.activation_gui(), Some(gui));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn invalid_stored_policy_is_reported_and_replaced_by_approval() {
        let tmp = TempDir::new("visibility-invalid");
        std::fs::write(
            tmp.0.join("settings.json"),
            br#"{"modelVisibility": {"v": 1, "rules": [{"family": "gpt", "minimumGeneration": 0}], "overrides": []}}"#,
        )
        .unwrap();
        let hub = crate::restore::tests::test_hub(&tmp, tmp.0.join("hist"));
        let state = hub.visibility_state();
        assert_eq!(
            state["policy"],
            json!({"v": 1, "rules": [], "overrides": []})
        );
        assert!(state["policyError"].is_string(), "{state}");
        let keep = json!({"v": 1, "rules": [], "overrides": [{"provider": "p", "id": "x/y", "visibility": "keep"}]});
        assert!(hub.visibility.insert(proposal(&hub, "p", keep.clone())));
        assert_eq!(hub.approve_visibility("p").unwrap(), keep);
        assert!(hub.visibility_state().get("policyError").is_none());
    }

    #[test]
    fn test_host_launches_keep_sessions_in_test_dirs() {
        let tmp = TempDir::new("launch-args-test");
        let spawn_dir = tmp.0.join("spawn");
        let slot = spawn_dir.join("pty-1");
        std::fs::create_dir_all(&slot).unwrap();
        let journal = slot.join("j.jsonl");
        std::fs::write(&journal, b"{}\n").unwrap();
        let outside = tmp.0.join("real.jsonl");
        std::fs::write(&outside, b"{}\n").unwrap();
        let cfg = launch_cfg(&tmp.0, Some(spawn_dir));

        let journal = journal.display().to_string();
        let slot = slot.display().to_string();
        let args = strings(
            launch_args(&cfg, None, &tmp.0, "default", OmpOpen::Restore(&journal)).unwrap(),
        );
        let tail = [
            "--restore",
            journal.as_str(),
            "--no-extensions",
            "--no-skills",
            "--thinking",
            "off",
            "--model",
            "cheap",
            "--session-dir",
            slot.as_str(),
        ]
        .map(str::to_owned);
        assert!(args.ends_with(&tail), "{args:?}");
        let outside = outside.display().to_string();
        assert!(launch_args(&cfg, None, &tmp.0, "default", OmpOpen::Resume(&outside)).is_err());
    }

    #[test]
    fn terminal_shell_setting_must_name_an_existing_program() {
        let tmp = TempDir::new("terminal-shell");
        let shell = tmp.0.join("my shell.exe");
        std::fs::write(&shell, b"").unwrap();
        let setting = shell.display().to_string();
        assert_eq!(resolve_shell(&setting).unwrap(), shell);
        // A missing file, a directory or a relative path is an error naming the setting.
        let missing = tmp.0.join("nope.exe").display().to_string();
        let dir = tmp.0.display().to_string();
        for bad in [missing.as_str(), dir.as_str(), r"bin\nu.exe"] {
            let err = format!("{:#}", resolve_shell(bad).unwrap_err());
            assert!(
                err.starts_with(&format!("terminalShell setting \"{bad}\" ")),
                "{err}"
            );
        }
    }

    #[test]
    fn profile_names() {
        for ok in ["default", "work", "a", "p1.x_y-z"] {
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

    fn toast_of(event: Value) -> Option<(ToastKind, String)> {
        bridge_event_toast(&event)
    }

    #[test]
    fn agent_end_toasts_completion_unless_aborted_or_continuing() {
        let finished = Some((ToastKind::Completion, "Finished".to_owned()));
        assert_eq!(
            toast_of(json!({"name": "agent_end", "willContinue": false, "stopReason": "stop"})),
            finished
        );
        assert_eq!(toast_of(json!({"name": "agent_end"})), finished);
        // The user stopped it: no toast.
        assert_eq!(
            toast_of(json!({"name": "agent_end", "willContinue": false, "stopReason": "aborted"})),
            None
        );
        // The agent goes on by itself: not finished yet.
        assert_eq!(
            toast_of(json!({"name": "agent_end", "willContinue": true, "stopReason": "stop"})),
            None
        );
        // Errors toast even when the agent continues.
        assert_eq!(
            toast_of(
                json!({"name": "agent_end", "willContinue": true, "stopReason": "error",
                "error": "overloaded"})
            ),
            Some((ToastKind::Error, "Error: overloaded".to_owned()))
        );
        assert_eq!(
            toast_of(json!({"name": "agent_end", "stopReason": "error"})),
            Some((
                ToastKind::Error,
                "Error: Turn ended with an error".to_owned()
            ))
        );
        assert_eq!(
            toast_of(json!({"name": "agent_end", "error": {"message": "boom"}})),
            Some((ToastKind::Error, "Error: boom".to_owned()))
        );
    }

    #[test]
    fn other_bridge_events_toast_by_kind() {
        assert_eq!(
            toast_of(json!({"name": "ask", "title": "Pick one"})),
            Some((ToastKind::Ask, "Needs input: Pick one".to_owned()))
        );
        assert_eq!(
            toast_of(json!({"name": "ask", "title": " "})),
            Some((ToastKind::Ask, "Needs your input".to_owned()))
        );
        assert_eq!(
            toast_of(json!({"name": "approval", "tool": "bash"})),
            Some((ToastKind::Approval, "Approval needed: bash".to_owned()))
        );
        assert_eq!(
            toast_of(json!({"name": "prompt_error", "message": "no model"})),
            Some((ToastKind::Error, "Error: no model".to_owned()))
        );
        for quiet in ["agent_start", "user_message", "cost", "usage", "command"] {
            assert_eq!(toast_of(json!({"name": quiet})), None, "{quiet}");
        }
        assert_eq!(toast_of(json!({"willContinue": false})), None);
    }

    #[test]
    fn exit_toast_bodies() {
        assert_eq!(
            exit_toast_body(Some(1)),
            "Session exited unexpectedly (code 1)"
        );
        assert_eq!(
            exit_toast_body(Some(0xC000_0005)),
            "Session exited unexpectedly (code 0xC0000005)"
        );
        assert_eq!(exit_toast_body(None), "Session exited unexpectedly");
    }

    #[test]
    fn activation_opens_listed_or_successor_rows_only() {
        use crate::unread::tests::row;
        let mut registered = row("abc", "s1", None, true);
        registered.pty_id = Some(4);
        let live = vec![registered, row("ext", "s2", None, false)];
        assert_eq!(resolve_activation(&live, "ext").as_deref(), Some("ext"));
        // A starting row's toast opens the registered row that replaced it.
        assert_eq!(resolve_activation(&live, "pty:4").as_deref(), Some("abc"));
        // Ended sessions (an exited PTY, a gone instance) only show the GUI.
        assert_eq!(resolve_activation(&live, "pty:5"), None);
        assert_eq!(resolve_activation(&live, "gone"), None);
        assert_eq!(resolve_activation(&live, "pty:x"), None);
    }

    /// Concurrent `settings.set` calls: the relay's live upstream flag, the cached settings and the
    /// file always end at the same (last committed) value.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn concurrent_settings_sets_leave_the_relay_matching_the_saved_settings() {
        let tmp = TempDir::new("settings-relay");
        let relay = omp_relay::Relay::bind(omp_relay::RelayConfig {
            port: 0,
            allowed_origins: Vec::new(),
            // Never dialed: the relay has no rooms.
            upstream_origin: "ws://127.0.0.1:9".into(),
            upstream_enabled: true,
        })
        .await
        .unwrap();
        let hub = crate::restore::tests::test_hub_with(&tmp, tmp.0.join("hist"), Some(relay));
        let relay = hub.relay.clone().unwrap();
        let runtime = tokio::runtime::Handle::current();
        for round in 0..100 {
            let start = std::sync::Barrier::new(2);
            std::thread::scope(|s| {
                for upstream in [true, false] {
                    let (hub, start, runtime) = (&hub, &start, &runtime);
                    s.spawn(move || {
                        let _rt = runtime.enter();
                        start.wait();
                        hub.set_settings(json!({"localRelay": {"upstream": upstream}}))
                            .unwrap();
                    });
                }
            });
            let saved = hub.settings.local_relay_upstream();
            assert_eq!(relay.status().upstream_enabled, saved, "round {round}");
            let reloaded = Settings::load(tmp.0.join("settings.json"));
            assert_eq!(reloaded.local_relay_upstream(), saved, "round {round}");
        }
    }
}
