//! Change-notified live host list: directory watch + ≤1 Hz concurrent snapshot polling.

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use tokio::sync::{Notify, Semaphore, mpsc, watch};
use tokio::task::JoinSet;
use tokio::time::MissedTickBehavior;

use crate::REGISTRY_VERSION;
use crate::client::{QueryError, query_link, query_snapshot};
use crate::metadata::{Metadata, parse_metadata};
use crate::snapshot::{Access, Snapshot};

#[derive(Debug, Clone)]
pub struct RegistryOptions {
    /// Poll period for known endpoints (snapshots carry busy/model/inputRequired changes that
    /// do not touch the metadata files). Never below 1 s.
    pub poll_interval: Duration,
    /// Poll period for hosts whose last snapshot is idle (`busy: false`, no pending question).
    /// A host asks questions only mid-turn, so idle hosts can be polled less often; any
    /// directory change or `refresh_now` still polls everything immediately.
    pub idle_poll_interval: Duration,
    /// Connect+response deadline for one snapshot query.
    pub snapshot_timeout: Duration,
    /// Connect+response deadline for one link query.
    pub link_timeout: Duration,
    /// Max endpoints queried at once.
    pub concurrency: usize,
    /// Consecutive failed (non-dead) polls before a previously live host is hidden.
    pub max_skips: u32,
}

impl Default for RegistryOptions {
    fn default() -> Self {
        Self {
            poll_interval: Duration::from_secs(1),
            idle_poll_interval: Duration::from_secs(3),
            snapshot_timeout: Duration::from_millis(800),
            link_timeout: Duration::from_millis(1500),
            concurrency: 8,
            max_skips: 3,
        }
    }
}

/// A reachable, version-compatible host and its latest snapshot.
#[derive(Clone)]
pub struct LiveHost {
    pub snapshot: Snapshot,
    /// Metadata file this snapshot was obtained through.
    pub file: PathBuf,
    meta: Arc<Metadata>,
}

impl LiveHost {
    pub fn metadata(&self) -> &Metadata {
        &self.meta
    }
}

impl fmt::Debug for LiveHost {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LiveHost")
            .field("snapshot", &self.snapshot)
            .field("file", &self.file)
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LinkError {
    NotFound,
    StaleGeneration,
    AccessUnavailable,
    Unreachable,
    /// Other structured host error code (`snapshot_unavailable`, ...).
    Host(String),
}

impl LinkError {
    pub fn code(&self) -> &str {
        match self {
            LinkError::NotFound => "not_found",
            LinkError::StaleGeneration => "stale_generation",
            LinkError::AccessUnavailable => "access_unavailable",
            LinkError::Unreachable => "unreachable",
            LinkError::Host(code) => code,
        }
    }
}

impl fmt::Display for LinkError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}

impl std::error::Error for LinkError {}

struct Shared {
    hosts: watch::Sender<Arc<Vec<LiveHost>>>,
    /// True once the first directory scan and snapshot poll pass has published its list.
    scanned: watch::Sender<bool>,
    refresh: Notify,
    opts: RegistryOptions,
}

/// Handle to the background registry poller. Cheap to clone; the poller stops when the last
/// handle is dropped.
#[derive(Clone)]
pub struct Registry {
    shared: Arc<Shared>,
}

impl Registry {
    /// Start watching `dir` (normally [`crate::paths::collab_hosts_dir`]). Must be called from
    /// inside a Tokio runtime. The directory may not exist yet.
    pub fn spawn(dir: PathBuf, mut opts: RegistryOptions) -> Registry {
        opts.poll_interval = opts.poll_interval.max(Duration::from_secs(1));
        opts.idle_poll_interval = opts.idle_poll_interval.max(opts.poll_interval);
        opts.concurrency = opts.concurrency.max(1);
        let (hosts, _) = watch::channel(Arc::new(Vec::new()));
        let shared = Arc::new(Shared {
            hosts,
            scanned: watch::channel(false).0,
            refresh: Notify::new(),
            opts,
        });
        tokio::spawn(run(dir, Arc::downgrade(&shared)));
        Registry { shared }
    }

