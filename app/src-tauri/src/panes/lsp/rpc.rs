//! LSP base protocol over a child's stdio: `Content-Length` framing, request/response correlation,
//! and replies to the requests servers send their client.

use std::{
    collections::HashMap,
    io::{Read, Write},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicI64, Ordering},
        mpsc,
    },
    time::{Duration, Instant},
};

use parking_lot::Mutex;
use serde_json::{Value, json};

/// Headers longer than this without a terminating blank line mean the stream is not LSP.
const MAX_HEADER: usize = 8 * 1024;
/// Bodies above this are treated as a broken stream rather than buffered.
const MAX_BODY: usize = 512 * 1024 * 1024;

/// Incremental `Content-Length` frame parser; bytes arrive in arbitrary chunks.
#[derive(Default)]
pub struct FrameReader {
    buf: Vec<u8>,
}

impl FrameReader {
    pub fn push(&mut self, bytes: &[u8]) {
        self.buf.extend_from_slice(bytes);
    }

    /// The next complete message body, `None` until one has fully arrived. Errors mean the
    /// stream is unusable.
    pub fn next_frame(&mut self) -> Result<Option<Vec<u8>>, String> {
        let Some(end) = self.buf.windows(4).position(|w| w == b"\r\n\r\n") else {
            if self.buf.len() > MAX_HEADER {
                return Err("LSP header too long".into());
            }
            return Ok(None);
        };
        let header =
            std::str::from_utf8(&self.buf[..end]).map_err(|_| "LSP header is not UTF-8")?;
        let mut length = None;
        for line in header.split("\r\n") {
            if let Some((name, value)) = line.split_once(':')
                && name.trim().eq_ignore_ascii_case("content-length")
            {
                length = Some(
                    value
                        .trim()
                        .parse::<usize>()
                        .map_err(|_| format!("bad Content-Length {:?}", value.trim()))?,
                );
            }
        }
        let length = length.ok_or("LSP header without Content-Length")?;
        if length > MAX_BODY {
            return Err(format!("LSP message too large ({length} bytes)"));
        }
        let start = end + 4;
        if self.buf.len() < start + length {
            return Ok(None);
        }
        let body = self.buf[start..start + length].to_vec();
        self.buf.drain(..start + length);
        Ok(Some(body))
    }
}

#[derive(Debug)]
pub enum RpcError {
    /// The server answered with a JSON-RPC error.
    Server {
        code: i64,
        message: String,
    },
    /// The connection closed (server exited) before the answer.
    Closed,
    Timeout,
    /// The server stopped reading its input: a message could not be written in time. The
    /// connection is closed; the owner must stop the process.
    Stalled,
    Io(String),
}

impl std::fmt::Display for RpcError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Server { code, message } => write!(f, "{message} ({code})"),
            Self::Closed => f.write_str("the language server exited"),
            Self::Timeout => f.write_str("the language server did not answer in time"),
            Self::Stalled => f.write_str("the language server stopped reading its input"),
            Self::Io(err) => write!(f, "writing to the language server failed: {err}"),
        }
    }
}

type Reply = Result<Value, RpcError>;

/// A framed message for the writer thread; `written` (when set) receives the write's outcome.
struct Outgoing {
    frame: Vec<u8>,
    written: Option<mpsc::SyncSender<Result<(), String>>>,
}

/// One server connection. Requests block the calling thread until answered; a reader thread
/// dispatches responses, answers server requests and forwards notifications. A writer thread owns
/// stdin, so neither callers nor the reader ever block on a server that stops reading: callers wait
/// for their own write with a deadline, the reader's replies are only queued.
pub struct Connection {
    /// Queue of the writer thread; `None` once closed.
    outgoing: Mutex<Option<mpsc::Sender<Outgoing>>>,
    pending: Mutex<HashMap<i64, mpsc::Sender<Reply>>>,
    next_id: AtomicI64,
    closed: AtomicBool,
    /// Answer to `workspace/workspaceFolders`.
    workspace_folders: Value,
}

