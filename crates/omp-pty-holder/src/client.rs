//! `v1` named-pipe client for `omp-desktop-host` to communicate with `omp-pty-holder-v1`.

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow, bail};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use bytes::Bytes;
use omp_pty::PtyEvent;
use serde_json::{Value, json};
use tokio::net::windows::named_pipe::{ClientOptions, NamedPipeClient};
use tokio::sync::{broadcast, mpsc, oneshot, watch};

use crate::protocol::{
    ControlEvent, ControlRequest, ControlResponse, FRAME_BINARY, FRAME_JSON, HolderDiscovery,
    HolderPtyInfo, SpawnParams, SpawnResult, read_frame, read_json, write_json,
};
use crate::security::{b64url_decode, hmac_hex, hmac_verify, random_b64url32, wait_process_exit};
use crate::{PROTOCOL_VERSION, full_pipe_path, holder_file};

const CALL_TIMEOUT: Duration = Duration::from_secs(15);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const SPAWN_READY_TIMEOUT: Duration = Duration::from_secs(10);
const STREAM_EVENT_CAPACITY: usize = 1024;

type PendingMap = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value>>>>>;
type ExitWatchMap = Arc<Mutex<HashMap<u32, watch::Sender<Option<Option<u32>>>>>>;

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Client connected to one `omp-pty-holder-v1` instance.
///
/// Owns a dedicated 1-thread tokio runtime for pipe I/O so every method can be called safely
/// from sync code, `spawn_blocking`, or another tokio runtime without blocking or panicking.
pub struct HolderClient {
    rt: Option<tokio::runtime::Runtime>,
    handle: tokio::runtime::Handle,
    discovery: HolderDiscovery,
    token_key: Arc<Vec<u8>>,
    out_tx: mpsc::UnboundedSender<Vec<u8>>,
    pending: PendingMap,
    next_id: AtomicU64,
    exits: ExitWatchMap,
    connected: Arc<watch::Sender<bool>>,
}

impl Drop for HolderClient {
    fn drop(&mut self) {
        if let Some(rt) = self.rt.take() {
            rt.shutdown_background();
        }
    }
}

impl HolderClient {
    /// Connect to an already-running holder described by `<data_dir>\holder-v1.json`.
    pub fn connect_existing(data_dir: &Path) -> Result<Self> {
        let path = holder_file(data_dir);
        let discovery = read_discovery(&path)?;
        if discovery.v != PROTOCOL_VERSION {
            bail!(
                "unsupported holder protocol v{} (expected v{PROTOCOL_VERSION})",
                discovery.v
            );
        }
        if wait_process_exit(discovery.pid, Duration::ZERO) {
            bail!("holder pid {} is no longer running", discovery.pid);
        }
        Self::connect_discovery(discovery)
    }

    /// Connect to an existing holder for `data_dir`, or spawn `holder_exe` detached and connect.
    pub fn connect_or_spawn(
        data_dir: &Path,
        holder_exe: &Path,
        spawn_fn: impl FnOnce(&Path, &Path) -> Result<u32>,
    ) -> Result<Self> {
        if let Ok(client) = Self::connect_existing(data_dir) {
            return Ok(client);
        }
        let pid = spawn_fn(holder_exe, data_dir)?;
        tracing::info!(
            pid,
            exe = %holder_exe.display(),
            data_dir = %data_dir.display(),
            "spawned omp-pty-holder-v1"
        );
        let deadline = Instant::now() + SPAWN_READY_TIMEOUT;
        let path = holder_file(data_dir);
        let mut last_err = anyhow!("timed out waiting for holder-v1.json");
        while Instant::now() < deadline {
            if let Ok(d) = read_discovery(&path)
                && d.v == PROTOCOL_VERSION
                && !wait_process_exit(d.pid, Duration::ZERO)
            {
                match Self::connect_discovery(d) {
                    Ok(client) => return Ok(client),
                    Err(err) => last_err = err,
                }
            }
            if wait_process_exit(pid, Duration::from_millis(50)) {
                // Another holder may have won the mutex race; try once more before failing.
                if let Ok(client) = Self::connect_existing(data_dir) {
                    return Ok(client);
                }
                bail!("holder pid {pid} exited before becoming ready: {last_err:#}");
            }
        }
        Err(last_err).context("timed out connecting to spawned omp-pty-holder-v1")
    }

