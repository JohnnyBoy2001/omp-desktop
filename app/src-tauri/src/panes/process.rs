//! Direct (shell-free) execution of external programs with bounded output.

use std::{
    ffi::OsStr,
    io::Read,
    path::Path,
    process::{Command, ExitStatus, Stdio},
};

use super::error::{CmdError, CmdResult};

/// `CREATE_NO_WINDOW`: the GUI has no console, so console children would otherwise flash one.
#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Bound on captured stderr (error messages only).
const MAX_STDERR: u64 = 64 * 1024;

pub struct GitOutput {
    pub status: ExitStatus,
    pub stdout: Vec<u8>,
    /// Stdout exceeded the cap; the child was killed and `stdout` holds the first `cap` bytes.
    pub truncated: bool,
    pub stderr: String,
}

impl GitOutput {
    pub fn ok(&self) -> bool {
        self.status.success() && !self.truncated
    }

    pub fn into_error(self, what: &str) -> CmdError {
        let detail = self.stderr.trim();
        let detail = if detail.is_empty() {
            format!("exit status {}", self.status)
        } else {
            detail.to_owned()
        };
        CmdError::new("git_failed", format!("{what}: {detail}"))
    }
}

/// Runs `git <args>` in `cwd` without a shell. Read-only invocations never take optional locks,
/// so refreshing status cannot race the agent's own git commands or rewrite `.git/index`.
pub fn git<I, S>(cwd: &Path, args: I, max_stdout: usize) -> CmdResult<GitOutput>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let mut command = Command::new("git");
    command
        .args(["-c", "core.quotepath=off", "--no-optional-locks"])
        .args(args)
        .current_dir(cwd)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = command.spawn().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            CmdError::new("git_missing", "git was not found on PATH")
        } else {
            CmdError::io("spawn git", e)
        }
    })?;

    let stderr = child.stderr.take().expect("piped stderr");
    let stderr_reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stderr.take(MAX_STDERR).read_to_end(&mut buf);
        String::from_utf8_lossy(&buf).into_owned()
    });

    let mut stdout = Vec::new();
    let read = child
        .stdout
        .take()
        .expect("piped stdout")
        .take(max_stdout as u64 + 1)
        .read_to_end(&mut stdout);
    let truncated = stdout.len() > max_stdout;
    if truncated {
        stdout.truncate(max_stdout);
        let _ = child.kill();
    }
    let status = child.wait().map_err(|e| CmdError::io("wait for git", e))?;
    let stderr = stderr_reader.join().unwrap_or_default();
    read.map_err(|e| CmdError::io("read git output", e))?;
    Ok(GitOutput {
        status,
        stdout,
        truncated,
        stderr,
    })
}
