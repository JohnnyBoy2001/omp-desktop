//! Loopback-only tests: local routing/lifecycle/limits/handshake/backpressure, and the upstream bridge against an
//! in-test mock of the public relay (reference behavior, plus modes that answer the first N hosts with 4009 and
//! optionally hold TCP open after that close).

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use parking_lot::Mutex;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, watch};
use tokio::time::{Instant, timeout};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::{Error as WsError, Message, Utf8Bytes};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

use super::*;
use crate::conn::{CONTROL_RESERVE, Conn, SLOW_CONSUMER, close_frame};
use crate::handshake::MAX_PENDING;

const WAIT: Duration = Duration::from_secs(5);
const ALLOWED_ORIGIN: &str = "http://tauri.localhost";
const ROOM: &str = "Room_ABCdef-0123456789";
const MIB: usize = 1 << 20;

fn config(upstream_port: Option<u16>) -> RelayConfig {
    RelayConfig {
        port: 0,
        allowed_origins: vec![ALLOWED_ORIGIN.to_owned()],
        // Port 9 (discard) is never dialed: upstream stays disabled without a mock.
        upstream_origin: format!("ws://127.0.0.1:{}", upstream_port.unwrap_or(9)),
        upstream_enabled: upstream_port.is_some(),
    }
}

struct TestRelay {
    handle: RelayHandle,
    stop: watch::Sender<bool>,
}

async fn start_relay(upstream_port: Option<u16>) -> TestRelay {
    let relay = Relay::bind(config(upstream_port))
        .await
        .expect("bind relay");
    assert_ne!(relay.port(), 0);
    let (stop, stop_rx) = watch::channel(false);
    let handle = relay.spawn(stop_rx);
    TestRelay { handle, stop }
}

fn frame(header: u32, body: &[u8]) -> Vec<u8> {
    let mut out = header.to_be_bytes().to_vec();
    out.extend_from_slice(body);
    out
}

fn big_frame(header: u32, size: usize) -> Vec<u8> {
    frame(header, &vec![0x5A; size - 4])
}

fn joined(peer: u32) -> Value {
    json!({"t": "peer-joined", "peer": peer})
}

fn left(peer: u32) -> Value {
    json!({"t": "peer-left", "peer": peer})
}

fn room_closed() -> Value {
    json!({"t": "room-closed"})
}

