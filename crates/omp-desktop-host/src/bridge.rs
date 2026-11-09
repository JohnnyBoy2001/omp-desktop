//! Bridge pipe server: authenticated NDJSON link to the `omp-desktop-bridge` extension running
//! inside each omp process (CONTRACTS.md "Host ⇄ bridge").

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use serde_json::{Map, Value, json};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};
use tokio::sync::{mpsc, oneshot};

use crate::hub::Hub;
use crate::secrets::{hmac_hex, hmac_verify, random_b64url32};
use crate::win::UserOnlySecurity;

/// Largest accepted bridge line (state pushes carry queue texts).
const MAX_LINE: usize = 4 * 1024 * 1024;
const HELLO_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone)]
pub struct CallError {
    pub code: String,
    pub message: String,
}

impl CallError {
    pub fn new(code: &str, message: impl Into<String>) -> CallError {
        CallError {
            code: code.into(),
            message: message.into(),
        }
    }
}

/// An authenticated bridge as seen by the session merger.
#[derive(Debug, Clone)]
pub struct BridgeRow {
    pub conn: u64,
    /// Authentication order: for one sessionId the latest authenticated bridge wins.
    pub seq: u64,
    pub pid: u32,
    pub session_id: String,
    pub state: Value,
}

struct Conn {
    row: BridgeRow,
    tx: mpsc::UnboundedSender<String>,
    pending: HashMap<u64, oneshot::Sender<Result<Value, CallError>>>,
    /// Events that arrived before the bridge could be joined to a session row (e.g. the first
    /// `cost` push right after welcome); replayed once the row exists.
    unrouted: Vec<Value>,
}

/// Bound on events held for a bridge that has no row yet.
const MAX_UNROUTED: usize = 16;

#[derive(Default)]
pub struct Bridges {
    conns: Mutex<HashMap<u64, Conn>>,
    next_conn: AtomicU64,
    next_seq: AtomicU64,
    next_req: AtomicU64,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl Bridges {
    /// Hold an event until the bridge joins a row. Only the latest event of each name is kept.
    pub fn queue_unrouted(&self, conn: u64, event: Value) {
        if let Some(c) = lock(&self.conns).get_mut(&conn) {
            let name = event.get("name").cloned();
            c.unrouted.retain(|e| e.get("name") != name.as_ref());
            if c.unrouted.len() >= MAX_UNROUTED {
                c.unrouted.remove(0);
            }
            c.unrouted.push(event);
        }
    }

    pub fn take_unrouted(&self, conn: u64) -> Vec<Value> {
        lock(&self.conns)
            .get_mut(&conn)
            .map(|c| std::mem::take(&mut c.unrouted))
            .unwrap_or_default()
    }

    pub fn rows(&self) -> Vec<BridgeRow> {
        lock(&self.conns).values().map(|c| c.row.clone()).collect()
    }

    pub fn has_pid(&self, pid: u32) -> bool {
        lock(&self.conns).values().any(|c| c.row.pid == pid)
    }

    /// Resolve filesystem authority only from the still-connected, authenticated bridge joined
    /// to this exact live session, never from GUI parameters or stale merged bridge state.
    pub(crate) fn image_agent_dir(&self, conn: u64, pid: u32, session_id: &str) -> Option<PathBuf> {
        let conns = lock(&self.conns);
        let row = &conns.get(&conn)?.row;
        if row.pid != pid || row.session_id != session_id {
            return None;
        }
        let dir = Path::new(row.state.get("agentDir")?.as_str()?);
        dir.is_absolute().then(|| dir.to_owned())
    }

    /// Send `{id, method, params}` and await the bridge's `response`.
    pub async fn call(
        &self,
        conn: u64,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, CallError> {
        let id = self.next_req.fetch_add(1, Ordering::Relaxed) + 1;
        let (tx, rx) = oneshot::channel();
        {
            let mut conns = lock(&self.conns);
            let c = conns
                .get_mut(&conn)
                .ok_or_else(|| CallError::new("no_bridge", "bridge disconnected"))?;
            let line = json!({"id": id, "method": method, "params": params}).to_string();
            c.tx.send(line)
                .map_err(|_| CallError::new("bridge_closed", "bridge disconnected"))?;
            c.pending.insert(id, tx);
        }
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(CallError::new("bridge_closed", "bridge disconnected")),
            Err(_) => {
                if let Some(c) = lock(&self.conns).get_mut(&conn) {
                    c.pending.remove(&id);
                }
                Err(CallError::new(
                    "timeout",
                    format!(
                        "bridge did not answer {method} within {}s",
                        timeout.as_secs()
                    ),
                ))
            }
        }
    }

    fn register(&self, row_state: Value, tx: mpsc::UnboundedSender<String>) -> Result<u64> {
        let (pid, session_id) = identity(&row_state)?;
        let conn = self.next_conn.fetch_add(1, Ordering::Relaxed) + 1;
        let seq = self.next_seq.fetch_add(1, Ordering::Relaxed) + 1;
        lock(&self.conns).insert(
            conn,
            Conn {
                row: BridgeRow {
                    conn,
                    seq,
                    pid,
                    session_id,
                    state: row_state,
                },
                tx,
                pending: HashMap::new(),
                unrouted: Vec::new(),
            },
        );
        Ok(conn)
    }

    fn update_state(&self, conn: u64, state: Value) -> Result<BridgeRow> {
        let (pid, session_id) = identity(&state)?;
        let mut conns = lock(&self.conns);
        let c = conns.get_mut(&conn).context("unknown bridge")?;
        c.row.pid = pid;
        c.row.session_id = session_id;
        c.row.state = state;
        Ok(c.row.clone())
    }

    fn row(&self, conn: u64) -> Option<BridgeRow> {
        lock(&self.conns).get(&conn).map(|c| c.row.clone())
    }

    fn resolve(&self, conn: u64, id: u64, result: Result<Value, CallError>) {
        let waiter = lock(&self.conns)
            .get_mut(&conn)
            .and_then(|c| c.pending.remove(&id));
        if let Some(w) = waiter {
            let _ = w.send(result);
        }
    }

    fn remove(&self, conn: u64) {
        // Dropping the pending senders fails every waiter with `bridge_closed`.
        lock(&self.conns).remove(&conn);
    }
}

pub fn select_bridge<'a>(
    rows: impl Iterator<Item = &'a BridgeRow>,
    pid: u32,
    session_id: Option<&str>,
) -> Option<&'a BridgeRow> {
    rows.filter(|r| r.pid == pid && session_id.is_none_or(|s| r.session_id == s))
        .max_by_key(|r| r.seq)
}