    /// Connect directly to a known `HolderDiscovery` (also used by unit tests).
    pub fn connect_discovery(discovery: HolderDiscovery) -> Result<Self> {
        let token_key = Arc::new(b64url_decode(&discovery.token).context("decode holder token")?);
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .thread_name("pty-holder-io")
            .build()
            .context("build holder client runtime")?;
        let handle = rt.handle().clone();

        let pipe_path = full_pipe_path(&discovery.pipe);
        let key_clone = token_key.clone();
        let (conn_tx, conn_rx) = std::sync::mpsc::sync_channel(1);
        handle.spawn(async move {
            let res = tokio::time::timeout(
                CONNECT_TIMEOUT,
                open_and_auth(&pipe_path, &key_clone, "control", None),
            )
            .await
            .context("control pipe connect timeout")
            .and_then(|r| r);
            let _ = conn_tx.send(res);
        });
        let pipe = match conn_rx.recv() {
            Ok(Ok(p)) => p,
            Ok(Err(err)) => {
                rt.shutdown_background();
                return Err(err);
            }
            Err(_) => {
                rt.shutdown_background();
                bail!("holder client runtime stopped during connect");
            }
        };
        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Vec<u8>>();
        let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));
        let exits: ExitWatchMap = Arc::new(Mutex::new(HashMap::new()));
        let (connected_tx, _) = watch::channel(true);
        let connected = Arc::new(connected_tx);

        let (mut reader, mut writer) = tokio::io::split(pipe);
        rt.spawn(async move {
            while let Some(payload) = out_rx.recv().await {
                if crate::protocol::write_frame(&mut writer, FRAME_JSON, &payload)
                    .await
                    .is_err()
                {
                    break;
                }
            }
        });

        {
            let pending = pending.clone();
            let exits = exits.clone();
            let connected = connected.clone();
            rt.spawn(async move {
                loop {
                    let msg = match read_json(&mut reader).await {
                        Ok(Some(v)) => v,
                        Ok(None) | Err(_) => break,
                    };
                    if msg.get("event").is_some() {
                        if let Ok(ev) = serde_json::from_value::<ControlEvent>(msg)
                            && ev.event == "pty_exit"
                            && let Some(pty_id) = ev
                                .params
                                .get("ptyId")
                                .and_then(Value::as_u64)
                                .and_then(|n| u32::try_from(n).ok())
                        {
                            let code = ev
                                .params
                                .get("code")
                                .and_then(Value::as_u64)
                                .and_then(|n| u32::try_from(n).ok());
                            let tx = lock(&exits)
                                .entry(pty_id)
                                .or_insert_with(|| watch::channel(None).0)
                                .clone();
                            let _ = tx.send(Some(code));
                        }
                    } else if let Ok(resp) = serde_json::from_value::<ControlResponse>(msg) {
                        if let Some(tx) = lock(&pending).remove(&resp.id) {
                            let res = if resp.ok {
                                Ok(resp.result.unwrap_or(Value::Null))
                            } else {
                                Err(anyhow!(
                                    "{}",
                                    resp.error.unwrap_or_else(|| "holder error".into())
                                ))
                            };
                            let _ = tx.send(res);
                        }
                    }
                }
                let _ = connected.send(false);
                // Fail any in-flight RPCs on disconnect.
                let mut p = lock(&pending);
                for (_, tx) in p.drain() {
                    let _ = tx.send(Err(anyhow!("holder control pipe disconnected")));
                }
            });
        }

        Ok(Self {
            rt: Some(rt),
            handle,
            discovery,
            token_key,
            out_tx,
            pending,
            next_id: AtomicU64::new(1),
            exits,
            connected,
        })
    }

    pub fn pid(&self) -> u32 {
        self.discovery.pid
    }

    pub fn is_connected(&self) -> bool {
        *self.connected.borrow()
    }

    pub fn call(&self, method: &str, params: Value) -> Result<Value> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let req = ControlRequest {
            id,
            method: method.to_owned(),
            params,
        };
        let bytes = serde_json::to_vec(&req).context("serialize request")?;
        let (tx, rx) = oneshot::channel();
        lock(&self.pending).insert(id, tx);
        if self.out_tx.send(bytes).is_err() {
            lock(&self.pending).remove(&id);
            bail!("holder control pipe closed");
        }
        // Wait via a std::sync::mpsc channel bridged on our dedicated runtime so callers on any
        // thread (including another tokio worker thread) never hit `block_on` nesting panics.
        let (done_tx, done_rx) = std::sync::mpsc::sync_channel(1);
        let pending = self.pending.clone();
        self.handle.spawn(async move {
            let res = match tokio::time::timeout(CALL_TIMEOUT, rx).await {
                Ok(Ok(r)) => r,
                Ok(Err(_)) => Err(anyhow!("holder control pipe closed")),
                Err(_) => {
                    lock(&pending).remove(&id);
                    Err(anyhow!("holder RPC timed out"))
                }
            };
            let _ = done_tx.send(res);
        });
        done_rx
            .recv()
            .map_err(|_| anyhow!("holder client runtime stopped"))?
    }

    /// Fire-and-forget control RPC (used for high-frequency `write`, `set_emulator_attached`).
    pub fn send_no_wait(&self, method: &str, params: Value) -> Result<()> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let req = ControlRequest {
            id,
            method: method.to_owned(),
            params,
        };
        let bytes = serde_json::to_vec(&req).context("serialize request")?;
        self.out_tx
            .send(bytes)
            .map_err(|_| anyhow!("holder control pipe closed"))
    }

    pub fn ping(&self) -> Result<u32> {
        let v = self.call("ping", json!({}))?;
        let pid = v
            .get("pid")
            .and_then(Value::as_u64)
            .and_then(|n| u32::try_from(n).ok())
            .context("ping missing pid")?;
        Ok(pid)
    }

    pub fn spawn(&self, params: SpawnParams) -> Result<(SpawnResult, watch::Receiver<Option<Option<u32>>>)> {
        let v = self.call("spawn", serde_json::to_value(params)?)?;
        let res: SpawnResult = serde_json::from_value(v).context("parse spawn result")?;
        let rx = self.exit_watch(res.pty_id);
        Ok((res, rx))
    }

    pub fn list(&self) -> Result<Vec<HolderPtyInfo>> {
        let v = self.call("list", json!({}))?;
        serde_json::from_value(v).context("parse list result")
    }

    pub fn write(&self, pty_id: u32, data: &[u8]) -> Result<()> {
        self.call("write", json!({"ptyId": pty_id, "dataB64": B64.encode(data)}))?;
        Ok(())
    }

    pub fn resize(&self, pty_id: u32, cols: u16, rows: u16) -> Result<()> {
        self.call("resize", json!({"ptyId": pty_id, "cols": cols, "rows": rows}))?;
        Ok(())
    }

    pub fn kill(&self, pty_id: u32) -> Result<()> {
        self.call("kill", json!({"ptyId": pty_id}))?;
        Ok(())
    }

    pub fn remove(&self, pty_id: u32) -> Result<()> {
        let _ = self.call("remove", json!({"ptyId": pty_id}))?;
        lock(&self.exits).remove(&pty_id);
        Ok(())
    }

    pub fn snapshot(&self, pty_id: u32) -> Result<(Vec<u8>, u64)> {
        let v = self.call("snapshot", json!({"ptyId": pty_id}))?;
        let b64 = v
            .get("dataB64")
            .and_then(Value::as_str)
            .context("snapshot missing dataB64")?;
        let total = v
            .get("total")
            .and_then(Value::as_u64)
            .context("snapshot missing total")?;
        let bytes = B64.decode(b64).context("decode snapshot dataB64")?;
        Ok((bytes, total))
    }

    pub fn set_emulator_attached(&self, pty_id: u32, attached: bool) -> Result<()> {
        self.send_no_wait(
            "set_emulator_attached",
            json!({"ptyId": pty_id, "attached": attached}),
        )
    }

    pub fn find_in_tree(&self, pty_id: u32, candidates: &[u32]) -> Result<Option<u32>> {
        let v = self.call(
            "find_in_tree",
            json!({"ptyId": pty_id, "candidates": candidates}),
        )?;
        Ok(v.get("pid")
            .and_then(Value::as_u64)
            .and_then(|n| u32::try_from(n).ok()))
    }

    pub fn contain_tree(&self, pty_id: u32, pid: u32) -> Result<bool> {
        let v = self.call("contain_tree", json!({"ptyId": pty_id, "pid": pid}))?;
        Ok(v.get("contained").and_then(Value::as_bool).unwrap_or(false))
    }

    pub fn reserve_ids(&self, first: u32) -> Result<()> {
        self.call("reserve_ids", json!({"first": first}))?;
        Ok(())
    }

    pub fn next_id(&self) -> Result<u32> {
        let v = self.call("next_id", json!({}))?;
        let next = v
            .get("nextId")
            .and_then(Value::as_u64)
            .and_then(|n| u32::try_from(n).ok())
            .context("next_id missing nextId")?;
        Ok(next)
    }

    /// Explicitly shut down the holder daemon and kill all of its PTYs (app Quit / uninstall).
    pub fn shutdown(&self) -> Result<()> {
        let _ = self.call("shutdown", json!({}))?;
        Ok(())
    }

    /// Watch channel for a PTY's exit (populated from `pty_exit` events on the control pipe).
    pub fn exit_watch(&self, pty_id: u32) -> watch::Receiver<Option<Option<u32>>> {
        let mut exits = lock(&self.exits);
        exits
            .entry(pty_id)
            .or_insert_with(|| watch::channel(None).0)
            .subscribe()
    }

    /// Seed an exit watch as already exited (used when re-adopting an exited PTY).
    pub fn seed_exited(&self, pty_id: u32, code: Option<u32>) {
        let mut exits = lock(&self.exits);
        let tx = exits
            .entry(pty_id)
            .or_insert_with(|| watch::channel(Some(code)).0);
        let _ = tx.send(Some(code));
    }

    /// Open a dedicated `stream` pipe connection for gap-free scrollback snapshot + live events.
    pub fn subscribe(&self, pty_id: u32) -> Result<(Vec<u8>, broadcast::Receiver<PtyEvent>)> {
        let pipe_path = full_pipe_path(&self.discovery.pipe);
        let key = self.token_key.clone();
        let (done_tx, done_rx) = std::sync::mpsc::sync_channel(1);
        let rt = self.handle.clone();

        self.handle.spawn(async move {
            let res = async {
                let mut pipe = tokio::time::timeout(
                    CONNECT_TIMEOUT,
                    open_and_auth(&pipe_path, &key, "stream", Some(pty_id)),
                )
                .await
                .context("stream pipe connect timeout")??;

                let mut snapshot = Vec::new();
                loop {
                    let Some((kind, payload)) = read_frame(&mut pipe).await? else {
                        bail!("stream closed before snapshot_end");
                    };
                    if kind == FRAME_BINARY {
                        snapshot.extend_from_slice(&payload);
                    } else if kind == FRAME_JSON {
                        let v: Value = serde_json::from_slice(&payload)?;
                        if v.get("type").and_then(Value::as_str) == Some("snapshot_end") {
                            break;
                        }
                        if let Some(err) = v.get("error").and_then(Value::as_str) {
                            bail!("stream error: {err}");
                        }
                    }
                }

                let (tx, rx) = broadcast::channel(STREAM_EVENT_CAPACITY);
                rt.spawn(async move {
                    loop {
                        let Ok(Some((kind, payload))) = read_frame(&mut pipe).await else {
                            break;
                        };
                        if kind == FRAME_BINARY {
                            if tx.send(PtyEvent::Output(Bytes::from(payload))).is_err() {
                                // All receivers dropped; close the stream pipe.
                                break;
                            }
                        } else if kind == FRAME_JSON {
                            if let Ok(v) = serde_json::from_slice::<Value>(&payload) {
                                match v.get("type").and_then(Value::as_str) {
                                    Some("exit") => {
                                        let code = v
                                            .get("code")
                                            .and_then(Value::as_u64)
                                            .and_then(|n| u32::try_from(n).ok());
                                        let _ = tx.send(PtyEvent::Exit(code));
                                        break;
                                    }
                                    Some("lagged") => break,
                                    _ => {}
                                }
                            }
                        }
                    }
                });

                Ok((snapshot, rx))
            }
            .await;
            let _ = done_tx.send(res);
        });

        done_rx
            .recv()
            .map_err(|_| anyhow!("holder client runtime stopped"))?
    }
}

