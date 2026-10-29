// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // `--version` (first argument): print the build stamp and exit before any app state (single
    // instance, Tauri, WebView2) exists. A windows-subsystem exe writes to an inherited stdout only.
    if std::env::args().nth(1).as_deref() == Some("--version") {
        println!("{}", omp_desktop_lib::version_line());
        return;
    }
    // "Show terminal" helper mode: exits before any app state (single instance, Tauri) exists.
    if let Some(code) = omp_desktop_lib::console_window_helper() {
        std::process::exit(code);
    }
    // The context (config, ACL, and the embedded `app/dist`) is generated here rather than in the lib, so a frontend
    // change recompiles only this crate (see `omp_desktop_lib::run`).
    omp_desktop_lib::run(tauri::generate_context!())
}
