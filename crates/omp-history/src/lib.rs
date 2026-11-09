//! Read-only index of OMP session journals for the desktop "Previous Sessions" list, plus an
//! active-branch transcript reader.
//!
//! Formats and listing semantics follow OMP @ 2a2c6dcb (`session-listing.ts`,
//! `session-loader.ts`, `session-title-slot.ts`, `blob-store.ts`). Nothing here writes, migrates,
//! creates directories or repairs `.bak` files.

mod record;
mod scan;
mod transcript;

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

pub use transcript::{
    ImageBlob, Transcript, TranscriptOptions, TranscriptPage, read_image_blob, read_transcript,
};

/// Profile name reported for the default store (`<base>/agent`).
pub const DEFAULT_PROFILE: &str = "default";

/// Files per scan worker before refresh fans out (OMP `SESSION_LIST_PARALLEL_THRESHOLD`).
const PARALLEL_THRESHOLD: usize = 64;
/// Upper bound on scan workers (OMP `SESSION_LIST_MAX_WORKERS`).
const MAX_WORKERS: usize = 16;

/// One OMP session store: a profile's agent dir and its root-of-buckets sessions dir.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Store {
    pub profile: String,
    pub sessions_root: PathBuf,
    pub agent_dir: PathBuf,
}

/// Session stores under the OMP base config root `base` (e.g. `C:\Users\x\.omp`; the caller
/// resolves `PI_CONFIG_DIR`): the default profile at `<base>/agent`, then each
/// `<base>/profiles/<name>/agent` sorted by name. Only stores whose `sessions` dir exists.
pub fn discover_stores(base: &Path) -> Vec<Store> {
    let mut stores = Vec::new();
    push_store(&mut stores, DEFAULT_PROFILE.to_owned(), base.join("agent"));
    if let Ok(entries) = fs::read_dir(base.join("profiles")) {
        let mut named: Vec<(String, PathBuf)> = entries
            .filter_map(Result::ok)
            .filter(|entry| entry.path().is_dir())
            .filter_map(|entry| {
                let name = entry.file_name().into_string().ok()?;
                Some((name, entry.path().join("agent")))
            })
            .collect();
        named.sort();
        for (name, agent_dir) in named {
            push_store(&mut stores, name, agent_dir);
        }
    }
    stores
}

fn push_store(stores: &mut Vec<Store>, profile: String, agent_dir: PathBuf) {
    let sessions_root = agent_dir.join("sessions");
    if sessions_root.is_dir() {
        stores.push(Store {
            profile,
            sessions_root,
            agent_dir,
        });
    }
}

/// One row of the Previous Sessions list.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviousSession {
    pub profile: String,
    pub path: String,
    pub session_id: String,
    /// Title slot title (wins) / header title / compaction short summary, else the first user
    /// prompt — sanitized like OMP's picker. `None` when all are empty.
    pub title: Option<String>,
    pub cwd: String,
    /// Modification time, epoch milliseconds.
    pub mtime: u64,
    pub size: u64,
}

/// Listing data derived from one scanned journal.
struct Listing {
    session_id: String,
    cwd: String,
    title: Option<String>,
    /// OMP `isEmptySession` (0-turn stub with no name or prompt).
    empty: bool,
    title_lower: String,
    cwd_lower: String,
}

impl From<scan::SessionScan> for Listing {
    fn from(scan: scan::SessionScan) -> Self {
        let empty = scan.is_empty_session();
        let title = scan.display_title();
        Self {
            title_lower: title.as_deref().unwrap_or_default().to_lowercase(),
            cwd_lower: scan.cwd.to_lowercase(),
            session_id: scan.id,
            cwd: scan.cwd,
            title,
            empty,
        }
    }
}

/// A cached journal: stat identity plus its listing (`None` = not a valid session).
struct FileRecord {
    path: PathBuf,
    profile: String,
    modified: SystemTime,
    size: u64,
    listing: Option<Listing>,
}

