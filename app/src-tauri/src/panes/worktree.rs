//! Left-pane git worktree support: which repository a session folder belongs to (linked worktrees
//! nest under their repository's main working tree), the placement folders the folder menu's
//! "New worktree" offers, creating a worktree in one of them, and removing a linked worktree
//! ("Remove worktree"). A new worktree starts at the freshly fetched main branch of the repository's
//! remote (`base_remote`), or at the local default branch, with a warning, when there is no remote
//! or the fetch fails. It follows its placement's rule file (`worktree_rule`): branch prefix, extra
//! environment, optional cone-mode sparse checkout.

use std::{
    collections::{BTreeMap, HashSet},
    ffi::OsStr,
    io::Write,
    path::{MAIN_SEPARATOR, Path, PathBuf},
    time::{Duration, Instant},
};

use serde::Serialize;
use tauri::State;

use super::{
    PanesState,
    branch::redact_urls,
    error::{CmdError, CmdResult},
    fs::blocking,
    paths::{canonical_root, canonicalize, join_relative},
    process::{Limits, git, git_env, git_limited},
    worktree_rule::{self, RULE_FILE, Rule, SparseRule},
};

/// Default placement: the folder under the main working tree that holds worktrees created here.
pub(crate) const WORKTREES_DIR: &str = ".worktrees";
const MAX_OUTPUT: usize = 64 * 1024;
/// `git worktree list` output (one short record per worktree).
const MAX_LIST: usize = 1024 * 1024;
/// `git ls-tree` of a product root.
const MAX_TREE: usize = 4 * 1024 * 1024;
/// Folders looked up at once; each lookup is one or two git processes.
const MAX_PARALLEL: usize = 8;
/// The remote new worktrees start from when the current branch has no upstream remote.
const ORIGIN: &str = "origin";
/// Fetching the base of a large repository can take minutes; a hung fetch is abandoned after this.
const FETCH_TIMEOUT: Duration = Duration::from_secs(10 * 60);

#[derive(Serialize, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeInfo {
    /// Canonical toplevel of the work tree containing the folder; `None` outside any work tree.
    toplevel: Option<String>,
    /// Canonical root of the repository's main working tree; `None` outside a work tree, and for
    /// linked worktrees of a bare repository.
    main_root: Option<String>,
    /// The folder is inside a linked worktree (`git worktree add`), not the main working tree.
    linked: bool,
}

