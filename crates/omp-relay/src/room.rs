//! Room state and routing. One mutex guards every room; routing only `try_send`s into bounded per-socket queues,
//! so the lock is never held across I/O. Callbacks carry the room instance and socket/bridge identity so stale
//! ones (a rejected second host, an old upstream epoch) never touch a newer room.
//!
//! Overflow policy: traffic never closes the omp host. A guest whose frames back up the host queue is closed; an
//! upstream link that does so is dropped. Controls to the host use the reserved queue capacity, and joins are
//! refused while that reserve could not also hold a `peer-left` for every member.

use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use bytes::{Bytes, BytesMut};
use parking_lot::Mutex;
use serde::Deserialize;
use tokio::sync::{Semaphore, mpsc, oneshot, watch};
use tokio_tungstenite::tungstenite::{Message, Utf8Bytes};

use crate::conn::{Close, Conn, SLOW_CONSUMER};
use crate::handshake::MAX_PENDING;
use crate::upstream::{self, BridgeKey, UpCtl};
use crate::{MAX_GUESTS, MAX_ROOMS, MAX_SOCKETS, RelayConfig, RelayStatus};

const ROOM_CLOSED: Close = (4001, "room closed");
const ROOM_FULL: Close = (4029, "room is full");
const SHUTTING_DOWN: Close = (1001, "relay shutting down");
const TOO_MANY_PEERS: Close = (1008, "too many peers");

pub(crate) struct Shared {
    pub port: u16,
    pub allowed_origins: Vec<String>,
    pub upstream_origin: String,
    /// Upgraded loopback sockets (taken after the request is validated, before the upgrade).
    pub sockets: Arc<Semaphore>,
    /// Connections still handshaking, oldest first; each entry's sender evicts it.
    pending: Mutex<VecDeque<(u64, oneshot::Sender<()>)>>,
    /// Shutdown progress observed by `RelayHandle::closed` and pending handshakes.
    pub lifecycle: watch::Sender<Lifecycle>,
    next_id: AtomicU64,
    next_room: AtomicU64,
    state: Mutex<State>,
}

#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct Lifecycle {
    /// Shutdown ran: rooms are closed and no new socket or bridge starts.
    pub stopped: bool,
    /// Live socket and bridge tasks.
    pub tasks: usize,
}

/// Counts one relay task in [`Lifecycle::tasks`] until dropped.
pub(crate) struct TaskGuard(Arc<Shared>);

impl Drop for TaskGuard {
    fn drop(&mut self) {
        self.0.lifecycle.send_modify(|l| l.tasks -= 1);
    }
}

/// A connection's place in the pending-handshake pool; leaves the pool when dropped.
pub(crate) struct PendingSlot {
    shared: Arc<Shared>,
    id: u64,
    evicted: oneshot::Receiver<()>,
}

impl PendingSlot {
    /// Resolves when a newer connection evicted this one.
    pub async fn evicted(&mut self) {
        let _ = (&mut self.evicted).await;
    }
}

impl Drop for PendingSlot {
    fn drop(&mut self) {
        self.shared.pending.lock().retain(|(id, _)| *id != self.id);
    }
}

struct State {
    rooms: HashMap<String, Room>,
    upstream_enabled: bool,
    shutting_down: bool,
}

struct Room {
    /// Room instance identity; doubles as the log ordinal (`room=#N`) so room ids never reach logs.
    instance: u64,
    host: Conn,
    guests: HashMap<u32, Conn>,
    /// Shared by local guests and mapped upstream peers; starts at 1, never reused.
    next_peer: u32,
    bridge: Option<Bridge>,
}

struct Bridge {
    id: u64,
    ctl: mpsc::UnboundedSender<UpCtl>,
    link: Option<Link>,
}

/// One live upstream connection (epoch) and its peer-id mapping.
struct Link {
    epoch: u64,
    conn: Conn,
    confirmed: bool,
    /// Upstream guest id N → local peer id M.
    by_remote: HashMap<u32, u32>,
    /// Local peer id M → upstream guest id N.
    by_local: HashMap<u32, u32>,
}

/// A joined loopback socket.
pub(crate) struct Member {
    room_id: String,
    instance: u64,
    conn_id: u64,
    peer: Option<u32>,
}

