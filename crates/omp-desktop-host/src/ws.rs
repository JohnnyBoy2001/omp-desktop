//! Host ⇄ GUI WebSocket server (`ws://127.0.0.1:<port>/v1?token=<token>`).

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};

use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use omp_history::{TranscriptOptions, TranscriptPage};
use omp_pty::PtyEvent;
use serde_json::{Value, json};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{broadcast, mpsc};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::handshake::server::{
    Callback, ErrorResponse, Request, Response,
};
use tokio_tungstenite::tungstenite::http::StatusCode;

use crate::hub::{ApproveError, Hub};
use crate::restore::{IdleWait, RestoreAck, RestorePhase};
use crate::secrets::constant_time_eq;
use crate::sessions::LiveSession;
use crate::visibility::{self, Policy};

pub const ALLOWED_ORIGINS: &[&str] = &[
    "http://tauri.localhost",
    "https://tauri.localhost",
    "tauri://localhost",
    "http://localhost:1420",
];

/// `http://localhost:<OMP_DESKTOP_DEV_PORT>`: the origin of a Vite dev server on a non-default port.
/// Read once from the host's environment; unset or unparsable adds nothing.
static DEV_ORIGIN: LazyLock<Option<String>> = LazyLock::new(|| {
    let port: u16 = std::env::var("OMP_DESKTOP_DEV_PORT").ok()?.parse().ok()?;
    Some(dev_origin(port))
});

/// The origin a browser sends for a page served from `localhost:<port>` over http: the default
/// port 80 is omitted.
fn dev_origin(port: u16) -> String {
    if port == 80 {
        "http://localhost".to_owned()
    } else {
        format!("http://localhost:{port}")
    }
}

fn origin_allowed(origin: &str, dev_origin: Option<&str>) -> bool {
    ALLOWED_ORIGINS.contains(&origin) || dev_origin == Some(origin)
}

/// The `Origin`s the local Collab relay allows: the installed GUI's (`tauri.localhost`,
/// `tauri://localhost`); the dev-server origins (`http://localhost:1420`, [`DEV_ORIGIN`]) only in
/// debug builds, so on a release host no local web page on those ports can use the relay.
pub fn relay_origins() -> Vec<String> {
    relay_origins_for(cfg!(debug_assertions), DEV_ORIGIN.as_deref())
}

fn relay_origins_for(dev_build: bool, dev_origin: Option<&str>) -> Vec<String> {
    ALLOWED_ORIGINS
        .iter()
        .copied()
        .filter(|o| dev_build || !o.starts_with("http://localhost"))
        .chain(dev_origin.filter(|_| dev_build))
        .map(str::to_owned)
        .collect()
}

const PTY_OUTPUT: u8 = 1;
const PTY_INPUT: u8 = 2;
/// Snapshot replay is split into frames of at most this many payload bytes.
const SNAPSHOT_FRAME: usize = 256 * 1024;
/// Re-scan session files at most this often for `history.list`.
const HISTORY_REFRESH: Duration = Duration::from_secs(2);
/// WebSocket connection ids (per-GUI `ui.viewing` state).
static NEXT_CONN: AtomicU64 = AtomicU64::new(1);

/// What a connection is, from its `client` query parameter.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Client {
    /// No (or any other) `client`: a GUI.
    Gui,
    /// `client=activation`: a short-lived second host process forwarding a toast click.
    Activation,
    /// `client=skill`: the `desktop_models` tool inside an omp session. Not a GUI, no events,
    /// only [`SKILL_METHODS`].
    Skill,
}

impl Client {
    fn from_query(client: Option<&str>) -> Client {
        match client {
            Some("activation") => Client::Activation,
            Some("skill") => Client::Skill,
            _ => Client::Gui,
        }
    }

    /// Whether this client may call `method`: a skill only reads the model catalog and policy and
    /// proposes; approving, settings and everything else stay with the GUI.
    fn allows(self, method: &str) -> bool {
        self != Client::Skill || SKILL_METHODS.contains(&method)
    }
}

const SKILL_METHODS: &[&str] = &[
    "models.catalog",
    "models.visibility.get",
    "models.visibility.propose",
];

#[derive(Debug)]
struct ApiError {
    code: String,
    message: String,
}

impl ApiError {
    fn new(code: &str, message: impl Into<String>) -> ApiError {
        ApiError {
            code: code.into(),
            message: message.into(),
        }
    }

    fn bad_request(message: impl Into<String>) -> ApiError {
        ApiError::new("bad_request", message)
    }

    fn internal(err: impl std::fmt::Display) -> ApiError {
        ApiError::new("internal", err.to_string())
    }

    /// `history.transcript` failure: `not_found` when the journal is gone (deleted, or omp exited before writing
    /// it) so the GUI can drop the row quietly; `transcript_failed` otherwise.
    fn transcript(err: anyhow::Error) -> ApiError {
        let missing = err.chain().any(|cause| {
            cause
                .downcast_ref::<std::io::Error>()
                .is_some_and(|io| io.kind() == std::io::ErrorKind::NotFound)
        });
        let code = if missing {
            "not_found"
        } else {
            "transcript_failed"
        };
        ApiError::new(code, format!("{err:#}"))
    }
}

/// Serialized `r` payload of a successful response.
type Reply = Result<String, ApiError>;

fn ok(v: Value) -> Reply {
    Ok(v.to_string())
}

pub async fn serve(hub: Arc<Hub>, listener: TcpListener) {
    let mut shutdown = hub.shutdown.subscribe();
    loop {
        let accepted = tokio::select! {
            a = listener.accept() => a,
            _ = shutdown.changed() => return,
        };
        match accepted {
            Ok((stream, peer)) => {
                if !peer.ip().is_loopback() {
                    continue;
                }
                let hub = hub.clone();
                tokio::spawn(async move {
                    if let Err(err) = connection(hub, stream).await {
                        tracing::debug!(%err, "ws connection ended");
                    }
                });
            }
            Err(err) => {
                tracing::warn!(%err, "ws accept failed");
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    }
}

/// Handshake callback: rejection is built only here so check results stay small.
struct Handshake<'a> {
    token: &'a str,
    /// From the `client` query parameter; activations and skills are not GUIs.
    client: &'a mut Client,
}

impl Callback for Handshake<'_> {
    #[allow(clippy::result_large_err)] // signature fixed by tungstenite
    fn on_request(self, req: &Request, resp: Response) -> Result<Response, ErrorResponse> {
        *self.client = Client::from_query(query_param(req, "client"));
        check_handshake(self.token, req)
            .map(|()| resp)
            .map_err(|(status, why)| {
                let mut err = ErrorResponse::new(Some(why.to_owned()));
                *err.status_mut() = status;
                err
            })
    }
}

