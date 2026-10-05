//! Second-process entry points: toast protocol activation and `--open` forwarding.

use std::path::PathBuf;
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

/// Parse `omp-desktop-host:open?instanceId=<id>[&hostFile=<path>]`.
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
            "hostFile" if v.to_ascii_lowercase().ends_with(".json") => {
                out.host_file = Some(PathBuf::from(v));
            }
            _ => {}
        }
    }
    Ok(out)
}

/// Ask the running host (per `host_file`) to open `instance_id` (or just show the GUI).
pub async fn forward(host_file: &std::path::Path, instance_id: Option<&str>) -> Result<()> {
    let raw = std::fs::read(host_file).context("host.json not readable")?;
    let info: Value = serde_json::from_slice(&raw).context("host.json malformed")?;
    let port = info
        .get("port")
        .and_then(Value::as_u64)
        .context("host.json lacks port")?;
    let token = info
        .get("token")
        .and_then(Value::as_str)
        .context("host.json lacks token")?;
    // `client=activation`: the host must not count this short-lived connection as a GUI.
    let url = format!("ws://127.0.0.1:{port}/v1?token={token}&client=activation");
    let (mut ws, _) = tokio::time::timeout(
        Duration::from_secs(3),
        tokio_tungstenite::connect_async(url.as_str()),
    )
    .await
    .context("host connect timed out")?
    .context("host connect failed")?;
    let req = json!({"t": "req", "id": 1, "m": "host.activate", "p": {"instanceId": instance_id}});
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
        bail!("host refused activation");
    }
    Ok(())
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
        // Only *.json host files are honored.
        let c = parse_uri("omp-desktop-host:open?hostFile=C%3A%5Cevil.exe").unwrap();
        assert_eq!(c.host_file, None);
        assert!(parse_uri("omp-desktop-host:delete?x=1").is_err());
        assert!(parse_uri("http://open?instanceId=x").is_err());
    }
}
