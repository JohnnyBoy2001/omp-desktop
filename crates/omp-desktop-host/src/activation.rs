//! Second-process entry points: toast protocol activation, `--open` forwarding, and `--quit`.

use std::path::{Component, Path, PathBuf, Prefix};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message;

use crate::config::{EXIT_BUSY, EXIT_NOT_SAVED, Exit, IfBusy, Paths, default_data_dir};
use crate::hub::percent_decode;
use crate::integration::PROTOCOL;
use crate::restore::RestoreAck;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Activation {
    pub instance_id: Option<String>,
    /// Test hosts embed their host.json path; production toasts omit it.
    pub host_file: Option<PathBuf>,
}

/// Parse `omp-desktop-host:open?instanceId=<id>[&hostFile=<path>]`. A `hostFile` that fails
/// `local_host_file` fails the whole URI rather than falling back to the real host, which would
/// open a test host's session id (e.g. `pty:3`) there.
pub fn parse_uri(uri: &str) -> Result<Activation> {
    let rest = uri
        .strip_prefix(PROTOCOL)
        .and_then(|r| r.strip_prefix(':'))
        .context("not an omp-desktop-host URI")?;
    let rest = rest.trim_start_matches('/');
    let (action, query) = rest.split_once('?').unwrap_or((rest, ""));
    if action.trim_end_matches('/') != "open" {
        bail!("unsupported activation action");
    }
    let mut out = Activation {
        instance_id: None,
        host_file: None,
    };
    for pair in query.split('&').filter(|p| !p.is_empty()) {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        let v = percent_decode(v);
        match k {
            "instanceId" if !v.is_empty() && v.len() <= 128 => out.instance_id = Some(v),
            "hostFile" if local_host_file(Path::new(&v)) => {
                out.host_file = Some(PathBuf::from(v));
            }
            "hostFile" => bail!("hostFile is not a local <drive>:\\…\\host.json path"),
            _ => {}
        }
    }
    Ok(out)
}

/// A `hostFile` an activation URI may name: `<drive>:\…\host.json` (file name case-insensitive)
/// made of plain components. Any page or app can open an `omp-desktop-host:` URI, so everything
/// else is rejected: UNC (`\\server\share\…`, `//server/share/…`), device and verbatim paths
/// (`\\.\…`, `\\?\…`), rooted or drive-relative paths (`\x`, `C:x`), `..`, and `:` inside a
/// component (alternate data streams). The handler therefore reads at most a local file named
/// host.json and never authenticates to a server the URI chose. `/` separators are accepted: after
/// a drive root Windows treats them like `\`, and a leading `//` parses as UNC.
fn local_host_file(path: &Path) -> bool {
    let mut parts = path.components();
    let Some(Component::Prefix(drive)) = parts.next() else {
        return false;
    };
    if !matches!(drive.kind(), Prefix::Disk(_)) || parts.next() != Some(Component::RootDir) {
        return false;
    }
    let mut name = None;
    for part in parts {
        match part {
            Component::Normal(n) if !n.as_encoded_bytes().contains(&b':') => name = Some(n),
            _ => return false,
        }
    }
    name.is_some_and(|n| n.eq_ignore_ascii_case("host.json"))
}

/// The parts of a running host's `host.json` a second process needs.
struct HostInfo {
    pid: u32,
    port: u64,
    token: String,
}

fn read_host_info(host_file: &Path) -> Result<HostInfo> {
    let raw = std::fs::read(host_file).context("host.json not readable")?;
    let info: Value = serde_json::from_slice(&raw).context("host.json malformed")?;
    let pid = info
        .get("pid")
        .and_then(Value::as_u64)
        .and_then(|p| u32::try_from(p).ok())
        .context("host.json lacks pid")?;
    let port = info
        .get("port")
        .and_then(Value::as_u64)
        .context("host.json lacks port")?;
    let token = info
        .get("token")
        .and_then(Value::as_str)
        .context("host.json lacks token")?
        .to_owned();
    Ok(HostInfo { pid, port, token })
}

type HostSocket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn connect(info: &HostInfo) -> Result<HostSocket> {
    // `client=activation`: the host must not count this short-lived connection as a GUI.
    let url = format!(
        "ws://127.0.0.1:{}/v1?token={}&client=activation",
        info.port, info.token
    );
    let (ws, _) = tokio::time::timeout(
        Duration::from_secs(3),
        tokio_tungstenite::connect_async(url.as_str()),
    )
    .await
    .context("host connect timed out")?
    .context("host connect failed")?;
    Ok(ws)
}

