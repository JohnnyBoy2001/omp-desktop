//! Main-window behavior: close hides (the process stays), bounds persist across launches, and
//! `--open-session <instanceId>` requests are forwarded to the frontend.

use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::time::Duration;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, Runtime, WebviewWindow,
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
/// its own state folder ([`test_instance_dir`]). Only `[A-Za-z0-9_-]{1,32}` suffixes are honored.
pub fn test_instance() -> Option<String> {
    std::env::var("OMP_DESKTOP_INSTANCE").ok().filter(|suffix| {
        (1..=32).contains(&suffix.len())
            && suffix
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    })
}

/// A test instance's own state folder, `None` for the real app. It holds `webview\` (main-window WebView2 profile),
/// `browser\` (browser-pane profiles), `pr-browser\` (shared PR-pane profile) and `window.json` (bounds), so a test
/// GUI never touches the real app's state.
pub fn test_instance_dir<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Option<PathBuf>> {
    instance_dir(
        test_instance().as_deref(),
        crate::host_bootstrap::host_file_override().as_deref(),
        || app.path().app_local_data_dir(),
    )
}

/// `gui-<suffix>` next to the test host's `host.json` (`OMP_DESKTOP_HOST_FILE`), else `instances\<suffix>` under
/// the app's local data dir; `None` without a suffix.
fn instance_dir(
    suffix: Option<&str>,
    host_file: Option<&Path>,
    app_local_data_dir: impl FnOnce() -> tauri::Result<PathBuf>,
) -> tauri::Result<Option<PathBuf>> {
    let Some(suffix) = suffix else {
        return Ok(None);
    };
    Ok(Some(match host_file.and_then(Path::parent) {
        Some(dir) => dir.join(format!("gui-{suffix}")),
        None => app_local_data_dir()?.join("instances").join(suffix),
    }))
}

/// The GUI's data root: `%LOCALAPPDATA%\OmpDesktop`, or a test instance's own folder ([`test_instance_dir`]), so a
/// test GUI never creates, prunes or shares the real app's browser-pane profiles or speech model.
pub fn gui_data_dir<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    if let Some(dir) = test_instance_dir(app).map_err(|e| e.to_string())? {
        return Ok(dir);
    }
    Ok(app
        .path()
        .local_data_dir()
        .map_err(|e| e.to_string())?
        .join("OmpDesktop"))
}

