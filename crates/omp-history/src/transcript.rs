//! Active-branch transcript reader (read-only).
//!
//! Mirrors OMP's cold load (`session-loader.ts` `parseSessionContent` + `buildSessionContext`
//! @ 2a2c6dcb): strip/fold the fixed title slot, require a leading session header, take the last
//! physical entry as the leaf and walk `parentId` to the root. Pass 1 records only
//! `id`/`parentId`/byte range per line; pass 2 fully parses just the branch lines.

use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};

use anyhow::{Context, bail};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use serde_json::{Map, Value, json};

use crate::{Store, record};

const MIB: u64 = 1024 * 1024;
const BLOB_PREFIX: &str = "blob:sha256:";
const READ_BUFFER: usize = 256 * 1024;

/// A single live-session blob lookup, using the same per-image bound as saved transcripts.
#[derive(Debug, serde::Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum ImageBlob {
    Resolved { data: String },
    Missing,
    TooLarge { size: u64 },
}

/// Reads one image from a host-authorized agent directory. No caller-supplied path is accepted
/// as a hash; missing, non-file and out-of-directory targets never become image data.
pub fn read_image_blob(agent_dir: &Path, hash: &str) -> anyhow::Result<ImageBlob> {
    if !is_blob_hash(hash) {
        bail!("image hash must be 64 lowercase hexadecimal characters");
    }
    let opts = TranscriptOptions::default();
    let resolver = BlobResolver::new(agent_dir.join("blobs"), opts);
    Ok(match resolver.read(hash) {
        Ok((_, data)) => ImageBlob::Resolved { data },
        Err(BlobFailure::Missing) => ImageBlob::Missing,
        Err(BlobFailure::TooLarge(size) | BlobFailure::BudgetExceeded(size)) => {
            ImageBlob::TooLarge { size }
        }
    })
}

/// Limits on inlined blob images, and an optional page of the branch.
#[derive(Debug, Clone, Copy)]
pub struct TranscriptOptions {
    /// Largest single blob image inlined (raw bytes).
    pub max_image_bytes: u64,
    /// Total raw blob bytes inlined across the returned entries.
    pub max_total_image_bytes: u64,
    /// Only this window of the active branch (`None`: the whole branch).
    pub page: Option<TranscriptPage>,
}

impl Default for TranscriptOptions {
    fn default() -> Self {
        Self {
            max_image_bytes: 8 * MIB,
            max_total_image_bytes: 48 * MIB,
            page: None,
        }
    }
}

/// Up to `limit` branch entries ending just before branch position `before` (default: after the
/// leaf), so readers can show the tail of a large session first and fetch earlier pages on demand.
#[derive(Debug, Clone, Copy)]
pub struct TranscriptPage {
    pub before: Option<usize>,
    pub limit: usize,
}

/// A session's logical header and (a window of) its saved active branch, root → leaf.
#[derive(Debug, serde::Serialize)]
pub struct Transcript {
    /// The `type:"session"` header with the title slot's `title`/`titleSource` folded in.
    pub header: Value,
    /// Branch entries verbatim (unknown types/fields preserved), blob images resolved.
    /// Unparseable branch lines are skipped, so this can be shorter than the window.
    pub entries: Vec<Value>,
    /// Branch position of the window's first entry (0 without a page).
    pub start: usize,
    /// Length of the whole active branch.
    pub total: usize,
}

/// Reads the saved active branch of the journal at `path`, which must be a `*.jsonl` file directly
/// inside a bucket directory of one of `stores`; blob images resolve against that store's
/// `<agent_dir>/blobs/`. With [`TranscriptOptions::page`], only that window is parsed and returned.
pub fn read_transcript(
    path: &Path,
    stores: &[Store],
    opts: TranscriptOptions,
) -> anyhow::Result<Transcript> {
    let (journal, store) = resolve_journal(path, stores)?;
    let file = File::open(&journal).with_context(|| format!("opening {}", journal.display()))?;
    let index =
        JournalIndex::build(&file).with_context(|| format!("reading {}", journal.display()))?;
    let branch = index.active_branch();
    let total = branch.len();
    let (start, end) = match opts.page {
        None => (0, total),
        Some(page) => {
            let end = page.before.map_or(total, |before| before.min(total));
            (end.saturating_sub(page.limit), end)
        }
    };
    let mut entries = index
        .read_entries(&file, &branch[start..end])
        .with_context(|| format!("reading {}", journal.display()))?;
    let mut blobs = BlobResolver::new(store.agent_dir.join("blobs"), opts);
    for entry in &mut entries {
        blobs.visit(entry);
    }
    Ok(Transcript {
        header: index.header,
        entries,
        start,
        total,
    })
}

