//! Debounced recursive file watching for the selected session's workspace roots.
//!
//! `ReadDirectoryChangesW` (via `notify`) blocks in the kernel; the debounce thread blocks on its
//! channel, so an idle workspace costs no CPU. Paths ignored by the root `.gitignore` (build
//! output, `node_modules`, …) and git internals other than the index/HEAD/refs are dropped.

use std::{
    collections::{BTreeSet, HashMap},
    path::{Path, PathBuf},
    sync::mpsc::{self, RecvTimeoutError},
    time::{Duration, Instant},
};

use ignore::gitignore::{Gitignore, GitignoreBuilder};
use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use parking_lot::Mutex;
use serde::Serialize;
use tauri::{AppHandle, Emitter, EventTarget, Runtime, State};

use super::{
    MAIN_WEBVIEW, PanesState,
    error::{CmdError, CmdResult},
    fs::blocking,
    paths::{canonical_root, to_relative},
};

/// Quiet period that coalesces bursts (saves, checkouts, builds) into one UI event.
const DEBOUNCE: Duration = Duration::from_millis(200);
/// Upper bound on the burst window so a continuous stream still produces periodic updates.
const MAX_BATCH_WINDOW: Duration = Duration::from_secs(2);
/// Paths reported per event; beyond this the event carries `overflow: true` instead.
const MAX_PATHS: usize = 256;
pub const FS_CHANGED_EVENT: &str = "panes:fs-changed";

#[derive(Default)]
pub struct Watchers(Mutex<HashMap<PathBuf, RecommendedWatcher>>);

