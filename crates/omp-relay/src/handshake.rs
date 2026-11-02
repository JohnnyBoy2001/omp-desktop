//! HTTP side of a relay connection: admission, request validation, error responses and the WebSocket upgrade.
//!
//! tungstenite drops non-upgrade requests before the header callback runs, so the request head is read here first
//! (to answer 404/403/426/431 in plain HTTP) and then replayed into `accept_hdr_async`, whose callback repeats the
//! path/role/Origin validation for upgrades.
//!
//! Admission has two pools: at most [`MAX_PENDING`] connections may be handshaking (the oldest is evicted when a
//! new one arrives, so idle sockets cannot lock out an omp host or the GUI, which send their request at once), and
//! at most [`crate::MAX_SOCKETS`] upgraded sockets (excess upgrades get 503).

use std::io;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::TcpStream;
use tokio::sync::OwnedSemaphorePermit;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::{HeaderValue, StatusCode, header};

use crate::room::Shared;

/// Largest request head (request line, headers and the terminating blank line).
const MAX_HEAD: usize = 16 * 1024;
/// Connections allowed to be handshaking at once; a new one evicts the oldest.
pub(crate) const MAX_PENDING: usize = 64;
/// Time from accept until the upgrade must be complete.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(2);
/// After an HTTP error response, how long unread request bytes are discarded so closing does not reset the
/// connection before the client reads the response.
const LINGER: Duration = Duration::from_millis(500);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Role {
    Host,
    Guest,
}

#[derive(Debug)]
pub(crate) struct Target {
    pub room_id: String,
    pub role: Role,
}

