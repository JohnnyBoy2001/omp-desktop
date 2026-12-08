//! `omp-test-session`: start a throwaway interactive omp TUI in a host-owned ConPTY.
//!
//! Fresh dir under `<base-dir>/<name>-<timestamp>`, overlay `autoResume: false` +
//! `collab.autoStart: control`, `--no-extensions --no-skills`, private `--session-dir`,
//! `--thinking off`, GPT-6 Luna. Prints one JSON line `{"event":"ready",...}` once
//! `omp collab list --json` shows the omp (the PTY child, or the omp a launcher script such as
//! an npm `omp.cmd` started), then executes line commands from stdin. Stdout carries only JSON
//! event lines; diagnostics go to stderr.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use omp_pty::{PtyEvent, PtyId, PtyManager, PtySpec, find_omp, omp_command, omp_tui_env};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{broadcast, mpsc};
use tokio::task::JoinHandle;

const DEFAULT_MODEL: &str = "github-copilot/gpt-6-luna";
const SCREEN_BYTES: usize = 4096;
const SCROLLBACK_BYTES: usize = 4 * 1024 * 1024;

const USAGE: &str = "\
usage: omp-test-session [--name N] [--model M] [--models A,B] [--extension ABS]... [--keep]
                        [--cols C] [--rows R] [--omp PATH] [--profile P] [--base-dir DIR]
                        [--relay-url URL] [--ready-timeout SECS] [--env KEY=VALUE]...
stdin commands:
  type <text>          raw text to the PTY (no newline)
  send <escaped>       bytes with C escapes (\\r \\n \\t \\e \\xHH \\\\)
  key <name>           enter esc tab shift-tab ctrl-p ctrl-shift-p alt-m ctrl-c ctrl-d up down
                       left right backspace alt-p alt-s alt-a ctrl-l ctrl-o ctrl-t ctrl-r
  screen               last ~4 KB of output, ANSI stripped (secrets redacted)
  render               current screen via a VT model (secrets redacted)
  resize <cols> <rows> resize the PTY
  detach <secs>        drop every subscriber for <secs>, then re-subscribe and report
  stats                pty info and terminal queries seen
  collab               this session's `omp collab list --json` entry
  quit                 Ctrl+C twice, wait for exit (kill after 15 s), clean up";

struct Args {
    name: String,
    model: String,
    models: Option<String>,
    extensions: Vec<PathBuf>,
    /// Applied after the inherited-env scrub and the TUI identity env.
    env: Vec<(OsString, OsString)>,
    keep: bool,
    cols: u16,
    rows: u16,
    omp: PathBuf,
    profile: String,
    relay_url: Option<String>,
    base_dir: PathBuf,
    ready_timeout: Duration,
}

/// Default `--base-dir`: `.spike-tmp` in the checkout this binary was built from.
fn default_base_dir() -> Result<PathBuf> {
    let repo = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .context("CARGO_MANIFEST_DIR has no repository root")?;
    if !repo.is_dir() {
        bail!(
            "the checkout this binary was built from ({}) does not exist; pass --base-dir DIR",
            repo.display()
        );
    }
    Ok(repo.join(".spike-tmp"))
}