impl Watchers {
    /// Stops the watchers whose canonical root matches `stop` (a folder about to be deleted: an
    /// open watch handle on Windows keeps the directory from going away).
    pub(super) fn stop_where(&self, mut stop: impl FnMut(&Path) -> bool) {
        let stopped: Vec<_> = {
            let mut watchers = self.0.lock();
            let roots: Vec<PathBuf> = watchers
                .keys()
                .filter(|r| stop(r.as_path()))
                .cloned()
                .collect();
            roots
                .into_iter()
                .filter_map(|r| watchers.remove(&r))
                .collect()
        };
        drop(stopped);
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct FsChanged {
    /// Canonical root as returned by `fs_watch`.
    root: String,
    /// Changed paths (`/`-separated, relative to `root`), excluding ignored files.
    paths: Vec<String>,
    /// More changes than `MAX_PATHS`, or the OS dropped events: treat everything as stale.
    overflow: bool,
    /// The index, HEAD or refs changed (commit, stage, checkout).
    git: bool,
}

fn build_ignore(root: &Path) -> Gitignore {
    let mut builder = GitignoreBuilder::new(root);
    builder.add(root.join(".gitignore"));
    builder.add(root.join(".git").join("info").join("exclude"));
    builder.build().unwrap_or_else(|_| Gitignore::empty())
}

enum Classified {
    Drop,
    Git,
    Path(String),
}

fn classify(root: &Path, ignore: &Gitignore, path: &Path) -> Classified {
    let Some(rel) = to_relative(root, path) else {
        return Classified::Drop;
    };
    if rel.is_empty() {
        return Classified::Drop;
    }
    if let Some(git_rel) = rel.strip_prefix(".git/").or((rel == ".git").then_some("")) {
        let meaningful = matches!(git_rel, "index" | "HEAD" | "packed-refs" | "MERGE_HEAD")
            || git_rel.starts_with("refs/");
        return if meaningful {
            Classified::Git
        } else {
            Classified::Drop
        };
    }
    let is_dir = path.is_dir();
    if ignore.matched_path_or_any_parents(path, is_dir).is_ignore() {
        Classified::Drop
    } else {
        Classified::Path(rel)
    }
}

fn run_debouncer<R: Runtime>(
    app: AppHandle<R>,
    root: PathBuf,
    events: mpsc::Receiver<notify::Result<notify::Event>>,
) {
    let root_display = root.to_string_lossy().into_owned();
    let mut ignore = build_ignore(&root);
    // `recv` fails once the watcher (the only sender) is dropped by `fs_watch`/`fs_unwatch`.
    while let Ok(first) = events.recv() {
        let started = Instant::now();
        let mut batch = vec![first];
        loop {
            let remaining = MAX_BATCH_WINDOW.saturating_sub(started.elapsed());
            match events.recv_timeout(DEBOUNCE.min(remaining)) {
                Ok(event) => batch.push(event),
                Err(RecvTimeoutError::Timeout) => break,
                Err(RecvTimeoutError::Disconnected) => return,
            }
            if remaining.is_zero() {
                break;
            }
        }

        let mut paths = BTreeSet::new();
        let mut overflow = false;
        let mut git = false;
        let changed: Vec<PathBuf> = batch
            .into_iter()
            .filter_map(|event| match event {
                Ok(event) if matches!(event.kind, EventKind::Access(_)) => None,
                Ok(event) => {
                    if event.need_rescan() {
                        overflow = true;
                    }
                    Some(event.paths)
                }
                Err(_) => {
                    overflow = true;
                    None
                }
            })
            .flatten()
            .collect();
        if changed.iter().any(|p| {
            p.file_name()
                .is_some_and(|n| n == ".gitignore" || n == "exclude")
        }) {
            ignore = build_ignore(&root);
        }
        for path in &changed {
            match classify(&root, &ignore, path) {
                Classified::Drop => {}
                Classified::Git => git = true,
                Classified::Path(rel) => {
                    if paths.len() < MAX_PATHS {
                        paths.insert(rel);
                    } else {
                        overflow = true;
                    }
                }
            }
        }
        if paths.is_empty() && !overflow && !git {
            continue;
        }
        let payload = FsChanged {
            root: root_display.clone(),
            paths: paths.into_iter().collect(),
            overflow,
            git,
        };
        let _ = app.emit_to(
            EventTarget::webview(MAIN_WEBVIEW),
            FS_CHANGED_EVENT,
            payload,
        );
    }
}

fn start_watcher<R: Runtime>(app: &AppHandle<R>, root: &Path) -> CmdResult<RecommendedWatcher> {
    let (tx, rx) = mpsc::channel();
    let mut watcher = notify::recommended_watcher(tx)
        .map_err(|e| CmdError::new("watch_failed", e.to_string()))?;
    watcher
        .watch(root, RecursiveMode::Recursive)
        .map_err(|e| CmdError::new("watch_failed", format!("{}: {e}", root.display())))?;
    let app = app.clone();
    let root = root.to_path_buf();
    std::thread::Builder::new()
        .name("panes-fs-watch".into())
        .spawn(move || run_debouncer(app, root, rx))
        .map_err(|e| CmdError::io("spawn watcher thread", e))?;
    Ok(watcher)
}

/// Replaces the watched set with `roots` (idempotent, so a reloaded UI simply re-declares it).
/// Returns the canonical roots in input order; `panes:fs-changed` events carry these strings.
#[tauri::command]
pub async fn fs_watch<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, PanesState>,
    roots: Vec<String>,
) -> CmdResult<Vec<String>> {
    let canonical = blocking(move || {
        roots
            .iter()
            .map(|root| canonical_root(root))
            .collect::<CmdResult<Vec<_>>>()
    })
    .await?;
    let mut watchers = state.watchers.0.lock();
    watchers.retain(|root, _| canonical.contains(root));
    for root in &canonical {
        if !watchers.contains_key(root) {
            let watcher = start_watcher(&app, root)?;
            watchers.insert(root.clone(), watcher);
        }
    }
    Ok(canonical
        .iter()
        .map(|root| root.to_string_lossy().into_owned())
        .collect())
}

/// Stops all watching.
#[tauri::command]
pub async fn fs_unwatch(state: State<'_, PanesState>) -> CmdResult<()> {
    let dropped: Vec<_> = state.watchers.0.lock().drain().collect();
    drop(dropped);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_paths() {
        let root = std::env::temp_dir().join(format!("omp-panes-watch-{}", std::process::id()));
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::write(root.join(".gitignore"), "target/\n*.log\n").unwrap();
        let ignore = build_ignore(&root);
        let cases = [
            ("src/main.rs", Some("src/main.rs")),
            ("target/debug/x.o", None),
            ("app.log", None),
            (".git/index", Some("<git>")),
            (".git/refs/heads/main", Some("<git>")),
            (".git/objects/ab/cdef", None),
        ];
        for (rel, expected) in cases {
            let got = match classify(&root, &ignore, &root.join(rel)) {
                Classified::Drop => None,
                Classified::Git => Some("<git>".to_owned()),
                Classified::Path(p) => Some(p),
            };
            assert_eq!(got.as_deref(), expected, "{rel}");
        }
        std::fs::remove_dir_all(&root).unwrap();
    }
}