impl Shared {
    pub fn new(port: u16, cfg: RelayConfig) -> Arc<Shared> {
        Arc::new(Shared {
            port,
            allowed_origins: cfg.allowed_origins,
            upstream_origin: cfg.upstream_origin,
            sockets: Arc::new(Semaphore::new(MAX_SOCKETS)),
            pending: Mutex::new(VecDeque::with_capacity(MAX_PENDING)),
            lifecycle: watch::Sender::new(Lifecycle::default()),
            next_id: AtomicU64::new(1),
            next_room: AtomicU64::new(1),
            state: Mutex::new(State {
                rooms: HashMap::new(),
                upstream_enabled: cfg.upstream_enabled,
                shutting_down: false,
            }),
        })
    }

    pub fn next_id(&self) -> u64 {
        self.next_id.fetch_add(1, Ordering::Relaxed)
    }

    /// Registers a task that [`crate::RelayHandle::closed`] waits for.
    pub fn track(self: &Arc<Self>) -> TaskGuard {
        self.lifecycle.send_modify(|l| l.tasks += 1);
        TaskGuard(self.clone())
    }

    /// Enters the pending-handshake pool, evicting the oldest pending connection when it is full.
    pub fn admit_pending(self: &Arc<Self>) -> PendingSlot {
        let id = self.next_id();
        let (evict, evicted) = oneshot::channel();
        let mut pending = self.pending.lock();
        if pending.len() >= MAX_PENDING
            && let Some((_, oldest)) = pending.pop_front()
        {
            tracing::debug!("pending handshake limit {MAX_PENDING} reached; evicting the oldest");
            let _ = oldest.send(());
        }
        pending.push_back((id, evict));
        PendingSlot {
            shared: self.clone(),
            id,
            evicted,
        }
    }

    pub fn join_host(self: &Arc<Self>, room_id: &str, conn: &Conn) -> Result<Member, Close> {
        let mut st = self.state.lock();
        if st.shutting_down {
            return Err(SHUTTING_DOWN);
        }
        if st.rooms.contains_key(room_id) {
            tracing::debug!("second host rejected (4009)");
            return Err((4009, "a host is already connected for this room"));
        }
        if st.rooms.len() >= MAX_ROOMS {
            tracing::warn!("room limit {MAX_ROOMS} reached; host rejected (1013)");
            return Err((1013, "relay busy"));
        }
        let instance = self.next_room.fetch_add(1, Ordering::Relaxed);
        let bridge = st
            .upstream_enabled
            .then(|| self.start_bridge(room_id, instance));
        st.rooms.insert(
            room_id.to_owned(),
            Room {
                instance,
                host: conn.clone(),
                guests: HashMap::new(),
                next_peer: 1,
                bridge,
            },
        );
        tracing::info!("room=#{instance} opened ({} open)", st.rooms.len());
        Ok(Member {
            room_id: room_id.to_owned(),
            instance,
            conn_id: conn.id,
            peer: None,
        })
    }

    pub fn join_guest(&self, room_id: &str, conn: &Conn) -> Result<Member, Close> {
        let mut st = self.state.lock();
        if st.shutting_down {
            return Err(SHUTTING_DOWN);
        }
        let Some(room) = st.rooms.get_mut(room_id) else {
            return Err((4004, "no such room"));
        };
        if room.guests.len() >= MAX_GUESTS {
            tracing::warn!(
                "room=#{} guest limit {MAX_GUESTS} reached (4029)",
                room.instance
            );
            return Err(ROOM_FULL);
        }
        if !room.can_admit() {
            tracing::warn!(
                "room=#{} host is not reading its controls; guest refused (4029)",
                room.instance
            );
            return Err(ROOM_FULL);
        }
        let Some(peer) = alloc_peer(&mut room.next_peer) else {
            return Err(ROOM_FULL);
        };
        room.host.send_control(peer_control("peer-joined", peer));
        room.guests.insert(peer, conn.clone());
        tracing::debug!("room=#{} local peer {peer} joined", room.instance);
        Ok(Member {
            room_id: room_id.to_owned(),
            instance: room.instance,
            conn_id: conn.id,
            peer: Some(peer),
        })
    }

