//! Direct (shell-free) execution of external programs with bounded output and optional deadlines.

use std::{
    ffi::OsStr,
    io::Read,
    path::Path,
    process::{Child, Command, ExitStatus, Stdio},
    sync::{Arc, mpsc},
    time::{Duration, Instant},
};

use super::error::{CmdError, CmdResult};

/// `CREATE_NO_WINDOW`: the GUI has no console, so console children would otherwise flash one.
#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Bound on captured stderr (error messages only).
const MAX_STDERR: u64 = 64 * 1024;
/// How often a run with a deadline checks on its child.
const POLL: Duration = Duration::from_millis(20);
const READ_CHUNK: usize = 64 * 1024;

pub struct ProcessOutput {
    pub status: ExitStatus,
    pub stdout: Vec<u8>,
    /// Stdout exceeded the cap; the child was killed and `stdout` holds the first `cap` bytes.
    pub truncated: bool,
    /// The deadline passed; the child was killed.
    pub timed_out: bool,
    /// `Limits::stop_when` fired; the child was killed and `stdout` holds what it wrote until then.
    pub stopped: bool,
    pub stderr: String,
}

impl ProcessOutput {
    pub fn ok(&self) -> bool {
        self.status.success() && !self.truncated && !self.timed_out && !self.stopped
    }

    pub fn stdout_text(&self) -> String {
        String::from_utf8_lossy(&self.stdout).into_owned()
    }

    pub fn into_error(self, what: &str) -> CmdError {
        if self.timed_out {
            return CmdError::new("timeout", format!("{what}: timed out"));
        }
        let detail = self.stderr.trim();
        let detail = if detail.is_empty() {
            format!("exit status {}", self.status)
        } else {
            detail.to_owned()
        };
        CmdError::new("git_failed", format!("{what}: {detail}"))
    }
}

/// Checked as stdout arrives with everything read so far and the offset where the new bytes start;
/// `true` kills the child.
pub type StopWhen = Arc<dyn Fn(&[u8], usize) -> bool + Send + Sync>;

/// Bounds on one run besides the stdout cap.
#[derive(Clone, Default)]
pub struct Limits {
    /// Kill the child once this much time has passed.
    pub timeout: Option<Duration>,
    /// Kill the child as soon as its output shows the rest isn't wanted.
    pub stop_when: Option<StopWhen>,
}

impl Limits {
    pub fn timeout(timeout: Duration) -> Self {
        Self {
            timeout: Some(timeout),
            stop_when: None,
        }
    }
}

/// The `git` command every panes invocation starts from: no shell, no prompts, and read-only
/// invocations never take optional locks, so refreshing cannot race the agent's own git commands
/// or rewrite `.git/index`.
pub fn git_command<I, S>(cwd: &Path, args: I) -> Command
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
        .env_remove("GIT_INDEX_FILE");
    command
}

/// Runs `git <args>` in `cwd` (see [`git_command`]) with stdout capped at `max_stdout`.
pub fn git<I, S>(cwd: &Path, args: I, max_stdout: usize) -> CmdResult<ProcessOutput>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    git_limited(cwd, args, max_stdout, &Limits::default())
}

/// [`git`] with a deadline and/or stop condition.
pub fn git_limited<I, S>(
    cwd: &Path,
    args: I,
    max_stdout: usize,
    limits: &Limits,
) -> CmdResult<ProcessOutput>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    run_git(git_command(cwd, args), max_stdout, limits)
}

/// [`git`] with extra environment variables (a worktree placement's rule file) and an optional
/// deadline.
pub fn git_env<I, S, K, V>(
    cwd: &Path,
    args: I,
    envs: impl IntoIterator<Item = (K, V)>,
    max_stdout: usize,
    limits: &Limits,
) -> CmdResult<ProcessOutput>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
    K: AsRef<OsStr>,
    V: AsRef<OsStr>,
{
    let mut command = git_command(cwd, args);
    command.envs(envs);
    run_git(command, max_stdout, limits)
}

