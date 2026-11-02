//! Per-socket plumbing: a bounded outbound queue drained by a writer future, plus the local socket loop.
//!
//! Data and control messages share one channel but are accounted separately: data is capped at
//! [`QUEUE_MESSAGES`]/[`QUEUE_BYTES`], and the channel keeps [`CONTROL_RESERVE`] extra slots so relay controls
//! (`peer-joined`/`peer-left`/`room-closed`) are never dropped because data backed up. Rooms keep the control
//! reserve sufficient (see `room.rs` `Room::can_admit`).

use std::pin::pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use futures_util::{Sink, SinkExt, StreamExt};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{mpsc, watch};
use tokio::time::Instant;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::error::ProtocolError;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::{Error as WsError, Message, Utf8Bytes};

use crate::handshake::{Role, Target};
use crate::room::Shared;

/// Data messages queued per socket; beyond this (or [`QUEUE_BYTES`]) a data send fails.
const QUEUE_MESSAGES: usize = 1024;
/// Data bytes queued per socket; above [`crate::MAX_MESSAGE`] so one max-size frame fits.
const QUEUE_BYTES: usize = 32 << 20;
/// Extra queue slots only control messages may use.
pub(crate) const CONTROL_RESERVE: usize = 512;
/// Budget for a requested close: draining queued messages plus the close frame. Past it the socket is dropped.
pub(crate) const CLOSE_GRACE: Duration = Duration::from_secs(2);
/// How long a rejected join (4004/4009/4029/1013/1001) waits for the client's close reply.
const REJECT_GRACE: Duration = Duration::from_millis(500);

