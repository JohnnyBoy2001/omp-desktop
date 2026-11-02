//! Changes tab backend: `git status --porcelain=v2`, per-file diff sides, and discard.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::{
    error::{CmdError, CmdResult},
    fs::{FileContent, MAX_TEXT_BYTES, blocking, read_file, version_of},
    paths::{canonical_root, resolve},
    process::git,
    text::{self, Encoding, Eol},
};

/// Status output beyond this is truncated (the entry cap below normally triggers first).
const MAX_STATUS_BYTES: usize = 16 * 1024 * 1024;
const MAX_STATUS_ENTRIES: usize = 5000;

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct BranchInfo {
    /// Branch name, or `(detached)`.
    pub(super) head: String,
    /// Commit id, or `None` before the first commit.
    pub(super) oid: Option<String>,
    pub(super) upstream: Option<String>,
    pub(super) ahead: u32,
    pub(super) behind: u32,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum EntryKind {
    Ordinary,
    Renamed,
    Unmerged,
    Untracked,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StatusEntry {
    /// `/`-separated path relative to the repository root.
    pub(super) path: String,
    /// Source path of a rename/copy.
    orig_path: Option<String>,
    pub(super) kind: EntryKind,
    /// Porcelain v2 `X` (index vs HEAD) and `Y` (worktree vs index) codes; `.` = unchanged.
    index: String,
    worktree: String,
    submodule: bool,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct GitStatus {
    /// Canonical repository toplevel, or `None` when the root is not inside a work tree.
    repo_root: Option<String>,
    pub(super) branch: Option<BranchInfo>,
    pub(super) files: Vec<StatusEntry>,
    pub(super) truncated: bool,
}

/// Canonical toplevel of the work tree containing `cwd`, or `None` outside any repository.
fn toplevel(cwd: &Path) -> CmdResult<Option<PathBuf>> {
    let out = git(cwd, ["rev-parse", "--show-toplevel"], 64 * 1024)?;
    if !out.status.success() {
        if out.stderr.contains("not a git repository") {
            return Ok(None);
        }
        return Err(out.into_error("git rev-parse"));
    }
    let top = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    if top.is_empty() {
        // Inside `.git` or a bare repository: no work tree to show.
        return Ok(None);
    }
    canonical_root(&top).map(Some)
}

pub(super) fn parse_status(stdout: &[u8], status: &mut GitStatus) {
    let text = String::from_utf8_lossy(stdout);
    let mut records = text.split('\0');
    let mut branch = BranchInfo::default();
    let mut has_branch = false;
    while let Some(record) = records.next() {
        if record.is_empty() {
            continue;
        }
        if let Some(header) = record.strip_prefix("# ") {
            has_branch = true;
            let (key, value) = header.split_once(' ').unwrap_or((header, ""));
            match key {
                "branch.oid" => {
                    branch.oid = (value != "(initial)").then(|| value.to_owned());
                }
                "branch.head" => branch.head = value.to_owned(),
                "branch.upstream" => branch.upstream = Some(value.to_owned()),
                "branch.ab" => {
                    for part in value.split(' ') {
                        if let Some(n) = part.strip_prefix('+') {
                            branch.ahead = n.parse().unwrap_or(0);
                        } else if let Some(n) = part.strip_prefix('-') {
                            branch.behind = n.parse().unwrap_or(0);
                        }
                    }
                }
                _ => {}
            }
            continue;
        }
        if status.files.len() == MAX_STATUS_ENTRIES {
            status.truncated = true;
            break;
        }
        let entry = match record.as_bytes()[0] {
            b'1' => {
                // 1 XY sub mH mI mW hH hI path
                let fields: Vec<&str> = record.splitn(9, ' ').collect();
                (fields.len() == 9).then(|| tracked(&fields, fields[8], None, EntryKind::Ordinary))
            }
            b'2' => {
                // 2 XY sub mH mI mW hH hI Xscore path NUL origPath
                let fields: Vec<&str> = record.splitn(10, ' ').collect();
                let orig = records.next().map(str::to_owned);
                (fields.len() == 10).then(|| tracked(&fields, fields[9], orig, EntryKind::Renamed))
            }
            b'u' => {
                // u XY sub m1 m2 m3 mW h1 h2 h3 path
                let fields: Vec<&str> = record.splitn(11, ' ').collect();
                (fields.len() == 11)
                    .then(|| tracked(&fields, fields[10], None, EntryKind::Unmerged))
            }
            b'?' => record.get(2..).map(|path| StatusEntry {
                path: path.to_owned(),
                orig_path: None,
                kind: EntryKind::Untracked,
                index: "?".into(),
                worktree: "?".into(),
                submodule: false,
            }),
            _ => None,
        };
        status.files.extend(entry);
    }
    if has_branch {
        status.branch = Some(branch);
    }
}

fn tracked(fields: &[&str], path: &str, orig: Option<String>, kind: EntryKind) -> StatusEntry {
    let xy = fields[1].as_bytes();
    StatusEntry {
        path: path.to_owned(),
        orig_path: orig,
        kind,
        index: (xy[0] as char).to_string(),
        worktree: (xy.get(1).copied().unwrap_or(b'.') as char).to_string(),
        submodule: fields[2].starts_with('S'),
    }
}

fn status(cwd: &str) -> CmdResult<GitStatus> {
    let cwd = canonical_root(cwd)?;
    let Some(top) = toplevel(&cwd)? else {
        return Ok(GitStatus::default());
    };
    let out = git(
        &top,
        [
            "status",
            "--porcelain=v2",
            "-z",
            "--branch",
            "--untracked-files=all",
        ],
        MAX_STATUS_BYTES,
    )?;
    if !out.status.success() && !out.truncated {
        return Err(out.into_error("git status"));
    }
    let mut result = GitStatus {
        repo_root: Some(top.to_string_lossy().into_owned()),
        truncated: out.truncated,
        ..GitStatus::default()
    };
    parse_status(&out.stdout, &mut result);
    Ok(result)
}

/// Status of the git work tree containing `cwd` (paths relative to its toplevel).
#[tauri::command]
pub async fn git_status(cwd: String) -> CmdResult<GitStatus> {
    blocking(move || status(&cwd)).await
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum DiffBase {
    /// Working tree vs `HEAD`.
    Head,
    /// Working tree vs the index (unstaged changes only).
    Index,
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum DiffSide {
    Text {
        text: String,
        eol: Eol,
        encoding: Encoding,
    },
    Binary {
        size: u64,
    },
    Missing,
    #[serde(rename_all = "camelCase")]
    TooLarge {
        size: u64,
        limit: u64,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDiff {
    pub(super) original: DiffSide,
    pub(super) modified: DiffSide,
    /// Version token of the working-tree file (for `fs_write` when discarding single hunks).
    pub(super) version: Option<String>,
    /// Branch-only content identity; omitted entirely for Uncommitted/discard callers.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) review: Option<super::review::ReviewIdentity>,
}

/// Paths handed to git are UI-supplied: confine them, then pass them as literal pathspecs.
fn literal(path: &str) -> String {
    format!(":(literal){path}")
}

/// Content of the blob named by `spec` (`<rev>:<path>` or `:<path>`); `Missing` when that tree or
/// stage has no such path.
pub(super) fn blob_side(top: &Path, spec: &str) -> CmdResult<DiffSide> {
    let out = git(top, ["cat-file", "blob", spec], MAX_TEXT_BYTES as usize)?;
    if out.truncated {
        let size = git(top, ["cat-file", "-s", spec], 64)?;
        let size = String::from_utf8_lossy(&size.stdout)
            .trim()
            .parse()
            .unwrap_or(0);
        return Ok(DiffSide::TooLarge {
            size,
            limit: MAX_TEXT_BYTES,
        });
    }
    if !out.status.success() {
        // Not present in that tree/stage (added, untracked, or no commits yet).
        return Ok(DiffSide::Missing);
    }
    let size = out.stdout.len() as u64;
    Ok(match text::decode(&out.stdout) {
        Some(decoded) => DiffSide::Text {
            text: decoded.text,
            eol: decoded.eol,
            encoding: decoded.encoding,
        },
        None => DiffSide::Binary { size },
    })
}

/// The working-tree side of a diff and the file's version token (`None` when it doesn't exist).
pub(super) fn worktree_side(file: &Path, path: &str) -> CmdResult<(DiffSide, Option<String>)> {
    match std::fs::metadata(file) {
        Ok(metadata) if metadata.is_file() => {
            let version = version_of(&metadata);
            let side = match read_file(file, path)? {
                FileContent::Text {
                    text,
                    eol,
                    encoding,
                    ..
                } => DiffSide::Text {
                    text,
                    eol,
                    encoding,
                },
                FileContent::Binary { size, .. } => DiffSide::Binary { size },
                FileContent::TooLarge { size, limit, .. } => DiffSide::TooLarge { size, limit },
            };
            Ok((side, Some(version)))
        }
        Ok(_) => Ok((DiffSide::Missing, None)),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok((DiffSide::Missing, None)),
        Err(err) => Err(CmdError::io(path, err)),
    }
}

fn diff(
    repo_root: &str,
    path: &str,
    orig_path: Option<&str>,
    base: DiffBase,
) -> CmdResult<FileDiff> {
    let top = canonical_root(repo_root)?;
    let file = resolve(&top, path)?;
    if let Some(orig) = orig_path {
        resolve(&top, orig)?;
    }
    // A rename staged in the index means the index already has the new path.
    let spec = match base {
        DiffBase::Head => format!("HEAD:{}", orig_path.unwrap_or(path)),
        DiffBase::Index => format!(":{path}"),
    };
    let original = blob_side(&top, &spec)?;
    let (modified, version) = worktree_side(&file, path)?;
    Ok(FileDiff {
        original,
        modified,
        version,
        review: None,
    })
}

/// Both sides of one file's diff: `base` (HEAD or index) vs the working tree.
#[tauri::command]
pub async fn git_diff_file(
    repo_root: String,
    path: String,
    orig_path: Option<String>,
    base: DiffBase,
) -> CmdResult<FileDiff> {
    blocking(move || diff(&repo_root, &path, orig_path.as_deref(), base)).await
}

fn in_head(top: &Path, path: &str) -> CmdResult<bool> {
    let spec = format!("HEAD:{path}");
    Ok(git(top, ["cat-file", "-e", spec.as_str()], 64)?
        .status
        .success())
}

fn remove_worktree_file(file: &Path, display: &str) -> CmdResult<()> {
    match std::fs::remove_file(file) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(CmdError::io(display, err)),
    }
}

fn run_git(top: &Path, args: &[&str], what: &str) -> CmdResult<()> {
    let out = git(top, args, 1024 * 1024)?;
    if out.ok() {
        Ok(())
    } else {
        Err(out.into_error(what))
    }
}

fn discard(
    repo_root: &str,
    path: &str,
    orig_path: Option<&str>,
    base: DiffBase,
    untracked: bool,
) -> CmdResult<()> {
    let top = canonical_root(repo_root)?;
    let file = resolve(&top, path)?;
    if untracked {
        return remove_worktree_file(&file, path);
    }
    match base {
        DiffBase::Index => {
            // Unstaged changes only: the worktree goes back to the staged content.
            let in_index = git(&top, ["cat-file", "-e", &format!(":{path}")], 64)?
                .status
                .success();
            if in_index {
                run_git(
                    &top,
                    &["restore", "--worktree", "--", &literal(path)],
                    "git restore",
                )
            } else {
                // Staged as deleted: the index has no content to restore, so match it.
                remove_worktree_file(&file, path)
            }
        }
        DiffBase::Head => {
            // Everything back to HEAD, staged and unstaged, for both sides of a rename.
            for candidate in std::iter::once(path).chain(orig_path) {
                let candidate_file = resolve(&top, candidate)?;
                if in_head(&top, candidate)? {
                    run_git(
                        &top,
                        &[
                            "restore",
                            "--source=HEAD",
                            "--staged",
                            "--worktree",
                            "--",
                            &literal(candidate),
                        ],
                        "git restore",
                    )?;
                } else {
                    run_git(
                        &top,
                        &[
                            "rm",
                            "--cached",
                            "--force",
                            "--quiet",
                            "--ignore-unmatch",
                            "--",
                            &literal(candidate),
                        ],
                        "git rm --cached",
                    )?;
                    remove_worktree_file(&candidate_file, candidate)?;
                }
            }
            Ok(())
        }
    }
}

/// Discards one file's changes relative to `base`: HEAD restores index and worktree (new files
/// are removed), index restores the worktree only. Untracked files are deleted.
#[tauri::command]
pub async fn git_discard_file(
    repo_root: String,
    path: String,
    orig_path: Option<String>,
    base: DiffBase,
    untracked: bool,
) -> CmdResult<()> {
    blocking(move || discard(&repo_root, &path, orig_path.as_deref(), base, untracked)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_porcelain_v2() {
        let raw = "# branch.oid 1234abcd\0# branch.head main\0# branch.upstream origin/main\0# branch.ab +2 -1\0\
1 .M N... 100644 100644 100644 aaa bbb src/a b.rs\0\
2 R. N... 100644 100644 100644 aaa bbb R100 new name.txt\0old name.txt\0\
u UU N... 100644 100644 100644 100644 a b c conflict.txt\0\
1 A. S... 000000 160000 160000 000 ccc sub\0\
? untracked dir/file.txt\0";
        let mut status = GitStatus::default();
        parse_status(raw.as_bytes(), &mut status);
        let branch = status.branch.unwrap();
        assert_eq!(branch.head, "main");
        assert_eq!(branch.oid.as_deref(), Some("1234abcd"));
        assert_eq!((branch.ahead, branch.behind), (2, 1));
        assert_eq!(status.files.len(), 5);
        assert_eq!(status.files[0].path, "src/a b.rs");
        assert_eq!(status.files[0].worktree, "M");
        assert_eq!(status.files[1].kind, EntryKind::Renamed);
        assert_eq!(status.files[1].path, "new name.txt");
        assert_eq!(status.files[1].orig_path.as_deref(), Some("old name.txt"));
        assert_eq!(status.files[2].kind, EntryKind::Unmerged);
        assert!(status.files[3].submodule);
        assert_eq!(status.files[4].path, "untracked dir/file.txt");
        assert_eq!(status.files[4].kind, EntryKind::Untracked);
    }

    #[test]
    fn initial_branch_has_no_oid() {
        let mut status = GitStatus::default();
        parse_status(b"# branch.oid (initial)\0# branch.head main\0", &mut status);
        assert_eq!(status.branch.unwrap().oid, None);
    }

    #[test]
    fn uncommitted_diff_omits_branch_review_identity() {
        let diff = FileDiff {
            original: DiffSide::Missing,
            modified: DiffSide::Text {
                text: "current\n".into(),
                eol: Eol::Lf,
                encoding: Encoding::Utf8,
            },
            version: Some("123:8".into()),
            review: None,
        };
        assert_eq!(
            serde_json::to_value(diff).unwrap(),
            serde_json::json!({
                "original": { "kind": "missing" },
                "modified": { "kind": "text", "text": "current\n", "eol": "lf", "encoding": "utf8" },
                "version": "123:8"
            })
        );
    }
}
