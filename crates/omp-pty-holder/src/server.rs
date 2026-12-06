//! `v1` named-pipe server for `omp-pty-holder-v1`.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, anyhow, bail};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use omp_pty::{PtyEvent, PtyManager, PtySpec};
use serde_json::{Value, json};
use tokio::net::windows::named_pipe::NamedPipeServer;
use tokio::sync::{broadcast, mpsc, watch};

use crate::protocol::{
    ControlEvent, ControlRequest, ControlResponse, FRAME_BINARY, FRAME_JSON, HolderDiscovery,
    HolderPtyInfo, SNAPSHOT_CHUNK_BYTES, SpawnParams, SpawnResult, read_json, write_frame,
    write_json,
};
use crate::security::{
    UserOnlySecurity, b64url_decode, create_pipe_instance, hmac_hex, hmac_verify, random_b64url32,
};
use crate::{PROTOCOL_VERSION, full_pipe_path};

const AUTH_TIMEOUT: Duration = Duration::from_secs(10);
const DEFAULT_INITIAL_GRACE: Duration = Duration::from_secs(30);
const DEFAULT_IDLE_DEBOUNCE: Duration = Duration::from_secs(2);

#[derive(Debug, Clone)]
struct PtyMeta {
    kind: String,
    program: String,
    cwd: String,
    profile: Option<String>,
    started_at: u64,
    exited: bool,
    exit_code: Option<u32>,
}

pub struct ServerConfig {
    pub pipe_name: String,
    pub token: String,
    pub discovery_path: PathBuf,
    pub initial_grace: Duration,
    pub idle_debounce: Duration,
}

impl ServerConfig {
    pub fn new(pipe_name: String, token: String, discovery_path: PathBuf) -> Self {
        Self {
            pipe_name,
            token,
            discovery_path,
            initial_grace: DEFAULT_INITIAL_GRACE,
            idle_debounce: DEFAULT_IDLE_DEBOUNCE,
        }
    }
}

struct State {
    mgr: PtyManager,
    meta: Mutex<HashMap<u32, PtyMeta>>,
    /// Control connection id -> set of pty_ids that connection marked as emulator-attached.
    attached_by_conn: Mutex<HashMap<u64, HashSet<u32>>>,
    token_key: Vec<u8>,
    discovery_path: PathBuf,
    our_pid: u32,
    active_control: AtomicUsize,
    in_flight_spawns: AtomicUsize,
    next_conn_id: AtomicU64,
    idle_gen: AtomicU64,
    shutting_down: AtomicBool,
    lifecycle_lock: Mutex<()>,
    events_tx: broadcast::Sender<ControlEvent>,
    shutdown_tx: watch::Sender<bool>,
    idle_debounce: Duration,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

impl State {
    fn live_pty_count(&self) -> usize {
        lock(&self.meta).values().filter(|m| !m.exited).count()
    }

    fn is_idle(&self) -> bool {
        self.active_control.load(Ordering::SeqCst) == 0
            && self.in_flight_spawns.load(Ordering::SeqCst) == 0
            && self.live_pty_count() == 0
    }

    fn maybe_schedule_idle_exit(self: &Arc<Self>) {
        if self.shutting_down.load(Ordering::SeqCst) || !self.is_idle() {
            return;
        }
        let generation = self.idle_gen.fetch_add(1, Ordering::SeqCst) + 1;
        let state = self.clone();
        let debounce = self.idle_debounce;
        tokio::spawn(async move {
            tokio::time::sleep(debounce).await;
            if state.idle_gen.load(Ordering::SeqCst) != generation {
                return;
            }
            let _guard = lock(&state.lifecycle_lock);
            if state.shutting_down.load(Ordering::SeqCst) || !state.is_idle() {
                return;
            }
            state.shutting_down.store(true, Ordering::SeqCst);
            tracing::info!("idle with 0 live PTYs and 0 connected hosts; exiting");
            state.remove_discovery_if_ours();
            let _ = state.shutdown_tx.send(true);
        });
    }

    fn cancel_idle_exit(&self) {
        self.idle_gen.fetch_add(1, Ordering::SeqCst);
    }

    fn remove_discovery_if_ours(&self) {
        let ours = std::fs::read(&self.discovery_path)
            .ok()
            .and_then(|b| serde_json::from_slice::<HolderDiscovery>(&b).ok())
            .is_some_and(|d| d.pid == self.our_pid);
        if ours {
            let _ = std::fs::remove_file(&self.discovery_path);
        }
    }