/// A folder new worktrees can be created in.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Placement {
    #[serde(skip)]
    dir: PathBuf,
    /// Canonical folder; the default one may not exist yet.
    path: String,
    /// The rule file's label, else the folder name.
    label: String,
    /// `<main working tree>\.worktrees`.
    is_default: bool,
    /// The effective rule (`Rule::default()` without a rule file); `None` exactly when
    /// `rule_error` is set, and then creating here is refused.
    rule: Option<Rule>,
    rule_error: Option<String>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct WorktreePlacements {
    main_root: String,
    placements: Vec<Placement>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeProducts {
    /// `origin/<main branch>`, read locally (not fetched).
    base_ref: String,
    /// Folder names under the rule's product root at `base_ref`, sorted case-insensitively.
    products: Vec<String>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CreatedWorktree {
    /// Canonical folder of the new worktree.
    path: String,
    branch: String,
    /// `<remote>/<main branch>`, fetched just before creating; the local branch (`main`, `master`,
    /// or the main working tree's current branch, `HEAD` when detached) when there is no remote
    /// or the fetch failed.
    base_ref: String,
    base_commit: String,
    /// Products checked out by a sparse placement; `None` for a full checkout.
    products: Option<Vec<String>>,
    /// Why the worktree started from a local branch instead of the latest remote main; `None`
    /// when it started from the fetched remote main.
    warning: Option<String>,
}

/// Where `git rev-parse` places a folder.
struct Repo {
    toplevel: PathBuf,
    git_dir: PathBuf,
    common_dir: PathBuf,
}

impl Repo {
    /// A linked worktree has its own git dir under the shared (common) one.
    fn linked(&self) -> bool {
        self.git_dir != self.common_dir
    }
}

fn display(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

fn canonical(path: &str) -> CmdResult<PathBuf> {
    canonicalize(Path::new(path)).map_err(|e| CmdError::io(path, e))
}

/// The work tree containing `cwd` (canonical), or `None` outside any work tree.
fn repo(cwd: &Path) -> CmdResult<Option<Repo>> {
    let out = git(
        cwd,
        [
            "rev-parse",
            "--path-format=absolute",
            "--show-toplevel",
            "--git-dir",
            "--git-common-dir",
        ],
        MAX_OUTPUT,
    )?;
    if !out.ok() {
        if out.stderr.contains("not a git repository") {
            return Ok(None);
        }
        return Err(out.into_error("git rev-parse"));
    }
    let text = out.stdout_text();
    let mut lines = text.lines();
    let (Some(top), Some(git_dir), Some(common_dir)) = (lines.next(), lines.next(), lines.next())
    else {
        return Ok(None);
    };
    Ok(Some(Repo {
        toplevel: canonical(top)?,
        git_dir: canonical(git_dir)?,
        common_dir: canonical(common_dir)?,
    }))
}

/// One record of `git worktree list --porcelain -z`.
pub(crate) struct Listed {
    pub(crate) path: String,
    bare: bool,
    /// Its folder is gone (`git worktree prune` would drop it).
    pub(crate) prunable: bool,
    /// Checked-out branch without `refs/heads/`; `None` when detached (or bare).
    branch: Option<String>,
}

/// Records are a `worktree <path>` field plus attribute fields, each record ended by an empty field.
/// The first record is the main working tree. Git names a linked worktree by its `gitdir` file
/// minus a `/.git` suffix; a `gitdir` written with `\` separators keeps `\.git`, dropped here too.
fn parse_worktree_list(out: &[u8]) -> Vec<Listed> {
    let mut list: Vec<Listed> = Vec::new();
    for field in out.split(|&b| b == 0).filter(|f| !f.is_empty()) {
        let field = String::from_utf8_lossy(field);
        if let Some(path) = field.strip_prefix("worktree ") {
            let path = path.strip_suffix("\\.git").unwrap_or(path);
            list.push(Listed {
                path: path.to_owned(),
                bare: false,
                prunable: false,
                branch: None,
            });
        } else if let Some(last) = list.last_mut() {
            let (key, value) = field.split_once(' ').unwrap_or((&field, ""));
            match key {
                "bare" => last.bare = true,
                "prunable" => last.prunable = true,
                "branch" => {
                    last.branch = Some(
                        value
                            .strip_prefix("refs/heads/")
                            .unwrap_or(value)
                            .to_owned(),
                    )
                }
                _ => {}
            }
        }
    }
    list
}

pub(crate) fn worktree_list(cwd: &Path) -> CmdResult<Vec<Listed>> {
    let out = git(cwd, ["worktree", "list", "--porcelain", "-z"], MAX_LIST)?;
    if !out.ok() {
        return Err(out.into_error("git worktree list"));
    }
    Ok(parse_worktree_list(&out.stdout))
}

/// Canonical main working tree of `repo`'s repository; `None` for a bare repository (or a main
/// working tree that no longer exists).
fn main_root(repo: &Repo) -> CmdResult<Option<PathBuf>> {
    if !repo.linked() {
        return Ok(Some(repo.toplevel.clone()));
    }
    match worktree_list(&repo.toplevel)?.into_iter().next() {
        Some(main) if !main.bare => Ok(canonicalize(Path::new(&main.path)).ok()),
        _ => Ok(None),
    }
}

/// Canonical main working tree of the repository containing folder `path` (the first
/// `git worktree list` record when `path` is a linked worktree); `None` outside a repository or for
/// a bare one. Used by the Updates tab (`updates.rs`) to find the checkout to update.
pub(crate) fn main_working_tree(path: &str) -> CmdResult<Option<PathBuf>> {
    let cwd = canonical_root(path)?;
    match repo(&cwd)? {
        Some(repo) => main_root(&repo),
        None => Ok(None),
    }
}

/// Facts for one folder; any failure (missing folder, no git, not a repository) reads as "not in a
/// repository".
fn info(path: &str) -> WorktreeInfo {
    let Some(repo) = canonical_root(path)
        .ok()
        .and_then(|cwd| repo(&cwd).ok().flatten())
    else {
        return WorktreeInfo::default();
    };
    WorktreeInfo {
        toplevel: Some(display(&repo.toplevel)),
        main_root: main_root(&repo).ok().flatten().as_deref().map(display),
        linked: repo.linked(),
    }
}

fn worktree_info(paths: &[String]) -> Vec<WorktreeInfo> {
    let mut infos = Vec::with_capacity(paths.len());
    for chunk in paths.chunks(MAX_PARALLEL) {
        std::thread::scope(|s| {
            let lookups: Vec<_> = chunk.iter().map(|p| s.spawn(move || info(p))).collect();
            infos.extend(lookups.into_iter().map(|l| l.join().unwrap_or_default()));
        });
    }
    infos
}

/// Repository facts for each folder, in input order (left-pane nesting).
#[tauri::command]
pub async fn git_worktree_info(paths: Vec<String>) -> CmdResult<Vec<WorktreeInfo>> {
    blocking(move || Ok(worktree_info(&paths))).await
}

/// The work tree containing UI folder `cwd` and its repository's canonical main working tree.
fn open(cwd: &str) -> CmdResult<(Repo, PathBuf)> {
    let cwd = canonical_root(cwd)?;
    let repo = repo(&cwd)?.ok_or_else(|| {
        CmdError::new(
            "not_repo",
            format!("{} is not inside a git work tree", cwd.display()),
        )
    })?;
    let main = main_root(&repo)?.ok_or_else(|| {
        CmdError::new(
            "no_main_worktree",
            "the repository has no main working tree (bare repository)",
        )
    })?;
    Ok((repo, main))
}

/// Comparison key of a path: trailing separators dropped and, on Windows (case-insensitive file
/// names), `/` unified to `\` and lower-cased.
fn path_key(path: &Path) -> String {
    let text = display(path);
    let text = if cfg!(windows) {
        text.replace('/', "\\").to_lowercase()
    } else {
        text
    };
    text.trim_end_matches(MAIN_SEPARATOR).to_owned()
}

/// Key `path` is key `ancestor` or below it.
fn within(path: &str, ancestor: &str) -> bool {
    path.strip_prefix(ancestor)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with(MAIN_SEPARATOR))
}

/// Placement folders of the repository whose canonical main working tree is `main`, in menu order:
/// 1. `<main>\.worktrees`, the default, listed even before it exists;
/// 2. sibling folders whose name starts with `<main folder name>-worktrees` (any case), by name;
/// 3. the parent folders of the `linked` worktrees (canonical, existing), by path.
///
/// Only existing folders besides the default; duplicates, the main working tree and its ancestors
/// are dropped.
fn discover(main: &Path, linked: &[PathBuf]) -> Vec<PathBuf> {
    let default = main.join(WORKTREES_DIR);
    let default = canonicalize(&default).unwrap_or(default);
    let main_key = path_key(main);
    let mut seen = HashSet::from([path_key(&default)]);
    let mut dirs = vec![default];

    let mut siblings: Vec<(String, PathBuf)> = Vec::new();
    if let (Some(parent), Some(name)) = (main.parent(), main.file_name())
        && let Ok(entries) = std::fs::read_dir(parent)
    {
        let prefix = format!("{}-worktrees", name.to_string_lossy()).to_lowercase();
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.to_lowercase().starts_with(&prefix)
                && let Ok(dir) = canonicalize(&entry.path())
                && dir.is_dir()
            {
                siblings.push((name, dir));
            }
        }
    }
    siblings.sort_by_cached_key(|(name, _)| (name.to_lowercase(), name.clone()));

    let mut parents: Vec<PathBuf> = linked
        .iter()
        .filter_map(|worktree| worktree.parent())
        .filter(|parent| parent.is_dir())
        .map(Path::to_path_buf)
        .collect();
    parents.sort_by_cached_key(|parent| path_key(parent));

    for dir in siblings.into_iter().map(|(_, dir)| dir).chain(parents) {
        let key = path_key(&dir);
        if !within(&main_key, &key) && seen.insert(key) {
            dirs.push(dir);
        }
    }
    dirs
}

/// [`discover`] for `main`'s repository: linked worktrees from `git worktree list`, without the
/// main one, bare records and worktrees whose folder is gone.
fn placement_dirs(main: &Path) -> CmdResult<Vec<PathBuf>> {
    let linked: Vec<PathBuf> = worktree_list(main)?
        .into_iter()
        .skip(1)
        .filter(|w| !w.bare && !w.prunable)
        .filter_map(|w| canonicalize(Path::new(&w.path)).ok())
        .collect();
    Ok(discover(main, &linked))
}

/// A rule file git tracks came with repository content, not from this user, and its `env` would
/// let a cloned repository run programs through git: refused. Outside any repository (git
/// fails) the file is untracked.
fn refuse_tracked(dir: &Path, rule: Option<Rule>) -> Result<Option<Rule>, String> {
    if rule.is_none() {
        return Ok(None);
    }
    let pathspec = format!(":(literal){RULE_FILE}");
    let tracked = git(dir, ["ls-files", "-z", "--", pathspec.as_str()], MAX_OUTPUT)
        .is_ok_and(|out| out.ok() && !out.stdout.is_empty());
    if tracked {
        return Err(format!(
            "{}: tracked by git; placement rule files must be local, untracked files",
            dir.join(RULE_FILE).display()
        ));
    }
    Ok(rule)
}

fn placement(dir: PathBuf, is_default: bool) -> Placement {
    let (rule, rule_error) =
        match worktree_rule::load(&dir).and_then(|rule| refuse_tracked(&dir, rule)) {
            Ok(rule) => (Some(rule.unwrap_or_default()), None),
            Err(error) => (None, Some(error)),
        };
    let label = rule
        .as_ref()
        .and_then(|r| r.label.clone())
        .or_else(|| dir.file_name().map(|n| n.to_string_lossy().into_owned()))
        .unwrap_or_else(|| display(&dir));
    Placement {
        path: display(&dir),
        dir,
        label,
        is_default,
        rule,
        rule_error,
    }
}

fn placements(cwd: &str) -> CmdResult<WorktreePlacements> {
    let (_, main) = open(cwd)?;
    let placements = placement_dirs(&main)?
        .into_iter()
        .enumerate()
        .map(|(i, dir)| placement(dir, i == 0))
        .collect();
    Ok(WorktreePlacements {
        main_root: display(&main),
        placements,
    })
}

/// Placement folders for "New worktree" on folder `cwd`'s repository (read-only, no network).
#[tauri::command]
pub async fn git_worktree_placements(cwd: String) -> CmdResult<WorktreePlacements> {
    blocking(move || placements(&cwd)).await
}

/// The placement the UI picked, re-derived from the repository: the UI's path only selects one of
/// the discovered folders, so nothing is ever created anywhere else.
fn find_placement(main: &Path, requested: &str) -> CmdResult<Placement> {
    let wanted = canonicalize(Path::new(requested)).unwrap_or_else(|_| PathBuf::from(requested));
    let wanted = path_key(&wanted);
    placement_dirs(main)?
        .into_iter()
        .enumerate()
        .find(|(_, dir)| path_key(dir) == wanted)
        .map(|(i, dir)| placement(dir, i == 0))
        .ok_or_else(|| {
            CmdError::invalid(format!(
                "{requested} is not a worktree folder of this repository"
            ))
        })
}

fn usable_rule(placement: &Placement) -> CmdResult<&Rule> {
    placement
        .rule
        .as_ref()
        .ok_or_else(|| CmdError::new("bad_rule", placement.rule_error.clone().unwrap_or_default()))
}

/// Branch checked out in the main working tree, `None` when its HEAD is detached.
fn current_branch(main: &Path) -> CmdResult<Option<String>> {
    let out = git(main, ["symbolic-ref", "-q", "--short", "HEAD"], MAX_OUTPUT)?;
    let branch = out.stdout_text().trim().to_owned();
    Ok((out.ok() && !branch.is_empty()).then_some(branch))
}

/// The remote new worktrees start from: the upstream remote of the main working tree's current
/// branch (`branch.<name>.remote`), else `origin`, else the only remote; `None` without a remote
/// (or with several and none of them chosen).
fn base_remote(main: &Path) -> CmdResult<Option<String>> {
    let out = git(main, ["remote"], MAX_OUTPUT)?;
    if !out.ok() {
        return Err(out.into_error("git remote"));
    }
    let text = out.stdout_text();
    let remotes: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|r| !r.is_empty())
        .collect();
    if remotes.is_empty() {
        return Ok(None);
    }
    if let Some(branch) = current_branch(main)? {
        let key = format!("branch.{branch}.remote");
        let out = git(main, ["config", "--get", key.as_str()], MAX_OUTPUT)?;
        let upstream = out.stdout_text();
        let upstream = upstream.trim();
        if out.ok() && remotes.contains(&upstream) {
            return Ok(Some(upstream.to_owned()));
        }
    }
    if remotes.contains(&ORIGIN) {
        return Ok(Some(ORIGIN.to_owned()));
    }
    Ok(match remotes.as_slice() {
        [only] => Some((*only).to_owned()),
        _ => None,
    })
}

