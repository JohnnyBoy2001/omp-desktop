//! Left-pane git worktree support: which repository a session folder belongs to (linked worktrees
//! nest under their repository's main working tree), and `git worktree add` for the folder menu's
//! "New worktree…". New worktrees go to `<main working tree>/.worktrees/<branch as folder name>`.

use std::{
    ffi::OsStr,
    io::Write,
    path::{Path, PathBuf},
};

use serde::Serialize;

use super::{
    error::{CmdError, CmdResult},
    fs::blocking,
    paths::{canonical_root, canonicalize, join_relative},
    process::git,
};

/// Folder under the main working tree that holds the worktrees created here.
const WORKTREES_DIR: &str = ".worktrees";
const MAX_OUTPUT: usize = 64 * 1024;
/// `git worktree list` output (one short record per worktree).
const MAX_LIST: usize = 1024 * 1024;
/// Folders looked up at once; each lookup is one or two git processes.
const MAX_PARALLEL: usize = 8;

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

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CreatedWorktree {
    /// Canonical folder of the new worktree.
    path: String,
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

/// Canonical main working tree of `repo`'s repository; `None` for a bare repository (or a main
/// working tree that no longer exists).
fn main_root(repo: &Repo) -> CmdResult<Option<PathBuf>> {
    if !repo.linked() {
        return Ok(Some(repo.toplevel.clone()));
    }
    let out = git(
        &repo.toplevel,
        ["worktree", "list", "--porcelain", "-z"],
        MAX_LIST,
    )?;
    if !out.ok() {
        return Err(out.into_error("git worktree list"));
    }
    // The first record (`worktree <path>\0[bare\0]…\0`, ended by an empty field) is the main one.
    let mut path = None;
    for field in out.stdout.split(|&b| b == 0).take_while(|f| !f.is_empty()) {
        let field = String::from_utf8_lossy(field);
        if field == "bare" {
            return Ok(None);
        }
        if let Some(p) = field.strip_prefix("worktree ") {
            path = Some(p.to_owned());
        }
    }
    Ok(path.and_then(|p| canonicalize(Path::new(&p)).ok()))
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

/// The worktree folder name for `branch`: `/` and characters Windows forbids in names become `-`.
fn folder_name(branch: &str) -> String {
    branch
        .chars()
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
fn ensure_excluded(main: &Path, common_dir: &Path) -> CmdResult<()> {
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

fn create(cwd: &str, branch: &str) -> CmdResult<CreatedWorktree> {
    let cwd = canonical_root(cwd)?;
    check_branch(&cwd, branch)?;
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
    let target = join_relative(&main.join(WORKTREES_DIR), &folder_name(branch))
        .map_err(|_| CmdError::invalid(format!("'{branch}' can't be used as a folder name")))?;
    ensure_excluded(&main, &repo.common_dir)?;
    // Run in the clicked folder so the new branch starts at its HEAD (it may be a linked worktree).
    let out = git(
        &cwd,
        [
            OsStr::new("worktree"),
            OsStr::new("add"),
            OsStr::new("--quiet"),
            OsStr::new("-b"),
            OsStr::new(branch),
            target.as_os_str(),
            OsStr::new("HEAD"),
        ],
        MAX_OUTPUT,
    )?;
    if !out.ok() {
        return Err(out.into_error("git worktree add"));
    }
    let path = canonicalize(&target).unwrap_or(target);
    Ok(CreatedWorktree {
        path: display(&path),
    })
}

/// Creates branch `branch` at `cwd`'s HEAD, checked out in a new linked worktree under the main
/// working tree's `.worktrees/`.
#[tauri::command]
pub async fn git_worktree_create(cwd: String, branch: String) -> CmdResult<CreatedWorktree> {
    blocking(move || create(&cwd, &branch)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Temp repositories for end-to-end checks (real git, no network).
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
                .args(["-c", "user.name=t", "-c", "user.email=t@t"])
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

        /// `main` (one commit on `main`) with linked worktree `wt` (outside it) on branch `side`,
        /// one commit ahead, and a subfolder `wt/deep`.
        fn repo(name: &str) -> Self {
            let f = Self::new(name);
            f.git("", &["init", "-q", "main"]);
            std::fs::write(f.dir.join("main/a.txt"), "a\n").unwrap();
            std::fs::create_dir_all(f.dir.join("main/sub")).unwrap();
            f.git("main", &["add", "."]);
            f.git("main", &["commit", "-qm", "base"]);
            f.git("main", &["worktree", "add", "-q", "-b", "side", "../wt"]);
            f.git("wt", &["commit", "-q", "--allow-empty", "-m", "side"]);
            std::fs::create_dir_all(f.dir.join("wt/deep")).unwrap();
            f
        }

        fn exclude_lines(&self) -> usize {
            std::fs::read_to_string(self.dir.join("main/.git/info/exclude"))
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
    fn create_branches_from_clicked_head_under_main_worktrees() {
        let f = Fixture::repo("create");
        // From a linked worktree's subfolder: lands in the main tree's `.worktrees`, at `side`.
        let created = create(&f.path("wt/deep"), "feat/x").unwrap();
        assert_eq!(created.path, f.path("main/.worktrees/feat-x"));
        assert_eq!(
            f.git("main", &["rev-parse", "feat/x"]),
            f.git("main", &["rev-parse", "side"])
        );
        assert_eq!(
            f.git("main/.worktrees/feat-x", &["branch", "--show-current"]),
            "feat/x"
        );
        assert_eq!(f.exclude_lines(), 1);
        assert_eq!(f.git("main", &["status", "--porcelain"]), "");
        let nested = info(&created.path);
        assert!(nested.linked);
        assert_eq!(nested.main_root, Some(f.path("main")));

        // From the main tree: its own HEAD; the exclude entry is not added twice.
        let second = create(&f.path("main/sub"), "feat/y").unwrap();
        assert_eq!(second.path, f.path("main/.worktrees/feat-y"));
        assert_eq!(
            f.git("main", &["rev-parse", "feat/y"]),
            f.git("main", &["rev-parse", "main"])
        );
        assert_eq!(f.exclude_lines(), 1);

        // Errors surface cleanly and create nothing.
        let err = create(&f.path("main"), "feat/x").unwrap_err();
        assert_eq!(err.code, "git_failed");
        assert!(err.message.contains("already exists"), "{}", err.message);
        for bad in ["", "-x", "a b", "feat/.x", "@{-1}", "HEAD"] {
            assert_eq!(
                create(&f.path("main"), bad).unwrap_err().code,
                "invalid",
                "{bad}"
            );
        }
        assert_eq!(create(&f.path("main"), "nul").unwrap_err().code, "invalid");
        std::fs::create_dir_all(f.dir.join("plain")).unwrap();
        assert_eq!(create(&f.path("plain"), "x").unwrap_err().code, "not_repo");
        let worktrees: Vec<_> = std::fs::read_dir(f.dir.join("main/.worktrees"))
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(worktrees.len(), 2);
    }

    #[test]
    fn create_keeps_an_existing_ignore_rule() {
        let f = Fixture::repo("ignored");
        std::fs::write(f.dir.join("main/.gitignore"), ".worktrees/\n").unwrap();
        create(&f.path("main"), "topic").unwrap();
        assert_eq!(f.exclude_lines(), 0);
        assert!(f.dir.join("main/.worktrees/topic").is_dir());
    }

    #[test]
    fn folder_names_replace_separators_and_reserved_characters() {
        assert_eq!(folder_name("feat/x"), "feat-x");
        assert_eq!(folder_name("users/me/a<b>|c\"d"), "users-me-a-b--c-d");
        assert_eq!(folder_name("plain-name.1"), "plain-name.1");
    }
}
