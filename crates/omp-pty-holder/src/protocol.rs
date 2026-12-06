//! `v1` wire protocol between `omp-desktop-host` and `omp-pty-holder-v1`.
//!
//! Framing: `[len: u32 LE][kind: u8][payload: len bytes]`.
//! - `FRAME_JSON` (1): UTF-8 JSON (handshake, control RPC requests/responses/events, stream markers).
//! - `FRAME_BINARY` (2): raw PTY output bytes on `stream` connections.

use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub const FRAME_JSON: u8 = 1;
pub const FRAME_BINARY: u8 = 2;
/// Largest single frame accepted (16 MiB; scrollback snapshots are chunked into 256 KiB frames).
pub const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
/// Chunk size for streaming scrollback snapshots over the pipe.
pub const SNAPSHOT_CHUNK_BYTES: usize = 256 * 1024;

/// Contents of `<dataDir>\holder-v1.json`. Never log `token`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HolderDiscovery {
    pub v: u32,
    pub pid: u32,
    pub pipe: String,
    pub token: String,
    pub started_at: u64,
}

/// `spawn` RPC params.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpawnParams {
    pub program: String,
    pub args: Vec<String>,
    pub cwd: String,
    pub env: Vec<(String, String)>,
    pub env_remove: Vec<String>,
    pub cols: u16,
    pub rows: u16,
    pub scrollback_bytes: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scrollback_seed_b64: Option<String>,
    /// `"omp"` or `"shell"`.
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<String>,
}

/// `spawn` RPC result.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpawnResult {
    pub pty_id: u32,
    pub pid: u32,
    pub started_at: u64,
}

/// Metadata retained by the holder for every PTY across host restarts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HolderPtyInfo {
    pub pty_id: u32,
    pub pid: u32,
    /// `"omp"` or `"shell"`.
    pub kind: String,
    pub program: String,
    pub cwd: String,
    pub profile: Option<String>,
    pub started_at: u64,
    pub cols: u16,
    pub rows: u16,
    pub exited: bool,
    pub exit_code: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ControlRequest {
    pub id: u64,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ControlResponse {
    pub id: u64,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ControlEvent {
    pub event: String,
    pub params: Value,
}

/// Read one framed message; returns `Ok(None)` on clean EOF at frame boundary.
pub async fn read_frame<R: AsyncRead + Unpin>(r: &mut R) -> Result<Option<(u8, Vec<u8>)>> {
    let mut hdr = [0u8; 5];
    match r.read_exact(&mut hdr).await {
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(err) => return Err(err).context("read frame header"),
    }
    let len = u32::from_le_bytes([hdr[0], hdr[1], hdr[2], hdr[3]]) as usize;
    let kind = hdr[4];
    ensure!(
        len <= MAX_FRAME_BYTES,
        "frame too large ({len} > {MAX_FRAME_BYTES})"
    );
    let mut buf = vec![0u8; len];
    if len > 0 {
        r.read_exact(&mut buf).await.context("read frame payload")?;
    }
    Ok(Some((kind, buf)))
}

/// Write one framed message and flush.
pub async fn write_frame<W: AsyncWrite + Unpin>(
    w: &mut W,
    kind: u8,
    payload: &[u8],
) -> Result<()> {
    ensure!(
        payload.len() <= MAX_FRAME_BYTES,
        "frame too large ({} > {MAX_FRAME_BYTES})",
        payload.len()
    );
    let mut hdr = [0u8; 5];
    hdr[..4].copy_from_slice(&(payload.len() as u32).to_le_bytes());
    hdr[4] = kind;
    w.write_all(&hdr).await.context("write frame header")?;
    if !payload.is_empty() {
        w.write_all(payload).await.context("write frame payload")?;
    }
    w.flush().await.context("flush frame")?;
    Ok(())
}

pub async fn write_json<W: AsyncWrite + Unpin, T: Serialize>(w: &mut W, val: &T) -> Result<()> {
    let bytes = serde_json::to_vec(val).context("serialize json frame")?;
    write_frame(w, FRAME_JSON, &bytes).await
}

pub async fn read_json<R: AsyncRead + Unpin>(r: &mut R) -> Result<Option<Value>> {
    let Some((kind, buf)) = read_frame(r).await? else {
        return Ok(None);
    };
    if kind != FRAME_JSON {
        bail!("expected json frame ({FRAME_JSON}), got {kind}");
    }
    let v = serde_json::from_slice(&buf).context("parse json frame")?;
    Ok(Some(v))
}