/// Reply deadline of an internal request.
const REPLY_TIMEOUT: Duration = Duration::from_secs(3);
/// `host.quit` may first write the restore manifest and MiBs of scrollback.
const QUIT_REPLY_TIMEOUT: Duration = Duration::from_secs(15);

/// One internal request; returns the reply's `r`. Fails unless the host answers `ok`.
async fn call(ws: &mut HostSocket, method: &str, params: Value) -> Result<Value> {
    let req = json!({"t": "req", "id": 1, "m": method, "p": params});
    ws.send(Message::text(req.to_string())).await?;
    let deadline = if method == "host.quit" {
        QUIT_REPLY_TIMEOUT
    } else {
        REPLY_TIMEOUT
    };
    let reply = tokio::time::timeout(deadline, async {
        while let Some(msg) = ws.next().await {
            if let Message::Text(t) = msg? {
                let v: Value = serde_json::from_str(t.as_str())?;
                if v.get("t").and_then(Value::as_str) == Some("res") {
                    return Ok::<Value, anyhow::Error>(v);
                }
            }
        }
        bail!("host closed the connection")
    })
    .await
    .context("host did not answer")??;
    let _ = ws.close(None).await;
    if reply.get("ok").and_then(Value::as_bool) != Some(true) {
        bail!("host refused {method}");
    }
    Ok(reply.get("r").cloned().unwrap_or(Value::Null))
}

/// Ask the running host (per `host_file`) to open `instance_id` (or just show the GUI).
pub async fn forward(host_file: &Path, instance_id: Option<&str>) -> Result<()> {
    let info = read_host_info(host_file)?;
    let mut ws = connect(&info).await?;
    call(&mut ws, "host.activate", json!({"instanceId": instance_id}))
        .await
        .map(drop)
}

/// `host.info` of the host `host_file` names: (host.json pid, reply). An activation client, so
/// the host does not count it in `guiConnects`.
pub async fn host_info(host_file: &Path) -> Result<(u32, Value)> {
    let info = read_host_info(host_file)?;
    let mut ws = connect(&info).await?;
    let reply = call(&mut ws, "host.info", json!({})).await?;
    Ok((info.pid, reply))
}

/// How long `--quit` waits for the host process to exit (PTY teardown, WebSocket drain, runtime).
const QUIT_TIMEOUT: Duration = Duration::from_secs(10);
/// `--wait-idle` poll period, and how often an unchanged busy list is printed again.
const IDLE_POLL: Duration = Duration::from_secs(1);
const IDLE_REPRINT: Duration = Duration::from_secs(10);

/// `--quit` flags.
#[derive(Debug, Clone, Copy, Default)]
pub struct QuitOptions {
    /// `--restore`: the host saves its sessions for the next start.
    pub restore: bool,
    /// `--detach`: detach from `omp-pty-holder-v1` and leave live PTYs running (upgrade path).
    pub detach: bool,
    /// `--wait-idle`: zero = no wait.
    pub wait_idle: Duration,
    pub if_busy: IfBusy,
}

#[derive(Debug, PartialEq, Eq)]
pub enum QuitOutcome {
    /// No host was listening for this data dir (absent or stale host.json).
    NotRunning,
    /// The host accepted `host.quit` and its process has exited.
    Stopped { pid: u32, restore: RestoreReply },
    /// `--if-busy abort`: these sessions were still busy after the wait; nothing was stopped.
    Busy(Vec<String>),
    /// `--restore`: the host could not save its sessions (this error) and kept running.
    NotSaved(String),
}

/// What a host that stopped answered to `restore: true`.
#[derive(Debug, PartialEq, Eq)]
pub enum RestoreReply {
    /// Plain `--quit`.
    NotRequested,
    /// The host ignored `restore` (it predates the feature; its reply was `null`).
    Unsupported,
    Saved {
        omp: usize,
        shells: usize,
    },
    /// Host detached from `omp-pty-holder-v1`; live PTYs survived with no restore needed.
    Detached,
}

/// Display name of a `sessions.list` row: its name, else its cwd's last component.
fn row_name(row: &Value) -> String {
    let name = row
        .get("name")
        .and_then(Value::as_str)
        .filter(|n| !n.trim().is_empty())
        .map_or_else(
            || {
                let cwd = row.get("cwd").and_then(Value::as_str).unwrap_or_default();
                Path::new(cwd)
                    .file_name()
                    .map_or_else(|| cwd.to_owned(), |f| f.to_string_lossy().into_owned())
            },
            str::to_owned,
        );
    name.replace(char::is_control, " ")
}

