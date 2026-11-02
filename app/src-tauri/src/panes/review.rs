//! Branch-only review identity: immutable base blobs plus an exact working-tree snapshot.
//! No timestamp/size cache is trusted, and command failures never mean a missing base file.

use std::{collections::HashMap, path::Path};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::{
    error::{CmdError, CmdResult},
    fs::{
        FileContent, MAX_TEXT_BYTES, read_file, read_file_with_digest, read_raw_file, version_of,
    },
    git::{DiffSide, FileDiff},
    paths::{canonical_root, join_relative, resolve},
    process::git,
    text,
};

const MAX_ENTRIES: usize = 200;
const BYTE_BUDGET: u64 = 64 * 1024 * 1024;
const TREE_CHUNK: usize = 100;
// Leave room for executable, cwd and fixed arguments under Windows' command-line limit.
const TREE_PATH_BYTES: usize = 24 * 1024;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReviewEntry {
    pub path: String,
    pub orig_path: Option<String>,
    pub status: char,
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Unavailable {
    Binary,
    TooLarge,
    Symlink,
    Submodule,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ReviewIdentity {
    Token { token: String },
    Unavailable { reason: Unavailable },
    Error { message: String },
    // Only the token-only batch can produce this variant.
    Deferred,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchReviewToken {
    pub entry: ReviewEntry,
    pub identity: ReviewIdentity,
}

#[derive(Clone, Debug)]
enum BaseSide {
    Absent,
    Entry {
        mode: String,
        oid: String,
        size: u64,
    },
}

enum SideKey {
    Absent,
    Blob {
        mode: String,
        oid: String,
    },
    File {
        git_mode: &'static str,
        executable: bool,
        digest: [u8; 32],
    },
}

struct Snapshot {
    side: Option<DiffSide>,
    key: SideKey,
    unavailable: Option<Unavailable>,
    version: Option<String>,
}

impl Snapshot {
    fn absent(selected: bool) -> Self {
        Self {
            side: selected.then_some(DiffSide::Missing),
            key: SideKey::Absent,
            unavailable: None,
            version: None,
        }
    }
}

fn validate_base(merge_base: &str) -> CmdResult<()> {
    if !(4..=64).contains(&merge_base.len()) || !merge_base.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(CmdError::invalid(format!(
            "invalid commit id: {merge_base}"
        )));
    }
    Ok(())
}

fn validate_entry(top: &Path, entry: &ReviewEntry) -> CmdResult<()> {
    if !matches!(entry.status, 'A' | 'M' | 'D' | 'R' | 'T' | 'U')
        || entry.path.is_empty()
        || entry.orig_path.as_deref() == Some("")
    {
        return Err(CmdError::invalid("invalid Branch review entry"));
    }
    resolve(top, &entry.path)?;
    if let Some(orig) = &entry.orig_path {
        resolve(top, orig)?;
    }
    Ok(())
}

fn base_path(entry: &ReviewEntry) -> &str {
    entry.orig_path.as_deref().unwrap_or(&entry.path)
}

fn path_chunk_end(paths: &[&str], start: usize) -> usize {
    let mut end = start;
    let mut path_bytes = 0;
    while end < paths.len() && end - start < TREE_CHUNK {
        // The current-mode lookup passes a literal include and descendant exclusion per path.
        let next = paths[end].len().saturating_mul(6) + 96;
        if end > start && path_bytes + next > TREE_PATH_BYTES {
            break;
        }
        path_bytes += next;
        end += 1;
    }
    end
}

/// Excludes only real descendants of `path`. Glob specials are escaped as one-character
/// classes, never with backslashes: Git for Windows normalizes pathspec backslashes into
/// directory separators, which would silently stop excluding descendants.
fn descendant_exclusion(path: &str) -> String {
    let mut pattern = String::with_capacity(path.len() + 24);
    pattern.push_str(":(exclude,glob)");
    for character in path.chars() {
        match character {
            '\\' => pattern.push_str("[\\\\]"),
            '*' | '?' | '[' | ']' => {
                pattern.push('[');
                pattern.push(character);
                pattern.push(']');
            }
            _ => pattern.push(character),
        }
    }
    pattern.push_str("/**");
    pattern
}

/// Index modes also identify Windows-emulated links, whose disk entries are regular files.
/// One bounded lookup per chunk covers committed, staged and unmerged entries alike.
fn current_modes(top: &Path, paths: &[&str]) -> CmdResult<HashMap<String, &'static str>> {
    let mut result = HashMap::with_capacity(paths.len());
    let mut start = 0;
    while start < paths.len() {
        let mut end = path_chunk_end(paths, start);
        // Descendant exclusions must not hide another explicitly requested entry.
        for next in start + 1..end {
            if paths[start..next].iter().any(|previous| {
                previous
                    .strip_prefix(paths[next])
                    .is_some_and(|tail| tail.starts_with('/'))
                    || paths[next]
                        .strip_prefix(*previous)
                        .is_some_and(|tail| tail.starts_with('/'))
            }) {
                end = next;
                break;
            }
        }
        let chunk = &paths[start..end];
        let mut args = vec![
            "ls-files".to_owned(),
            "--stage".into(),
            "-z".into(),
            "--".into(),
        ];
        args.extend(chunk.iter().map(|path| format!(":(literal){path}")));
        // A trailing-slash literal exclusion also matches a gitlink itself, because Git
        // treats it as a directory. Require a real descendant via a fully escaped glob.
        // This still bounds ordinary directory lookups without dropping exact mode160000.
        args.extend(chunk.iter().map(|path| descendant_exclusion(path)));
        let cap = chunk
            .iter()
            .map(|path| 4 * (path.len() + 256))
            .sum::<usize>();
        let out = git(top, &args, cap)?;
        if !out.ok() {
            return Err(out.into_error("read Branch current Git modes"));
        }
        for record in out
            .stdout
            .split(|byte| *byte == 0)
            .filter(|record| !record.is_empty())
        {
            let tab = record
                .iter()
                .position(|byte| *byte == b'\t')
                .ok_or_else(|| CmdError::new("git_failed", "malformed ls-files record"))?;
            let path = std::str::from_utf8(&record[tab + 1..])
                .map_err(|_| CmdError::new("git_failed", "non-UTF-8 ls-files path"))?;
            if !chunk.contains(&path) {
                return Err(CmdError::new(
                    "git_failed",
                    format!("unexpected ls-files path: {path}"),
                ));
            }
            let header = std::str::from_utf8(&record[..tab])
                .map_err(|_| CmdError::new("git_failed", "malformed ls-files header"))?;
            let mut fields = header.split_whitespace();
            let mode = match fields.next() {
                Some("100644") => "100644",
                Some("100755") => "100755",
                Some("120000") => "120000",
                Some("160000") => "160000",
                _ => return Err(CmdError::new("git_failed", "unsupported current Git mode")),
            };
            let oid = fields.next().unwrap_or("");
            let stage = fields.next().unwrap_or("");
            if oid.is_empty()
                || !oid.bytes().all(|byte| byte.is_ascii_hexdigit())
                || !matches!(stage, "0" | "1" | "2" | "3")
                || fields.next().is_some()
            {
                return Err(CmdError::new("git_failed", "malformed current Git entry"));
            }
            // Any unsupported conflict stage makes this path unavailable; otherwise retain
            // executable mode if any stage declares it, independently of platform support.
            let existing = result.entry(path.to_owned()).or_insert(mode);
            if mode == "120000"
                || (*existing != "120000" && mode == "160000")
                || (!matches!(*existing, "120000" | "160000") && mode == "100755")
            {
                *existing = mode;
            }
        }
        start = end;
    }
    Ok(result)
}

/// A successful empty literal ls-tree result is the ONLY proof of base-side absence.
fn base_entries(
    top: &Path,
    merge_base: &str,
    paths: &[&str],
) -> CmdResult<HashMap<String, BaseSide>> {
    let mut result = HashMap::with_capacity(paths.len());
    let mut start = 0;
    while start < paths.len() {
        let end = path_chunk_end(paths, start);
        let chunk = &paths[start..end];
        let mut args = vec![
            "ls-tree".to_owned(),
            "-z".into(),
            "-l".into(),
            "--full-tree".into(),
            merge_base.into(),
            "--".into(),
        ];
        args.extend(chunk.iter().map(|path| format!(":(literal){path}")));
        let cap = chunk.iter().map(|p| p.len() + 256).sum::<usize>();
        let out = git(top, &args, cap)?;
        if !out.ok() {
            return Err(out.into_error("read Branch base tree"));
        }
        for path in chunk {
            result.entry((*path).to_owned()).or_insert(BaseSide::Absent);
        }
        for record in out.stdout.split(|b| *b == 0).filter(|r| !r.is_empty()) {
            let tab = record
                .iter()
                .position(|b| *b == b'\t')
                .ok_or_else(|| CmdError::new("git_failed", "malformed ls-tree record"))?;
            let path = std::str::from_utf8(&record[tab + 1..])
                .map_err(|_| CmdError::new("git_failed", "non-UTF-8 ls-tree path"))?;
            // Reject unexpected descendants rather than accidentally hashing another path.
            if !chunk.contains(&path) {
                return Err(CmdError::new(
                    "git_failed",
                    format!("unexpected ls-tree path: {path}"),
                ));
            }
            let header = std::str::from_utf8(&record[..tab])
                .map_err(|_| CmdError::new("git_failed", "malformed ls-tree header"))?;
            let mut fields = header.split_whitespace();
            let mode = fields.next().unwrap_or("");
            let kind = fields.next().unwrap_or("");
            let oid = fields.next().unwrap_or("");
            let size = fields.next().unwrap_or("");
            if !matches!(
                (mode, kind),
                ("100644" | "100755" | "120000", "blob")
                    | ("160000", "commit")
                    | ("040000", "tree")
            ) || oid.is_empty()
                || !oid.bytes().all(|b| b.is_ascii_hexdigit())
                || fields.next().is_some()
            {
                return Err(CmdError::new(
                    "git_failed",
                    "unsupported or malformed ls-tree entry",
                ));
            }
            let size = if kind == "blob" {
                size.parse()
                    .map_err(|_| CmdError::new("git_failed", "invalid blob size"))?
            } else {
                0
            };
            result.insert(
                path.to_owned(),
                BaseSide::Entry {
                    mode: mode.to_owned(),
                    oid: oid.to_owned(),
                    size,
                },
            );
        }
        start = end;
    }
    Ok(result)
}

// Match text::decode's renderability without allocating or decoding batch text.
fn renderable(bytes: &[u8]) -> bool {
    if let Some(rest) = bytes.strip_prefix(b"\xef\xbb\xbf") {
        return std::str::from_utf8(rest).is_ok();
    }
    let utf16 = bytes
        .strip_prefix(b"\xff\xfe")
        .map(|rest| (rest, true))
        .or_else(|| bytes.strip_prefix(b"\xfe\xff").map(|rest| (rest, false)));
    if let Some((rest, little)) = utf16 {
        let (pairs, trailing) = rest.as_chunks::<2>();
        return trailing.is_empty()
            && char::decode_utf16(pairs.iter().map(|&pair| {
                if little {
                    u16::from_le_bytes(pair)
                } else {
                    u16::from_be_bytes(pair)
                }
            }))
            .all(|c| c.is_ok());
    }
    !bytes[..bytes.len().min(8000)].contains(&0)
}

fn bytes_side(bytes: &[u8]) -> DiffSide {
    match text::decode(bytes) {
        Some(decoded) => DiffSide::Text {
            text: decoded.text,
            eol: decoded.eol,
            encoding: decoded.encoding,
        },
        None => DiffSide::Binary {
            size: bytes.len() as u64,
        },
    }
}

fn base_snapshot(
    top: &Path,
    base: &BaseSide,
    selected: bool,
    budget: &mut u64,
) -> CmdResult<Snapshot> {
    let BaseSide::Entry { mode, oid, size } = base else {
        return Ok(Snapshot::absent(selected));
    };
    if mode == "040000" {
        return Ok(Snapshot::absent(selected));
    }
    let unsupported = match mode.as_str() {
        "120000" => Some(Unavailable::Symlink),
        "160000" => Some(Unavailable::Submodule),
        _ => None,
    };
    let key = SideKey::Blob {
        mode: mode.clone(),
        oid: oid.clone(),
    };
    if unsupported == Some(Unavailable::Submodule) {
        return Ok(Snapshot {
            side: selected.then_some(DiffSide::Binary { size: *size }),
            key,
            unavailable: unsupported,
            version: None,
        });
    }
    if *size > MAX_TEXT_BYTES {
        return Ok(Snapshot {
            side: selected.then_some(DiffSide::TooLarge {
                size: *size,
                limit: MAX_TEXT_BYTES,
            }),
            key,
            unavailable: unsupported.or(Some(Unavailable::TooLarge)),
            version: None,
        });
    }
    if !selected && unsupported.is_some() {
        return Ok(Snapshot {
            side: None,
            key,
            unavailable: unsupported,
            version: None,
        });
    }
    if *size > *budget {
        return Err(CmdError::new(
            "review_deferred",
            "review byte budget exhausted",
        ));
    }
    let out = git(top, ["cat-file", "blob", oid], *size as usize)?;
    if !out.ok() {
        return Err(out.into_error("read confirmed Branch base blob"));
    }
    *budget -= out.stdout.len() as u64;
    if out.stdout.len() as u64 != *size {
        return Err(CmdError::new("git_failed", "Branch base blob size changed"));
    }
    let unavailable =
        unsupported.or_else(|| (!renderable(&out.stdout)).then_some(Unavailable::Binary));
    Ok(Snapshot {
        side: selected.then(|| bytes_side(&out.stdout)),
        key,
        unavailable,
        version: None,
    })
}

#[cfg(unix)]
fn executable(metadata: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::PermissionsExt;
    metadata.permissions().mode() & 0o111 != 0
}

#[cfg(not(unix))]
fn executable(_: &std::fs::Metadata) -> bool {
    false
}

fn worktree_snapshot(
    top: &Path,
    entry: &ReviewEntry,
    git_mode: Option<&'static str>,
    selected: bool,
    budget: &mut u64,
) -> CmdResult<Snapshot> {
    let lexical = join_relative(top, &entry.path)?;
    let file = resolve(top, &entry.path)?;
    let metadata = match std::fs::symlink_metadata(&lexical) {
        Ok(metadata) => metadata,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let mut absent = Snapshot::absent(selected);
            absent.unavailable = match git_mode {
                Some("120000") => Some(Unavailable::Symlink),
                Some("160000") => Some(Unavailable::Submodule),
                _ => None,
            };
            return Ok(absent);
        }
        Err(e) => return Err(CmdError::io(&entry.path, e)),
    };
    let symlink = metadata.file_type().is_symlink() || git_mode == Some("120000");
    if git_mode == Some("160000") || metadata.is_dir() || (!metadata.is_file() && !symlink) {
        return Ok(Snapshot {
            side: selected.then_some(DiffSide::Binary {
                size: metadata.len(),
            }),
            key: SideKey::Absent,
            unavailable: Some(Unavailable::Submodule),
            version: None,
        });
    }
    if symlink && !selected {
        return Ok(Snapshot {
            side: None,
            key: SideKey::Absent,
            unavailable: Some(Unavailable::Symlink),
            version: None,
        });
    }
    // A broken leaf link is still a link, never a confirmed-absent worktree file.
    if symlink {
        match std::fs::metadata(&file) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(Snapshot {
                    side: Some(DiffSide::Binary {
                        size: metadata.len(),
                    }),
                    key: SideKey::Absent,
                    unavailable: Some(Unavailable::Symlink),
                    version: None,
                });
            }
            Err(error) => return Err(CmdError::io(&entry.path, error)),
            Ok(target) if !target.is_file() => {
                return Ok(Snapshot {
                    side: Some(DiffSide::Binary { size: target.len() }),
                    key: SideKey::Absent,
                    unavailable: Some(Unavailable::Symlink),
                    version: None,
                });
            }
            Ok(_) => {}
        }
    }
    if selected {
        let (content, digest, executable) = if symlink {
            (read_file(&file, &entry.path)?, None, false)
        } else {
            let snapshot = read_file_with_digest(&file, &entry.path, budget)?;
            (
                snapshot.content,
                snapshot.digest,
                executable(&snapshot.metadata),
            )
        };
        let (side, version, unavailable) = match content {
            FileContent::Text {
                text,
                eol,
                encoding,
                version,
                ..
            } => (
                DiffSide::Text {
                    text,
                    eol,
                    encoding,
                },
                version,
                None,
            ),
            FileContent::Binary { size, version } => (
                DiffSide::Binary { size },
                version,
                Some(Unavailable::Binary),
            ),
            FileContent::TooLarge {
                size,
                limit,
                version,
            } => (
                DiffSide::TooLarge { size, limit },
                version,
                Some(Unavailable::TooLarge),
            ),
        };
        let key = digest.map_or(SideKey::Absent, |digest| SideKey::File {
            git_mode: git_mode.unwrap_or(if executable { "100755" } else { "100644" }),
            executable,
            digest,
        });
        return Ok(Snapshot {
            side: Some(side),
            key,
            unavailable: if symlink {
                Some(Unavailable::Symlink)
            } else {
                unavailable
            },
            version: Some(version),
        });
    }
    let raw = read_raw_file(&file, &entry.path, budget)?;
    let version = Some(version_of(&raw.metadata));
    let Some(bytes) = raw.bytes else {
        return Ok(Snapshot {
            side: None,
            key: SideKey::Absent,
            unavailable: Some(Unavailable::TooLarge),
            version,
        });
    };
    let unavailable = (!renderable(&bytes)).then_some(Unavailable::Binary);
    let key = if unavailable.is_none() {
        SideKey::File {
            git_mode: git_mode.unwrap_or(if executable(&raw.metadata) {
                "100755"
            } else {
                "100644"
            }),
            executable: executable(&raw.metadata),
            digest: Sha256::digest(&bytes).into(),
        }
    } else {
        SideKey::Absent
    };
    Ok(Snapshot {
        side: None,
        key,
        unavailable,
        version,
    })
}

