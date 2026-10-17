//! Host-owned PTY sessions: spawn, input, resize, kill, detachable subscribers with scrollback.

use std::collections::HashMap;
use std::ffi::OsString;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, mpsc};
use std::time::SystemTime;

use anyhow::{Context, Result, anyhow, bail};
use bytes::Bytes;
use portable_pty::{Child, ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};
use tokio::sync::{broadcast, watch};

use crate::job::{Job, Link, Proc};
use crate::query::{QueryScanner, TermQuery, headless_reply};
use crate::scrollback::Scrollback;

pub type PtyId = u64;

/// Default retained output per PTY.
pub const DEFAULT_SCROLLBACK_BYTES: usize = 2 * 1024 * 1024;
/// Per-subscriber backlog (in read chunks) before it observes `RecvError::Lagged`.
const EVENT_CAPACITY: usize = 1024;
const READ_BUF: usize = 64 * 1024;
/// Most snapshot passes one [`PtyManager::contain_tree`] call makes.
const CONTAIN_PASSES: usize = 8;

#[derive(Debug, Clone)]
pub struct PtySpec {
    pub program: OsString,
    pub args: Vec<OsString>,
    pub cwd: PathBuf,
    pub env: Vec<(OsString, OsString)>,
    pub env_remove: Vec<OsString>,
    pub cols: u16,
    pub rows: u16,
    pub scrollback_bytes: usize,
    /// Bytes placed in the new ring before any child output (restored scrollback). Replayed to
    /// every subscriber like output; never broadcast.
    pub scrollback_seed: Vec<u8>,
}

impl PtySpec {
    pub fn new(program: impl Into<OsString>, cwd: impl Into<PathBuf>) -> Self {
        Self {
            program: program.into(),
            args: Vec::new(),
            cwd: cwd.into(),
            env: Vec::new(),
            env_remove: Vec::new(),
            cols: 120,
            rows: 32,
            scrollback_bytes: DEFAULT_SCROLLBACK_BYTES,
            scrollback_seed: Vec::new(),
        }
    }
}

#[derive(Debug, Clone)]
pub enum PtyEvent {
    Output(Bytes),
    /// Child exited; `None` when the exit code could not be read.
    Exit(Option<u32>),
}

#[derive(Debug, Clone)]
pub struct PtyInfo {
    pub id: PtyId,
    pub pid: Option<u32>,
    pub cmdline: String,
    pub cwd: PathBuf,
    pub started_at: SystemTime,
    pub exited: bool,
    pub exit_code: Option<u32>,
    pub cols: u16,
    pub rows: u16,
    /// Live subscribers (receivers) currently attached.
    pub subscribers: usize,
    /// Total output bytes produced since spawn (retained or evicted).
    pub output_bytes: u64,
}

/// State that must change atomically with respect to `subscribe`.
struct Stream {
    scrollback: Scrollback,
    /// `None` once the exit event has been published.
    tx: Option<broadcast::Sender<PtyEvent>>,
    exit: Option<Option<u32>>,
}

/// Handles closed when the child exits so ConPTY flushes and the reader sees EOF.
struct Io {
    master: Option<Box<dyn MasterPty + Send>>,
    writer: Option<Box<dyn Write + Send>>,
}

struct Pty {
    id: PtyId,
    pid: Option<u32>,
    /// The child's creation time (FILETIME ticks): tells its real descendants from processes
    /// that name its pid as parent after the pid was reused.
    created: Option<u64>,
    cmdline: String,
    cwd: PathBuf,
    started_at: SystemTime,
    size: Mutex<(u16, u16)>,
    stream: Mutex<Stream>,
    io: Mutex<Io>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    job: Option<Job>,
    /// While true, a real emulator (GUI xterm.js) answers terminal queries; otherwise the host does.
    emulator_attached: AtomicBool,
    queries_seen: Mutex<Vec<(TermQuery, bool)>>,
    /// `Some(code)` once the child exited and its final output was published.
    exit_watch: watch::Sender<Option<Option<u32>>>,
}