    /// Routes one binary message from a loopback socket.
    pub fn on_local_binary(&self, member: &Member, data: Bytes) {
        if data.len() < 4 {
            return;
        }
        match member.peer {
            Some(peer) => {
                let frame = with_header(data, peer);
                let st = self.state.lock();
                if let Some(room) = st.room(&member.room_id, member.instance)
                    && let Some(guest) = room.guests.get(&peer).filter(|g| g.id == member.conn_id)
                    && !room.host.send(Message::Binary(frame))
                {
                    // The host is behind: close the sender, never the host.
                    guest.kill(SLOW_CONSUMER);
                }
            }
            None => {
                let to = header(&data);
                let st = self.state.lock();
                let Some(room) = st.room(&member.room_id, member.instance) else {
                    return;
                };
                if room.host.id != member.conn_id {
                    return;
                }
                let link = room.bridge.as_ref().and_then(|b| b.link.as_ref());
                if to == 0 {
                    for guest in room.guests.values() {
                        guest.send_or_kill(Message::Binary(data.clone()));
                    }
                    if let Some(link) = link {
                        link.conn.send_or_kill(Message::Binary(data));
                    }
                } else if let Some(guest) = room.guests.get(&to) {
                    guest.send_or_kill(Message::Binary(data));
                } else if let Some(link) = link
                    && let Some(&remote) = link.by_local.get(&to)
                {
                    link.conn
                        .send_or_kill(Message::Binary(with_header(data, remote)));
                }
            }
        }
    }

    /// A loopback socket closed.
    pub fn leave(&self, member: &Member) {
        let mut st = self.state.lock();
        let Some(room) = st
            .rooms
            .get_mut(&member.room_id)
            .filter(|r| r.instance == member.instance)
        else {
            return;
        };
        match member.peer {
            Some(peer) => {
                if room
                    .guests
                    .get(&peer)
                    .is_some_and(|g| g.id == member.conn_id)
                {
                    room.guests.remove(&peer);
                    room.host.send_control(peer_control("peer-left", peer));
                    tracing::debug!("room=#{} local peer {peer} left", room.instance);
                }
            }
            None => {
                if room.host.id == member.conn_id
                    && let Some(room) = st.rooms.remove(&member.room_id)
                {
                    close_room(room, false);
                }
            }
        }
    }

    pub fn shutdown(&self) {
        let mut st = self.state.lock();
        st.shutting_down = true;
        let rooms = st.rooms.len();
        for (_, room) in st.rooms.drain() {
            close_room(room, true);
        }
        self.lifecycle.send_modify(|l| l.stopped = true);
        tracing::info!("local relay shut down ({rooms} rooms closed)");
    }

    pub fn status(&self) -> RelayStatus {
        let st = self.state.lock();
        RelayStatus {
            port: self.port,
            upstream_enabled: st.upstream_enabled,
            upstream_origin: self.upstream_origin.clone(),
            rooms: st.rooms.len(),
            upstream_connected: st
                .rooms
                .values()
                .filter(|r| {
                    r.bridge
                        .as_ref()
                        .and_then(|b| b.link.as_ref())
                        .is_some_and(|l| l.confirmed)
                })
                .count(),
        }
    }

    pub fn set_upstream_enabled(self: &Arc<Self>, enabled: bool) {
        let mut st = self.state.lock();
        if st.upstream_enabled == enabled {
            return;
        }
        st.upstream_enabled = enabled;
        tracing::info!(
            "upstream bridge {}",
            if enabled { "enabled" } else { "disabled" }
        );
        if st.shutting_down {
            return;
        }
        for (room_id, room) in &mut st.rooms {
            if enabled {
                if room.bridge.is_none() {
                    room.bridge = Some(self.start_bridge(room_id, room.instance));
                }
            } else if let Some(bridge) = room.bridge.take() {
                if let Some(link) = bridge.link {
                    release_remote_peers(&room.host, &link);
                }
                let _ = bridge.ctl.send(UpCtl::Stop);
            }
        }
    }

    pub fn drop_upstream_all(&self) {
        let st = self.state.lock();
        tracing::warn!("test hook: dropping every upstream connection");
        for bridge in st.rooms.values().filter_map(|r| r.bridge.as_ref()) {
            let _ = bridge.ctl.send(UpCtl::Drop);
        }
    }

