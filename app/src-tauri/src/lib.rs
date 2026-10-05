mod browser_pane;

/// Spike diagnostics from the app UI (secure-context / WebCrypto probe), logged to stderr.
#[tauri::command]
fn log_ui_diagnostics(report: serde_json::Value) {
    eprintln!("[ui-diagnostics] {report}");
}

pub fn run() {
    tauri::Builder::default()
        .manage(browser_pane::BrowserPanes::default())
        .invoke_handler(tauri::generate_handler![
            browser_pane::open_browser_pane,
            browser_pane::list_browser_panes,
            browser_pane::set_browser_pane_bounds,
            browser_pane::set_browser_pane_visible,
            browser_pane::close_browser_pane,
            log_ui_diagnostics,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