    fn set_emulator_attached(&self, conn_id: u64, pty_id: u32, attached: bool) -> Result<()> {
        let any_attached = {
            let mut map = lock(&self.attached_by_conn);
            if attached {
                map.entry(conn_id).or_default().insert(pty_id);
            } else if let Some(set) = map.get_mut(&conn_id) {
                set.remove(&pty_id);
            }
            map.values().any(|s| s.contains(&pty_id))
        };
        self.mgr
            .set_emulator_attached(u64::from(pty_id), any_attached)
    }

    fn release_conn_attachments(&self, conn_id: u64) {
        let to_check: Vec<u32> = {
            let mut map = lock(&self.attached_by_conn);
            let Some(removed) = map.remove(&conn_id) else {
                return;
            };
            removed
                .into_iter()
                .filter(|pty_id| !map.values().any(|s| s.contains(pty_id)))
                .collect()
        };
        for pty_id in to_check {
            let _ = self.mgr.set_emulator_attached(u64::from(pty_id), false);
        }
    }

    fn list_ptys(&self) -> Vec<HolderPtyInfo> {
        let mgr_list = self.mgr.list();
        let meta = lock(&self.meta);
        mgr_list
            .into_iter()
            .filter_map(|info| {
                let pty_id = u32::try_from(info.id).ok()?;
                let m = meta.get(&pty_id)?;
                Some(HolderPtyInfo {
                    pty_id,
                    pid: info.pid.unwrap_or(0),
                    kind: m.kind.clone(),
                    program: m.program.clone(),
                    cwd: m.cwd.clone(),
                    profile: m.profile.clone(),
                    started_at: m.started_at,
                    cols: info.cols,
                    rows: info.rows,
                    exited: info.exited || m.exited,
                    exit_code: info.exit_code.or(m.exit_code),
                })
            })
            .collect()
    }

    fn kill_all(&self) {
        for info in self.mgr.list() {
            if !info.exited {
                let _ = self.mgr.kill(info.id);
            }
        }
    }
}

/// Run the holder server until `shutdown` RPC, idle self-exit, or `external_shutdown` fires.
pub async fn serve(
    cfg: ServerConfig,
    first_pipe: NamedPipeServer,
    security: Arc<UserOnlySecurity>,
    mut external_shutdown: watch::Receiver<bool>,
) -> Result<()> {
    let token_key = b64url_decode(&cfg.token).context("decode holder token")?;
    let (events_tx, _) = broadcast::channel(256);
    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);

    let state = Arc::new(State {
        mgr: PtyManager::new(),
        meta: Mutex::new(HashMap::new()),
        attached_by_conn: Mutex::new(HashMap::new()),
        token_key,
        discovery_path: cfg.discovery_path,
        our_pid: std::process::id(),
        active_control: AtomicUsize::new(0),
        in_flight_spawns: AtomicUsize::new(0),
        next_conn_id: AtomicU64::new(1),
        idle_gen: AtomicU64::new(0),
        shutting_down: AtomicBool::new(false),
        lifecycle_lock: Mutex::new(()),
        events_tx,
        shutdown_tx,
        idle_debounce: cfg.idle_debounce,
    });

    // Initial grace period: if nobody ever connects and no PTYs exist, self-exit cleanly.
    {
        let state = state.clone();
        let grace = cfg.initial_grace;
        tokio::spawn(async move {
            tokio::time::sleep(grace).await;
            state.maybe_schedule_idle_exit();
        });
    }

    let full_name = full_pipe_path(&cfg.pipe_name);
    let mut server = first_pipe;

    loop {
        tokio::select! {
            _ = async { let _ = shutdown_rx.wait_for(|v| *v).await; } => {
                break;
            }
            _ = async { let _ = external_shutdown.wait_for(|v| *v).await; } => {
                state.shutting_down.store(true, Ordering::SeqCst);
                state.kill_all();
                state.remove_discovery_if_ours();
                break;
            }
            res = server.connect() => {
                match res {
                    Ok(()) => {
                        let conn = server;
                        let st = state.clone();
                        tokio::spawn(async move {
                            if let Err(err) = handle_connection(st, conn).await {
                                tracing::debug!(%err, "holder connection ended");
                            }
                        });
                    }
                    Err(err) => {
                        tracing::warn!(%err, "holder pipe connect failed");
                        tokio::time::sleep(Duration::from_millis(100)).await;
                    }
                }
                if state.shutting_down.load(Ordering::SeqCst) {
                    break;
                }
                server = match create_pipe_instance(&full_name, &security, false) {
                    Ok(s) => s,
                    Err(err) => {
                        tracing::error!(%err, "cannot create holder pipe instance");
                        break;
                    }
                };
            }
        }
    }