fn parse_args() -> Result<Args> {
    let mut args = Args {
        name: "session".into(),
        model: DEFAULT_MODEL.into(),
        models: None,
        extensions: Vec::new(),
        env: Vec::new(),
        keep: false,
        cols: 120,
        rows: 40,
        // `omp` and `base_dir` are resolved after the flags are read.
        omp: PathBuf::new(),
        profile: "default".into(),
        relay_url: None,
        base_dir: PathBuf::new(),
        ready_timeout: Duration::from_secs(120),
    };
    let mut omp = None;
    let mut base_dir = None;
    let mut it = std::env::args_os().skip(1);
    while let Some(flag) = it.next() {
        let flag = flag.to_string_lossy().into_owned();
        if flag == "--keep" {
            args.keep = true;
            continue;
        }
        if flag == "-h" || flag == "--help" {
            eprintln!("{USAGE}");
            std::process::exit(0);
        }
        let value = it
            .next()
            .with_context(|| format!("{flag} needs a value\n{USAGE}"))?;
        let s = value.to_string_lossy().into_owned();
        match flag.as_str() {
            "--name" => args.name = s,
            "--model" => args.model = s,
            "--models" => args.models = Some(s),
            "--env" => {
                let (k, v) = s.split_once('=').context("--env needs KEY=VALUE")?;
                if k.is_empty() {
                    bail!("--env needs KEY=VALUE");
                }
                args.env.push((k.into(), v.into()));
            }
            "--extension" | "-e" => {
                let p = PathBuf::from(value);
                if !p.is_absolute() {
                    bail!("--extension must be an absolute path: {}", p.display());
                }
                args.extensions.push(p);
            }
            "--cols" => args.cols = s.parse().context("--cols")?,
            "--rows" => args.rows = s.parse().context("--rows")?,
            // The PTY starts in the throwaway dir: resolve a relative path against ours (like
            // the host's `--omp`).
            "--omp" => {
                let p = PathBuf::from(value);
                omp = Some(
                    std::path::absolute(&p).with_context(|| format!("resolve {}", p.display()))?,
                );
            }
            "--profile" => args.profile = s,
            "--relay-url" => {
                if s.is_empty() {
                    bail!("--relay-url needs a non-empty URL");
                }
                args.relay_url = Some(s);
            }
            "--base-dir" => base_dir = Some(PathBuf::from(value)),
            "--ready-timeout" => {
                args.ready_timeout = Duration::from_secs(s.parse().context("--ready-timeout")?)
            }
            _ => bail!("unknown flag {flag}\n{USAGE}"),
        }
    }
    if !args
        .name
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        bail!("--name may contain only [A-Za-z0-9_-]");
    }
    args.omp = match omp {
        Some(p) if !p.is_file() => bail!("--omp {} is not a file", p.display()),
        explicit => find_omp(explicit).context(
            "omp not found (no %LOCALAPPDATA%\\omp\\omp.exe, no omp.exe/omp.cmd/omp.bat/omp.ps1 \
             on PATH); pass --omp PATH",
        )?,
    };
    args.base_dir = match base_dir {
        Some(dir) => dir,
        None => default_base_dir()?,
    };
    Ok(args)
}

/// UTC `YYYYMMDD-HHMMSS-mmm` without a date crate.
fn timestamp() -> String {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let secs = now.as_secs();
    let (days, rem) = ((secs / 86_400) as i64, secs % 86_400);
    // Howard Hinnant's civil_from_days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!(
        "{y:04}{m:02}{d:02}-{:02}{:02}{:02}-{:03}",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60,
        now.subsec_millis()
    )
}

/// Inherited variables that would leak the invoking agent/profile into the throwaway session.
fn scrubbed_env_keys() -> Vec<OsString> {
    const EXACT: &[&str] = &[
        "CI",
        "AGENT",
        "CLAUDECODE",
        "OMPCODE",
        "NO_COLOR",
        "FORCE_COLOR",
    ];
    let mut keys: Vec<OsString> = EXACT.iter().map(OsString::from).collect();
    for (key, _) in std::env::vars_os() {
        let upper = key.to_string_lossy().to_ascii_uppercase();
        if upper.starts_with("PI_") || upper.starts_with("OMP_") {
            keys.push(key);
        }
    }
    keys
}

fn emit(v: Value) {
    println!("{v}");
}

fn ms_since(t: Instant) -> u64 {
    t.elapsed().as_millis() as u64
}

/// Hide collab secrets in TUI text: URL fragments and query strings, the `omp join <link>` argument, and the room
/// key of a collab link in every spelling the TUI prints — bare `<roomId>.<key>`, `my.omp.sh/#<roomId>.<key>` with or
/// without a scheme, `host/r/<roomId>.<key>`, and the legacy `#` / `%23` separator.
fn redact(text: &str) -> String {
    redact_room_keys(&redact_join_args(&redact_urls(text)))
}