fn run_git(command: Command, max_stdout: usize, limits: &Limits) -> CmdResult<ProcessOutput> {
    run(command, max_stdout, limits).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            CmdError::new("git_missing", "git was not found on PATH")
        } else {
            CmdError::io("run git", e)
        }
    })
}

/// Reads `stdout` up to `max + 1` bytes (one more reveals truncation) or until `stop_when` fires.
fn read_stdout(
    mut stdout: impl Read,
    max: usize,
    stop_when: Option<&StopWhen>,
) -> (Vec<u8>, bool, std::io::Result<()>) {
    let mut buf = Vec::new();
    let mut chunk = vec![0; READ_CHUNK];
    loop {
        let want = (max + 1 - buf.len()).min(READ_CHUNK);
        if want == 0 {
            return (buf, false, Ok(()));
        }
        match stdout.read(&mut chunk[..want]) {
            Ok(0) => return (buf, false, Ok(())),
            Ok(n) => {
                let from = buf.len();
                buf.extend_from_slice(&chunk[..n]);
                if stop_when.is_some_and(|stop| stop(&buf, from)) {
                    return (buf, true, Ok(()));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return (buf, false, Err(e)),
        }
    }
}

/// Spawns `command` (no console window, stdin closed) and collects its output. Spawn failures
/// (`NotFound` = program missing) are returned as-is for the caller to word.
pub fn run(
    mut command: Command,
    max_stdout: usize,
    limits: &Limits,
) -> std::io::Result<ProcessOutput> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let started = Instant::now();
    let mut child = command.spawn()?;

    let stderr = child.stderr.take().expect("piped stderr");
    let stderr_reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stderr.take(MAX_STDERR).read_to_end(&mut buf);
        String::from_utf8_lossy(&buf).into_owned()
    });
    let stdout = child.stdout.take().expect("piped stdout");
    let stop_when = limits.stop_when.clone();
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(read_stdout(stdout, max_stdout, stop_when.as_ref()));
    });

    // Stdout ends when the child exits (or closes it); a deadline is checked meanwhile.
    let received = match limits.timeout {
        Some(timeout) => loop {
            match rx.recv_timeout(POLL) {
                Ok(result) => break Some(result),
                Err(mpsc::RecvTimeoutError::Timeout) if started.elapsed() < timeout => {}
                Err(_) => break None,
            }
        },
        None => rx.recv().ok(),
    };
    let Some((mut stdout, stopped, read)) = received else {
        // Abandoned: the readers finish on their own once the killed child's pipes close.
        let status = kill(&mut child)?;
        return Ok(ProcessOutput {
            status,
            stdout: Vec::new(),
            truncated: false,
            timed_out: true,
            stopped: false,
            stderr: String::new(),
        });
    };
    let truncated = stdout.len() > max_stdout;
    if truncated {
        stdout.truncate(max_stdout);
    }
    if truncated || stopped {
        let _ = child.kill();
    }
    let (status, timed_out) = wait(&mut child, limits.timeout, started)?;
    let stderr = stderr_reader.join().unwrap_or_default();
    read?;
    Ok(ProcessOutput {
        status,
        stdout,
        truncated,
        timed_out,
        stopped,
        stderr,
    })
}

fn kill(child: &mut Child) -> std::io::Result<ExitStatus> {
    let _ = child.kill();
    child.wait()
}

/// Waits for `child` to exit, killing it past `timeout`; `true` = it was killed for that.
fn wait(
    child: &mut Child,
    timeout: Option<Duration>,
    started: Instant,
) -> std::io::Result<(ExitStatus, bool)> {
    let Some(timeout) = timeout else {
        return child.wait().map(|status| (status, false));
    };
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok((status, false));
        }
        if started.elapsed() >= timeout {
            return kill(child).map(|status| (status, true));
        }
        std::thread::sleep(POLL);
    }
}
