//! Windows job object so `kill` takes down the whole OMP process tree and a crashed host
//! leaves no orphaned children (KILL_ON_JOB_CLOSE). Its member list also tells which processes
//! a PTY child started (the omp that a launcher script or shim runs).

use std::collections::HashSet;

#[cfg(windows)]
mod imp {
    use std::os::windows::io::RawHandle;
    use windows_sys::Win32::Foundation::{
        CloseHandle, ERROR_MORE_DATA, HANDLE, INVALID_HANDLE_VALUE,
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

        /// `(pid, parent pid)` of every process now in the job: the PTY child and each
        /// descendant that did not break away.
        pub fn process_tree(&self) -> std::io::Result<Vec<(u32, u32)>> {
            let pids = self.process_ids()?;
            if pids.len() < 2 {
                // Only the child: it has no descendants to look at.
                return Ok(pids.into_iter().map(|pid| (pid, 0)).collect());
            }
            let mut tree = Vec::with_capacity(pids.len());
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
                    if pids.contains(&entry.th32ProcessID) {
                        tree.push((entry.th32ProcessID, entry.th32ParentProcessID));
                    }
                    more = Process32NextW(snap, &mut entry) != 0;
                }
                CloseHandle(snap);
            }
            Ok(tree)
        }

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
}

#[cfg(not(windows))]
mod imp {
    pub struct Job;

    impl Job {
        pub fn terminate(&self, _exit_code: u32) -> std::io::Result<()> {
            Err(std::io::Error::other("job objects are Windows-only"))
        }

        pub fn process_tree(&self) -> std::io::Result<Vec<(u32, u32)>> {
            Err(std::io::Error::other("job objects are Windows-only"))
        }
    }
}

pub use imp::Job;

/// The process nearest `root` in `tree` (`(pid, parent pid)` pairs) that `is_match` accepts,
/// breadth first, `root` itself excluded; the lowest pid among equally near ones.
pub(crate) fn nearest_descendant(
    root: u32,
    tree: &[(u32, u32)],
    is_match: impl Fn(u32) -> bool,
) -> Option<u32> {
    let mut seen = HashSet::from([root]);
    let mut level = vec![root];
    while !level.is_empty() {
        let next: Vec<u32> = tree
            .iter()
            .filter(|(pid, parent)| level.contains(parent) && seen.insert(*pid))
            .map(|&(pid, _)| pid)
            .collect();
        if let Some(found) = next.iter().copied().filter(|&pid| is_match(pid)).min() {
            return Some(found);
        }
        level = next;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::nearest_descendant;

    #[test]
    fn nearest_descendant_prefers_the_launched_omp_over_nested_ones() {
        // cmd 10 → omp 20 → bash 30 → nested omp 40; 50 is outside the tree.
        let tree = [(10, 1), (20, 10), (30, 20), (40, 30), (50, 1)];
        let registered = [20, 40, 50];
        let found = nearest_descendant(10, &tree, |pid| registered.contains(&pid));
        assert_eq!(found, Some(20));
        // Never the root itself, never a process outside the tree.
        assert_eq!(nearest_descendant(10, &tree, |pid| pid == 10), None);
        assert_eq!(nearest_descendant(10, &tree, |pid| pid == 50), None);
    }

    #[test]
    fn nearest_descendant_survives_parent_pid_cycles() {
        // A reused pid can make stale parent links loop.
        let tree = [(10, 30), (20, 10), (30, 20)];
        assert_eq!(nearest_descendant(10, &tree, |_| false), None);
        assert_eq!(nearest_descendant(10, &tree, |pid| pid == 30), Some(30));
    }
}