#[derive(Default)]
struct Inner {
    next_id: AtomicU64,
    ptys: Mutex<HashMap<PtyId, Arc<Pty>>>,
}

/// Registry of host-owned PTYs. Cheap to clone; all clones share state.
#[derive(Clone, Default)]
pub struct PtyManager {
    inner: Arc<Inner>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl PtyManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn spawn(&self, spec: PtySpec) -> Result<PtyId> {
        let size = PtySize {
            rows: spec.rows,
            cols: spec.cols,
            pixel_width: 0,
            pixel_height: 0,
        };
        let pair = native_pty_system().openpty(size).context("openpty")?;

        let mut cmd = CommandBuilder::new(&spec.program);
        cmd.args(&spec.args);
        cmd.cwd(&spec.cwd);
        for key in &spec.env_remove {
            cmd.env_remove(key);
        }
        for (k, v) in &spec.env {
            cmd.env(k, v);
        }
        let cmdline = std::iter::once(&spec.program)
            .chain(&spec.args)
            .map(|a| a.to_string_lossy())
            .collect::<Vec<_>>()
            .join(" ");

        let reader = pair.master.try_clone_reader().context("clone pty reader")?;
        let writer = pair.master.take_writer().context("take pty writer")?;
        let child = pair
            .slave
            .spawn_command(cmd)
            .with_context(|| format!("spawn {cmdline}"))?;
        // The console stays open until both master and slave are gone; keep only the master.
        drop(pair.slave);

        let pid = child.process_id();
        let created = creation_time(child.as_ref());
        let job = assign_job(child.as_ref());
        let killer = child.clone_killer();

        let id = self.inner.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let (tx, _) = broadcast::channel(EVENT_CAPACITY);
        let mut scrollback = Scrollback::new(spec.scrollback_bytes);
        scrollback.push(&spec.scrollback_seed);
        let pty = Arc::new(Pty {
            id,
            pid,
            created,
            cmdline,
            cwd: spec.cwd,
            started_at: SystemTime::now(),
            size: Mutex::new((spec.cols, spec.rows)),
            stream: Mutex::new(Stream {
                scrollback,
                tx: Some(tx),
                exit: None,
            }),
            io: Mutex::new(Io {
                master: Some(pair.master),
                writer: Some(writer),
            }),
            killer: Mutex::new(killer),
            job,
            emulator_attached: AtomicBool::new(false),
            queries_seen: Mutex::new(Vec::new()),
            exit_watch: watch::channel(None).0,
        });
        lock(&self.inner.ptys).insert(id, pty.clone());

        let (exit_tx, exit_rx) = mpsc::channel::<Option<u32>>();
        {
            let pty = pty.clone();
            std::thread::Builder::new()
                .name(format!("pty-{id}-wait"))
                .spawn(move || wait_thread(pty, child, exit_tx))
                .context("spawn wait thread")?;
        }
        std::thread::Builder::new()
            .name(format!("pty-{id}-read"))
            .spawn(move || read_thread(pty, reader, exit_rx))
            .context("spawn read thread")?;
        Ok(id)
    }

    /// Every later spawn gets an id ≥ `first` (ids of an earlier host run stay unused).
    pub fn reserve_ids(&self, first: PtyId) {
        self.inner
            .next_id
            .fetch_max(first.saturating_sub(1), Ordering::Relaxed);
    }

    /// The id the next spawn gets: greater than every id handed out so far.
    pub fn next_id(&self) -> PtyId {
        self.inner.next_id.load(Ordering::Relaxed) + 1
    }

    fn get(&self, id: PtyId) -> Result<Arc<Pty>> {
        lock(&self.inner.ptys)
            .get(&id)
            .cloned()
            .ok_or_else(|| anyhow!("no pty {id}"))
    }