type Reject = (StatusCode, &'static str);

const NOT_FOUND: Reject = (StatusCode::NOT_FOUND, "not found");
const FORBIDDEN: Reject = (StatusCode::FORBIDDEN, "origin not allowed");
const UPGRADE_REQUIRED: Reject = (StatusCode::UPGRADE_REQUIRED, "websocket upgrade required");
const HEAD_TOO_LARGE: Reject = (
    StatusCode::REQUEST_HEADER_FIELDS_TOO_LARGE,
    "request header too large",
);
const BUSY: Reject = (StatusCode::SERVICE_UNAVAILABLE, "relay busy");

struct Upgraded {
    ws: WebSocketStream<Prefixed<TcpStream>>,
    target: Target,
    _permit: OwnedSemaphorePermit,
}

pub(crate) async fn serve(shared: Arc<Shared>, stream: TcpStream, addr: SocketAddr) {
    if !addr.ip().is_loopback() {
        return;
    }
    let _ = stream.set_nodelay(true);
    let mut slot = shared.admit_pending();
    let mut lifecycle = shared.lifecycle.subscribe();
    let upgraded = tokio::select! {
        upgraded = tokio::time::timeout(HANDSHAKE_TIMEOUT, upgrade(&shared, stream)) => upgraded.ok().flatten(),
        () = slot.evicted() => None,
        _ = lifecycle.wait_for(|l| l.stopped) => None,
    };
    drop(slot);
    let Some(Upgraded {
        ws,
        target,
        _permit,
    }) = upgraded
    else {
        return;
    };
    crate::conn::serve_socket(shared, ws, target).await;
}

async fn upgrade(shared: &Arc<Shared>, mut stream: TcpStream) -> Option<Upgraded> {
    let head = match read_head(&mut stream).await.ok()? {
        HeadRead::Complete(head) => head,
        HeadRead::TooLarge => {
            write_plain(&mut stream, HEAD_TOO_LARGE).await;
            return None;
        }
        HeadRead::Closed => return None,
    };
    let parsed = parse_head(&head)?;
    // Answer every request tungstenite would reject before its callback (non-upgrades and incomplete upgrades)
    // with the contract's HTTP response instead of EOF.
    let reject = match check(
        &parsed.target,
        parsed.origin.as_deref(),
        &shared.allowed_origins,
    ) {
        Err(reject) => Some(reject),
        Ok(_) if !parsed.upgrade => Some(UPGRADE_REQUIRED),
        Ok(_) => None,
    };
    if let Some(reject) = reject {
        write_plain(&mut stream, reject).await;
        return None;
    }
    let Ok(permit) = shared.sockets.clone().try_acquire_owned() else {
        tracing::warn!(
            "socket limit {} reached; upgrade refused (503)",
            crate::MAX_SOCKETS
        );
        write_plain(&mut stream, BUSY).await;
        return None;
    };

    let mut target = None;
    #[allow(clippy::result_large_err)] // signature fixed by tungstenite
    let callback = |req: &Request, resp: Response| -> Result<Response, ErrorResponse> {
        let uri = req.uri();
        let path = uri.path_and_query().map_or(uri.path(), |p| p.as_str());
        let origin = req.headers().get(header::ORIGIN).map(HeaderValue::as_bytes);
        match check(path, origin, &shared.allowed_origins) {
            Ok(t) => {
                target = Some(t);
                Ok(resp)
            }
            Err((status, body)) => Err(error_response(status, body)),
        }
    };
    let stream = Prefixed {
        head,
        pos: 0,
        inner: stream,
    };
    let ws =
        tokio_tungstenite::accept_hdr_async_with_config(stream, callback, Some(crate::ws_config()))
            .await
            .ok()?;
    Some(Upgraded {
        ws,
        target: target?,
        _permit: permit,
    })
}

/// Validates `/r/<roomId>?role=host|guest` and the optional Origin.
pub(crate) fn check(
    path_and_query: &str,
    origin: Option<&[u8]>,
    allowed: &[String],
) -> Result<Target, Reject> {
    let (path, query) = path_and_query
        .split_once('?')
        .unwrap_or((path_and_query, ""));
    let room_id = path
        .strip_prefix("/r/")
        .filter(|id| valid_room_id(id))
        .ok_or(NOT_FOUND)?;
    let role = match query_role(query).as_deref() {
        Some("host") => Role::Host,
        Some("guest") => Role::Guest,
        _ => return Err(NOT_FOUND),
    };
    if let Some(origin) = origin
        && !allowed.iter().any(|a| a.as_bytes() == origin)
    {
        return Err(FORBIDDEN);
    }
    Ok(Target {
        room_id: room_id.to_owned(),
        role,
    })
}

fn valid_room_id(id: &str) -> bool {
    (10..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// First `role` query value, form-decoded like `URLSearchParams.get`.
fn query_role(query: &str) -> Option<String> {
    query.split('&').find_map(|pair| {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        (form_decode(key) == "role").then(|| form_decode(value))
    })
}

fn form_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => out.push(b' '),
            b'%' => match (
                bytes.get(i + 1).and_then(|&b| hex(b)),
                bytes.get(i + 2).and_then(|&b| hex(b)),
            ) {
                (Some(high), Some(low)) => {
                    out.push(high << 4 | low);
                    i += 2;
                }
                _ => out.push(b'%'),
            },
            b => out.push(b),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex(b: u8) -> Option<u8> {
    (b as char).to_digit(16).map(|d| d as u8)
}

struct Head {
    target: String,
    /// A complete WebSocket upgrade request that tungstenite's handshake will accept.
    upgrade: bool,
    origin: Option<Vec<u8>>,
}

enum HeadRead {
    Complete(Vec<u8>),
    /// The head (through its terminating blank line) exceeds [`MAX_HEAD`].
    TooLarge,
    Closed,
}

/// Reads the request head, never more than [`MAX_HEAD`] + 1 bytes.
async fn read_head(stream: &mut TcpStream) -> io::Result<HeadRead> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 4096];
    loop {
        let room = (MAX_HEAD + 1 - buf.len()).min(chunk.len());
        let n = stream.read(&mut chunk[..room]).await?;
        if n == 0 {
            return Ok(HeadRead::Closed);
        }
        let start = buf.len().saturating_sub(3);
        buf.extend_from_slice(&chunk[..n]);
        if let Some(pos) = buf[start..].windows(4).position(|w| w == b"\r\n\r\n") {
            let end = start + pos + 4;
            return Ok(if end > MAX_HEAD {
                HeadRead::TooLarge
            } else {
                HeadRead::Complete(buf)
            });
        }
        if buf.len() > MAX_HEAD {
            return Ok(HeadRead::TooLarge);
        }
    }
}

fn parse_head(buf: &[u8]) -> Option<Head> {
    let mut headers = [httparse::EMPTY_HEADER; 128];
    let mut req = httparse::Request::new(&mut headers);
    let Ok(httparse::Status::Complete(len)) = req.parse(buf) else {
        return None;
    };
    let target = req.path?.to_owned();
    // Like tungstenite (`create_parts`), the first occurrence of each header counts.
    let first = |name: &str| {
        req.headers
            .iter()
            .find(|h| h.name.eq_ignore_ascii_case(name))
            .map(|h| h.value)
    };
    let upgrade_ws =
        first("upgrade").is_some_and(|v| v.trim_ascii().eq_ignore_ascii_case(b"websocket"));
    let connection_upgrade = first("connection").is_some_and(|v| {
        v.split(|&b| b == b',' || b == b' ')
            .any(|token| token.trim_ascii().eq_ignore_ascii_case(b"upgrade"))
    });
    let version_13 = first("sec-websocket-version") == Some(b"13".as_slice());
    let has_key = first("sec-websocket-key").is_some();
    let origin = first("origin").map(<[u8]>::to_vec);
    let upgrade = req.method == Some("GET")
        && req.version == Some(1)
        && upgrade_ws
        && connection_upgrade
        && version_13
        && has_key
        // tungstenite refuses bytes after the request head.
        && len == buf.len();
    Some(Head {
        target,
        upgrade,
        origin,
    })
}

/// Sends a plain-text HTTP error, then discards unread request bytes for up to [`LINGER`] (64 KiB at most) so the
/// close does not reset the connection before the client reads the response.
async fn write_plain(stream: &mut TcpStream, (status, body): Reject) {
    let response = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        status.as_u16(),
        status.canonical_reason().unwrap_or(""),
        body.len(),
    );
    if stream.write_all(response.as_bytes()).await.is_err() || stream.shutdown().await.is_err() {
        return;
    }
    let _ = tokio::time::timeout(LINGER, async {
        const DISCARD_LIMIT: usize = 64 * 1024;
        let mut scratch = [0u8; 4096];
        let mut discarded = 0;
        while discarded < DISCARD_LIMIT {
            let room = (DISCARD_LIMIT - discarded).min(scratch.len());
            match stream.read(&mut scratch[..room]).await {
                Ok(0) | Err(_) => break,
                Ok(n) => discarded += n,
            }
        }
    })
    .await;
}

