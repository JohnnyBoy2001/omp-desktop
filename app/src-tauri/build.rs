fn main() {
    stamp();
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
            // Composer: images authorized by a native main-webview file drop
            "read_dropped_image",
            // Transcript: confined workspace images and user-requested remote previews
            "read_chat_image",
            // Diagnostics: append a line to `logs\gui.log` (host/guiLog.ts)
            "gui_log",
            // Settings: Updates tab (check origin/main, background prepare, apply the stage)
            "update_check",
            "update_prepare_state",
            "update_prepare",
            "update_apply",
            "update_status",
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
            "git_branch_review_tokens",
            "git_remote_branches",
            "git_fetch_base",
            "git_pull_request",
            "open_in_vscode",
            "find_vscode_editor",
            // RightPanes: files tab code navigation (language servers)
            "lsp_status",
            "lsp_install",
            "lsp_request",
            "lsp_file_references",
            "lsp_close",
            "lsp_configure",
            // Composer: speech-to-text dictation (model setup, microphones, capture)
            "stt_status",
            "stt_download",
            "stt_cancel_download",
            "stt_validate",
            "stt_delete_model",
            "stt_list_mics",
            "stt_start",
            "stt_stop",
            "stt_set_idle_timeout",
            // First-run onboarding: detect OS/arch, download and verify OMP CLI
            "omp_cli_platform",
            "omp_cli_download",
            "omp_cli_verify",
            // Footer: user feedback issue creation and screenshot uploads
            "feedback_create",
            "feedback_screenshot",
        ]),
    ))
    .expect("failed to run tauri-build");
}

/// GUI build stamp for the Updates tab (`updates.rs`), same rules as the host's
/// (`crates/omp-desktop-host/build.rs`): `OMP_DESKTOP_GUI_COMMIT` (40 hex or `unknown`) and
/// `OMP_DESKTOP_GUI_DIRTY` (`true`/`false`/`unknown`). `scripts/build-release.ps1` and
/// `scripts/update.ps1` export the authoritative values; dev builds ask git (dirty is best-effort
/// there: build.rs reruns only when HEAD or its ref moves). `OMP_DESKTOP_SOURCE_DIR` is the root
/// of the checkout that built this exe.
fn stamp() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-env-changed=OMP_DESKTOP_BUILD_COMMIT");
    println!("cargo:rerun-if-env-changed=OMP_DESKTOP_BUILD_DIRTY");
    println!("cargo:rerun-if-env-changed=OMP_DESKTOP_RELEASE_PUBKEY");
    let env_commit = std::env::var("OMP_DESKTOP_BUILD_COMMIT")
        .ok()
        .and_then(|c| valid_commit(&c));
    let (commit, dirty) = match env_commit {
        Some(commit) => {
            let dirty = match std::env::var("OMP_DESKTOP_BUILD_DIRTY").as_deref() {
                Ok("1") => "true",
                Ok("0") => "false",
                _ => "unknown",
            };
            (commit, dirty.to_owned())
        }
        None => git_stamp().unwrap_or_else(|| ("unknown".into(), "unknown".into())),
    };
    println!("cargo:rustc-env=OMP_DESKTOP_GUI_COMMIT={commit}");
    println!("cargo:rustc-env=OMP_DESKTOP_GUI_DIRTY={dirty}");
    let manifest_dir = std::path::PathBuf::from(
        std::env::var("CARGO_MANIFEST_DIR").expect("cargo sets CARGO_MANIFEST_DIR"),
    );
    let source_dir = manifest_dir
        .parent()
        .and_then(std::path::Path::parent)
        .expect("app/src-tauri has a repository root two levels up");
    println!(
        "cargo:rustc-env=OMP_DESKTOP_SOURCE_DIR={}",
        source_dir.display()
    );
    let release_notes = source_dir.join("release-notes.json");
    println!("cargo:rerun-if-changed={}", release_notes.display());
    let app_version = read_app_version(&release_notes).unwrap_or_else(|| "unknown".into());
    println!("cargo:rustc-env=OMP_DESKTOP_APP_VERSION={app_version}");
}

fn valid_commit(c: &str) -> Option<String> {
    let c = c.trim();
    (c.len() == 40 && c.bytes().all(|b| b.is_ascii_hexdigit())).then(|| c.to_ascii_lowercase())
}

/// Extracts the first release's `"version"` string from `release-notes.json` without a JSON crate.
fn read_app_version(path: &std::path::Path) -> Option<String> {
    let text = std::fs::read_to_string(path).ok()?;
    let after_releases = text.split("\"releases\"").nth(1)?;
    let after_version = after_releases.split("\"version\"").nth(1)?;
    let after_colon = after_version.split(':').nth(1)?.trim_start();
    let rest = after_colon.strip_prefix('"')?;
    let end = rest.find('"')?;
    let version = rest[..end].trim();
    (!version.is_empty()).then(|| version.to_owned())
}

/// `git` in the manifest dir; `None` without git or a repository.
fn git(args: &[&str]) -> Option<String> {
    let dir = std::env::var("CARGO_MANIFEST_DIR").ok()?;
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(&dir)
        .args(args)
        .output()
        .ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).trim().to_owned())
}

fn git_stamp() -> Option<(String, String)> {
    let commit = valid_commit(&git(&["rev-parse", "HEAD"])?)?;
    let dirty = match git(&["status", "--porcelain"]) {
        Some(s) if s.is_empty() => "false",
        Some(_) => "true",
        None => "unknown",
    };
    // Rerun when HEAD moves. `--git-path` resolves a worktree's `.git` file and shared refs; only
    // existing paths are watched (a missing one would rerun build.rs on every build).
    let manifest_dir = std::path::PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").ok()?);
    let mut watched = vec!["HEAD".to_owned(), "packed-refs".to_owned()];
    if let Some(head_ref) = git(&["symbolic-ref", "-q", "HEAD"]).filter(|r| !r.is_empty()) {
        watched.push(head_ref);
    }
    for name in watched {
        if let Some(rel) = git(&["rev-parse", "--git-path", &name]) {
            let path = manifest_dir.join(rel);
            if path.exists() {
                println!("cargo:rerun-if-changed={}", path.display());
            }
        }
    }
    Some((commit, dirty.to_owned()))
}
