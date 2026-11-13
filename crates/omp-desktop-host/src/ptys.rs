//! Host-owned PTYs (GUI-started omp TUIs and shell tabs) on top of `omp-pty`.

use std::collections::{BTreeMap, HashMap};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, anyhow};
use omp_pty::{PtyEvent, PtyManager, PtySpec};
use serde::Serialize;
use tokio::sync::{broadcast, watch};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PtyKind {
    Omp,
    Shell,
}

#[derive(Debug, Clone)]
pub struct PtyRecord {
    pub pty_id: u32,
    /// The PTY child; for an omp PTY whose child is a launcher (a `.cmd`/`.ps1` script or an
    /// exe shim), the omp it started once [`PtyHost::find_omp_pids`] saw that registered.
    pub pid: u32,
    /// `pid` is known to be the omp process (set by `find_omp_pids`; never for a shell).
    pub omp_found: bool,
    /// omp, the launcher processes above it and its descendants are all in the PTY's job (or
    /// there is no job to put them in); until then `find_omp_pids` keeps retrying.
    pub omp_contained: bool,
    pub kind: PtyKind,
    /// Program the PTY child runs (the shell; for omp, omp or its launcher's cmd.exe/PowerShell).
    pub program: String,
    pub cwd: String,
    pub profile: Option<String>,
    pub started_at: u64,
    pub exited: bool,
    pub exit_code: Option<u32>,
    /// `pty.kill` was requested: forget the PTY as soon as its exit is published.
    pub remove_on_exit: bool,
    /// The host or the user ended it (`pty.kill`, `session.shutdown`, host shutdown), so its
    /// exit is not reported as unexpected.
    pub exit_expected: bool,
}

/// What [`PtyHost::mark_exited`] recorded.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Exited {
    /// `pty.kill` was pending: forget the PTY now.
    pub forget: bool,
    /// An omp session ended on its own with a failure code ([`unexpected_exit`]).
    pub unexpected: bool,
}

/// An exit nobody asked for: an omp PTY (shells are the user's business) whose end the host or
/// user did not request, with a non-zero or unknown exit code (omp exits 0 when quit normally).
pub fn unexpected_exit(kind: PtyKind, expected: bool, code: Option<u32>) -> bool {
    kind == PtyKind::Omp && !expected && code != Some(0)
}

/// Wire shape of `PtyInfo` (CONTRACTS.md).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyInfo {
    pub pty_id: u32,
    pub pid: u32,
    pub kind: PtyKind,
    pub program: String,
    pub cwd: String,
    pub profile: Option<String>,
    pub started_at: u64,
    pub exited: bool,
    pub exit_code: Option<u32>,
    pub instance_id: Option<String>,
}

#[derive(Default)]
pub struct PtyHost {
    mgr: PtyManager,
    records: Mutex<BTreeMap<u32, PtyRecord>>,
    /// Emulator attachments per PTY across all GUI connections.
    attachments: Mutex<HashMap<u32, usize>>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

impl PtyHost {
    /// Spawn and register. Returns the id and an exit watch for the caller's exit task.
    pub fn spawn(
        &self,
        spec: PtySpec,
        kind: PtyKind,
        profile: Option<String>,
    ) -> Result<(u32, watch::Receiver<Option<Option<u32>>>)> {
        let cwd = spec.cwd.display().to_string();
        let program = spec.program.to_string_lossy().into_owned();
        let id = self.mgr.spawn(spec)?;
        let pty_id = u32::try_from(id).map_err(|_| anyhow!("pty id space exhausted"))?;
        let info = self
            .mgr
            .list()
            .into_iter()
            .find(|i| i.id == id)
            .context("spawned pty vanished")?;
        let exit = self.mgr.exit_watch(id)?;
        lock(&self.records).insert(
            pty_id,
            PtyRecord {
                pty_id,
                pid: info.pid.unwrap_or(0),
                kind,
                program,
                cwd,
                profile,
                started_at: info
                    .started_at
                    .duration_since(UNIX_EPOCH)
                    .map_or_else(|_| now_ms(), |d| d.as_millis() as u64),
                exited: false,
                exit_code: None,
                omp_found: false,
                omp_contained: false,
                remove_on_exit: false,
                exit_expected: false,
            },
        );
        Ok((pty_id, exit))
    }

    pub fn records(&self) -> Vec<PtyRecord> {
        lock(&self.records).values().cloned().collect()
    }