/// Canonicalizes `path` and finds the store whose sessions root is its grandparent.
fn resolve_journal<'s>(path: &Path, stores: &'s [Store]) -> anyhow::Result<(PathBuf, &'s Store)> {
    if path.components().any(|c| c == Component::ParentDir) {
        bail!("session path must not contain '..': {}", path.display());
    }
    let canonical = fs::canonicalize(path)
        .with_context(|| format!("resolving session path {}", path.display()))?;
    let is_file = fs::metadata(&canonical).is_ok_and(|m| m.is_file());
    if !is_file || canonical.extension() != Some(OsStr::new("jsonl")) {
        bail!("not a session journal (*.jsonl file): {}", path.display());
    }
    let root = canonical
        .parent()
        .and_then(Path::parent)
        .with_context(|| format!("session path has no bucket directory: {}", path.display()))?;
    let store = stores
        .iter()
        .find(|store| fs::canonicalize(&store.sessions_root).is_ok_and(|r| r == root))
        .with_context(|| {
            format!(
                "session path is not directly inside a bucket of a known session store: {}",
                path.display()
            )
        })?;
    Ok((canonical, store))
}

/// Current title from the fixed-width first-line slot (`parseTitleSlotObject`).
struct TitleSlot {
    title: String,
    source: Option<String>,
}

impl TitleSlot {
    fn parse(line: &[u8]) -> Option<Self> {
        let Value::Object(slot) = record::parse_value(line)? else {
            return None;
        };
        if slot.get("type")?.as_str()? != "title" || slot.get("v")?.as_f64()? != 1.0 {
            return None;
        }
        let title = slot.get("title")?.as_str()?.to_owned();
        slot.get("updatedAt")?.as_str()?;
        slot.get("pad")?.as_str()?;
        let source = match slot.get("source") {
            None => None,
            Some(Value::String(s)) if s == "auto" || s == "user" => Some(s.clone()),
            Some(_) => return None,
        };
        Some(Self { title, source })
    }

    /// `applyTitleSlot`: the slot wins; an empty slot means no title.
    fn fold_into(self, header: &mut Value) {
        let Value::Object(header) = header else {
            return;
        };
        if self.title.is_empty() {
            header.remove("title");
        } else {
            header.insert("title".into(), Value::String(self.title));
        }
        match self.source {
            Some(source) => header.insert("titleSource".into(), Value::String(source)),
            None => header.remove("titleSource"),
        };
    }
}

struct EntryLoc {
    id: Option<String>,
    parent_id: Option<String>,
    offset: u64,
    len: usize,
}

struct JournalIndex {
    header: Value,
    /// Header `version` (absent ⇒ 1).
    version: f64,
    locs: Vec<EntryLoc>,
}