fn query_param<'r>(req: &'r Request, key: &str) -> Option<&'r str> {
    req.uri()
        .query()?
        .split('&')
        .find_map(|kv| kv.strip_prefix(key)?.strip_prefix('='))
}

/// Path `/v1`, `token` query parameter, and (when present) an allowlisted Origin.
fn check_handshake(token: &str, req: &Request) -> Result<(), (StatusCode, &'static str)> {
    if req.uri().path() != "/v1" {
        return Err((StatusCode::NOT_FOUND, "not found"));
    }
    let presented = query_param(req, "token").unwrap_or("");
    if !constant_time_eq(presented.as_bytes(), token.as_bytes()) {
        return Err((StatusCode::UNAUTHORIZED, "bad token"));
    }
    // Browsers always send Origin; a non-browser local client (token holder) may omit it.
    if let Some(origin) = req.headers().get("origin") {
        let origin = origin.to_str().unwrap_or("");
        if !origin_allowed(origin, DEV_ORIGIN.as_deref()) {
            return Err((StatusCode::FORBIDDEN, "origin not allowed"));
        }
    }
    Ok(())
}

struct Conn {
    id: u64,
    client: Client,
    hub: Arc<Hub>,
    out: mpsc::Sender<Message>,
    attachments: HashMap<u32, JoinHandle<()>>,
}

async fn connection(hub: Arc<Hub>, stream: TcpStream) -> anyhow::Result<()> {
    let _ = stream.set_nodelay(true);
    let token = hub.secrets.token.clone();
    let mut client = Client::Gui;
    let handshake = Handshake {
        token: &token,
        client: &mut client,
    };
    let ws = tokio_tungstenite::accept_hdr_async(stream, handshake).await?;
    // Held until the writer has flushed and closed; host shutdown waits for every guard.
    let _open = hub.ws_conn_guard();
    let (mut sink, mut source) = ws.split();
    let (out, mut out_rx) = mpsc::channel::<Message>(1024);

    let writer = tokio::spawn(async move {
        while let Some(msg) = out_rx.recv().await {
            if sink.send(msg).await.is_err() {
                break;
            }
        }
        let _ = sink.close().await;
    });

    // A skill connection receives no broadcast events (session lists, transcripts, toasts).
    let events = (client != Client::Skill).then(|| {
        let mut rx = hub.subscribe_events();
        let out = out.clone();
        let hub = hub.clone();
        tokio::spawn(async move {
            loop {
                match rx.recv().await {
                    Ok(frame) => {
                        if out.send(Message::text(&*frame)).await.is_err() {
                            return;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(n)) => {
                        tracing::warn!(n, "gui connection lagged; resending session list");
                        let live = serde_json::to_value(&*hub.sessions()).unwrap_or(Value::Null);
                        let frame =
                            json!({"t": "evt", "e": "sessions.changed", "p": {"live": live}});
                        if out.send(Message::text(frame.to_string())).await.is_err() {
                            return;
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => return,
                }
            }
        })
    });

    let is_gui = client == Client::Gui;
    if is_gui {
        hub.gui_client_added();
        tracing::info!("gui connected");
    }
    let mut conn = Conn {
        id: NEXT_CONN.fetch_add(1, Ordering::Relaxed),
        client,
        hub: hub.clone(),
        out,
        attachments: HashMap::new(),
    };
    let mut shutdown = hub.shutdown.subscribe();
    loop {
        let msg = tokio::select! {
            m = source.next() => m,
            _ = shutdown.changed() => {
                if is_gui && hub.gui_quit_requested() {
                    let frame = json!({"t": "evt", "e": "ui.quit", "p": {}}).to_string();
                    let _ = conn.out.send(Message::text(frame)).await;
                }
                break;
            }
        };
        let Some(Ok(msg)) = msg else {
            break;
        };
        match msg {
            Message::Text(text) => conn.request(text.as_str()).await,
            Message::Binary(data) => conn.input(&data),
            Message::Close(_) => break,
            _ => {}
        }
    }
    for (pty_id, task) in conn.attachments.drain() {
        task.abort();
        hub.ptys.detach(pty_id);
    }
    // A closed GUI views nothing: later turn ends mark its sessions unread.
    hub.unread.remove_viewer(conn.id);
    if is_gui {
        hub.gui_client_removed();
        tracing::info!("gui disconnected");
    }
    if let Some(events) = events {
        events.abort();
    }
    drop(conn);
    let _ = writer.await;
    Ok(())
}

fn pty_frame(kind: u8, pty_id: u32, payload: &[u8]) -> Message {
    let mut buf = Vec::with_capacity(5 + payload.len());
    buf.push(kind);
    buf.extend_from_slice(&pty_id.to_be_bytes());
    buf.extend_from_slice(payload);
    Message::Binary(Bytes::from(buf))
}

fn param_u32(p: &Value, key: &str) -> Result<u32, ApiError> {
    p.get(key)
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok())
        .ok_or_else(|| ApiError::bad_request(format!("{key} must be a non-negative integer")))
}

fn param_str<'a>(p: &'a Value, key: &str) -> Result<&'a str, ApiError> {
    p.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::bad_request(format!("{key} must be a string")))
}

/// Optional non-negative integer (absent or null ⇒ `None`).
fn param_opt_usize(p: &Value, key: &str) -> Result<Option<usize>, ApiError> {
    p.get(key)
        .filter(|v| !v.is_null())
        .map(|v| {
            v.as_u64()
                .and_then(|n| usize::try_from(n).ok())
                .ok_or_else(|| {
                    ApiError::bad_request(format!("{key} must be a non-negative integer"))
                })
        })
        .transpose()
}