fn field(hash: &mut Sha256, value: &[u8]) {
    hash.update((value.len() as u64).to_be_bytes());
    hash.update(value);
}

fn side_fields(hash: &mut Sha256, side: &SideKey) {
    match side {
        SideKey::Absent => field(hash, b"absent"),
        SideKey::Blob { mode, oid } => {
            field(hash, b"blob");
            field(hash, mode.as_bytes());
            field(hash, oid.as_bytes());
        }
        SideKey::File {
            git_mode,
            executable,
            digest,
        } => {
            field(hash, b"file");
            field(hash, git_mode.as_bytes());
            field(hash, if *executable { b"1" } else { b"0" });
            field(hash, digest);
        }
    }
}

/// The selected viewer and token-only queue deliberately use this one producer.
fn identity(entry: &ReviewEntry, original: &Snapshot, modified: &Snapshot) -> ReviewIdentity {
    if let Some(reason) = original.unavailable.or(modified.unavailable) {
        return ReviewIdentity::Unavailable { reason };
    }
    let mut hash = Sha256::new();
    field(&mut hash, b"omp-review-v1");
    field(&mut hash, &[entry.status as u8]);
    field(&mut hash, entry.path.as_bytes());
    field(
        &mut hash,
        entry.orig_path.as_deref().unwrap_or("").as_bytes(),
    );
    side_fields(&mut hash, &original.key);
    side_fields(&mut hash, &modified.key);
    ReviewIdentity::Token {
        token: format!("{:x}", hash.finalize()),
    }
}

