//! Main-window behavior: close hides (the process stays), bounds persist across launches, and
//! `--open-session <instanceId>` requests are forwarded to the frontend.

use std::path::PathBuf;
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::time::Duration;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewWindow,
    WebviewWindowBuilder, Window, WindowEvent,
};

pub const MAIN: &str = "main";
/// Frontend event carrying an `instanceId` to select.
pub const OPEN_SESSION_EVENT: &str = "open-session";
const SAVE_DEBOUNCE: Duration = Duration::from_millis(400);
const MIN_VISIBLE: i64 = 64;

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Debug)]
struct Bounds {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    maximized: bool,
}

/// Managed state: the not-yet-consumed `--open-session` target and the debounced bounds saver.
pub struct WindowState {
    pending_open: Mutex<Option<String>>,
    /// Last non-maximized, non-minimized bounds; maximized windows persist these plus `maximized: true`.
    normal: Mutex<Option<Bounds>>,
    saver: Mutex<Option<Sender<()>>>,
}

impl WindowState {
    pub fn new(initial_open: Option<String>) -> Self {
        Self {
            pending_open: Mutex::new(initial_open),
            normal: Mutex::new(None),
            saver: Mutex::new(None),
        }
    }
}

/// `OMP_DESKTOP_INSTANCE=<suffix>` (tests): an extra, independent app instance — no single-instance forwarding and
/// its own bounds file. Only `[A-Za-z0-9_-]{1,32}` suffixes are honored.
pub fn test_instance() -> Option<String> {
    std::env::var("OMP_DESKTOP_INSTANCE").ok().filter(|suffix| {
        (1..=32).contains(&suffix.len())
            && suffix
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    })
}

fn bounds_file() -> PathBuf {
    let name = match test_instance() {
        Some(suffix) => format!("window-{suffix}.json"),
        None => "window.json".to_owned(),
    };
    crate::host_bootstrap::data_dir().join(name)
}

/// Extracts the value of `--open-session <id>` / `--open-session=<id>` from a command line.
pub fn parse_open_session<S: AsRef<str>>(args: &[S]) -> Option<String> {
    let mut iter = args.iter().map(AsRef::as_ref);
    while let Some(arg) = iter.next() {
        if arg == "--open-session" {
            return iter.next().map(str::to_owned).filter(|id| !id.is_empty());
        }
        if let Some(id) = arg.strip_prefix("--open-session=") {
            return Some(id.to_owned()).filter(|id| !id.is_empty());
        }
    }
    None
}

/// Creates the main window from its config entry (`create: false`), restores saved bounds (only if still on a
/// connected monitor), starts the bounds saver, then shows it. A test instance gets its own WebView2 profile: a
/// profile is locked to the browser arguments of the process that opened it first.
pub fn setup(app: &AppHandle) -> tauri::Result<()> {
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == MAIN)
        .cloned()
        .ok_or(tauri::Error::WindowNotFound)?;
    let mut builder = WebviewWindowBuilder::from_config(app, &config)?;
    if let Some(suffix) = test_instance() {
        builder = builder.data_directory(
            app.path()
                .app_local_data_dir()?
                .join("instances")
                .join(suffix),
        );
    }
    let window = builder.build()?;
    disable_browser_accelerators(&window);
    if let Some(bounds) = load_bounds()
        && on_screen(&window, &bounds)
    {
        let _ = window.set_size(PhysicalSize::new(bounds.width, bounds.height));
        let _ = window.set_position(PhysicalPosition::new(bounds.x, bounds.y));
        *app.state::<WindowState>().normal.lock() = Some(Bounds {
            maximized: false,
            ..bounds
        });
        if bounds.maximized {
            let _ = window.maximize();
        }
    }
    start_saver(app);
    let _ = window.show();
    let _ = window.set_focus();
    Ok(())
}

/// WebView2's browser accelerators (Ctrl+P print, Ctrl+F find, Ctrl+R/F5 reload, Ctrl+S save page, Alt+Left back,
/// zoom, F12) would act on the app UI whenever a key is not claimed by the frontend — e.g. Ctrl+P while a modal is
/// open opened print preview over the window. Editing keys (clipboard, undo, select all) stay enabled.
fn disable_browser_accelerators(window: &WebviewWindow) {
    #[cfg(windows)]
    let result = window.with_webview(|webview| {
        use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings3;
        use windows_core::Interface;
        // SAFETY: COM calls on the live controller, made on the webview's UI thread by `with_webview`.
        let applied = unsafe {
            webview
                .controller()
                .CoreWebView2()
                .and_then(|core| core.Settings())
                .and_then(|settings| settings.cast::<ICoreWebView2Settings3>())
                .and_then(|settings| settings.SetAreBrowserAcceleratorKeysEnabled(false))
        };
        if let Err(err) = applied {
            eprintln!("omp-desktop: cannot disable browser accelerator keys: {err}");
        }
    });
    #[cfg(windows)]
    if let Err(err) = result {
        eprintln!("omp-desktop: cannot reach the main webview: {err}");
    }
    #[cfg(not(windows))]
    let _ = window;
}

