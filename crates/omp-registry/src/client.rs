//! One-shot NDJSON requests to a registry endpoint (one request per connection).

use std::fmt;
use std::time::Duration;

use serde_json::{Map, Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::REGISTRY_VERSION;
use crate::metadata::Metadata;
use crate::snapshot::{Access, Snapshot, parse_snapshot};

/// Responses above this are skipped (upstream `MAX_RESPONSE_BYTES`).
const MAX_RESPONSE_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum QueryError {
    /// The endpoint does not exist: the publishing process is gone (artifacts may be stale).
    Dead,
    /// Deadline passed before a full response line arrived.
    Timeout,
    /// I/O error that says nothing about liveness (access denied, busy, reset, ...).
    Io(String),
    /// Malformed, oversized, or version-mismatched response.
    Protocol,
    /// Structured `{ok:false,error}` from the host (e.g. `stale_generation`).
    Remote(String),
}

impl fmt::Display for QueryError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            QueryError::Dead => f.write_str("endpoint gone"),
            QueryError::Timeout => f.write_str("timed out"),
            QueryError::Io(e) => write!(f, "io error: {e}"),
            QueryError::Protocol => f.write_str("malformed response"),
            QueryError::Remote(code) => write!(f, "host error: {code}"),
        }
    }
}

impl std::error::Error for QueryError {}

/// Query the live snapshot. Refuses metadata of a foreign registry version without connecting.
pub async fn query_snapshot(meta: &Metadata, timeout: Duration) -> Result<Snapshot, QueryError> {
    let resp = query(meta, json!({"op": "snapshot"}), timeout).await?;
    resp.get("snapshot")
        .and_then(parse_snapshot)
        .ok_or(QueryError::Protocol)
}

/// Request a browser deep link for `access` bound to `generation`. The URL is a capability:
/// callers must never log it.
pub async fn query_link(
    meta: &Metadata,
    access: Access,
    generation: u64,
    timeout: Duration,
) -> Result<String, QueryError> {
    let resp = query(
        meta,
        json!({"op": "link", "access": access.as_str(), "generation": generation}),
        timeout,
    )
    .await?;
    resp.get("url")
        .and_then(Value::as_str)
        .filter(|u| !u.is_empty())
        .map(str::to_owned)
        .ok_or(QueryError::Protocol)
}

async fn query(
    meta: &Metadata,
    request: Value,
    timeout: Duration,
) -> Result<Map<String, Value>, QueryError> {
    if meta.version != REGISTRY_VERSION {
        return Err(QueryError::Protocol);
    }
    let mut line = match request {
        Value::Object(mut fields) => {
            fields.insert("v".into(), REGISTRY_VERSION.into());
            fields.insert("token".into(), meta.token.clone().into());
            Value::Object(fields).to_string()
        }
        _ => return Err(QueryError::Protocol),
    };
    line.push('\n');
    match tokio::time::timeout(timeout, exchange(&meta.endpoint, line.as_bytes())).await {
        Ok(result) => parse_response(&result?),
        Err(_) => Err(QueryError::Timeout),
    }
}

fn parse_response(raw: &[u8]) -> Result<Map<String, Value>, QueryError> {
    let value: Value = serde_json::from_slice(raw).map_err(|_| QueryError::Protocol)?;
    let Value::Object(map) = value else {
        return Err(QueryError::Protocol);
    };
    if map.get("ok") != Some(&Value::Bool(true)) {
        return Err(match map.get("error").and_then(Value::as_str) {
            Some(code) => QueryError::Remote(code.to_owned()),
            None => QueryError::Protocol,
        });
    }
    if map.get("v").and_then(Value::as_u64) != Some(REGISTRY_VERSION) {
        return Err(QueryError::Protocol);
    }
    Ok(map)
}

/// Write one request line and read the first response line (without the LF).
async fn exchange(endpoint: &str, request: &[u8]) -> Result<Vec<u8>, QueryError> {
    let mut stream = connect(endpoint).await?;
    stream
        .write_all(request)
        .await
        .map_err(|e| QueryError::Io(e.to_string()))?;
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 4096];
    loop {
        let n = stream
            .read(&mut chunk)
            .await
            .map_err(|e| QueryError::Io(e.to_string()))?;
        if n == 0 {
            // Closed before a complete line.
            return Err(QueryError::Protocol);
        }
        let start = buf.len();
        buf.extend_from_slice(&chunk[..n]);
        if let Some(pos) = buf[start..].iter().position(|&b| b == b'\n') {
            buf.truncate(start + pos);
            return Ok(buf);
        }
        if buf.len() > MAX_RESPONSE_BYTES {
            return Err(QueryError::Protocol);
        }
    }
}

#[cfg(windows)]
async fn connect(
    endpoint: &str,
) -> Result<tokio::net::windows::named_pipe::NamedPipeClient, QueryError> {
    use tokio::net::windows::named_pipe::ClientOptions;
    use windows_sys::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_PIPE_BUSY};
    loop {
        match ClientOptions::new().open(endpoint) {
            Ok(client) => return Ok(client),
            Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY as i32) => {
                // Every server instance is momentarily taken; the caller's deadline bounds this.
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            Err(e) if e.raw_os_error() == Some(ERROR_FILE_NOT_FOUND as i32) => {
                return Err(QueryError::Dead);
            }
            Err(e) => return Err(QueryError::Io(e.to_string())),
        }
    }
}

#[cfg(not(windows))]
async fn connect(endpoint: &str) -> Result<tokio::net::UnixStream, QueryError> {
    use std::io::ErrorKind;
    tokio::net::UnixStream::connect(endpoint)
        .await
        .map_err(|e| match e.kind() {
            ErrorKind::NotFound | ErrorKind::ConnectionRefused => QueryError::Dead,
            _ => QueryError::Io(e.to_string()),
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn response_gate() {
        assert!(parse_response(br#"{"ok":true,"v":1,"url":"x"}"#).is_ok());
        assert_eq!(
            parse_response(br#"{"ok":false,"v":1,"error":"stale_generation"}"#),
            Err(QueryError::Remote("stale_generation".into()))
        );
        assert_eq!(
            parse_response(br#"{"ok":true,"v":2}"#),
            Err(QueryError::Protocol)
        );
        assert_eq!(parse_response(b"[1]"), Err(QueryError::Protocol));
        assert_eq!(parse_response(br#"{"ok":1}"#), Err(QueryError::Protocol));
    }
}