/// Host-owned omp rows (`ptyId` set) of a `sessions.list` reply: (busy or waiting for input,
/// busy state unknown). Unknown rows are reported but not waited on.
fn busy_rows(live: &[Value]) -> (Vec<String>, Vec<String>) {
    let mut busy = Vec::new();
    let mut unknown = Vec::new();
    for row in live
        .iter()
        .filter(|r| r.get("ptyId").is_some_and(|id| !id.is_null()))
    {
        let is_busy = row.get("busy").and_then(Value::as_bool);
        let input = row.get("inputRequired").and_then(Value::as_bool) == Some(true);
        if is_busy == Some(true) || input {
            busy.push(row_name(row));
        } else if is_busy.is_none() {
            unknown.push(row_name(row));
        }
    }
    (busy, unknown)
}

fn waiting_line(busy: &[String], elapsed: Duration, limit: Duration) -> String {
    format!(
        "waiting for {} busy session(s) ({} s / {} s): {}",
        busy.len(),
        elapsed.as_secs(),
        limit.as_secs(),
        busy.join(", ")
    )
}

async fn list_sessions(info: &HostInfo) -> Result<Vec<Value>> {
    let mut ws = connect(info).await?;
    let reply = call(&mut ws, "sessions.list", json!({})).await?;
    Ok(reply
        .get("live")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default())
}

/// Poll `sessions.list` (a fresh connection each time) until no host-owned session is busy or
/// `limit` passes. Returns how long it waited and the sessions still busy (empty = idle), or
/// `None` once the host stops answering (the quit attempt that follows finds out why).
async fn wait_idle(info: &HostInfo, limit: Duration) -> Option<(Duration, Vec<String>)> {
    let start = Instant::now();
    let mut printed: Option<(Vec<String>, Instant)> = None;
    let mut unknown_printed = false;
    loop {
        let live = list_sessions(info).await.ok()?;
        let (busy, unknown) = busy_rows(&live);
        if !unknown.is_empty() && !unknown_printed {
            println!("busy state unknown, not waited on: {}", unknown.join(", "));
            unknown_printed = true;
        }
        let elapsed = start.elapsed();
        if busy.is_empty() || elapsed >= limit {
            return Some((elapsed, busy));
        }
        let due = printed
            .as_ref()
            .is_none_or(|(names, at)| *names != busy || at.elapsed() >= IDLE_REPRINT);
        if due {
            println!("{}", waiting_line(&busy, elapsed, limit));
            printed = Some((busy, Instant::now()));
        }
        tokio::time::sleep(IDLE_POLL.min(limit - elapsed)).await;
    }
}

/// `--quit`: optionally wait for busy sessions, then stop the host serving `host_file` like tray
/// Quit (connected GUIs get `ui.quit`), optionally saving its sessions first (a host that cannot
/// save them keeps running), and wait for its process to exit so an installer can replace or
/// remove its files.
pub fn run_quit(host_file: &Path, opts: &QuitOptions) -> Result<QuitOutcome> {
    let Ok(info) = read_host_info(host_file) else {
        return Ok(QuitOutcome::NotRunning);
    };
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let reply = rt.block_on(async {
        if opts.detach {
            // If the running host is backed by a compatible v1 holder, detach immediately without
            // waiting for busy turns or saving a restore snapshot.
            if let Ok(mut ws) = connect(&info).await {
                let has_v1_holder = call(&mut ws, "host.info", json!({}))
                    .await
                    .ok()
                    .and_then(|v| v.get("holderProtocol").and_then(Value::as_u64))
                    == Some(u64::from(omp_pty_holder::PROTOCOL_VERSION));
                if has_v1_holder {
                    let Ok(mut ws) = connect(&info).await else {
                        return Ok(Ok(None));
                    };
                    return call(&mut ws, "host.quit", json!({"detach": true}))
                        .await
                        .map(|r| Ok(Some(r)));
                }
            } else {
                return Ok(Ok(None));
            }
        }
        let mut idle = None;
        // `--if-busy abort` without a wait still checks once: it aborts if sessions are busy now.
        let check = !opts.wait_idle.is_zero() || opts.if_busy == IfBusy::Abort;
        if check && let Some((waited, busy)) = wait_idle(&info, opts.wait_idle).await {
            if !busy.is_empty() && opts.if_busy == IfBusy::Abort {
                return Ok(Err(busy));
            }
            idle = Some(json!({
                "waitedMs": u64::try_from(waited.as_millis()).unwrap_or(u64::MAX),
                "timedOut": !busy.is_empty(),
            }));
        }
        // A live host always listens: a refused connection means host.json is stale.
        let Ok(mut ws) = connect(&info).await else {
            return Ok(Ok(None));
        };
        let params = if opts.restore {
            json!({"restore": true, "idle": idle})
        } else {
            json!({})
        };
        call(&mut ws, "host.quit", params)
            .await
            .map(|r| Ok(Some(r)))
    })?;
    let reply = match reply {
        Err(busy) => return Ok(QuitOutcome::Busy(busy)),
        Ok(None) => return Ok(QuitOutcome::NotRunning),
        Ok(Some(reply)) => reply,
    };
    let restore = if reply.get("detached").and_then(Value::as_bool) == Some(true) {
        RestoreReply::Detached
    } else {
        match restore_reply(opts.restore, &reply) {
            Ok(restore) => restore,
            // The host did not quit: nothing to wait for.
            Err(error) => return Ok(QuitOutcome::NotSaved(error)),
        }
    };
    if !crate::win::wait_process_exit(info.pid, QUIT_TIMEOUT) {
        bail!(
            "host pid {} accepted quit but is still running after {} s",
            info.pid,
            QUIT_TIMEOUT.as_secs()
        );
    }
    Ok(QuitOutcome::Stopped {
        pid: info.pid,
        restore,
    })
}