fn load_bounds() -> Option<Bounds> {
    let text = std::fs::read_to_string(bounds_file()).ok()?;
    let bounds: Bounds = serde_json::from_str(&text).ok()?;
    (bounds.width >= 200 && bounds.height >= 150).then_some(bounds)
}

/// At least a `MIN_VISIBLE`-px square of the title-bar area must land on some monitor.
fn on_screen(window: &WebviewWindow, bounds: &Bounds) -> bool {
    let Ok(monitors) = window.available_monitors() else {
        return false;
    };
    let (left, top) = (i64::from(bounds.x), i64::from(bounds.y));
    let right = left + i64::from(bounds.width);
    monitors.iter().any(|monitor| {
        let pos = monitor.position();
        let size = monitor.size();
        let (m_left, m_top) = (i64::from(pos.x), i64::from(pos.y));
        let (m_right, m_bottom) = (
            m_left + i64::from(size.width),
            m_top + i64::from(size.height),
        );
        let overlap_x = right.min(m_right) - left.max(m_left);
        let title_y = top + MIN_VISIBLE / 2;
        overlap_x >= MIN_VISIBLE && title_y >= m_top && title_y < m_bottom
    })
}

fn start_saver(app: &AppHandle) {
    let (tx, rx) = mpsc::channel::<()>();
    let handle = app.clone();
    std::thread::Builder::new()
        .name("window-bounds".into())
        .spawn(move || {
            // Blocks (no CPU) until a move/resize, then waits for SAVE_DEBOUNCE of quiet before writing.
            while rx.recv().is_ok() {
                loop {
                    match rx.recv_timeout(SAVE_DEBOUNCE) {
                        Ok(()) => continue,
                        Err(RecvTimeoutError::Timeout) => break,
                        Err(RecvTimeoutError::Disconnected) => return,
                    }
                }
                save_now(&handle);
            }
        })
        .expect("spawn window-bounds thread");
    *app.state::<WindowState>().saver.lock() = Some(tx);
}

fn schedule_save(app: &AppHandle) {
    if let Some(tx) = app.state::<WindowState>().saver.lock().as_ref() {
        let _ = tx.send(());
    }
}

/// Persists the current bounds; skipped while minimized or hidden (positions are meaningless then).
pub fn save_now(app: &AppHandle) {
    let Some(window) = app.get_webview_window(MAIN) else {
        return;
    };
    if window.is_minimized().unwrap_or(true) || !window.is_visible().unwrap_or(false) {
        return;
    }
    let maximized = window.is_maximized().unwrap_or(false);
    let state = app.state::<WindowState>();
    let mut normal = state.normal.lock();
    if !maximized {
        let (Ok(pos), Ok(size)) = (window.outer_position(), window.inner_size()) else {
            return;
        };
        *normal = Some(Bounds {
            x: pos.x,
            y: pos.y,
            width: size.width,
            height: size.height,
            maximized: false,
        });
    }
    let Some(bounds) = *normal else {
        return;
    };
    let record = Bounds {
        maximized,
        ..bounds
    };
    let path = bounds_file();
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(json) = serde_json::to_vec(&record) {
        let tmp = path.with_extension("json.tmp");
        if std::fs::write(&tmp, json).is_ok() {
            let _ = std::fs::rename(&tmp, &path);
        }
    }
}

/// Window events for the main window: close hides instead of exiting; moves/resizes are persisted.
pub fn on_window_event(window: &Window, event: &WindowEvent) {
    if window.label() != MAIN {
        return;
    }
    match event {
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            save_now(window.app_handle());
            let _ = window.hide();
        }
        WindowEvent::Moved(_) | WindowEvent::Resized(_) => schedule_save(window.app_handle()),
        _ => {}
    }
}

/// Shows, restores and focuses the main window.
pub fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// Second-instance launch: focus the existing window and forward any `--open-session` target.
pub fn on_second_instance(app: &AppHandle, argv: Vec<String>) {
    show_main(app);
    if let Some(instance_id) = parse_open_session(&argv) {
        *app.state::<WindowState>().pending_open.lock() = Some(instance_id.clone());
        let _ = app.emit_to(MAIN, OPEN_SESSION_EVENT, instance_id);
    }
}

/// The `--open-session` target not yet consumed by the frontend (initial launch or one that raced its listener).
pub fn take_pending_open(app: &AppHandle) -> Option<String> {
    app.state::<WindowState>().pending_open.lock().take()
}