/// `remote`'s main branch from the local `(refname, symref target)` pairs of
/// `refs/remotes/<remote>/{HEAD,main,master}`: where `<remote>/HEAD` points, else `main` or
/// `master` when that remote-tracking branch exists, else `main`.
fn base_branch_from(remote: &str, refs: &[(String, String)]) -> String {
    let prefix = format!("refs/remotes/{remote}/");
    let head = format!("{prefix}HEAD");
    if let Some((_, target)) = refs.iter().find(|(name, _)| *name == head)
        && let Some(branch) = target.strip_prefix(&prefix)
        && !branch.is_empty()
        && branch != "HEAD"
    {
        return branch.to_owned();
    }
    ["main", "master"]
        .into_iter()
        .find(|branch| {
            refs.iter()
                .any(|(name, _)| name.strip_prefix(&prefix) == Some(*branch))
        })
        .unwrap_or("main")
        .to_owned()
}

/// `remote`'s main branch name, resolved locally.
fn base_branch(main: &Path, remote: &str) -> CmdResult<String> {
    let patterns = ["HEAD", "main", "master"].map(|b| format!("refs/remotes/{remote}/{b}"));
    let out = git(
        main,
        ["for-each-ref", "--format=%(refname)%00%(symref)"]
            .into_iter()
            .chain(patterns.iter().map(String::as_str)),
        MAX_OUTPUT,
    )?;
    if !out.ok() {
        return Err(out.into_error("git for-each-ref"));
    }
    let refs: Vec<(String, String)> = out
        .stdout_text()
        .lines()
        .filter_map(|line| line.split_once('\0'))
        .map(|(name, target)| (name.to_owned(), target.to_owned()))
        .collect();
    Ok(base_branch_from(remote, &refs))
}

/// Commit `rev` names, if it exists.
fn commit_of(main: &Path, rev: &str) -> CmdResult<Option<String>> {
    let spec = format!("{rev}^{{commit}}");
    let out = git(
        main,
        ["rev-parse", "--verify", "-q", spec.as_str()],
        MAX_OUTPUT,
    )?;
    Ok(out.ok().then(|| out.stdout_text().trim().to_owned()))
}

/// Commit of the local `refs/remotes/<remote>/<branch>`, if it exists.
fn remote_commit(main: &Path, remote: &str, branch: &str) -> CmdResult<Option<String>> {
    commit_of(main, &format!("refs/remotes/{remote}/{branch}"))
}

/// Fetches `<remote>/<branch>` (the only network call) and returns its new commit.
fn fetch_base(main: &Path, remote: &str, branch: &str) -> CmdResult<String> {
    let refspec = format!("+refs/heads/{branch}:refs/remotes/{remote}/{branch}");
    let out = git_limited(
        main,
        ["fetch", "--quiet", "--prune", remote, refspec.as_str()],
        MAX_OUTPUT,
        &Limits::timeout(FETCH_TIMEOUT),
    )?;
    if !out.ok() {
        let err = out.into_error(&format!("git fetch {remote} {branch}"));
        return Err(CmdError::new(err.code, redact_urls(&err.message)));
    }
    remote_commit(main, remote, branch)?.ok_or_else(|| {
        CmdError::new(
            "git_failed",
            format!("{remote}/{branch} is missing after fetching it"),
        )
    })
}

/// The local branch a worktree starts from without a usable remote: `main`, else `master`, else
/// the main working tree's HEAD (named by its branch, `HEAD` when detached). `(ref, commit)`.
fn local_base(main: &Path) -> CmdResult<(String, String)> {
    for branch in ["main", "master"] {
        if let Some(commit) = commit_of(main, &format!("refs/heads/{branch}"))? {
            return Ok((branch.to_owned(), commit));
        }
    }
    let commit = commit_of(main, "HEAD")?.ok_or_else(|| {
        CmdError::new(
            "no_base",
            "The repository has no commit to start a worktree from",
        )
    })?;
    let name = current_branch(main)?.unwrap_or_else(|| "HEAD".to_owned());
    Ok((name, commit))
}

/// Where a new worktree starts.
struct Base {
    base_ref: String,
    commit: String,
    /// Why it starts from a local branch instead of the latest remote main.
    warning: Option<String>,
}

/// Fetches [`base_remote`]'s main branch and starts there; without a remote, or when the fetch
/// fails (offline), starts from [`local_base`] with a warning saying why.
fn fetch_start(main: &Path) -> CmdResult<Base> {
    let local = |why: String| -> CmdResult<Base> {
        let (base_ref, commit) = local_base(main)?;
        let warning = format!("{why}; started from the local branch {base_ref} instead");
        Ok(Base {
            base_ref,
            commit,
            warning: Some(warning),
        })
    };
    let Some(remote) = base_remote(main)? else {
        return local("No git remote to fetch the latest main from".to_owned());
    };
    let branch = base_branch(main, &remote)?;
    match fetch_base(main, &remote, &branch) {
        Ok(commit) => Ok(Base {
            base_ref: format!("{remote}/{branch}"),
            commit,
            warning: None,
        }),
        Err(err) => local(format!(
            "Couldn't fetch {remote}/{branch} ({})",
            err.message
        )),
    }
}

fn product_root_label(sparse: &SparseRule) -> &str {
    if sparse.product_root.is_empty() {
        "the repository root"
    } else {
        &sparse.product_root
    }
}

/// Folder names directly under the rule's product root at `commit`, sorted case-insensitively.
fn list_products(
    main: &Path,
    commit: &str,
    sparse: &SparseRule,
    base_ref: &str,
) -> CmdResult<Vec<String>> {
    let tree = format!("{commit}:{}", sparse.product_root);
    let out = git(main, ["ls-tree", "-z", tree.as_str()], MAX_TREE)?;
    if !out.ok() {
        let err = out.into_error("git ls-tree");
        return Err(CmdError::new(
            err.code,
            format!(
                "Can't list products in {} at {base_ref}: {}",
                product_root_label(sparse),
                err.message
            ),
        ));
    }
    // `<mode> <type> <object>\t<name>` per entry.
    let mut names: Vec<String> = out
        .stdout
        .split(|&b| b == 0)
        .filter_map(|entry| {
            let entry = String::from_utf8_lossy(entry);
            let (meta, name) = entry.split_once('\t')?;
            (meta.split(' ').nth(1) == Some("tree")).then(|| name.to_owned())
        })
        .collect();
    worktree_rule::sort_names(&mut names);
    Ok(names)
}

fn sparse_rule(placement: &Placement) -> CmdResult<&SparseRule> {
    usable_rule(placement)?
        .sparse
        .as_ref()
        .ok_or_else(|| CmdError::invalid(format!("{} has no sparse checkout rule", placement.path)))
}

fn products(cwd: &str, placement: &str) -> CmdResult<WorktreeProducts> {
    let (_, main) = open(cwd)?;
    let placement = find_placement(&main, placement)?;
    let sparse = sparse_rule(&placement)?;
    let (base_ref, commit) = match base_remote(&main)? {
        Some(remote) => {
            let branch = base_branch(&main, &remote)?;
            let base_ref = format!("{remote}/{branch}");
            let commit = remote_commit(&main, &remote, &branch)?.ok_or_else(|| {
                CmdError::new(
                    "no_base",
                    format!(
                        "{base_ref} doesn't exist locally yet; it is fetched when the worktree is created"
                    ),
                )
            })?;
            (base_ref, commit)
        }
        None => local_base(&main)?,
    };
    let products = list_products(&main, &commit, sparse, &base_ref)?;
    Ok(WorktreeProducts { base_ref, products })
}

