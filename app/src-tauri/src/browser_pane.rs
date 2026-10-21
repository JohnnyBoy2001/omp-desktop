//! Per-session embedded browser panes.
//!
//! Browser panes have their own user-data folder and `--remote-debugging-port`, so each CDP
//! endpoint exposes only pane content — never the app UI webview. PR panes share one persistent
//! profile without CDP. Rust owns pane state so the UI can reattach after a reload; the UI owns
//! placement (bounds), LRU eviction and the Browser panes' bridge `browser.setTarget` calls.

use std::{
    borrow::Cow,
    collections::HashMap,
    net::TcpListener,
    path::{Path, PathBuf},
    time::Duration,
};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Emitter, EventTarget, Manager, PhysicalPosition, PhysicalSize, Rect, Runtime, State,
    Url, WebviewUrl, Window,
    webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder},
};

/// Set explicitly on every pane. PR panes sharing a profile must use identical arguments.
const WEBVIEW2_DEFAULT_ARGS: &str =
    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection";
const INITIAL_URL: &str = "about:blank";
/// Label of the trusted app UI webview (the config-defined main window).
const MAIN_WEBVIEW: &str = "main";

#[derive(Default)]
pub struct BrowserPanes(Mutex<HashMap<String, Pane>>);

struct Pane {
    label: String,
    info: PaneInfo,
}

/// Pane placement in **physical** pixels relative to the window client area. The UI converts its
/// CSS rect with `devicePixelRatio`, which WebView2 derives from the monitor scale *and* the Windows
/// text size; logical units would be scaled by the monitor scale alone and land the pane off its
/// slot whenever text size is not 100%.
#[derive(Clone, Copy, Deserialize)]
pub struct PaneBounds {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

impl PaneBounds {
    fn position(self) -> PhysicalPosition<i32> {
        PhysicalPosition::new(self.x, self.y)
    }

    fn size(self) -> PhysicalSize<u32> {
        PhysicalSize::new(self.width.max(1), self.height.max(1))
    }
}

#[derive(Clone, Copy, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PaneKind {
    Browser,
    Pr,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaneInfo {
    pane_id: String,
    kind: PaneKind,
    cdp_url: Option<String>,
    data_dir: PathBuf,
    /// Current document URL (filled in by `list_browser_panes`).
    url: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PaneEvent {
    pane_id: String,
    url: Option<String>,
    title: Option<String>,
    /// `true` when a navigation started, `false` when it finished; absent for title changes.
    loading: Option<bool>,
}

fn pane_label(pane_id: &str) -> String {
    format!("browser-pane-{pane_id}")
}

fn validate_pane_id(pane_id: &str) -> Result<(), String> {
    let valid = !pane_id.is_empty()
        && pane_id.len() <= 64
        && pane_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    if valid {
        Ok(())
    } else {
        Err(format!("invalid pane id {pane_id:?}"))
    }
}

fn free_loopback_port() -> std::io::Result<u16> {
    Ok(TcpListener::bind(("127.0.0.1", 0))?.local_addr()?.port())
}

/// Root of the pane profiles (`browser\<paneId>\` and the shared PR profile `pr-browser\`):
/// `%LOCALAPPDATA%\OmpDesktop`, or a test instance's own folder, so a test GUI never creates, prunes or
/// shares the real app's profiles.
fn desktop_data_dir<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    if let Some(dir) = crate::window::test_instance_dir(app).map_err(|e| e.to_string())? {
        return Ok(dir);
    }
    Ok(app
        .path()
        .local_data_dir()
        .map_err(|e| e.to_string())?
        .join("OmpDesktop"))
}

fn profiles_dir<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    Ok(desktop_data_dir(app)?.join("browser"))
}

fn pane_data_dir(dir: &Path, pane_id: &str, kind: PaneKind) -> PathBuf {
    match kind {
        PaneKind::Browser => dir.join("browser").join(pane_id),
        PaneKind::Pr => dir.join("pr-browser"),
    }
}

fn pane_browser_args(cdp_port: Option<u16>) -> Cow<'static, str> {
    match cdp_port {
        Some(port) => Cow::Owned(format!(
            "{WEBVIEW2_DEFAULT_ARGS} --remote-debugging-port={port}"
        )),
        None => Cow::Borrowed(WEBVIEW2_DEFAULT_ARGS),
    }
}

fn dev_origin<R: Runtime>(app: &AppHandle<R>) -> Option<String> {
    if cfg!(debug_assertions) {
        app.config()
            .build
            .dev_url
            .as_ref()
            .map(|url| url.origin().ascii_serialization())
    } else {
        None
    }
}