fn param_size(p: &Value) -> Result<Option<(u16, u16)>, ApiError> {
    let dim = |key| {
        p.get(key)
            .filter(|v| !v.is_null())
            .map(|v| {
                v.as_u64()
                    .and_then(|n| u16::try_from(n).ok())
                    .filter(|n| *n > 0)
                    .ok_or_else(|| ApiError::bad_request(format!("{key} must be 1..65535")))
            })
            .transpose()
    };
    match (dim("cols")?, dim("rows")?) {
        (Some(c), Some(r)) => Ok(Some((c, r))),
        (None, None) => Ok(None),
        _ => Err(ApiError::bad_request("cols and rows go together")),
    }
}

/// `ui.viewing` params: `instanceId` (string or null/absent) and `focused` (boolean).
fn viewing_params(p: &Value) -> Result<(Option<String>, bool), ApiError> {
    let instance_id = match p.get("instanceId") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(_) => return Err(ApiError::bad_request("instanceId must be a string or null")),
    };
    let focused = p
        .get("focused")
        .and_then(Value::as_bool)
        .ok_or_else(|| ApiError::bad_request("focused must be a boolean"))?;
    Ok((instance_id, focused))
}

impl Conn {
    async fn respond(out: &mpsc::Sender<Message>, id: &Value, reply: Reply) {
        let frame = match reply {
            Ok(r) => format!(r#"{{"t":"res","id":{id},"ok":true,"r":{r}}}"#),
            Err(e) => json!({"t": "res", "id": id, "ok": false, "e": {"code": e.code, "message": e.message}})
                .to_string(),
        };
        let _ = out.send(Message::text(frame)).await;
    }

    async fn request(&mut self, text: &str) {
        let Ok(req) = serde_json::from_str::<Value>(text) else {
            return;
        };
        if req.get("t").and_then(Value::as_str) != Some("req") {
            return;
        }
        let id = req.get("id").cloned().unwrap_or(Value::Null);
        let Some(method) = req.get("m").and_then(Value::as_str).map(str::to_owned) else {
            Self::respond(&self.out, &id, Err(ApiError::bad_request("missing m"))).await;
            return;
        };
        let params = req.get("p").cloned().unwrap_or(Value::Null);
        if !self.client.allows(&method) {
            let err = ApiError::new(
                "forbidden",
                format!("{method} is not available to this client"),
            );
            Self::respond(&self.out, &id, Err(err)).await;
            return;
        }
        match method.as_str() {
            // Connection-scoped: ordering of snapshot frames vs. the response matters.
            "pty.attach" => {
                let reply = self.attach(&params).await;
                Self::respond(&self.out, &id, reply).await;
            }
            "pty.detach" => {
                let reply = param_u32(&params, "ptyId").map(|pty_id| {
                    if let Some(task) = self.attachments.remove(&pty_id) {
                        task.abort();
                        self.hub.ptys.detach(pty_id);
                    }
                    "null".to_owned()
                });
                Self::respond(&self.out, &id, reply).await;
            }
            // Connection-scoped and ordered: what this GUI shows (selected session, window
            // focused and visible). A shown session's unread mark clears.
            "ui.viewing" => {
                let reply = viewing_params(&params).map(|(instance_id, focused)| {
                    if self.hub.unread.set_viewing(self.id, instance_id, focused) {
                        self.hub.mark_dirty();
                    }
                    "null".to_owned()
                });
                Self::respond(&self.out, &id, reply).await;
            }
            _ => {
                let hub = self.hub.clone();
                let out = self.out.clone();
                let client = self.client;
                tokio::spawn(async move {
                    let reply = dispatch(&hub, client, &method, params).await;
                    Self::respond(&out, &id, reply).await;
                });
            }
        }
    }

    fn input(&self, data: &[u8]) {
        if self.client == Client::Skill || data.len() < 5 || data[0] != PTY_INPUT {
            return;
        }
        let pty_id = u32::from_be_bytes([data[1], data[2], data[3], data[4]]);
        if let Err(err) = self.hub.ptys.write(pty_id, &data[5..]) {
            tracing::debug!(pty_id, %err, "pty input dropped");
        }
    }

    async fn attach(&mut self, p: &Value) -> Reply {
        let pty_id = param_u32(p, "ptyId")?;
        if self.hub.ptys.get(pty_id).is_none() {
            return Err(ApiError::new("not_found", format!("no pty {pty_id}")));
        }
        if let Some((cols, rows)) = param_size(p)? {
            // An exited PTY cannot resize; attaching to its scrollback is still allowed.
            let _ = self.hub.ptys.resize(pty_id, cols, rows);
        }
        if let Some(task) = self.attachments.remove(&pty_id) {
            task.abort();
            self.hub.ptys.detach(pty_id);
        }
        let (snapshot, rx) = self
            .hub
            .ptys
            .subscribe(pty_id)
            .map_err(|e| ApiError::new("not_found", e.to_string()))?;
        self.hub.ptys.attach(pty_id);
        for chunk in snapshot.chunks(SNAPSHOT_FRAME) {
            if self
                .out
                .send(pty_frame(PTY_OUTPUT, pty_id, chunk))
                .await
                .is_err()
            {
                break;
            }
        }
        let task = tokio::spawn(forward_pty(self.hub.clone(), self.out.clone(), pty_id, rx));
        self.attachments.insert(pty_id, task);
        Ok("null".into())
    }
}

/// Live PTY output → this connection. A lagging receiver is resynced with a terminal reset
/// plus a fresh scrollback snapshot.
async fn forward_pty(
    hub: Arc<Hub>,
    out: mpsc::Sender<Message>,
    pty_id: u32,
    mut rx: broadcast::Receiver<PtyEvent>,
) {
    loop {
        match rx.recv().await {
            Ok(PtyEvent::Output(bytes)) => {
                if out
                    .send(pty_frame(PTY_OUTPUT, pty_id, &bytes))
                    .await
                    .is_err()
                {
                    return;
                }
            }
            Ok(PtyEvent::Exit(_)) | Err(broadcast::error::RecvError::Closed) => return,
            Err(broadcast::error::RecvError::Lagged(_)) => {
                let Ok((snapshot, fresh)) = hub.ptys.subscribe(pty_id) else {
                    return;
                };
                rx = fresh;
                if out
                    .send(pty_frame(PTY_OUTPUT, pty_id, b"\x1bc"))
                    .await
                    .is_err()
                {
                    return;
                }
                for chunk in snapshot.chunks(SNAPSHOT_FRAME) {
                    if out
                        .send(pty_frame(PTY_OUTPUT, pty_id, chunk))
                        .await
                        .is_err()
                    {
                        return;
                    }
                }
            }
        }
    }
}

fn bridge_timeout(method: &str) -> Duration {
    match method {
        "compact" => Duration::from_secs(300),
        "prompt" | "command.run" => Duration::from_secs(60),
        _ => Duration::from_secs(30),
    }
}

async fn dispatch(hub: &Arc<Hub>, client: Client, method: &str, p: Value) -> Reply {
    match method {
        "sessions.list" => {
            let live = serde_json::to_string(&*hub.sessions()).map_err(ApiError::internal)?;
            Ok(format!(r#"{{"live":{live}}}"#))
        }
        "session.link" => session_link(hub, &p).await,
        "bridge.call" => {
            let instance_id = param_str(&p, "instanceId")?;
            let bridge_method = param_str(&p, "method")?;
            let params = p.get("params").cloned().unwrap_or_else(|| json!({}));
            let session = hub
                .session(instance_id)
                .ok_or_else(|| ApiError::new("not_found", "no such live session"))?;
            let conn = session
                .bridge_conn
                .ok_or_else(|| ApiError::new("no_bridge", "session has no bridge connected"))?;
            // The user ends the session: its PTY's exit is not a crash.
            if let (Some(pty_id), "session.shutdown") = (session.pty_id, bridge_method) {
                hub.ptys.expect_exit(pty_id);
            }
            hub.bridges
                .call(conn, bridge_method, params, bridge_timeout(bridge_method))
                .await
                .map(|r| r.to_string())
                .map_err(|e| ApiError::new(&e.code, e.message))
        }
        "pty.spawnOmp" => {
            let cwd = PathBuf::from(param_str(&p, "cwd")?);
            let profile = p
                .get("profile")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or("default");
            let resume = p.get("resume").and_then(Value::as_str);
            let size = param_size(&p)?;
            crate::broker::before_launch(hub, profile).await;
            if crate::update_gate::full_update_active(&hub.cfg.paths.data_dir) {
                // The update ends by restarting the host, which would end a host-owned PTY.
                let pid = hub
                    .spawn_omp_external(&cwd, profile, resume)
                    .map_err(|e| ApiError::new("spawn_failed", format!("{e:#}")))?;
                return ok(json!({"ptyId": null, "pid": pid, "external": true}));
            }
            let pty_id = hub
                .spawn_omp(&cwd, profile, resume, size)
                .map_err(|e| ApiError::new("spawn_failed", format!("{e:#}")))?;
            ok(json!({"ptyId": pty_id}))
        }
        "pty.spawnShell" => {
            let cwd = PathBuf::from(param_str(&p, "cwd")?);
            let pty_id = hub
                .spawn_shell(&cwd, param_size(&p)?, Vec::new())
                .map_err(|e| ApiError::new("spawn_failed", format!("{e:#}")))?;
            ok(json!({"ptyId": pty_id}))
        }
        "pty.list" => serde_json::to_string(&hub.pty_infos()).map_err(ApiError::internal),
        "pty.resize" => {
            let pty_id = param_u32(&p, "ptyId")?;
            let (cols, rows) =
                param_size(&p)?.ok_or_else(|| ApiError::bad_request("cols and rows required"))?;
            hub.ptys
                .resize(pty_id, cols, rows)
                .map_err(|e| ApiError::new("not_found", e.to_string()))?;
            Ok("null".into())
        }
        "pty.kill" => {
            let pty_id = param_u32(&p, "ptyId")?;
            hub.ptys
                .kill(pty_id)
                .map_err(|e| ApiError::new("not_found", e.to_string()))?;
            hub.mark_dirty();
            Ok("null".into())
        }
        "pty.moveToTerminal" => {
            let pty_id = param_u32(&p, "ptyId")?;
            let moved = hub
                .move_to_terminal(pty_id)
                .await
                .map_err(|e| ApiError::new(e.code, e.message))?;
            ok(json!({
                "pid": moved.pid,
                "resumed": if moved.restore { "restore" } else { "resume" },
            }))
        }
        "history.list" => history_list(hub, &p).await,
        "history.transcript" => {
            let path = PathBuf::from(param_str(&p, "path")?);
            // Optional window of the branch: `limit` entries ending before position `before`.
            let before = param_opt_usize(&p, "before")?;
            let limit = param_opt_usize(&p, "limit")?;
            if limit == Some(0) {
                return Err(ApiError::bad_request("limit must be at least 1"));
            }
            let page = (before.is_some() || limit.is_some()).then(|| TranscriptPage {
                before,
                limit: limit.unwrap_or(usize::MAX),
            });
            let hub = hub.clone();
            tokio::task::spawn_blocking(move || {
                let state = hub.history.lock().unwrap_or_else(|e| e.into_inner());
                let t = omp_history::read_transcript(
                    &path,
                    state.index.stores(),
                    TranscriptOptions {
                        page,
                        ..TranscriptOptions::default()
                    },
                )
                .map_err(ApiError::transcript)?;
                serde_json::to_string(&t).map_err(ApiError::internal)
            })
            .await
            .map_err(ApiError::internal)?
        }
        "session.imageBlob" => {
            let instance_id = param_str(&p, "instanceId")?;
            let hash = param_str(&p, "hash")?.to_owned();
            let session = hub
                .session(instance_id)
                .filter(|session| session.status == "live")
                .ok_or_else(|| ApiError::new("not_found", "no such live session"))?;
            // Reading a transcript image does not require control or a writable Collab guest.
            let dir = session
                .bridge_conn
                .zip(session.session_id.as_deref())
                .and_then(|(conn, id)| hub.bridges.image_agent_dir(conn, session.pid, id))
                .ok_or_else(|| {
                    ApiError::new("no_bridge", "session has no current bridge image store")
                })?;
            tokio::task::spawn_blocking(move || {
                let image = omp_history::read_image_blob(&dir, &hash)
                    .map_err(|error| ApiError::bad_request(error.to_string()))?;
                serde_json::to_string(&image).map_err(ApiError::internal)
            })
            .await
            .map_err(ApiError::internal)?
        }
        "settings.get" => ok(hub.settings.get()),
        "settings.set" => {
            let settings = p
                .get("settings")
                .cloned()
                .ok_or_else(|| ApiError::bad_request("settings required"))?;
            hub.set_settings(settings)
                .map_err(|e| ApiError::bad_request(format!("{e:#}")))?;
            Ok("null".into())
        }
        // Model visibility (docs/host.md#model-visibility).
        "models.catalog" => {
            let (catalog, source) = session_catalog(hub, &p).await?;
            let (policy, policy_error) = hub.visibility_policy();
            let mut result = catalog_result(catalog, &policy, source)?;
            if let Some(error) = policy_error {
                result["policyError"] = Value::String(error);
            }
            ok(result)
        }
        "models.visibility.get" => ok(hub.visibility_state()),
        "models.visibility.preview" => ok(visibility_preview(hub, &p).await?.2),
        "models.visibility.propose" => visibility_propose(hub, client, &p).await,
        "models.visibility.approve" => {
            if client != Client::Gui {
                return Err(ApiError::new(
                    "forbidden",
                    "only OMP Desktop approves model visibility",
                ));
            }
            let id = param_str(&p, "proposalId")?;
            match hub.approve_visibility(id) {
                Ok(policy) => ok(json!({"policy": policy})),
                Err(ApproveError::NotFound) => Err(ApiError::new(
                    "not_found",
                    format!("no pending model visibility proposal {id}"),
                )),
                Err(ApproveError::Stale) => Err(ApiError::new(
                    "stale_proposal",
                    "the approved model visibility changed after this proposal was made; it was \
                     discarded, preview the change again",
                )),
                Err(ApproveError::Save(err)) => {
                    Err(ApiError::internal(format!("cannot save settings: {err:#}")))
                }
            }
        }
        "models.visibility.dismiss" => {
            let id = param_str(&p, "proposalId")?;
            if !hub.dismiss_visibility(id) {
                return Err(ApiError::new(
                    "not_found",
                    format!("no pending model visibility proposal {id}"),
                ));
            }
            Ok("null".into())
        }
        "broker.status" => serde_json::to_string(&hub.broker.status()).map_err(ApiError::internal),
        // Every profile's accounts with their 5-hour/7-day windows (live `omp usage` runs).
        "usage.accounts" => {
            let force = p.get("force").and_then(Value::as_bool).unwrap_or(false);
            let usage = crate::usage::accounts(hub, force)
                .await
                .map_err(|e| ApiError::new("spawn_failed", format!("{e:#}")))?;
            serde_json::to_string(&usage).map_err(ApiError::internal)
        }
        // Skill grouping (cached + instant local fallback, optional background LLM upgrade).
        "skills.classify" => {
            let req: crate::skills::ClassifyRequest =
                serde_json::from_value(p).map_err(|e| ApiError::bad_request(e.to_string()))?;
            let resp = hub.skills.classify(hub, req);
            serde_json::to_string(&resp).map_err(ApiError::internal)
        }
        "host.info" => ok(json!({
            "version": env!("CARGO_PKG_VERSION"),
            "commit": crate::config::build_commit(),
            "dirty": crate::config::build_dirty(),
            "pid": std::process::id(),
            "ompPath": hub.omp_path(),
            "shellPath": hub.shell_path().ok(),
            "bridgePath": hub.bridge_path(),
            "dataDir": hub.cfg.paths.data_dir,
            "guiConnects": hub.gui_connects(),
            "localRelay": hub.relay.as_ref().map(omp_relay::RelayHandle::status),
            "holderProtocol": hub.ptys.has_holder().then_some(omp_pty_holder::PROTOCOL_VERSION),
            "holderPid": hub.ptys.holder_pid(),
        })),
        // Internal: toast activation / `--open` forwarded from a second host process.
        "host.activate" => {
            hub.activate(p.get("instanceId").and_then(Value::as_str));
            Ok("null".into())
        }
        // Internal: `omp-desktop-host --quit` (installer upgrade/uninstall). Same as tray Quit:
        // connected GUIs get `ui.quit` so none relaunches the host, then the host shuts down.
        // `restore: true` first saves the sessions for the next start (while the GUIs' `ui.viewing`
        // selection still exists). A failed save does not quit: the reply says `saved: false` and
        // the host keeps running with its PTYs, so the caller can retry or quit without restore.
        "host.quit" => {
            if p.get("detach").and_then(Value::as_bool) == Some(true) && hub.ptys.has_holder() {
                tracing::info!(
                    "detach-quit requested by a second host process; preserving holder PTYs"
                );
                hub.request_detach_shutdown();
                hub.request_gui_quit();
                let _ = hub.shutdown.send(true);
                return ok(json!({"detached": true}));
            }
            let ack = if p.get("restore").and_then(Value::as_bool) == Some(true) {
                let idle = p
                    .get("idle")
                    .and_then(|v| serde_json::from_value::<IdleWait>(v.clone()).ok());
                let saver = hub.clone();
                let ack = tokio::task::spawn_blocking(move || crate::restore::save(&saver, idle))
                    .await
                    .unwrap_or_else(|err| RestoreAck {
                        saved: false,
                        omp: 0,
                        shells: 0,
                        error: Some(err.to_string()),
                    });
                Some(ack)
            } else {
                None
            };
            if let Some(ack) = ack.as_ref().filter(|ack| !ack.saved) {
                tracing::warn!(
                    "quit requested by a second host process: not quitting, the restore save failed"
                );
                return ok(json!({"restore": ack}));
            }
            tracing::info!(
                restore = ack.is_some(),
                "quit requested by a second host process"
            );
            hub.request_gui_quit();
            let _ = hub.shutdown.send(true);
            match ack {
                Some(ack) => ok(json!({"restore": ack})),
                None => Ok("null".into()),
            }
        }
        // The startup restore's report (waits until it finished); `null` without one this run.
        "host.restore" => {
            let mut phases = hub.restore.subscribe();
            let report = phases
                .wait_for(|phase| matches!(phase, RestorePhase::Done(_)))
                .await
                .map(|phase| match &*phase {
                    RestorePhase::Done(report) => report.clone(),
                    RestorePhase::Pending => None,
                })
                .map_err(ApiError::internal)?;
            match report {
                Some(report) => serde_json::to_string(&*report).map_err(ApiError::internal),
                None => Ok("null".into()),
            }
        }
        _ => Err(ApiError::new(
            "unknown_method",
            format!("unknown method {method}"),
        )),
    }
}

/// The live session a `models.*` request names: `instanceId`, or `pid` (the calling omp process:
/// the skill tool's own session) with an optional `sessionId` to tell rows of one pid apart.
fn catalog_session(hub: &Hub, p: &Value) -> Result<LiveSession, ApiError> {
    match p.get("instanceId") {
        None | Some(Value::Null) => {}
        Some(Value::String(id)) => {
            return hub
                .session(id)
                .ok_or_else(|| ApiError::new("not_found", "no such live session"));
        }
        Some(_) => return Err(ApiError::bad_request("instanceId must be a string")),
    }
    let pid = match p.get("pid") {
        None | Some(Value::Null) => {
            return Err(ApiError::bad_request("instanceId or pid required"));
        }
        Some(v) => v
            .as_u64()
            .and_then(|n| u32::try_from(n).ok())
            .ok_or_else(|| ApiError::bad_request("pid must be a non-negative integer"))?,
    };
    let session_id = match p.get("sessionId") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.as_str()),
        Some(_) => return Err(ApiError::bad_request("sessionId must be a string")),
    };
    let sessions = hub.sessions();
    let mut found = sessions.iter().filter(|s| {
        s.pid == pid && session_id.is_none_or(|id| s.session_id.as_deref() == Some(id))
    });
    match (found.next(), found.next()) {
        (Some(session), None) => Ok(session.clone()),
        (None, _) => Err(ApiError::new(
            "not_found",
            format!("no live session for pid {pid}"),
        )),
        (Some(_), Some(_)) => Err(ApiError::bad_request(format!(
            "several live sessions have pid {pid}; pass sessionId"
        ))),
    }
}

/// The named session's bridge `model.list` result (omp's cached catalog: no discovery, no
/// provider calls) and the catalog's `source`.
async fn session_catalog(hub: &Arc<Hub>, p: &Value) -> Result<(Value, Value), ApiError> {
    let session = catalog_session(hub, p)?;
    let conn = session.bridge_conn.ok_or_else(|| {
        ApiError::new(
            "no_bridge",
            "session has no bridge connected; its model catalog is unavailable",
        )
    })?;
    let catalog = hub
        .bridges
        .call(conn, "model.list", json!({}), bridge_timeout("model.list"))
        .await
        .map_err(|e| ApiError::new(&e.code, e.message))?;
    let source = json!({
        "instanceId": session.instance_id,
        "profile": session.profile,
        "cwd": session.cwd,
        "label": crate::hub::toast_title(session.name.as_deref(), Some(session.cwd.as_str())),
    });
    Ok((catalog, source))
}

fn catalog_result(catalog: Value, policy: &Policy, source: Value) -> Result<Value, ApiError> {
    visibility::catalog_result(catalog, policy, source)
        .map_err(|e| ApiError::new("catalog_unavailable", e))
}

/// `models.visibility.preview`: the approved (base) policy, the proposed one and the preview,
/// i.e. the proposed policy's decisions over the session's catalog plus `basePolicy`.
async fn visibility_preview(
    hub: &Arc<Hub>,
    p: &Value,
) -> Result<(Policy, Policy, Value), ApiError> {
    let proposed = Policy::parse(p.get("policy").unwrap_or(&Value::Null))
        .map_err(|e| ApiError::new("invalid_policy", e))?;
    let (catalog, source) = session_catalog(hub, p).await?;
    let (base, _) = hub.visibility_policy();
    let models = visibility::catalog_models(&catalog)
        .map_err(|e| ApiError::new("catalog_unavailable", e))?;
    visibility::check_new_overrides(&base, &proposed, &models)
        .map_err(|e| ApiError::new("invalid_policy", e))?;
    let mut preview = catalog_result(catalog, &proposed, source)?;
    preview["basePolicy"] = base.to_value();
    Ok((base, proposed, preview))
}

/// `models.visibility.propose`: freezes a preview as a pending proposal. Never writes settings;
/// only a GUI `models.visibility.approve` applies it. A skill's proposal also activates the GUI
/// ([`Hub::activate`]: `ui.show` to a connected one, else a launch whose start-up
/// `models.visibility.get` finds the proposal; a test host launches only its own `guiPath`).
async fn visibility_propose(hub: &Arc<Hub>, client: Client, p: &Value) -> Reply {
    let summary = match p.get("summary") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => visibility::clean_summary(s),
        Some(_) => return Err(ApiError::bad_request("summary must be a string")),
    };
    let (base, policy, mut proposal) = visibility_preview(hub, p).await?;
    if policy == base {
        return Err(ApiError::new(
            "invalid_policy",
            "the proposed policy equals the approved one; it changes nothing",
        ));
    }
    let id = format!("vp-{}", hex::encode(crate::secrets::random_bytes::<8>()));
    proposal["id"] = json!(id);
    proposal["createdAt"] = json!(crate::ptys::now_ms());
    proposal["summary"] =
        json!(summary.unwrap_or_else(|| visibility::describe_change(&base, &policy)));
    proposal["origin"] = json!(if client == Client::Skill {
        "skill"
    } else {
        "gui"
    });
    let stored = hub.visibility.insert(visibility::Proposal {
        id,
        base,
        policy,
        wire: proposal.clone(),
    });
    if !stored {
        return Err(ApiError::new(
            "too_many_proposals",
            format!(
                "{} model visibility proposals are already pending; approve or dismiss some in OMP Desktop",
                visibility::MAX_PROPOSALS
            ),
        ));
    }
    hub.emit_visibility();
    if client == Client::Skill {
        hub.activate(None);
    }
    ok(proposal)
}