/// Products a sparse placement can add, listed at the local remote main (the local default branch
/// without a remote; no network).
#[tauri::command]
pub async fn git_worktree_products(cwd: String, placement: String) -> CmdResult<WorktreeProducts> {
    blocking(move || products(&cwd, &placement)).await
}

/// Accepts only a literal new branch name (`check-ref-format --branch` also expands `@{-N}`).
fn check_branch(cwd: &Path, branch: &str) -> CmdResult<()> {
    let invalid = || CmdError::invalid(format!("'{branch}' is not a valid branch name"));
    if branch.is_empty() || branch.starts_with('-') {
        return Err(invalid());
    }
    let out = git(cwd, ["check-ref-format", "--branch", branch], MAX_OUTPUT)?;
    if out.ok() && out.stdout_text().trim_end_matches(['\r', '\n']) == branch {
        Ok(())
    } else {
        Err(invalid())
    }
}

fn local_branch_exists(main: &Path, branch: &str) -> CmdResult<bool> {
    let refname = format!("refs/heads/{branch}");
    let out = git(
        main,
        ["show-ref", "--verify", "--quiet", refname.as_str()],
        MAX_OUTPUT,
    )?;
    Ok(out.ok())
}

/// The worktree folder name for `name`: `/` and characters Windows forbids in names become `-`.
fn folder_name(name: &str) -> String {
    name.chars()
        .map(|c| {
            if c.is_control() || matches!(c, '/' | '\\' | ':' | '<' | '>' | '"' | '|' | '?' | '*') {
                '-'
            } else {
                c
            }
        })
        .collect()
}

/// Keeps `.worktrees/` out of the main working tree's status: unless something already ignores
/// it, appends it to `<common git dir>/info/exclude`. Tracked files (`.gitignore`) are never edited.
/// Also used for the Updates tab's stage worktree (`updates.rs`).
pub(crate) fn ensure_excluded(main: &Path, common_dir: &Path) -> CmdResult<()> {
    let pattern = format!("{WORKTREES_DIR}/");
    let out = git(main, ["check-ignore", "-q", pattern.as_str()], MAX_OUTPUT)?;
    match out.status.code() {
        Some(0) => return Ok(()),
        Some(1) => {}
        _ => return Err(out.into_error("git check-ignore")),
    }
    let info_dir = common_dir.join("info");
    std::fs::create_dir_all(&info_dir).map_err(|e| CmdError::io(info_dir.display(), e))?;
    let exclude = info_dir.join("exclude");
    let existing = match std::fs::read(&exclude) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(e) => return Err(CmdError::io(exclude.display(), e)),
    };
    let mut line = String::new();
    if !existing.is_empty() && !existing.ends_with(b"\n") {
        line.push('\n');
    }
    line.push_str(&pattern);
    line.push('\n');
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&exclude)
        .and_then(|mut file| file.write_all(line.as_bytes()))
        .map_err(|e| CmdError::io(exclude.display(), e))
}

/// Fills sparse worktree `path` (added with `--no-checkout`): cone-mode sparse checkout of the
/// rule's directories and product folders, then the checkout itself. A failure leaves the
/// worktree in place and says where it is.
fn check_out_sparse(
    path: &Path,
    sparse: &SparseRule,
    products: &[String],
    env: &BTreeMap<String, String>,
) -> CmdResult<()> {
    let incomplete = |err: CmdError| {
        CmdError::new(
            "incomplete",
            format!(
                "The worktree was created at {}, but its sparse checkout failed: {}",
                path.display(),
                err.message
            ),
        )
    };
    let mut set: Vec<String> = ["sparse-checkout", "set", "--cone", "--"]
        .map(String::from)
        .into();
    set.extend(worktree_rule::sparse_paths(sparse, products));
    let out = git_env(path, &set, env, MAX_OUTPUT, &Limits::default()).map_err(incomplete)?;
    if !out.ok() {
        return Err(incomplete(out.into_error("git sparse-checkout set")));
    }
    let out = git_env(
        path,
        ["read-tree", "-mu", "HEAD"],
        env,
        MAX_OUTPUT,
        &Limits::default(),
    )
    .map_err(incomplete)?;
    if !out.ok() {
        return Err(incomplete(out.into_error("git read-tree")));
    }
    Ok(())
}

fn create(
    cwd: &str,
    placement: &str,
    name: &str,
    extra_products: &[String],
) -> CmdResult<CreatedWorktree> {
    let (repo, main) = open(cwd)?;
    let placement = find_placement(&main, placement)?;
    let rule = usable_rule(&placement)?;
    if name.trim().is_empty() {
        return Err(CmdError::invalid("Enter a name for the new worktree"));
    }
    let branch = format!("{}{name}", rule.branch_prefix);
    check_branch(&main, &branch)?;
    let target = join_relative(&placement.dir, &folder_name(name))
        .map_err(|_| CmdError::invalid(format!("'{name}' can't be used as a folder name")))?;
    if std::fs::symlink_metadata(&target).is_ok() {
        return Err(CmdError::new(
            "exists",
            format!("{} already exists", target.display()),
        ));
    }
    if local_branch_exists(&main, &branch)? {
        return Err(CmdError::new(
            "exists",
            format!("Branch '{branch}' already exists"),
        ));
    }

    let Base {
        base_ref,
        commit: base_commit,
        warning,
    } = fetch_start(&main)?;
    let products = match &rule.sparse {
        None => None,
        Some(sparse) => {
            let available = list_products(&main, &base_commit, sparse, &base_ref)?;
            let products = worktree_rule::resolve_products(sparse, extra_products, &available)
                .map_err(|unknown| {
                    CmdError::new(
                        "unknown_products",
                        format!(
                            "Not found in {} at {base_ref}: {}",
                            product_root_label(sparse),
                            unknown.join(", ")
                        ),
                    )
                })?;
            Some(products)
        }
    };

    if placement.is_default {
        ensure_excluded(&main, &repo.common_dir)?;
    }
    let mut add = vec![
        OsStr::new("worktree"),
        OsStr::new("add"),
        OsStr::new("--quiet"),
    ];
    if products.is_some() {
        add.push(OsStr::new("--no-checkout"));
    }
    add.extend([
        OsStr::new("-b"),
        OsStr::new(&branch),
        target.as_os_str(),
        OsStr::new(&base_commit),
    ]);
    let out = git_env(&main, add, &rule.env, MAX_OUTPUT, &Limits::default())?;
    if !out.ok() {
        return Err(out.into_error("git worktree add"));
    }
    let path = canonicalize(&target).unwrap_or(target);
    if let (Some(sparse), Some(products)) = (&rule.sparse, &products) {
        check_out_sparse(&path, sparse, products, &rule.env)?;
    }
    Ok(CreatedWorktree {
        path: display(&path),
        branch,
        base_ref,
        base_commit,
        products,
        warning,
    })
}