    pub fn subscribe(&self) -> watch::Receiver<Arc<Vec<LiveHost>>> {
        self.shared.hosts.subscribe()
    }

    pub fn hosts(&self) -> Arc<Vec<LiveHost>> {
        self.shared.hosts.borrow().clone()
    }

    /// Rescan and re-poll immediately instead of waiting for the next tick.
    pub fn refresh_now(&self) {
        self.shared.refresh.notify_one();
    }

    /// Waits (at most `timeout`) until the first scan and poll pass has published its list, so
    /// `hosts()` reflects the hosts that were already running at startup. Returns whether it did.
    pub async fn wait_first_scan(&self, timeout: Duration) -> bool {
        let mut scanned = self.shared.scanned.subscribe();
        matches!(
            tokio::time::timeout(timeout, scanned.wait_for(|done| *done)).await,
            Ok(Ok(_))
        )
    }

    /// Obtain a link for the host currently publishing `instance_id`, bound to `generation`.
    /// The returned URL is a capability; never log it.
    pub async fn link(
        &self,
        instance_id: &str,
        access: Access,
        generation: u64,
    ) -> Result<String, LinkError> {
        let host = self
            .hosts()
            .iter()
            .find(|h| h.snapshot.instance_id == instance_id)
            .cloned()
            .ok_or(LinkError::NotFound)?;
        if host.snapshot.generation != generation {
            return Err(LinkError::StaleGeneration);
        }
        match query_link(
            &host.meta,
            access,
            generation,
            self.shared.opts.link_timeout,
        )
        .await
        {
            Ok(url) => Ok(url),
            Err(QueryError::Remote(code)) => Err(match code.as_str() {
                "stale_generation" => LinkError::StaleGeneration,
                "access_unavailable" => LinkError::AccessUnavailable,
                _ => LinkError::Host(code),
            }),
            Err(QueryError::Dead) => {
                self.refresh_now();
                Err(LinkError::Unreachable)
            }
            Err(_) => Err(LinkError::Unreachable),
        }
    }
}

/// Per metadata file state.
struct Entry {
    stamp: (Option<SystemTime>, u64),
    /// `None`: unparsable or foreign version — never queried until the file changes.
    meta: Option<Arc<Metadata>>,
    /// Endpoint missing: the publisher died. Not queried until the file changes.
    dead: bool,
    last: Option<Snapshot>,
    skips: u32,
    polled_at: Option<Instant>,
}

impl Entry {
    /// Idle hosts (not busy, no pending question) are polled at the slower idle cadence.
    fn due(&self, now: Instant, opts: &RegistryOptions) -> bool {
        let idle = self
            .last
            .as_ref()
            .is_some_and(|s| s.busy == Some(false) && !s.input_required);
        let period = if idle {
            opts.idle_poll_interval
        } else {
            opts.poll_interval
        };
        // Slack so a 1 s tick never just misses a period boundary.
        self.polled_at
            .is_none_or(|t| now.duration_since(t) + Duration::from_millis(100) >= period)
    }
}

/// Directory rescan period while the watcher is healthy.
const SAFETY_RESCAN: Duration = Duration::from_secs(10);

async fn run(dir: PathBuf, shared: std::sync::Weak<Shared>) {
    let (dirty_tx, mut dirty_rx) = mpsc::channel::<()>(1);
    let mut watcher: Option<RecommendedWatcher> = None;
    let mut entries: HashMap<PathBuf, Entry> = HashMap::new();
    let Some(opts) = shared.upgrade().map(|s| s.opts.clone()) else {
        return;
    };
    let mut tick = tokio::time::interval(opts.poll_interval);
    tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
    tick.reset();
    let semaphore = Arc::new(Semaphore::new(opts.concurrency));

    let mut force = true;
    let mut last_scan: Option<Instant> = None;
    loop {
        let Some(strong) = shared.upgrade() else {
            return;
        };
        if watcher.is_none() && dir.is_dir() {
            watcher = start_watcher(&dir, dirty_tx.clone());
            force = true;
        }
        // With a live watcher, changes arrive as events (`force`); the periodic rescan is only
        // a safety net against missed notifications.
        if force || watcher.is_none() || last_scan.is_none_or(|t| t.elapsed() >= SAFETY_RESCAN) {
            scan_dir(&dir, &mut entries).await;
            last_scan = Some(Instant::now());
        }
        poll_entries(&mut entries, &opts, &semaphore, force).await;
        let list = Arc::new(live_list(&entries));
        strong.hosts.send_if_modified(|current| {
            if same_hosts(current, &list) {
                false
            } else {
                *current = list;
                true
            }
        });
        strong
            .scanned
            .send_if_modified(|done| !std::mem::replace(done, true));
        let refresh = async { strong.refresh.notified().await };
        force = tokio::select! {
            _ = tick.tick() => false,
            Some(()) = dirty_rx.recv() => {
                // Coalesce the burst of events a publication (tmp write + rename) produces.
                tokio::time::sleep(Duration::from_millis(30)).await;
                while dirty_rx.try_recv().is_ok() {}
                true
            }
            _ = refresh => true,
        };
        drop(strong);
    }
}