fn error_response(status: StatusCode, body: &'static str) -> ErrorResponse {
    let mut response = ErrorResponse::new(Some(body.to_owned()));
    *response.status_mut() = status;
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    headers.insert(header::CONTENT_LENGTH, HeaderValue::from(body.len()));
    headers.insert(header::CONNECTION, HeaderValue::from_static("close"));
    response
}

/// Replays the already-read request head before reading from `inner`.
pub(crate) struct Prefixed<S> {
    head: Vec<u8>,
    pos: usize,
    inner: S,
}

impl<S: AsyncRead + Unpin> AsyncRead for Prefixed<S> {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        if this.pos < this.head.len() {
            let n = (this.head.len() - this.pos).min(buf.remaining());
            buf.put_slice(&this.head[this.pos..this.pos + n]);
            this.pos += n;
            if this.pos == this.head.len() {
                this.head = Vec::new();
                this.pos = 0;
            }
            return Poll::Ready(Ok(()));
        }
        Pin::new(&mut this.inner).poll_read(cx, buf)
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for Prefixed<S> {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.get_mut().inner).poll_write(cx, buf)
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_flush(cx)
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_shutdown(cx)
    }

    fn poll_write_vectored(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[io::IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.get_mut().inner).poll_write_vectored(cx, bufs)
    }

    fn is_write_vectored(&self) -> bool {
        self.inner.is_write_vectored()
    }
}
