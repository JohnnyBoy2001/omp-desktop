//! Loopback Collab relay with an upstream bridge to the public relay (`wss://my.omp.sh`).
//!
//! omp sessions host their Collab room on this relay (`collab.relayUrl = ws://127.0.0.1:<port>`); the desktop GUI
//! joins over loopback, so public-relay outages never cut it off. For every local room the relay also holds an
//! upstream `role=host` connection for the same room id, translating peer ids so phones can still join via
//! `https://my.omp.sh/#<roomId>.<secret>`. The relay only reads and rewrites the 4-byte envelope header; payloads
//! stay end-to-end encrypted. Behavior, limits and reconnect policy: docs/host.md#local-collab-relay.

mod conn;
mod handshake;
mod room;
mod upstream;

#[cfg(test)]
mod tests;

use std::net::{Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use tokio::net::{TcpListener, TcpSocket};
use tokio::sync::watch;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;

use crate::room::Shared;

/// Public relay the bridge dials by default.
pub const DEFAULT_UPSTREAM: &str = "wss://my.omp.sh";

/// Largest accepted WebSocket message (envelope header included); bigger messages close the socket with 1009.
const MAX_MESSAGE: usize = 16 << 20;
/// Rooms beyond this close the new host with 1013 `relay busy`.
const MAX_ROOMS: usize = 256;
/// Local guests per room, and mapped upstream peers per room; beyond it a local newcomer is closed with 4029
/// `room is full` and an upstream link is dropped.
const MAX_GUESTS: usize = 64;
/// Concurrent upgraded loopback sockets; further upgrades get HTTP 503 `relay busy`. Handshaking connections have
/// their own pool (`handshake::MAX_PENDING`, oldest evicted).
const MAX_SOCKETS: usize = 512;

#[derive(Clone, Debug)]
pub struct RelayConfig {
    /// Loopback port; 0 = ephemeral.
    pub port: u16,
    /// Exact `Origin` header values allowed to connect; requests without `Origin` are always allowed.
    pub allowed_origins: Vec<String>,
    /// Upstream relay origin, e.g. [`DEFAULT_UPSTREAM`] (`ws://` or `wss://`, no trailing path).
    pub upstream_origin: String,
    /// Whether local rooms are bridged upstream; live-switchable via [`RelayHandle::set_upstream_enabled`].
    pub upstream_enabled: bool,
}

/// A bound, not yet serving relay.
pub struct Relay {
    listener: TcpListener,
    port: u16,
    cfg: RelayConfig,
}

impl Relay {
    /// Binds `127.0.0.1:<cfg.port>` (exclusively on Windows, so no other process can bind the port alongside).
    pub async fn bind(cfg: RelayConfig) -> std::io::Result<Relay> {
        let socket = TcpSocket::new_v4()?;
        #[cfg(windows)]
        exclusive_address_use(&socket)?;
        socket.bind(SocketAddr::from((Ipv4Addr::LOCALHOST, cfg.port)))?;
        let listener = socket.listen(1024)?;
        let port = listener.local_addr()?.port();
        Ok(Relay {
            listener,
            port,
            cfg,
        })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    /// Starts serving on the current tokio runtime until `shutdown` becomes `true`: guests then get `room-closed`
    /// + 4001, hosts 1001 `relay shutting down`, and upstream connections close with 1000.
    pub fn spawn(self, shutdown: watch::Receiver<bool>) -> RelayHandle {
        let shared = Shared::new(self.port, self.cfg);
        tokio::spawn(accept_loop(self.listener, shared.clone(), shutdown));
        RelayHandle { shared }
    }
}

#[derive(Clone)]
pub struct RelayHandle {
    shared: Arc<Shared>,
}

impl RelayHandle {
    pub fn port(&self) -> u16 {
        self.shared.port
    }

    /// Live switch: disabling closes every upstream connection (omp gets `peer-left` for each remote peer);
    /// enabling starts bridges for existing rooms.
    pub fn set_upstream_enabled(&self, enabled: bool) {
        self.shared.set_upstream_enabled(enabled);
    }

    pub fn status(&self) -> RelayStatus {
        self.shared.status()
    }

    /// TEST HOOK: abruptly drops every upstream socket (no close frame); bridges then reconnect per policy.
    pub fn drop_upstream_all(&self) {
        self.shared.drop_upstream_all();
    }

    /// Resolves once shutdown was signalled, the listener stopped and every socket and bridge task finished its
    /// close sequence (each bounded by a 2 s close budget). Pending until shutdown; does not borrow the handle.
    pub fn closed(&self) -> impl Future<Output = ()> + Send + 'static {
        let mut lifecycle = self.shared.lifecycle.subscribe();
        async move {
            let _ = lifecycle.wait_for(|l| l.stopped && l.tasks == 0).await;
        }
    }
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelayStatus {
    pub port: u16,
    pub upstream_enabled: bool,
    pub upstream_origin: String,
    pub rooms: usize,
    /// Upstream connections past the 1 s confirm window.
    pub upstream_connected: usize,
}

fn ws_config() -> WebSocketConfig {
    WebSocketConfig::default()
        .max_message_size(Some(MAX_MESSAGE))
        .max_frame_size(Some(MAX_MESSAGE))
}

#[cfg(windows)]
fn exclusive_address_use(socket: &TcpSocket) -> std::io::Result<()> {
    use std::os::windows::io::AsRawSocket;
    use windows_sys::Win32::Networking::WinSock::{SO_EXCLUSIVEADDRUSE, SOL_SOCKET, setsockopt};

    let on: i32 = 1;
    // SAFETY: the handle is a live socket owned by `socket`; `optval` points at an `i32` of the given length.
    let rc = unsafe {
        setsockopt(
            socket.as_raw_socket() as usize,
            SOL_SOCKET,
            SO_EXCLUSIVEADDRUSE,
            (&raw const on).cast(),
            size_of::<i32>() as i32,
        )
    };
    if rc == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

async fn accept_loop(
    listener: TcpListener,
    shared: Arc<Shared>,
    mut shutdown: watch::Receiver<bool>,
) {
    let stop = async move {
        // A dropped sender can never signal shutdown; keep serving until the runtime ends.
        let closed = shutdown.wait_for(|stop| *stop).await.is_err();
        if closed {
            std::future::pending::<()>().await;
        }
    };
    tokio::pin!(stop);
    tracing::info!("local relay listening on 127.0.0.1:{}", shared.port);
    loop {
        tokio::select! {
            () = &mut stop => break,
            accepted = listener.accept() => match accepted {
                Ok((stream, addr)) => {
                    let task = shared.track();
                    let shared = shared.clone();
                    tokio::spawn(async move {
                        handshake::serve(shared, stream, addr).await;
                        drop(task);
                    });
                }
                Err(e) => {
                    tracing::warn!("relay accept failed: {e}");
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            },
        }
    }
    drop(listener);
    shared.shutdown();
}