fn start_watcher(dir: &Path, dirty: mpsc::Sender<()>) -> Option<RecommendedWatcher> {
    let handler = move |res: notify::Result<notify::Event>| {
        if res.is_ok() {
            // Full channel means a rescan is already pending.
            let _ = dirty.try_send(());
        }
    };
    match notify::recommended_watcher(handler) {
        Ok(mut w) => match w.watch(dir, RecursiveMode::NonRecursive) {
            Ok(()) => Some(w),
            Err(err) => {
                tracing::warn!(%err, dir = %dir.display(), "cannot watch registry dir; polling only");
                None
            }
        },
        Err(err) => {
            tracing::warn!(%err, "cannot create registry watcher; polling only");
            None
        }
    }
}

type Stamp = (Option<SystemTime>, u64);

enum Listed {
    /// Stamp matches the cached entry.
    Unchanged,
    Changed(Stamp, Vec<u8>),
    /// Present but its metadata or content could not be read right now: keep the cached entry
    /// and retry next scan (never let a transient I/O race hide a live host).
    Unreadable,
}

/// `<dir>/*.json` files; contents only for files whose stamp differs from `known`. `None` when
/// the directory itself cannot be read (missing ⇒ no hosts; other errors ⇒ keep cache).
fn list_dir(dir: &Path, known: &HashMap<PathBuf, Stamp>) -> Option<Vec<(PathBuf, Listed)>> {
    let rd = match std::fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Some(Vec::new()),
        Err(_) => return None,
    };
    let mut out = Vec::new();
    for de in rd.flatten() {
        let path = de.path();
        if path.extension().is_none_or(|e| e != "json") {
            continue;
        }
        let listed = match de.metadata() {
            Ok(md) if !md.is_file() => continue,
            Ok(md) => {
                let stamp = (md.modified().ok(), md.len());
                if known.get(&path) == Some(&stamp) {
                    Listed::Unchanged
                } else {
                    match std::fs::read(&path) {
                        Ok(b) => Listed::Changed(stamp, b),
                        Err(_) => Listed::Unreadable,
                    }
                }
            }
            Err(_) => Listed::Unreadable,
        };
        out.push((path, listed));
    }
    Some(out)
}

/// Sync `entries` with `<dir>/*.json` (never `*.json.tmp`), re-reading changed files. One
/// blocking-pool hop per scan keeps the idle 1 Hz cost minimal.
async fn scan_dir(dir: &Path, entries: &mut HashMap<PathBuf, Entry>) {
    let known: HashMap<PathBuf, Stamp> =
        entries.iter().map(|(p, e)| (p.clone(), e.stamp)).collect();
    let dir = dir.to_path_buf();
    let Ok(Some(listing)) = tokio::task::spawn_blocking(move || list_dir(&dir, &known)).await
    else {
        return;
    };
    let mut seen = HashSet::with_capacity(listing.len());
    for (path, listed) in listing {
        seen.insert(path.clone());
        let Listed::Changed(stamp, bytes) = listed else {
            continue;
        };
        let meta = parse_metadata(&bytes)
            .filter(|m| m.version == REGISTRY_VERSION)
            .map(Arc::new);
        if meta.is_none() && entries.get(&path).is_some_and(|e| e.meta.is_some()) {
            // A valid publication never becomes invalid in place (omp writes once via
            // rename); treat it as a torn read and retry without hiding the host.
            continue;
        }
        let prev = entries.remove(&path);
        entries.insert(
            path,
            Entry {
                stamp,
                // Same publication rewritten: keep the last snapshot to avoid a flicker.
                last: prev.and_then(|p| p.last).filter(|s| {
                    meta.as_ref()
                        .is_some_and(|m| m.instance_id == s.instance_id)
                }),
                meta,
                dead: false,
                skips: 0,
                polled_at: None,
            },
        );
    }
    entries.retain(|path, _| seen.contains(path));
}