pub fn read_discovery(path: &Path) -> Result<HolderDiscovery> {
    let bytes = std::fs::read(path).with_context(|| format!("read {}", path.display()))?;
    serde_json::from_slice(&bytes).with_context(|| format!("parse {}", path.display()))
}

async fn open_pipe(pipe_path: &str) -> Result<NamedPipeClient> {
    let deadline = Instant::now() + CONNECT_TIMEOUT;
    loop {
        match ClientOptions::new().open(pipe_path) {
            Ok(client) => return Ok(client),
            Err(err) if err.raw_os_error() == Some(231) && Instant::now() < deadline => {
                // ERROR_PIPE_BUSY: wait briefly and retry.
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            Err(err) => return Err(err).with_context(|| format!("open pipe {pipe_path}")),
        }
    }
}

async fn open_and_auth(
    pipe_path: &str,
    token_key: &[u8],
    role: &str,
    pty_id: Option<u32>,
) -> Result<NamedPipeClient> {
    let mut pipe = open_pipe(pipe_path).await?;
    let Some(challenge) = read_json(&mut pipe).await? else {
        bail!("holder closed before challenge");
    };
    if challenge.get("type").and_then(Value::as_str) != Some("challenge") {
        bail!("expected challenge from holder");
    }
    let v = challenge.get("v").and_then(Value::as_u64).unwrap_or(0) as u32;
    if v != PROTOCOL_VERSION {
        bail!("holder protocol version mismatch: got v{v}, expected v{PROTOCOL_VERSION}");
    }
    let server_nonce = challenge
        .get("nonce")
        .and_then(Value::as_str)
        .context("challenge missing nonce")?;

    let client_nonce = random_b64url32();
    let mac = hmac_hex(token_key, &format!("client|{role}|{server_nonce}"));
    let mut auth = json!({
        "type": "auth",
        "role": role,
        "nonce": client_nonce,
        "mac": mac,
    });
    if let Some(id) = pty_id {
        auth["ptyId"] = json!(id);
    }
    write_json(&mut pipe, &auth).await?;

    let Some(welcome) = read_json(&mut pipe).await? else {
        bail!("holder closed before welcome");
    };
    if welcome.get("type").and_then(Value::as_str) != Some("welcome") {
        let msg = welcome
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("auth rejected");
        bail!("holder rejected auth: {msg}");
    }
    let server_mac = welcome
        .get("mac")
        .and_then(Value::as_str)
        .context("welcome missing mac")?;
    if !hmac_verify(
        token_key,
        &format!("holder|{role}|{client_nonce}"),
        server_mac,
    ) {
        bail!("holder failed mutual authentication");
    }
    Ok(pipe)
}
