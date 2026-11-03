//! Pull request of the current branch (open, draft, merged or closed), for the Changes tab's branch
//! scope, the PR status tab and the session rows' PR badge: GitHub (incl. GitHub Enterprise) through
//! `gh`, Azure DevOps through `az repos`. Best-effort and cached — the UI shows the branch diff right
//! away and only re-bases once an open PR's target is known.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    process::Command,
    time::{Duration, Instant},
};

use parking_lot::{Condvar, Mutex, const_mutex};
use serde::{Deserialize, Serialize};
use tauri::State;

use super::{
    PanesState,
    branch::redact_urls,
    error::CmdResult,
    fs::blocking,
    paths::canonical_root,
    process::{Limits, ProcessOutput, git, run},
};

const GH_TIMEOUT: Duration = Duration::from_secs(15);
/// `az` is a Python CLI: a cold start alone can take several seconds.
const AZ_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_OUTPUT: usize = 4 * 1024 * 1024;
const FOUND_TTL: Duration = Duration::from_secs(5 * 60);
const NONE_TTL: Duration = Duration::from_secs(2 * 60);
const NOTE_TTL: Duration = Duration::from_secs(60);
/// `gh`/`az` lookups running at once. Several sessions starting together each look up their
/// repository's PR; unbounded, the CLIs slowed each other toward `GH_TIMEOUT`. The timeouts start
/// at spawn, so waiting for a slot never counts against them.
const MAX_CLI_LOOKUPS: usize = 2;

static CLI_BUSY: Mutex<usize> = const_mutex(0);
static CLI_FREED: Condvar = Condvar::new();

/// One of the `MAX_CLI_LOOKUPS` slots, released on drop.
struct CliSlot;

impl CliSlot {
    fn acquire() -> Self {
        let mut busy = CLI_BUSY.lock();
        while *busy >= MAX_CLI_LOOKUPS {
            CLI_FREED.wait(&mut busy);
        }
        *busy += 1;
        Self
    }
}