fn redact_urls(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(pos) = rest.find("://") {
        let scheme_start = rest[..pos]
            .rfind(|c: char| !c.is_ascii_alphanumeric())
            .map_or(0, |i| i + 1);
        let end = rest[pos..]
            .find(|c: char| c.is_whitespace())
            .map_or(rest.len(), |i| pos + i);
        let url = &rest[scheme_start..end];
        out.push_str(&rest[..scheme_start]);
        match url.find(['#', '?']) {
            Some(cut) => {
                out.push_str(&url[..=cut]);
                out.push_str("<redacted>");
            }
            None => out.push_str(url),
        }
        rest = &rest[end..];
    }
    out.push_str(rest);
    out
}

/// `omp join "<link>"` / `omp join <link>`: the whole argument is a secret, whatever its shape.
fn redact_join_args(text: &str) -> String {
    const JOIN: &str = "omp join ";
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(pos) = rest.find(JOIN) {
        let arg_start = pos + JOIN.len();
        out.push_str(&rest[..arg_start]);
        let arg = &rest[arg_start..];
        let quote = arg.chars().next().filter(|c| matches!(c, '"' | '\''));
        let body = &arg[quote.map_or(0, char::len_utf8)..];
        let len = match quote {
            Some(q) => body.find(q).unwrap_or(body.len()),
            None => body.find(char::is_whitespace).unwrap_or(body.len()),
        };
        if let Some(q) = quote {
            out.push(q);
        }
        if len > 0 {
            out.push_str("<redacted>");
        }
        rest = &body[len..];
    }
    out.push_str(rest);
    out
}

fn is_b64url(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'-' || b == b'_'
}

/// Room ids are 10–64 base64url characters (22 when generated); keys are 32 or 48 bytes (43 or 64 characters).
/// A key cut short by a line end or the output window still counts once it is clearly key-sized.
fn redact_room_keys(text: &str) -> String {
    const MIN_KEY_CHARS: usize = 16;
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut copied = 0;
    let mut i = 0;
    while i < bytes.len() {
        if !is_b64url(bytes[i]) {
            i += 1;
            continue;
        }
        let room_start = i;
        while i < bytes.len() && is_b64url(bytes[i]) {
            i += 1;
        }
        let sep = match bytes.get(i) {
            Some(b'.' | b'#') => 1,
            _ if bytes[i..]
                .get(..3)
                .is_some_and(|s| s.eq_ignore_ascii_case(b"%23")) =>
            {
                3
            }
            _ => continue,
        };
        if !(10..=64).contains(&(i - room_start)) {
            continue;
        }
        let key_start = i + sep;
        let mut key_end = key_start;
        while key_end < bytes.len() && is_b64url(bytes[key_end]) {
            key_end += 1;
        }
        if key_end - key_start >= MIN_KEY_CHARS {
            out.push_str(&text[copied..key_start]);
            out.push_str("<redacted>");
            copied = key_end;
            i = key_end;
        }
    }
    out.push_str(&text[copied..]);
    out
}

