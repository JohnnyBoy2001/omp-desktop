mod browser_pane;
mod chat_image;
mod drop_files;
mod feedback;
mod gui_log;
mod host_bootstrap;
mod omp_cli;
mod panes;
mod paths;
mod release_updates;
mod stt;
mod terminal_window;
mod updates;
mod web_assets;
mod window;

pub use terminal_window::console_window_helper;
pub use updates::version_line;

use tauri::AppHandle;

/// Endpoint of the running host (`host.json`), launching the host sidecar first when none is alive — only while the
/// main window is on screen: a GUI hidden to the tray or minimized must not resurrect a host the user quit.
/// Blocking window/file/process/socket work runs off the main thread.
#[tauri::command]
async fn host_endpoint(app: AppHandle) -> Result<host_bootstrap::HostEndpoint, String> {
    tauri::async_runtime::spawn_blocking(move || {
        host_bootstrap::resolve_endpoint(window::main_on_screen(&app))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// `default` plus the profile directories under `~/.omp/profiles`.
#[tauri::command]
async fn list_profiles() -> Vec<String> {
    tauri::async_runtime::spawn_blocking(host_bootstrap::list_profiles)
        .await
        .unwrap_or_else(|_| vec!["default".into()])
}

/// Long (non-8.3) spelling of each folder, in order, so the UI never lists one folder twice.
#[tauri::command]
async fn long_paths(paths: Vec<String>) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || paths::long_paths(paths))
        .await
        .map_err(|e| e.to_string())
}

/// The `--open-session` target from the command line not yet consumed by the UI.
#[tauri::command]
fn take_pending_open_session(app: AppHandle) -> Option<String> {
    window::take_pending_open(&app)
}

/// Shows and focuses the main window (host `ui.show` / `ui.openSession` while hidden).
#[tauri::command]
fn show_main_window(app: AppHandle) -> window::ShowMainResult {
    window::show_main(&app)
}

/// Really exits the GUI process (closing the window only hides it).
#[tauri::command]
fn app_quit(app: AppHandle) {
    window::save_now(&app);
    app.exit(0);
}

/// WebView2 honors these process-wide; a globally set value could e.g. open a remote-debugging port on the app UI
/// webview. Browser panes pass their own arguments explicitly. Debug builds running as a test instance
/// (`OMP_DESKTOP_INSTANCE`) keep them so test automation can drive the UI over CDP.
const WEBVIEW2_DEBUG_ENV: [&str; 3] = [
    "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
    "WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER",
    "WEBVIEW2_WAIT_FOR_SCRIPT_DEBUGGER",
];

/// `context` is `tauri::generate_context!()`, expanded in the exe crate (`main.rs`): it embeds `app/dist`, so only that
/// small crate recompiles when the frontend changes, and this lib can be compiled while `vite build` still runs
/// (`scripts/build-release.ps1`).
pub fn run(mut context: tauri::Context) {
    if !(cfg!(debug_assertions) && window::test_instance().is_some()) {
        for key in WEBVIEW2_DEBUG_ENV {
            // SAFETY: runs first thing on the main thread, before Tauri or any other thread starts.
            unsafe { std::env::remove_var(key) };
        }
    }
    let initial_open = window::parse_open_session(&std::env::args().collect::<Vec<_>>());
    let initial_web = if !cfg!(debug_assertions) && window::test_instance().is_none() {
        web_assets::load_active_from_disk(&host_bootstrap::data_dir(), updates::build_commit())
    } else {
        None
    };
    let web_assets_state = web_assets::WebAssetsState::new(initial_web);
    if !cfg!(debug_assertions) {
        web_assets_state.wrap_context(&mut context);
    }
    let mut builder = tauri::Builder::default();
    // Test instances (OMP_DESKTOP_INSTANCE=<suffix>) may run side by side, so they skip single-instance.
    if window::test_instance().is_none() {
        // Registered first so a second launch exits before initializing anything else.
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            window::on_second_instance(app, argv);
        }));
    }
    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(window::WindowState::new(initial_open))
        .manage(drop_files::DropFilesState::default())
        .manage(browser_pane::BrowserPanes::default())
        .manage(panes::PanesState::default())
        .manage(stt::SttState::default())
        .manage(omp_cli::OmpCliState::default())
        .manage(gui_log::GuiLogState::default())
        .manage(web_assets_state)
        .setup(|app| {
            window::setup(app.handle())?;
            // The main webview exists now. WebView2 appends this variable to every later environment's arguments,
            // so a debug test instance must drop it before browser panes are created.
            // SAFETY: on Windows, std's env access maps to SetEnvironmentVariableW, which the OS synchronizes.
            unsafe { std::env::remove_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS") };
            Ok(())
        })
        .on_window_event(window::on_window_event)
        .invoke_handler(tauri::generate_handler![
            host_endpoint,
            list_profiles,
            long_paths,
            drop_files::read_dropped_image,
            chat_image::read_chat_image,
            take_pending_open_session,
            show_main_window,
            app_quit,
            gui_log::gui_log,
            updates::update_check,
            updates::update_prepare_state,
            updates::update_prepare,
            updates::update_apply,
            updates::update_status,
            terminal_window::show_terminal,
            browser_pane::open_browser_pane,
            browser_pane::list_browser_panes,
            browser_pane::set_browser_pane_bounds,
            browser_pane::close_browser_pane,
            browser_pane::navigate_browser_pane,
            browser_pane::browser_pane_go,
            browser_pane::prune_browser_profiles,
            panes::fs::fs_list,
            panes::fs::fs_read,
            panes::fs::fs_write,
            panes::watch::fs_watch,
            panes::watch::fs_unwatch,
            panes::git::git_status,
            panes::git::git_diff_file,
            panes::git::git_discard_file,
            panes::branch::git_branch_changes,
            panes::branch::git_branch_diff_file,
            panes::branch::git_branch_review_tokens,
            panes::branch::git_remote_branches,
            panes::branch::git_fetch_base,
            panes::pr::git_pull_request,
            panes::worktree::git_worktree_info,
            panes::worktree::git_worktree_placements,
            panes::worktree::git_worktree_products,
            panes::worktree::git_worktree_create,
            panes::worktree::git_worktree_remove,
            panes::vscode::open_in_vscode,
            panes::vscode::find_vscode_editor,
            panes::lsp::lsp_status,
            panes::lsp::lsp_install,
            panes::lsp::lsp_request,
            panes::lsp::lsp_file_references,
            panes::lsp::lsp_close,
            panes::lsp::lsp_configure,
            stt::stt_status,
            stt::stt_download,
            stt::stt_cancel_download,
            stt::stt_validate,
            stt::stt_delete_model,
            stt::stt_list_mics,
            stt::stt_start,
            stt::stt_stop,
            stt::stt_set_idle_timeout,
            omp_cli::omp_cli_platform,
            omp_cli::omp_cli_download,
            omp_cli::omp_cli_verify,
            feedback::feedback_create,
            feedback::feedback_screenshot,
        ])
        .run(context)
        .expect("error while running tauri application");
}