impl Connection {
    /// Starts the writer thread on `stdin` and the reader thread on `stdout`. `on_notification`
    /// runs on the reader thread for every server notification; `on_close` runs once when the
    /// stream ends (server exit or kill).
    pub fn start(
        stdin: impl Write + Send + 'static,
        stdout: impl Read + Send + 'static,
        workspace_folders: Value,
        on_notification: impl Fn(&str, &Value) + Send + 'static,
        on_close: impl FnOnce() + Send + 'static,
    ) -> std::io::Result<Arc<Self>> {
        let (outgoing, queue) = mpsc::channel();
        std::thread::Builder::new()
            .name("lsp-writer".into())
            .spawn(move || write_loop(stdin, &queue))?;
        let conn = Arc::new(Self {
            outgoing: Mutex::new(Some(outgoing)),
            pending: Mutex::new(HashMap::new()),
            next_id: AtomicI64::new(1),
            closed: AtomicBool::new(false),
            workspace_folders,
        });
        let reader = conn.clone();
        std::thread::Builder::new()
            .name("lsp-reader".into())
            .spawn(move || {
                reader.read_loop(stdout, &on_notification);
                reader.close();
                on_close();
            })?;
        Ok(conn)
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }

    fn read_loop(&self, mut stdout: impl Read, on_notification: &dyn Fn(&str, &Value)) {
        let mut frames = FrameReader::default();
        let mut chunk = vec![0u8; 64 * 1024];
        loop {
            let n = match stdout.read(&mut chunk) {
                Ok(0) | Err(_) => return,
                Ok(n) => n,
            };
            frames.push(&chunk[..n]);
            loop {
                match frames.next_frame() {
                    Ok(Some(body)) => self.dispatch(&body, on_notification),
                    Ok(None) => break,
                    Err(_) => return,
                }
            }
        }
    }

    /// Marks the connection closed, fails waiting requests and stops queuing writes (the writer
    /// thread ends once its queue drains or its pipe breaks).
    fn close(&self) {
        self.closed.store(true, Ordering::Release);
        self.outgoing.lock().take();
        for (_, waiter) in self.pending.lock().drain() {
            let _ = waiter.send(Err(RpcError::Closed));
        }
    }

