//! Windows job object so `kill` takes down the whole OMP process tree and a crashed host
//! leaves no orphaned children (KILL_ON_JOB_CLOSE), and the process tree walk that finds which
//! process a PTY child started (the omp that a launcher script or shim runs).

use std::collections::HashSet;

#[cfg(windows)]
mod imp {
    use std::collections::HashSet;
    use std::os::windows::io::RawHandle;
    use windows_sys::Win32::Foundation::{
        CloseHandle, ERROR_MORE_DATA, FILETIME, HANDLE, INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_BASIC_PROCESS_ID_LIST, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JobObjectBasicProcessIdList, JobObjectExtendedLimitInformation, QueryInformationJobObject,
        SetInformationJobObject, TerminateJobObject,
    };
    use windows_sys::Win32::System::SystemInformation::GetSystemTimePreciseAsFileTime;
    use windows_sys::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_QUOTA,
        PROCESS_TERMINATE,
    };

    use super::Proc;

    pub struct Job(HANDLE);

    // The job handle is a kernel object handle usable from any thread.
    unsafe impl Send for Job {}
    unsafe impl Sync for Job {}

    impl Job {
        /// Create a kill-on-close job and assign `process` to it.
        pub fn assign(process: RawHandle) -> std::io::Result<Self> {
            unsafe {
                let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if job.is_null() {
                    return Err(std::io::Error::last_os_error());
                }
                let job = Job(job);
                let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                if SetInformationJobObject(
                    job.0,
                    JobObjectExtendedLimitInformation,
                    &info as *const _ as *const _,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                ) == 0
                {
                    return Err(std::io::Error::last_os_error());
                }
                if AssignProcessToJobObject(job.0, process as HANDLE) == 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(job)
            }
        }

        pub fn terminate(&self, exit_code: u32) -> std::io::Result<()> {
            if unsafe { TerminateJobObject(self.0, exit_code) } == 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        }

        /// Put `pid` in the job if it still names the process created at `created`, so `kill`
        /// and kill-on-close reach it (and children it starts later inherit the job).
        pub fn adopt(&self, pid: u32, created: u64) -> std::io::Result<()> {
            let access = PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION;
            // SAFETY: the process handle, if any, is closed below.
            unsafe {
                let process = OpenProcess(access, 0, pid);
                if process.is_null() {
                    return Err(std::io::Error::last_os_error());
                }
                let result = if creation_time(process as RawHandle) != Some(created) {
                    Err(std::io::Error::other("pid now names another process"))
                } else if AssignProcessToJobObject(self.0, process) == 0 {
                    Err(std::io::Error::last_os_error())
                } else {
                    Ok(())
                };
                CloseHandle(process);
                result
            }
        }

        /// Pids of every process now in the job: the PTY child and each descendant that
        /// joined (did not break away, was not started before the child was assigned).
        fn process_ids(&self) -> std::io::Result<Vec<u32>> {
            const WORD: usize = std::mem::size_of::<usize>();
            // The id list follows the two counters; `usize` words keep it aligned.
            let header =
                std::mem::offset_of!(JOBOBJECT_BASIC_PROCESS_ID_LIST, ProcessIdList) / WORD;
            let mut capacity = 16;
            loop {
                let mut buf = vec![0usize; header + capacity];
                // SAFETY: `buf` is a writable, suitably aligned buffer of the size passed; the
                // counters are read from its start whether or not the call succeeded.
                let (ok, assigned, listed) = unsafe {
                    let ok = QueryInformationJobObject(
                        self.0,
                        JobObjectBasicProcessIdList,
                        buf.as_mut_ptr().cast(),
                        (buf.len() * WORD) as u32,
                        std::ptr::null_mut(),
                    ) != 0;
                    let list = buf.as_ptr().cast::<JOBOBJECT_BASIC_PROCESS_ID_LIST>();
                    (
                        ok,
                        (*list).NumberOfAssignedProcesses as usize,
                        (*list).NumberOfProcessIdsInList as usize,
                    )
                };
                if !ok {
                    let err = std::io::Error::last_os_error();
                    if err.raw_os_error() != Some(ERROR_MORE_DATA as i32) {
                        return Err(err);
                    }
                } else if listed >= assigned {
                    return Ok(buf[header..header + listed]
                        .iter()
                        .map(|&pid| pid as u32)
                        .collect());
                }
                // Processes joined between calls: retry with room for them.
                capacity = assigned.max(capacity) * 2;
            }
        }
    }

    impl Drop for Job {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.0) };
        }
    }

    /// Creation time of `process` (FILETIME ticks), `None` if unreadable.
    pub fn creation_time(process: RawHandle) -> Option<u64> {
        let zero = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        let (mut created, mut exited, mut kernel, mut user) = (zero, zero, zero, zero);
        // SAFETY: four writable FILETIMEs; a bad handle only makes the call fail.
        let ok = unsafe {
            GetProcessTimes(
                process as HANDLE,
                &mut created,
                &mut exited,
                &mut kernel,
                &mut user,
            )
        } != 0;
        ok.then(|| u64::from(created.dwHighDateTime) << 32 | u64::from(created.dwLowDateTime))
    }

    fn pid_creation_time(pid: u32) -> Option<u64> {
        // SAFETY: the handle, if any, is closed below.
        unsafe {
            let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if process.is_null() {
                return None;
            }
            let created = creation_time(process as RawHandle);
            CloseHandle(process);
            created
        }
    }

    /// `(pid, parent pid)` of every live process.
    fn snapshot() -> std::io::Result<Vec<(u32, u32)>> {
        let mut all = Vec::with_capacity(512);
        // SAFETY: a process snapshot handle closed below; `entry.dwSize` is set as required.
        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snap == INVALID_HANDLE_VALUE {
                return Err(std::io::Error::last_os_error());
            }
            let mut entry = PROCESSENTRY32W {
                dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
                ..Default::default()
            };
            let mut more = Process32FirstW(snap, &mut entry) != 0;
            while more {
                all.push((entry.th32ProcessID, entry.th32ParentProcessID));
                more = Process32NextW(snap, &mut entry) != 0;
            }
            CloseHandle(snap);
        }
        Ok(all)
    }

    /// `root` (if alive) and every live process whose parent pid chain leads to it, with
    /// creation times and `job` membership: the input of [`super::descendants`]. Parent pids can
    /// be stale here; the walk sorts that out by creation time.
    pub fn process_tree(root: u32, job: Option<&Job>) -> std::io::Result<Vec<Proc>> {
        let mut taken = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        // SAFETY: one writable FILETIME.
        unsafe { GetSystemTimePreciseAsFileTime(&mut taken) };
        let taken = u64::from(taken.dwHighDateTime) << 32 | u64::from(taken.dwLowDateTime);
        let all = snapshot()?;
        let mut keep = HashSet::from([root]);
        let mut level = vec![root];
        while !level.is_empty() {
            level = all
                .iter()
                .filter(|(pid, parent)| level.contains(parent) && keep.insert(*pid))
                .map(|&(pid, _)| pid)
                .collect();
        }
        // Membership is extra evidence only: a failed query just leaves creation times.
        let members = job
            .and_then(|job| job.process_ids().ok())
            .unwrap_or_default();
        let mut procs: Vec<Proc> = all
            .into_iter()
            .filter(|(pid, _)| keep.contains(pid))
            .map(|(pid, parent)| Proc {
                pid,
                parent,
                created: pid_creation_time(pid),
                in_job: members.contains(&pid),
            })
            .collect();
        super::forget_reused(taken, &mut procs);
        Ok(procs)
    }
}