/// True for origins that Tauri treats as app-local (IPC-capable): custom protocols served as
/// `http(s)://<protocol>.localhost` on Windows, and the dev server origin.
fn is_app_origin(url: &Url, dev_origin: Option<&str>) -> bool {
    let host = url.host_str().unwrap_or_default();
    let custom_protocol_host = host
        .strip_suffix(".localhost")
        .is_some_and(|name| matches!(name, "tauri" | "ipc" | "asset"));
    let custom_protocol_scheme = matches!(url.scheme(), "tauri" | "ipc" | "asset");
    let dev_server = dev_origin.is_some_and(|origin| url.origin().ascii_serialization() == origin);
    custom_protocol_host || custom_protocol_scheme || dev_server
}

fn emit_pane_event<R: Runtime>(app: &AppHandle<R>, event: &str, payload: PaneEvent) {
    let _ = app.emit_to(EventTarget::webview(MAIN_WEBVIEW), event, payload);
}

/// Creates a pane in `window` at `bounds` (physical px, relative to the window client area).
/// Must stay `async`: creating a webview from a synchronous command deadlocks on Windows.
#[tauri::command]
pub async fn open_browser_pane<R: Runtime>(
    app: AppHandle<R>,
    window: Window<R>,
    panes: State<'_, BrowserPanes>,
    pane_id: String,
    bounds: PaneBounds,
    kind: PaneKind,
) -> Result<PaneInfo, String> {
    validate_pane_id(&pane_id)?;
    let label = pane_label(&pane_id);
    if panes.0.lock().contains_key(&pane_id) {
        return Err(format!("pane {pane_id} is already open"));
    }

    let data_dir = pane_data_dir(&desktop_data_dir(&app)?, &pane_id, kind);
    std::fs::create_dir_all(&data_dir)
        .map_err(|e| format!("create {}: {e}", data_dir.display()))?;

    let port = match kind {
        PaneKind::Browser => {
            Some(free_loopback_port().map_err(|e| format!("allocate CDP port: {e}"))?)
        }
        PaneKind::Pr => None,
    };
    let browser_args = pane_browser_args(port);
    let dev_origin = dev_origin(&app);

    let new_window_app = app.clone();
    let new_window_label = label.clone();
    let load_pane_id = pane_id.clone();
    let title_pane_id = pane_id.clone();
    let builder = WebviewBuilder::new(&label, WebviewUrl::External(INITIAL_URL.parse().unwrap()))
        .data_directory(data_dir.clone())
        .additional_browser_args(&browser_args)
        // Keep pane content off IPC-capable app origins (defense in depth; capabilities are
        // scoped to the main webview as well).
        .on_navigation(move |url| !is_app_origin(url, dev_origin.as_deref()))
        // Single-surface pane: popups and target=_blank load in the pane itself.
        .on_new_window(move |url, _features| {
            if url.scheme() != "about"
                && let Some(pane) = new_window_app.get_webview(&new_window_label)
            {
                let _ = pane.navigate(url);
            }
            NewWindowResponse::Deny
        })
        .on_page_load(move |webview, payload| {
            let event = PaneEvent {
                pane_id: load_pane_id.clone(),
                url: Some(payload.url().to_string()),
                title: None,
                loading: Some(payload.event() == PageLoadEvent::Started),
            };
            emit_pane_event(webview.app_handle(), "browser-pane:load", event);
        })
        .on_document_title_changed(move |webview, title| {
            let event = PaneEvent {
                pane_id: title_pane_id.clone(),
                url: None,
                title: Some(title),
                loading: None,
            };
            emit_pane_event(webview.app_handle(), "browser-pane:title", event);
        });

    window
        .add_child(builder, bounds.position(), bounds.size())
        .map_err(|e| match kind {
            PaneKind::Browser => format!("create pane webview: {e}"),
            PaneKind::Pr => format!(
                "create PR pane webview: {e}; the PR browser profile may be in use with incompatible settings"
            ),
        })?;
    let info = PaneInfo {
        pane_id: pane_id.clone(),
        kind,
        cdp_url: port.map(|port| format!("http://127.0.0.1:{port}")),
        data_dir,
        url: Some(INITIAL_URL.to_owned()),
    };
    panes.0.lock().insert(
        pane_id,
        Pane {
            label,
            info: info.clone(),
        },
    );
    Ok(info)
}

#[tauri::command]
pub fn list_browser_panes<R: Runtime>(
    app: AppHandle<R>,
    panes: State<'_, BrowserPanes>,
) -> Vec<PaneInfo> {
    panes
        .0
        .lock()
        .values()
        .map(|pane| {
            let mut info = pane.info.clone();
            info.url = app
                .get_webview(&pane.label)
                .and_then(|webview| webview.url().ok())
                .map(|url| url.to_string());
            info
        })
        .collect()
}

fn pane_webview<R: Runtime>(
    app: &AppHandle<R>,
    pane_id: &str,
) -> Result<tauri::Webview<R>, String> {
    app.get_webview(&pane_label(pane_id))
        .ok_or_else(|| format!("unknown pane {pane_id}"))
}