impl FileRecord {
    fn to_previous_session(&self, listing: &Listing) -> PreviousSession {
        let mtime = self
            .modified
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX));
        PreviousSession {
            profile: self.profile.clone(),
            path: self.path.to_string_lossy().into_owned(),
            session_id: listing.session_id.clone(),
            title: listing.title.clone(),
            cwd: listing.cwd.clone(),
            mtime,
            size: self.size,
        }
    }
}

/// Incrementally refreshed index over every store under one OMP base root.
pub struct HistoryIndex {
    base: PathBuf,
    /// Additional roots-of-buckets indexed alongside the discovered stores (isolated test hosts).
    extra_stores: Vec<Store>,
    stores: Vec<Store>,
    files: HashMap<PathBuf, Arc<FileRecord>>,
    /// Non-empty sessions, newest first.
    listed: Vec<Arc<FileRecord>>,
}

impl HistoryIndex {
    /// Creates an empty index; call [`HistoryIndex::refresh`] to populate it.
    pub fn new(base: PathBuf) -> Self {
        Self {
            base,
            extra_stores: Vec::new(),
            stores: Vec::new(),
            files: HashMap::new(),
            listed: Vec::new(),
        }
    }

    /// Also index these stores (each `sessions_root` is a root of bucket dirs, scanned with the
    /// same `*/*.jsonl` rule). Missing roots are skipped at refresh time.
    pub fn with_extra_stores(mut self, extra: Vec<Store>) -> Self {
        self.extra_stores = extra;
        self
    }

    /// Re-discovers stores and enumerates `<sessions_root>/*/*.jsonl` (direct bucket dirs only,
    /// so subagent journals under artifact dirs never appear). Files whose (mtime, size) are
    /// unchanged reuse their cached scan; vanished files are dropped. Read-only.
    pub fn refresh(&mut self) {
        self.stores = discover_stores(&self.base);
        self.stores.extend(
            self.extra_stores
                .iter()
                .filter(|s| s.sessions_root.is_dir())
                .cloned(),
        );
        let candidates: Vec<(&str, PathBuf)> = self
            .stores
            .iter()
            .flat_map(|store| {
                session_files(&store.sessions_root)
                    .into_iter()
                    .map(|path| (store.profile.as_str(), path))
            })
            .collect();
        let previous = std::mem::take(&mut self.files);
        let load = |(profile, path): &(&str, PathBuf)| load_record(profile, path, &previous);

        let workers = worker_count(candidates.len());
        let records: Vec<Arc<FileRecord>> = if workers <= 1 {
            candidates.iter().filter_map(load).collect()
        } else {
            let chunk = candidates.len().div_ceil(workers);
            std::thread::scope(|scope| {
                let handles: Vec<_> = candidates
                    .chunks(chunk)
                    .map(|part| {
                        scope.spawn(move || part.iter().filter_map(load).collect::<Vec<_>>())
                    })
                    .collect();
                handles
                    .into_iter()
                    .flat_map(|handle| {
                        handle
                            .join()
                            .unwrap_or_else(|e| std::panic::resume_unwind(e))
                    })
                    .collect()
            })
        };

        let mut listed: Vec<Arc<FileRecord>> = records
            .iter()
            .filter(|record| record.listing.as_ref().is_some_and(|l| !l.empty))
            .cloned()
            .collect();
        listed.sort_by(|a, b| {
            b.modified
                .cmp(&a.modified)
                .then_with(|| b.path.cmp(&a.path))
        });
        self.listed = listed;
        self.files = records
            .into_iter()
            .map(|record| (record.path.clone(), record))
            .collect();
    }

    /// Stores found by the last refresh.
    pub fn stores(&self) -> &[Store] {
        &self.stores
    }