/// `pid` + `sessionId` from a hello/state object.
fn identity(state: &Value) -> Result<(u32, String)> {
    let pid = state
        .get("pid")
        .and_then(Value::as_u64)
        .and_then(|p| u32::try_from(p).ok())
        .filter(|p| *p > 0)
        .context("bridge state lacks a valid pid")?;
    let session_id = state
        .get("sessionId")
        .and_then(Value::as_str)
        .context("bridge state lacks sessionId")?
        .to_owned();
    Ok((pid, session_id))
}

/// Strip transport fields so the stored value is exactly the pushed `BridgeState`.
fn state_fields(mut msg: Map<String, Value>) -> Value {
    msg.remove("type");
    msg.remove("auth");
    Value::Object(msg)
}

/// Accept loop. The first instance is created by the caller (so a name clash fails startup).
pub async fn serve(hub: Arc<Hub>, first: NamedPipeServer, security: Arc<UserOnlySecurity>) {
    let mut server = first;
    let name = format!(r"\\.\pipe\{}", hub.secrets.bridge_pipe);
    loop {
        if let Err(err) = server.connect().await {
            tracing::warn!(%err, "bridge pipe connect failed");
            tokio::time::sleep(Duration::from_millis(200)).await;
        } else {
            let hub = hub.clone();
            let conn = server;
            tokio::spawn(async move {
                if let Err(err) = handle(hub, conn).await {
                    tracing::info!(%err, "bridge connection ended");
                }
            });
        }
        server = match create_instance(&name, &security, false) {
            Ok(s) => s,
            Err(err) => {
                tracing::error!(%err, "cannot create bridge pipe instance; bridge server stopped");
                return;
            }
        };
    }
}

pub fn create_instance(
    name: &str,
    security: &UserOnlySecurity,
    first: bool,
) -> std::io::Result<NamedPipeServer> {
    let mut opts = ServerOptions::new();
    opts.first_pipe_instance(first).reject_remote_clients(true);
    // SAFETY: `security` outlives the call; the descriptor is a valid self-relative SD.
    unsafe { opts.create_with_security_attributes_raw(name, security.as_ptr()) }
}