/// Query every due entry (all of them when `force`) concurrently, bounded by the semaphore.
async fn poll_entries(
    entries: &mut HashMap<PathBuf, Entry>,
    opts: &RegistryOptions,
    semaphore: &Arc<Semaphore>,
    force: bool,
) {
    let now = Instant::now();
    let mut set = JoinSet::new();
    for (path, entry) in entries.iter_mut() {
        let Some(meta) = entry.meta.clone() else {
            continue;
        };
        if entry.dead || !(force || entry.due(now, opts)) {
            continue;
        }
        entry.polled_at = Some(now);
        let path = path.clone();
        let semaphore = semaphore.clone();
        let timeout = opts.snapshot_timeout;
        set.spawn(async move {
            let _permit = semaphore.acquire_owned().await;
            (path, query_snapshot(&meta, timeout).await)
        });
    }
    while let Some(joined) = set.join_next().await {
        let Ok((path, result)) = joined else {
            continue;
        };
        let Some(entry) = entries.get_mut(&path) else {
            continue;
        };
        match result {
            Ok(snapshot) => {
                let meta_matches = entry.meta.as_ref().is_some_and(|m| {
                    m.instance_id == snapshot.instance_id && m.pid == snapshot.pid
                });
                if meta_matches {
                    entry.last = Some(snapshot);
                    entry.skips = 0;
                } else {
                    // Endpoint answers for a different process than its metadata names.
                    entry.last = None;
                }
            }
            Err(QueryError::Dead) => {
                tracing::debug!(file = %path.display(), "registry endpoint gone");
                entry.dead = true;
                entry.last = None;
            }
            Err(err) => {
                entry.skips += 1;
                if entry.skips > opts.max_skips {
                    entry.last = None;
                }
                tracing::trace!(file = %path.display(), %err, "registry snapshot skipped");
            }
        }
    }
}

/// Live hosts, one per instanceId (highest generation wins during room rotation), sorted by
/// startedAt, pid, instanceId like upstream listing.
fn live_list(entries: &HashMap<PathBuf, Entry>) -> Vec<LiveHost> {
    let mut by_instance: HashMap<&str, LiveHost> = HashMap::new();
    for (path, entry) in entries {
        let (Some(snapshot), Some(meta)) = (&entry.last, &entry.meta) else {
            continue;
        };
        let candidate = LiveHost {
            snapshot: snapshot.clone(),
            file: path.clone(),
            meta: meta.clone(),
        };
        match by_instance.get(snapshot.instance_id.as_str()) {
            Some(existing)
                if (existing.snapshot.generation, existing.meta.created_at)
                    >= (snapshot.generation, meta.created_at) => {}
            _ => {
                by_instance.insert(&snapshot.instance_id, candidate);
            }
        }
    }
    let mut list: Vec<LiveHost> = by_instance.into_values().collect();
    list.sort_by(|a, b| {
        a.snapshot
            .started_at
            .total_cmp(&b.snapshot.started_at)
            .then(a.snapshot.pid.cmp(&b.snapshot.pid))
            .then(a.snapshot.instance_id.cmp(&b.snapshot.instance_id))
    });
    list
}

fn same_hosts(a: &[LiveHost], b: &[LiveHost]) -> bool {
    a.len() == b.len()
        && a.iter()
            .zip(b)
            .all(|(x, y)| x.snapshot == y.snapshot && x.file == y.file && x.meta == y.meta)
}