    Ok(())
}

async fn handle_connection(state: Arc<State>, mut pipe: NamedPipeServer) -> Result<()> {
    // 1. Challenge
    let server_nonce = random_b64url32();
    write_json(
        &mut pipe,
        &json!({"type": "challenge", "v": PROTOCOL_VERSION, "nonce": server_nonce}),
    )
    .await?;

    // 2. Auth
    let Some(auth) = tokio::time::timeout(AUTH_TIMEOUT, read_json(&mut pipe))
        .await
        .context("auth timeout")??
    else {
        bail!("closed before auth");
    };
    if auth.get("type").and_then(Value::as_str) != Some("auth") {
        let _ = write_json(&mut pipe, &json!({"type": "error", "error": "expected auth"})).await;
        bail!("expected auth");
    }
    let role = auth
        .get("role")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let mac = auth.get("mac").and_then(Value::as_str).unwrap_or_default();
    let client_nonce = auth
        .get("nonce")
        .and_then(Value::as_str)
        .filter(|n| (16..=256).contains(&n.len()));
    let Some(client_nonce) = client_nonce else {
        let _ = write_json(&mut pipe, &json!({"type": "error", "error": "invalid nonce"})).await;
        bail!("invalid client nonce");
    };
    if !hmac_verify(
        &state.token_key,
        &format!("client|{role}|{server_nonce}"),
        mac,
    ) {
        tracing::warn!(role, "holder rejected client: bad HMAC");
        let _ = write_json(&mut pipe, &json!({"type": "error", "error": "unauthorized"})).await;
        bail!("unauthorized");
    }

    let server_mac = hmac_hex(&state.token_key, &format!("holder|{role}|{client_nonce}"));

    match role.as_str() {
        "control" => {
            let accepted = {
                let _guard = lock(&state.lifecycle_lock);
                if state.shutting_down.load(Ordering::SeqCst) {
                    false
                } else {
                    state.active_control.fetch_add(1, Ordering::SeqCst);
                    state.cancel_idle_exit();
                    true
                }
            };
            if !accepted {
                let _ = write_json(
                    &mut pipe,
                    &json!({"type": "error", "error": "holder shutting down"}),
                )
                .await;
                bail!("holder shutting down");
            }
            let conn_id = state.next_conn_id.fetch_add(1, Ordering::SeqCst);
            let res = run_control(state.clone(), conn_id, pipe, server_mac).await;
            state.release_conn_attachments(conn_id);
            state.active_control.fetch_sub(1, Ordering::SeqCst);
            state.maybe_schedule_idle_exit();
            res
        }
        "stream" => {
            let pty_id = auth
                .get("ptyId")
                .and_then(Value::as_u64)
                .and_then(|v| u32::try_from(v).ok())
                .context("stream auth missing ptyId")?;
            run_stream(state, pipe, pty_id, server_mac).await
        }
        _ => {
            let _ = write_json(&mut pipe, &json!({"type": "error", "error": "unknown role"})).await;
            bail!("unknown role {role}");
        }
    }
}

async fn run_stream(
    state: Arc<State>,
    mut pipe: NamedPipeServer,
    pty_id: u32,
    server_mac: String,
) -> Result<()> {
    let (snapshot, mut rx) = match state.mgr.subscribe(u64::from(pty_id)) {
        Ok(pair) => pair,
        Err(err) => {
            let _ = write_json(
                &mut pipe,
                &json!({"type": "error", "error": format!("{err:#}")}),
            )
            .await;
            return Err(err);
        }
    };
    write_json(&mut pipe, &json!({"type": "welcome", "mac": server_mac})).await?;
    for chunk in snapshot.chunks(SNAPSHOT_CHUNK_BYTES) {
        write_frame(&mut pipe, FRAME_BINARY, chunk).await?;
    }
    write_json(&mut pipe, &json!({"type": "snapshot_end"})).await?;

    loop {
        match rx.recv().await {
            Ok(PtyEvent::Output(bytes)) => {
                if write_frame(&mut pipe, FRAME_BINARY, &bytes).await.is_err() {
                    break;
                }
            }
            Ok(PtyEvent::Exit(code)) => {
                let _ = write_json(&mut pipe, &json!({"type": "exit", "code": code})).await;
                break;
            }
            Err(broadcast::error::RecvError::Lagged(_)) => {
                let _ = write_json(&mut pipe, &json!({"type": "lagged"})).await;
                break;
            }
            Err(broadcast::error::RecvError::Closed) => break,
        }
    }
    Ok(())
}