/// Places a pane (physical px). Inactive panes are parked outside the client area rather than
/// hidden: a hidden WebView2 stops producing frames and CDP screenshots hang.
#[tauri::command]
pub fn set_browser_pane_bounds<R: Runtime>(
    app: AppHandle<R>,
    pane_id: String,
    bounds: PaneBounds,
) -> Result<(), String> {
    pane_webview(&app, &pane_id)?
        .set_bounds(Rect {
            position: bounds.position().into(),
            size: bounds.size().into(),
        })
        .map_err(|e| e.to_string())
}

/// Navigates a pane to an `http(s)` URL typed in the UI. App origins are refused here as well as
/// by the pane's navigation handler.
#[tauri::command]
pub fn navigate_browser_pane<R: Runtime>(
    app: AppHandle<R>,
    pane_id: String,
    url: String,
) -> Result<(), String> {
    let url: Url = url
        .trim()
        .parse()
        .map_err(|e| format!("invalid URL: {e}"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(format!(
            "only http(s) URLs can be opened, not {}:",
            url.scheme()
        ));
    }
    if is_app_origin(&url, dev_origin(&app).as_deref()) {
        return Err("app origins cannot be opened in the browser pane".into());
    }
    pane_webview(&app, &pane_id)?
        .navigate(url)
        .map_err(|e| e.to_string())
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GoAction {
    Back,
    Forward,
    Reload,
    Stop,
}

/// History navigation for the pane toolbar.
#[tauri::command]
pub fn browser_pane_go<R: Runtime>(
    app: AppHandle<R>,
    pane_id: String,
    action: GoAction,
) -> Result<(), String> {
    let webview = pane_webview(&app, &pane_id)?;
    match action {
        GoAction::Back => webview.eval("history.back()"),
        GoAction::Forward => webview.eval("history.forward()"),
        GoAction::Reload => webview.reload(),
        GoAction::Stop => webview.eval("window.stop()"),
    }
    .map_err(|e| e.to_string())
}

/// Deletes a pane profile once its WebView2 processes have released the files (they exit within
/// about a second of the pane closing).
fn purge_profile_later(dir: PathBuf) {
    std::thread::spawn(move || {
        for _ in 0..20 {
            match std::fs::remove_dir_all(&dir) {
                Ok(()) => return,
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => return,
                Err(_) => std::thread::sleep(Duration::from_millis(500)),
            }
        }
    });
}

/// Closes a pane. With `purge`, a Browser pane's profile (cookies, cache) is deleted too — used
/// when its session has ended. PR panes always retain their shared profile.
#[tauri::command]
pub async fn close_browser_pane<R: Runtime>(
    app: AppHandle<R>,
    panes: State<'_, BrowserPanes>,
    pane_id: String,
    purge: Option<bool>,
) -> Result<(), String> {
    let pane = panes
        .0
        .lock()
        .remove(&pane_id)
        .ok_or_else(|| format!("unknown pane {pane_id}"))?;
    if let Some(webview) = app.get_webview(&pane.label) {
        webview.close().map_err(|e| e.to_string())?;
    }
    if purge == Some(true) && pane.info.kind == PaneKind::Browser {
        purge_profile_later(pane.info.data_dir);
    }
    Ok(())
}

fn prune_profiles(dir: &Path, keep: &[String], open: &[String]) -> usize {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    let mut removed = 0;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let keep_it = keep.contains(&name) || open.contains(&name);
        if !keep_it
            && validate_pane_id(&name).is_ok()
            && entry.path().is_dir()
            && std::fs::remove_dir_all(entry.path()).is_ok()
        {
            removed += 1;
        }
    }
    removed
}

/// Deletes Browser pane profiles that belong to neither `keep` (live sessions) nor an open
/// pane. The shared PR profile is outside this directory. Returns how many went.
#[tauri::command]
pub async fn prune_browser_profiles<R: Runtime>(
    app: AppHandle<R>,
    panes: State<'_, BrowserPanes>,
    keep: Vec<String>,
) -> Result<usize, String> {
    let dir = profiles_dir(&app)?;
    let open: Vec<String> = panes.0.lock().keys().cloned().collect();
    tauri::async_runtime::spawn_blocking(move || prune_profiles(&dir, &keep, &open))
        .await
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pr_panes_share_a_profile_without_cdp() {
        let dir = Path::new("OmpDesktop");
        let first = pane_data_dir(dir, "pr-first", PaneKind::Pr);
        let second = pane_data_dir(dir, "pr-second", PaneKind::Pr);
        assert_eq!(first, dir.join("pr-browser"));
        assert_eq!(first, second);
        assert!(!first.starts_with(dir.join("browser")));

        let args = pane_browser_args(None);
        assert_eq!(args, WEBVIEW2_DEFAULT_ARGS);
        assert!(!args.contains("--remote-debugging-port"));
        assert!(pane_browser_args(Some(9222)).contains("--remote-debugging-port=9222"));
    }
}