/// Creates branch `<rule prefix><name>` at the freshly fetched remote main (the local default
/// branch, with a warning, without a remote or when the fetch fails), checked out in a new linked
/// worktree `<placement>\<name as folder name>` (sparse when the placement's rule says so).
#[tauri::command]
pub async fn git_worktree_create(
    cwd: String,
    placement: String,
    name: String,
    extra_products: Vec<String>,
) -> CmdResult<CreatedWorktree> {
    blocking(move || create(&cwd, &placement, &name, &extra_products)).await
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RemovedWorktree {
    /// Canonical folder of the removed worktree.
    path: String,
    /// The branch it had checked out, kept with its commits; `None` for a detached HEAD.
    branch: Option<String>,
}

/// A process that just exited (an ended session, a killed terminal) can hold files or its current
/// directory open for a moment: deleting what `git worktree remove` left behind is retried this long.
const DELETE_RETRY: Duration = Duration::from_secs(10);
const DELETE_RETRY_STEP: Duration = Duration::from_millis(250);

/// A linked worktree [`remove`] may delete.
struct Removal {
    main: PathBuf,
    toplevel: PathBuf,
    /// The worktree's path exactly as `git worktree list` spells it, to tell afterwards whether git
    /// still has it registered.
    listed_path: String,
    branch: Option<String>,
}

/// `path` must be the toplevel of a linked worktree that `git worktree list` names: never a main
/// working tree, a folder inside a worktree, or anything outside a repository.
fn removal(path: &str) -> CmdResult<Removal> {
    let target = canonical_root(path)?;
    let (repo, main) = open(path)?;
    if !repo.linked() {
        return Err(CmdError::new(
            "not_linked",
            format!(
                "{} is a repository's main working tree, not a linked worktree",
                repo.toplevel.display()
            ),
        ));
    }
    if path_key(&repo.toplevel) != path_key(&target) {
        return Err(CmdError::invalid(format!(
            "{} is inside worktree {}; only a worktree's own folder can be removed",
            target.display(),
            repo.toplevel.display()
        )));
    }
    let key = path_key(&repo.toplevel);
    let listed = worktree_list(&main)?
        .into_iter()
        .skip(1)
        .find(|w| {
            let listed = Path::new(&w.path);
            canonicalize(listed).map_or_else(|_| path_key(listed), |p| path_key(&p)) == key
        })
        .ok_or_else(|| {
            CmdError::new(
                "not_linked",
                format!(
                    "{} is not in the repository's worktree list",
                    repo.toplevel.display()
                ),
            )
        })?;
    Ok(Removal {
        main,
        toplevel: repo.toplevel,
        listed_path: listed.path,
        branch: listed.branch,
    })
}

/// Deletes what is left of an unregistered worktree's folder, retrying while something still holds
/// it open.
fn delete_leftovers(dir: &Path) -> CmdResult<()> {
    let deadline = Instant::now() + DELETE_RETRY;
    loop {
        match std::fs::remove_dir_all(dir) {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) if Instant::now() >= deadline => {
                return Err(CmdError::new(
                    "partially_removed",
                    format!(
                        "git removed the worktree, but {} could not be deleted completely ({e}). A program may still be using it: close it, then delete the folder.",
                        dir.display()
                    ),
                ));
            }
            Err(_) => std::thread::sleep(DELETE_RETRY_STEP),
        }
    }
}

/// `git worktree remove [--force]` in the main working tree. Git refuses before deleting anything
/// when the worktree has changes (without `force`: `dirty`), is locked or has submodules. Once git
/// has started deleting it unregisters the worktree even if some files stay behind (a process
/// still holding them); those leftovers are then deleted here.
fn remove(removal: &Removal, force: bool) -> CmdResult<RemovedWorktree> {
    let mut args = vec![OsStr::new("worktree"), OsStr::new("remove")];
    if force {
        args.push(OsStr::new("--force"));
    }
    args.extend([OsStr::new("--"), removal.toplevel.as_os_str()]);
    let out = git(&removal.main, args, MAX_OUTPUT)?;
    if !out.ok()
        && worktree_list(&removal.main)?
            .iter()
            .any(|w| w.path == removal.listed_path)
    {
        let dirty = out.stderr.contains("modified or untracked files");
        let err = out.into_error("git worktree remove");
        return Err(if dirty {
            CmdError::new("dirty", err.message)
        } else {
            err
        });
    }
    delete_leftovers(&removal.toplevel)?;
    Ok(RemovedWorktree {
        path: display(&removal.toplevel),
        branch: removal.branch.clone(),
    })
}