async fn run_control(
    state: Arc<State>,
    conn_id: u64,
    mut pipe: NamedPipeServer,
    server_mac: String,
) -> Result<()> {
    write_json(&mut pipe, &json!({"type": "welcome", "mac": server_mac})).await?;
    let (mut reader, mut writer) = tokio::io::split(pipe);
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Vec<u8>>();

    let writer_task = tokio::spawn(async move {
        while let Some(payload) = out_rx.recv().await {
            if write_frame(&mut writer, FRAME_JSON, &payload).await.is_err() {
                break;
            }
        }
    });

    // Forward PTY exit events to this control client.
    let mut events_rx = state.events_tx.subscribe();
    let event_tx = out_tx.clone();
    let event_task = tokio::spawn(async move {
        loop {
            match events_rx.recv().await {
                Ok(ev) => {
                    if let Ok(bytes) = serde_json::to_vec(&ev)
                        && event_tx.send(bytes).is_err()
                    {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    });

    let mut shutdown_rx = state.shutdown_tx.subscribe();
    loop {
        let msg = tokio::select! {
            _ = shutdown_rx.wait_for(|v| *v) => break,
            res = read_json(&mut reader) => match res? {
                Some(v) => v,
                None => break,
            }
        };
        let req: ControlRequest = match serde_json::from_value(msg) {
            Ok(r) => r,
            Err(err) => {
                tracing::debug!(%err, "malformed control request");
                continue;
            }
        };
        let should_exit = req.method == "shutdown";
        let resp = dispatch_control(&state, conn_id, req);
        if let Ok(bytes) = serde_json::to_vec(&resp)
            && out_tx.send(bytes).is_err()
        {
            break;
        }
        if should_exit {
            // Give the writer task a brief moment to flush the shutdown reply.
            tokio::time::sleep(Duration::from_millis(50)).await;
            let _ = state.shutdown_tx.send(true);
            break;
        }
    }

    drop(out_tx);
    event_task.abort();
    let _ = writer_task.await;
    Ok(())
}

fn dispatch_control(state: &Arc<State>, conn_id: u64, req: ControlRequest) -> ControlResponse {
    let id = req.id;
    match handle_method(state, conn_id, &req.method, req.params) {
        Ok(result) => ControlResponse {
            id,
            ok: true,
            result: Some(result),
            error: None,
        },
        Err(err) => ControlResponse {
            id,
            ok: false,
            result: None,
            error: Some(format!("{err:#}")),
        },
    }
}

fn param_u32(p: &Value, key: &str) -> Result<u32> {
    p.get(key)
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok())
        .with_context(|| format!("missing or invalid u32 '{key}'"))
}

fn handle_method(state: &Arc<State>, conn_id: u64, method: &str, p: Value) -> Result<Value> {
    match method {
        "ping" => Ok(json!({"v": PROTOCOL_VERSION, "pid": state.our_pid})),
        "spawn" => {
            let params: SpawnParams = serde_json::from_value(p).context("invalid spawn params")?;
            state.in_flight_spawns.fetch_add(1, Ordering::SeqCst);
            state.cancel_idle_exit();
            let res = do_spawn(state, params);
            state.in_flight_spawns.fetch_sub(1, Ordering::SeqCst);
            res.map(|r| serde_json::to_value(r).unwrap_or(Value::Null))
        }
        "write" => {
            let pty_id = param_u32(&p, "ptyId")?;
            let data_b64 = p
                .get("dataB64")
                .and_then(Value::as_str)
                .context("missing dataB64")?;
            let bytes = B64.decode(data_b64).context("invalid dataB64")?;
            state.mgr.write(u64::from(pty_id), &bytes)?;
            Ok(Value::Null)
        }
        "resize" => {
            let pty_id = param_u32(&p, "ptyId")?;
            let cols = u16::try_from(param_u32(&p, "cols")?).context("cols out of range")?;
            let rows = u16::try_from(param_u32(&p, "rows")?).context("rows out of range")?;
            state.mgr.resize(u64::from(pty_id), cols, rows)?;
            Ok(Value::Null)
        }
        "kill" => {
            let pty_id = param_u32(&p, "ptyId")?;
            state.mgr.kill(u64::from(pty_id))?;
            Ok(Value::Null)
        }
        "remove" => {
            let pty_id = param_u32(&p, "ptyId")?;
            let _ = state.mgr.remove(u64::from(pty_id));
            lock(&state.meta).remove(&pty_id);
            state.maybe_schedule_idle_exit();
            Ok(Value::Null)
        }
        "list" => Ok(serde_json::to_value(state.list_ptys())?),
        "snapshot" => {
            let pty_id = param_u32(&p, "ptyId")?;
            let (bytes, total) = state.mgr.snapshot(u64::from(pty_id))?;
            Ok(json!({
                "dataB64": B64.encode(bytes),
                "total": total,
            }))
        }
        "set_emulator_attached" => {
            let pty_id = param_u32(&p, "ptyId")?;
            let attached = p
                .get("attached")
                .and_then(Value::as_bool)
                .context("missing attached bool")?;
            state.set_emulator_attached(conn_id, pty_id, attached)?;
            Ok(Value::Null)
        }
        "find_in_tree" => {
            let pty_id = param_u32(&p, "ptyId")?;
            let candidates: HashSet<u32> = p
                .get("candidates")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_u64().and_then(|n| u32::try_from(n).ok()))
                        .collect()
                })
                .unwrap_or_default();
            let pid = state
                .mgr
                .find_in_tree(u64::from(pty_id), |pid| candidates.contains(&pid));
            Ok(json!({"pid": pid}))
        }
        "contain_tree" => {
            let pty_id = param_u32(&p, "ptyId")?;
            let pid = param_u32(&p, "pid")?;
            let contained = state.mgr.contain_tree(u64::from(pty_id), pid);
            Ok(json!({"contained": contained}))
        }
        "reserve_ids" => {
            let first = param_u32(&p, "first")?;
            state.mgr.reserve_ids(u64::from(first));
            Ok(Value::Null)
        }
        "next_id" => {
            let next_id = u32::try_from(state.mgr.next_id()).unwrap_or(u32::MAX);
            Ok(json!({"nextId": next_id}))
        }
        "shutdown" => {
            tracing::info!("explicit shutdown requested; terminating all PTYs");
            state.shutting_down.store(true, Ordering::SeqCst);
            state.kill_all();
            state.remove_discovery_if_ours();
            Ok(json!({"ok": true}))
        }
        _ => bail!("unknown method {method}"),
    }
}