async fn wait_until(what: &str, mut cond: impl FnMut() -> bool) {
    let waited = timeout(Duration::from_secs(10), async {
        while !cond() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await;
    assert!(waited.is_ok(), "timed out waiting for {what}");
}

async fn wait_confirmed(relay: &TestRelay, count: usize) {
    let handle = relay.handle.clone();
    wait_until("upstream confirm", || {
        handle.status().upstream_connected == count
    })
    .await;
}

struct Client(WebSocketStream<MaybeTlsStream<TcpStream>>);

async fn connect(port: u16, room: &str, role: &str) -> Client {
    let url = format!("ws://127.0.0.1:{port}/r/{room}?role={role}");
    let (ws, _) = tokio_tungstenite::connect_async(url)
        .await
        .expect("connect");
    Client(ws)
}

impl Client {
    /// Next data/close message (pings skipped); `None` once the socket ends.
    async fn next(&mut self) -> Option<Message> {
        loop {
            match timeout(WAIT, self.0.next())
                .await
                .expect("timed out waiting for a message")
            {
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                Some(Ok(msg)) => return Some(msg),
                _ => return None,
            }
        }
    }

    async fn json(&mut self) -> Value {
        match self.next().await {
            Some(Message::Text(text)) => serde_json::from_str(&text).expect("json control"),
            other => panic!("expected a text control, got {other:?}"),
        }
    }

    async fn binary(&mut self) -> Vec<u8> {
        match self.next().await {
            Some(Message::Binary(data)) => data.to_vec(),
            other => panic!("expected a binary frame, got {other:?}"),
        }
    }

    /// Skips binary frames until the next control.
    async fn next_control(&mut self) -> Value {
        loop {
            match self.next().await {
                Some(Message::Binary(_)) => {}
                Some(Message::Text(text)) => {
                    return serde_json::from_str(&text).expect("json control");
                }
                other => panic!("expected a control, got {other:?}"),
            }
        }
    }

    async fn close_code(&mut self) -> Option<u16> {
        match self.next().await {
            Some(Message::Close(frame)) => frame.map(|f| u16::from(f.code)),
            None => None,
            other => panic!("expected a close, got {other:?}"),
        }
    }

    async fn send_binary(&mut self, data: Vec<u8>) {
        self.0
            .send(Message::Binary(data.into()))
            .await
            .expect("send binary");
    }

    async fn send_text(&mut self, text: &str) {
        self.0
            .send(Message::Text(text.into()))
            .await
            .expect("send text");
    }

    async fn close(mut self) {
        let _ = self.0.close(None).await;
        let _ = timeout(WAIT, async {
            while let Some(Ok(_)) = self.0.next().await {}
        })
        .await;
    }
}

/// Sends `count` frames of `size` bytes from a background task until the socket fails; returns the receive half's
/// close code.
async fn flood_until_closed(client: Client, header: u32, count: usize, size: usize) -> Option<u16> {
    let (mut sink, mut stream) = client.0.split();
    let sender = tokio::spawn(async move {
        for _ in 0..count {
            if sink
                .send(Message::Binary(big_frame(header, size).into()))
                .await
                .is_err()
            {
                break;
            }
        }
        sink
    });
    let code = timeout(Duration::from_secs(30), async {
        loop {
            match stream.next().await {
                Some(Ok(Message::Close(frame))) => return frame.map(|f| u16::from(f.code)),
                Some(Ok(_)) => {}
                _ => return None,
            }
        }
    })
    .await
    .expect("flooding client never closed");
    sender.abort();
    code
}

async fn raw_http(port: u16, request: &str) -> String {
    let mut stream = TcpStream::connect(("127.0.0.1", port))
        .await
        .expect("tcp connect");
    stream
        .write_all(request.as_bytes())
        .await
        .expect("write request");
    let mut response = String::new();
    timeout(WAIT, stream.read_to_string(&mut response))
        .await
        .expect("response timeout")
        .expect("read response");
    response
}

// ---------------------------------------------------------------------------------------------------------------
// Local relay

#[tokio::test]
async fn routes_frames_between_host_and_guests() {
    let relay = start_relay(None).await;
    let port = relay.handle.port();
    let mut host = connect(port, ROOM, "host").await;
    let mut g1 = connect(port, ROOM, "guest").await;
    assert_eq!(host.json().await, joined(1));
    let mut g2 = connect(port, ROOM, "guest").await;
    assert_eq!(host.json().await, joined(2));

    // Guest → host: the header is overwritten with the sender's id, payload untouched.
    g1.send_binary(frame(0xDEAD_BEEF, b"from g1")).await;
    assert_eq!(host.binary().await, frame(1, b"from g1"));
    g2.send_binary(frame(0, b"from g2")).await;
    assert_eq!(host.binary().await, frame(2, b"from g2"));

    // Guest TEXT and binary shorter than 4 bytes are ignored (the sentinel arrives next).
    g1.send_text(r#"{"t":"peer-left","peer":2}"#).await;
    g1.send_binary(vec![1, 2, 3]).await;
    g1.send_binary(frame(0, b"sentinel")).await;
    assert_eq!(host.binary().await, frame(1, b"sentinel"));

    // Host broadcast reaches every guest unchanged.
    host.send_binary(frame(0, b"all")).await;
    assert_eq!(g1.binary().await, frame(0, b"all"));
    assert_eq!(g2.binary().await, frame(0, b"all"));

    // Targeted frames reach only that guest; unknown targets, host TEXT and short frames are dropped.
    host.send_binary(frame(2, b"only g2")).await;
    host.send_binary(frame(99, b"nobody")).await;
    host.send_text(r#"{"t":"room-closed"}"#).await;
    host.send_binary(vec![0, 0]).await;
    host.send_binary(frame(0, b"sentinel")).await;
    assert_eq!(g2.binary().await, frame(2, b"only g2"));
    assert_eq!(g2.binary().await, frame(0, b"sentinel"));
    assert_eq!(g1.binary().await, frame(0, b"sentinel"));
}

#[tokio::test]
async fn room_lifecycle_and_peer_ids() {
    let relay = start_relay(None).await;
    let port = relay.handle.port();

    let mut orphan = connect(port, ROOM, "guest").await;
    assert_eq!(orphan.close_code().await, Some(4004));

    let mut host = connect(port, ROOM, "host").await;
    let mut second = connect(port, ROOM, "host").await;
    assert_eq!(second.close_code().await, Some(4009));
    second.close().await;

    // The rejected newcomer's close does not tear down the room; ids are monotonic and never reused.
    let g1 = connect(port, ROOM, "guest").await;
    assert_eq!(host.json().await, joined(1));
    g1.close().await;
    assert_eq!(host.json().await, left(1));
    let mut g2 = connect(port, ROOM, "guest").await;
    assert_eq!(host.json().await, joined(2));
    assert_eq!(relay.handle.status().rooms, 1);

    // Host leaves: guests get room-closed then 4001; the room is gone.
    host.close().await;
    assert_eq!(g2.json().await, room_closed());
    assert_eq!(g2.close_code().await, Some(4001));
    wait_until("room removal", || relay.handle.status().rooms == 0).await;

    // A recreated room starts allocating at 1 again.
    let mut host = connect(port, ROOM, "host").await;
    let _g = connect(port, ROOM, "guest").await;
    assert_eq!(host.json().await, joined(1));
}

#[tokio::test]
async fn shutdown_closes_guests_host_and_upstream() {
    let mut mock = MockUpstream::start(0, false).await;
    let relay = start_relay(Some(mock.port)).await;
    let port = relay.handle.port();
    let mut host = connect(port, ROOM, "host").await;
    assert_eq!(mock.event().await, Event::Opened);
    let mut guest = connect(port, ROOM, "guest").await;
    assert_eq!(host.json().await, joined(1));
    let closed = relay.handle.closed();

    relay.stop.send(true).expect("signal shutdown");
    assert_eq!(guest.json().await, room_closed());
    assert_eq!(guest.close_code().await, Some(4001));
    assert_eq!(host.close_code().await, Some(1001));
    assert_eq!(mock.event().await, Event::Closed(Some(1000)));
    timeout(WAIT, closed)
        .await
        .expect("closed() resolves after shutdown");
    assert_eq!(relay.handle.shared.live_tasks(), 0);
}

#[tokio::test]
async fn http_validation_and_origin() {
    let relay = start_relay(None).await;
    let port = relay.handle.port();

    let response = raw_http(port, "GET /r/short?role=host HTTP/1.1\r\nHost: x\r\n\r\n").await;
    assert!(response.starts_with("HTTP/1.1 404"), "{response}");
    assert!(response.ends_with("\r\n\r\nnot found"), "{response}");
    let response = raw_http(
        port,
        &format!("GET /r/{ROOM}?role=admin HTTP/1.1\r\nHost: x\r\n\r\n"),
    )
    .await;
    assert!(response.starts_with("HTTP/1.1 404"), "{response}");
    let response = raw_http(
        port,
        &format!("GET /r/{ROOM}/x?role=host HTTP/1.1\r\nHost: x\r\n\r\n"),
    )
    .await;
    assert!(response.starts_with("HTTP/1.1 404"), "{response}");
    let response = raw_http(
        port,
        &format!("GET /r/{ROOM}?x=1&role=guest HTTP/1.1\r\nHost: x\r\n\r\n"),
    )
    .await;
    assert!(response.starts_with("HTTP/1.1 426"), "{response}");
    assert!(
        response.ends_with("\r\n\r\nwebsocket upgrade required"),
        "{response}"
    );

    let upgrade = |path: String, origin: Option<&'static str>| {
        let mut req = format!("ws://127.0.0.1:{port}{path}")
            .into_client_request()
            .expect("request");
        if let Some(origin) = origin {
            req.headers_mut()
                .insert("Origin", HeaderValue::from_static(origin));
        }
        tokio_tungstenite::connect_async(req)
    };
    let status = |result: Result<_, WsError>| match result {
        Ok(_) => 101,
        Err(WsError::Http(response)) => response.status().as_u16(),
        Err(e) => panic!("unexpected handshake error: {e}"),
    };
    assert_eq!(
        status(upgrade(format!("/r/{ROOM}?role=nope"), None).await),
        404
    );
    for origin in [
        "https://evil.example",
        "null",
        "HTTP://TAURI.LOCALHOST",
        "http://tauri.localhost:1420",
        "",
    ] {
        let result = upgrade(format!("/r/{ROOM}?role=host"), Some(origin)).await;
        assert_eq!(status(result), 403, "origin {origin:?}");
    }
    assert_eq!(
        status(upgrade(format!("/r/{ROOM}?role=host"), Some(ALLOWED_ORIGIN)).await),
        101
    );
    assert_eq!(
        status(upgrade("/r/another-room-1?role=host".to_owned(), None).await),
        101
    );
}

#[tokio::test]
async fn incomplete_upgrades_get_http_responses() {
    let relay = start_relay(None).await;
    let port = relay.handle.port();
    let request = |path: &str, extra: &str| {
        format!(
            "GET {path} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n{extra}\r\n"
        )
    };
    let valid = format!("/r/{ROOM}?role=host");
    for (path, extra, status) in [
        (valid.as_str(), "Sec-WebSocket-Version: 13\r\n", "426"),
        (
            valid.as_str(),
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n",
            "426",
        ),
        (
            valid.as_str(),
            "Sec-WebSocket-Version: 12\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n",
            "426",
        ),
        ("/r/short?role=host", "Sec-WebSocket-Version: 13\r\n", "404"),
        ("/r/Room_ABCdef-0123456789?role=x", "", "404"),
    ] {
        let response = raw_http(port, &request(path, extra)).await;
        assert!(
            response.starts_with(&format!("HTTP/1.1 {status}")),
            "{path} {extra:?}: {response}"
        );
    }
}

#[tokio::test]
async fn sixty_fifth_guest_gets_room_full() {
    let relay = start_relay(None).await;
    let port = relay.handle.port();
    let mut host = connect(port, ROOM, "host").await;
    let mut guests = Vec::new();
    for peer in 1..=64 {
        guests.push(connect(port, ROOM, "guest").await);
        assert_eq!(host.json().await, joined(peer));
    }
    let mut extra = connect(port, ROOM, "guest").await;
    assert_eq!(extra.close_code().await, Some(4029));
}

#[tokio::test]
async fn oversized_frame_closes_with_1009() {
    let relay = start_relay(None).await;
    let port = relay.handle.port();
    let mut host = connect(port, ROOM, "host").await;
    let mut guest = connect(port, ROOM, "guest").await;
    assert_eq!(host.json().await, joined(1));
    // Only the header of a masked binary frame announcing 16 MiB + 1 bytes: the relay must refuse it unread.
    let mut header = vec![0x82, 0xFF];
    header.extend_from_slice(&((16 * MIB + 1) as u64).to_be_bytes());
    header.extend_from_slice(&[1, 2, 3, 4]);
    let MaybeTlsStream::Plain(tcp) = guest.0.get_mut() else {
        panic!("plain loopback stream expected");
    };
    tcp.write_all(&header).await.expect("write frame header");
    assert_eq!(guest.close_code().await, Some(1009));
    assert_eq!(host.json().await, left(1));
}

#[tokio::test]
async fn idle_handshakes_cannot_lock_out_a_host() {
    let relay = start_relay(None).await;
    let port = relay.handle.port();
    let shared = relay.handle.shared.clone();
    let mut idle = Vec::new();
    for _ in 0..MAX_PENDING {
        idle.push(
            TcpStream::connect(("127.0.0.1", port))
                .await
                .expect("tcp connect"),
        );
    }
    wait_until("pending pool full", || {
        shared.pending_count() == MAX_PENDING
    })
    .await;

    // A real client evicts the oldest idle handshake and gets through; the pool then has room for the next one.
    let mut host = connect(port, ROOM, "host").await;
    let _guest = connect(port, ROOM, "guest").await;
    assert_eq!(host.json().await, joined(1));
    wait_until("host and guest left the pool", || {
        shared.pending_count() == MAX_PENDING - 1
    })
    .await;
    let mut buf = [0u8; 16];
    let read = timeout(WAIT, idle[0].read(&mut buf))
        .await
        .expect("evicted socket is closed");
    assert!(
        matches!(read, Ok(0) | Err(_)),
        "evicted socket must be closed: {read:?}"
    );
    // The next-oldest idle socket is still pending (its 2 s handshake timeout has not run out).
    assert!(
        timeout(Duration::from_millis(200), idle[1].read(&mut buf))
            .await
            .is_err()
    );
}

#[tokio::test]
async fn established_socket_cap_answers_503() {
    let relay = start_relay(None).await;
    let port = relay.handle.port();
    let mut clients = Vec::new();
    for room in 0..MAX_SOCKETS / MAX_GUESTS {
        let room = format!("cap-room-{room:04}");
        clients.push(connect(port, &room, "host").await);
        for _ in 1..MAX_GUESTS {
            clients.push(connect(port, &room, "guest").await);
        }
    }
    assert_eq!(clients.len(), MAX_SOCKETS);
    let url = format!("ws://127.0.0.1:{port}/r/cap-room-0000?role=guest");
    match tokio_tungstenite::connect_async(url.as_str()).await {
        Err(WsError::Http(response)) => assert_eq!(response.status().as_u16(), 503),
        other => panic!("expected 503, got {:?}", other.map(|_| ())),
    }

    clients.pop().expect("a guest").close().await;
    let shared = relay.handle.shared.clone();
    wait_until("a socket slot frees", || {
        shared.sockets.available_permits() == 1
    })
    .await;
    let _guest = connect(port, "cap-room-0000", "guest").await;
}

#[tokio::test]
async fn oversized_request_head_gets_431() {
    let relay = start_relay(None).await;
    let port = relay.handle.port();
    let pad = "a".repeat(20 * 1024);
    let request = format!(
        "GET /r/{ROOM}?role=host HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\
         Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nX-Pad: {pad}\r\n\r\n"
    );
    let response = raw_http(port, &request).await;
    assert!(response.starts_with("HTTP/1.1 431"), "{response}");
    assert!(
        response.ends_with("\r\n\r\nrequest header too large"),
        "{response}"
    );
}

#[tokio::test]
async fn guest_flood_closes_the_guest_not_the_host() {
    let relay = start_relay(None).await;
    let port = relay.handle.port();
    let mut host = connect(port, ROOM, "host").await;
    let flooder = connect(port, ROOM, "guest").await;
    assert_eq!(host.json().await, joined(1));

    // The host stops reading; 80 MiB exceeds its 32 MiB queue plus socket buffers.
    assert_eq!(flood_until_closed(flooder, 0, 80, MIB).await, Some(1013));

    // The host was never closed: it drains the backlog, sees the flooder leave, and the room still works.
    assert_eq!(host.next_control().await, left(1));
    assert_eq!(relay.handle.status().rooms, 1);
    let mut guest = connect(port, ROOM, "guest").await;
    assert_eq!(host.json().await, joined(2));
    host.send_binary(frame(0, b"alive")).await;
    assert_eq!(guest.binary().await, frame(0, b"alive"));
}

#[tokio::test]
async fn stalled_guest_is_closed_without_blocking_others() {
    let relay = start_relay(None).await;
    let port = relay.handle.port();
    let mut host = connect(port, ROOM, "host").await;
    let _stalled = connect(port, ROOM, "guest").await;
    assert_eq!(host.json().await, joined(1));
    let mut healthy = connect(port, ROOM, "guest").await;
    assert_eq!(host.json().await, joined(2));

    const FRAMES: usize = 80;
    let send = async {
        for _ in 0..FRAMES {
            host.send_binary(big_frame(0, MIB)).await;
        }
        host
    };
    let receive = async {
        for _ in 0..FRAMES {
            assert_eq!(healthy.binary().await.len(), MIB);
        }
    };
    let (mut host, ()) = tokio::join!(send, receive);
    assert_eq!(host.json().await, left(1));
    host.send_binary(frame(0, b"after")).await;
    assert_eq!(healthy.binary().await, frame(0, b"after"));
}

#[tokio::test]
async fn room_close_drain_is_bounded_for_a_stalled_guest() {
    let relay = start_relay(None).await;
    let port = relay.handle.port();
    let mut host = connect(port, ROOM, "host").await;
    let _stalled = connect(port, ROOM, "guest").await;
    assert_eq!(host.json().await, joined(1));
    // Below the 32 MiB queue limit, so the guest is not killed; its writer blocks on the full socket.
    for _ in 0..24 {
        host.send_binary(big_frame(0, MIB)).await;
    }
    let shared = relay.handle.shared.clone();
    wait_until("both sockets live", || shared.live_tasks() == 2).await;
    let started = Instant::now();
    host.close().await;
    wait_until("stalled guest task ends", || shared.live_tasks() == 0).await;
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "drain took {:?}",
        started.elapsed()
    );
}

#[tokio::test]
async fn control_reserve_keeps_room_for_departures() {
    let shared = room::Shared::new(0, config(None));
    let (host, _host_writer) = Conn::new(shared.next_id());
    shared.join_host(ROOM, &host).expect("host joins");
    // The host never reads. Keep ten members, then churn guests until a join is refused.
    let mut kept = Vec::new();
    for _ in 0..10 {
        let (guest, writer) = Conn::new(shared.next_id());
        kept.push((
            shared.join_guest(ROOM, &guest).expect("guest joins"),
            writer,
        ));
    }
    let mut queued = 10;
    loop {
        let (guest, _writer) = Conn::new(shared.next_id());
        match shared.join_guest(ROOM, &guest) {
            Ok(member) => {
                shared.leave(&member);
                queued += 2;
            }
            Err(close) => {
                assert_eq!(close, (4029, "room is full"));
                break;
            }
        }
        assert!(queued <= CONTROL_RESERVE, "joins were never refused");
    }
    // Every kept member's departure still fits in the reserve: nothing is dropped.
    for (member, _writer) in &kept {
        shared.leave(member);
        queued += 1;
    }
    assert!(queued <= CONTROL_RESERVE);
    assert_eq!(host.control_headroom(), CONTROL_RESERVE - queued);
}

type Duplex = WebSocketStream<tokio::io::DuplexStream>;

/// A relay-side (client) socket split into halves and the upstream (server) end over an in-memory pipe; the
/// upstream has just sent close 4000, which the relay side has read (tungstenite queued the acknowledgement).
async fn upstream_closed_pair() -> (
    futures_util::stream::SplitSink<Duplex, Message>,
    futures_util::stream::SplitStream<Duplex>,
    Duplex,
) {
    use tokio_tungstenite::tungstenite::protocol::Role as WsRole;
    let (relay_end, upstream_end) = tokio::io::duplex(64 * 1024);
    let relay_side = WebSocketStream::from_raw_socket(relay_end, WsRole::Client, None).await;
    let mut upstream = WebSocketStream::from_raw_socket(upstream_end, WsRole::Server, None).await;
    let (sink, mut stream) = relay_side.split();
    upstream
        .close(Some(close_frame((4000, "going away"))))
        .await
        .expect("upstream close");
    assert!(matches!(stream.next().await, Some(Ok(Message::Close(_)))));
    (sink, stream, upstream)
}

async fn echoed_close_code(upstream: &mut Duplex) -> Option<u16> {
    match timeout(WAIT, upstream.next())
        .await
        .expect("acknowledgement timeout")
    {
        Some(Ok(Message::Close(frame))) => frame.map(|f| u16::from(f.code)),
        other => panic!("expected the close acknowledgement, got {other:?}"),
    }
}

#[tokio::test]
async fn received_close_supersedes_an_unsent_kill() {
    // A link drop queued 1013 (e.g. host overflow) but the writer had not sent it when upstream's close arrived.
    let (conn, writer) = Conn::new(1);
    let (sink, _stream, mut upstream) = upstream_closed_pair().await;
    conn.kill(SLOW_CONSUMER);
    conn.acknowledge_close();
    assert!(
        writer.run(sink).await.is_some(),
        "acknowledgement must be flushed"
    );
    assert_eq!(echoed_close_code(&mut upstream).await, Some(4000));
}

#[tokio::test]
async fn late_local_close_still_flushes_the_acknowledgement() {
    // The writer only sees the local kill; tungstenite refuses the second close, so the queued reply is flushed.
    let (conn, writer) = Conn::new(1);
    let (sink, _stream, mut upstream) = upstream_closed_pair().await;
    conn.kill(SLOW_CONSUMER);
    assert!(
        writer.run(sink).await.is_some(),
        "acknowledgement must be flushed"
    );
    assert_eq!(echoed_close_code(&mut upstream).await, Some(4000));
}

#[test]
fn data_queue_limit_spares_the_control_reserve() {
    let (conn, _writer) = Conn::new(1);
    let mut sent = 0;
    while conn.send(Message::Binary(vec![0; 8].into())) {
        sent += 1;
    }
    assert_eq!(sent, 1024);
    for _ in 0..CONTROL_RESERVE {
        assert!(conn.send_control(Message::Text("{}".into())));
    }
    assert_eq!(conn.control_headroom(), 0);
}

// ---------------------------------------------------------------------------------------------------------------
// Upstream bridge

/// What the mock saw from the relay's upstream host connection.
#[derive(Debug, PartialEq)]
enum Event {
    Opened,
    Rejected,
    /// Close code the host sent; `None` = connection dropped without a close frame.
    Closed(Option<u16>),
}

#[derive(Default)]
struct MockState {
    host: Option<(u64, mpsc::UnboundedSender<Message>)>,
    guests: HashMap<u32, mpsc::UnboundedSender<Message>>,
    next_peer: u32,
    next_conn: u64,
    /// Hosts still to be answered with 4009 before one is accepted.
    reject_hosts: usize,
    /// Keep TCP open for 10 s after a 4009 (as my.omp.sh may).
    hold_rejected: bool,
}

/// Single-room stand-in for the public relay (reference routing and lifecycle).
struct MockUpstream {
    port: u16,
    state: Arc<Mutex<MockState>>,
    events: mpsc::UnboundedReceiver<Event>,
}

impl MockUpstream {
    async fn start(reject_hosts: usize, hold_rejected: bool) -> MockUpstream {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind mock");
        let port = listener.local_addr().expect("mock addr").port();
        let state = Arc::new(Mutex::new(MockState {
            reject_hosts,
            hold_rejected,
            ..MockState::default()
        }));
        let (events_tx, events) = mpsc::unbounded_channel();
        let accept_state = state.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                tokio::spawn(mock_conn(accept_state.clone(), events_tx.clone(), stream));
            }
        });
        MockUpstream {
            port,
            state,
            events,
        }
    }

    async fn event(&mut self) -> Event {
        timeout(Duration::from_secs(10), self.events.recv())
            .await
            .expect("mock event timeout")
            .expect("mock gone")
    }

    /// Sends `msg` to the relay's upstream host connection as if the public relay emitted it.
    fn to_host(&self, msg: Message) {
        let st = self.state.lock();
        let (_, host) = st.host.as_ref().expect("mock has a host");
        host.send(msg).expect("host writer alive");
    }
}