impl Drop for CliSlot {
    fn drop(&mut self) {
        *CLI_BUSY.lock() -= 1;
        CLI_FREED.notify_one();
    }
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Provider {
    Github,
    Azure,
}

/// Lifecycle of a pull request; `Draft` is an open PR not yet ready for review.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PrState {
    Open,
    Draft,
    Merged,
    Closed,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PullRequest {
    pub number: u64,
    pub url: String,
    pub title: String,
    /// Target branch name (`main`), without `refs/heads/`.
    pub base_branch: String,
    pub head_branch: String,
    pub state: PrState,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct PrLookup {
    pub provider: Option<Provider>,
    pub pr: Option<PullRequest>,
    /// Why no PR could be looked up (CLI missing, signed out, detached HEAD…). `pr: None` without a
    /// note means the branch has no pull request.
    pub note: Option<String>,
}

/// Repository, branch and upstream: what decides a branch's pull request.
type CacheKey = (PathBuf, String, String);

/// Lookups by `CacheKey`, with when they were made.
#[derive(Default)]
pub struct PrCache(Mutex<HashMap<CacheKey, (Instant, PrLookup)>>);

fn ttl(lookup: &PrLookup) -> Duration {
    if lookup.pr.is_some() {
        FOUND_TTL
    } else if lookup.note.is_some() {
        NOTE_TTL
    } else {
        NONE_TTL
    }
}

/// Azure DevOps coordinates parsed from a remote URL.
#[derive(Debug, PartialEq, Eq)]
struct AzureRepo {
    org: String,
    project: String,
    repo: String,
}

fn percent_decode(s: &str) -> String {
    let hex = |b: u8| (b as char).to_digit(16);
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex(bytes[i + 1]), hex(bytes[i + 2]))
        {
            out.push((hi * 16 + lo) as u8);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// `https://[user@]dev.azure.com/org/project/_git/repo`, `https://org.visualstudio.com/[DefaultCollection/]project/_git/repo`,
/// `git@ssh.dev.azure.com:v3/org/project/repo`, `org@vs-ssh.visualstudio.com:v3/org/project/repo`.
fn parse_azure(url: &str) -> Option<AzureRepo> {
    let lower = url.to_ascii_lowercase();
    if !lower.contains("dev.azure.com") && !lower.contains("visualstudio.com") {
        return None;
    }
    let make = |org: &str, project: &str, repo: &str| {
        let repo = repo.trim_end_matches('/');
        let repo = repo.strip_suffix(".git").unwrap_or(repo);
        (!org.is_empty() && !project.is_empty() && !repo.is_empty()).then(|| AzureRepo {
            org: percent_decode(org),
            project: percent_decode(project),
            repo: percent_decode(repo),
        })
    };
    if let Some(i) = lower.find(":v3/") {
        let parts: Vec<&str> = url[i + 4..].split('/').collect();
        return (parts.len() >= 3).then(|| make(parts[0], parts[1], parts[2]))?;
    }
    let rest = url.split_once("://")?.1;
    let rest = rest.rsplit_once('@').map_or(rest, |(_, r)| r);
    let (host, path) = rest.split_once('/')?;
    let segments: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    let git_at = segments.iter().position(|s| *s == "_git")?;
    // `_git/_optimized/repo` and `_git/_full/repo` name the same repository.
    let repo = segments.last()?;
    let host = host.to_ascii_lowercase();
    if host.ends_with("dev.azure.com") {
        // org/project/_git/repo
        (git_at >= 2).then(|| make(segments[0], segments[git_at - 1], repo))?
    } else {
        let org = host.split('.').next()?;
        (git_at >= 1).then(|| make(org, segments[git_at - 1], repo))?
    }
}

fn lines(out: &ProcessOutput) -> Vec<String> {
    out.stdout_text()
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(str::to_owned)
        .collect()
}

/// First meaningful line of a CLI's error output, credentials masked.
fn first_line(text: &str) -> String {
    let line = text
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("failed");
    let line: String = line.chars().take(200).collect();
    redact_urls(&line)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GhPr {
    number: u64,
    url: String,
    #[serde(default)]
    title: String,
    base_ref_name: String,
    head_ref_name: String,
    state: String,
    #[serde(default)]
    is_draft: bool,
}

/// The PR `gh pr view` printed (the branch's open PR, else its most recent merged or closed one);
/// `None` for a state this code doesn't know.
fn gh_pr(stdout: &[u8]) -> serde_json::Result<Option<PullRequest>> {
    let pr = serde_json::from_slice::<GhPr>(stdout)?;
    let state = match pr.state.to_ascii_uppercase().as_str() {
        "OPEN" if pr.is_draft => PrState::Draft,
        "OPEN" => PrState::Open,
        "MERGED" => PrState::Merged,
        "CLOSED" => PrState::Closed,
        _ => return Ok(None),
    };
    Ok(Some(PullRequest {
        number: pr.number,
        url: pr.url,
        title: pr.title,
        base_branch: pr.base_ref_name,
        head_branch: pr.head_ref_name,
        state,
    }))
}

fn gh_lookup(top: &Path) -> PrLookup {
    let mut command = Command::new("gh");
    command
        .args([
            "pr",
            "view",
            "--json",
            "number,url,title,baseRefName,headRefName,state,isDraft",
        ])
        .current_dir(top)
        .env("GH_PROMPT_DISABLED", "1")
        .env("GH_NO_UPDATE_NOTIFIER", "1")
        .env("GH_SPINNER_DISABLED", "1")
        .env("NO_COLOR", "1")
        .env("GIT_TERMINAL_PROMPT", "0");
    let mut lookup = PrLookup {
        provider: Some(Provider::Github),
        ..PrLookup::default()
    };
    let out = match run(command, MAX_OUTPUT, &Limits::timeout(GH_TIMEOUT)) {
        Ok(out) => out,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            lookup.note = Some("GitHub CLI (gh) is not installed.".into());
            return lookup;
        }
        Err(err) => {
            lookup.note = Some(format!("gh failed to start: {err}"));
            return lookup;
        }
    };
    if out.timed_out {
        lookup.note = Some("gh pr view timed out.".into());
        return lookup;
    }
    if !out.status.success() {
        // "no pull requests found for branch …" is the ordinary no-PR answer.
        if !out.stderr.contains("no pull requests found") {
            lookup.note = Some(format!("gh: {}", first_line(&out.stderr)));
        }
        return lookup;
    }
    match gh_pr(&out.stdout) {
        Ok(pr) => lookup.pr = pr,
        Err(err) => lookup.note = Some(format!("gh: unexpected output ({err})")),
    }
    lookup
}

/// The Azure CLI's Python entry point: the MSI installs `wbin\az.cmd` next to `python.exe`'s
/// directory. Running Python directly keeps this shell-free (no `cmd.exe` for the `.cmd`).
fn find_az() -> Option<(PathBuf, Vec<&'static str>)> {
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        if dir.join("az.cmd").is_file()
            && let Some(python) = dir.parent().map(|p| p.join("python.exe"))
            && python.is_file()
        {
            return Some((python, vec!["-IBm", "azure.cli"]));
        }
        let exe = dir.join("az.exe");
        if exe.is_file() {
            return Some((exe, Vec::new()));
        }
    }
    None
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AzPr {
    pull_request_id: u64,
    #[serde(default)]
    title: String,
    target_ref_name: String,
    source_ref_name: String,
    /// `active`, `completed` or `abandoned`.
    #[serde(default)]
    status: String,
    #[serde(default)]
    is_draft: bool,
    /// ISO 8601 (one format throughout a response, so it compares as text); absent while active.
    #[serde(default)]
    closed_date: Option<String>,
    #[serde(default)]
    repository: Option<AzRepository>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AzRepository {
    #[serde(default)]
    web_url: Option<String>,
}

/// The PR to show among `az repos pr list --status all`'s: an active one (newest first, as listed),
/// else the most recently completed (merged), else the most recently abandoned (closed).
/// `default_web` is the repository's web URL when a PR doesn't carry one.
fn az_pr(stdout: &[u8], default_web: &str) -> serde_json::Result<Option<PullRequest>> {
    let prs = serde_json::from_slice::<Vec<AzPr>>(stdout)?;
    let latest = |status: &str| {
        prs.iter()
            .filter(|pr| pr.status.eq_ignore_ascii_case(status))
            .max_by(|a, b| {
                (&a.closed_date, a.pull_request_id).cmp(&(&b.closed_date, b.pull_request_id))
            })
    };
    let picked = prs
        .iter()
        .find(|pr| pr.status.eq_ignore_ascii_case("active"))
        .map(|pr| {
            (
                pr,
                if pr.is_draft {
                    PrState::Draft
                } else {
                    PrState::Open
                },
            )
        })
        .or_else(|| latest("completed").map(|pr| (pr, PrState::Merged)))
        .or_else(|| latest("abandoned").map(|pr| (pr, PrState::Closed)));
    Ok(picked.map(|(pr, state)| {
        let web = pr
            .repository
            .as_ref()
            .and_then(|r| r.web_url.as_deref())
            .unwrap_or(default_web);
        PullRequest {
            number: pr.pull_request_id,
            url: format!("{web}/pullrequest/{}", pr.pull_request_id),
            title: pr.title.clone(),
            base_branch: pr
                .target_ref_name
                .strip_prefix("refs/heads/")
                .unwrap_or(&pr.target_ref_name)
                .to_owned(),
            head_branch: pr
                .source_ref_name
                .strip_prefix("refs/heads/")
                .unwrap_or(&pr.source_ref_name)
                .to_owned(),
            state,
        }
    }))
}

fn az_lookup(top: &Path, azure: &AzureRepo, branch: &str) -> PrLookup {
    let mut lookup = PrLookup {
        provider: Some(Provider::Azure),
        ..PrLookup::default()
    };
    let Some((program, prefix)) = find_az() else {
        lookup.note = Some("Azure CLI (az) is not installed.".into());
        return lookup;
    };
    let organization = format!("https://dev.azure.com/{}", azure.org);
    let source = format!("refs/heads/{branch}");
    let mut command = Command::new(program);
    command
        .args(prefix)
        .args([
            "repos",
            "pr",
            "list",
            "--organization",
            &organization,
            "--project",
            &azure.project,
            "--repository",
            &azure.repo,
            "--source-branch",
            &source,
            "--status",
            "all",
            "--detect",
            "false",
            "--output",
            "json",
        ])
        .current_dir(top)
        .env("AZ_INSTALLER", "MSI")
        .env("AZURE_CORE_ONLY_SHOW_ERRORS", "true")
        .env("AZURE_CORE_NO_COLOR", "true")
        .env("AZURE_CORE_COLLECT_TELEMETRY", "false")
        .env("AZURE_CORE_SURVEY_MESSAGE", "false")
        .env("AZURE_EXTENSION_USE_DYNAMIC_INSTALL", "no")
        .env("PYTHONIOENCODING", "utf-8");
    let out = match run(command, MAX_OUTPUT, &Limits::timeout(AZ_TIMEOUT)) {
        Ok(out) => out,
        Err(err) => {
            lookup.note = Some(format!("az failed to start: {err}"));
            return lookup;
        }
    };
    if out.timed_out {
        lookup.note = Some("az repos pr list timed out.".into());
        return lookup;
    }
    if !out.status.success() {
        lookup.note = Some(format!("az: {}", first_line(&out.stderr)));
        return lookup;
    }
    let default_web = format!("{organization}/{}/_git/{}", azure.project, azure.repo);
    match az_pr(&out.stdout, &default_web) {
        Ok(pr) => lookup.pr = pr,
        Err(err) => lookup.note = Some(format!("az: unexpected output ({err})")),
    }
    lookup
}

/// Branch, upstream (`refs/remotes/<remote>/<branch>`) and remote URLs, read in parallel.
fn repo_facts(top: &Path) -> (Option<String>, Option<String>, Vec<(String, String)>) {
    std::thread::scope(|s| {
        let branch = s.spawn(|| git(top, ["symbolic-ref", "-q", "--short", "HEAD"], 4096));
        let upstream = s.spawn(|| {
            git(
                top,
                ["rev-parse", "-q", "--symbolic-full-name", "@{upstream}"],
                4096,
            )
        });
        let urls = git(
            top,
            ["config", "--get-regexp", r"^remote\..*\.url$"],
            1024 * 1024,
        );
        let ok_line = |out: CmdResult<ProcessOutput>| {
            out.ok()
                .filter(ProcessOutput::ok)
                .and_then(|o| lines(&o).into_iter().next())
        };
        let urls = urls
            .ok()
            .filter(ProcessOutput::ok)
            .map(|o| {
                lines(&o)
                    .into_iter()
                    .filter_map(|l| {
                        let (key, url) = l.split_once(' ')?;
                        let name = key.strip_prefix("remote.")?.strip_suffix(".url")?;
                        Some((name.to_owned(), url.trim().to_owned()))
                    })
                    .collect()
            })
            .unwrap_or_default();
        (
            ok_line(branch.join().expect("branch thread")),
            ok_line(upstream.join().expect("upstream thread")),
            urls,
        )
    })
}

fn lookup(cache: &PrCache, repo_root: &str, refresh: bool) -> CmdResult<PrLookup> {
    let top = canonical_root(repo_root)?;
    let (branch, upstream, urls) = repo_facts(&top);
    let Some(branch) = branch else {
        return Ok(PrLookup {
            note: Some("Detached HEAD: no branch to look up a pull request for.".into()),
            ..PrLookup::default()
        });
    };
    let upstream = upstream.unwrap_or_default();
    // The upstream's remote hosts the PR; otherwise `origin`, otherwise the first remote.
    let (remote, url) = urls
        .iter()
        .find(|(name, _)| upstream.starts_with(&format!("refs/remotes/{name}/")))
        .or_else(|| urls.iter().find(|(name, _)| name == "origin"))
        .or(urls.first())
        .cloned()
        .unzip();
    let Some(url) = url else {
        return Ok(PrLookup {
            note: Some("No remote: no pull request to look up.".into()),
            ..PrLookup::default()
        });
    };
    // A remote on disk (`C:\repos\x.git`, `../origin.git`, `file://`) hosts no pull requests.
    let bytes = url.as_bytes();
    let drive_path = bytes.len() > 2
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/');
    if drive_path || url.starts_with(['/', '\\', '.']) || url.starts_with("file://") {
        return Ok(PrLookup::default());
    }
    let key = (top.clone(), branch.clone(), upstream.clone());
    let cached = || {
        let cache = cache.0.lock();
        let (at, cached) = cache.get(&key)?;
        (at.elapsed() < ttl(cached)).then(|| cached.clone())
    };
    if !refresh && let Some(hit) = cached() {
        return Ok(hit);
    }
    let _slot = CliSlot::acquire();
    // A lookup of the same branch may have answered while this one waited for its slot.
    if !refresh && let Some(hit) = cached() {
        return Ok(hit);
    }
    let result = match parse_azure(&url) {
        Some(azure) => {
            // The PR's source branch is the pushed branch: the upstream's name on that remote.
            let pushed = remote
                .and_then(|r| {
                    upstream
                        .strip_prefix(&format!("refs/remotes/{r}/"))
                        .map(str::to_owned)
                })
                .unwrap_or_else(|| branch.clone());
            az_lookup(&top, &azure, &pushed)
        }
        None => gh_lookup(&top),
    };
    let mut cache = cache.0.lock();
    cache.retain(|_, (at, cached)| at.elapsed() < ttl(cached));
    cache.insert(key, (Instant::now(), result.clone()));
    Ok(result)
}

/// The pull request of the branch checked out in `repo_root`, in any state (cached; `refresh` re-queries).
#[tauri::command]
pub async fn git_pull_request(
    state: State<'_, PanesState>,
    repo_root: String,
    refresh: bool,
) -> CmdResult<PrLookup> {
    let cache = state.prs.clone();
    blocking(move || lookup(&cache, &repo_root, refresh)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_azure_remotes() {
        let expected = |org: &str, project: &str, repo: &str| {
            Some(AzureRepo {
                org: org.into(),
                project: project.into(),
                repo: repo.into(),
            })
        };
        assert_eq!(
            parse_azure("https://contoso@dev.azure.com/contoso/Platform/_git/Widgets"),
            expected("contoso", "Platform", "Widgets")
        );
        assert_eq!(
            parse_azure("https://contoso.visualstudio.com/DefaultCollection/Platform/_git/Widgets"),
            expected("contoso", "Platform", "Widgets")
        );
        assert_eq!(
            parse_azure("https://org.visualstudio.com/My%20Project/_git/_optimized/repo"),
            expected("org", "My Project", "repo")
        );
        assert_eq!(
            parse_azure("git@ssh.dev.azure.com:v3/org/proj/repo"),
            expected("org", "proj", "repo")
        );
        assert_eq!(
            parse_azure("org@vs-ssh.visualstudio.com:v3/org/proj/repo.git"),
            expected("org", "proj", "repo")
        );
        assert_eq!(
            parse_azure("https://contoso.ghe.com/acme/Widgets.git"),
            None
        );
        assert_eq!(parse_azure("https://dev.azure.com/org"), None);
    }

    #[test]
    fn maps_github_pr_states() {
        let view = |state: &str, draft: bool| {
            let json = format!(
                r#"{{"number":7,"url":"https://github.com/o/r/pull/7","title":"Fix","baseRefName":"main","headRefName":"fix","state":"{state}","isDraft":{draft}}}"#
            );
            gh_pr(json.as_bytes()).unwrap().map(|pr| pr.state)
        };
        assert_eq!(view("OPEN", false), Some(PrState::Open));
        assert_eq!(view("OPEN", true), Some(PrState::Draft));
        assert_eq!(view("MERGED", false), Some(PrState::Merged));
        assert_eq!(view("CLOSED", false), Some(PrState::Closed));
        assert_eq!(view("LOCKED", false), None);

        let pr = gh_pr(
            br#"{"number":7,"url":"https://github.com/o/r/pull/7","baseRefName":"main","headRefName":"fix","state":"OPEN"}"#,
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            pr,
            PullRequest {
                number: 7,
                url: "https://github.com/o/r/pull/7".into(),
                title: String::new(),
                base_branch: "main".into(),
                head_branch: "fix".into(),
                state: PrState::Open,
            }
        );
        assert!(gh_pr(b"not json").is_err());
    }

    #[test]
    fn picks_azure_pr_by_state() {
        const WEB: &str = "https://dev.azure.com/org/proj/_git/repo";
        let pr = |id: u64, status: &str, draft: bool, closed: Option<&str>| {
            serde_json::json!({
                "pullRequestId": id,
                "title": format!("PR {id}"),
                "targetRefName": "refs/heads/main",
                "sourceRefName": "refs/heads/feature/x",
                "status": status,
                "isDraft": draft,
                "closedDate": closed,
            })
        };
        let pick = |prs: Vec<serde_json::Value>| {
            az_pr(serde_json::to_vec(&prs).unwrap().as_slice(), WEB)
                .unwrap()
                .map(|pr| (pr.number, pr.state))
        };
        let merged_old = pr(1, "completed", false, Some("2024-01-01T00:00:00Z"));
        let merged_new = pr(2, "completed", false, Some("2024-03-01T00:00:00Z"));
        let abandoned = pr(3, "abandoned", false, Some("2024-04-01T00:00:00Z"));

        assert_eq!(
            pick(vec![
                abandoned.clone(),
                merged_old.clone(),
                pr(4, "active", false, None)
            ]),
            Some((4, PrState::Open))
        );
        assert_eq!(
            pick(vec![pr(5, "active", true, None), merged_new.clone()]),
            Some((5, PrState::Draft))
        );
        assert_eq!(
            pick(vec![abandoned.clone(), merged_old, merged_new]),
            Some((2, PrState::Merged))
        );
        assert_eq!(pick(vec![abandoned]), Some((3, PrState::Closed)));
        assert_eq!(pick(Vec::new()), None);

        let full = az_pr(
            serde_json::to_vec(&[pr(9, "active", false, None)])
                .unwrap()
                .as_slice(),
            WEB,
        )
        .unwrap()
        .unwrap();
        assert_eq!(full.url, format!("{WEB}/pullrequest/9"));
        assert_eq!(full.base_branch, "main");
        assert_eq!(full.head_branch, "feature/x");
        assert_eq!(full.title, "PR 9");
    }
}