fn do_spawn(state: &Arc<State>, params: SpawnParams) -> Result<SpawnResult> {
    let seed = match &params.scrollback_seed_b64 {
        Some(b64) if !b64.is_empty() => B64.decode(b64).context("decode scrollbackSeedB64")?,
        _ => Vec::new(),
    };
    let mut spec = PtySpec::new(&params.program, &params.cwd);
    spec.args = params.args.into_iter().map(Into::into).collect();
    spec.env = params
        .env
        .into_iter()
        .map(|(k, v)| (k.into(), v.into()))
        .collect();
    spec.env_remove = params.env_remove.into_iter().map(Into::into).collect();
    spec.cols = params.cols;
    spec.rows = params.rows;
    spec.scrollback_bytes = params.scrollback_bytes;
    spec.scrollback_seed = seed;

    let id = state.mgr.spawn(spec)?;
    let pty_id = u32::try_from(id).map_err(|_| anyhow!("pty id space exhausted"))?;
    let info = state
        .mgr
        .list()
        .into_iter()
        .find(|i| i.id == id)
        .context("spawned pty vanished")?;
    let started_at = info
        .started_at
        .duration_since(UNIX_EPOCH)
        .map_or_else(|_| now_ms(), |d| d.as_millis() as u64);
    let pid = info.pid.unwrap_or(0);

    lock(&state.meta).insert(
        pty_id,
        PtyMeta {
            kind: params.kind,
            program: params.program,
            cwd: params.cwd,
            profile: params.profile,
            started_at,
            exited: false,
            exit_code: None,
        },
    );

    let mut exit_rx = state.mgr.exit_watch(id)?;
    let st = state.clone();
    tokio::spawn(async move {
        let code = match exit_rx.wait_for(Option::is_some).await {
            Ok(v) => v.flatten(),
            Err(_) => None,
        };
        if let Some(m) = lock(&st.meta).get_mut(&pty_id) {
            m.exited = true;
            m.exit_code = code;
        }
        let _ = st.events_tx.send(ControlEvent {
            event: "pty_exit".into(),
            params: json!({"ptyId": pty_id, "code": code}),
        });
        st.maybe_schedule_idle_exit();
    });

    Ok(SpawnResult {
        pty_id,
        pid,
        started_at,
    })
}
