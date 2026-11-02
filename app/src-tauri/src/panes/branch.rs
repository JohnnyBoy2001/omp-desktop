//! Branch scope of the Changes tab: the net change a pull request will contain once everything is
//! committed and pushed — `merge-base(base, HEAD)` vs the working tree (commits, staged, unstaged
//! and untracked-but-not-ignored files) — plus base resolution, the remote branches for the base
//! picker, and an explicit fetch of the base.
//!
//! Nothing here fetches implicitly or writes the index/worktree; `git_fetch_base` updates exactly
//! one remote-tracking ref, and only when the user asks. Every git spawn costs ~0.2 s on some
//! machines (trace2/AV hooks), so independent invocations run in parallel rounds.

use std::{
    collections::HashMap,
    io::Read,
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use serde::Serialize;

use super::{
    error::{CmdError, CmdResult},
    fs::blocking,
    git::{EntryKind, FileDiff, GitStatus, parse_status},
    paths::canonical_root,
    process::{Limits, ProcessOutput, StopWhen, git, git_limited},
    review::{self, BranchReviewToken, ReviewEntry},
};

/// Files listed per refresh; the rest is counted but not listed.
const MAX_FILES: usize = 3000;
/// Line counts are computed only for diffs up to this many tracked files (`--numstat` cost).
const MAX_STAT_FILES: usize = 1500;
const MAX_DIFF_BYTES: usize = 16 * 1024 * 1024;
const MAX_STATUS_BYTES: usize = 16 * 1024 * 1024;
const MAX_REFS_BYTES: usize = 16 * 1024 * 1024;
/// Untracked files above this size are not line-counted.
const MAX_COUNT_BYTES: u64 = 4 * 1024 * 1024;
/// Bytes of untracked files read for line counts per refresh.
const COUNT_BUDGET: u64 = 64 * 1024 * 1024;
/// git treats a file as binary when a NUL appears in its first 8000 bytes.
const BINARY_SNIFF: usize = 8000;
/// Commits counted as unpublished on a branch without upstream.
const MAX_UNPUSHED: u32 = 1000;
const FETCH_TIMEOUT: Duration = Duration::from_secs(120);
/// Fallback bases after `<remote>/HEAD`, in order.
const DEFAULT_BRANCHES: [&str; 2] = ["main", "master"];
const PREFERRED_REMOTE: &str = "origin";

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum BaseSource {
    /// Picked by the user in the base picker.
    Override,
    /// Target branch of the open pull request.
    PullRequest,
    /// `<remote>/HEAD`: the remote's default branch.
    RemoteHead,
    /// `<remote>/main` or `<remote>/master`.
    Default,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedBase {
    /// Remote-tracking branch, e.g. `origin/main`.
    pub name: String,
    pub source: BaseSource,
    pub oid: String,
    /// `merge-base(base, HEAD)`: the left side of every diff.
    pub merge_base: String,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Problem {
    /// `unborn` | `noRemote` | `noBase` | `noMergeBase`.
    pub code: &'static str,
    pub message: String,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BranchEntry {
    /// `/`-separated path relative to the repository root (new path of a rename).
    pub path: String,
    pub orig_path: Option<String>,
    /// `A` added, `M` modified, `D` deleted, `R` renamed, `T` type changed, `U` unmerged.
    pub status: char,
    /// Line counts; `None` when unknown (binary, too large, or the diff was too big to count).
    pub added: Option<u32>,
    pub deleted: Option<u32>,
    pub binary: bool,
    /// New file not yet added to git (still part of the branch once committed).
    pub untracked: bool,
    pub submodule: bool,
}

#[derive(Serialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct BranchChanges {
    /// Current branch, `None` when HEAD is detached.
    pub head: Option<String>,
    /// HEAD commit, `None` before the first commit.
    pub head_oid: Option<String>,
    /// `@{upstream}` (e.g. `origin/feature`), with ahead/behind counts against it.
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    /// Commits not pushed: ahead of upstream, or (no upstream) on no remote branch. Capped at
    /// `MAX_UNPUSHED`; `None` when unknown (no remote).
    pub unpushed: Option<u32>,
    /// Remote bases are resolved against (`origin` when present).
    pub remote: Option<String>,
    pub base: Option<ResolvedBase>,
    /// Requested base (override or PR target) that has no local remote-tracking ref.
    pub requested_missing: Option<String>,
    /// Why there is no branch diff (then `files` is empty).
    pub problem: Option<Problem>,
    pub files: Vec<BranchEntry>,
    /// Changed files before the `MAX_FILES` cut.
    pub total: usize,
    pub truncated: bool,
    /// Too many files for line counts.
    pub stats_skipped: bool,
}

/// A base name as the picker shows it (`origin/main`): a ref name fragment that is safe to use in
/// `for-each-ref` patterns and refspecs (no globs, no option look-alikes, no revision syntax).
fn valid_ref_fragment(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with(['-', '/', '.'])
        && !name.ends_with(['/', '.'])
        && !name.ends_with(".lock")
        && !name.contains("..")
        && !name.contains("//")
        && !name.contains("@{")
        && !name
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || "~^:?*[\\".contains(c))
}

fn is_commit_id(oid: &str) -> bool {
    (4..=64).contains(&oid.len()) && oid.bytes().all(|b| b.is_ascii_hexdigit())
}

fn lines(out: &ProcessOutput) -> Vec<String> {
    out.stdout_text()
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(str::to_owned)
        .collect()
}

/// `refname → (oid, symref target)` for the refs matching `patterns` exactly.
fn read_refs(top: &Path, patterns: &[String]) -> CmdResult<HashMap<String, (String, String)>> {
    let mut args = vec![
        "for-each-ref".to_owned(),
        "--format=%(refname)%00%(objectname)%00%(symref)".to_owned(),
    ];
    args.extend(patterns.iter().cloned());
    let out = git(top, &args, MAX_REFS_BYTES)?;
    if !out.ok() {
        return Err(out.into_error("git for-each-ref"));
    }
    let mut refs = HashMap::new();
    for line in out.stdout_text().lines() {
        let mut parts = line.split('\0');
        let (Some(name), Some(oid), Some(symref)) = (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        // Patterns also match refs below them (`refs/remotes/origin/main/x`): keep exact hits.
        if patterns.iter().any(|p| p == name) {
            refs.insert(name.to_owned(), (oid.to_owned(), symref.to_owned()));
        }
    }
    Ok(refs)
}

fn ref_patterns(remote: &str, base: Option<&str>, pr_base: Option<&str>) -> Vec<String> {
    let mut patterns = vec![format!("refs/remotes/{remote}/HEAD")];
    patterns.extend(
        DEFAULT_BRANCHES
            .iter()
            .map(|b| format!("refs/remotes/{remote}/{b}")),
    );
    patterns.extend(base.map(|b| format!("refs/remotes/{b}")));
    patterns.extend(pr_base.map(|b| format!("refs/remotes/{remote}/{b}")));
    patterns
}

/// Picks the base: override, PR target, `<remote>/HEAD`, then `<remote>/main|master`.
/// Returns `(name, source, oid)` and the requested name that did not resolve, if any.
fn pick_base(
    refs: &HashMap<String, (String, String)>,
    remote: &str,
    base: Option<&str>,
    pr_base: Option<&str>,
) -> (Option<(String, BaseSource, String)>, Option<String>) {
    let lookup = |short: &str| {
        refs.get(&format!("refs/remotes/{short}"))
            .map(|(oid, _)| oid.clone())
    };
    let requested = base
        .map(|b| (b.to_owned(), BaseSource::Override))
        .or_else(|| pr_base.map(|b| (format!("{remote}/{b}"), BaseSource::PullRequest)));
    let mut missing = None;
    if let Some((name, source)) = requested {
        match lookup(&name) {
            Some(oid) => return (Some((name, source, oid)), None),
            None => missing = Some(name),
        }
    }
    if let Some((oid, target)) = refs.get(&format!("refs/remotes/{remote}/HEAD"))
        && let Some(name) = target.strip_prefix("refs/remotes/")
        && !oid.is_empty()
    {
        return (
            Some((name.to_owned(), BaseSource::RemoteHead, oid.clone())),
            missing,
        );
    }
    for branch in DEFAULT_BRANCHES {
        let name = format!("{remote}/{branch}");
        if let Some(oid) = lookup(&name) {
            return (Some((name, BaseSource::Default, oid)), missing);
        }
    }
    (None, missing)
}

/// One record of `git diff --raw -z`.
#[derive(Debug, PartialEq, Eq)]
struct RawEntry {
    status: char,
    path: String,
    orig_path: Option<String>,
    submodule: bool,
}

/// Line counts by (new) path; `None` counts = binary.
type Stats = HashMap<String, (Option<u32>, Option<u32>)>;

/// Parses `git diff -z --raw [--numstat]`: first `:mode mode sha sha STATUS\0path\0[dst\0]` per
/// file, then `added\tdeleted\tpath\0` (renames: `added\tdeleted\t\0src\0dst\0`) per file.
fn parse_diff(stdout: &[u8]) -> (Vec<RawEntry>, Stats) {
    let text = String::from_utf8_lossy(stdout);
    let mut fields = text.split('\0').peekable();
    let mut entries = Vec::new();
    while let Some(header) = fields.next_if(|f| f.starts_with(':')) {
        let parts: Vec<&str> = header[1..].split(' ').collect();
        let Some(first) = fields.next() else { break };
        if parts.len() < 5 {
            continue;
        }
        // `-M` without `-C`/`-B` (it also overrides `diff.renames=copies`) leaves A/D/M/R/T/U; git's `X`
        // ("unknown", a git bug) shows as modified.
        let status = parts[4]
            .chars()
            .next()
            .filter(|c| matches!(c, 'A' | 'D' | 'M' | 'R' | 'T' | 'U'))
            .unwrap_or('M');
        let submodule = parts[0] == "160000" || parts[1] == "160000";
        let (path, orig_path) = if status == 'R' {
            let Some(second) = fields.next() else { break };
            (second.to_owned(), Some(first.to_owned()))
        } else {
            (first.to_owned(), None)
        };
        entries.push(RawEntry {
            status,
            path,
            orig_path,
            submodule,
        });
    }
    let mut stats = HashMap::new();
    while let Some(record) = fields.next() {
        let mut parts = record.splitn(3, '\t');
        let (Some(added), Some(deleted), Some(path)) = (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        let path = if path.is_empty() {
            // Rename: source and destination follow as separate fields.
            let _src = fields.next();
            match fields.next() {
                Some(dst) => dst,
                None => break,
            }
        } else {
            path
        };
        stats.insert(path.to_owned(), (added.parse().ok(), deleted.parse().ok()));
    }
    (entries, stats)
}

/// Line count (as `--numstat` reports for a new file) or `None` for binary/oversized files.
fn count_lines(file: &Path, budget: &mut u64) -> (Option<u32>, bool) {
    let Ok(metadata) = std::fs::metadata(file) else {
        return (None, false);
    };
    if !metadata.is_file() || metadata.len() > MAX_COUNT_BYTES || metadata.len() > *budget {
        return (None, false);
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    let Ok(read) =
        std::fs::File::open(file).and_then(|f| f.take(MAX_COUNT_BYTES).read_to_end(&mut bytes))
    else {
        return (None, false);
    };
    *budget = budget.saturating_sub(read as u64);
    if bytes[..bytes.len().min(BINARY_SNIFF)].contains(&0) {
        return (None, true);
    }
    let newlines = bytes.iter().filter(|&&b| b == b'\n').count();
    let partial = usize::from(bytes.last().is_some_and(|&b| b != b'\n'));
    (Some((newlines + partial) as u32), false)
}

/// Tracked changes plus untracked files, sorted by path.
fn assemble(
    top: &Path,
    raw: Vec<RawEntry>,
    stats: Option<&Stats>,
    untracked: Vec<String>,
) -> Vec<BranchEntry> {
    let mut files: Vec<BranchEntry> = raw
        .into_iter()
        .map(|e| {
            let counts = stats.and_then(|s| s.get(&e.path));
            let binary = counts.is_some_and(|(a, d)| a.is_none() && d.is_none()) && !e.submodule;
            BranchEntry {
                added: counts.and_then(|c| c.0),
                deleted: counts.and_then(|c| c.1),
                binary,
                path: e.path,
                orig_path: e.orig_path,
                status: e.status,
                untracked: false,
                submodule: e.submodule,
            }
        })
        .collect();
    let deleted: HashMap<String, usize> = files
        .iter()
        .enumerate()
        .filter(|(_, f)| f.status == 'D')
        .map(|(i, f)| (f.path.clone(), i))
        .collect();
    let mut budget = COUNT_BUDGET;
    for path in untracked {
        // An untracked path that the base has (e.g. after `git rm --cached`) is a modification.
        if let Some(&i) = deleted.get(&path) {
            let entry = &mut files[i];
            entry.status = 'M';
            entry.untracked = true;
            entry.added = None;
            entry.deleted = None;
            continue;
        }
        // git lists a nested repository as `dir/`.
        if let Some(dir) = path.strip_suffix('/') {
            files.push(BranchEntry {
                path: dir.to_owned(),
                orig_path: None,
                status: 'A',
                added: None,
                deleted: None,
                binary: false,
                untracked: true,
                submodule: true,
            });
            continue;
        }
        let (added, binary) = count_lines(&top.join(&path), &mut budget);
        files.push(BranchEntry {
            path,
            orig_path: None,
            status: 'A',
            added,
            deleted: added.map(|_| 0),
            binary,
            untracked: true,
            submodule: false,
        });
    }
    files.sort_by(|a, b| a.path.as_bytes().cmp(b.path.as_bytes()));
    files
}

fn diff_args(formats: &[&str], base: &str) -> Vec<String> {
    let mut args: Vec<String> = [
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--ignore-submodules=dirty",
        "-z",
        "-M",
    ]
    .map(str::to_owned)
    .to_vec();
    args.extend(formats.iter().map(|f| (*f).to_owned()));
    args.extend(["--merge-base".to_owned(), base.to_owned(), "--".to_owned()]);
    args
}

/// `merge-base(base, head)` and the working tree's diff against it.
struct DiffRound {
    merge_base: CmdResult<ProcessOutput>,
    /// Diff output with its files, and line counts unless there were too many files to count.
    diff: CmdResult<(ProcessOutput, Vec<RawEntry>, Option<Stats>)>,
}

/// Runs the merge base and the diff against `base` (a ref or commit id) in parallel.
fn diff_round(top: &Path, base: &str, head: &str) -> DiffRound {
    std::thread::scope(|s| {
        let merge_base = s.spawn(|| git(top, ["merge-base", base, head], 4096));
        // One pass lists the files (`--raw`, all printed first), then counts lines (`--numstat`).
        // Counting a huge diff costs far more than listing it: past MAX_STAT_FILES files, stop and
        // list paths only.
        let records = Arc::new(AtomicUsize::new(0));
        let stop: StopWhen = Arc::new(move |buf: &[u8], from: usize| {
            let new = (from..buf.len())
                .filter(|&i| buf[i] == b':' && (i == 0 || buf[i - 1] == 0))
                .count();
            records.fetch_add(new, Ordering::Relaxed) + new > MAX_STAT_FILES
        });
        let limits = Limits {
            timeout: None,
            stop_when: Some(stop),
        };
        let diff = match git_limited(
            top,
            diff_args(&["--raw", "--numstat"], base),
            MAX_DIFF_BYTES,
            &limits,
        ) {
            Ok(out) if out.stopped => {
                git(top, diff_args(&["--raw"], base), MAX_DIFF_BYTES).map(|out| {
                    let (entries, _) = parse_diff(&out.stdout);
                    (out, entries, None)
                })
            }
            Ok(out) => {
                let (entries, stats) = parse_diff(&out.stdout);
                let stats = (!out.truncated).then_some(stats);
                Ok((out, entries, stats))
            }
            Err(err) => Err(err),
        };
        DiffRound {
            merge_base: merge_base.join().expect("merge-base thread"),
            diff,
        }
    })
}

fn branch_changes(
    repo_root: &str,
    base: Option<&str>,
    pr_base: Option<&str>,
) -> CmdResult<BranchChanges> {
    if let Some(b) = base
        && !valid_ref_fragment(b)
    {
        return Err(CmdError::invalid(format!("invalid base branch: {b}")));
    }
    // A PR target that isn't a plain branch name is ignored rather than fatal.
    let pr_base = pr_base.filter(|b| valid_ref_fragment(b));
    let top = canonical_root(repo_root)?;

    // One parallel round normally does it all: HEAD/upstream/untracked, the candidate base refs
    // (assuming `origin`), remotes, unpublished commits, and the diff against the likely base,
    // started before the base is confirmed. A second diff round runs only when the guess misses.
    let likely = match (base, pr_base) {
        (Some(b), _) => format!("refs/remotes/{b}"),
        (None, Some(p)) => format!("refs/remotes/{PREFERRED_REMOTE}/{p}"),
        (None, None) => format!("refs/remotes/{PREFERRED_REMOTE}/HEAD"),
    };
    let (status, refs, remotes, unpushed, speculative) = std::thread::scope(|s| {
        let status = s.spawn(|| {
            git(
                &top,
                [
                    "status",
                    "--porcelain=v2",
                    "-z",
                    "--branch",
                    "--untracked-files=all",
                    "--ignore-submodules=all",
                    "--no-renames",
                ],
                MAX_STATUS_BYTES,
            )
        });
        let refs = s.spawn(|| read_refs(&top, &ref_patterns(PREFERRED_REMOTE, base, pr_base)));
        let unpushed = s.spawn(|| {
            git(
                &top,
                [
                    "rev-list",
                    "--count",
                    &format!("--max-count={MAX_UNPUSHED}"),
                    "HEAD",
                    "--not",
                    "--remotes",
                ],
                64,
            )
        });
        let speculative = s.spawn(|| diff_round(&top, &likely, "HEAD"));
        let remotes = git(&top, ["remote"], 1024 * 1024);
        (
            status.join().expect("status thread"),
            refs.join().expect("refs thread"),
            remotes,
            unpushed.join().expect("rev-list thread"),
            speculative.join().expect("diff thread"),
        )
    });
    let status = status?;
    if !status.status.success() && !status.truncated {
        return Err(status.into_error("git status"));
    }
    let mut parsed = GitStatus::default();
    parse_status(&status.stdout, &mut parsed);
    let branch = parsed.branch.unwrap_or_default();
    let untracked: Vec<String> = parsed
        .files
        .into_iter()
        .filter(|f| f.kind == EntryKind::Untracked)
        .map(|f| f.path)
        .collect();
    let remotes = remotes?;
    let remotes = if remotes.ok() {
        lines(&remotes)
    } else {
        Vec::new()
    };
    let remote = remotes
        .iter()
        .find(|r| *r == PREFERRED_REMOTE)
        .or(remotes.first())
        .cloned();

    // Unpushed: ahead of the upstream, else commits on no remote branch at all.
    let unpushed = match &branch.upstream {
        Some(_) => Some(branch.ahead),
        None => unpushed
            .ok()
            .filter(|out| out.ok() && remote.is_some())
            .and_then(|out| out.stdout_text().trim().parse().ok()),
    };
    let mut result = BranchChanges {
        head: (branch.head != "(detached)" && !branch.head.is_empty()).then(|| branch.head.clone()),
        head_oid: branch.oid.clone(),
        upstream: branch.upstream.clone(),
        ahead: branch.ahead,
        behind: branch.behind,
        unpushed,
        remote: remote.clone(),
        ..BranchChanges::default()
    };
    let Some(head_oid) = branch.oid.clone() else {
        result.problem = Some(Problem {
            code: "unborn",
            message: "This branch has no commits yet, so there is nothing to compare with a base."
                .into(),
        });
        return Ok(result);
    };
    let Some(remote) = remote else {
        result.problem = Some(Problem {
            code: "noRemote",
            message: "This repository has no remote, so there is no base branch to compare with."
                .into(),
        });
        return Ok(result);
    };
    let refs = if remote == PREFERRED_REMOTE {
        refs?
    } else {
        read_refs(&top, &ref_patterns(&remote, base, pr_base))?
    };
    let (picked, missing) = pick_base(&refs, &remote, base, pr_base);
    result.requested_missing = missing;
    let Some((name, source, base_oid)) = picked else {
        result.problem = Some(Problem {
            code: "noBase",
            message: format!(
                "No base branch found: {remote}/HEAD, {remote}/main and {remote}/master don't exist locally. Pick a base or fetch one."
            ),
        });
        return Ok(result);
    };
    // The guess holds when the likely ref is the picked commit (merge base and diff depend only on it).
    let round = if refs.get(&likely).is_some_and(|(oid, _)| *oid == base_oid) {
        speculative
    } else {
        diff_round(&top, &base_oid, &head_oid)
    };

    let merge_base = round.merge_base?;
    let merge_base_oid = merge_base.stdout_text().trim().to_owned();
    if !merge_base.ok() || !is_commit_id(&merge_base_oid) {
        let shallow = git(&top, ["rev-parse", "--is-shallow-repository"], 64)
            .is_ok_and(|o| o.stdout_text().trim() == "true");
        result.problem = Some(Problem {
            code: "noMergeBase",
            message: if shallow {
                format!(
                    "HEAD and {name} share no history in this shallow clone. Fetch more history (git fetch --unshallow) to compare."
                )
            } else {
                format!("HEAD and {name} have no common ancestor.")
            },
        });
        return Ok(result);
    }
    result.base = Some(ResolvedBase {
        name,
        source,
        oid: base_oid,
        merge_base: merge_base_oid,
    });
    let (diff, entries, stats) = round.diff?;
    if !diff.status.success() && !diff.truncated {
        return Err(diff.into_error("git diff"));
    }
    result.stats_skipped = stats.is_none() && !entries.is_empty();
    let mut files = assemble(&top, entries, stats.as_ref(), untracked);
    result.total = files.len();
    result.truncated = diff.truncated || parsed.truncated || files.len() > MAX_FILES;
    files.truncate(MAX_FILES);
    result.files = files;
    Ok(result)
}

/// The branch's net changes against its base (see module docs). `base` overrides the base
/// (`<remote>/<branch>`); `pr_base` is the open pull request's target branch name.
#[tauri::command]
pub async fn git_branch_changes(
    repo_root: String,
    base: Option<String>,
    pr_base: Option<String>,
) -> CmdResult<BranchChanges> {
    blocking(move || branch_changes(&repo_root, base.as_deref(), pr_base.as_deref())).await
}

fn branch_diff(repo_root: &str, merge_base: &str, entry: &ReviewEntry) -> CmdResult<FileDiff> {
    review::selected(repo_root, merge_base, entry)
}

/// Both sides of one Branch file and the identity of this exact rendered snapshot.
#[tauri::command]
pub async fn git_branch_diff_file(
    repo_root: String,
    merge_base: String,
    entry: ReviewEntry,
) -> CmdResult<FileDiff> {
    blocking(move || branch_diff(&repo_root, &merge_base, &entry)).await
}

/// Revalidates only requested review marks, without returning or decoding text.
#[tauri::command]
pub async fn git_branch_review_tokens(
    repo_root: String,
    merge_base: String,
    entries: Vec<ReviewEntry>,
) -> CmdResult<Vec<BranchReviewToken>> {
    blocking(move || review::tokens(&repo_root, &merge_base, entries)).await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteBranches {
    /// `<remote>/<branch>` names, without `<remote>/HEAD`.
    branches: Vec<String>,
    truncated: bool,
}

fn remote_branches(repo_root: &str) -> CmdResult<RemoteBranches> {
    let top = canonical_root(repo_root)?;
    let out = git(
        &top,
        ["for-each-ref", "--format=%(refname)", "refs/remotes"],
        MAX_REFS_BYTES,
    )?;
    if !out.status.success() && !out.truncated {
        return Err(out.into_error("git for-each-ref"));
    }
    let text = out.stdout_text();
    let mut lines: Vec<&str> = text.lines().collect();
    if out.truncated {
        lines.pop(); // possibly cut mid-name
    }
    let branches = lines
        .into_iter()
        .filter_map(|l| l.trim().strip_prefix("refs/remotes/"))
        .filter(|b| !b.ends_with("/HEAD") && b.contains('/'))
        .map(str::to_owned)
        .collect();
    Ok(RemoteBranches {
        branches,
        truncated: out.truncated,
    })
}

/// Remote-tracking branches for the base picker.
#[tauri::command]
pub async fn git_remote_branches(repo_root: String) -> CmdResult<RemoteBranches> {
    blocking(move || remote_branches(&repo_root)).await
}

/// Masks credentials embedded in URLs (`https://user:token@host`) before text reaches the UI.
pub(crate) fn redact_urls(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(i) = rest.find("://") {
        let (before, after) = rest.split_at(i + 3);
        out.push_str(before);
        let end = after
            .find(|c: char| c == '/' || c.is_whitespace() || c == '\'' || c == '"')
            .unwrap_or(after.len());
        let authority = &after[..end];
        match authority.rfind('@') {
            Some(at) => {
                out.push_str("***");
                out.push_str(&authority[at..]);
            }
            None => out.push_str(authority),
        }
        rest = &after[end..];
    }
    out.push_str(rest);
    out
}

fn fetch_base(repo_root: &str, base: &str) -> CmdResult<()> {
    if !valid_ref_fragment(base) {
        return Err(CmdError::invalid(format!("invalid base branch: {base}")));
    }
    let top = canonical_root(repo_root)?;
    let remotes = git(&top, ["remote"], 1024 * 1024)?;
    if !remotes.ok() {
        return Err(remotes.into_error("git remote"));
    }
    // Remote names may contain `/`: the longest remote prefix wins.
    let (remote, branch) = lines(&remotes)
        .into_iter()
        .filter_map(|r| {
            let branch = base.strip_prefix(&r)?.strip_prefix('/')?.to_owned();
            Some((r, branch))
        })
        .max_by_key(|(r, _)| r.len())
        .ok_or_else(|| CmdError::invalid(format!("{base} is not on a configured remote")))?;
    let refspec = format!("+refs/heads/{branch}:refs/remotes/{remote}/{branch}");
    let out = git_limited(
        &top,
        [
            "fetch",
            "--no-tags",
            "--no-write-fetch-head",
            "--quiet",
            remote.as_str(),
            refspec.as_str(),
        ],
        1024 * 1024,
        &Limits::timeout(FETCH_TIMEOUT),
    )?;
    if out.ok() {
        return Ok(());
    }
    let err = out.into_error(&format!("git fetch {remote} {branch}"));
    Err(CmdError::new(err.code, redact_urls(&err.message)))
}

/// Fetches one base branch (`<remote>/<branch>`) into its remote-tracking ref; the only network
/// operation of the Changes tab, run on explicit user request.
#[tauri::command]
pub async fn git_fetch_base(repo_root: String, base: String) -> CmdResult<()> {
    blocking(move || fetch_base(&repo_root, &base)).await
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;

    #[test]
    fn parses_raw_then_numstat() {
        let out = b":100644 100644 aaa bbb M\0src/a b.rs\0:000000 100644 000 ccc A\0new.txt\0\
:100644 100644 ddd eee R087\0old name.txt\0new name.txt\0:160000 160000 f g M\0sub\0\
3\t1\tsrc/a b.rs\0-\t-\tnew.txt\x001\t2\t\0old name.txt\0new name.txt\x000\t0\tsub\0";
        let (entries, stats) = parse_diff(out);
        assert_eq!(entries.len(), 4);
        assert_eq!(entries[0].path, "src/a b.rs");
        assert_eq!(entries[2].status, 'R');
        assert_eq!(entries[2].path, "new name.txt");
        assert_eq!(entries[2].orig_path.as_deref(), Some("old name.txt"));
        assert!(entries[3].submodule);
        assert_eq!(stats["src/a b.rs"], (Some(3), Some(1)));
        assert_eq!(stats["new.txt"], (None, None));
        assert_eq!(stats["new name.txt"], (Some(1), Some(2)));
        assert_eq!(stats.len(), 4);
        // Raw only (line counts skipped): no stats.
        let (entries, stats) = parse_diff(b":100644 100644 a b M\0x\0:100644 100644 c d X\0y\0");
        assert_eq!((entries.len(), stats.len()), (2, 0));
        // git's "unknown" change type shows as modified.
        assert_eq!(entries[1].status, 'M');
    }

    #[test]
    fn validates_ref_fragments_and_redacts() {
        assert!(valid_ref_fragment("origin/main"));
        assert!(valid_ref_fragment("origin/users/me/feature-1"));
        for bad in [
            "", "-x", "origin/*", "a..b", "a b", "a:b", "x@{1}", "x.lock", "x/",
        ] {
            assert!(!valid_ref_fragment(bad), "{bad}");
        }
        assert_eq!(
            redact_urls("fatal: unable to access 'https://user:tok@host/x.git/': 403"),
            "fatal: unable to access 'https://***@host/x.git/': 403"
        );
        assert_eq!(redact_urls("see https://host/a"), "see https://host/a");
    }

    /// Temp repositories for end-to-end checks (real git, no network: `origin` is a local bare repo).
    struct Fixture {
        dir: PathBuf,
    }

    impl Fixture {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir()
                .join(format!("omp-panes-branch-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            let dir = crate::panes::paths::simplify(std::fs::canonicalize(&dir).unwrap());
            Self { dir }
        }

        fn git(&self, cwd: &str, args: &[&str]) -> String {
            let cwd = self.dir.join(cwd);
            let out = std::process::Command::new("git")
                .args([
                    "-c",
                    "user.name=t",
                    "-c",
                    "user.email=t@t",
                    "-c",
                    "core.autocrlf=false",
                ])
                .args([
                    "-c",
                    "init.defaultBranch=main",
                    "-c",
                    "commit.gpgsign=false",
                ])
                .args(args)
                .current_dir(&cwd)
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "git {args:?}: {}",
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8_lossy(&out.stdout).trim().to_owned()
        }

        fn write(&self, path: &str, content: &[u8]) {
            let file = self.dir.join("work").join(path);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, content).unwrap();
        }

        fn work(&self) -> String {
            self.dir.join("work").to_string_lossy().into_owned()
        }

        /// `origin` (bare) with `main` (2 commits), cloned to `work` on branch `feature`.
        fn cloned(name: &str) -> Self {
            let f = Self::new(name);
            f.git("", &["init", "--bare", "-b", "main", "origin.git"]);
            f.git("", &["init", "-b", "main", "seed"]);
            std::fs::write(f.dir.join("seed/keep.txt"), "one\ntwo\nthree\n").unwrap();
            std::fs::write(f.dir.join("seed/gone.txt"), "bye\n").unwrap();
            std::fs::write(f.dir.join("seed/old.txt"), "a\nb\nc\nd\ne\nf\ng\nh\n").unwrap();
            f.git("seed", &["add", "."]);
            f.git("seed", &["commit", "-m", "base"]);
            f.git("seed", &["remote", "add", "origin", "../origin.git"]);
            f.git("seed", &["push", "-q", "origin", "main"]);
            f.git("", &["clone", "-q", "origin.git", "work"]);
            f.git("work", &["checkout", "-q", "-b", "feature"]);
            f
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn by_path(changes: &BranchChanges) -> HashMap<&str, &BranchEntry> {
        changes.files.iter().map(|f| (f.path.as_str(), f)).collect()
    }

    #[test]
    fn branch_diff_covers_commits_index_worktree_and_untracked() {
        let f = Fixture::cloned("full");
        // Committed on the branch: modify, rename, delete, binary add.
        f.write("keep.txt", b"one\nTWO\nthree\nfour\n");
        f.git("work", &["mv", "old.txt", "renamed.txt"]);
        f.git("work", &["rm", "-q", "gone.txt"]);
        f.write("img.bin", &[0, 1, 2, 3, 0, 255]);
        f.git("work", &["add", "-A"]);
        f.git("work", &["commit", "-qm", "feature work"]);
        // Base moves on after the branch point: not part of the branch diff.
        f.git(
            "seed",
            &["commit", "-q", "--allow-empty", "-m", "later on main"],
        );
        std::fs::write(f.dir.join("seed/main-only.txt"), "x\n").unwrap();
        f.git("seed", &["add", "."]);
        f.git("seed", &["commit", "-qm", "main only"]);
        f.git("seed", &["push", "-q", "origin", "main"]);
        // Staged, unstaged and untracked edits.
        f.write("staged.txt", b"s1\ns2\n");
        f.git("work", &["add", "staged.txt"]);
        f.write("keep.txt", b"one\nTWO\nthree\nfour\nfive\n");
        f.write("dir/untracked.txt", b"u1\nu2\nu3");
        f.write("ignored.log", b"x\n");
        f.write(".gitignore", b"*.log\n");

        let work = f.work();
        let before = branch_changes(&work, None, None).unwrap();
        let base = before.base.as_ref().unwrap();
        assert_eq!(base.name, "origin/main");
        assert_eq!(base.source, BaseSource::RemoteHead);
        assert_eq!(before.head.as_deref(), Some("feature"));
        assert_eq!(before.upstream, None);
        assert_eq!(before.unpushed, Some(1));
        let files = by_path(&before);
        assert_eq!(files.len(), 7, "{:#?}", before.files);
        assert_eq!(
            (
                files["keep.txt"].status,
                files["keep.txt"].added,
                files["keep.txt"].deleted
            ),
            ('M', Some(3), Some(1))
        );
        assert_eq!(files["renamed.txt"].status, 'R');
        assert_eq!(files["renamed.txt"].orig_path.as_deref(), Some("old.txt"));
        assert_eq!(files["gone.txt"].status, 'D');
        assert!(files["img.bin"].binary);
        assert_eq!(files["staged.txt"].added, Some(2));
        let untracked = files["dir/untracked.txt"];
        assert!(untracked.untracked && untracked.status == 'A' && untracked.added == Some(3));
        assert!(files.contains_key(".gitignore") && !files.contains_key("ignored.log"));
        assert!(
            !files.contains_key("main-only.txt"),
            "base-only change leaked: origin/main is stale"
        );

        // Fetch the moved base: merge-base stays at the branch point, so the file list is unchanged.
        let old_oid = base.oid.clone();
        fetch_base(&work, "origin/main").unwrap();
        let after = branch_changes(&work, None, None).unwrap();
        let base_after = after.base.as_ref().unwrap();
        assert_ne!(base_after.oid, old_oid);
        assert_eq!(
            base_after.merge_base,
            before.base.as_ref().unwrap().merge_base
        );
        assert_eq!(after.files, before.files);

        // File sides: base content at the merge base vs the working tree.
        let mb = &base_after.merge_base;
        let entry = |path: &str, orig_path: Option<&str>, status| ReviewEntry {
            path: path.into(),
            orig_path: orig_path.map(str::to_owned),
            status,
        };
        let renamed = branch_diff(&work, mb, &entry("renamed.txt", Some("old.txt"), 'R')).unwrap();
        assert!(
            matches!(renamed.original, crate::panes::git::DiffSide::Text { ref text, .. } if text.starts_with("a\nb"))
        );
        let gone = branch_diff(&work, mb, &entry("gone.txt", None, 'D')).unwrap();
        assert!(matches!(
            gone.modified,
            crate::panes::git::DiffSide::Missing
        ));
        let added = branch_diff(&work, mb, &entry("dir/untracked.txt", None, 'A')).unwrap();
        assert!(matches!(
            added.original,
            crate::panes::git::DiffSide::Missing
        ));
        assert!(branch_diff(&work, "HEAD~1", &entry("keep.txt", None, 'M')).is_err());
        assert!(branch_diff(&work, mb, &entry("../x", None, 'M')).is_err());
    }

    #[test]
    fn base_resolution_order_and_overrides() {
        let f = Fixture::cloned("bases");
        f.git("seed", &["checkout", "-q", "-b", "develop"]);
        f.git("seed", &["commit", "-q", "--allow-empty", "-m", "dev"]);
        f.git("seed", &["push", "-q", "origin", "develop"]);
        f.git("work", &["fetch", "-q", "origin"]);
        let work = f.work();

        // PR target wins over origin/HEAD; override wins over both.
        let pr = branch_changes(&work, None, Some("develop")).unwrap();
        let base = pr.base.unwrap();
        assert_eq!(
            (base.name.as_str(), base.source),
            ("origin/develop", BaseSource::PullRequest)
        );
        let over = branch_changes(&work, Some("origin/main"), Some("develop")).unwrap();
        assert_eq!(over.base.unwrap().source, BaseSource::Override);
        // A missing requested base falls back and is reported.
        let missing = branch_changes(&work, Some("origin/nope"), None).unwrap();
        assert_eq!(missing.requested_missing.as_deref(), Some("origin/nope"));
        assert_eq!(missing.base.unwrap().source, BaseSource::RemoteHead);
        // No origin/HEAD: origin/main, then origin/master.
        f.git("work", &["remote", "set-head", "origin", "-d"]);
        let fallback = branch_changes(&work, None, None).unwrap();
        assert_eq!(fallback.base.unwrap().source, BaseSource::Default);
        // Base == HEAD: no changes.
        f.git("work", &["checkout", "-q", "--detach", "origin/main"]);
        let same = branch_changes(&work, None, None).unwrap();
        assert_eq!(same.head, None);
        let base = same.base.unwrap();
        assert_eq!(Some(base.merge_base), same.head_oid);
        assert!(same.files.is_empty());
        assert!(branch_changes(&work, Some("--upload-pack=x"), None).is_err());

        let branches = remote_branches(&work).unwrap();
        assert!(branches.branches.contains(&"origin/develop".to_owned()));
        assert!(!branches.branches.iter().any(|b| b.ends_with("/HEAD")));
    }

    #[test]
    fn upstream_and_problems() {
        let f = Fixture::cloned("problems");
        let work = f.work();
        f.write("a.txt", b"a\n");
        f.git("work", &["add", "."]);
        f.git("work", &["commit", "-qm", "a"]);
        f.git("work", &["push", "-q", "-u", "origin", "feature"]);
        f.write("b.txt", b"b\n");
        f.git("work", &["add", "."]);
        f.git("work", &["commit", "-qm", "b"]);
        let tracked = branch_changes(&work, None, None).unwrap();
        assert_eq!(tracked.upstream.as_deref(), Some("origin/feature"));
        assert_eq!(
            (tracked.ahead, tracked.behind, tracked.unpushed),
            (1, 0, Some(1))
        );
        assert_eq!(tracked.files.len(), 2);

        // No remote at all.
        f.git("", &["init", "-q", "-b", "main", "lonely"]);
        std::fs::write(f.dir.join("lonely/x.txt"), "x").unwrap();
        f.git("lonely", &["add", "."]);
        f.git("lonely", &["commit", "-qm", "x"]);
        let lonely = f.dir.join("lonely").to_string_lossy().into_owned();
        assert_eq!(
            branch_changes(&lonely, None, None)
                .unwrap()
                .problem
                .unwrap()
                .code,
            "noRemote"
        );
        // Unborn branch.
        f.git("", &["init", "-q", "-b", "main", "empty"]);
        let empty = f.dir.join("empty").to_string_lossy().into_owned();
        assert_eq!(
            branch_changes(&empty, None, None)
                .unwrap()
                .problem
                .unwrap()
                .code,
            "unborn"
        );
        // Unrelated history.
        f.git("work", &["checkout", "-q", "--orphan", "island"]);
        f.git("work", &["commit", "-qm", "island"]);
        assert_eq!(
            branch_changes(&work, None, None)
                .unwrap()
                .problem
                .unwrap()
                .code,
            "noMergeBase"
        );
    }

    #[test]
    fn huge_diffs_list_paths_without_line_counts() {
        let f = Fixture::cloned("huge");
        for i in 0..MAX_STAT_FILES + 20 {
            f.write(&format!("gen/{i:05}.txt"), b"x\n");
        }
        f.git("work", &["add", "gen"]);
        f.git("work", &["commit", "-qm", "many"]);
        let changes = branch_changes(&f.work(), None, None).unwrap();
        assert_eq!(changes.total, MAX_STAT_FILES + 20);
        assert!(changes.stats_skipped && !changes.truncated);
        assert!(
            changes
                .files
                .iter()
                .all(|e| e.status == 'A' && e.added.is_none())
        );
    }
}