impl JournalIndex {
    fn build(file: &File) -> anyhow::Result<Self> {
        let mut reader = BufReader::with_capacity(READ_BUFFER, file);
        let mut line = Vec::new();
        let mut offset = 0u64;
        let mut first_line = true;
        let mut slot = None;
        let mut header: Option<Value> = None;
        let mut version = 1.0;
        let mut locs = Vec::new();
        loop {
            line.clear();
            let read = reader.read_until(b'\n', &mut line)?;
            if read == 0 {
                break;
            }
            let line_offset = offset;
            offset += read as u64;
            let record = line.strip_suffix(b"\n").unwrap_or(&line);
            let terminated = record.len() < line.len();
            if std::mem::take(&mut first_line)
                && terminated
                && let Some(parsed) = TitleSlot::parse(record)
            {
                slot = Some(parsed);
                continue;
            }
            if header.is_none() {
                // The first parseable record must be the header (malformed/blank lines skipped).
                let Some(value) = record::parse_value(record) else {
                    continue;
                };
                if value.get("type").and_then(Value::as_str) != Some("session")
                    || !value.get("id").is_some_and(Value::is_string)
                {
                    bail!("journal does not start with a valid session header");
                }
                version = value.get("version").and_then(Value::as_f64).unwrap_or(1.0);
                header = Some(value);
                continue;
            }
            if record.trim_ascii_start().first() != Some(&b'{') {
                continue;
            }
            let Some([kind, id, parent]) = record::pick_keys(record, &["type", "id", "parentId"])
            else {
                continue;
            };
            let id = match id {
                Some(Value::String(id)) => Some(id),
                _ => None,
            };
            if version < 2.0 {
                // v1 entries carry no ids; OMP's migration chains every non-header entry in order.
                if kind.as_ref().and_then(Value::as_str) == Some("session") {
                    continue;
                }
            } else if id.is_none() {
                continue;
            }
            let parent_id = match parent {
                Some(Value::String(parent)) if !parent.is_empty() => Some(parent),
                _ => None,
            };
            locs.push(EntryLoc {
                id,
                parent_id,
                offset: line_offset,
                len: record.len(),
            });
        }
        let mut header = header.context("journal has no session header")?;
        if let Some(slot) = slot {
            slot.fold_into(&mut header);
        }
        Ok(Self {
            header,
            version,
            locs,
        })
    }

    /// Indices of the saved active branch, root → leaf: the last entry, then `parentId` links
    /// until null/missing/repeated (later duplicates of an id win, like OMP's `byId` map).
    fn active_branch(&self) -> Vec<usize> {
        if self.version < 2.0 {
            return (0..self.locs.len()).collect();
        }
        let by_id: HashMap<&str, usize> = self
            .locs
            .iter()
            .enumerate()
            .filter_map(|(i, loc)| Some((loc.id.as_deref()?, i)))
            .collect();
        let mut path = Vec::new();
        let mut seen = HashSet::new();
        let mut current = self.locs.len().checked_sub(1);
        while let Some(i) = current {
            let loc = &self.locs[i];
            if !seen.insert(loc.id.as_deref()) {
                break;
            }
            path.push(i);
            current = loc
                .parent_id
                .as_deref()
                .and_then(|parent| by_id.get(parent).copied());
        }
        path.reverse();
        path
    }

    /// Parses the entries at `positions` (indices into `locs`), in order.
    fn read_entries(&self, file: &File, positions: &[usize]) -> anyhow::Result<Vec<Value>> {
        let mut reader = file;
        let mut buf = Vec::new();
        let mut entries = Vec::with_capacity(positions.len());
        for &i in positions {
            let loc = &self.locs[i];
            reader.seek(SeekFrom::Start(loc.offset))?;
            buf.clear();
            buf.resize(loc.len, 0);
            reader.read_exact(&mut buf)?;
            let Some(mut entry) = record::parse_value(&buf) else {
                tracing::debug!(offset = loc.offset, "skipping unparseable branch entry");
                continue;
            };
            if self.version < 3.0 {
                migrate_hook_message_role(&mut entry);
            }
            entries.push(entry);
        }
        Ok(entries)
    }
}

/// OMP's v2 → v3 migration renames the `hookMessage` role to `custom` (in memory only).
fn migrate_hook_message_role(entry: &mut Value) {
    if entry.get("type").and_then(Value::as_str) != Some("message") {
        return;
    }
    if let Some(Value::Object(message)) = entry.get_mut("message")
        && message.get("role").and_then(Value::as_str) == Some("hookMessage")
    {
        message.insert("role".into(), Value::String("custom".into()));
    }
}