/// `access`: optional `"view"`/`"control"` (absent: the session's published access; omp refuses
/// an access it does not grant).
async fn session_link(hub: &Arc<Hub>, p: &Value) -> Reply {
    let instance_id = param_str(p, "instanceId")?;
    let requested = match p.get("access") {
        None | Some(Value::Null) => None,
        Some(v) => Some(match v.as_str() {
            Some("view") => omp_registry::Access::View,
            Some("control") => omp_registry::Access::Control,
            _ => {
                return Err(ApiError::bad_request(
                    "access must be \"view\" or \"control\"",
                ));
            }
        }),
    };
    // Only rows this host lists (`--test-only-own` hides the user's other sessions).
    if hub.session(instance_id).is_none() {
        return Err(ApiError::new("not_found", "no such live session"));
    }
    let (generation, access) = hub
        .registry
        .hosts()
        .iter()
        .find(|h| h.snapshot.instance_id == instance_id)
        .map(|h| {
            (
                h.snapshot.generation,
                requested.unwrap_or(h.snapshot.access),
            )
        })
        .ok_or_else(|| ApiError::new("not_found", "session is not published in the registry"))?;
    let url = hub
        .registry
        .link(instance_id, access, generation)
        .await
        .map_err(|e| ApiError::new(e.code(), format!("link failed: {e}")))?;
    ok(json!({"url": url, "access": access.as_str(), "generation": generation}))
}

