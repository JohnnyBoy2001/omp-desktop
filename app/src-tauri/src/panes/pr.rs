//! Open pull request of the current branch, for the Changes tab's branch scope: GitHub (incl.
//! GitHub Enterprise) through `gh`, Azure DevOps through `az repos`. Best-effort and cached — the UI
//! shows the branch diff right away and only re-bases once a PR target is known.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    process::Command,
    time::{Duration, Instant},
};

use parking_lot::Mutex;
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

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Provider {
    Github,
    Azure,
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
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct PrLookup {
    pub provider: Option<Provider>,
    pub pr: Option<PullRequest>,
    /// Why no PR could be looked up (CLI missing, signed out, detached HEAD…). `pr: None` without a
    /// note means the branch has no open PR.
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
}

fn gh_lookup(top: &Path) -> PrLookup {
    let mut command = Command::new("gh");
    command
        .args([
            "pr",
            "view",
            "--json",
            "number,url,title,baseRefName,headRefName,state",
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
    match serde_json::from_slice::<GhPr>(&out.stdout) {
        Ok(pr) if pr.state.eq_ignore_ascii_case("open") => {
            lookup.pr = Some(PullRequest {
                number: pr.number,
                url: pr.url,
                title: pr.title,
                base_branch: pr.base_ref_name,
                head_branch: pr.head_ref_name,
            });
        }
        Ok(_) => {}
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
    #[serde(default)]
    repository: Option<AzRepository>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AzRepository {
    #[serde(default)]
    web_url: Option<String>,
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
            "active",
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
    match serde_json::from_slice::<Vec<AzPr>>(&out.stdout) {
        Ok(prs) => {
            lookup.pr = prs.into_iter().next().map(|pr| {
                let web = pr.repository.and_then(|r| r.web_url).unwrap_or_else(|| {
                    format!("{organization}/{}/_git/{}", azure.project, azure.repo)
                });
                PullRequest {
                    number: pr.pull_request_id,
                    url: format!("{web}/pullrequest/{}", pr.pull_request_id),
                    title: pr.title,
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
                }
            });
        }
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
    if !refresh
        && let Some((at, cached)) = cache.0.lock().get(&key)
        && at.elapsed() < ttl(cached)
    {
        return Ok(cached.clone());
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

/// The open pull request of the branch checked out in `repo_root` (cached; `refresh` re-queries).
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
            parse_azure(
                "https://dynamicscrm@dev.azure.com/dynamicscrm/OneCRM/_git/CRM.OmniChannel.C1Provisioning"
            ),
            expected("dynamicscrm", "OneCRM", "CRM.OmniChannel.C1Provisioning")
        );
        assert_eq!(
            parse_azure(
                "https://msazure.visualstudio.com/DefaultCollection/One/_git/AAD-FirstPartyApps"
            ),
            expected("msazure", "One", "AAD-FirstPartyApps")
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
        assert_eq!(parse_azure("https://microsoft.ghe.com/bic/CDS.git"), None);
        assert_eq!(parse_azure("https://dev.azure.com/org"), None);
    }
}