fn is_blob_hash(hash: &str) -> bool {
    hash.len() == 64 && hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

enum BlobFailure {
    Missing,
    TooLarge(u64),
    BudgetExceeded(u64),
}

/// Inlines `blob:sha256:<hash>` image data from one store's blob dir, within size budgets.
struct BlobResolver {
    dir: PathBuf,
    max_image_bytes: u64,
    remaining: u64,
    /// hash → (raw size, base64) for repeated references.
    loaded: HashMap<String, (u64, String)>,
}

impl BlobResolver {
    fn new(dir: PathBuf, opts: TranscriptOptions) -> Self {
        Self {
            dir,
            max_image_bytes: opts.max_image_bytes,
            remaining: opts.max_total_image_bytes,
            loaded: HashMap::new(),
        }
    }

    fn visit(&mut self, value: &mut Value) {
        match value {
            Value::Object(map) => {
                if map.get("type").and_then(Value::as_str) == Some("image")
                    && let Some(hash) = map
                        .get("data")
                        .and_then(Value::as_str)
                        .and_then(|data| data.strip_prefix(BLOB_PREFIX))
                {
                    let hash = hash.to_owned();
                    self.resolve_image(map, hash);
                    return;
                }
                for child in map.values_mut() {
                    self.visit(child);
                }
            }
            Value::Array(items) => {
                for child in items {
                    self.visit(child);
                }
            }
            _ => {}
        }
    }

    fn resolve_image(&mut self, image: &mut Map<String, Value>, hash: String) {
        if !is_blob_hash(&hash) {
            let hash = if hash.is_empty() {
                Value::Null
            } else {
                Value::String(hash)
            };
            image.insert("blob".into(), json!({ "hash": hash, "status": "invalid" }));
            return;
        }
        match self.load(&hash) {
            Ok(encoded) => {
                image.insert("data".into(), Value::String(encoded));
            }
            Err(failure) => {
                let (status, size) = match failure {
                    BlobFailure::Missing => ("missing", None),
                    BlobFailure::TooLarge(size) => ("too_large", Some(size)),
                    BlobFailure::BudgetExceeded(size) => ("budget_exceeded", Some(size)),
                };
                let mut blob = json!({ "hash": hash, "status": status });
                if let Some(size) = size {
                    blob["size"] = size.into();
                }
                image.insert("data".into(), Value::String(String::new()));
                image.insert("blob".into(), blob);
            }
        }
    }

    fn load(&mut self, hash: &str) -> Result<String, BlobFailure> {
        if let Some((size, encoded)) = self.loaded.get(hash) {
            if *size > self.remaining {
                return Err(BlobFailure::BudgetExceeded(*size));
            }
            self.remaining -= size;
            return Ok(encoded.clone());
        }
        let (size, encoded) = self.read(hash)?;
        self.remaining -= size;
        self.loaded.insert(hash.to_owned(), (size, encoded.clone()));
        Ok(encoded)
    }

    fn read(&self, hash: &str) -> Result<(u64, String), BlobFailure> {
        // A hash is one filename, and even a symlink must stay directly inside this blob store.
        let dir = fs::canonicalize(&self.dir).map_err(|_| BlobFailure::Missing)?;
        let path = fs::canonicalize(dir.join(hash)).map_err(|_| BlobFailure::Missing)?;
        if path.parent() != Some(dir.as_path()) {
            return Err(BlobFailure::Missing);
        }
        let file = File::open(path).map_err(|_| BlobFailure::Missing)?;
        let size = match file.metadata() {
            Ok(meta) if meta.is_file() => meta.len(),
            _ => return Err(BlobFailure::Missing),
        };
        self.check(size)?;
        // Metadata can race a growing file. Never read more than the applicable budget + 1.
        let limit = self.max_image_bytes.min(self.remaining);
        let mut bytes = Vec::with_capacity(size as usize);
        file.take(limit.saturating_add(1))
            .read_to_end(&mut bytes)
            .map_err(|_| BlobFailure::Missing)?;
        let size = bytes.len() as u64;
        self.check(size)?;
        Ok((size, BASE64.encode(&bytes)))
    }

    fn check(&self, size: u64) -> Result<(), BlobFailure> {
        if size > self.max_image_bytes {
            Err(BlobFailure::TooLarge(size))
        } else if size > self.remaining {
            Err(BlobFailure::BudgetExceeded(size))
        } else {
            Ok(())
        }
    }
}
