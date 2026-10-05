fn main() {
    // An app ACL manifest makes custom commands capability-gated, so only webviews named in a
    // capability (the main UI) can invoke them — never browser panes, even on an app origin.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "open_browser_pane",
            "list_browser_panes",
            "set_browser_pane_bounds",
            "set_browser_pane_visible",
            "close_browser_pane",
            "log_ui_diagnostics",
        ]),
    ))
    .expect("failed to run tauri-build");
}