    pub fn write(&self, id: PtyId, data: &[u8]) -> Result<()> {
        self.get(id)?.write(data)
    }

    pub fn resize(&self, id: PtyId, cols: u16, rows: u16) -> Result<()> {
        let pty = self.get(id)?;
        let io = lock(&pty.io);
        let master = io
            .master
            .as_ref()
            .ok_or_else(|| anyhow!("pty {id} closed"))?;
        master.resize(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })?;
        *lock(&pty.size) = (cols, rows);
        Ok(())
    }

    /// Terminate the child and its whole process tree. Exit is reported via `PtyEvent::Exit`.
    pub fn kill(&self, id: PtyId) -> Result<()> {
        let pty = self.get(id)?;
        if lock(&pty.stream).exit.is_some() {
            return Ok(());
        }
        if let Some(job) = &pty.job
            && job.terminate(1).is_ok()
        {
            return Ok(());
        }
        // portable-pty's Windows killer reports success as an error; liveness is observed via Exit.
        let _ = lock(&pty.killer).kill();
        Ok(())
    }

    /// Snapshot of retained output plus a receiver for everything after it (no gap, no overlap).
    /// After exit the receiver yields the `Exit` event and then closes.
    pub fn subscribe(&self, id: PtyId) -> Result<(Vec<u8>, broadcast::Receiver<PtyEvent>)> {
        let pty = self.get(id)?;
        let stream = lock(&pty.stream);
        let snapshot = stream.scrollback.snapshot();
        let rx = match (&stream.tx, stream.exit) {
            (Some(tx), _) => tx.subscribe(),
            (None, exit) => {
                let (tx, rx) = broadcast::channel(1);
                let _ = tx.send(PtyEvent::Exit(exit.flatten()));
                rx
            }
        };
        Ok((snapshot, rx))
    }

    /// Retained output (oldest first) and the total bytes ever produced, without subscribing;
    /// `total > retained.len()` means older output was evicted.
    pub fn snapshot(&self, id: PtyId) -> Result<(Vec<u8>, u64)> {
        let pty = self.get(id)?;
        let stream = lock(&pty.stream);
        Ok((stream.scrollback.snapshot(), stream.scrollback.total()))
    }

    /// Declare whether a real terminal emulator is attached and answering queries itself.
    /// While none is attached, the host answers queries the way a plain xterm would.
    pub fn set_emulator_attached(&self, id: PtyId, attached: bool) -> Result<()> {
        self.get(id)?
            .emulator_attached
            .store(attached, Ordering::Relaxed);
        Ok(())
    }

    /// Terminal queries observed so far and whether the host answered each one.
    pub fn queries_seen(&self, id: PtyId) -> Result<Vec<(TermQuery, bool)>> {
        Ok(lock(&self.get(id)?.queries_seen).clone())
    }

    /// Resolves to the exit code (`None` if unreadable) after the final output was published;
    /// cheaper than a full `subscribe` for observers that only care about exit.
    pub fn exit_watch(&self, id: PtyId) -> Result<watch::Receiver<Option<Option<u32>>>> {
        Ok(self.get(id)?.exit_watch.subscribe())
    }

    pub fn list(&self) -> Vec<PtyInfo> {
        let ptys = lock(&self.inner.ptys);
        let mut out: Vec<PtyInfo> = ptys.values().map(|p| p.info()).collect();
        out.sort_by_key(|i| i.id);
        out
    }

    /// The PTY's child if `is_match` accepts it, else the nearest process the child started
    /// (breadth first) that it accepts: the omp a launcher (a `.cmd`/`.ps1` script or an exe
    /// shim) runs. Descendants come from a live process snapshot by parent pid, each created no
    /// earlier than its parent (so a reused pid never links an unrelated process); job membership
    /// is not required, since a launcher can start omp before the child joins the job (see
    /// [`Self::contain_tree`]).
    pub fn find_in_tree(&self, id: PtyId, is_match: impl Fn(u32) -> bool) -> Option<u32> {
        let pty = self.get(id).ok()?;
        let child = pty.pid?;
        if is_match(child) {
            return Some(child);
        }
        let (_, links) = pty.tree(child).ok()?;
        crate::job::nearest(&links, is_match)
    }

    /// Put `found` (the PTY child or a process [`Self::find_in_tree`] returned), the processes
    /// between the child and it, and all its descendants in the PTY's job where they are outside
    /// it (a launcher can start omp before the child joins the job), so `kill` and kill-on-close
    /// reach them; processes they start afterwards inherit the job. Repeats snapshot passes
    /// while each adopts everything it found outside (a process can start between a snapshot
    /// and its parent's adoption), at most [`CONTAIN_PASSES`].
    ///
    /// `true` once a pass finds the whole lineage inside the job, or when there is nothing to
    /// put it in (no such PTY, or no job: logged); `false` means call again later: a snapshot
    /// or an adoption failed, or the pass bound was hit.
    pub fn contain_tree(&self, id: PtyId, found: u32) -> bool {
        let Ok(pty) = self.get(id) else {
            return true;
        };
        let Some(child) = pty.pid else {
            return true;
        };
        let Some(job) = &pty.job else {
            tracing::warn!(
                pty = id,
                pid = found,
                "pty has no job object; kill does not reach omp's process tree"
            );
            return true;
        };
        for _ in 0..CONTAIN_PASSES {
            let Ok((procs, links)) = pty.tree(child) else {
                return false;
            };
            let (outside, adopted) = pty.adopt_lineage(job, found, &procs, &links);
            if outside == 0 {
                return true;
            }
            if adopted < outside {
                return false;
            }
        }
        false
    }

    /// Forget a PTY, killing it first if still running.
    pub fn remove(&self, id: PtyId) -> Result<()> {
        self.kill(id)?;
        lock(&self.inner.ptys).remove(&id);
        Ok(())
    }
}

