//! Backend for the right-hand panel tabs: workspace file access (Files tab), git status/diff/discard
//! and the branch (pull request) diff (Changes tab), a debounced file watcher, and "Open in VS Code".
//! Also the left pane's git worktree lookups, "New worktree" and "Remove worktree" (`worktree`,
//! with placement rule files in `worktree_rule`), and the Files tab's code navigation through
//! language servers (`lsp`).
//!
//! Every path a command touches is confined to an explicit root the UI passes (the session cwd or
//! its git toplevel): relative paths are validated component-by-component and the resolved target
//! (after following links) must stay under the canonical root. The exceptions are
//! `git_worktree_create`, which writes only where the repository derives: one new folder inside a
//! placement folder the backend discovers itself (the UI's path only selects one), and the main
//! repository's git dir (`info/exclude`, worktree metadata); and `git_worktree_remove`, which
//! deletes only a folder git lists as one of the repository's linked worktrees (never a main
//! working tree) and that worktree's metadata. External programs (git, VS Code) run directly via
//! `std::process::Command` with argument vectors — never through a shell. The exceptions are
//! language servers (`lsp`): npm `.cmd` shims run through `cmd.exe` (std's batch-file handling),
//! and their install commands are configured command lines run through the shell after the user
//! confirms.

pub mod branch;
pub mod error;
pub mod fs;
pub mod git;
pub mod lsp;
pub mod paths;
pub mod pr;
pub mod process;
pub mod review;
pub mod text;
pub mod vscode;
pub mod watch;
pub mod worktree;
pub mod worktree_rule;

/// Tauri-managed state for the panes backend.
#[derive(Default)]
pub struct PanesState {
    pub(crate) watchers: watch::Watchers,
    pub(crate) prs: std::sync::Arc<pr::PrCache>,
    pub(crate) lsp: std::sync::Arc<lsp::Lsp>,
}

/// Events go to the trusted app UI webview only, never to browser panes.
pub(crate) const MAIN_WEBVIEW: &str = "main";
