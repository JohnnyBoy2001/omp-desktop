//! Full-update gate: the applier (`--apply-update`, `apply.rs`) holds `<data dir>\full-update.lock`
//! open during a Full apply, from before its restore quit until the new host is up. While it is
//! held, `pty.spawnOmp` launches omp in its own console window instead (see docs/host.md).

use std::fs::OpenOptions;
use std::os::windows::fs::OpenOptionsExt;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

pub const LOCK_FILE: &str = "full-update.lock";

/// `ERROR_SHARING_VIOLATION`: another handle has the file open.
const SHARING_VIOLATION: i32 = 32;

/// True while a Full update runs: the lock file exists and another handle holds it open, so it
/// cannot be opened exclusively. A leftover file nobody holds (a crashed updater) is inactive.
pub fn full_update_active(data_dir: &Path) -> bool {
    static WARNED: AtomicBool = AtomicBool::new(false);
    let path = data_dir.join(LOCK_FILE);
    match OpenOptions::new().read(true).share_mode(0).open(&path) {
        Ok(_) => false,
        Err(e) if e.raw_os_error() == Some(SHARING_VIOLATION) => true,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        Err(e) => {
            if !WARNED.swap(true, Ordering::Relaxed) {
                tracing::warn!(
                    path = %path.display(),
                    error = %e,
                    "cannot check the full-update lock; treating it as inactive"
                );
            }
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::restore::tests::TempDir;

    #[test]
    fn active_only_while_a_handle_holds_the_lock() {
        let tmp = TempDir::new("update-gate");
        assert!(!full_update_active(&tmp.0));

        let path = tmp.0.join(LOCK_FILE);
        let held = std::fs::File::create(&path).unwrap();
        assert!(full_update_active(&tmp.0));

        drop(held);
        assert!(path.is_file());
        assert!(!full_update_active(&tmp.0));
    }
}