    /// Journal of `session_id` among the files found by the last refresh, including empty stubs
    /// (newest wins when several files carry the id).
    pub fn path_for_session_id(&self, session_id: &str) -> Option<PathBuf> {
        self.files
            .values()
            .filter(|r| {
                r.listing
                    .as_ref()
                    .is_some_and(|l| l.session_id == session_id)
            })
            .max_by(|a, b| {
                a.modified
                    .cmp(&b.modified)
                    .then_with(|| a.path.cmp(&b.path))
            })
            .map(|r| r.path.clone())
    }

    /// Newest-first page of non-empty sessions not in `exclude_session_ids`, filtered by a
    /// case-insensitive substring `query` on title or cwd (trimmed; empty ⇒ no filter). Returns the
    /// page and the total number of matches.
    pub fn list(
        &self,
        query: Option<&str>,
        exclude_session_ids: &HashSet<String>,
        offset: usize,
        limit: usize,
    ) -> (Vec<PreviousSession>, usize) {
        let needle = query
            .map(str::trim)
            .filter(|q| !q.is_empty())
            .map(str::to_lowercase);
        let mut page = Vec::new();
        let mut total = 0;
        for record in &self.listed {
            let Some(listing) = &record.listing else {
                continue;
            };
            if exclude_session_ids.contains(&listing.session_id) {
                continue;
            }
            if let Some(needle) = &needle
                && !listing.title_lower.contains(needle.as_str())
                && !listing.cwd_lower.contains(needle.as_str())
            {
                continue;
            }
            if total >= offset && page.len() < limit {
                page.push(record.to_previous_session(listing));
            }
            total += 1;
        }
        (page, total)
    }
}

fn worker_count(files: usize) -> usize {
    if files <= PARALLEL_THRESHOLD {
        return 1;
    }
    let cpus = std::thread::available_parallelism().map_or(1, usize::from);
    MAX_WORKERS
        .min(cpus)
        .min(files.div_ceil(PARALLEL_THRESHOLD))
}

/// `<root>/*/*.jsonl` like OMP's `Bun.Glob("*/*.jsonl")`: non-dot entries, real (non-symlink)
/// bucket directories and regular files only.
fn session_files(root: &Path) -> Vec<PathBuf> {
    let Ok(buckets) = fs::read_dir(root) else {
        return Vec::new();
    };
    let mut files = Vec::new();
    for bucket in buckets.filter_map(Result::ok) {
        if is_dot_name(&bucket.file_name()) || !bucket.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        let Ok(entries) = fs::read_dir(bucket.path()) else {
            continue;
        };
        for entry in entries.filter_map(Result::ok) {
            let name = entry.file_name();
            let is_journal = name
                .to_str()
                .is_some_and(|n| n.ends_with(".jsonl") && !n.starts_with('.'));
            if is_journal && entry.file_type().is_ok_and(|t| t.is_file()) {
                files.push(entry.path());
            }
        }
    }
    files
}

fn is_dot_name(name: &std::ffi::OsStr) -> bool {
    name.as_encoded_bytes().first() == Some(&b'.')
}

/// Stats `path` (opening it, so NTFS reports the live size of files being appended) and reuses
/// the previous scan when the stat identity is unchanged.
fn load_record(
    profile: &str,
    path: &Path,
    previous: &HashMap<PathBuf, Arc<FileRecord>>,
) -> Option<Arc<FileRecord>> {
    let meta = fs::metadata(path).ok().filter(fs::Metadata::is_file)?;
    let modified = meta.modified().ok()?;
    let size = meta.len();
    if let Some(prev) = previous.get(path)
        && prev.modified == modified
        && prev.size == size
        && prev.profile == profile
    {
        return Some(Arc::clone(prev));
    }
    match scan::scan_session_file(path, size) {
        Ok(scan) => Some(Arc::new(FileRecord {
            path: path.to_owned(),
            profile: profile.to_owned(),
            modified,
            size,
            listing: scan.map(Listing::from),
        })),
        Err(err) => {
            tracing::debug!(path = %path.display(), %err, "skipping unreadable session journal");
            None
        }
    }
}