fn key_bytes(name: &str) -> Option<&'static [u8]> {
    Some(match name {
        "enter" => b"\r",
        // ConPTY asks the terminal for win32-input-mode (CSI ?9001h) and its input parser never
        // resolves a lone ESC byte (verified: a bare 0x1b never reaches omp). Send the key record
        // Windows Terminal sends: CSI Vk;Sc;Uc;Kd;Cs;Rc _ (press + release). CSI 27u and
        // CSI 27;1;27~ were verified to work too.
        "esc" | "escape" => b"\x1b[27;1;27;1;0;1_\x1b[27;1;27;0;0;1_",
        "tab" => b"\t",
        "shift-tab" => b"\x1b[Z",
        "ctrl-p" => b"\x10",
        // Legacy xterm encoding cannot distinguish Ctrl+Shift+P from Ctrl+P. Win32 key record:
        // Vk 0x50 'P', scan 0x19, char 0x10, SHIFT|LEFT_CTRL = 0x18. xterm modifyOtherKeys
        // (CSI 27;6;80~) and CSI-u (CSI 112;6u) were verified to work too.
        "ctrl-shift-p" => b"\x1b[80;25;16;1;24;1_\x1b[80;25;16;0;24;1_",
        "alt-m" => b"\x1bm",
        "alt-p" => b"\x1bp",
        "alt-s" => b"\x1bs",
        "alt-a" => b"\x1ba",
        "ctrl-c" => b"\x03",
        "ctrl-d" => b"\x04",
        "ctrl-l" => b"\x0c",
        "ctrl-o" => b"\x0f",
        "ctrl-r" => b"\x12",
        "ctrl-t" => b"\x14",
        "up" => b"\x1b[A",
        "down" => b"\x1b[B",
        "right" => b"\x1b[C",
        "left" => b"\x1b[D",
        "backspace" => b"\x7f",
        _ => return None,
    })
}

/// Decode `\r \n \t \e \xHH \\` escapes.
fn unescape(s: &str) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    let b = s.as_bytes();
    let mut i = 0;
    while i < b.len() {
        if b[i] != b'\\' {
            out.push(b[i]);
            i += 1;
            continue;
        }
        let Some(&c) = b.get(i + 1) else {
            bail!("trailing backslash")
        };
        i += 2;
        match c {
            b'r' => out.push(b'\r'),
            b'n' => out.push(b'\n'),
            b't' => out.push(b'\t'),
            b'e' => out.push(0x1b),
            b'\\' => out.push(b'\\'),
            b'x' => {
                let hex = s.get(i..i + 2).context("\\x needs two hex digits")?;
                out.push(u8::from_str_radix(hex, 16).context("bad \\x escape")?);
                i += 2;
            }
            other => bail!("unknown escape \\{}", other as char),
        }
    }
    Ok(out)
}

struct Session {
    mgr: PtyManager,
    id: PtyId,
    dir: PathBuf,
    args: Args,
    started: Instant,
    logged: Arc<AtomicU64>,
    exit_tx: mpsc::UnboundedSender<Option<u32>>,
}

impl Session {
    /// `omp <args>` (through its launcher, if `--omp` is one) without the scrubbed variables.
    fn omp(&self, args: &[&str]) -> Result<tokio::process::Command> {
        let command = omp_command(&self.args.omp, args.iter().map(OsString::from).collect())?;
        let mut cmd = tokio::process::Command::new(&command.program);
        cmd.args(&command.args);
        for key in scrubbed_env_keys() {
            cmd.env_remove(key);
        }
        cmd.envs(command.env);
        cmd.kill_on_drop(true);
        #[cfg(windows)]
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        Ok(cmd)
    }

    /// This session's entry in `omp collab list --json`, if published: the one whose pid is the
    /// PTY child or the nearest process it started.
    async fn collab_entry(&self) -> Result<Option<Value>> {
        let out = self
            .omp(&["collab", "list", "--json"])?
            .stdin(std::process::Stdio::null())
            .output()
            .await
            .context("run omp collab list")?;
        if !out.status.success() {
            bail!("omp collab list exited {}", out.status);
        }
        let v: Value = serde_json::from_slice(&out.stdout).context("parse collab list")?;
        let hosts = v["hosts"].as_array().cloned().unwrap_or_default();
        let has_pid = |h: &Value, pid: u32| h["pid"].as_u64() == Some(u64::from(pid));
        let pid = self
            .mgr
            .find_in_tree(self.id, |pid| hosts.iter().any(|h| has_pid(h, pid)));
        if let Some(pid) = pid {
            // So the kill on quit reaches an omp a launcher started before its job assignment.
            self.mgr.contain_tree(self.id, pid);
        }
        Ok(pid.and_then(|pid| hosts.into_iter().find(|h| has_pid(h, pid))))
    }

