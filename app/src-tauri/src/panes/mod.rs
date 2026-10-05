//! Backend for the right-hand panel tabs: workspace file access (Files tab), git status/diff/discard
//! and the branch (pull request) diff (Changes tab), a debounced file watcher, and "Open in VS Code".
//! Also the left pane's git worktree lookups and "New worktree…" (`worktree`).
//!
//! Every path a command touches is confined to an explicit root the UI passes (the session cwd or
//! its git toplevel): relative paths are validated component-by-component and the resolved target
//! (after following links) must stay under the canonical root. The exception is
//! `git_worktree_create`, which writes only where git derives: the repository's main working tree
//! (`.worktrees/<folder>`) and its `info/exclude`. External programs (git, VS Code) run directly
//! via `std::process::Command` with argument vectors — never through a shell.

pub mod branch;
pub mod error;
pub mod fs;
pub mod git;
pub mod paths;
pub mod pr;
pub mod process;
pub mod text;
pub mod vscode;
pub mod watch;
pub mod worktree;

/// Tauri-managed state for the panes backend.
#[derive(Default)]
pub struct PanesState {
    pub(crate) watchers: watch::Watchers,
    pub(crate) prs: std::sync::Arc<pr::PrCache>,
}

/// Events go to the trusted app UI webview only, never to browser panes.
pub(crate) const MAIN_WEBVIEW: &str = "main";