    fn start_bridge(self: &Arc<Self>, room_id: &str, instance: u64) -> Bridge {
        let id = self.next_id();
        let (ctl, ctl_rx) = mpsc::unbounded_channel();
        let key = BridgeKey {
            room_id: room_id.to_owned(),
            instance,
            bridge_id: id,
        };
        let guard = self.track();
        tokio::spawn(upstream::run(self.clone(), key, ctl_rx, guard));
        Bridge {
            id,
            ctl,
            link: None,
        }
    }

    // ---- upstream bridge callbacks (all ignore stale room instances, bridges and epochs) ----

    pub fn bridge_alive(&self, key: &BridgeKey) -> bool {
        let mut st = self.state.lock();
        st.bridge_room(key).is_some()
    }

    /// Registers a fresh upstream connection; `None` when the bridge is gone.
    pub fn up_attach(&self, key: &BridgeKey, conn: Conn) -> Option<u64> {
        let epoch = self.next_id();
        let mut st = self.state.lock();
        let bridge = st.bridge_room(key)?.bridge.as_mut()?;
        bridge.link = Some(Link {
            epoch,
            conn,
            confirmed: false,
            by_remote: HashMap::new(),
            by_local: HashMap::new(),
        });
        Some(epoch)
    }

    pub fn up_confirm(&self, key: &BridgeKey, epoch: u64) {
        let mut st = self.state.lock();
        if let Some(room) = st.bridge_room(key)
            && let Some(link) = link_mut(&mut room.bridge, epoch)
        {
            link.confirmed = true;
        }
    }

    /// The upstream connection ended: every remote peer leaves.
    pub fn up_detach(&self, key: &BridgeKey, epoch: u64) {
        let mut st = self.state.lock();
        if let Some(room) = st.bridge_room(key)
            && let Some(bridge) = room.bridge.as_mut()
            && bridge.link.as_ref().is_some_and(|l| l.epoch == epoch)
            && let Some(link) = bridge.link.take()
        {
            release_remote_peers(&room.host, &link);
        }
    }

    pub fn up_text(&self, key: &BridgeKey, epoch: u64, text: &str) {
        #[derive(Deserialize)]
        struct Control {
            t: String,
            peer: Option<u64>,
        }
        let Ok(control) = serde_json::from_str::<Control>(text) else {
            return;
        };
        // Peer 0 is the host's own id; never map it.
        let Some(remote) = control
            .peer
            .and_then(|p| u32::try_from(p).ok())
            .filter(|&p| p != 0)
        else {
            return;
        };
        let mut st = self.state.lock();
        let Some(room) = st.bridge_room(key) else {
            return;
        };
        let Some(link) = link_mut(&mut room.bridge, epoch) else {
            return;
        };
        match control.t.as_str() {
            "peer-joined" => {
                if link.by_remote.contains_key(&remote) {
                    return;
                }
                if link.by_remote.len() >= MAX_GUESTS {
                    tracing::warn!(
                        "room=#{} upstream exceeded {MAX_GUESTS} peers; dropping it",
                        room.instance
                    );
                    room.drop_link(TOO_MANY_PEERS);
                    return;
                }
                if !room.can_admit() {
                    tracing::warn!(
                        "room=#{} host is not reading its controls; dropping upstream",
                        room.instance
                    );
                    room.drop_link(SLOW_CONSUMER);
                    return;
                }
                let Some(local) = alloc_peer(&mut room.next_peer) else {
                    room.drop_link(TOO_MANY_PEERS);
                    return;
                };
                if let Some(link) = link_mut(&mut room.bridge, epoch) {
                    link.by_remote.insert(remote, local);
                    link.by_local.insert(local, remote);
                }
                room.host.send_control(peer_control("peer-joined", local));
                tracing::debug!("room=#{} remote peer joined as {local}", room.instance);
            }
            "peer-left" => {
                if let Some(local) = link.by_remote.remove(&remote) {
                    link.by_local.remove(&local);
                    room.host.send_control(peer_control("peer-left", local));
                    tracing::debug!("room=#{} remote peer {local} left", room.instance);
                }
            }
            _ => {}
        }
    }

