//! Second-process entry points: toast protocol activation, `--open` forwarding, and `--quit`.

use std::path::{Component, Path, PathBuf, Prefix};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message;

use crate::config::{Paths, default_data_dir};
use crate::hub::percent_decode;
use crate::integration::PROTOCOL;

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

/// One internal request; fails unless the host answers `ok`.
async fn call(ws: &mut HostSocket, method: &str, params: Value) -> Result<()> {
    let req = json!({"t": "req", "id": 1, "m": method, "p": params});
    ws.send(Message::text(req.to_string())).await?;
    let reply = tokio::time::timeout(Duration::from_secs(3), async {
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
    Ok(())
}

/// Ask the running host (per `host_file`) to open `instance_id` (or just show the GUI).
pub async fn forward(host_file: &Path, instance_id: Option<&str>) -> Result<()> {
    let info = read_host_info(host_file)?;
    let mut ws = connect(&info).await?;
    call(&mut ws, "host.activate", json!({"instanceId": instance_id})).await
}

/// How long `--quit` waits for the host process to exit (PTY teardown, WebSocket drain, runtime).
const QUIT_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, PartialEq, Eq)]
pub enum QuitOutcome {
    /// No host was listening for this data dir (absent or stale host.json).
    NotRunning,
    /// The host accepted `host.quit` and its process has exited.
    Stopped(u32),
}

/// `--quit`: stop the host serving `host_file` like tray Quit (connected GUIs get `ui.quit`), then
/// wait for its process to exit so an installer can replace or remove its files.
pub fn run_quit(host_file: &Path) -> Result<QuitOutcome> {
    let Ok(info) = read_host_info(host_file) else {
        return Ok(QuitOutcome::NotRunning);
    };
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let accepted = rt.block_on(async {
        // A live host always listens: a refused connection means host.json is stale.
        let Ok(mut ws) = connect(&info).await else {
            return Ok(false);
        };
        call(&mut ws, "host.quit", json!({})).await.map(|()| true)
    })?;
    if !accepted {
        return Ok(QuitOutcome::NotRunning);
    }
    if !crate::win::wait_process_exit(info.pid, QUIT_TIMEOUT) {
        bail!(
            "host pid {} accepted quit but is still running after {} s",
            info.pid,
            QUIT_TIMEOUT.as_secs()
        );
    }
    Ok(QuitOutcome::Stopped(info.pid))
}

/// `--activate <uri>`: runs in a short-lived second process launched by the protocol handler.
pub fn run_activate(uri: &str, paths: &Paths) -> Result<()> {
    let act = parse_uri(uri)?;
    // The clicked toast granted this process foreground rights; pass them on to the GUI.
    crate::win::allow_any_foreground();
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
            tracing::info!("activation forwarded to running host");
            Ok(())
        }
        Err(err) => {
            // No running host: open the GUI directly; it starts the host itself.
            tracing::info!(%err, "no running host; launching GUI directly");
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
        assert_eq!(run_quit(&host_file).unwrap(), QuitOutcome::NotRunning);
        // Stale host.json (crashed host): nothing listens on its port any more.
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let stale = json!({"v": 1, "pid": std::process::id(), "port": port, "token": "t"});
        std::fs::write(&host_file, stale.to_string()).unwrap();
        assert_eq!(run_quit(&host_file).unwrap(), QuitOutcome::NotRunning);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