#[cfg(not(windows))]
mod imp {
    use super::Proc;

    pub struct Job;

    impl Job {
        pub fn terminate(&self, _exit_code: u32) -> std::io::Result<()> {
            Err(std::io::Error::other("job objects are Windows-only"))
        }

        pub fn adopt(&self, _pid: u32, _created: u64) -> std::io::Result<()> {
            Err(std::io::Error::other("job objects are Windows-only"))
        }
    }

    pub fn process_tree(_root: u32, _job: Option<&Job>) -> std::io::Result<Vec<Proc>> {
        Err(std::io::Error::other("process tree walk is Windows-only"))
    }
}

pub use imp::Job;
#[cfg(windows)]
pub(crate) use imp::creation_time;
pub(crate) use imp::process_tree;

/// A live process: its parent pid (possibly stale: the parent may have exited and its pid been
/// reused), creation time (FILETIME ticks, `None` if unreadable) and PTY job membership.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Proc {
    pub pid: u32,
    pub parent: u32,
    pub created: Option<u64>,
    pub in_job: bool,
}

/// Creation times are read by opening each pid after the snapshot taken at `taken` listed it. A
/// time after `taken` belongs to a process that reused the pid of the listed one (which has
/// exited) and does not have its parent: make it unknown, so only job membership can link it.
pub(crate) fn forget_reused(taken: u64, procs: &mut [Proc]) {
    for p in procs {
        if p.created.is_some_and(|c| c > taken) {
            p.created = None;
        }
    }
}