impl Pty {
    fn write(&self, data: &[u8]) -> Result<()> {
        let mut io = lock(&self.io);
        let Some(writer) = io.writer.as_mut() else {
            bail!("pty {} closed", self.id);
        };
        writer.write_all(data)?;
        writer.flush()?;
        Ok(())
    }

    fn info(&self) -> PtyInfo {
        let (exit, subscribers, output_bytes) = {
            let stream = lock(&self.stream);
            let subscribers = stream.tx.as_ref().map_or(0, |tx| tx.receiver_count());
            (stream.exit, subscribers, stream.scrollback.total())
        };
        let (cols, rows) = *lock(&self.size);
        PtyInfo {
            id: self.id,
            pid: self.pid,
            cmdline: self.cmdline.clone(),
            cwd: self.cwd.clone(),
            started_at: self.started_at,
            exited: exit.is_some(),
            exit_code: exit.flatten(),
            cols,
            rows,
            subscribers,
            output_bytes,
        }
    }

    fn answer_queries(&self, queries: &[TermQuery]) {
        let headless = !self.emulator_attached.load(Ordering::Relaxed);
        let mut seen = lock(&self.queries_seen);
        for q in queries {
            // No screen model: the host only knows the cursor is home on a fresh console, which is
            // exactly what ConPTY's startup cursor-inherit request needs.
            let reply = headless.then(|| headless_reply(q, (1, 1))).flatten();
            let answered = match reply {
                Some(bytes) => self.write(&bytes).is_ok(),
                None => false,
            };
            if seen.len() < 256 {
                seen.push((q.clone(), answered));
            }
        }
    }

    /// Live processes under the PTY child `child` and the links the walk accepted among them.
    fn tree(&self, child: u32) -> std::io::Result<(Vec<Proc>, Vec<Link>)> {
        let procs = crate::job::process_tree(child, self.job.as_ref())?;
        let links = crate::job::descendants(child, self.created, &procs);
        Ok((procs, links))
    }

