//! Upstream bridge: one task per local room holding a `role=host` connection for the same room id on the public
//! relay, reconnecting per policy while the local room lives. Upstream trouble never touches the local room.

use std::pin::pin;
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use futures_util::StreamExt;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::mpsc;
use tokio::time::{Instant, MissedTickBehavior};
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};

use crate::conn::{CLOSE_GRACE, Conn};
use crate::room::{Shared, TaskGuard};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const PING_EVERY: Duration = Duration::from_secs(15);
/// No inbound frame or pong for this long → the connection is dead (checked on ping ticks).
const SILENCE_LIMIT: Duration = Duration::from_secs(40);
/// An open counts as accepted after this long without a close (the public relay answers a taken room with 4009
/// right after the upgrade).
const CONFIRM_WINDOW: Duration = Duration::from_secs(1);
const BACKOFF_MIN: Duration = Duration::from_secs(1);
const BACKOFF_CAP: Duration = Duration::from_secs(30);
/// Backoff cap after 4009: the public relay still holds our previous (dead) upstream socket for ~16–27 s.
const RECLAIM_CAP: Duration = Duration::from_secs(5);
const HOST_TAKEN: u16 = 4009;

pub(crate) enum UpCtl {
    /// Close with 1000 and exit (local room closed, upstream disabled, relay shutdown).
    Stop,
    /// Abruptly drop the current connection (no close frame) and reconnect per policy. Test hook.
    Drop,
}

pub(crate) struct BridgeKey {
    pub room_id: String,
    /// Room instance; also the log ordinal.
    pub instance: u64,
    pub bridge_id: u64,
}

enum Session {
    Stopped,
    Ended { confirmed: bool, code: Option<u16> },
}

pub(crate) async fn run(
    shared: Arc<Shared>,
    key: BridgeKey,
    mut ctl: mpsc::UnboundedReceiver<UpCtl>,
    _task: TaskGuard,
) {
    let room = key.instance;
    let url = format!(
        "{}/r/{}?role=host",
        shared.upstream_origin.trim_end_matches('/'),
        key.room_id
    );
    let mut failures: u32 = 0;
    loop {
        if !shared.bridge_alive(&key) {
            return;
        }
        let connect = tokio::time::timeout(
            CONNECT_TIMEOUT,
            tokio_tungstenite::connect_async_with_config(
                url.as_str(),
                Some(crate::ws_config()),
                true,
            ),
        );
        let Some(connected) = until_stop(&mut ctl, connect).await else {
            return;
        };
        let mut code = None;
        match connected {
            Ok(Ok((ws, _))) => match session(&shared, &key, ws, &mut ctl).await {
                Session::Stopped => return,
                Session::Ended {
                    confirmed,
                    code: closed,
                } => {
                    if confirmed {
                        failures = 0;
                    }
                    code = closed;
                }
            },
            Ok(Err(e)) => tracing::debug!("room=#{room} upstream connect failed: {}", describe(&e)),
            Err(_) => tracing::debug!("room=#{room} upstream connect timed out"),
        }
        let cap = if code == Some(HOST_TAKEN) {
            RECLAIM_CAP
        } else {
            BACKOFF_CAP
        };
        let delay = backoff(failures, cap);
        failures = failures.saturating_add(1);
        tracing::debug!("room=#{room} upstream retry in {} ms", delay.as_millis());
        if until_stop(&mut ctl, tokio::time::sleep(delay))
            .await
            .is_none()
        {
            return;
        }
    }
}