pub(super) fn selected(
    repo_root: &str,
    merge_base: &str,
    entry: &ReviewEntry,
) -> CmdResult<FileDiff> {
    validate_base(merge_base)?;
    let top = canonical_root(repo_root)?;
    validate_entry(&top, entry)?;
    let bases = base_entries(&top, merge_base, &[base_path(entry)])?;
    let modes = current_modes(&top, &[&entry.path])?;
    let mut budget = u64::MAX;
    let original = base_snapshot(&top, &bases[base_path(entry)], true, &mut budget)?;
    // Read modified independently of unsupported original, so Current file remains useful.
    let modified = worktree_snapshot(
        &top,
        entry,
        modes.get(&entry.path).copied(),
        true,
        &mut budget,
    )?;
    let review = Some(identity(entry, &original, &modified));
    Ok(FileDiff {
        original: original.side.expect("selected original"),
        modified: modified.side.expect("selected modified"),
        version: modified.version,
        review,
    })
}

fn error_identity(error: CmdError) -> ReviewIdentity {
    if error.code == "review_deferred" {
        ReviewIdentity::Deferred
    } else {
        ReviewIdentity::Error {
            message: error.to_string(),
        }
    }
}

pub(super) fn tokens(
    repo_root: &str,
    merge_base: &str,
    entries: Vec<ReviewEntry>,
) -> CmdResult<Vec<BranchReviewToken>> {
    tokens_with_limits(repo_root, merge_base, entries, MAX_ENTRIES, BYTE_BUDGET)
}