/// The host's answer to `restore`; `Err(error)`: the save failed and the host did not quit.
fn restore_reply(requested: bool, reply: &Value) -> Result<RestoreReply, String> {
    if !requested {
        return Ok(RestoreReply::NotRequested);
    }
    let ack = reply
        .get("restore")
        .and_then(|ack| serde_json::from_value::<RestoreAck>(ack.clone()).ok());
    match ack {
        None => Ok(RestoreReply::Unsupported),
        Some(RestoreAck {
            saved: true,
            omp,
            shells,
            ..
        }) => Ok(RestoreReply::Saved { omp, shells }),
        Some(ack) => Err(ack.error.unwrap_or_else(|| "unknown error".into())),
    }
}

/// Exit code and output line of `--quit`.
pub fn quit_exit(result: Result<QuitOutcome>, opts: &QuitOptions) -> Exit {
    match result {
        Ok(QuitOutcome::NotRunning) => Exit::ok("no host running"),
        Ok(QuitOutcome::Stopped { pid, restore }) => {
            let suffix = match restore {
                RestoreReply::NotRequested => String::new(),
                RestoreReply::Unsupported => {
                    "; running host predates restore, sessions not saved".into()
                }
                RestoreReply::Saved { omp, shells } => {
                    format!("; restore saved: {omp} sessions, {shells} terminals")
                }
                RestoreReply::Detached => {
                    "; detached from omp-pty-holder-v1, live PTYs preserved".into()
                }
            };
            Exit::ok(format!("host stopped (pid {pid}){suffix}"))
        }
        Ok(QuitOutcome::NotSaved(error)) => Exit {
            code: EXIT_NOT_SAVED,
            text: format!("restore NOT saved: {error}; host left running"),
            stderr: false,
        },
        Ok(QuitOutcome::Busy(names)) => Exit {
            code: EXIT_BUSY,
            text: format!(
                "still busy after {} s: {}; host left running",
                opts.wait_idle.as_secs(),
                names.join(", ")
            ),
            stderr: false,
        },
        Err(err) => Exit {
            code: 1,
            text: format!("omp-desktop-host --quit: {err:#}"),
            stderr: true,
        },
    }
}

/// `--activate <uri>`: runs in a short-lived second process launched by the protocol handler.
pub fn run_activate(uri: &str, paths: &Paths) -> Result<()> {
    let act = parse_uri(uri)?;
    // The clicked toast granted this process foreground rights; pass them on to the GUI.
    let fg_granted = crate::win::allow_any_foreground();
    let host_file = match &act.host_file {
        Some(f) => f.clone(),
        None if paths.test_mode => paths.host_file.clone(),
        None => default_data_dir()?.join("host.json"),
    };
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    match rt.block_on(forward(&host_file, act.instance_id.as_deref())) {
        Ok(()) => {
            tracing::info!(
                instance_id = act.instance_id.as_deref().unwrap_or(""),
                fg_granted,
                "activation forwarded to running host"
            );
            Ok(())
        }
        Err(err) => {
            // No running host: open the GUI directly; it starts the host itself.
            tracing::info!(
                %err,
                instance_id = act.instance_id.as_deref().unwrap_or(""),
                fg_granted,
                "no running host; launching GUI directly"
            );
            launch_gui_without_host(act.instance_id.as_deref())
        }
    }
}