async fn session<S>(
    shared: &Shared,
    key: &BridgeKey,
    mut ws: WebSocketStream<S>,
    ctl: &mut mpsc::UnboundedReceiver<UpCtl>,
) -> Session
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let room = key.instance;
    let (conn, writer) = Conn::new(shared.next_id());
    let Some(epoch) = shared.up_attach(key, conn.clone()) else {
        let close = crate::conn::close_frame((1000, ""));
        let _ = tokio::time::timeout(CLOSE_GRACE, ws.close(Some(close))).await;
        return Session::Stopped;
    };
    let (sink, mut stream) = ws.split();
    let mut write = pin!(writer.run(sink));
    let mut ping = tokio::time::interval_at(Instant::now() + PING_EVERY, PING_EVERY);
    ping.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let mut confirm = pin!(tokio::time::sleep(CONFIRM_WINDOW));
    let (mut confirmed, mut last_heard) = (false, Instant::now());

    enum End {
        /// The relay sent a close frame (code, if any).
        Closed(Option<u16>),
        /// The writer finished: our close went out (with its close-budget deadline, e.g. the link was dropped for
        /// overflow) or a write failed (`None`).
        WriterDone(Option<Instant>),
        Lost,
        Abrupt,
        Stop,
    }
    // Biased: an inbound close is handled before the confirm timer, so a refused open never counts as accepted.
    let end = loop {
        tokio::select! {
            biased;
            msg = stream.next() => match msg {
                Some(Ok(msg)) => {
                    last_heard = Instant::now();
                    match msg {
                        Message::Binary(data) => shared.up_binary(key, epoch, data),
                        Message::Text(text) => shared.up_text(key, epoch, &text),
                        Message::Close(frame) => break End::Closed(frame.map(|f| u16::from(f.code))),
                        _ => {}
                    }
                }
                Some(Err(_)) | None => break End::Lost,
            },
            sent = &mut write => break End::WriterDone(sent),
            cmd = ctl.recv() => match cmd {
                Some(UpCtl::Drop) => break End::Abrupt,
                Some(UpCtl::Stop) | None => break End::Stop,
            },
            _ = ping.tick() => {
                if last_heard.elapsed() >= SILENCE_LIMIT {
                    tracing::warn!("room=#{room} upstream silent for {} s; reconnecting", SILENCE_LIMIT.as_secs());
                    break End::Lost;
                }
                conn.send_or_kill(Message::Ping(Bytes::new()));
            }
            () = &mut confirm, if !confirmed => {
                confirmed = true;
                shared.up_confirm(key, epoch);
                tracing::info!("room=#{room} upstream connected");
            }
        }
    };
    // The epoch ends here: omp gets `peer-left` for every remote peer exactly once.
    shared.up_detach(key, epoch);
    match end {
        End::Stop => {
            conn.close((1000, ""));
            // One close budget for draining, the close frame and the relay's reply.
            let _ = tokio::time::timeout(CLOSE_GRACE, async {
                if (&mut write).await.is_some() {
                    while let Some(Ok(_)) = stream.next().await {}
                }
            })
            .await;
            tracing::info!("room=#{room} upstream closed");
            Session::Stopped
        }
        End::Abrupt => {
            tracing::warn!("room=#{room} upstream dropped (test hook)");
            // Returning drops both socket halves: the TCP stream closes without a WebSocket close frame.
            Session::Ended {
                confirmed,
                code: None,
            }
        }
        End::Closed(code) => {
            // Flush tungstenite's queued acknowledgement (skipping queued data), then drop the socket without
            // waiting for the relay to close TCP, so the retry is not delayed.
            conn.acknowledge_close();
            let _ = tokio::time::timeout(CLOSE_GRACE, &mut write).await;
            match code {
                Some(code) => tracing::info!("room=#{room} upstream closed by relay ({code})"),
                None => tracing::info!("room=#{room} upstream closed by relay"),
            }
            // A refusal never resets the backoff, even if it arrived after the confirm window.
            Session::Ended {
                confirmed: confirmed && code != Some(HOST_TAKEN),
                code,
            }
        }
        End::WriterDone(sent) => {
            if let Some(deadline) = sent {
                // Let the relay read our close before the socket goes (unread inbound data would turn it into a
                // reset that swallows the close frame), within the same close budget.
                let _ = tokio::time::timeout_at(deadline, async {
                    while let Some(Ok(_)) = stream.next().await {}
                })
                .await;
            }
            tracing::info!("room=#{room} upstream connection closed");
            Session::Ended {
                confirmed,
                code: None,
            }
        }
        End::Lost => {
            tracing::info!("room=#{room} upstream connection lost");
            Session::Ended {
                confirmed,
                code: None,
            }
        }
    }
}

/// Awaits `fut` unless a Stop arrives first; Drop is meaningless without a connection and ignored.
async fn until_stop<F: Future>(
    ctl: &mut mpsc::UnboundedReceiver<UpCtl>,
    fut: F,
) -> Option<F::Output> {
    let mut fut = pin!(fut);
    loop {
        tokio::select! {
            out = &mut fut => return Some(out),
            cmd = ctl.recv() => match cmd {
                Some(UpCtl::Drop) => {}
                Some(UpCtl::Stop) | None => return None,
            },
        }
    }
}

/// 1 s doubling per consecutive failure, ±25 % jitter, capped.
fn backoff(failures: u32, cap: Duration) -> Duration {
    let base = BACKOFF_MIN.saturating_mul(1 << failures.min(5));
    let unit = f64::from(getrandom::u32().unwrap_or(u32::MAX / 2)) / f64::from(u32::MAX);
    base.mul_f64(0.75 + 0.5 * unit).min(cap)
}

/// Error text safe for logs (never the URL, which carries the room id).
fn describe(e: &WsError) -> String {
    match e {
        WsError::Url(_) => "invalid upstream url".to_owned(),
        WsError::Http(response) => format!("HTTP {}", response.status()),
        other => other.to_string(),
    }
}
