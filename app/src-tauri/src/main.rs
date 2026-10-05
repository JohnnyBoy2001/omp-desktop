// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // "Show terminal" helper mode: exits before any app state (single instance, Tauri) exists.
    if let Some(code) = omp_desktop_lib::console_window_helper() {
        std::process::exit(code);
    }
    omp_desktop_lib::run()
}