fn bounds_file(app: &AppHandle) -> tauri::Result<PathBuf> {
    Ok(match test_instance_dir(app)? {
        Some(dir) => dir.join("window.json"),
        None => crate::host_bootstrap::data_dir().join("window.json"),
    })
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
    if let Some(dir) = test_instance_dir(app)? {
        builder = builder.data_directory(dir.join("webview"));
    }
    let window = builder.build()?;
    let handle = app.clone();
    window.on_webview_event(move |event| crate::drop_files::on_webview_event(&handle, event));
    disable_browser_accelerators(&window);
    if let Some(bounds) = load_bounds(app)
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

fn load_bounds(app: &AppHandle) -> Option<Bounds> {
    let text = std::fs::read_to_string(bounds_file(app).ok()?).ok()?;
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
    let Some(window) = app.get_window(MAIN) else {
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
    let Ok(path) = bounds_file(app) else {
        return;
    };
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

/// Brings a Win32 window to the foreground, restoring it if minimized (preserving maximized state)
/// and falling back through `AttachThreadInput` and a `HWND_TOPMOST` → `HWND_NOTOPMOST` Z-order
/// pulse when Windows's foreground lock (`ForegroundLockTimeout`) rejects a plain
/// `SetForegroundWindow`. Returns whether the window is confirmed foreground.
#[cfg(windows)]
pub(crate) fn bring_hwnd_to_foreground(hwnd: windows_sys::Win32::Foundation::HWND) -> bool {
    use windows_sys::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        BringWindowToTop, GetForegroundWindow, GetWindowThreadProcessId, HWND_NOTOPMOST,
        HWND_TOPMOST, IsIconic, IsWindow, IsWindowVisible, SW_RESTORE, SW_SHOW, SWP_NOMOVE,
        SWP_NOSIZE, SWP_SHOWWINDOW, SetForegroundWindow, SetWindowPos, ShowWindow,
    };

    if hwnd.is_null() {
        return false;
    }
    // SAFETY: plain user32 calls guarded by `IsWindow(hwnd)` and balanced `AttachThreadInput`.
    unsafe {
        if IsWindow(hwnd) == 0 {
            return false;
        }
        if IsWindowVisible(hwnd) == 0 {
            ShowWindow(hwnd, SW_SHOW);
        }
        if IsIconic(hwnd) != 0 {
            ShowWindow(hwnd, SW_RESTORE);
        }
        BringWindowToTop(hwnd);
        SetForegroundWindow(hwnd);
        if GetForegroundWindow() == hwnd {
            return true;
        }

        // Fallback 1: attach to the current foreground window's input queue (and the target
        // window's thread if different) so Windows allows transferring foreground rights.
        let fg = GetForegroundWindow();
        let fg_tid = if !fg.is_null() {
            GetWindowThreadProcessId(fg, std::ptr::null_mut())
        } else {
            0
        };
        let win_tid = GetWindowThreadProcessId(hwnd, std::ptr::null_mut());
        let cur_tid = GetCurrentThreadId();
        let attached_fg = fg_tid != 0 && fg_tid != cur_tid && AttachThreadInput(cur_tid, fg_tid, 1) != 0;
        let attached_win = win_tid != 0
            && win_tid != cur_tid
            && win_tid != fg_tid
            && AttachThreadInput(cur_tid, win_tid, 1) != 0;

        BringWindowToTop(hwnd);
        SetForegroundWindow(hwnd);

        if attached_win {
            AttachThreadInput(cur_tid, win_tid, 0);
        }
        if attached_fg {
            AttachThreadInput(cur_tid, fg_tid, 0);
        }
        if GetForegroundWindow() == hwnd {
            return true;
        }

        // Fallback 2: pulse TOPMOST -> NOTOPMOST to raise above other non-topmost windows (e.g.
        // browsers) even when foreground lock or UIPI blocks AttachThreadInput, then retry focus.
        let flags = SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW;
        SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, flags);
        SetWindowPos(hwnd, HWND_NOTOPMOST, 0, 0, 0, 0, flags);
        BringWindowToTop(hwnd);
        SetForegroundWindow(hwnd);
        GetForegroundWindow() == hwnd
    }
}

/// Outcome of [`show_main`] for diagnostics and testing.
#[derive(Serialize, Debug, Clone, Copy)]
pub struct ShowMainResult {
    pub found: bool,
    pub visible: bool,
    pub minimized: bool,
    pub focused: bool,
}

/// Shows, restores and brings the main window to the foreground.
pub fn show_main(app: &AppHandle) -> ShowMainResult {
    let Some(window) = app.get_window(MAIN) else {
        return ShowMainResult {
            found: false,
            visible: false,
            minimized: false,
            focused: false,
        };
    };
    #[cfg(windows)]
    {
        if !window.is_visible().unwrap_or(false) {
            let _ = window.show();
        }
        let focused = window
            .hwnd()
            .ok()
            .is_some_and(|h| bring_hwnd_to_foreground(h.0 as windows_sys::Win32::Foundation::HWND));
        if !focused {
            let _ = window.set_focus();
        }
        ShowMainResult {
            found: true,
            visible: window.is_visible().unwrap_or(false),
            minimized: window.is_minimized().unwrap_or(false),
            focused,
        }
    }
    #[cfg(not(windows))]
    {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        ShowMainResult {
            found: true,
            visible: window.is_visible().unwrap_or(true),
            minimized: window.is_minimized().unwrap_or(false),
            focused: true,
        }
    }
}

/// Whether the main window is on screen: shown and not minimized. Hidden to the tray, WebView2 still reports
/// `document.visibilityState == "visible"`, so the frontend cannot tell. Looked up as a `Window`: once a browser pane
/// (child webview) is added, `get_webview_window(MAIN)` returns `None`.
pub fn main_on_screen(app: &AppHandle) -> bool {
    app.get_window(MAIN).is_some_and(|window| {
        window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(true)
    })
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

#[cfg(test)]
mod tests {
    use super::*;

    const APP_DATA: &str = r"C:\Users\u\AppData\Local\com.johntorres.ompdesktop";

    fn app_data() -> tauri::Result<PathBuf> {
        Ok(PathBuf::from(APP_DATA))
    }

    #[test]
    fn test_instance_state_lives_next_to_its_host_file() {
        let host_file = Path::new(r"C:\j\omp-desktop\.spike-tmp\me\host.json");
        let dir = instance_dir(Some("qa"), Some(host_file), || -> tauri::Result<PathBuf> {
            panic!("app data dir is not needed with a host file")
        });
        assert_eq!(
            dir.unwrap(),
            Some(PathBuf::from(r"C:\j\omp-desktop\.spike-tmp\me\gui-qa"))
        );
    }

    #[test]
    fn test_instance_without_host_file_uses_app_data_instances() {
        let dir = instance_dir(Some("qa"), None, app_data).unwrap();
        assert_eq!(dir, Some(Path::new(APP_DATA).join("instances").join("qa")));
    }

    #[test]
    fn real_app_has_no_instance_dir_even_with_host_file() {
        let host_file = Path::new(r"C:\j\omp-desktop\.spike-tmp\me\host.json");
        for host_file in [None, Some(host_file)] {
            assert_eq!(instance_dir(None, host_file, app_data).unwrap(), None);
        }
    }

    #[cfg(windows)]
    #[test]
    fn bring_hwnd_to_foreground_restores_hidden_and_minimized_windows() {
        use windows_sys::Win32::Foundation::HWND;
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, DestroyWindow, IsIconic, IsWindowVisible, SW_HIDE, SW_MINIMIZE,
            ShowWindow, WS_OVERLAPPEDWINDOW,
        };

        assert!(!bring_hwnd_to_foreground(std::ptr::null_mut()));

        let class: Vec<u16> = "STATIC\0".encode_utf16().collect();
        let title: Vec<u16> = "omp-desktop-focus-test\0".encode_utf16().collect();
        // SAFETY: built-in STATIC class, hidden top-level overlapped window destroyed before return.
        let hwnd: HWND = unsafe {
            CreateWindowExW(
                0,
                class.as_ptr(),
                title.as_ptr(),
                WS_OVERLAPPEDWINDOW,
                100,
                100,
                200,
                120,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null(),
            )
        };
        assert!(!hwnd.is_null(), "CreateWindowExW failed");
        unsafe {
            // Hidden window -> shown and unminimized.
            ShowWindow(hwnd, SW_HIDE);
            assert_eq!(IsWindowVisible(hwnd), 0);
            let _ = bring_hwnd_to_foreground(hwnd);
            assert_ne!(IsWindowVisible(hwnd), 0, "hidden window should become visible");
            assert_eq!(IsIconic(hwnd), 0, "shown window should not be minimized");

            // Minimized window -> restored.
            ShowWindow(hwnd, SW_MINIMIZE);
            assert_ne!(IsIconic(hwnd), 0);
            let _ = bring_hwnd_to_foreground(hwnd);
            assert_eq!(IsIconic(hwnd), 0, "minimized window should be restored");

            DestroyWindow(hwnd);
            assert!(!bring_hwnd_to_foreground(hwnd), "destroyed HWND must return false");
        }
    }
}
