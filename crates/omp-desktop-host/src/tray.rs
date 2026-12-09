//! Tray icon + Win32 message loop on the main thread.

use std::path::PathBuf;
use std::sync::Arc;

use anyhow::{Context, Result};
use tray_icon::menu::{CheckMenuItem, Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use tray_icon::{Icon, MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use windows_sys::Win32::System::Threading::GetCurrentThreadId;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    DispatchMessageW, GetMessageW, MSG, PostThreadMessageW, TranslateMessage, WM_APP, WM_QUIT,
};

use crate::hub::Hub;
use crate::integration::{RUN_VALUE, autostart_enabled, set_autostart};

const WM_TRAY_COMMAND: u32 = WM_APP + 1;
const CMD_OPEN: usize = 1;
const CMD_AUTOSTART: usize = 2;
const CMD_QUIT: usize = 3;

pub fn main_thread_id() -> u32 {
    unsafe { GetCurrentThreadId() }
}

/// Ask the main-thread message loop to exit (from any thread).
pub fn post_quit(thread_id: u32) {
    unsafe { PostThreadMessageW(thread_id, WM_QUIT, 0, 0) };
}

fn post_command(thread_id: u32, cmd: usize) {
    unsafe { PostThreadMessageW(thread_id, WM_TRAY_COMMAND, cmd, 0) };
}

pub fn icon_rgba(png_bytes: &[u8]) -> Result<Icon> {
    let mut decoder = png::Decoder::new(std::io::Cursor::new(png_bytes));
    decoder.set_transformations(png::Transformations::EXPAND);
    let mut reader = decoder.read_info()?;
    let mut buf = vec![0; reader.output_buffer_size()];
    let info = reader.next_frame(&mut buf)?;
    buf.truncate(info.buffer_size());
    let rgba = match info.color_type {
        png::ColorType::Rgba => buf,
        png::ColorType::Rgb => buf
            .as_chunks::<3>()
            .0
            .iter()
            .flat_map(|p| [p[0], p[1], p[2], 255])
            .collect(),
        png::ColorType::GrayscaleAlpha => buf
            .as_chunks::<2>()
            .0
            .iter()
            .flat_map(|p| [p[0], p[0], p[0], p[1]])
            .collect(),
        _ => buf.iter().flat_map(|&g| [g, g, g, 255]).collect(),
    };
    Icon::from_rgba(rgba, info.width, info.height).context("tray icon")
}

/// Run the tray until Quit (or `post_quit`). `allow_autostart_toggle` is false for isolated
/// test hosts so they never touch the real login entry.
pub fn run(hub: Arc<Hub>, exe: PathBuf, allow_autostart_toggle: bool) -> Result<()> {
    let tid = main_thread_id();
    let open = MenuItem::with_id("open", "Open OMP Desktop", true, None);
    let autostart = CheckMenuItem::with_id(
        "autostart",
        "Start at login",
        allow_autostart_toggle,
        autostart_enabled(RUN_VALUE),
        None,
    );
    let quit = MenuItem::with_id("quit", "Quit", true, None);
    let menu = Menu::new();
    menu.append_items(&[
        &open,
        &PredefinedMenuItem::separator(),
        &autostart,
        &PredefinedMenuItem::separator(),
        &quit,
    ])?;

    MenuEvent::set_event_handler(Some(move |e: MenuEvent| {
        let cmd = match e.id.0.as_str() {
            "open" => CMD_OPEN,
            "autostart" => CMD_AUTOSTART,
            "quit" => CMD_QUIT,
            _ => return,
        };
        post_command(tid, cmd);
    }));
    TrayIconEvent::set_event_handler(Some(move |e: TrayIconEvent| {
        if let TrayIconEvent::Click {
            button: MouseButton::Left,
            button_state: MouseButtonState::Up,
            ..
        } = e
        {
            post_command(tid, CMD_OPEN);
        }
    }));

    let _tray = TrayIconBuilder::new()
        .with_tooltip("OMP Desktop")
        .with_icon(icon_rgba(include_bytes!("../assets/icon-32.png"))?)
        .with_menu(Box::new(menu))
        .with_menu_on_left_click(false)
        .build()
        .context("create tray icon")?;

    let mut msg: MSG = unsafe { std::mem::zeroed() };
    loop {
        // Blocks with zero CPU until a window or thread message arrives.
        let r = unsafe { GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) };
        if r <= 0 {
            break; // WM_QUIT or error
        }
        if msg.hwnd.is_null() && msg.message == WM_TRAY_COMMAND {
            match msg.wParam {
                CMD_OPEN => {
                    crate::win::allow_any_foreground();
                    hub.activate(None);
                }
                CMD_AUTOSTART => {
                    let enable = !autostart_enabled(RUN_VALUE);
                    match set_autostart(RUN_VALUE, &exe, enable) {
                        Ok(()) => tracing::info!(enable, "login autostart toggled"),
                        Err(err) => tracing::warn!(%err, "cannot toggle login autostart"),
                    }
                    autostart.set_checked(autostart_enabled(RUN_VALUE));
                }
                CMD_QUIT => {
                    hub.request_gui_quit();
                    break;
                }
                _ => {}
            }
            continue;
        }
        unsafe {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
    MenuEvent::set_event_handler(None::<fn(MenuEvent)>);
    TrayIconEvent::set_event_handler(None::<fn(TrayIconEvent)>);
    Ok(())
}