async fn history_list(hub: &Arc<Hub>, p: &Value) -> Reply {
    let query = p
        .get("query")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|q| !q.is_empty())
        .map(str::to_owned);
    let offset = p.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
    let limit = p
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(50)
        .clamp(1, 500) as usize;
    // Every published session is live, including registry rows `--test-only-own` does not list.
    let mut live_ids: std::collections::HashSet<String> = hub
        .sessions()
        .iter()
        .filter_map(|s| s.session_id.clone())
        .collect();
    live_ids.extend(
        hub.registry
            .hosts()
            .iter()
            .map(|h| h.snapshot.session_id.clone()),
    );
    let hub = hub.clone();
    tokio::task::spawn_blocking(move || {
        let mut state = hub.history.lock().unwrap_or_else(|e| e.into_inner());
        if state
            .refreshed
            .is_none_or(|t| t.elapsed() >= HISTORY_REFRESH)
        {
            let started = Instant::now();
            state.index.refresh();
            state.refreshed = Some(Instant::now());
            tracing::debug!(
                elapsed_ms = started.elapsed().as_millis() as u64,
                "history refreshed"
            );
        }
        let (items, total) = state.index.list(query.as_deref(), &live_ids, offset, limit);
        let items = serde_json::to_string(&items).map_err(ApiError::internal)?;
        Ok(format!(r#"{{"items":{items},"total":{total}}}"#))
    })
    .await
    .map_err(ApiError::internal)?
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio_tungstenite::tungstenite::http;

    use crate::restore::tests::{TempDir, test_hub};

    fn req(uri: &str, origin: Option<&str>) -> Request {
        let mut b = http::Request::builder().uri(uri);
        if let Some(o) = origin {
            b = b.header("Origin", o);
        }
        b.body(()).unwrap()
    }

    #[test]
    fn handshake_checks_path_token_origin() {
        let t = "tok";
        assert!(check_handshake(t, &req("/v1?token=tok", Some("http://tauri.localhost"))).is_ok());
        assert!(check_handshake(t, &req("/v1?a=1&token=tok", None)).is_ok());
        let status =
            |uri: &str, origin: Option<&str>| check_handshake(t, &req(uri, origin)).unwrap_err().0;
        assert_eq!(status("/v1?token=bad", None), StatusCode::UNAUTHORIZED);
        assert_eq!(status("/v1", None), StatusCode::UNAUTHORIZED);
        assert_eq!(status("/v2?token=tok", None), StatusCode::NOT_FOUND);
        assert_eq!(
            status("/v1?token=tok", Some("https://evil.example")),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            status("/v1?token=tok", Some("http://localhost:1421")),
            StatusCode::FORBIDDEN
        );
    }

    #[test]
    fn dev_port_origin_is_allowed_only_when_configured() {
        assert!(origin_allowed("http://localhost:1420", None));
        assert!(!origin_allowed("http://localhost:1520", None));
        let dev = Some("http://localhost:1520");
        assert!(origin_allowed("http://localhost:1520", dev));
        assert!(origin_allowed("http://localhost:1420", dev));
        assert!(!origin_allowed("http://localhost:1521", dev));
        assert!(!origin_allowed("http://127.0.0.1:1520", dev));
    }

    #[test]
    fn relay_allows_dev_origins_only_in_dev_builds() {
        let tauri = [
            "http://tauri.localhost",
            "https://tauri.localhost",
            "tauri://localhost",
        ];
        assert_eq!(
            relay_origins_for(false, Some("http://localhost:1520")),
            tauri
        );
        let mut dev = tauri.to_vec();
        dev.push("http://localhost:1420");
        assert_eq!(relay_origins_for(true, None), dev);
        dev.push("http://localhost:1520");
        assert_eq!(relay_origins_for(true, Some("http://localhost:1520")), dev);
    }

    #[test]
    fn dev_origin_is_what_a_browser_sends() {
        assert_eq!(dev_origin(1520), "http://localhost:1520");
        // Browsers drop the scheme's default port from `Origin`.
        assert_eq!(dev_origin(80), "http://localhost");
        let dev = dev_origin(80);
        assert!(origin_allowed("http://localhost", Some(&dev)));
        assert!(!origin_allowed("http://localhost:80", Some(&dev)));
    }

    #[test]
    fn skill_clients_only_read_and_propose() {
        assert_eq!(Client::from_query(Some("skill")), Client::Skill);
        assert_eq!(Client::from_query(Some("activation")), Client::Activation);
        assert_eq!(Client::from_query(None), Client::Gui);
        for method in SKILL_METHODS {
            assert!(Client::Skill.allows(method));
        }
        for method in [
            "models.visibility.approve",
            "models.visibility.dismiss",
            "models.visibility.preview",
            "settings.set",
            "settings.get",
            "bridge.call",
            "session.imageBlob",
            "pty.attach",
            "ui.viewing",
            "host.quit",
        ] {
            assert!(!Client::Skill.allows(method), "{method}");
            assert!(Client::Gui.allows(method), "{method}");
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn visibility_requests_fail_visibly() {
        let tmp = TempDir::new("ws-visibility");
        let hub = test_hub(&tmp, tmp.0.join("hist"));
        let code = async |client: Client, method: &str, p: Value| -> String {
            dispatch(&hub, client, method, p).await.unwrap_err().code
        };
        let policy =
            json!({"v": 1, "rules": [{"family": "gpt", "minimumGeneration": 5}], "overrides": []});
        // Approval is a GUI action, whatever the method allowlist says.
        assert_eq!(
            code(
                Client::Skill,
                "models.visibility.approve",
                json!({"proposalId": "x"})
            )
            .await,
            "forbidden"
        );
        assert_eq!(
            code(
                Client::Gui,
                "models.visibility.approve",
                json!({"proposalId": "x"})
            )
            .await,
            "not_found"
        );
        assert_eq!(
            code(
                Client::Gui,
                "models.visibility.dismiss",
                json!({"proposalId": "x"})
            )
            .await,
            "not_found"
        );
        // The policy is checked before any catalog lookup; no session means no catalog.
        let bad = json!({"pid": 1, "policy": {"v": 1, "rules": [{"family": "gpt", "minimumGeneration": 0}], "overrides": []}});
        assert_eq!(
            code(Client::Skill, "models.visibility.propose", bad).await,
            "invalid_policy"
        );
        assert_eq!(
            code(
                Client::Skill,
                "models.visibility.propose",
                json!({"pid": 1, "policy": policy})
            )
            .await,
            "not_found"
        );
        assert_eq!(
            code(Client::Gui, "models.catalog", json!({})).await,
            "bad_request"
        );
        assert_eq!(
            code(Client::Gui, "models.catalog", json!({"instanceId": "nope"})).await,
            "not_found"
        );
        // Nothing was proposed or written.
        let state: Value = serde_json::from_str(
            &dispatch(&hub, Client::Gui, "models.visibility.get", json!({}))
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(
            state,
            json!({"policy": {"v": 1, "rules": [], "overrides": []}, "proposals": []})
        );
        assert!(hub.settings.get().get("modelVisibility").is_none());
    }

    #[test]
    fn pty_frames_are_kind_id_payload() {
        let Message::Binary(b) = pty_frame(PTY_OUTPUT, 0x01020304, b"hi") else {
            panic!()
        };
        assert_eq!(&b[..], &[1, 1, 2, 3, 4, b'h', b'i']);
    }

    #[test]
    fn viewing_params_shape() {
        assert_eq!(
            viewing_params(&json!({"instanceId": "abc", "focused": true})).unwrap(),
            (Some("abc".to_owned()), true)
        );
        assert_eq!(
            viewing_params(&json!({"instanceId": null, "focused": false})).unwrap(),
            (None, false)
        );
        assert_eq!(
            viewing_params(&json!({"focused": false})).unwrap(),
            (None, false)
        );
        assert!(viewing_params(&json!({"instanceId": 1, "focused": true})).is_err());
        assert!(viewing_params(&json!({"instanceId": "abc"})).is_err());
    }

    #[test]
    fn missing_transcript_is_not_found() {
        let dir = std::env::temp_dir().join(format!("omp-ws-missing-{}", std::process::id()));
        let missing = dir.join("bucket").join("never-written.jsonl");
        let err =
            omp_history::read_transcript(&missing, &[], TranscriptOptions::default()).unwrap_err();
        assert_eq!(ApiError::transcript(err).code, "not_found");
        let other = ApiError::transcript(anyhow::anyhow!("not a session journal"));
        assert_eq!(other.code, "transcript_failed");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn restore_quit_shuts_down_only_after_a_save() {
        let tmp = TempDir::new("ws-quit");
        let hub = test_hub(&tmp, tmp.0.join("hist"));
        // A watch only stores a sent value while someone listens (the host's servers do).
        let shutdown = hub.shutdown.subscribe();
        let quit = async |p: Value| -> Value {
            serde_json::from_str(&dispatch(&hub, Client::Gui, "host.quit", p).await.unwrap())
                .unwrap()
        };
        // A file where the restore directory goes: the save cannot write.
        let blocker = tmp.0.join("restore");
        std::fs::write(&blocker, b"not a directory").unwrap();
        let failed = quit(json!({"restore": true})).await;
        assert_eq!(failed["restore"]["saved"], false, "{failed}");
        assert!(
            failed["restore"]["error"]
                .as_str()
                .is_some_and(|e| e.contains("restore")),
            "{failed}"
        );
        assert!(!*shutdown.borrow(), "the host keeps running");
        assert!(!hub.gui_quit_requested(), "no GUI is told to quit");
        assert_eq!(std::fs::read(&blocker).unwrap(), b"not a directory");

        std::fs::remove_file(&blocker).unwrap();
        let saved =
            quit(json!({"restore": true, "idle": {"waitedMs": 5, "timedOut": false}})).await;
        assert_eq!(
            saved,
            json!({"restore": {"saved": true, "omp": 0, "shells": 0, "error": null}})
        );
        assert!(blocker.join("manifest.json").is_file());
        assert!(*shutdown.borrow());
        assert!(hub.gui_quit_requested());
    }
}
