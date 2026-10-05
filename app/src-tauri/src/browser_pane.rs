//! Per-session embedded browser panes.
//!
//! Each pane is a child WebView2 inside the main window with its own user-data folder and its own
//! `--remote-debugging-port`. A distinct data folder gives the pane a separate WebView2 browser
//! process, so the CDP endpoint exposes only pane content — never the app UI webview, which is
//! created without any debugging arguments.

use std::{collections::HashMap, net::TcpListener, path::PathBuf};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Emitter, EventTarget, LogicalPosition, LogicalSize, Manager, Rect, Runtime, State,
    Url, WebviewUrl, Window,
    webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder},
};

/// Browser arguments wry applies only when `additional_browser_args` is unset (wry 0.57
/// `webview2::create_environment`); setting our own arguments would otherwise drop them.
const WEBVIEW2_DEFAULT_ARGS: &str =
    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection";
const INITIAL_URL: &str = "https://example.com";
/// Label of the trusted app UI webview (the config-defined main window).
const MAIN_WEBVIEW: &str = "main";

#[derive(Default)]
pub struct BrowserPanes(Mutex<HashMap<String, Pane>>);

/// Rust owns pane state: the UI webview can reload (HMR, crash) while native panes live on.
struct Pane {
    label: String,
    info: PaneInfo,
}

#[derive(Clone, Copy, Deserialize)]
pub struct PaneBounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl PaneBounds {
    fn position(self) -> LogicalPosition<f64> {
        LogicalPosition::new(self.x, self.y)
    }

    fn size(self) -> LogicalSize<f64> {
        LogicalSize::new(self.width.max(1.0), self.height.max(1.0))
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaneInfo {
    pane_id: String,
    cdp_url: String,
    data_dir: PathBuf,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PaneEvent {
    pane_id: String,
    url: Option<String>,
    title: Option<String>,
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

/// Creates a pane in `window` at `bounds` (logical px, relative to the window client area).
/// Must stay `async`: creating a webview from a synchronous command deadlocks on Windows.
#[tauri::command]
pub async fn open_browser_pane<R: Runtime>(
    app: AppHandle<R>,
    window: Window<R>,
    panes: State<'_, BrowserPanes>,
    pane_id: String,
    bounds: PaneBounds,
) -> Result<PaneInfo, String> {
    validate_pane_id(&pane_id)?;
    let label = pane_label(&pane_id);
    if panes.0.lock().contains_key(&pane_id) {
        return Err(format!("pane {pane_id} is already open"));
    }

    let data_dir = app
        .path()
        .local_data_dir()
        .map_err(|e| e.to_string())?
        .join("OmpDesktop")
        .join("browser")
        .join(&pane_id);
    std::fs::create_dir_all(&data_dir)
        .map_err(|e| format!("create {}: {e}", data_dir.display()))?;

    let port = free_loopback_port().map_err(|e| format!("allocate CDP port: {e}"))?;
    let browser_args = format!("{WEBVIEW2_DEFAULT_ARGS} --remote-debugging-port={port}");

    let dev_origin = if cfg!(debug_assertions) {
        app.config()
            .build
            .dev_url
            .as_ref()
            .map(|url| url.origin().ascii_serialization())
    } else {
        None
    };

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
            if url.scheme() != "about" {
                if let Some(pane) = new_window_app.get_webview(&new_window_label) {
                    let _ = pane.navigate(url);
                }
            }
            NewWindowResponse::Deny
        })
        .on_page_load(move |webview, payload| {
            if payload.event() == PageLoadEvent::Finished {
                let event = PaneEvent {
                    pane_id: load_pane_id.clone(),
                    url: Some(payload.url().to_string()),
                    title: None,
                };
                emit_pane_event(webview.app_handle(), "browser-pane:load", event);
            }
        })
        .on_document_title_changed(move |webview, title| {
            let event = PaneEvent {
                pane_id: title_pane_id.clone(),
                url: None,
                title: Some(title),
            };
            emit_pane_event(webview.app_handle(), "browser-pane:title", event);
        });

    window
        .add_child(builder, bounds.position(), bounds.size())
        .map_err(|e| format!("create pane webview: {e}"))?;
    let info = PaneInfo {
        pane_id: pane_id.clone(),
        cdp_url: format!("http://127.0.0.1:{port}"),
        data_dir,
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
pub fn list_browser_panes(panes: State<'_, BrowserPanes>) -> Vec<PaneInfo> {
    panes
        .0
        .lock()
        .values()
        .map(|pane| pane.info.clone())
        .collect()
}

fn pane_webview<R: Runtime>(
    app: &AppHandle<R>,
    pane_id: &str,
) -> Result<tauri::Webview<R>, String> {
    app.get_webview(&pane_label(pane_id))
        .ok_or_else(|| format!("unknown pane {pane_id}"))
}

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

/// Hides a pane without destroying it; its CDP endpoint stays up. A hidden WebView2 stops
/// producing frames (`document.visibilityState == "hidden"`), so CDP screenshots hang until it is
/// shown again — park it outside the client area via bounds instead when it must stay capturable.
#[tauri::command]
pub fn set_browser_pane_visible<R: Runtime>(
    app: AppHandle<R>,
    pane_id: String,
    visible: bool,
) -> Result<(), String> {
    let webview = pane_webview(&app, &pane_id)?;
    if visible {
        webview.show()
    } else {
        webview.hide()
    }
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn close_browser_pane<R: Runtime>(
    app: AppHandle<R>,
    panes: State<'_, BrowserPanes>,
    pane_id: String,
) -> Result<(), String> {
    let pane = panes
        .0
        .lock()
        .remove(&pane_id)
        .ok_or_else(|| format!("unknown pane {pane_id}"))?;
    if let Some(webview) = app.get_webview(&pane.label) {
        webview.close().map_err(|e| e.to_string())?;
    }
    Ok(())
}