pub(crate) type Close = (u16, &'static str);

pub(crate) const SLOW_CONSUMER: Close = (1013, "slow consumer");

enum Out {
    Data(Message),
    Control(Message),
    Close(Close),
}

#[derive(Clone, Copy)]
enum Signal {
    Open,
    /// An in-band close was requested at this instant; the whole close must finish within [`CLOSE_GRACE`].
    Drain(Instant),
    /// Close now, discarding queued messages: send this close frame, or with `None` only drive the close
    /// handshake tungstenite already started (acknowledging a received close). Requested at the instant given.
    Kill(Option<Close>, Instant),
}

struct ConnState {
    data_msgs: AtomicUsize,
    data_bytes: AtomicUsize,
    control_msgs: AtomicUsize,
    signal: watch::Sender<Signal>,
}

/// Sending side of one WebSocket; cheap to clone. `id` is the socket identity used to ignore stale callbacks.
#[derive(Clone)]
pub(crate) struct Conn {
    pub id: u64,
    tx: mpsc::Sender<Out>,
    state: Arc<ConnState>,
}

/// Drains a [`Conn`]'s queue into the socket sink.
pub(crate) struct Writer {
    rx: mpsc::Receiver<Out>,
    state: Arc<ConnState>,
    signal: watch::Receiver<Signal>,
}

impl Conn {
    pub fn new(id: u64) -> (Conn, Writer) {
        // +1: room for one in-band close.
        let (tx, rx) = mpsc::channel(QUEUE_MESSAGES + CONTROL_RESERVE + 1);
        let (signal, signal_rx) = watch::channel(Signal::Open);
        let state = Arc::new(ConnState {
            data_msgs: AtomicUsize::new(0),
            data_bytes: AtomicUsize::new(0),
            control_msgs: AtomicUsize::new(0),
            signal,
        });
        let writer = Writer {
            rx,
            state: state.clone(),
            signal: signal_rx,
        };
        (Conn { id, tx, state }, writer)
    }

    /// Queues a data message without blocking; `false` when the data queue is full. A finished writer counts as
    /// delivered (the socket's own cleanup reports its departure).
    pub fn send(&self, msg: Message) -> bool {
        let len = msg.len();
        let msgs = self.state.data_msgs.fetch_add(1, Ordering::Relaxed);
        let bytes = self.state.data_bytes.fetch_add(len, Ordering::Relaxed);
        if msgs >= QUEUE_MESSAGES || bytes + len > QUEUE_BYTES {
            self.state.dequeued_data(len);
            return false;
        }
        match self.tx.try_send(Out::Data(msg)) {
            Ok(()) => true,
            Err(e) => {
                self.state.dequeued_data(len);
                matches!(e, mpsc::error::TrySendError::Closed(_))
            }
        }
    }

    /// Queues a data message, closing this socket with 1013 `slow consumer` when it cannot keep up.
    pub fn send_or_kill(&self, msg: Message) {
        if !self.send(msg) {
            self.kill(SLOW_CONSUMER);
        }
    }

    /// Unused control slots.
    pub fn control_headroom(&self) -> usize {
        CONTROL_RESERVE.saturating_sub(self.state.control_msgs.load(Ordering::Relaxed))
    }

    /// Queues a control message in the reserved capacity; `false` only when the reserve is exhausted.
    pub fn send_control(&self, msg: Message) -> bool {
        self.state.control_msgs.fetch_add(1, Ordering::Relaxed);
        match self.tx.try_send(Out::Control(msg)) {
            Ok(()) => true,
            Err(e) => {
                self.state.control_msgs.fetch_sub(1, Ordering::Relaxed);
                matches!(e, mpsc::error::TrySendError::Closed(_))
            }
        }
    }

    /// Closes after the already-queued messages. The whole close (drain, close frame, peer's reply) is bounded by
    /// [`CLOSE_GRACE`] from now; past it the socket is dropped.
    pub fn close(&self, close: Close) {
        self.state.signal.send_if_modified(|s| {
            let open = matches!(s, Signal::Open);
            if open {
                *s = Signal::Drain(Instant::now());
            }
            open
        });
        if self.tx.try_send(Out::Close(close)).is_err() {
            self.kill(close);
        }
    }

    /// Closes immediately, discarding queued messages. The first kill wins (but see [`Conn::acknowledge_close`]).
    pub fn kill(&self, close: Close) {
        self.state.signal.send_if_modified(|s| {
            let first = !matches!(s, Signal::Kill(..));
            if first {
                *s = Signal::Kill(Some(close), Instant::now());
            }
            first
        });
    }

    /// After a close frame was received: flush tungstenite's queued acknowledgement (a second close frame would be
    /// refused) and finish, discarding queued messages. Supersedes a local close the writer has not sent yet, keeping
    /// that close's original deadline.
    pub fn acknowledge_close(&self) {
        self.state.signal.send_if_modified(|s| {
            let at = match *s {
                Signal::Kill(None, _) => return false,
                Signal::Open => Instant::now(),
                Signal::Drain(at) | Signal::Kill(Some(_), at) => at,
            };
            *s = Signal::Kill(None, at);
            true
        });
    }
}

impl ConnState {
    fn dequeued_data(&self, len: usize) {
        self.data_msgs.fetch_sub(1, Ordering::Relaxed);
        self.data_bytes.fetch_sub(len, Ordering::Relaxed);
    }
}

impl Writer {
    /// Returns once the socket is closed or must be dropped: `Some(deadline)` when the close went out (the caller
    /// may wait for the peer's reply until that same close-budget deadline), `None` when a write failed or the
    /// budget ran out.
    pub async fn run<S>(mut self, mut sink: S) -> Option<Instant>
    where
        S: Sink<Message, Error = WsError> + Unpin,
    {
        let mut deadline = None;
        loop {
            if let Some(close) = self.check_signal(&mut deadline) {
                return finish(&mut sink, close, deadline).await;
            }
            let out = tokio::select! {
                biased;
                _ = self.signal.changed() => continue,
                () = until(deadline) => return None,
                out = self.rx.recv() => out,
            };
            let msg = match out {
                None => return None,
                Some(Out::Close(close)) => return finish(&mut sink, Some(close), deadline).await,
                Some(Out::Data(msg)) => {
                    self.state.dequeued_data(msg.len());
                    msg
                }
                Some(Out::Control(msg)) => {
                    self.state.control_msgs.fetch_sub(1, Ordering::Relaxed);
                    msg
                }
            };
            let killed = {
                let mut send = pin!(sink.send(msg));
                loop {
                    let sent = tokio::select! {
                        biased;
                        _ = self.signal.changed() => None,
                        () = until(deadline) => return None,
                        sent = &mut send => Some(sent.is_ok()),
                    };
                    match sent {
                        Some(true) => break None,
                        Some(false) => return None,
                        None => {
                            if let Some(close) = self.check_signal(&mut deadline) {
                                break Some(close);
                            }
                        }
                    }
                }
            };
            if let Some(close) = killed {
                return finish(&mut sink, close, deadline).await;
            }
        }
    }

    /// Applies the current signal: starts the close budget, and returns the close to perform on a kill.
    fn check_signal(&mut self, deadline: &mut Option<Instant>) -> Option<Option<Close>> {
        match *self.signal.borrow_and_update() {
            Signal::Open => None,
            Signal::Drain(at) => {
                deadline.get_or_insert(at + CLOSE_GRACE);
                None
            }
            Signal::Kill(close, at) => {
                let budget = at + CLOSE_GRACE;
                *deadline = Some(deadline.map_or(budget, |d| d.min(budget)));
                Some(close)
            }
        }
    }
}

async fn until(deadline: Option<Instant>) {
    match deadline {
        Some(at) => tokio::time::sleep_until(at).await,
        None => std::future::pending().await,
    }
}

pub(crate) fn close_frame((code, reason): Close) -> CloseFrame {
    CloseFrame {
        code: CloseCode::from(code),
        reason: Utf8Bytes::from_static(reason),
    }
}

/// Sends `close` (or, with `None`, flushes the acknowledgement of a received close) before `deadline`; returns the
/// deadline when it went out.
async fn finish<S>(sink: &mut S, close: Option<Close>, deadline: Option<Instant>) -> Option<Instant>
where
    S: Sink<Message, Error = WsError> + Unpin,
{
    let deadline = deadline.unwrap_or_else(|| Instant::now() + CLOSE_GRACE);
    let done = tokio::time::timeout_at(deadline, async {
        match close {
            // If a close frame arrived meanwhile, tungstenite refuses a new one before writing anything; flush
            // its queued acknowledgement instead.
            Some(close) => match sink.send(Message::Close(Some(close_frame(close)))).await {
                Err(WsError::Protocol(ProtocolError::SendAfterClosing)) => sink.close().await,
                sent => sent,
            },
            // tungstenite already queued the reply; `close` on a peer-closed socket only flushes it.
            None => sink.close().await,
        }
    })
    .await;
    matches!(done, Ok(Ok(()))).then_some(deadline)
}

/// Serves one upgraded loopback socket (omp host or guest) until it closes.
pub(crate) async fn serve_socket<S>(shared: Arc<Shared>, mut ws: WebSocketStream<S>, target: Target)
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let (conn, writer) = Conn::new(shared.next_id());
    let joined = match target.role {
        Role::Host => shared.join_host(&target.room_id, &conn),
        Role::Guest => shared.join_guest(&target.room_id, &conn),
    };
    let member = match joined {
        Ok(member) => member,
        Err(close) => {
            // Wait briefly for the close reply so the client reliably sees our code.
            let _ = tokio::time::timeout(REJECT_GRACE, async {
                ws.close(Some(close_frame(close))).await?;
                while ws.next().await.transpose()?.is_some() {}
                Ok::<(), WsError>(())
            })
            .await;
            return;
        }
    };

    let (sink, mut stream) = ws.split();
    let mut write = pin!(writer.run(sink));
    let mut read = pin!(async {
        while let Some(msg) = stream.next().await {
            match msg {
                // Clients' TEXT, ping and pong never route (tungstenite answers pings itself).
                Ok(Message::Binary(data)) => shared.on_local_binary(&member, data),
                Ok(_) => {}
                Err(WsError::Capacity(_)) => {
                    conn.kill((1009, "message too big"));
                    return true;
                }
                Err(_) => return false,
            }
        }
        false
    });
    tokio::select! {
        killed = &mut read => {
            if killed {
                // The writer is bounded by the close budget.
                write.await;
            }
        }
        sent = &mut write => {
            if let Some(deadline) = sent {
                // Our close went out: wait for the peer's reply within the same budget.
                let _ = tokio::time::timeout_at(deadline, &mut read).await;
            }
        }
    }
    shared.leave(&member);
}