/// Deletes linked worktree `path` (its toplevel) and unregisters it; its branch stays. File
/// watchers inside it stop first. `force` also discards uncommitted changes and untracked files.
#[tauri::command]
pub async fn git_worktree_remove(
    state: State<'_, PanesState>,
    path: String,
    force: bool,
) -> CmdResult<RemovedWorktree> {
    let removal = blocking(move || removal(&path)).await?;
    let key = path_key(&removal.toplevel);
    state
        .watchers
        .stop_where(|root| within(&path_key(root), &key));
    blocking(move || remove(&removal, force)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Temp repositories for end-to-end checks (real git; `origin` is a local bare repository).
    struct Fixture {
        dir: PathBuf,
    }

    impl Fixture {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir()
                .join(format!("omp-panes-worktree-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            let dir = crate::panes::paths::simplify(std::fs::canonicalize(&dir).unwrap());
            Self { dir }
        }

        fn git(&self, cwd: &str, args: &[&str]) -> String {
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
                .current_dir(self.dir.join(cwd))
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "git {args:?}: {}",
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8_lossy(&out.stdout).trim().to_owned()
        }

        /// Absolute path of `/`-separated `rel`, spelled as the canonical paths the commands return.
        fn path(&self, rel: &str) -> String {
            display(&rel.split('/').fold(self.dir.clone(), |p, c| p.join(c)))
        }

        fn write(&self, rel: &str, text: &str) {
            let path = self.dir.join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }

        fn exists(&self, rel: &str) -> bool {
            self.dir.join(rel).exists()
        }

        /// `main` (one commit on `main`) with linked worktree `wt` (outside it) on branch `side`,
        /// one commit ahead, and a subfolder `wt/deep`. No remote. Its config pins
        /// `core.autocrlf=false`, so the code under test checks out what the fixture committed
        /// whatever the system/global git config says.
        fn repo(name: &str) -> Self {
            let f = Self::new(name);
            f.git("", &["init", "-q", "main"]);
            f.git("main", &["config", "core.autocrlf", "false"]);
            f.write("main/a.txt", "a\n");
            std::fs::create_dir_all(f.dir.join("main/sub")).unwrap();
            f.git("main", &["add", "."]);
            f.git("main", &["commit", "-qm", "base"]);
            f.git("main", &["worktree", "add", "-q", "-b", "side", "../wt"]);
            f.git("wt", &["commit", "-q", "--allow-empty", "-m", "side"]);
            std::fs::create_dir_all(f.dir.join("wt/deep")).unwrap();
            f
        }

        /// `origin.git` (bare) fed by `seed`, cloned to `repo`, which sits on branch `feature`
        /// one commit ahead of `main`. Layout: `README.md`, `eng/`, `other/`, `Products/root.txt`
        /// and products `Alpha`, `beta`, `Gamma`. `repo`'s config pins `core.autocrlf=false`.
        fn cloned(name: &str) -> Self {
            let f = Self::new(name);
            f.git("", &["init", "-q", "--bare", "-b", "main", "origin.git"]);
            f.git("", &["init", "-q", "-b", "main", "seed"]);
            for file in [
                "README.md",
                "eng/build.txt",
                "other/o.txt",
                "Products/root.txt",
                "Products/Alpha/a.txt",
                "Products/beta/b.txt",
                "Products/Gamma/g.txt",
            ] {
                f.write(&format!("seed/{file}"), "x\n");
            }
            f.git("seed", &["add", "."]);
            f.git("seed", &["commit", "-qm", "base"]);
            f.git("seed", &["remote", "add", "origin", "../origin.git"]);
            f.git("seed", &["push", "-q", "origin", "main"]);
            f.git(
                "",
                &[
                    "clone",
                    "-q",
                    "-c",
                    "core.autocrlf=false",
                    "origin.git",
                    "repo",
                ],
            );
            f.git("repo", &["checkout", "-q", "-b", "feature"]);
            f.git("repo", &["commit", "-q", "--allow-empty", "-m", "feature"]);
            f
        }

        /// Pushes a commit adding `file` to origin's `main`; returns its id. `repo` has not
        /// fetched it.
        fn advance(&self, file: &str) -> String {
            self.write(&format!("seed/{file}"), "later\n");
            self.git("seed", &["add", "."]);
            self.git("seed", &["commit", "-qm", "later"]);
            self.git("seed", &["push", "-q", "origin", "main"]);
            self.git("seed", &["rev-parse", "HEAD"])
        }

        fn exclude_lines(&self, main: &str) -> usize {
            std::fs::read_to_string(self.dir.join(main).join(".git/info/exclude"))
                .unwrap_or_default()
                .lines()
                .filter(|l| *l == ".worktrees/")
                .count()
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn strings(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn info_tells_main_linked_and_non_repo_folders_apart() {
        let f = Fixture::repo("info");
        std::fs::create_dir_all(f.dir.join("plain")).unwrap();
        let main = f.path("main");
        let infos = worktree_info(&[
            main.clone(),
            f.path("main/sub"),
            f.path("wt/deep"),
            f.path("plain"),
            f.path("missing"),
        ]);
        let main_info = WorktreeInfo {
            toplevel: Some(main.clone()),
            main_root: Some(main.clone()),
            linked: false,
        };
        assert_eq!(infos[0], main_info);
        assert_eq!(infos[1], main_info);
        assert_eq!(
            infos[2],
            WorktreeInfo {
                toplevel: Some(f.path("wt")),
                main_root: Some(main),
                linked: true,
            }
        );
        assert_eq!(infos[3], WorktreeInfo::default());
        assert_eq!(infos[4], WorktreeInfo::default());
    }

    #[test]
    fn parses_worktree_list_records() {
        let out = b"worktree /m\0HEAD 1\0branch refs/heads/main\0\0worktree /a\0HEAD 2\0detached\0\
prunable gitdir file points to non-existent location\0\0worktree /b\0bare\0\0worktree /c\0locked\0\
branch refs/heads/u/feature\0\0worktree C:\\x\\d\\.git\0HEAD 3\0\0";
        let list = parse_worktree_list(out);
        let flags: Vec<_> = list
            .iter()
            .map(|w| (w.path.as_str(), w.bare, w.prunable, w.branch.as_deref()))
            .collect();
        assert_eq!(
            flags,
            [
                ("/m", false, false, Some("main")),
                ("/a", false, true, None),
                ("/b", true, false, None),
                ("/c", false, false, Some("u/feature")),
                ("C:\\x\\d", false, false, None),
            ]
        );
    }

    #[test]
    fn remove_refuses_anything_but_a_linked_worktree_root() {
        let f = Fixture::repo("remove-refuse");
        assert_eq!(removal(&f.path("main")).err().unwrap().code, "not_linked");
        assert_eq!(
            removal(&f.path("main/sub")).err().unwrap().code,
            "not_linked"
        );
        assert_eq!(removal(&f.path("wt/deep")).err().unwrap().code, "invalid");
        std::fs::create_dir_all(f.dir.join("plain")).unwrap();
        assert_eq!(removal(&f.path("plain")).err().unwrap().code, "not_repo");
        assert!(f.exists("main/a.txt") && f.exists("wt/deep"));
    }

    #[test]
    fn remove_keeps_changes_unless_forced_and_keeps_the_branch() {
        let f = Fixture::repo("remove");
        // Ignored files (build output) don't block a plain removal; they go with the folder.
        f.git("main", &["worktree", "add", "-q", "-b", "clean", "../wt2"]);
        f.write("main/.git/info/exclude", "build/\n");
        f.write("wt2/build/out.txt", "x\n");
        let removed = remove(&removal(&f.path("wt2")).unwrap(), false).unwrap();
        assert_eq!(removed.branch.as_deref(), Some("clean"));
        assert!(!f.exists("wt2"));

        f.write("wt/new.txt", "x\n");
        let target = removal(&f.path("wt")).unwrap();
        let err = remove(&target, false).unwrap_err();
        assert_eq!(err.code, "dirty", "{}", err.message);
        assert!(f.exists("wt/new.txt"));

        let removed = remove(&target, true).unwrap();
        assert_eq!(removed.path, f.path("wt"));
        assert_eq!(removed.branch.as_deref(), Some("side"));
        assert!(!f.exists("wt"));
        let listed: Vec<_> = worktree_list(&f.dir.join("main"))
            .unwrap()
            .into_iter()
            .map(|w| w.branch)
            .collect();
        assert_eq!(listed, [Some("main".to_owned())]);
        // The branches and their commits stay.
        f.git("main", &["rev-parse", "--verify", "-q", "refs/heads/side"]);
        f.git("main", &["rev-parse", "--verify", "-q", "refs/heads/clean"]);
    }

    #[test]
    fn discover_orders_deduplicates_and_skips() {
        let f = Fixture::new("discover");
        for dir in [
            "proj/inner/w5",
            "proj/.worktrees/w6",
            "proj-worktrees-b/w3",
            "Proj-Worktrees-a",
            "proj-worktreesX",
            "proj-other",
            "other-proj-worktrees",
            "elsewhere/w1",
            "elsewhere/w2",
            "w4",
        ] {
            std::fs::create_dir_all(f.dir.join(dir)).unwrap();
        }
        f.write("proj-worktrees-file.txt", "not a folder");
        let main = f.dir.join("proj");
        let linked: Vec<PathBuf> = [
            "proj-worktrees-b/w3",
            "elsewhere/w2",
            "elsewhere/w1",
            "w4",
            "proj/inner/w5",
            "proj/.worktrees/w6",
            "missing/w7",
        ]
        .iter()
        // Canonical spelling, as `placement_dirs` passes them.
        .map(|rel| PathBuf::from(f.path(rel)))
        .collect();
        let dirs: Vec<String> = discover(&main, &linked)
            .iter()
            .map(|d| display(d))
            .collect();
        assert_eq!(
            dirs,
            [
                // Default first (exists here); siblings by name, any case; then linked parents by
                // path. `w4`'s parent is the main tree's parent; `missing/` doesn't exist.
                f.path("proj/.worktrees"),
                f.path("Proj-Worktrees-a"),
                f.path("proj-worktrees-b"),
                f.path("proj-worktreesX"),
                f.path("elsewhere"),
                f.path("proj/inner"),
            ]
        );

        // The default is listed before it exists.
        std::fs::remove_dir_all(f.dir.join("proj/.worktrees")).unwrap();
        let dirs = discover(&main, &[]);
        assert_eq!(dirs[0], main.join(".worktrees"));
        assert_eq!(dirs.len(), 4);
    }

    #[test]
    fn placements_cover_default_siblings_and_linked_parents() {
        let f = Fixture::cloned("placements");
        for dir in [
            "repo-worktrees",
            "REPO-worktrees-sparse",
            "repo-worktrees-bad",
            "repo-other",
            "gone",
        ] {
            std::fs::create_dir_all(f.dir.join(dir)).unwrap();
        }
        f.write(
            "REPO-worktrees-sparse/.omp-worktree.json",
            r#"{"version": 1, "label": "Sparse", "branchPrefix": "u/",
                "sparse": {"productRoot": "Products", "requiredProducts": ["Alpha"], "directories": ["eng"]}}"#,
        );
        f.write("repo-worktrees-bad/.omp-worktree.json", r#"{"version": 2}"#);
        f.git(
            "repo",
            &["worktree", "add", "-q", "-b", "w1", "../elsewhere/w1"],
        );
        f.git(
            "repo",
            &["worktree", "add", "-q", "-b", "w2", "../repo-worktrees/w2"],
        );
        f.git(
            "repo",
            &["worktree", "add", "-q", "-b", "w3", "../wt-sibling"],
        );
        f.git("repo", &["worktree", "add", "-q", "-b", "w4", "../gone/w4"]);
        std::fs::remove_dir_all(f.dir.join("gone/w4")).unwrap();

        // Same answer from the main tree and from inside a linked worktree.
        for cwd in ["repo", "elsewhere/w1"] {
            let found = placements(&f.path(cwd)).unwrap();
            assert_eq!(found.main_root, f.path("repo"));
            let summary: Vec<_> = found
                .placements
                .iter()
                .map(|p| (p.path.clone(), p.label.as_str(), p.is_default))
                .collect();
            assert_eq!(
                summary,
                [
                    (f.path("repo/.worktrees"), ".worktrees", true),
                    (f.path("repo-worktrees"), "repo-worktrees", false),
                    (f.path("repo-worktrees-bad"), "repo-worktrees-bad", false),
                    (f.path("REPO-worktrees-sparse"), "Sparse", false),
                    (f.path("elsewhere"), "elsewhere", false),
                ]
            );
            let bad = &found.placements[2];
            assert!(bad.rule.is_none());
            assert!(
                bad.rule_error
                    .as_deref()
                    .is_some_and(|e| e.contains("unsupported version 2")),
                "{:?}",
                bad.rule_error
            );
            let sparse = found.placements[3].rule.as_ref().unwrap();
            assert_eq!(sparse.branch_prefix, "u/");
            assert_eq!(
                sparse.sparse.as_ref().unwrap().required_products,
                strings(&["Alpha"])
            );
        }

        // The UI contract: camelCase, effective rule without a rule file, no internals.
        let found = placements(&f.path("repo")).unwrap();
        assert_eq!(
            serde_json::to_value(&found.placements[0]).unwrap(),
            serde_json::json!({
                "path": f.path("repo/.worktrees"),
                "label": ".worktrees",
                "isDefault": true,
                "rule": {"branchPrefix": "", "sparse": null},
                "ruleError": null,
            })
        );
        assert_eq!(
            placements(&f.path("repo-other")).unwrap_err().code,
            "not_repo"
        );
    }

    #[test]
    fn tracked_rule_files_are_refused() {
        let f = Fixture::cloned("tracked");
        f.write("repo/.worktrees/.omp-worktree.json", r#"{"version": 1}"#);
        f.git("repo", &["add", "-f", ".worktrees/.omp-worktree.json"]);
        f.git("repo", &["commit", "-qm", "rule"]);
        let found = placements(&f.path("repo")).unwrap();
        let default = &found.placements[0];
        assert!(default.rule.is_none());
        assert!(
            default
                .rule_error
                .as_deref()
                .is_some_and(|e| e.contains("tracked by git")),
            "{:?}",
            default.rule_error
        );
        let err = create(&f.path("repo"), &f.path("repo/.worktrees"), "x", &[]).unwrap_err();
        assert_eq!(err.code, "bad_rule");
    }

    #[test]
    fn base_branch_prefers_origin_head_then_main_then_master() {
        fn pick(list: &[(&str, &str)]) -> String {
            let refs: Vec<(String, String)> = list
                .iter()
                .map(|(n, t)| ((*n).to_owned(), (*t).to_owned()))
                .collect();
            base_branch_from("origin", &refs)
        }
        assert_eq!(
            pick(&[
                ("refs/remotes/origin/HEAD", "refs/remotes/origin/release/2"),
                ("refs/remotes/origin/main", ""),
            ]),
            "release/2"
        );
        assert_eq!(
            pick(&[
                ("refs/remotes/origin/master", ""),
                ("refs/remotes/origin/main", ""),
            ]),
            "main"
        );
        assert_eq!(pick(&[("refs/remotes/origin/master", "")]), "master");
        assert_eq!(pick(&[("refs/remotes/origin/master/x", "")]), "main");
        assert_eq!(pick(&[]), "main");

        // Against real refs: origin/HEAD from the clone, then a moved and a deleted origin/HEAD.
        let f = Fixture::cloned("base");
        let repo = f.dir.join("repo");
        assert_eq!(base_branch(&repo, "origin").unwrap(), "main");
        f.git("seed", &["push", "-q", "origin", "main:develop"]);
        f.git("repo", &["fetch", "-q", "origin"]);
        f.git("repo", &["remote", "set-head", "origin", "develop"]);
        assert_eq!(base_branch(&repo, "origin").unwrap(), "develop");
        f.git("repo", &["remote", "set-head", "origin", "-d"]);
        assert_eq!(base_branch(&repo, "origin").unwrap(), "main");
        // Another remote's refs are its own.
        assert_eq!(
            base_branch_from(
                "upstream",
                &[("refs/remotes/upstream/master".to_owned(), String::new())]
            ),
            "master"
        );
    }

    #[test]
    fn create_full_starts_at_fetched_origin_main_with_rule_env() {
        let f = Fixture::cloned("full");
        let stale = f.git("repo", &["rev-parse", "origin/main"]);
        let latest = f.advance("later.txt");
        assert_ne!(stale, latest);
        f.write(
            "repo-worktrees/.omp-worktree.json",
            r#"{"version": 1, "label": "Mine", "branchPrefix": "users/t/",
                "env": {"OMP_WORKTREE_RULE_TEST": "from-rule"}}"#,
        );
        // A post-checkout hook records the rule's environment in the new worktree.
        let hooks = f.dir.join("hooks");
        f.write(
            "hooks/post-checkout",
            "#!/bin/sh\nprintf '%s' \"$OMP_WORKTREE_RULE_TEST\" > hook-env.txt\n",
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::Permissions::from_mode(0o755);
            std::fs::set_permissions(hooks.join("post-checkout"), mode).unwrap();
        }
        f.git(
            "repo",
            &["config", "core.hooksPath", display(&hooks).as_str()],
        );

        let repo = f.path("repo");
        let placement = f.path("repo-worktrees");
        let created = create(&repo, &placement, "feat/x", &[]).unwrap();
        assert_eq!(created.path, f.path("repo-worktrees/feat-x"));
        assert_eq!(created.branch, "users/t/feat/x");
        assert_eq!(created.base_ref, "origin/main");
        assert_eq!(created.base_commit, latest);
        assert_eq!(created.products, None);
        assert_eq!(created.warning, None);
        let wt = "repo-worktrees/feat-x";
        assert_eq!(f.git(wt, &["rev-parse", "HEAD"]), latest);
        assert_eq!(f.git(wt, &["branch", "--show-current"]), "users/t/feat/x");
        assert!(f.exists("repo-worktrees/feat-x/later.txt"));
        assert!(f.exists("repo-worktrees/feat-x/other/o.txt"));
        assert_eq!(
            std::fs::read_to_string(f.dir.join("repo-worktrees/feat-x/hook-env.txt")).unwrap(),
            "from-rule"
        );
        // Not tracking origin/main, and only the default placement touches info/exclude.
        let upstream = [
            "for-each-ref",
            "--format=%(upstream)",
            "refs/heads/users/t/feat/x",
        ];
        assert_eq!(f.git("repo", &upstream), "");
        assert_eq!(f.exclude_lines("repo"), 0);
        let nested = info(&created.path);
        assert!(nested.linked);
        assert_eq!(nested.main_root, Some(repo.clone()));

        // Same name again: the folder exists. Errors create nothing.
        let again = create(&repo, &placement, "feat/x", &[]).unwrap_err();
        assert_eq!(again.code, "exists");
        let default = f.path("repo/.worktrees");
        let taken = create(&repo, &default, "feature", &[]).unwrap_err();
        assert_eq!(taken.code, "exists");
        for bad in ["", " ", "-x", "a b", "feat/.x", "@{-1}", "HEAD", "nul"] {
            assert_eq!(
                create(&repo, &default, bad, &[]).unwrap_err().code,
                "invalid",
                "{bad}"
            );
        }
        std::fs::create_dir_all(f.dir.join("repo-other")).unwrap();
        assert_eq!(
            create(&repo, &f.path("repo-other"), "y", &[])
                .unwrap_err()
                .code,
            "invalid"
        );
        assert!(!f.exists("repo/.worktrees"));

        // The default placement: created on demand and kept out of the main tree's status.
        let topic = create(&f.path("repo-worktrees/feat-x"), &default, "topic", &[]).unwrap();
        assert_eq!(topic.path, f.path("repo/.worktrees/topic"));
        assert_eq!(topic.branch, "topic");
        assert_eq!(
            f.git("repo/.worktrees/topic", &["rev-parse", "HEAD"]),
            latest
        );
        assert_eq!(f.exclude_lines("repo"), 1);
        assert_eq!(f.git("repo", &["status", "--porcelain"]), "");
        create(&repo, &default, "topic2", &[]).unwrap();
        assert_eq!(f.exclude_lines("repo"), 1);
    }

    #[test]
    fn create_keeps_an_existing_ignore_rule() {
        let f = Fixture::cloned("ignored");
        f.write("repo/.gitignore", ".worktrees/\n");
        create(&f.path("repo"), &f.path("repo/.worktrees"), "topic", &[]).unwrap();
        assert_eq!(f.exclude_lines("repo"), 0);
        assert!(f.exists("repo/.worktrees/topic/README.md"));
    }

    #[test]
    fn create_sparse_checks_out_the_cone_with_products() {
        let f = Fixture::cloned("sparse");
        f.write(
            "repo-worktrees-specified/.omp-worktree.json",
            r#"{"version": 1, "label": "Specified", "branchPrefix": "u/",
                "sparse": {"productRoot": "Products", "requiredProducts": ["alpha"],
                           "directories": ["eng"]}}"#,
        );
        let repo = f.path("repo");
        let placement = f.path("repo-worktrees-specified");

        // Listed from the local origin/main: no fetch, so a product pushed later is missing.
        let listed = products(&repo, &placement).unwrap();
        assert_eq!(listed.base_ref, "origin/main");
        assert_eq!(listed.products, strings(&["Alpha", "beta", "Gamma"]));
        let latest = f.advance("Products/Delta/d.txt");

        let unknown = create(&repo, &placement, "s0", &strings(&["Nope", "beta"])).unwrap_err();
        assert_eq!(unknown.code, "unknown_products");
        assert!(
            unknown.message.contains("Nope") && !unknown.message.contains("beta"),
            "{}",
            unknown.message
        );
        assert!(!f.exists("repo-worktrees-specified/s0"));

        let created = create(
            &repo,
            &placement,
            "s1",
            &strings(&["products/delta", "ALPHA"]),
        )
        .unwrap();
        assert_eq!(created.path, f.path("repo-worktrees-specified/s1"));
        assert_eq!(created.branch, "u/s1");
        assert_eq!(created.base_commit, latest);
        assert_eq!(created.products, Some(strings(&["Alpha", "Delta"])));
        let wt = "repo-worktrees-specified/s1";
        for present in [
            "README.md",
            "eng/build.txt",
            "Products/root.txt",
            "Products/Alpha/a.txt",
            "Products/Delta/d.txt",
        ] {
            assert!(f.exists(&format!("{wt}/{present}")), "{present}");
        }
        for absent in ["Products/beta", "Products/Gamma", "other"] {
            assert!(!f.exists(&format!("{wt}/{absent}")), "{absent}");
        }
        assert_eq!(
            f.git(wt, &["sparse-checkout", "list"]),
            "Products/Alpha\nProducts/Delta\neng"
        );
        assert_eq!(f.git(wt, &["status", "--porcelain"]), "");
        // Now fetched: the products list sees Delta.
        assert_eq!(
            products(&repo, &placement).unwrap().products,
            strings(&["Alpha", "beta", "Delta", "Gamma"])
        );
        assert_eq!(
            products(&repo, &f.path("repo/.worktrees"))
                .unwrap_err()
                .code,
            "invalid"
        );
    }

    #[test]
    fn base_remote_prefers_the_upstream_remote_then_origin_then_the_only_one() {
        let f = Fixture::cloned("remote-pick");
        let repo = f.dir.join("repo");
        // `feature` has no upstream: `origin`.
        assert_eq!(base_remote(&repo).unwrap().as_deref(), Some("origin"));
        f.git("", &["init", "-q", "--bare", "-b", "main", "fork.git"]);
        f.git("repo", &["remote", "add", "fork", "../fork.git"]);
        assert_eq!(base_remote(&repo).unwrap().as_deref(), Some("origin"));
        // The current branch's upstream remote wins; a non-remote upstream (`.`) doesn't count.
        f.git("repo", &["config", "branch.feature.remote", "fork"]);
        assert_eq!(base_remote(&repo).unwrap().as_deref(), Some("fork"));
        f.git("repo", &["config", "branch.feature.remote", "."]);
        assert_eq!(base_remote(&repo).unwrap().as_deref(), Some("origin"));
        // Several remotes, none of them `origin` or the upstream: none chosen.
        f.git("repo", &["remote", "rename", "origin", "upstream"]);
        assert_eq!(base_remote(&repo).unwrap(), None);
        f.git("repo", &["remote", "remove", "fork"]);
        assert_eq!(base_remote(&repo).unwrap().as_deref(), Some("upstream"));
    }

    #[test]
    fn create_starts_at_the_only_remote_when_it_isnt_origin() {
        let f = Fixture::cloned("upstream");
        f.git("repo", &["remote", "rename", "origin", "upstream"]);
        f.write(
            "repo-worktrees/.omp-worktree.json",
            r#"{"version": 1, "sparse": {"productRoot": "Products"}}"#,
        );
        let repo = f.path("repo");
        let placement = f.path("repo-worktrees");
        let listed = products(&repo, &placement).unwrap();
        assert_eq!(listed.base_ref, "upstream/main");
        assert_eq!(listed.products, strings(&["Alpha", "beta", "Gamma"]));

        let latest = f.advance("Products/Delta/d.txt");
        let created = create(&repo, &placement, "up", &strings(&["Delta"])).unwrap();
        assert_eq!(created.base_ref, "upstream/main");
        assert_eq!(created.base_commit, latest);
        assert_eq!(created.warning, None);
        assert_eq!(created.products, Some(strings(&["Delta"])));
        assert_eq!(f.git("repo-worktrees/up", &["rev-parse", "HEAD"]), latest);
        assert_eq!(f.git("repo", &["rev-parse", "upstream/main"]), latest);
    }

    #[test]
    fn create_without_a_remote_starts_at_the_local_main_with_a_warning() {
        let f = Fixture::repo("no-remote");
        let main = f.path("main");
        let default = f.path("main/.worktrees");
        let found = placements(&f.path("wt/deep")).unwrap();
        assert_eq!(found.placements[0].path, default);
        let local_main = f.git("main", &["rev-parse", "main"]);

        let created = create(&f.path("wt/deep"), &default, "x", &[]).unwrap();
        assert_eq!(created.path, f.path("main/.worktrees/x"));
        assert_eq!(created.base_ref, "main");
        assert_eq!(created.base_commit, local_main);
        let warning = created.warning.unwrap();
        assert!(warning.contains("No git remote"), "{warning}");
        assert!(warning.contains("local branch main"), "{warning}");
        assert_eq!(
            f.git("main/.worktrees/x", &["rev-parse", "HEAD"]),
            local_main
        );

        // Products are listed at the local branch too.
        f.write(
            "main-worktrees/.omp-worktree.json",
            r#"{"version": 1, "sparse": {"productRoot": ""}}"#,
        );
        f.git("main", &["commit", "-q", "--allow-empty", "-m", "more"]);
        let listed = products(&main, &f.path("main-worktrees")).unwrap();
        assert_eq!(listed.base_ref, "main");
        assert!(listed.products.is_empty());

        // Then `master`, then the current branch, then a detached HEAD.
        let main_dir = f.dir.join("main");
        f.git("main", &["branch", "-m", "main", "master"]);
        let head = f.git("main", &["rev-parse", "HEAD"]);
        assert_eq!(
            local_base(&main_dir).unwrap(),
            ("master".to_owned(), head.clone())
        );
        f.git("main", &["branch", "-m", "master", "trunk"]);
        assert_eq!(
            local_base(&main_dir).unwrap(),
            ("trunk".to_owned(), head.clone())
        );
        f.git("main", &["checkout", "-q", "--detach"]);
        assert_eq!(local_base(&main_dir).unwrap(), ("HEAD".to_owned(), head));

        std::fs::create_dir_all(f.dir.join("plain")).unwrap();
        assert_eq!(
            create(&f.path("plain"), &default, "y", &[])
                .unwrap_err()
                .code,
            "not_repo"
        );
    }

    #[test]
    fn create_falls_back_to_the_local_main_when_the_fetch_fails() {
        let f = Fixture::cloned("offline");
        let local_main = f.git("repo", &["rev-parse", "main"]);
        f.advance("later.txt");
        let missing = f.path("missing.git");
        f.git("repo", &["remote", "set-url", "origin", missing.as_str()]);

        let created = create(&f.path("repo"), &f.path("repo/.worktrees"), "x", &[]).unwrap();
        assert_eq!(created.base_ref, "main");
        assert_eq!(created.base_commit, local_main);
        let warning = created.warning.unwrap();
        assert!(warning.contains("Couldn't fetch origin/main"), "{warning}");
        assert!(warning.contains("local branch main"), "{warning}");
        assert_eq!(
            f.git("repo/.worktrees/x", &["rev-parse", "HEAD"]),
            local_main
        );
        assert!(!f.exists("repo/.worktrees/x/later.txt"));
    }

    #[test]
    fn folder_names_replace_separators_and_reserved_characters() {
        assert_eq!(folder_name("feat/x"), "feat-x");
        assert_eq!(folder_name("users/me/a<b>|c\"d"), "users-me-a-b--c-d");
        assert_eq!(folder_name("plain-name.1"), "plain-name.1");
    }
}