/// A process reached by [`descendants`]: the node it hangs off and its distance from the root.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Link {
    pub pid: u32,
    pub parent: u32,
    pub depth: usize,
}

/// Every process in `procs` below `root` (the PTY child, created at `root_created`), breadth
/// first by parent pid, `root` itself excluded.
///
/// A parent pid outlives the parent, so a process counts as a node's child only if it is in the
/// PTY's job (members are live descendants) or its creation time proves it: no earlier than the
/// node, and, when the node exited and a later process now holds its pid, earlier than that one.
/// Membership alone cannot decide: a launcher can start omp before the job assignment.
pub(crate) fn descendants(root: u32, root_created: Option<u64>, procs: &[Proc]) -> Vec<Link> {
    struct Node {
        pid: u32,
        created: Option<u64>,
        /// Children must be created before this: the creation time of a later process that
        /// reused the node's pid.
        before: u64,
    }
    let before = match procs.iter().find(|p| p.pid == root) {
        // Exited and the pid reused (an unreadable occupant could be anything: trust nothing).
        Some(holder) if holder.created != root_created => holder.created.unwrap_or(0),
        _ => u64::MAX,
    };
    let mut seen = HashSet::from([root]);
    let mut links = Vec::new();
    let mut level = vec![Node {
        pid: root,
        created: root_created,
        before,
    }];
    let mut depth = 0;
    while !level.is_empty() {
        depth += 1;
        let mut next = Vec::new();
        for p in procs {
            let parent = level.iter().find(|node| {
                node.pid == p.parent
                    && (p.in_job
                        || matches!((p.created, node.created),
                            (Some(c), Some(n)) if c >= n && c < node.before))
            });
            if let Some(parent) = parent
                && seen.insert(p.pid)
            {
                links.push(Link {
                    pid: p.pid,
                    parent: parent.pid,
                    depth,
                });
                next.push(Node {
                    pid: p.pid,
                    created: p.created,
                    before: u64::MAX,
                });
            }
        }
        level = next;
    }
    links
}

/// The nearest of `links` (from [`descendants`]) that `is_match` accepts; the lowest pid among
/// equally near ones.
pub(crate) fn nearest(links: &[Link], is_match: impl Fn(u32) -> bool) -> Option<u32> {
    let mut best: Option<Link> = None;
    for link in links {
        if best.is_some_and(|b| link.depth > b.depth) {
            break;
        }
        if best.is_none_or(|b| link.pid < b.pid) && is_match(link.pid) {
            best = Some(*link);
        }
    }
    best.map(|b| b.pid)
}