    /// Log raw output to tui.log. With `with_snapshot`, first writes everything retained so far.
    fn spawn_logger(&self, with_snapshot: bool) -> Result<JoinHandle<()>> {
        let (snapshot, rx) = self.mgr.subscribe(self.id)?;
        let path = self.dir.join("tui.log");
        let logged = self.logged.clone();
        let exit_tx = self.exit_tx.clone();
        let mgr = self.mgr.clone();
        let id = self.id;
        Ok(tokio::spawn(async move {
            let file = tokio::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&path)
                .await;
            let Ok(mut file) = file else {
                eprintln!("omp-test-session: cannot open {}", path.display());
                return;
            };
            if with_snapshot {
                let _ = file.write_all(&snapshot).await;
                logged.fetch_add(snapshot.len() as u64, Ordering::Relaxed);
            }
            let mut rx = rx;
            loop {
                match rx.recv().await {
                    Ok(PtyEvent::Output(bytes)) => {
                        let _ = file.write_all(&bytes).await;
                        logged.fetch_add(bytes.len() as u64, Ordering::Relaxed);
                    }
                    Ok(PtyEvent::Exit(code)) => {
                        let _ = file.flush().await;
                        let _ = exit_tx.send(code);
                        return;
                    }
                    Err(broadcast::error::RecvError::Lagged(n)) => {
                        eprintln!("omp-test-session: logger lagged {n} chunks; resubscribing");
                        match mgr.subscribe(id) {
                            Ok((_, fresh)) => rx = fresh,
                            Err(_) => return,
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => return,
                }
            }
        }))
    }

    fn alive(&self) -> bool {
        self.mgr.list().iter().any(|i| i.id == self.id && !i.exited)
    }

    fn info_json(&self) -> Value {
        let info = self.mgr.list().into_iter().find(|i| i.id == self.id);
        match info {
            Some(i) => json!({
                "pid": i.pid, "exited": i.exited, "exitCode": i.exit_code,
                "subscribers": i.subscribers, "outputBytes": i.output_bytes,
                "cols": i.cols, "rows": i.rows,
            }),
            None => Value::Null,
        }
    }

    fn snapshot(&self) -> Result<Vec<u8>> {
        // Subscribe-and-drop: also exercises attach from a fresh subscriber.
        Ok(self.mgr.subscribe(self.id)?.0)
    }

    fn cleanup_dir(&self) -> bool {
        if self.args.keep {
            return false;
        }
        for _ in 0..20 {
            if std::fs::remove_dir_all(&self.dir).is_ok() || !self.dir.exists() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        false
    }
}

async fn wait_exit(
    rx: &mut mpsc::UnboundedReceiver<Option<u32>>,
    within: Duration,
) -> Option<Option<u32>> {
    tokio::time::timeout(within, rx.recv()).await.ok().flatten()
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> std::process::ExitCode {
    match run().await {
        Ok(code) => std::process::ExitCode::from(code),
        Err(err) => {
            emit(json!({"event": "error", "message": format!("{err:#}")}));
            std::process::ExitCode::from(2)
        }
    }
}

async fn run() -> Result<u8> {
    let args = parse_args()?;
    std::fs::create_dir_all(&args.base_dir)?;
    let base = std::fs::canonicalize(&args.base_dir)?;
    let base = strip_verbatim(&base);
    let dir = base.join(format!("{}-{}", args.name, timestamp()));
    let sessions = dir.join("sessions");
    std::fs::create_dir_all(&sessions)?;
    let overlay = dir.join("overlay.yml");
    let mut overlay_yaml = "autoResume: false\ncollab:\n  autoStart: control\n".to_owned();
    if let Some(relay_url) = &args.relay_url {
        overlay_yaml.push_str("  relayUrl: ");
        overlay_yaml.push_str(&serde_json::to_string(relay_url)?);
        overlay_yaml.push('\n');
    }
    std::fs::write(&overlay, overlay_yaml)?;

    let mut omp_args: Vec<OsString> = vec![
        "launch".into(),
        "--profile".into(),
        args.profile.clone().into(),
        "--cwd".into(),
        dir.clone().into(),
        "--config".into(),
        overlay.into(),
        "--no-extensions".into(),
        "--no-skills".into(),
        "--session-dir".into(),
        sessions.into(),
        "--thinking".into(),
        "off".into(),
        "--model".into(),
        args.model.clone().into(),
    ];
    if let Some(models) = &args.models {
        omp_args.push("--models".into());
        omp_args.push(models.into());
    }
    for ext in &args.extensions {
        omp_args.push("-e".into());
        omp_args.push(ext.clone().into());
    }

    let command = omp_command(&args.omp, omp_args)?;
    let tui = omp_tui_env();
    let mut spec = PtySpec::new(command.program, dir.clone());
    spec.args = command.args;
    spec.cols = args.cols;
    spec.rows = args.rows;
    spec.scrollback_bytes = SCROLLBACK_BYTES;
    spec.env_remove = scrubbed_env_keys();
    spec.env_remove.extend(tui.remove);
    spec.env = tui.set;
    spec.env.extend(command.env);
    spec.env.extend(args.env.iter().cloned());

    let mgr = PtyManager::new();
    let started = Instant::now();
    let id = mgr.spawn(spec).context("spawn omp")?;
    let pid = mgr
        .list()
        .into_iter()
        .find(|i| i.id == id)
        .and_then(|i| i.pid)
        .context("child pid unavailable")?;
    eprintln!(
        "omp-test-session: spawned {} (pid {pid}) in {}",
        args.omp.display(),
        dir.display()
    );

    let (exit_tx, mut exit_rx) = mpsc::unbounded_channel();
    let session = Session {
        mgr,
        id,
        dir,
        args,
        started,
        logged: Arc::new(AtomicU64::new(0)),
        exit_tx,
    };
    let mut logger = session.spawn_logger(true)?;

    // Wait for the registry entry (relay connected, room published).
    let entry = loop {
        if started.elapsed() > session.args.ready_timeout {
            let _ = session.mgr.kill(id);
            let _ = wait_exit(&mut exit_rx, Duration::from_secs(10)).await;
            bail!(
                "not ready after {:?}; see {}",
                session.args.ready_timeout,
                session.dir.join("tui.log").display()
            );
        }
        if let Ok(code) = exit_rx.try_recv() {
            bail!(
                "omp exited before ready (code {code:?}); see {}",
                session.dir.display()
            );
        }
        match session.collab_entry().await {
            Ok(Some(entry)) => break entry,
            Ok(None) => {}
            Err(err) => eprintln!("omp-test-session: {err:#}"),
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    };
    emit(json!({
        "event": "ready",
        "pid": entry["pid"],
        "instanceId": entry["instanceId"],
        "sessionId": entry["sessionId"],
        "generation": entry["generation"],
        "access": entry["access"],
        "relayConnected": entry["relayConnected"],
        "model": entry["model"],
        "cwd": entry["cwd"],
        "dir": session.dir,
        "tuiLog": session.dir.join("tui.log"),
        "launcherPid": std::process::id(),
        "readyMs": ms_since(started),
    }));

    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    loop {
        let line = tokio::select! {
            line = lines.next_line() => line,
            code = exit_rx.recv() => {
                emit(json!({"event": "exit", "code": code.flatten(), "reason": "child-exited",
                    "dirRemoved": session.cleanup_dir(), "uptimeMs": ms_since(session.started)}));
                return Ok(0);
            }
        };
        let line = match line {
            Ok(Some(line)) => line,
            // EOF or broken stdin: never leave the child behind.
            Ok(None) | Err(_) => {
                let _ = session.mgr.kill(id);
                let code = wait_exit(&mut exit_rx, Duration::from_secs(10)).await;
                emit(
                    json!({"event": "exit", "code": code.flatten(), "reason": "stdin-eof",
                    "dirRemoved": session.cleanup_dir()}),
                );
                return Ok(0);
            }
        };
        let line = line.trim_end_matches(['\r', '\n']);
        let (cmd, rest) = line.split_once(' ').unwrap_or((line, ""));
        // `Ok(true)` ends the session.
        let result: Result<bool> = async {
            match cmd {
                "" => {}
                "type" => session.mgr.write(id, rest.as_bytes())?,
                "send" => session.mgr.write(id, &unescape(rest)?)?,
                "key" => {
                    let bytes = key_bytes(rest.trim()).with_context(|| format!("unknown key {rest:?}"))?;
                    session.mgr.write(id, bytes)?;
                }
                "screen" => {
                    // Strip the whole snapshot so the cut never lands inside an escape sequence.
                    let snap = session.snapshot()?;
                    let text = String::from_utf8_lossy(&strip_ansi_escapes::strip(&snap)).into_owned();
                    let mut start = text.len().saturating_sub(SCREEN_BYTES);
                    while !text.is_char_boundary(start) {
                        start += 1;
                    }
                    // A cut inside a token could leave the tail of a secret without its recognizable prefix.
                    if start > 0 && !text[..start].ends_with(char::is_whitespace) {
                        start = text[start..].find(char::is_whitespace).map_or(text.len(), |n| start + n);
                    }
                    let text = &text[start..];
                    emit(json!({"event": "screen", "text": redact(text)}));
                }
                "render" => {
                    let snap = session.snapshot()?;
                    let info = session.mgr.list().into_iter().find(|i| i.id == id).context("gone")?;
                    let mut parser = vt100::Parser::new(info.rows, info.cols, 0);
                    parser.process(&snap);
                    let screen = parser.screen();
                    // Redact before splitting so a link the terminal wrapped across rows is still caught.
                    let contents = redact(&screen.contents());
                    let lines: Vec<String> = contents.lines().map(|l| l.trim_end().to_owned()).collect();
                    let (row, col) = screen.cursor_position();
                    emit(json!({"event": "render", "lines": lines, "cursor": [row, col]}));
                }
                "resize" => {
                    let mut it = rest.split_whitespace();
                    let cols: u16 = it.next().context("resize <cols> <rows>")?.parse()?;
                    let rows: u16 = it.next().context("resize <cols> <rows>")?.parse()?;
                    session.mgr.resize(id, cols, rows)?;
                    emit(json!({"event": "resized", "cols": cols, "rows": rows}));
                }
                "detach" => {
                    let secs: u64 = rest.trim().parse().context("detach <secs>")?;
                    logger.abort();
                    let _ = (&mut logger).await;
                    let before = session.mgr.list().into_iter().find(|i| i.id == id).context("gone")?;
                    emit(json!({"event": "detached", "subscribers": before.subscribers,
                        "outputBytes": before.output_bytes, "alive": !before.exited}));
                    tokio::time::sleep(Duration::from_secs(secs)).await;
                    let (snapshot, probe) = session.mgr.subscribe(id)?;
                    logger = session.spawn_logger(false)?;
                    let after = session.mgr.list().into_iter().find(|i| i.id == id).context("gone")?;
                    drop(probe);
                    emit(json!({"event": "reattached", "snapshotBytes": snapshot.len(),
                        "bytesWhileDetached": after.output_bytes - before.output_bytes,
                        "alive": !after.exited, "subscribers": after.subscribers}));
                }
                "stats" => {
                    let queries: Vec<Value> = session
                        .mgr
                        .queries_seen(id)?
                        .into_iter()
                        .map(|(q, answered)| json!({"query": format!("{q:?}"), "answered": answered}))
                        .collect();
                    emit(json!({"event": "stats", "pty": session.info_json(),
                        "loggedBytes": session.logged.load(Ordering::Relaxed),
                        "queries": queries, "uptimeMs": ms_since(session.started)}));
                }
                "collab" => {
                    let entry = session.collab_entry().await?;
                    emit(json!({"event": "collab", "entry": entry}));
                }
                "quit" => {
                    let t = Instant::now();
                    for _ in 0..2 {
                        if session.mgr.write(id, b"\x03").is_err() {
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(300)).await;
                    }
                    let (graceful, code) = match wait_exit(&mut exit_rx, Duration::from_secs(15)).await {
                        Some(code) => (true, code),
                        None => {
                            session.mgr.kill(id)?;
                            (false, wait_exit(&mut exit_rx, Duration::from_secs(10)).await.flatten())
                        }
                    };
                    emit(json!({"event": "exit", "code": code, "graceful": graceful,
                        "reason": "quit", "quitMs": ms_since(t), "alive": session.alive(),
                        "dir": session.dir, "dirRemoved": session.cleanup_dir()}));
                    return Ok(true);
                }
                other => bail!("unknown command {other:?}"),
            }
            Ok(false)
        }
        .await;
        match result {
            Ok(false) => {}
            Ok(true) => return Ok(0),
            Err(err) => emit(json!({"event": "error", "message": format!("{err:#}")})),
        }
        let _ = std::io::Write::flush(&mut std::io::stdout());
    }
}

/// `canonicalize` yields `\\?\C:\...`; omp and the registry use plain `C:\...`.
fn strip_verbatim(p: &Path) -> PathBuf {
    let s = p.to_string_lossy();
    match s.strip_prefix(r"\\?\") {
        Some(rest) if !rest.starts_with("UNC\\") => PathBuf::from(rest),
        _ => p.to_path_buf(),
    }
}

#[cfg(test)]
mod tests {
    use super::redact;

    const ROOM: &str = "AbCdEfGhIjKlMnOpQrStUv";
    const KEY: &str = "k3y_k3y-k3y_k3y-k3y_k3y-k3y_k3y-k3y_k3y-k3y";

    fn assert_hidden(input: &str) -> String {
        let out = redact(input);
        assert!(!out.contains(&KEY[..16]), "{input:?} leaked: {out:?}");
        out
    }

    #[test]
    fn collab_links_lose_their_keys_in_every_spelling() {
        for link in [
            format!("{ROOM}.{KEY}"),
            format!("{ROOM}#{KEY}"),
            format!("{ROOM}%23{KEY}"),
            format!("my.omp.sh/#{ROOM}.{KEY}"),
            format!("https://my.omp.sh/#{ROOM}.{KEY}"),
            format!("wss://relay.example:8443/r/{ROOM}.{KEY}"),
            format!("relay.example/r/{ROOM}#{KEY}"),
        ] {
            let out = assert_hidden(&format!("Share: {link} (control)"));
            assert!(out.contains("<redacted>"), "{out:?}");
        }
        assert_eq!(
            redact(&format!("view: my.omp.sh/#{ROOM}.{KEY} ok")),
            format!("view: my.omp.sh/#{ROOM}.<redacted> ok")
        );
    }

    #[test]
    fn omp_join_argument_is_hidden_whatever_its_shape() {
        assert_eq!(
            redact("run omp join \"short.x\" now"),
            "run omp join \"<redacted>\" now"
        );
        assert_eq!(redact("omp join abc then"), "omp join <redacted> then");
        assert_hidden(&format!("omp join '{ROOM}.{KEY}'"));
    }

    #[test]
    fn ordinary_text_is_untouched() {
        for text in [
            "C:\\work\\omp-desktop\\bridge\\omp-desktop-bridge.ts",
            "github-copilot/gpt-5-mini · thinking off",
            "my.omp.sh relay connected, 2 participants",
            "file:///C:/x/y.txt",
        ] {
            assert_eq!(redact(text), text);
        }
    }
}
