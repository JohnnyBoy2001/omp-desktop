//! Files tab backend: lazy gitignore-aware listing, text/binary-aware reads, atomic writes.

use std::{
    io::{Read, Write},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

use ignore::WalkBuilder;
use serde::Serialize;
use sha2::{Digest, Sha256};

use super::{
    error::{CmdError, CmdResult},
    paths::{canonical_root, resolve, to_relative},
    text::{self, Encoding, Eol},
};

/// Entries returned per directory; huge directories are truncated rather than freezing the UI.
const MAX_DIR_ENTRIES: usize = 5000;
/// Largest file opened as editable text.
pub const MAX_TEXT_BYTES: u64 = 5 * 1024 * 1024;

/// Runs blocking filesystem/process work off the main thread (sync Tauri commands run on it).
pub async fn blocking<T, F>(work: F) -> CmdResult<T>
where
    T: Send + 'static,
    F: FnOnce() -> CmdResult<T> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| CmdError::new("internal", e.to_string()))?
}

#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
pub enum EntryKind {
    Dir,
    File,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntry {
    name: String,
    /// `/`-separated path relative to the root.
    path: String,
    kind: EntryKind,
    /// Symlink or junction (followed for `kind`; listing/reading it is confined like any path).
    link: bool,
    size: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirListing {
    entries: Vec<DirEntry>,
    truncated: bool,
}

fn list(root: &str, dir: &str, show_ignored: bool) -> CmdResult<DirListing> {
    let root = canonical_root(root)?;
    let dir_path = resolve(&root, dir)?;
    if !dir_path.is_dir() {
        return Err(CmdError::new(
            "not_found",
            format!("not a directory: {dir:?}"),
        ));
    }
    let respect_git = !show_ignored;
    let walker = WalkBuilder::new(&dir_path)
        .max_depth(Some(1))
        .hidden(false)
        .ignore(false)
        .parents(true)
        .git_ignore(respect_git)
        .git_exclude(respect_git)
        .git_global(respect_git)
        .follow_links(false)
        .filter_entry(|entry| entry.file_name() != ".git")
        .build();

    let mut entries = Vec::new();
    let mut truncated = false;
    for item in walker {
        let Ok(entry) = item else { continue };
        if entry.depth() == 0 {
            continue;
        }
        if entries.len() == MAX_DIR_ENTRIES {
            truncated = true;
            break;
        }
        let path = entry.path();
        let link = entry.path_is_symlink();
        // Follow links for the kind so linked directories stay expandable.
        let metadata = std::fs::metadata(path).or_else(|_| std::fs::symlink_metadata(path));
        let Ok(metadata) = metadata else { continue };
        let Some(rel) = to_relative(&root, path) else {
            continue;
        };
        let (kind, size) = if metadata.is_dir() {
            (EntryKind::Dir, None)
        } else {
            (EntryKind::File, Some(metadata.len()))
        };
        entries.push(DirEntry {
            name: entry.file_name().to_string_lossy().into_owned(),
            path: rel,
            kind,
            link,
            size,
        });
    }
    entries.sort_by(|a, b| {
        let a_dir = matches!(a.kind, EntryKind::Dir);
        let b_dir = matches!(b.kind, EntryKind::Dir);
        b_dir
            .cmp(&a_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
    });
    Ok(DirListing { entries, truncated })
}

/// Lists one directory level of `dir` (relative to `root`, `""` = root), honouring .gitignore
/// unless `show_ignored`. `.git` is never listed.
#[tauri::command]
pub async fn fs_list(root: String, dir: String, show_ignored: bool) -> CmdResult<DirListing> {
    blocking(move || list(&root, &dir, show_ignored)).await
}

/// Opaque change token: modification time (ns) and size. Compared for write conflicts.
pub fn version_of(metadata: &std::fs::Metadata) -> String {
    let mtime = metadata
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos());
    format!("{mtime}:{}", metadata.len())
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum FileContent {
    Text {
        text: String,
        eol: Eol,
        encoding: Encoding,
        size: u64,
        version: String,
    },
    Binary {
        size: u64,
        version: String,
    },
    #[serde(rename_all = "camelCase")]
    TooLarge {
        size: u64,
        limit: u64,
        version: String,
    },
}

/// A bounded raw snapshot, shared by editor reads and Branch review hashing.
pub(super) struct RawFile {
    pub metadata: std::fs::Metadata,
    pub bytes: Option<Vec<u8>>,
}

pub(super) fn read_raw_file(path: &Path, display: &str, budget: &mut u64) -> CmdResult<RawFile> {
    let file = std::fs::File::open(path).map_err(|e| CmdError::io(display, e))?;
    let metadata = file.metadata().map_err(|e| CmdError::io(display, e))?;
    if !metadata.is_file() {
        return Err(CmdError::invalid(format!(
            "{display} is not a regular file"
        )));
    }
    if metadata.len() > MAX_TEXT_BYTES {
        return Ok(RawFile {
            metadata,
            bytes: None,
        });
    }
    if metadata.len() + 1 > *budget {
        return Err(CmdError::new(
            "review_deferred",
            "review byte budget exhausted",
        ));
    }
    // One sentinel byte detects growth without ever reading an oversized file in full.
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(metadata.len() + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| CmdError::io(display, e))?;
    *budget -= bytes.len() as u64;
    if bytes.len() as u64 > metadata.len() {
        return Err(CmdError::new(
            "changed",
            format!("{display} changed while being read"),
        ));
    }
    Ok(RawFile {
        metadata,
        bytes: Some(bytes),
    })
}

pub(super) struct FileSnapshot {
    pub content: FileContent,
    pub digest: Option<[u8; 32]>,
    pub metadata: std::fs::Metadata,
}

fn read_content(
    path: &Path,
    display: &str,
    digest: bool,
    budget: &mut u64,
) -> CmdResult<FileSnapshot> {
    let RawFile { metadata, bytes } = read_raw_file(path, display, budget)?;
    let version = version_of(&metadata);
    let Some(bytes) = bytes else {
        return Ok(FileSnapshot {
            content: FileContent::TooLarge {
                size: metadata.len(),
                limit: MAX_TEXT_BYTES,
                version,
            },
            digest: None,
            metadata,
        });
    };
    let size = bytes.len() as u64;
    let content = match text::decode(&bytes) {
        Some(decoded) => FileContent::Text {
            text: decoded.text,
            eol: decoded.eol,
            encoding: decoded.encoding,
            size,
            version,
        },
        None => FileContent::Binary { size, version },
    };
    let raw_digest = (digest && matches!(&content, FileContent::Text { .. }))
        .then(|| Sha256::digest(&bytes).into());
    Ok(FileSnapshot {
        content,
        digest: raw_digest,
        metadata,
    })
}

/// Reads `path` as editor content, capped at `MAX_TEXT_BYTES`.
pub fn read_file(path: &Path, display: &str) -> CmdResult<FileContent> {
    let mut budget = u64::MAX;
    read_content(path, display, false, &mut budget).map(|snapshot| snapshot.content)
}

/// Hashes exactly the raw buffer decoded for the selected Branch file, not a second disk read.
pub(super) fn read_file_with_digest(
    path: &Path,
    display: &str,
    budget: &mut u64,
) -> CmdResult<FileSnapshot> {
    read_content(path, display, true, budget)
}

#[tauri::command]
pub async fn fs_read(root: String, path: String) -> CmdResult<FileContent> {
    blocking(move || {
        let root = canonical_root(&root)?;
        let file = resolve(&root, &path)?;
        read_file(&file, &path)
    })
    .await
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteResult {
    version: String,
    size: u64,
    /// Encoding actually written (Windows-1252 text gaining unmappable characters becomes UTF-8).
    encoding: Encoding,
}

fn temp_sibling(target: &Path) -> CmdResult<PathBuf> {
    let dir = target
        .parent()
        .ok_or_else(|| CmdError::invalid("file has no parent directory"))?;
    let name = target
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let nonce = std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    Ok(dir.join(format!(
        ".{name}.{}-{nonce}.omp-desktop.tmp",
        std::process::id()
    )))
}

/// Writes `bytes` to `target` atomically: a synced sibling temp file renamed over the target
/// (`MoveFileExW(MOVEFILE_REPLACE_EXISTING)`), so readers never observe a partial file.
pub fn atomic_write(target: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let temp = temp_sibling(target).map_err(|e| std::io::Error::other(e.message))?;
    let result = (|| {
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&temp, target)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    result
}

fn write(
    root: &str,
    path: &str,
    text: &str,
    eol: Eol,
    encoding: Encoding,
    expected_version: Option<&str>,
) -> CmdResult<WriteResult> {
    let root = canonical_root(root)?;
    let target = resolve(&root, path)?;
    match (std::fs::metadata(&target), expected_version) {
        (Ok(metadata), _) if metadata.is_dir() => {
            return Err(CmdError::invalid(format!("{path} is a directory")));
        }
        (Ok(metadata), _) if metadata.permissions().readonly() => {
            return Err(CmdError::new(
                "permission_denied",
                format!("{path} is read-only"),
            ));
        }
        (Ok(metadata), Some(expected)) if version_of(&metadata) != expected => {
            return Err(CmdError::new(
                "conflict",
                format!("{path} changed on disk since it was loaded"),
            ));
        }
        (Err(err), Some(_)) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(CmdError::new(
                "conflict",
                format!("{path} was deleted on disk since it was loaded"),
            ));
        }
        (Err(err), _) if err.kind() != std::io::ErrorKind::NotFound => {
            return Err(CmdError::io(path, err));
        }
        _ => {}
    }
    let (bytes, written_encoding) = text::encode(text, eol, encoding);
    atomic_write(&target, &bytes).map_err(|e| CmdError::io(path, e))?;
    let metadata = std::fs::metadata(&target).map_err(|e| CmdError::io(path, e))?;
    Ok(WriteResult {
        version: version_of(&metadata),
        size: metadata.len(),
        encoding: written_encoding,
    })
}

/// Saves `text` (`\n`-separated) to `path` with the given line endings and encoding. With
/// `expected_version`, fails with code `conflict` if the file changed or vanished since loaded.
#[tauri::command]
pub async fn fs_write(
    root: String,
    path: String,
    text: String,
    eol: Eol,
    encoding: Encoding,
    expected_version: Option<String>,
) -> CmdResult<WriteResult> {
    blocking(move || {
        write(
            &root,
            &path,
            &text,
            eol,
            encoding,
            expected_version.as_deref(),
        )
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("omp-panes-fs-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        crate::panes::paths::simplify(std::fs::canonicalize(&dir).unwrap())
    }

    #[test]
    fn write_round_trips_and_detects_conflicts() {
        let root = temp_root("write");
        let root_str = root.to_str().unwrap();
        std::fs::write(root.join("a.txt"), b"\xEF\xBB\xBFone\r\ntwo\r\n").unwrap();
        let FileContent::Text {
            text,
            eol,
            encoding,
            version,
            ..
        } = read_file(&root.join("a.txt"), "a.txt").unwrap()
        else {
            panic!("expected text");
        };
        assert_eq!(text, "one\ntwo\n");
        let edited = text.replace("two", "three");
        let saved = write(root_str, "a.txt", &edited, eol, encoding, Some(&version)).unwrap();
        assert_eq!(
            std::fs::read(root.join("a.txt")).unwrap(),
            b"\xEF\xBB\xBFone\r\nthree\r\n"
        );
        // A stale version is a conflict.
        let err = write(root_str, "a.txt", "x", eol, encoding, Some(&version)).unwrap_err();
        assert_eq!(err.code, "conflict");
        assert!(write(root_str, "a.txt", "x", eol, encoding, Some(&saved.version)).is_ok());
        // No temp files left behind.
        let names: Vec<_> = std::fs::read_dir(&root)
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(names, vec![std::ffi::OsString::from("a.txt")]);
        assert_eq!(
            write(root_str, "../x.txt", "x", eol, encoding, None)
                .unwrap_err()
                .code,
            "outside_root"
        );
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn list_honours_gitignore() {
        let root = temp_root("list");
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::create_dir_all(root.join("target")).unwrap();
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(root.join(".gitignore"), "target/\n*.log\n").unwrap();
        std::fs::write(root.join("b.log"), "x").unwrap();
        std::fs::write(root.join("Readme.md"), "x").unwrap();
        let names = |show: bool| -> Vec<String> {
            list(root.to_str().unwrap(), "", show)
                .unwrap()
                .entries
                .into_iter()
                .map(|e| e.name)
                .collect()
        };
        assert_eq!(names(false), vec!["src", ".gitignore", "Readme.md"]);
        assert_eq!(
            names(true),
            vec!["src", "target", ".gitignore", "b.log", "Readme.md"]
        );
        std::fs::remove_dir_all(&root).unwrap();
    }
}