/// `found` (a pid in `links`, or the root), the processes between the root and it, and every
/// process below it: what must die with the PTY.
pub(crate) fn lineage(links: &[Link], found: u32) -> Vec<u32> {
    let mut out = Vec::new();
    let mut up = links.iter().find(|l| l.pid == found);
    while let Some(link) = up {
        out.push(link.pid);
        up = links.iter().find(|l| l.pid == link.parent);
    }
    // Breadth first: a parent comes before its children.
    let mut below = HashSet::from([found]);
    for link in links {
        if below.contains(&link.parent) && below.insert(link.pid) {
            out.push(link.pid);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::{Proc, descendants, forget_reused, lineage, nearest};

    /// `(pid, parent, created)` outside the job.
    fn procs(list: &[(u32, u32, u64)]) -> Vec<Proc> {
        list.iter()
            .map(|&(pid, parent, created)| Proc {
                pid,
                parent,
                created: Some(created),
                in_job: false,
            })
            .collect()
    }

    /// The walk from the PTY child, pid 10, looking for `target`.
    fn find(tree: &[Proc], root_created: Option<u64>, target: u32) -> Option<u32> {
        nearest(&descendants(10, root_created, tree), |pid| pid == target)
    }

    #[test]
    fn nearest_descendant_prefers_the_launched_omp_over_nested_ones() {
        // cmd 10 → omp 20 → bash 30 → nested omp 40; 50 is outside the tree.
        let tree = procs(&[
            (10, 1, 100),
            (20, 10, 110),
            (30, 20, 120),
            (40, 30, 130),
            (50, 1, 140),
        ]);
        let registered = [20, 40, 50];
        let found = nearest(&descendants(10, Some(100), &tree), |pid| {
            registered.contains(&pid)
        });
        assert_eq!(found, Some(20));
        // Never the root itself, never a process outside the tree.
        assert_eq!(find(&tree, Some(100), 10), None);
        assert_eq!(find(&tree, Some(100), 50), None);
    }

    #[test]
    fn omp_started_before_the_job_assignment_is_found() {
        // The launcher ran omp before it was put in the job: neither is a member.
        let tree = procs(&[(10, 1, 100), (20, 10, 101)]);
        assert_eq!(find(&tree, Some(100), 20), Some(20));
    }

    #[test]
    fn a_stale_parent_pid_older_than_the_child_is_not_a_link() {
        // The PTY child is pid 10, created at 100. 20 names pid 10 as parent but is older: an
        // earlier holder of that pid started it, so neither it nor its child 30 is ours.
        let tree = procs(&[(10, 1, 100), (20, 10, 50), (30, 20, 60), (40, 10, 150)]);
        assert_eq!(find(&tree, Some(100), 20), None);
        assert_eq!(find(&tree, Some(100), 30), None);
        assert_eq!(find(&tree, Some(100), 40), Some(40));
    }

    #[test]
    fn a_process_that_reused_the_exited_childs_pid_does_not_adopt_its_role() {
        // The PTY child (pid 10, created 100) exited after starting omp 20; pid 10 now names an
        // unrelated process created at 300, whose own child 40 must not count.
        let tree = procs(&[(10, 1, 300), (20, 10, 150), (40, 10, 350)]);
        assert_eq!(find(&tree, Some(100), 20), Some(20));
        assert_eq!(find(&tree, Some(100), 40), None);
        // An unreadable holder could be anything: only job members count then.
        let mut tree = tree;
        tree[0].created = None;
        assert_eq!(find(&tree, Some(100), 20), None);
        tree[1].in_job = true;
        assert_eq!(find(&tree, Some(100), 20), Some(20));
    }

    #[test]
    fn job_members_count_without_creation_times() {
        let mut tree = procs(&[(10, 1, 100), (20, 10, 0), (30, 20, 0)]);
        tree[1].created = None;
        tree[2].created = None;
        assert_eq!(find(&tree, Some(100), 20), None);
        tree[1].in_job = true;
        assert_eq!(find(&tree, Some(100), 20), Some(20));
        // Nothing proves 30 is 20's child.
        assert_eq!(find(&tree, Some(100), 30), None);
        tree[2].in_job = true;
        assert_eq!(find(&tree, Some(100), 30), Some(30));
        // Without the child's own creation time, only members are linked to it.
        assert_eq!(find(&tree, None, 20), Some(20));
        tree[1].in_job = false;
        assert_eq!(find(&tree, None, 20), None);
    }

    #[test]
    fn nearest_descendant_survives_parent_pid_cycles() {
        // Equal creation times let stale parent links loop.
        let tree = procs(&[(10, 30, 100), (20, 10, 100), (30, 20, 100)]);
        assert_eq!(nearest(&descendants(10, Some(100), &tree), |_| false), None);
        assert_eq!(find(&tree, Some(100), 30), Some(30));
    }

    #[test]
    fn a_pid_reused_after_the_snapshot_keeps_no_parent_link() {
        // Snapshot taken at 200 listed cmd 10 → omp 20 → tool 30. Before the creation times were
        // read, tool 30 exited and an unrelated process created at 250 took pid 30: it must not
        // inherit the link (nor be adopted into the job).
        let mut tree = procs(&[(10, 1, 100), (20, 10, 110), (30, 20, 250)]);
        assert_eq!(find(&tree, Some(100), 30), Some(30), "without the bound");
        forget_reused(200, &mut tree);
        assert_eq!(tree[2].created, None);
        assert_eq!(find(&tree, Some(100), 20), Some(20));
        assert_eq!(find(&tree, Some(100), 30), None);
        // A process created exactly at the bound predates the snapshot: kept.
        let mut tree = procs(&[(10, 1, 100), (20, 10, 200)]);
        forget_reused(200, &mut tree);
        assert_eq!(find(&tree, Some(100), 20), Some(20));
        // The PTY child's pid reused after the snapshot: nothing proves its old children.
        let mut tree = procs(&[(10, 1, 300), (20, 10, 110)]);
        forget_reused(200, &mut tree);
        assert_eq!(find(&tree, Some(100), 20), None);
        // A job member is ours whatever its creation time says.
        tree[1].in_job = true;
        assert_eq!(find(&tree, Some(100), 20), Some(20));
    }

    #[test]
    fn lineage_is_the_path_to_omp_and_everything_below_it() {
        // cmd 10 → shim 20 → omp 30 → tools 40, 50 → 60; 25 is a sibling of the shim; 70 is
        // unrelated.
        let tree = procs(&[
            (10, 1, 100),
            (20, 10, 110),
            (25, 10, 111),
            (30, 20, 120),
            (40, 30, 130),
            (50, 30, 131),
            (60, 50, 140),
            (70, 1, 150),
        ]);
        let links = descendants(10, Some(100), &tree);
        let mut got = lineage(&links, 30);
        got.sort_unstable();
        assert_eq!(got, [20, 30, 40, 50, 60]);
        // The PTY child itself is omp: everything below it.
        let mut got = lineage(&links, 10);
        got.sort_unstable();
        assert_eq!(got, [20, 25, 30, 40, 50, 60]);
    }

    /// A process outside the job (like an omp a launcher started before the job assignment)
    /// dies with the job once adopted.
    #[cfg(windows)]
    #[test]
    fn an_adopted_process_dies_with_the_job() {
        use std::os::windows::io::AsRawHandle;
        use std::time::{Duration, Instant};

        let ping = || {
            std::process::Command::new(
                std::path::Path::new(&std::env::var_os("SystemRoot").unwrap())
                    .join(r"System32\PING.EXE"),
            )
            .args(["-n", "30", "127.0.0.1"])
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap()
        };
        let mut member = ping();
        let mut outsider = ping();
        let job = super::Job::assign(member.as_raw_handle()).unwrap();
        let created = super::creation_time(outsider.as_raw_handle()).unwrap();
        // A wrong creation time means the pid now names another process: refused.
        assert!(job.adopt(outsider.id(), created + 1).is_err());
        job.adopt(outsider.id(), created).unwrap();
        job.terminate(1).unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        while outsider.try_wait().unwrap().is_none() {
            assert!(
                Instant::now() < deadline,
                "the adopted process survived the job"
            );
            std::thread::sleep(Duration::from_millis(50));
        }
        let _ = member.wait();
    }
}