fn tokens_with_limits(
    repo_root: &str,
    merge_base: &str,
    entries: Vec<ReviewEntry>,
    max_entries: usize,
    mut budget: u64,
) -> CmdResult<Vec<BranchReviewToken>> {
    validate_base(merge_base)?;
    let top = canonical_root(repo_root)?;
    let accepted = entries.len().min(max_entries);
    let errors: Vec<Option<String>> = entries
        .iter()
        .take(accepted)
        .map(|entry| {
            validate_entry(&top, entry)
                .err()
                .map(|error| error.to_string())
        })
        .collect();
    let paths: Vec<&str> = entries
        .iter()
        .take(accepted)
        .zip(&errors)
        .filter(|(_, error)| error.is_none())
        .map(|(entry, _)| base_path(entry))
        .collect();
    let bases = base_entries(&top, merge_base, &paths);
    let current_paths: Vec<&str> = entries
        .iter()
        .take(accepted)
        .zip(&errors)
        .filter_map(|(entry, error)| error.is_none().then_some(entry.path.as_str()))
        .collect();
    let modes = current_modes(&top, &current_paths);
    Ok(entries
        .into_iter()
        .enumerate()
        .map(|(index, entry)| {
            let result = if index >= accepted {
                ReviewIdentity::Deferred
            } else if let Some(message) = &errors[index] {
                ReviewIdentity::Error {
                    message: message.clone(),
                }
            } else {
                match (&bases, &modes) {
                    (Err(error), _) | (_, Err(error)) => ReviewIdentity::Error {
                        message: error.to_string(),
                    },
                    (Ok(bases), Ok(modes)) => {
                        match base_snapshot(&top, &bases[base_path(&entry)], false, &mut budget)
                            .and_then(|original| {
                                worktree_snapshot(
                                    &top,
                                    &entry,
                                    modes.get(&entry.path).copied(),
                                    false,
                                    &mut budget,
                                )
                                .map(|modified| identity(&entry, &original, &modified))
                            }) {
                            Ok(identity) => identity,
                            Err(error) => error_identity(error),
                        }
                    }
                }
            };
            BranchReviewToken {
                entry,
                identity: result,
            }
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use std::{
        path::PathBuf,
        sync::atomic::{AtomicUsize, Ordering},
    };

    use super::*;

    static NEXT_FIXTURE: AtomicUsize = AtomicUsize::new(0);

    struct Fixture {
        dir: PathBuf,
        root: String,
    }

    impl Fixture {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!(
                "omp-review-{}-{}",
                std::process::id(),
                NEXT_FIXTURE.fetch_add(1, Ordering::Relaxed)
            ));
            std::fs::create_dir_all(dir.join("repo")).unwrap();
            let root = canonical_root(dir.join("repo").to_str().unwrap())
                .unwrap()
                .to_string_lossy()
                .into_owned();
            let fixture = Self { dir, root };
            fixture.git(&["init", "-q"]);
            fixture.git(&["config", "core.autocrlf", "false"]);
            fixture
        }

        fn git(&self, args: &[&str]) -> String {
            let out = std::process::Command::new("git")
                .args([
                    "-c",
                    "user.name=Review Test",
                    "-c",
                    "user.email=review@test.invalid",
                    "-c",
                    "commit.gpgsign=false",
                ])
                .args(args)
                .current_dir(&self.root)
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "git {args:?}: {}",
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8(out.stdout).unwrap().trim().to_owned()
        }

        fn write(&self, path: &str, bytes: &[u8]) {
            let file = Path::new(&self.root).join(path);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, bytes).unwrap();
        }

        fn commit(&self) -> String {
            self.git(&["add", "--all"]);
            self.git(&["commit", "-q", "--allow-empty", "-m", "test snapshot"]);
            self.git(&["rev-parse", "HEAD"])
        }

        fn identity(&self, base: &str, entry: &ReviewEntry) -> ReviewIdentity {
            let displayed = selected(&self.root, base, entry).unwrap().review.unwrap();
            let mut batch = tokens(&self.root, base, vec![entry.clone()]).unwrap();
            assert_eq!(batch[0].entry, *entry);
            assert_eq!(
                displayed,
                batch.remove(0).identity,
                "selected and batch must never disagree"
            );
            displayed
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn entry(path: &str, orig: Option<&str>, status: char) -> ReviewEntry {
        ReviewEntry {
            path: path.into(),
            orig_path: orig.map(str::to_owned),
            status,
        }
    }

    fn assert_token(identity: &ReviewIdentity) {
        assert!(
            matches!(identity, ReviewIdentity::Token { token } if token.len() == 64 && token.bytes().all(|b| b.is_ascii_hexdigit())),
            "{identity:?}"
        );
    }

    #[test]
    fn producers_agree_for_literal_nested_unicode_added_deleted_and_renamed_paths() {
        let f = Fixture::new();
        for path in [
            "nested/你好[1].txt",
            "nested/你好1.txt",
            "old.txt",
            "deleted.txt",
        ] {
            f.write(path, b"base\r\nline\n");
        }
        let base = f.commit();
        f.write("nested/你好[1].txt", b"modified\n");
        let added_path = "added[1].txt";
        f.write(added_path, b"added\n");
        std::fs::rename(
            Path::new(&f.root).join("old.txt"),
            Path::new(&f.root).join("renamed.txt"),
        )
        .unwrap();
        std::fs::remove_file(Path::new(&f.root).join("deleted.txt")).unwrap();
        let entries = [
            entry("nested/你好[1].txt", None, 'M'),
            entry(added_path, None, 'A'),
            entry("renamed.txt", Some("old.txt"), 'R'),
            entry("deleted.txt", None, 'D'),
        ];
        for item in &entries {
            assert_token(&f.identity(&base, item));
        }
        let renamed = selected(&f.root, &base, &entries[2]).unwrap();
        assert!(
            matches!(renamed.original, DiffSide::Text { ref text, .. } if text == "base\nline\n")
        );
        assert!(matches!(
            selected(&f.root, &base, &entries[1]).unwrap().original,
            DiffSide::Missing
        ));
        assert!(matches!(
            selected(&f.root, &base, &entries[3]).unwrap().modified,
            DiffSide::Missing
        ));
        // Literal brackets must not select the unmodified lookalike.
        let bases = base_entries(Path::new(&f.root), &base, &["nested/你好[1].txt"]).unwrap();
        assert_eq!(bases.len(), 1);
        assert!(matches!(
            &bases["nested/你好[1].txt"],
            BaseSide::Entry { .. }
        ));
    }

    #[test]
    fn content_not_size_or_mtime_controls_identity() {
        let f = Fixture::new();
        f.write("a.txt", b"original\n");
        let base = f.commit();
        let item = entry("a.txt", None, 'M');
        let before = f.identity(&base, &item);
        let file = Path::new(&f.root).join("a.txt");
        let metadata = std::fs::metadata(&file).unwrap();
        f.write("a.txt", b"modified\n");
        std::fs::File::options()
            .write(true)
            .open(&file)
            .unwrap()
            .set_modified(metadata.modified().unwrap())
            .unwrap();
        assert_eq!(metadata.len(), std::fs::metadata(&file).unwrap().len());
        assert_eq!(
            version_of(&metadata),
            version_of(&std::fs::metadata(&file).unwrap())
        );
        assert_ne!(before, f.identity(&base, &item));
    }

    #[test]
    fn raw_eol_bom_encoding_and_final_newline_are_not_normalized_in_tokens() {
        let f = Fixture::new();
        let base = f.commit();
        let item = entry("raw.txt", None, 'A');
        let mut previous = Vec::new();
        for bytes in [
            b"a\r\nb\n".as_slice(),
            b"a\nb\r\n",
            b"\xef\xbb\xbfa\nb\r\n",
            b"a\nb",
            b"a\nb\n",
            b"\xff\xfea\0\n\0b\0\n\0",
        ] {
            f.write("raw.txt", bytes);
            let current = f.identity(&base, &item);
            assert_token(&current);
            assert!(
                !previous.contains(&current),
                "raw changes must not retain Viewed"
            );
            previous.push(current);
        }
        // Digest and decoded content come from one snapshot even when disk subsequently changes.
        let raw = b"\xef\xbb\xbfleft\r\nright";
        f.write("raw.txt", raw);
        let mut budget = u64::MAX;
        let snapshot =
            read_file_with_digest(&Path::new(&f.root).join("raw.txt"), "raw.txt", &mut budget)
                .unwrap();
        f.write("raw.txt", b"replacement");
        assert!(
            matches!(snapshot.content, FileContent::Text { ref text, .. } if text == "left\nright")
        );
        let expected: [u8; 32] = Sha256::digest(raw).into();
        assert_eq!(snapshot.digest, Some(expected));
    }

    #[test]
    fn base_movement_keeps_unchanged_sides_but_metadata_and_blob_changes_do_not() {
        let f = Fixture::new();
        f.write("a.txt", b"base\n");
        let base = f.commit();
        f.write("a.txt", b"current\n");
        let item = entry("a.txt", None, 'M');
        let before = f.identity(&base, &item);
        // Advance the immutable base without moving this path's blob.
        f.git(&["commit", "-q", "--allow-empty", "-m", "base advanced"]);
        let advanced = f.git(&["rev-parse", "HEAD"]);
        assert_ne!(base, advanced);
        assert_eq!(before, f.identity(&advanced, &item));
        assert_ne!(before, f.identity(&base, &entry("a.txt", None, 'U')));
        // Identical bytes under a different path/status/original path are a different review.
        f.write("b.txt", b"current\n");
        assert_ne!(
            before,
            f.identity(&base, &entry("b.txt", Some("a.txt"), 'M'))
        );
        assert_ne!(
            before,
            f.identity(&base, &entry("a.txt", Some("a.txt"), 'M'))
        );
        let changed_base = f.commit();
        assert_ne!(before, f.identity(&changed_base, &item));
    }

    #[test]
    fn confirmed_absence_is_distinct_from_missing_commit_and_blob_read_failure() {
        let f = Fixture::new();
        let base = f.commit();
        f.write("added.txt", b"content\n");
        let item = entry("added.txt", None, 'A');
        assert_token(&f.identity(&base, &item));
        let missing = "0000000000000000000000000000000000000001";
        let error = selected(&f.root, missing, &item).err().unwrap();
        assert_eq!(error.code, "git_failed");
        assert!(matches!(
            tokens(&f.root, missing, vec![item]).unwrap()[0].identity,
            ReviewIdentity::Error { .. }
        ));
        let fake_blob = BaseSide::Entry {
            mode: "100644".into(),
            oid: missing.into(),
            size: 2,
        };
        let mut budget = u64::MAX;
        let error = base_snapshot(Path::new(&f.root), &fake_blob, true, &mut budget)
            .err()
            .unwrap();
        assert_eq!(
            error.code, "git_failed",
            "confirmed blob read failures must not become Missing"
        );
    }

    #[test]
    fn binary_oversized_and_git_types_stay_unavailable_while_current_text_survives() {
        let f = Fixture::new();
        let large = vec![b'x'; MAX_TEXT_BYTES as usize + 1];
        f.write("large.txt", &large);
        f.write("binary.bin", b"a\0b");
        f.write("link", b"target.txt");
        let first = f.commit();
        let link_oid = f.git(&["rev-parse", "HEAD:link"]);
        f.git(&[
            "update-index",
            "--cacheinfo",
            &format!("120000,{link_oid},link"),
        ]);
        f.git(&[
            "update-index",
            "--add",
            "--cacheinfo",
            &format!("160000,{first},sub"),
        ]);
        f.git(&["commit", "-q", "-m", "git types"]);
        let base = f.git(&["rev-parse", "HEAD"]);
        f.write("large.txt", b"useful current text\n");
        for (path, reason) in [
            ("large.txt", Unavailable::TooLarge),
            ("binary.bin", Unavailable::Binary),
            ("link", Unavailable::Symlink),
            ("sub", Unavailable::Submodule),
        ] {
            let item = entry(path, None, 'T');
            assert_eq!(
                f.identity(&base, &item),
                ReviewIdentity::Unavailable { reason }
            );
        }
        let displayed = selected(&f.root, &base, &entry("large.txt", None, 'M')).unwrap();
        assert!(
            matches!(displayed.original, DiffSide::TooLarge { size, .. } if size == MAX_TEXT_BYTES + 1)
        );
        assert!(
            matches!(displayed.modified, DiffSide::Text { ref text, .. } if text == "useful current text\n")
        );
        // Size alone rejects the base, even with no byte budget and no cat-file read.
        let large_base = BaseSide::Entry {
            mode: "100644".into(),
            oid: "missing-object".into(),
            size: MAX_TEXT_BYTES + 1,
        };
        let snapshot = base_snapshot(Path::new(&f.root), &large_base, false, &mut 0).unwrap();
        assert_eq!(snapshot.unavailable, Some(Unavailable::TooLarge));
        f.write("work-large", &large);
        let snapshot = worktree_snapshot(
            Path::new(&f.root),
            &entry("work-large", None, 'A'),
            None,
            false,
            &mut 0,
        )
        .unwrap();
        assert_eq!(snapshot.unavailable, Some(Unavailable::TooLarge));
    }

    #[test]
    fn entry_limit_chunking_and_deferred_paths_preserve_input_order() {
        let f = Fixture::new();
        for index in 0..MAX_ENTRIES {
            f.write(&format!("nested/文[{index}].txt"), b"base\n");
        }
        let base = f.commit();
        let mut entries: Vec<_> = (0..MAX_ENTRIES)
            .map(|index| entry(&format!("nested/文[{index}].txt"), None, 'M'))
            .collect();
        // Work after the entry cap must remain deferred even if its path would be invalid.
        entries.push(entry("../outside.txt", None, 'A'));
        let result = tokens(&f.root, &base, entries.clone()).unwrap();
        assert_eq!(result.len(), MAX_ENTRIES + 1);
        for (index, item) in result.iter().enumerate() {
            assert_eq!(item.entry, entries[index]);
            if index < MAX_ENTRIES {
                assert_token(&item.identity);
            } else {
                assert_eq!(item.identity, ReviewIdentity::Deferred);
            }
        }
    }

    #[test]
    fn byte_budget_defers_complete_entries_and_resumes_without_false_tokens() {
        let f = Fixture::new();
        f.write("a.txt", b"base");
        let base = f.commit();
        f.write("a.txt", b"current");
        f.write("small.txt", b"x");
        let item = entry("a.txt", None, 'M');
        // Seven current bytes need one sentinel allowance; base consumes four bytes.
        let mut result =
            tokens_with_limits(&f.root, &base, vec![item.clone()], MAX_ENTRIES, 12).unwrap();
        assert_eq!(result.remove(0).identity, f.identity(&base, &item));
        let result = tokens_with_limits(
            &f.root,
            &base,
            vec![item.clone(), entry("small.txt", None, 'A')],
            MAX_ENTRIES,
            11,
        )
        .unwrap();
        assert_eq!(result[0].identity, ReviewIdentity::Deferred);
        assert_token(&result[1].identity);
        assert_token(&tokens(&f.root, &base, vec![item]).unwrap()[0].identity);
        assert_eq!(BYTE_BUDGET, 64 * 1024 * 1024);
    }

    #[test]
    fn initial_byte_budget_does_not_hash_the_entire_requested_list() {
        let f = Fixture::new();
        let base = f.commit();
        let bytes = vec![b'x'; MAX_TEXT_BYTES as usize];
        let entries: Vec<_> = (0..14)
            .map(|index| {
                let path = format!("large-{index}.txt");
                f.write(&path, &bytes);
                entry(&path, None, 'A')
            })
            .collect();
        let result = tokens(&f.root, &base, entries.clone()).unwrap();
        for item in &result[..12] {
            assert_token(&item.identity);
        }
        for item in &result[12..] {
            assert_eq!(item.identity, ReviewIdentity::Deferred);
        }
        let resumed = tokens(&f.root, &base, entries[12..].to_vec()).unwrap();
        assert!(
            resumed
                .iter()
                .all(|item| matches!(item.identity, ReviewIdentity::Token { .. }))
        );
    }

    #[test]
    fn binary_detection_agrees_with_renderer_for_boms_and_invalid_utf16() {
        for raw in [
            b"\0binary".as_slice(),
            b"\xff\xfea\0",
            b"\xfe\xff\0a",
            b"\xff\xfe\0\xd8",
            b"\xff\xfea",
            b"\xef\xbb\xbf\xff",
            b"\xef\xbb\xbf\0",
            b"\x80text",
        ] {
            assert_eq!(renderable(raw), text::decode(raw).is_some(), "{raw:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn leaf_links_and_escaping_ancestors_are_never_markable() {
        use std::os::unix::fs::symlink;
        let f = Fixture::new();
        let base = f.commit();
        f.write("target.txt", b"target contents\n");
        symlink("target.txt", Path::new(&f.root).join("link")).unwrap();
        symlink("missing", Path::new(&f.root).join("broken")).unwrap();
        for path in ["link", "broken"] {
            assert_eq!(
                f.identity(&base, &entry(path, None, 'A')),
                ReviewIdentity::Unavailable {
                    reason: Unavailable::Symlink
                }
            );
        }
        let outside = f.dir.join("outside");
        std::fs::create_dir(&outside).unwrap();
        std::fs::write(outside.join("secret"), b"must not read").unwrap();
        symlink(&outside, Path::new(&f.root).join("escape")).unwrap();
        for path in ["escape/secret", "escape/not-created"] {
            let item = entry(path, None, 'A');
            assert_eq!(
                selected(&f.root, &base, &item).err().unwrap().code,
                "outside_root"
            );
            assert!(matches!(
                tokens(&f.root, &base, vec![item]).unwrap()[0].identity,
                ReviewIdentity::Error { .. }
            ));
        }
        assert_eq!(
            selected(
                &f.root,
                &base,
                &entry("target.txt", Some("escape/secret"), 'R')
            )
            .err()
            .unwrap()
            .code,
            "outside_root"
        );
    }

    #[cfg(unix)]
    #[test]
    fn executable_mode_is_part_of_both_side_identities() {
        use std::os::unix::fs::PermissionsExt;
        let f = Fixture::new();
        f.write("a.txt", b"content\n");
        let base = f.commit();
        let item = entry("a.txt", None, 'M');
        let before = f.identity(&base, &item);
        let file = Path::new(&f.root).join("a.txt");
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_ne!(before, f.identity(&base, &item));
        let executable_base = f.commit();
        assert_ne!(
            f.identity(&base, &item),
            f.identity(&executable_base, &item)
        );
    }

    #[test]
    fn emulated_current_symlink_and_gitlink_are_unavailable_even_when_base_is_absent() {
        let f = Fixture::new();
        f.git(&["config", "core.symlinks", "false"]);
        let base = f.commit();
        let path = "nested/链接[1]";
        f.write(path, b"target.txt");
        f.git(&["add", "--", path]);
        let oid = f.git(&["rev-parse", &format!(":{path}")]);
        let item = entry(path, None, 'A');
        let regular = f.identity(&base, &item);
        assert_token(&regular);
        f.git(&[
            "update-index",
            "--cacheinfo",
            &format!("120000,{oid},{path}"),
        ]);
        assert!(
            std::fs::symlink_metadata(Path::new(&f.root).join(path))
                .unwrap()
                .is_file()
        );
        assert_eq!(
            f.identity(&base, &item),
            ReviewIdentity::Unavailable {
                reason: Unavailable::Symlink
            }
        );
        // The same unsupported type remains visible after committing, with no base-side link.
        f.git(&["commit", "-q", "-m", "emulated current link"]);
        assert_eq!(
            f.identity(&base, &item),
            ReviewIdentity::Unavailable {
                reason: Unavailable::Symlink
            }
        );
        std::fs::remove_file(Path::new(&f.root).join(path)).unwrap();
        assert_eq!(
            f.identity(&base, &item),
            ReviewIdentity::Unavailable {
                reason: Unavailable::Symlink
            }
        );
        f.write(path, b"target.txt");
        f.git(&[
            "update-index",
            "--cacheinfo",
            &format!("160000,{base},{path}"),
        ]);
        let modes = current_modes(Path::new(&f.root), &["nested", path]).unwrap();
        assert_eq!(
            modes[path], "160000",
            "descendant exclusion must preserve the gitlink itself"
        );
        assert_eq!(
            f.identity(&base, &item),
            ReviewIdentity::Unavailable {
                reason: Unavailable::Submodule
            }
        );
        f.git(&[
            "update-index",
            "--cacheinfo",
            &format!("100644,{oid},{path}"),
        ]);
        assert_eq!(f.identity(&base, &item), regular);
    }

    #[test]
    fn index_only_executable_mode_change_changes_selected_and_batch_tokens() {
        let f = Fixture::new();
        let base = f.commit();
        f.write("mode.txt", b"identical bytes\n");
        f.git(&["add", "--", "mode.txt"]);
        let oid = f.git(&["rev-parse", ":mode.txt"]);
        f.git(&[
            "update-index",
            "--cacheinfo",
            &format!("100644,{oid},mode.txt"),
        ]);
        let item = entry("mode.txt", None, 'A');
        let regular = f.identity(&base, &item);
        let metadata = std::fs::metadata(Path::new(&f.root).join("mode.txt")).unwrap();
        f.git(&[
            "update-index",
            "--cacheinfo",
            &format!("100755,{oid},mode.txt"),
        ]);
        let executable = f.identity(&base, &item);
        assert_token(&executable);
        assert_ne!(regular, executable);
        assert_eq!(
            metadata.len(),
            std::fs::metadata(Path::new(&f.root).join("mode.txt"))
                .unwrap()
                .len()
        );
        f.git(&["commit", "-q", "-m", "mode-only current commit"]);
        assert_eq!(f.identity(&base, &item), executable);
    }

    #[test]
    fn ordinary_base_directory_replaced_by_text_has_a_missing_file_base() {
        let f = Fixture::new();
        f.write("config[1]/child[1].txt", b"nested old content\n");
        let base = f.commit();
        // An exact parent lookup must not recurse, nor hide an explicit child lookup.
        let modes =
            current_modes(Path::new(&f.root), &["config[1]", "config[1]/child[1].txt"]).unwrap();
        assert!(!modes.contains_key("config[1]"));
        assert_eq!(modes["config[1]/child[1].txt"], "100644");
        std::fs::remove_dir_all(Path::new(&f.root).join("config[1]")).unwrap();
        f.write("config[1]", b"new regular text\n");
        // Keep the old directory in the index as well: unstaged replacements still work.
        let item = entry("config[1]", None, 'A');
        assert_token(&f.identity(&base, &item));
        let displayed = selected(&f.root, &base, &item).unwrap();
        assert!(matches!(displayed.original, DiffSide::Missing));
        assert!(
            matches!(displayed.modified, DiffSide::Text { ref text, .. } if text == "new regular text\n")
        );
        f.git(&["add", "--all"]);
        assert_token(&f.identity(&base, &item));
        let actual_submodule = BaseSide::Entry {
            mode: "160000".into(),
            oid: base,
            size: 0,
        };
        assert_eq!(
            base_snapshot(Path::new(&f.root), &actual_submodule, false, &mut 0)
                .unwrap()
                .unavailable,
            Some(Unavailable::Submodule)
        );
    }
}
