fn main() {
    // An app ACL manifest makes custom commands capability-gated, so only webviews named in a
    // capability (the main UI) can invoke them — never browser panes, even on an app origin.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            // GuiShell: host bootstrap + window
            "host_endpoint",
            "take_pending_open_session",
            "list_profiles",
            "long_paths",
            "show_main_window",
            "app_quit",
            // Left pane: session context menu, folder grouping, "New worktree" (placements, dialog)
            // and "Remove worktree"
            "show_terminal",
            "git_worktree_info",
            "git_worktree_placements",
            "git_worktree_products",
            "git_worktree_create",
            "git_worktree_remove",
            // RightPanes: browser pane
            "open_browser_pane",
            "list_browser_panes",
            "set_browser_pane_bounds",
            "close_browser_pane",
            "prune_browser_profiles",
            "navigate_browser_pane",
            "browser_pane_go",
            // RightPanes: files / changes
            "fs_list",
            "fs_read",
            "fs_write",
            "fs_watch",
            "fs_unwatch",
            "git_status",
            "git_diff_file",
            "git_discard_file",
            "git_branch_changes",
            "git_branch_diff_file",
            "git_remote_branches",
            "git_fetch_base",
            "git_pull_request",
            "open_in_vscode",
            "find_vscode_editor",
        ]),
    ))
    .expect("failed to run tauri-build");
}