    pub fn get(&self, pty_id: u32) -> Option<PtyRecord> {
        lock(&self.records).get(&pty_id).cloned()
    }

    /// Point each running omp PTY whose omp is not known yet at its child, or else the nearest
    /// process the child started, that `is_omp` accepts (a registry or bridge pid): the omp a
    /// launcher runs. Registry, bridge and `pty.list` rows then join on the omp's own pid. Once
    /// known, omp's process lineage is put in the PTY's job (`PtyManager::contain_tree`), retried
    /// on later calls until that succeeds. A known omp that `is_omp` no longer accepts is looked
    /// up again: omp's `/restart` ends its session (registry row and bridge) and waits for the
    /// omp it starts with `--resume` in the same PTY, which then takes over the PTY's row.
    /// Returns whether a pid changed.
    pub fn find_omp_pids(&self, is_omp: impl Fn(u32) -> bool) -> bool {
        let omps: Vec<(u32, u32, bool, bool)> = lock(&self.records)
            .values()
            .filter(|r| r.kind == PtyKind::Omp && !r.exited)
            .map(|r| (r.pty_id, r.pid, r.omp_found, r.omp_contained))
            .collect();
        let pending = omps
            .into_iter()
            .filter_map(|(pty_id, pid, found, contained)| {
                let known = (found && is_omp(pid)).then_some(pid);
                (!contained || known.is_none()).then_some((pty_id, known))
            });
        let mut changed = false;
        for (pty_id, known) in pending {
            let id = u64::from(pty_id);
            let Some(pid) = known.or_else(|| self.mgr.find_in_tree(id, &is_omp)) else {
                continue;
            };
            let contained = self.mgr.contain_tree(id, pid);
            if let Some(rec) = lock(&self.records).get_mut(&pty_id) {
                changed |= rec.pid != pid;
                rec.pid = pid;
                rec.omp_found = true;
                rec.omp_contained = contained;
            }
        }
        changed
    }

    /// Current (cols, rows) of a PTY.
    pub fn size(&self, pty_id: u32) -> Option<(u16, u16)> {
        self.mgr
            .list()
            .into_iter()
            .find(|i| i.id == u64::from(pty_id))
            .map(|i| (i.cols, i.rows))
    }

    /// Retained output (without attaching) and whether older output was evicted.
    pub fn scrollback(&self, pty_id: u32) -> Option<(Vec<u8>, bool)> {
        let (bytes, total) = self.mgr.snapshot(u64::from(pty_id)).ok()?;
        let truncated = total > bytes.len() as u64;
        Some((bytes, truncated))
    }

    /// Every later spawn gets an id ≥ `first`.
    pub fn reserve_ids(&self, first: u32) {
        self.mgr.reserve_ids(u64::from(first));
    }

    /// The id the next spawn gets (greater than every id handed out so far).
    pub fn next_id(&self) -> u32 {
        u32::try_from(self.mgr.next_id()).unwrap_or(u32::MAX)
    }

    /// Record the exit.
    pub fn mark_exited(&self, pty_id: u32, code: Option<u32>) -> Exited {
        let mut records = lock(&self.records);
        let Some(rec) = records.get_mut(&pty_id) else {
            return Exited {
                forget: false,
                unexpected: false,
            };
        };
        rec.exited = true;
        rec.exit_code = code;
        Exited {
            forget: rec.remove_on_exit,
            unexpected: unexpected_exit(rec.kind, rec.exit_expected, code),
        }
    }

    /// The host or the user is ending this PTY's process (e.g. `session.shutdown`): its exit is
    /// expected.
    pub fn expect_exit(&self, pty_id: u32) {
        if let Some(rec) = lock(&self.records).get_mut(&pty_id) {
            rec.exit_expected = true;
        }
    }

    pub fn write(&self, pty_id: u32, data: &[u8]) -> Result<()> {
        self.mgr.write(u64::from(pty_id), data)
    }

    pub fn resize(&self, pty_id: u32, cols: u16, rows: u16) -> Result<()> {
        anyhow::ensure!(cols > 0 && rows > 0, "cols/rows must be positive");
        self.mgr.resize(u64::from(pty_id), cols, rows)
    }