    pub fn up_binary(&self, key: &BridgeKey, epoch: u64, data: Bytes) {
        if data.len() < 4 {
            return;
        }
        let remote = header(&data);
        let mut st = self.state.lock();
        let Some(room) = st.bridge_room(key) else {
            return;
        };
        let Some(&local) = link_mut(&mut room.bridge, epoch).and_then(|l| l.by_remote.get(&remote))
        else {
            return;
        };
        if !room.host.send(Message::Binary(with_header(data, local))) {
            // The host is behind: drop the upstream link (phones resync), never the host.
            tracing::warn!(
                "room=#{} host is not reading upstream traffic; dropping upstream",
                room.instance
            );
            room.drop_link(SLOW_CONSUMER);
        }
    }
}

impl State {
    fn room(&self, room_id: &str, instance: u64) -> Option<&Room> {
        self.rooms.get(room_id).filter(|r| r.instance == instance)
    }

    fn bridge_room(&mut self, key: &BridgeKey) -> Option<&mut Room> {
        self.rooms.get_mut(&key.room_id).filter(|r| {
            r.instance == key.instance && r.bridge.as_ref().is_some_and(|b| b.id == key.bridge_id)
        })
    }
}

impl Room {
    fn members(&self) -> usize {
        self.guests.len()
            + self
                .bridge
                .as_ref()
                .and_then(|b| b.link.as_ref())
                .map_or(0, |l| l.by_local.len())
    }

    /// Whether the host's control reserve holds a `peer-joined` for a newcomer plus a `peer-left` for every member
    /// including it. Keeping this true on every join guarantees departures always fit.
    fn can_admit(&self) -> bool {
        self.host.control_headroom() >= self.members() + 2
    }

    /// Ends the current upstream link now: omp gets `peer-left` for its peers and the socket closes with `close`;
    /// the bridge then reconnects per policy.
    fn drop_link(&mut self, close: Close) {
        if let Some(link) = self.bridge.as_mut().and_then(|b| b.link.take()) {
            release_remote_peers(&self.host, &link);
            link.conn.kill(close);
        }
    }
}

fn link_mut(bridge: &mut Option<Bridge>, epoch: u64) -> Option<&mut Link> {
    bridge.as_mut()?.link.as_mut().filter(|l| l.epoch == epoch)
}

/// Tells omp every mapped remote peer left.
fn release_remote_peers(host: &Conn, link: &Link) {
    let mut locals: Vec<u32> = link.by_local.keys().copied().collect();
    locals.sort_unstable();
    for local in locals {
        host.send_control(peer_control("peer-left", local));
    }
}

fn close_room(room: Room, shutting_down: bool) {
    for guest in room.guests.values() {
        if guest.send_control(Message::Text(Utf8Bytes::from_static(
            r#"{"t":"room-closed"}"#,
        ))) {
            guest.close(ROOM_CLOSED);
        } else {
            guest.kill(ROOM_CLOSED);
        }
    }
    if shutting_down {
        room.host.close(SHUTTING_DOWN);
    }
    if let Some(bridge) = room.bridge {
        let _ = bridge.ctl.send(UpCtl::Stop);
    }
    tracing::info!("room=#{} closed", room.instance);
}

fn alloc_peer(next: &mut u32) -> Option<u32> {
    let id = *next;
    *next = id.checked_add(1)?;
    Some(id)
}

fn peer_control(t: &str, peer: u32) -> Message {
    Message::Text(format!(r#"{{"t":"{t}","peer":{peer}}}"#).into())
}

fn header(data: &[u8]) -> u32 {
    u32::from_be_bytes([data[0], data[1], data[2], data[3]])
}

/// Overwrites the 4-byte envelope header (zero-copy when the buffer is uniquely owned).
fn with_header(data: Bytes, id: u32) -> Bytes {
    let mut buf = data
        .try_into_mut()
        .unwrap_or_else(|shared| BytesMut::from(&shared[..]));
    buf[..4].copy_from_slice(&id.to_be_bytes());
    buf.freeze()
}

#[cfg(test)]
pub(crate) mod test_support {
    use super::*;

    impl Shared {
        pub fn live_tasks(&self) -> usize {
            self.lifecycle.borrow().tasks
        }

        pub fn pending_count(&self) -> usize {
            self.pending.lock().len()
        }
    }
}