async fn handle(hub: Arc<Hub>, pipe: NamedPipeServer) -> Result<()> {
    let (read_half, mut write_half) = tokio::io::split(pipe);
    let mut reader = BufReader::new(read_half);
    let mut line = Vec::new();

    // 1. challenge
    let host_nonce = random_b64url32();
    let challenge = json!({"type": "challenge", "v": 1, "nonce": host_nonce}).to_string();
    write_half
        .write_all(format!("{challenge}\n").as_bytes())
        .await?;

    // 2. hello with auth
    let n = tokio::time::timeout(HELLO_TIMEOUT, read_line(&mut reader, &mut line, MAX_LINE))
        .await
        .context("no hello within deadline")??;
    if n == 0 {
        bail!("closed before hello");
    }
    let Ok(Value::Object(hello)) = serde_json::from_slice::<Value>(&line) else {
        bail!("malformed hello");
    };
    if hello.get("type").and_then(Value::as_str) != Some("hello") {
        bail!("expected hello");
    }
    let auth = hello.get("auth").and_then(Value::as_object);
    let mac = auth.and_then(|a| a.get("mac")).and_then(Value::as_str);
    let bridge_nonce = auth
        .and_then(|a| a.get("nonce"))
        .and_then(Value::as_str)
        .filter(|n| (16..=256).contains(&n.len()));
    let (Some(mac), Some(bridge_nonce)) = (mac, bridge_nonce) else {
        bail!("hello without auth");
    };
    let key = &hub.secrets.bridge_key;
    if !hmac_verify(key, &format!("bridge|{host_nonce}"), mac) {
        tracing::warn!("bridge rejected: bad HMAC");
        bail!("bad bridge HMAC");
    }
    // 3. welcome
    let welcome = json!({"type": "welcome", "mac": hmac_hex(key, &format!("host|{bridge_nonce}"))});
    write_half
        .write_all(format!("{welcome}\n").as_bytes())
        .await?;

    let (tx, mut rx) = mpsc::unbounded_channel::<String>();
    let conn = hub.bridges.register(state_fields(hello), tx)?;
    let row = hub.bridges.row(conn);
    if let Some(row) = &row {
        tracing::info!(pid = row.pid, conn, "bridge authenticated");
        hub.bridge_state_changed(row);
    }

    let writer = tokio::spawn(async move {
        while let Some(mut msg) = rx.recv().await {
            msg.push('\n');
            if write_half.write_all(msg.as_bytes()).await.is_err() {
                break;
            }
        }
    });

    let result = read_loop(&hub, conn, &mut reader, &mut line).await;
    writer.abort();
    hub.bridges.remove(conn);
    hub.mark_dirty();
    result
}

async fn read_loop<R: AsyncBufRead + Unpin>(
    hub: &Arc<Hub>,
    conn: u64,
    reader: &mut R,
    line: &mut Vec<u8>,
) -> Result<()> {
    loop {
        if read_line(reader, line, MAX_LINE).await? == 0 {
            return Ok(());
        }
        let Ok(Value::Object(msg)) = serde_json::from_slice::<Value>(line) else {
            tracing::debug!("ignoring malformed bridge line");
            continue;
        };
        match msg.get("type").and_then(Value::as_str) {
            Some("state") | Some("hello") => {
                match hub.bridges.update_state(conn, state_fields(msg)) {
                    Ok(row) => hub.bridge_state_changed(&row),
                    Err(err) => tracing::debug!(%err, "ignoring bridge state"),
                }
            }
            Some("event") => {
                if let Some(row) = hub.bridges.row(conn) {
                    let mut event = msg;
                    event.remove("type");
                    hub.bridge_event(&row, Value::Object(event));
                }
            }
            Some("response") => {
                let Some(id) = msg.get("id").and_then(Value::as_u64) else {
                    continue;
                };
                let result = if msg.get("ok").and_then(Value::as_bool) == Some(true) {
                    Ok(msg.get("result").cloned().unwrap_or(Value::Null))
                } else {
                    let err = msg.get("error");
                    Err(CallError::new(
                        err.and_then(|e| e.get("code"))
                            .and_then(Value::as_str)
                            .unwrap_or("bridge_error"),
                        err.and_then(|e| e.get("message"))
                            .and_then(Value::as_str)
                            .unwrap_or("bridge error"),
                    ))
                };
                hub.bridges.resolve(conn, id, result);
            }
            _ => tracing::debug!("ignoring unknown bridge message"),
        }
    }
}