    fn dispatch(&self, body: &[u8], on_notification: &dyn Fn(&str, &Value)) {
        let Ok(message) = serde_json::from_slice::<Value>(body) else {
            return;
        };
        let id = message.get("id").filter(|id| !id.is_null());
        match (message.get("method").and_then(Value::as_str), id) {
            (Some(method), Some(id)) => {
                let params = message.get("params").unwrap_or(&Value::Null);
                let reply = match server_request(method, params, &self.workspace_folders) {
                    Ok(result) => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
                    Err((code, text)) => json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": { "code": code, "message": text },
                    }),
                };
                // Queued only: the reader must keep draining stdout even when stdin is stuck.
                let _ = self.send(&reply, None);
            }
            (Some(method), None) => {
                on_notification(method, message.get("params").unwrap_or(&Value::Null));
            }
            (None, Some(id)) => {
                let Some(waiter) = id.as_i64().and_then(|id| self.pending.lock().remove(&id))
                else {
                    return;
                };
                let reply = match message.get("error") {
                    Some(error) if !error.is_null() => Err(RpcError::Server {
                        code: error.get("code").and_then(Value::as_i64).unwrap_or(0),
                        message: error
                            .get("message")
                            .and_then(Value::as_str)
                            .unwrap_or("unknown error")
                            .to_owned(),
                    }),
                    _ => Ok(message.get("result").cloned().unwrap_or(Value::Null)),
                };
                let _ = waiter.send(reply);
            }
            (None, None) => {}
        }
    }

    /// Queues `message`. With a `deadline`, waits until it is written; a write still not done
    /// by then closes the connection (`Stalled`). Without one, returns once queued.
    fn send(&self, message: &Value, deadline: Option<Instant>) -> Result<(), RpcError> {
        let body = serde_json::to_vec(message).map_err(|e| RpcError::Io(e.to_string()))?;
        let mut frame = format!("Content-Length: {}\r\n\r\n", body.len()).into_bytes();
        frame.extend_from_slice(&body);
        let (written, done) = match deadline {
            Some(_) => {
                let (tx, rx) = mpsc::sync_channel(1);
                (Some(tx), Some(rx))
            }
            None => (None, None),
        };
        self.outgoing
            .lock()
            .as_ref()
            .ok_or(RpcError::Closed)?
            .send(Outgoing { frame, written })
            .map_err(|_| RpcError::Closed)?;
        let (Some(deadline), Some(done)) = (deadline, done) else {
            return Ok(());
        };
        match done.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(result) => result.map_err(RpcError::Io),
            Err(mpsc::RecvTimeoutError::Timeout) => {
                self.close();
                Err(RpcError::Stalled)
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => Err(RpcError::Closed),
        }
    }

    /// Sends a notification, waiting up to `timeout` for it to be written.
    pub fn notify(&self, method: &str, params: Value, timeout: Duration) -> Result<(), RpcError> {
        self.send(
            &json!({ "jsonrpc": "2.0", "method": method, "params": params }),
            Some(Instant::now() + timeout),
        )
    }

    /// Sends a request and waits for its answer; writing and waiting share one `timeout`. A
    /// timed-out request is cancelled (`$/cancelRequest`, queued without waiting).
    pub fn request(&self, method: &str, params: Value, timeout: Duration) -> Reply {
        let deadline = Instant::now() + timeout;
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel();
        self.pending.lock().insert(id, tx);
        if self.is_closed() {
            self.pending.lock().remove(&id);
            return Err(RpcError::Closed);
        }
        let message = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        if let Err(err) = self.send(&message, Some(deadline)) {
            self.pending.lock().remove(&id);
            return Err(err);
        }
        match rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(reply) => reply,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                self.pending.lock().remove(&id);
                let cancel = json!({
                    "jsonrpc": "2.0",
                    "method": "$/cancelRequest",
                    "params": { "id": id },
                });
                let _ = self.send(&cancel, None);
                Err(RpcError::Timeout)
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => Err(RpcError::Closed),
        }
    }
}

/// Writes queued frames to `stdin` in order until the queue closes or a write fails.
fn write_loop(mut stdin: impl Write, queue: &mpsc::Receiver<Outgoing>) {
    for Outgoing { frame, written } in queue {
        let result = stdin
            .write_all(&frame)
            .and_then(|()| stdin.flush())
            .map_err(|e| e.to_string());
        let failed = result.is_err();
        if let Some(written) = written {
            let _ = written.send(result);
        }
        if failed {
            return;
        }
    }
}