    /// Put each of `found`'s lineage (see [`PtyManager::contain_tree`]) that is outside `job`
    /// into it. Returns (processes found outside, processes adopted).
    fn adopt_lineage(
        &self,
        job: &Job,
        found: u32,
        procs: &[Proc],
        links: &[Link],
    ) -> (usize, usize) {
        let (mut outside, mut adopted) = (0, 0);
        for pid in crate::job::lineage(links, found) {
            let Some(proc) = procs.iter().find(|p| p.pid == pid && !p.in_job) else {
                continue;
            };
            outside += 1;
            let result = proc
                .created
                .ok_or_else(|| std::io::Error::other("creation time unknown"))
                .and_then(|created| job.adopt(pid, created));
            match result {
                Ok(()) => {
                    adopted += 1;
                    tracing::info!(
                        pty = self.id,
                        pid,
                        "moved a process outside the job into it"
                    );
                }
                Err(err) => tracing::warn!(
                    %err,
                    pty = self.id,
                    pid,
                    "could not move a process into the pty's job; kill may not reach it"
                ),
            }
        }
        (outside, adopted)
    }
}

#[cfg(windows)]
fn assign_job(child: &(dyn Child + Send + Sync)) -> Option<Job> {
    let handle = child.as_raw_handle()?;
    match Job::assign(handle) {
        Ok(job) => Some(job),
        Err(err) => {
            tracing::warn!(%err, "could not assign pty child to job object; kill is not tree-wide");
            None
        }
    }
}

#[cfg(not(windows))]
fn assign_job(_child: &(dyn Child + Send + Sync)) -> Option<Job> {
    None
}

#[cfg(windows)]
fn creation_time(child: &(dyn Child + Send + Sync)) -> Option<u64> {
    crate::job::creation_time(child.as_raw_handle()?)
}

#[cfg(not(windows))]
fn creation_time(_child: &(dyn Child + Send + Sync)) -> Option<u64> {
    None
}

fn wait_thread(
    pty: Arc<Pty>,
    mut child: Box<dyn Child + Send + Sync>,
    exit_tx: mpsc::Sender<Option<u32>>,
) {
    let code = child.wait().ok().map(|s| s.exit_code());
    // ConPTY keeps its output pipe open after the client exits; closing input then the console
    // makes conhost flush and exit so the reader observes EOF after the final output.
    let (master, writer) = {
        let mut io = lock(&pty.io);
        (io.master.take(), io.writer.take())
    };
    drop(writer);
    drop(master);
    let _ = exit_tx.send(code);
}

fn read_thread(
    pty: Arc<Pty>,
    mut reader: Box<dyn Read + Send>,
    exit_rx: mpsc::Receiver<Option<u32>>,
) {
    let mut buf = vec![0u8; READ_BUF];
    let mut scanner = QueryScanner::new();
    let mut queries = Vec::new();
    loop {
        let n = match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        };
        let chunk = Bytes::copy_from_slice(&buf[..n]);
        {
            let mut stream = lock(&pty.stream);
            stream.scrollback.push(&chunk);
            if let Some(tx) = &stream.tx {
                // No receivers is fine: output is retained in scrollback.
                let _ = tx.send(PtyEvent::Output(chunk.clone()));
            }
        }
        scanner.scan(&chunk, &mut queries);
        if !queries.is_empty() {
            pty.answer_queries(&queries);
            queries.clear();
        }
    }
    // EOF arrives only after the wait thread closed the console (or the console failed).
    let code = exit_rx.recv().ok().flatten();
    let mut stream = lock(&pty.stream);
    stream.exit = Some(code);
    if let Some(tx) = stream.tx.take() {
        let _ = tx.send(PtyEvent::Exit(code));
    }
    drop(stream);
    pty.exit_watch.send_replace(Some(code));
}