    /// Kill the process tree; the PTY is forgotten once the exit is published. Returns true if
    /// it already exited and was removed immediately.
    pub fn kill(&self, pty_id: u32) -> Result<bool> {
        let exited = {
            let mut records = lock(&self.records);
            let rec = records
                .get_mut(&pty_id)
                .ok_or_else(|| anyhow!("no pty {pty_id}"))?;
            rec.remove_on_exit = true;
            rec.exit_expected = true;
            rec.exited
        };
        if exited {
            self.forget(pty_id);
            return Ok(true);
        }
        self.mgr.kill(u64::from(pty_id))?;
        Ok(false)
    }

    /// Resolves once the PTY's exit (and its final output) is published.
    pub fn exit_watch(&self, pty_id: u32) -> Result<watch::Receiver<Option<Option<u32>>>> {
        self.mgr.exit_watch(u64::from(pty_id))
    }

    pub fn forget(&self, pty_id: u32) {
        lock(&self.records).remove(&pty_id);
        lock(&self.attachments).remove(&pty_id);
        let _ = self.mgr.remove(u64::from(pty_id));
    }

    pub fn subscribe(&self, pty_id: u32) -> Result<(Vec<u8>, broadcast::Receiver<PtyEvent>)> {
        self.mgr.subscribe(u64::from(pty_id))
    }

    /// One more emulator attached: the host stops answering terminal queries.
    pub fn attach(&self, pty_id: u32) {
        let mut a = lock(&self.attachments);
        let n = a.entry(pty_id).or_default();
        *n += 1;
        let _ = self.mgr.set_emulator_attached(u64::from(pty_id), true);
    }

    pub fn detach(&self, pty_id: u32) {
        let mut a = lock(&self.attachments);
        if let Some(n) = a.get_mut(&pty_id) {
            *n = n.saturating_sub(1);
            if *n == 0 {
                a.remove(&pty_id);
                let _ = self.mgr.set_emulator_attached(u64::from(pty_id), false);
            }
        }
    }

    /// Kill every PTY (host shutdown). Job objects would do this at exit anyway.
    pub fn kill_all(&self) {
        for rec in lock(&self.records).values_mut() {
            rec.exit_expected = true;
        }
        for rec in self.records() {
            if !rec.exited {
                let _ = self.mgr.kill(u64::from(rec.pty_id));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_unrequested_failed_omp_exits_are_unexpected() {
        // omp crashed or failed on its own.
        assert!(unexpected_exit(PtyKind::Omp, false, Some(1)));
        assert!(unexpected_exit(PtyKind::Omp, false, Some(0xC000_0005)));
        assert!(unexpected_exit(PtyKind::Omp, false, None));
        // Quit normally (`/exit`, Ctrl+D), or ended by the user/host (kill, shutdown).
        assert!(!unexpected_exit(PtyKind::Omp, false, Some(0)));
        assert!(!unexpected_exit(PtyKind::Omp, true, Some(1)));
        assert!(!unexpected_exit(PtyKind::Omp, true, None));
        // Shell tabs never count.
        assert!(!unexpected_exit(PtyKind::Shell, false, Some(1)));
    }

    /// omp's `/restart`: the omp a PTY runs ends its session (no registry row or bridge any
    /// more) and waits for the omp it started, which must then own the PTY's row; while the
    /// first omp is registered, a process below it is never picked.
    #[test]
    fn a_restarted_omp_takes_over_its_pty() {
        let mut spec = PtySpec::new("cmd.exe", std::env::temp_dir());
        spec.args = ["/c", "ping", "-n", "30", "127.0.0.1"]
            .iter()
            .map(Into::into)
            .collect();
        let host = PtyHost::default();
        let (id, _exit) = host.spawn(spec, PtyKind::Omp, None).unwrap();
        let first = host.get(id).unwrap().pid;
        let mut second = None;
        for _ in 0..50 {
            second = host.mgr.find_in_tree(u64::from(id), |pid| pid != first);
            if second.is_some() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        let second = second.expect("cmd.exe did not start ping");

        assert!(!host.find_omp_pids(|pid| pid == first || pid == second));
        let rec = host.get(id).unwrap();
        assert_eq!((rec.pid, rec.omp_found), (first, true));

        // Restarting: the first omp is gone from the registry, its replacement not there yet.
        assert!(!host.find_omp_pids(|_| false));
        assert_eq!(host.get(id).unwrap().pid, first);

        assert!(host.find_omp_pids(|pid| pid == second));
        assert_eq!(host.get(id).unwrap().pid, second);
        host.kill(id).unwrap();
    }
}