fn launch_gui_without_host(instance_id: Option<&str>) -> Result<()> {
    let settings = crate::settings::Settings::load(default_data_dir()?.join("settings.json"));
    let gui = settings
        .path("guiPath")
        .filter(|p| p.is_file())
        .or_else(|| {
            crate::config::exe_dir()
                .map(|d| d.join("omp-desktop.exe"))
                .filter(|p| p.is_file())
        })
        .context("OMP Desktop GUI executable not found")?;
    let args: Vec<&str> = instance_id
        .map(|id| vec!["--open-session", id])
        .unwrap_or_default();
    crate::win::spawn_detached(&gui, &args)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_activation_uris() {
        let a = parse_uri("omp-desktop-host:open?instanceId=0123abcd4567ef89").unwrap();
        assert_eq!(a.instance_id.as_deref(), Some("0123abcd4567ef89"));
        assert_eq!(a.host_file, None);
        let b =
            parse_uri("omp-desktop-host:open?instanceId=pty%3A3&hostFile=C%3A%5Ctmp%5Chost.json")
                .unwrap();
        assert_eq!(b.instance_id.as_deref(), Some("pty:3"));
        assert_eq!(b.host_file, Some(PathBuf::from(r"C:\tmp\host.json")));
        // Browsers may normalize to `scheme://open/?…`.
        assert!(parse_uri("omp-desktop-host://open/?instanceId=x").is_ok());
        assert!(parse_uri("omp-desktop-host:delete?x=1").is_err());
        assert!(parse_uri("http://open?instanceId=x").is_err());
    }

    /// The URI a test host's toast carries (`hub.rs` percent-encodes its absolute host file).
    fn with_host_file(path: &str) -> Result<Activation> {
        parse_uri(&format!(
            "omp-desktop-host:open?instanceId=pty%3A3&hostFile={}",
            crate::hub::percent_encode(path)
        ))
    }

    #[test]
    fn host_file_must_be_a_local_host_json() {
        for ok in [
            r"C:\tmp\host.json",
            r"c:\j\omp-desktop\.spike-tmp\t\HOST.JSON",
            "c:/tmp/Host.Json",
        ] {
            let a = with_host_file(ok).unwrap();
            assert_eq!(a.host_file, Some(PathBuf::from(ok)), "{ok}");
        }
        for bad in [
            r"\\server\share\host.json",
            "//server/share/host.json",
            r"\\?\C:\x\host.json",
            r"\\?\UNC\server\share\host.json",
            r"\\.\pipe\host.json",
            r"\\.\C:\x\host.json",
            r"tmp\host.json",
            "host.json",
            r"\tmp\host.json",
            "C:host.json",
            r"C:\tmp\..\host.json",
            "C:/tmp/../host.json",
            r"C:\tmp\evil.json",
            r"C:\tmp\evil.exe",
            r"C:\tmp\host.json:x",
            r"C:\",
            "",
        ] {
            assert!(with_host_file(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn quit_without_a_live_host_is_not_running() {
        let dir = std::env::temp_dir().join(format!("omp-host-quit-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let host_file = dir.join("host.json");
        let plain = QuitOptions::default();
        assert_eq!(
            run_quit(&host_file, &plain).unwrap(),
            QuitOutcome::NotRunning
        );
        // Stale host.json (crashed host): nothing listens on its port any more.
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let stale = json!({"v": 1, "pid": std::process::id(), "port": port, "token": "t"});
        std::fs::write(&host_file, stale.to_string()).unwrap();
        assert_eq!(
            run_quit(&host_file, &plain).unwrap(),
            QuitOutcome::NotRunning
        );
        // A failed idle poll ends the wait at once and falls through to the quit attempt.
        let waiting = QuitOptions {
            restore: true,
            detach: false,
            wait_idle: Duration::from_secs(30),
            if_busy: IfBusy::Abort,
        };
        let start = Instant::now();
        let outcome = run_quit(&host_file, &waiting);
        assert!(start.elapsed() < Duration::from_secs(10));
        assert_eq!(outcome.unwrap(), QuitOutcome::NotRunning);
        let exit = quit_exit(run_quit(&host_file, &waiting), &waiting);
        assert_eq!((exit.code, exit.text.as_str()), (0, "no host running"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn busy_rows_are_host_owned_busy_or_asking() {
        let live = [
            json!({"ptyId": 3, "busy": true, "inputRequired": false, "name": "Fix tests", "cwd": r"C:\j\a"}),
            json!({"ptyId": 4, "busy": false, "inputRequired": true, "name": null, "cwd": r"C:\j\asking"}),
            json!({"ptyId": 5, "busy": false, "inputRequired": false, "name": "idle", "cwd": r"C:\j\c"}),
            json!({"ptyId": 6, "busy": null, "inputRequired": false, "name": "  ", "cwd": r"C:\j\unknown"}),
            // Not host-owned: never waited on, whatever its state.
            json!({"ptyId": null, "busy": true, "inputRequired": true, "name": "external", "cwd": r"C:\x"}),
            json!({"busy": true, "name": "no pty field", "cwd": r"C:\y"}),
            json!({"ptyId": 7, "busy": true, "name": "line\nbreak", "cwd": r"C:\z"}),
        ];
        let (busy, unknown) = busy_rows(&live);
        assert_eq!(busy, ["Fix tests", "asking", "line break"]);
        assert_eq!(unknown, ["unknown"]);
        assert_eq!(
            waiting_line(
                &busy[..2],
                Duration::from_millis(4900),
                Duration::from_secs(60)
            ),
            "waiting for 2 busy session(s) (4 s / 60 s): Fix tests, asking"
        );
    }

    #[test]
    fn quit_exit_codes_and_lines() {
        let opts = QuitOptions {
            restore: true,
            detach: false,
            wait_idle: Duration::from_secs(60),
            if_busy: IfBusy::Abort,
        };
        let line = |outcome| {
            let exit = quit_exit(Ok(outcome), &opts);
            assert!(!exit.stderr);
            (exit.code, exit.text)
        };
        assert_eq!(line(QuitOutcome::NotRunning), (0, "no host running".into()));
        assert_eq!(
            line(QuitOutcome::Stopped {
                pid: 42,
                restore: RestoreReply::NotRequested
            }),
            (0, "host stopped (pid 42)".into())
        );
        assert_eq!(
            line(QuitOutcome::Stopped {
                pid: 42,
                restore: RestoreReply::Saved { omp: 2, shells: 3 }
            }),
            (
                0,
                "host stopped (pid 42); restore saved: 2 sessions, 3 terminals".into()
            )
        );
        assert_eq!(
            line(QuitOutcome::NotSaved("disk full".into())),
            (
                EXIT_NOT_SAVED,
                "restore NOT saved: disk full; host left running".into()
            )
        );
        assert_eq!(EXIT_NOT_SAVED, 4);
        assert_eq!(
            line(QuitOutcome::Stopped {
                pid: 42,
                restore: RestoreReply::Unsupported
            }),
            (
                0,
                "host stopped (pid 42); running host predates restore, sessions not saved".into()
            )
        );
        assert_eq!(
            line(QuitOutcome::Busy(vec!["a".into(), "b".into()])),
            (
                EXIT_BUSY,
                "still busy after 60 s: a, b; host left running".into()
            )
        );
        assert_eq!(EXIT_BUSY, 3);
        let failed = quit_exit(Err(anyhow::anyhow!("boom")), &opts);
        assert_eq!(failed.code, 1);
        assert!(failed.stderr);
        assert_eq!(failed.text, "omp-desktop-host --quit: boom");
    }

    #[test]
    fn restore_reply_shapes() {
        let ack = json!({"restore": {"saved": true, "omp": 1, "shells": 0, "error": null}});
        assert_eq!(restore_reply(false, &ack), Ok(RestoreReply::NotRequested));
        assert_eq!(
            restore_reply(true, &ack),
            Ok(RestoreReply::Saved { omp: 1, shells: 0 })
        );
        // A pre-restore host ignores the params and answers `null`.
        assert_eq!(
            restore_reply(true, &Value::Null),
            Ok(RestoreReply::Unsupported)
        );
        // A failed save: the host did not quit.
        let failed =
            json!({"restore": {"saved": false, "omp": 0, "shells": 0, "error": "disk full"}});
        assert_eq!(restore_reply(true, &failed), Err("disk full".into()));
        let unexplained =
            json!({"restore": {"saved": false, "omp": 0, "shells": 0, "error": null}});
        assert_eq!(
            restore_reply(true, &unexplained),
            Err("unknown error".into())
        );
    }

    type Log = std::sync::Arc<parking_lot::Mutex<Vec<(String, Value)>>>;

    /// A fake host WebSocket endpoint answering every request with `reply(method, params)`.
    /// Returns its host.json (in a fresh temp dir) and the request log.
    fn mock_host(tag: &str, pid: u32, reply: fn(&str, &Value) -> Value) -> (PathBuf, Log) {
        let dir = std::env::temp_dir().join(format!("omp-host-mock-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let log = Log::default();
        let seen = log.clone();
        std::thread::spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            rt.block_on(async move {
                let listener = tokio::net::TcpListener::from_std(listener).unwrap();
                while let Ok((stream, _)) = listener.accept().await {
                    let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await else {
                        continue;
                    };
                    while let Some(Ok(Message::Text(text))) = ws.next().await {
                        let req: Value = serde_json::from_str(text.as_str()).unwrap();
                        let method = req["m"].as_str().unwrap_or_default().to_owned();
                        let r = reply(&method, &req["p"]);
                        seen.lock().push((method, req["p"].clone()));
                        let res = json!({"t": "res", "id": req["id"], "ok": true, "r": r});
                        if ws.send(Message::text(res.to_string())).await.is_err() {
                            break;
                        }
                    }
                }
            });
        });
        let host_file = dir.join("host.json");
        let info = json!({"v": 1, "pid": pid, "port": port, "token": "t"});
        std::fs::write(&host_file, info.to_string()).unwrap();
        (host_file, log)
    }

    fn methods(log: &Log) -> Vec<String> {
        log.lock().iter().map(|(m, _)| m.clone()).collect()
    }

    /// Pid of a process that has exited (the "host" the quit then waits for).
    fn exited_pid() -> u32 {
        let mut child = std::process::Command::new("cmd.exe")
            .args(["/c", "exit"])
            .spawn()
            .unwrap();
        child.wait().unwrap();
        child.id()
    }

    #[test]
    fn busy_sessions_abort_the_quit_with_nothing_sent() {
        let (host_file, log) = mock_host("busy", std::process::id(), |method, _| match method {
            "sessions.list" => json!({"live": [
                {"ptyId": 3, "busy": true, "inputRequired": false, "name": "Fix tests", "cwd": r"C:\j\a"},
                {"ptyId": null, "busy": true, "inputRequired": false, "name": "external", "cwd": r"C:\j\b"},
            ]}),
            _ => Value::Null,
        });
        let opts = QuitOptions {
            restore: true,
            detach: false,
            wait_idle: Duration::from_secs(2),
            if_busy: IfBusy::Abort,
        };
        let start = Instant::now();
        let outcome = run_quit(&host_file, &opts).unwrap();
        assert!(start.elapsed() >= Duration::from_secs(2));
        assert_eq!(outcome, QuitOutcome::Busy(vec!["Fix tests".into()]));
        let calls = methods(&log);
        assert!(calls.len() >= 2, "{calls:?}");
        assert!(calls.iter().all(|m| m == "sessions.list"), "{calls:?}");
        assert_eq!(quit_exit(Ok(outcome), &opts).code, EXIT_BUSY);
        let _ = std::fs::remove_dir_all(host_file.parent().unwrap());
    }

    #[test]
    fn restore_quit_sends_the_idle_wait_and_reports_the_ack() {
        let (host_file, log) = mock_host("restore", exited_pid(), |method, _| match method {
            "sessions.list" => json!({"live": [
                {"ptyId": 3, "busy": false, "inputRequired": false, "name": "idle", "cwd": r"C:\j\a"},
            ]}),
            "host.quit" => {
                json!({"restore": {"saved": true, "omp": 1, "shells": 2, "error": null}})
            }
            _ => Value::Null,
        });
        let opts = QuitOptions {
            restore: true,
            detach: false,
            wait_idle: Duration::from_secs(30),
            if_busy: IfBusy::Abort,
        };
        let QuitOutcome::Stopped { restore, .. } = run_quit(&host_file, &opts).unwrap() else {
            panic!("not stopped");
        };
        assert_eq!(restore, RestoreReply::Saved { omp: 1, shells: 2 });
        assert_eq!(methods(&log), ["sessions.list", "host.quit"]);
        let params = log.lock()[1].1.clone();
        assert_eq!(params["restore"], true);
        assert_eq!(params["idle"]["timedOut"], false);
        assert!(params["idle"]["waitedMs"].as_u64().unwrap() < 30_000);
        let _ = std::fs::remove_dir_all(host_file.parent().unwrap());
    }

    #[test]
    fn plain_quit_and_a_pre_restore_host() {
        // An old host ignores the params and answers `null`.
        let (host_file, log) = mock_host("old", exited_pid(), |_, _| Value::Null);
        let plain = run_quit(&host_file, &QuitOptions::default()).unwrap();
        assert!(matches!(
            plain,
            QuitOutcome::Stopped {
                restore: RestoreReply::NotRequested,
                ..
            }
        ));
        let restore = QuitOptions {
            restore: true,
            ..QuitOptions::default()
        };
        let old = run_quit(&host_file, &restore).unwrap();
        assert!(matches!(
            old,
            QuitOutcome::Stopped {
                restore: RestoreReply::Unsupported,
                ..
            }
        ));
        let calls = log.lock().clone();
        assert_eq!(calls.len(), 2, "no idle poll without --wait-idle");
        assert_eq!(calls[0], ("host.quit".to_owned(), json!({})));
        assert_eq!(
            calls[1],
            (
                "host.quit".to_owned(),
                json!({"restore": true, "idle": null})
            )
        );
        let _ = std::fs::remove_dir_all(host_file.parent().unwrap());
    }

    #[test]
    fn abort_without_a_wait_checks_once() {
        // Busy now: abort after exactly one check, with nothing sent.
        let (host_file, log) = mock_host(
            "busy-now",
            std::process::id(),
            |method, _| match method {
                "sessions.list" => json!({"live": [
                    {"ptyId": 3, "busy": false, "inputRequired": true, "name": "asking", "cwd": r"C:\j\a"},
                ]}),
                _ => Value::Null,
            },
        );
        let opts = QuitOptions {
            restore: true,
            detach: false,
            wait_idle: Duration::ZERO,
            if_busy: IfBusy::Abort,
        };
        let outcome = run_quit(&host_file, &opts).unwrap();
        assert_eq!(outcome, QuitOutcome::Busy(vec!["asking".into()]));
        assert_eq!(methods(&log), ["sessions.list"]);
        let exit = quit_exit(Ok(outcome), &opts);
        assert_eq!(
            (exit.code, exit.text.as_str()),
            (EXIT_BUSY, "still busy after 0 s: asking; host left running")
        );
        let _ = std::fs::remove_dir_all(host_file.parent().unwrap());

        // Idle now: one check, then the quit.
        let (host_file, log) = mock_host("idle-now", exited_pid(), |method, _| match method {
            "sessions.list" => json!({"live": [
                {"ptyId": 3, "busy": false, "inputRequired": false, "name": "idle", "cwd": r"C:\j\a"},
            ]}),
            "host.quit" => {
                json!({"restore": {"saved": true, "omp": 1, "shells": 0, "error": null}})
            }
            _ => Value::Null,
        });
        let outcome = run_quit(&host_file, &opts).unwrap();
        assert!(
            matches!(
                outcome,
                QuitOutcome::Stopped {
                    restore: RestoreReply::Saved { omp: 1, shells: 0 },
                    ..
                }
            ),
            "{outcome:?}"
        );
        assert_eq!(methods(&log), ["sessions.list", "host.quit"]);
        assert_eq!(log.lock()[1].1["idle"]["timedOut"], false);
        let _ = std::fs::remove_dir_all(host_file.parent().unwrap());
    }

    #[test]
    fn a_failed_save_leaves_the_host_running() {
        // The mock "host" is this live process: waiting for it to exit would time out.
        let (host_file, log) =
            mock_host("not-saved", std::process::id(), |method, _| match method {
                "host.quit" => json!({"restore": {
                    "saved": false, "omp": 0, "shells": 0, "error": r"remove C:\x\restore: denied",
                }}),
                _ => Value::Null,
            });
        let opts = QuitOptions {
            restore: true,
            ..QuitOptions::default()
        };
        let start = Instant::now();
        let outcome = run_quit(&host_file, &opts).unwrap();
        assert!(
            start.elapsed() < QUIT_TIMEOUT,
            "waited for the host to exit"
        );
        assert_eq!(
            outcome,
            QuitOutcome::NotSaved(r"remove C:\x\restore: denied".into())
        );
        assert_eq!(methods(&log), ["host.quit"]);
        let exit = quit_exit(Ok(outcome), &opts);
        assert!(!exit.stderr);
        assert_eq!(
            (exit.code, exit.text.as_str()),
            (
                EXIT_NOT_SAVED,
                r"restore NOT saved: remove C:\x\restore: denied; host left running"
            )
        );
        let _ = std::fs::remove_dir_all(host_file.parent().unwrap());
    }
}