/// Answers a server→client request. This client registers nothing dynamically, has no
/// settings to offer and shows no UI, so it acknowledges the protocol-required requests with
/// neutral values and rejects the rest as unsupported.
fn server_request(method: &str, params: &Value, folders: &Value) -> Result<Value, (i64, String)> {
    match method {
        // One `null` per requested section: "no client-side configuration".
        "workspace/configuration" => {
            let items = params
                .get("items")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            Ok(Value::Array(vec![Value::Null; items]))
        }
        "client/registerCapability"
        | "client/unregisterCapability"
        | "window/workDoneProgress/create"
        | "window/showMessageRequest"
        | "workspace/codeLens/refresh"
        | "workspace/semanticTokens/refresh"
        | "workspace/inlayHint/refresh"
        | "workspace/inlineValue/refresh"
        | "workspace/diagnostic/refresh" => Ok(Value::Null),
        "workspace/workspaceFolders" => Ok(folders.clone()),
        "workspace/applyEdit" => Ok(json!({
            "applied": false,
            "failureReason": "OMP Desktop does not apply language server edits",
        })),
        _ => Err((-32601, format!("unsupported request {method}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(body: &str) -> Vec<u8> {
        format!("Content-Length: {}\r\n\r\n{body}", body.len()).into_bytes()
    }

    /// A server that stops reading stdin: a write that cannot finish closes the connection by
    /// its deadline, and the reader keeps dispatching meanwhile (its reply to a server request is
    /// queued behind the stuck write instead of blocking it).
    #[test]
    fn stalled_stdin_closes_the_connection_and_never_blocks_the_reader() {
        let (unread, stdin) = std::io::pipe().unwrap();
        let (stdout, mut server_out) = std::io::pipe().unwrap();
        let (tx, notifications) = mpsc::channel();
        let conn = Connection::start(
            stdin,
            stdout,
            json!([]),
            move |method, _| {
                let _ = tx.send(method.to_owned());
            },
            || {},
        )
        .unwrap();
        let big = "x".repeat(8 * 1024 * 1024);
        let writer = {
            let conn = conn.clone();
            std::thread::spawn(move || {
                conn.notify(
                    "textDocument/didOpen",
                    json!({ "text": big }),
                    Duration::from_secs(2),
                )
            })
        };
        std::thread::sleep(Duration::from_millis(200));
        server_out
            .write_all(&frame(
                r#"{"jsonrpc":"2.0","id":7,"method":"workspace/configuration","params":{"items":[{}]}}"#,
            ))
            .unwrap();
        server_out
            .write_all(&frame(r#"{"jsonrpc":"2.0","method":"after"}"#))
            .unwrap();
        assert_eq!(
            notifications.recv_timeout(Duration::from_secs(1)).unwrap(),
            "after"
        );
        assert!(matches!(writer.join().unwrap(), Err(RpcError::Stalled)));
        assert!(conn.is_closed());
        let started = Instant::now();
        assert!(matches!(
            conn.request("x", json!({}), Duration::from_secs(5)),
            Err(RpcError::Closed)
        ));
        assert!(started.elapsed() < Duration::from_secs(1));
        drop(unread);
    }

    #[test]
    fn frames_split_across_reads_and_batched_in_one_read() {
        let first = r#"{"id":1,"result":"ünïcode"}"#;
        let second = r#"{"method":"x"}"#;
        let mut bytes = frame(first);
        bytes.extend(
            format!(
                "Content-Type: application/vscode-jsonrpc; charset=utf-8\r\ncontent-length: {}\r\n\r\n{second}",
                second.len()
            )
            .into_bytes(),
        );
        bytes.extend(frame("{}"));

        // One byte at a time: headers and multi-byte UTF-8 bodies split everywhere.
        let mut reader = FrameReader::default();
        let mut got = Vec::new();
        for byte in &bytes {
            reader.push(std::slice::from_ref(byte));
            while let Some(body) = reader.next_frame().unwrap() {
                got.push(String::from_utf8(body).unwrap());
            }
        }
        assert_eq!(got, [first, second, "{}"]);

        // Everything at once.
        let mut reader = FrameReader::default();
        reader.push(&bytes);
        let mut count = 0;
        while reader.next_frame().unwrap().is_some() {
            count += 1;
        }
        assert_eq!(count, 3);
    }

    #[test]
    fn broken_headers_are_errors() {
        let mut reader = FrameReader::default();
        reader.push(b"Content-Type: x\r\n\r\n{}");
        assert!(reader.next_frame().is_err());
        let mut reader = FrameReader::default();
        reader.push(b"Content-Length: nope\r\n\r\n");
        assert!(reader.next_frame().is_err());
        let mut reader = FrameReader::default();
        reader.push(&vec![b'a'; MAX_HEADER + 1]);
        assert!(reader.next_frame().is_err());
    }
}