/// Read one LF-terminated line (LF stripped) into `buf`, refusing lines above `max`.
/// Returns bytes consumed; 0 at EOF.
pub async fn read_line<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    buf: &mut Vec<u8>,
    max: usize,
) -> Result<usize> {
    buf.clear();
    let mut consumed = 0;
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            // EOF; a partial trailing line is discarded.
            return Ok(0);
        }
        let (take, found) = match available.iter().position(|&b| b == b'\n') {
            Some(i) => (i, true),
            None => (available.len(), false),
        };
        if buf.len() + take > max {
            bail!("line exceeds {max} bytes");
        }
        buf.extend_from_slice(&available[..take]);
        let used = take + usize::from(found);
        reader.consume(used);
        consumed += used;
        if found {
            if buf.last() == Some(&b'\r') {
                buf.pop();
            }
            return Ok(consumed);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(conn: u64, seq: u64, pid: u32, sid: &str) -> BridgeRow {
        BridgeRow {
            conn,
            seq,
            pid,
            session_id: sid.into(),
            state: Value::Null,
        }
    }

    #[test]
    fn latest_authenticated_bridge_wins_per_session() {
        let rows = [
            row(1, 1, 10, "a"),
            row(2, 3, 10, "a"),
            row(3, 2, 10, "b"),
            row(4, 9, 11, "a"),
        ];
        assert_eq!(select_bridge(rows.iter(), 10, Some("a")).unwrap().conn, 2);
        assert_eq!(select_bridge(rows.iter(), 10, Some("b")).unwrap().conn, 3);
        assert_eq!(select_bridge(rows.iter(), 10, None).unwrap().conn, 2);
        assert!(select_bridge(rows.iter(), 12, None).is_none());
    }

    #[test]
    fn image_store_authority_requires_the_current_authenticated_session() {
        let tmp = crate::restore::tests::TempDir::new("bridge-image-store");
        let dir = tmp.0.join("custom-agent");
        let bridges = Bridges::default();
        let (tx, _rx) = mpsc::unbounded_channel();
        let conn = bridges
            .register(
                json!({
                    "pid": 42, "sessionId": "owner", "agentDir": dir,
                }),
                tx,
            )
            .unwrap();
        // A nonstandard directory comes from bridge authority, not a GUI profile/path guess.
        assert_eq!(bridges.image_agent_dir(conn, 42, "owner"), Some(dir));
        assert!(bridges.image_agent_dir(conn, 43, "owner").is_none());
        assert!(
            bridges
                .image_agent_dir(conn, 42, "previous-session")
                .is_none()
        );
        assert!(bridges.image_agent_dir(conn + 1, 42, "owner").is_none());
        bridges
            .update_state(
                conn,
                json!({
                    "pid": 42, "sessionId": "next", "agentDir": "relative/agent",
                }),
            )
            .unwrap();
        assert!(bridges.image_agent_dir(conn, 42, "owner").is_none());
        assert!(bridges.image_agent_dir(conn, 42, "next").is_none());
        bridges.remove(conn);
        assert!(bridges.image_agent_dir(conn, 42, "next").is_none());
    }

    #[tokio::test]
    async fn line_reader_limits_and_splits() {
        let data: &[u8] = b"{\"a\":1}\r\nsecond\npartial";
        let mut r = BufReader::with_capacity(4, data);
        let mut buf = Vec::new();
        assert!(read_line(&mut r, &mut buf, 100).await.unwrap() > 0);
        assert_eq!(buf, b"{\"a\":1}");
        assert!(read_line(&mut r, &mut buf, 100).await.unwrap() > 0);
        assert_eq!(buf, b"second");
        assert_eq!(read_line(&mut r, &mut buf, 100).await.unwrap(), 0);
        let mut big = BufReader::new(&b"0123456789\n"[..]);
        assert!(read_line(&mut big, &mut buf, 5).await.is_err());
    }

    #[test]
    fn identity_requires_pid_and_session() {
        assert!(identity(&json!({"pid": 5, "sessionId": "s"})).is_ok());
        assert!(identity(&json!({"pid": 0, "sessionId": "s"})).is_err());
        assert!(identity(&json!({"pid": 5})).is_err());
    }
}