fn mock_close(code: u16, reason: &'static str) -> Message {
    Message::Close(Some(close_frame((code, reason))))
}

async fn mock_conn(
    state: Arc<Mutex<MockState>>,
    events: mpsc::UnboundedSender<Event>,
    stream: TcpStream,
) {
    let mut query = String::new();
    #[allow(clippy::result_large_err)] // signature fixed by tungstenite
    let callback = |req: &Request, resp: Response| {
        query = req.uri().query().unwrap_or_default().to_owned();
        Ok(resp)
    };
    let Ok(ws) = tokio_tungstenite::accept_hdr_async(stream, callback).await else {
        return;
    };
    let is_host = query == "role=host";
    let (mut sink, mut source) = ws.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<Message>();
    tokio::spawn(async move {
        while let Some(msg) = rx.recv().await {
            let closing = matches!(msg, Message::Close(_));
            if sink.send(msg).await.is_err() || closing {
                break;
            }
        }
    });

    let joined = {
        let mut st = state.lock();
        st.next_conn += 1;
        let conn_id = st.next_conn;
        if is_host {
            if st.reject_hosts > 0 || st.host.is_some() {
                st.reject_hosts = st.reject_hosts.saturating_sub(1);
                let _ = tx.send(mock_close(4009, "room exists"));
                let _ = events.send(Event::Rejected);
                None
            } else {
                st.host = Some((conn_id, tx.clone()));
                st.next_peer = 1;
                let _ = events.send(Event::Opened);
                Some((conn_id, 0))
            }
        } else if let Some(host) = st.host.as_ref().map(|(_, h)| h.clone()) {
            let peer = st.next_peer;
            st.next_peer += 1;
            st.guests.insert(peer, tx.clone());
            let _ = host.send(Message::Text(
                format!(r#"{{"t":"peer-joined","peer":{peer}}}"#).into(),
            ));
            Some((conn_id, peer))
        } else {
            let _ = tx.send(mock_close(4004, "no such room"));
            None
        }
    };
    let Some((conn_id, peer)) = joined else {
        // Rejected: wait for the client's close reply, optionally keeping TCP open afterwards.
        while let Some(Ok(_)) = source.next().await {}
        let hold = state.lock().hold_rejected;
        if hold {
            tokio::time::sleep(Duration::from_secs(10)).await;
        }
        return;
    };

    let mut code = None;
    while let Some(msg) = source.next().await {
        match msg {
            Ok(Message::Binary(data)) if data.len() >= 4 => {
                let st = state.lock();
                if is_host {
                    let to = u32::from_be_bytes([data[0], data[1], data[2], data[3]]);
                    if to == 0 {
                        for guest in st.guests.values() {
                            let _ = guest.send(Message::Binary(data.clone()));
                        }
                    } else if let Some(guest) = st.guests.get(&to) {
                        let _ = guest.send(Message::Binary(data));
                    }
                } else if let Some((_, host)) = &st.host {
                    let mut out = data.to_vec();
                    out[..4].copy_from_slice(&peer.to_be_bytes());
                    let _ = host.send(Message::Binary(out.into()));
                }
            }
            Ok(Message::Close(frame)) => code = frame.map(|f| u16::from(f.code)),
            Ok(_) => {}
            Err(_) => break,
        }
    }

    let mut st = state.lock();
    if is_host {
        if st.host.as_ref().is_some_and(|(id, _)| *id == conn_id) {
            st.host = None;
            for (_, guest) in st.guests.drain() {
                let _ = guest.send(Message::Text(Utf8Bytes::from_static(
                    r#"{"t":"room-closed"}"#,
                )));
                let _ = guest.send(mock_close(4001, "room closed"));
            }
        }
        let _ = events.send(Event::Closed(code));
    } else if st.guests.remove(&peer).is_some()
        && let Some((_, host)) = &st.host
    {
        let _ = host.send(Message::Text(
            format!(r#"{{"t":"peer-left","peer":{peer}}}"#).into(),
        ));
    }
}

/// omp host + one local guest (peer 1) + one phone on the mock (mapped to local peer 2), upstream confirmed.
async fn bridged_room(mock: &mut MockUpstream, relay: &TestRelay) -> (Client, Client, Client) {
    let port = relay.handle.port();
    let mut host = connect(port, ROOM, "host").await;
    assert_eq!(mock.event().await, Event::Opened);
    let guest = connect(port, ROOM, "guest").await;
    assert_eq!(host.json().await, joined(1));
    let phone = connect(mock.port, ROOM, "guest").await;
    assert_eq!(
        host.json().await,
        joined(2),
        "remote peer 1 must map to a fresh local id"
    );
    wait_confirmed(relay, 1).await;
    (host, guest, phone)
}

/// After the expected controls, a local guest frame must be the host's next message (no duplicate controls).
async fn assert_no_more_controls(host: &mut Client, guest: &mut Client) {
    guest.send_binary(frame(0, b"sentinel")).await;
    assert_eq!(host.binary().await, frame(1, b"sentinel"));
}

#[tokio::test]
async fn bridge_maps_peers_and_translates_headers() {
    let mut mock = MockUpstream::start(0, false).await;
    let relay = start_relay(Some(mock.port)).await;
    let (mut host, mut guest, mut phone) = bridged_room(&mut mock, &relay).await;
    let mut guest2 = connect(relay.handle.port(), ROOM, "guest").await;
    assert_eq!(host.json().await, joined(3));

    // Phone → omp: upstream sender 1 arrives as local 2.
    phone.send_binary(frame(0, b"from phone")).await;
    assert_eq!(host.binary().await, frame(2, b"from phone"));
    guest.send_binary(frame(0, b"from guest")).await;
    assert_eq!(host.binary().await, frame(1, b"from guest"));

    // omp → mapped remote 2 goes upstream as 1, and nowhere else.
    host.send_binary(frame(2, b"to phone")).await;
    assert_eq!(phone.binary().await, frame(1, b"to phone"));
    host.send_binary(frame(1, b"to guest")).await;
    assert_eq!(guest.binary().await, frame(1, b"to guest"));

    // Broadcast reaches both sides exactly once (the sentinel is each side's next frame).
    host.send_binary(frame(0, b"all")).await;
    host.send_binary(frame(0, b"sentinel")).await;
    for client in [&mut guest, &mut guest2, &mut phone] {
        assert_eq!(client.binary().await, frame(0, b"all"));
        assert_eq!(client.binary().await, frame(0, b"sentinel"));
    }

    phone.close().await;
    assert_eq!(host.json().await, left(2));
}

#[tokio::test]
async fn upstream_drop_releases_only_remote_peers_and_reconnects() {
    let mut mock = MockUpstream::start(0, false).await;
    let relay = start_relay(Some(mock.port)).await;
    let (mut host, mut guest, mut phone) = bridged_room(&mut mock, &relay).await;
    let _phone2 = connect(mock.port, ROOM, "guest").await;
    assert_eq!(host.json().await, joined(3));

    relay.handle.drop_upstream_all();
    assert_eq!(
        mock.event().await,
        Event::Closed(None),
        "abrupt drop must not send a close frame"
    );
    assert_eq!(host.json().await, left(2));
    assert_eq!(host.json().await, left(3));
    assert_eq!(phone.json().await, room_closed());
    assert_eq!(phone.close_code().await, Some(4001));

    // The local guest is untouched (no peer-left 1; traffic still flows both ways).
    host.send_binary(frame(0, b"still here")).await;
    assert_eq!(guest.binary().await, frame(0, b"still here"));
    assert_no_more_controls(&mut host, &mut guest).await;

    // Reconnect after ~1 s; a new phone gets a fresh local id.
    assert_eq!(mock.event().await, Event::Opened);
    wait_confirmed(&relay, 1).await;
    let mut phone = connect(mock.port, ROOM, "guest").await;
    assert_eq!(host.json().await, joined(4));
    phone.send_binary(frame(0, b"back")).await;
    assert_eq!(host.binary().await, frame(4, b"back"));
}

#[tokio::test]
async fn upstream_close_frame_ends_the_epoch_once() {
    let mut mock = MockUpstream::start(0, false).await;
    let relay = start_relay(Some(mock.port)).await;
    let (mut host, mut guest, _phone) = bridged_room(&mut mock, &relay).await;
    let _phone2 = connect(mock.port, ROOM, "guest").await;
    assert_eq!(host.json().await, joined(3));

    mock.to_host(mock_close(4000, "going away"));
    assert_eq!(host.json().await, left(2));
    assert_eq!(host.json().await, left(3));
    assert_no_more_controls(&mut host, &mut guest).await;
    // The relay acknowledged the close: tungstenite echoes the code it received.
    assert_eq!(mock.event().await, Event::Closed(Some(4000)));
    assert_eq!(mock.event().await, Event::Opened);
}

#[tokio::test]
async fn bridge_retries_after_host_taken() {
    let mut mock = MockUpstream::start(2, false).await;
    let relay = start_relay(Some(mock.port)).await;
    let mut host = connect(relay.handle.port(), ROOM, "host").await;
    assert_eq!(mock.event().await, Event::Rejected);
    assert_eq!(mock.event().await, Event::Rejected);
    assert_eq!(mock.event().await, Event::Opened);
    wait_confirmed(&relay, 1).await;
    let _phone = connect(mock.port, ROOM, "guest").await;
    assert_eq!(host.json().await, joined(1));
}

#[tokio::test]
async fn held_4009_is_never_confirmed_and_retries_promptly() {
    let mut mock = MockUpstream::start(1, true).await;
    let relay = start_relay(Some(mock.port)).await;
    let _host = connect(relay.handle.port(), ROOM, "host").await;
    assert_eq!(mock.event().await, Event::Rejected);
    let rejected_at = Instant::now();
    let opened = mock.event();
    tokio::pin!(opened);
    loop {
        tokio::select! {
            event = &mut opened => {
                assert_eq!(event, Event::Opened);
                break;
            }
            () = tokio::time::sleep(Duration::from_millis(50)) => {
                assert_eq!(relay.handle.status().upstream_connected, 0, "a refused open was confirmed");
            }
        }
    }
    // First retry: 1 s ± 25 %, not held hostage by the relay keeping TCP open.
    assert!(
        rejected_at.elapsed() < Duration::from_millis(2500),
        "retry took {:?}",
        rejected_at.elapsed()
    );
}

#[tokio::test]
async fn upstream_flood_drops_the_link_not_the_host() {
    let mut mock = MockUpstream::start(0, false).await;
    let relay = start_relay(Some(mock.port)).await;
    let (mut host, mut guest, phone) = bridged_room(&mut mock, &relay).await;

    // The host stops reading while the phone floods.
    let flooded = tokio::spawn(flood_until_closed(phone, 0, 80, MIB));
    assert_eq!(mock.event().await, Event::Closed(Some(1013)));
    assert_eq!(flooded.await.expect("flood task"), Some(4001));

    assert_eq!(host.next_control().await, left(2));
    assert_eq!(relay.handle.status().rooms, 1);
    assert_no_more_controls(&mut host, &mut guest).await;
    assert_eq!(mock.event().await, Event::Opened);
}

#[tokio::test]
async fn remote_peer_flood_is_capped() {
    let mut mock = MockUpstream::start(0, false).await;
    let relay = start_relay(Some(mock.port)).await;
    let (mut host, mut guest, _phone) = bridged_room(&mut mock, &relay).await;

    // Peer 0 is ignored; remote ids 2..=64 fill the 64-peer cap (with the phone), the next one drops the link.
    mock.to_host(Message::Text(r#"{"t":"peer-joined","peer":0}"#.into()));
    for remote in 2..=200 {
        mock.to_host(Message::Text(
            format!(r#"{{"t":"peer-joined","peer":{remote}}}"#).into(),
        ));
    }
    for local in 3..=65 {
        assert_eq!(host.json().await, joined(local));
    }
    for local in 2..=65 {
        assert_eq!(host.json().await, left(local));
    }
    assert_no_more_controls(&mut host, &mut guest).await;
    assert_eq!(mock.event().await, Event::Closed(Some(1008)));
    assert_eq!(mock.event().await, Event::Opened);
}

#[tokio::test]
async fn upstream_toggle_and_local_room_close() {
    let mut mock = MockUpstream::start(0, false).await;
    let relay = start_relay(Some(mock.port)).await;
    let (mut host, mut guest, _phone) = bridged_room(&mut mock, &relay).await;
    let _phone2 = connect(mock.port, ROOM, "guest").await;
    assert_eq!(host.json().await, joined(3));

    relay.handle.set_upstream_enabled(false);
    assert_eq!(host.json().await, left(2));
    assert_eq!(host.json().await, left(3));
    assert_no_more_controls(&mut host, &mut guest).await;
    assert_eq!(mock.event().await, Event::Closed(Some(1000)));
    let status = relay.handle.status();
    assert!(!status.upstream_enabled);
    assert_eq!(status.upstream_connected, 0);
    assert_eq!(status.rooms, 1);
    host.send_binary(frame(0, b"local only")).await;
    assert_eq!(guest.binary().await, frame(0, b"local only"));

    relay.handle.set_upstream_enabled(true);
    assert_eq!(mock.event().await, Event::Opened);
    wait_confirmed(&relay, 1).await;
    let _phone = connect(mock.port, ROOM, "guest").await;
    assert_eq!(host.json().await, joined(4));

    host.close().await;
    assert_eq!(mock.event().await, Event::Closed(Some(1000)));
    let handle = relay.handle.clone();
    wait_until("room removal", || handle.status().rooms == 0).await;
}

#[test]
fn status_serializes_camel_case() {
    let status = RelayStatus {
        port: 1,
        upstream_enabled: true,
        upstream_origin: DEFAULT_UPSTREAM.to_owned(),
        rooms: 2,
        upstream_connected: 3,
    };
    assert_eq!(
        serde_json::to_value(status).expect("serialize"),
        json!({"port": 1, "upstreamEnabled": true, "upstreamOrigin": "wss://my.omp.sh", "rooms": 2, "upstreamConnected": 3})
    );
}
