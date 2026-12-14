//! The main webview supplies only draft text and image bytes. GitHub CLI owns authentication.
use std::{fs, path::Path, process::Command, time::Duration};

use serde_json::json;
use tauri::ipc::{InvokeBody, Request};

use crate::panes::process::{Limits, run};

const REPO: &str = "JohnnyBoy2001/omp-desktop";
const ISSUES: &str = "repos/JohnnyBoy2001/omp-desktop/issues";
const MAX_IMAGE: usize = 10 * 1024 * 1024;
const BAD_RESPONSE: &str =
    "GitHub did not confirm the request. Retry to check for an existing post.";

// Use a fresh directory per operation. Neither a report nor any local path supplied by the
// reporter is a command argument. Do not echo stdout/stderr (including Git credentials) on error.
fn cli(dir: &Path, program: &str, args: &[&str]) -> Result<String, String> {
    let mut cmd = Command::new(program);
    cmd.current_dir(dir)
        .env("GH_HOST", "github.com")
        .env("GH_PROMPT_DISABLED", "1")
        .env("GH_NO_UPDATE_NOTIFIER", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE");
    if program == "git" {
        cmd.args([
            "-c",
            "credential.helper=",
            "-c",
            "credential.https://gist.github.com.helper=!gh auth git-credential",
            "-c",
            "user.name=OMP Desktop Feedback",
            "-c",
            "user.email=feedback@users.noreply.github.com",
        ]);
    }
    cmd.args(args);
    let output = run(cmd, 1024 * 1024, &Limits::timeout(Duration::from_secs(90)))
        .map_err(|_| format!("Could not run {program}. Check that it is installed and on PATH."))?;
    if output.ok() {
        return Ok(output.stdout_text().trim().to_owned());
    }
    let err = output.stderr.to_ascii_lowercase();
    Err(if output.timed_out {
        "GitHub timed out. Retry to check for an existing post."
    } else if err.contains("auth login") || err.contains("401") {
        "Sign in with gh auth login --hostname github.com, then retry."
    } else if err.contains("unknown flag: --attach") {
        "Update GitHub CLI to a version supporting --attach, then retry."
    } else if err.contains("rate limit") {
        "GitHub rate limit reached. Wait before retrying."
    } else if program == "git" || err.contains("gist") {
        "Could not upload the screenshot. Check Git and your GitHub CLI gist permission."
    } else {
        "GitHub request failed. Check your connection and GitHub CLI permissions, then retry."
    }
    .into())
}

fn api(dir: &Path, endpoint: &str, filter: &str, flags: &[&str]) -> Result<String, String> {
    let mut args = vec!["api", "--hostname", "github.com", endpoint, "--jq", filter];
    args.extend_from_slice(flags);
    cli(dir, "gh", &args)
}

fn reporter(dir: &Path) -> Result<String, String> {
    let login = api(dir, "user", ".login", &[])?;
    if login.is_empty()
        || !login
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return Err("Sign in with gh auth login --hostname github.com.".into());
    }
    Ok(login)
}

fn validate_id(id: &str) -> Result<(), String> {
    if id.len() != 36
        || !id.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => matches!(b, b'0'..=b'9' | b'a'..=b'f'),
        })
    {
        return Err("Invalid feedback request ID.".into());
    }
    Ok(())
}

fn issue_payload(text: &str, id: &str, count: u32) -> Result<serde_json::Value, String> {
    let text = text.trim();
    if text.is_empty() || text.encode_utf16().count() > 60_000 {
        return Err("Enter between 1 and 60,000 characters.".into());
    }
    let summary: String = text.lines().next().unwrap().chars().take(100).collect();
    Ok(json!({
        "title": format!("[Feedback] {summary}"),
        "body": format!("<!-- omp-desktop-feedback:v1 {id} {count} -->\n\n{text}\n\n@JohnnyBoy2001"),
    }))
}

#[tauri::command]
pub async fn feedback_create(text: String, request_id: String, count: u32) -> Result<u64, String> {
    validate_id(&request_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let payload = issue_payload(&text, &request_id, count)?;
        let temp = tempfile::tempdir().map_err(|_| "Could not prepare the feedback draft.")?;
        let dir = temp.path();
        let login = reporter(dir)?;
        // Include closed issues: a retry after a lost acknowledgement must not re-open work.
        let existing = api(
            dir,
            &format!("{ISSUES}?creator={login}&state=all&per_page=100"),
            &format!(r#".[] | select(.pull_request == null and ((.body // "") | startswith("<!-- omp-desktop-feedback:v1 {request_id} {count} -->"))) | .number"#),
            &["--paginate"],
        )?;
        let number = if existing.is_empty() {
            fs::write(dir.join("issue.json"), payload.to_string())
                .map_err(|_| "Could not prepare the feedback draft.")?;
            api(dir, ISSUES, ".number", &["--method", "POST", "--input", "issue.json"])?
        } else {
            existing
        };
        number.parse::<u64>().map_err(|_| BAD_RESPONSE.to_owned())
    })
    .await
    .map_err(|_| BAD_RESPONSE)?
}

fn extension(bytes: &[u8]) -> Result<&'static str, String> {
    if bytes.len() > MAX_IMAGE {
        return Err("Screenshots must be 10 MiB or smaller.".into());
    }
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Ok("png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Ok("jpg")
    } else {
        Err("Choose a PNG or JPEG screenshot.".into())
    }
}

// gh --attach requires push access. An unlisted Gist belongs to the reporter, not to the
// project. Gist's JSON API accepts text only, so push the binary via its Git remote.
fn gist_image(
    dir: &Path,
    login: &str,
    id: &str,
    name: &str,
    bytes: &[u8],
) -> Result<String, String> {
    let description = format!("OMP Desktop screenshots {id}");
    let mut gist = api(
        dir,
        "gists?per_page=100",
        &format!(r#".[] | select(.description == "{description}" and .public == false) | .id"#),
        &["--paginate"],
    )?;
    if gist.is_empty() {
        let payload = json!({"public": false, "description": description,
            "files": {"README.md": {"content": "Screenshots shared publicly in OMP Desktop feedback."}}});
        fs::write(dir.join("gist.json"), payload.to_string())
            .map_err(|_| "Cannot prepare Gist.")?;
        gist = api(
            dir,
            "gists",
            ".id",
            &["--method", "POST", "--input", "gist.json"],
        )?;
    }
    if gist.len() != 32 || !gist.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(BAD_RESPONSE.into());
    }
    let remote = format!("https://gist.github.com/{gist}.git");
    cli(dir, "git", &["clone", "--depth=1", "--", &remote, "images"])?;
    let images = dir.join("images");
    let path = images.join(name);
    if !path.try_exists().map_err(|_| "Cannot read Gist.")? {
        fs::write(path, bytes).map_err(|_| "Cannot prepare screenshot.")?;
        cli(&images, "git", &["add", "--", name])?;
        cli(
            &images,
            "git",
            &["commit", "--no-gpg-sign", "-m", "Add feedback screenshot"],
        )?;
        cli(&images, "git", &["push", &remote, "HEAD"])?;
    } else if fs::read(path).map_err(|_| "Cannot read screenshot.")? != bytes {
        return Err("This screenshot no longer matches the original upload.".into());
    }
    let commit = cli(&images, "git", &["rev-parse", "HEAD"])?;
    Ok(format!(
        "https://gist.githubusercontent.com/{login}/{gist}/raw/{commit}/{name}"
    ))
}

fn valid_index(line: &str, id: &str, index: u32) -> bool {
    line.strip_prefix(&format!("<!-- omp-desktop-feedback:v1 {id} "))
        .and_then(|n| n.strip_suffix(" -->"))
        .and_then(|n| n.parse::<u32>().ok())
        .is_some_and(|count| index > 0 && index <= count)
}

fn upload(issue: u64, id: &str, index: u32, ext: &str, bytes: &[u8]) -> Result<(), String> {
    let temp = tempfile::tempdir().map_err(|_| "Could not prepare screenshot.")?;
    let dir = temp.path();
    let login = reporter(dir)?;
    let target = api(
        dir,
        &format!("{ISSUES}/{issue}"),
        &format!(
            r#"select(.pull_request == null and .user.login == "{login}" and .state == "open") | .body | split("\n")[0]"#
        ),
        &[],
    )?;
    if !valid_index(&target, id, index) {
        return Err("Check the issue is still open and gh is signed in as its author.".into());
    }
    let marker = format!("<!-- omp-desktop-screenshot:v1 {id} {index} -->");
    let posted = api(
        dir,
        &format!("{ISSUES}/{issue}/comments?per_page=100"),
        &format!(
            r#".[] | select(.user.login == "{login}" and (.body | startswith("{marker}")) and (.body | contains("!["))) | .id"#
        ),
        &["--paginate"],
    )?;
    if !posted.is_empty() {
        return Ok(());
    }
    let name = format!("screenshot-{index}.{ext}");
    let number = issue.to_string();
    let mut args = vec!["issue", "comment", &number, "--repo", REPO, "--body"];
    let body;
    if api(dir, &format!("repos/{REPO}"), ".permissions.push", &[])? == "true" {
        fs::write(dir.join(&name), bytes).map_err(|_| "Could not prepare screenshot.")?;
        args.extend([marker.as_str(), "--attach", &name]);
    } else {
        let link = gist_image(dir, &login, id, &name, bytes)?;
        body = format!("{marker}\n\n![Screenshot {index}]({link})");
        args.push(&body);
    }
    cli(dir, "gh", &args)?;
    Ok(())
}

#[tauri::command]
pub async fn feedback_screenshot(request: Request<'_>) -> Result<(), String> {
    let header = |key: &str| {
        request
            .headers()
            .get(key)
            .and_then(|v| v.to_str().ok())
            .ok_or("Missing screenshot metadata.")
    };
    let id = header("x-feedback-id")?.to_owned();
    validate_id(&id)?;
    let issue = header("x-feedback-issue")?
        .parse()
        .map_err(|_| "Invalid issue.")?;
    let index = header("x-feedback-index")?
        .parse()
        .map_err(|_| "Invalid screenshot index.")?;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected a screenshot.".into());
    };
    let ext = extension(bytes)?;
    // The blocking worker outlives the borrowed IPC request. Only one file is in flight.
    let bytes = bytes.to_owned();
    tauri::async_runtime::spawn_blocking(move || upload(issue, &id, index, ext, &bytes))
        .await
        .map_err(|_| BAD_RESPONSE)?
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "67bf02c8-c1ef-4d3a-ba28-ca3b38a4ab25";

    #[test]
    fn report_keeps_multiline_text_and_scopes_screenshots_to_its_request() {
        let draft = issue_payload("  Broken\nSteps: a → b  ", ID, 2).unwrap();
        assert_eq!(draft["title"], "[Feedback] Broken");
        let body = draft["body"].as_str().unwrap();
        assert!(body.contains("Broken\nSteps: a → b"));
        let line = body.lines().next().unwrap();
        assert!(valid_index(line, ID, 2));
        assert!(!valid_index(line, ID, 0));
        assert!(!valid_index(line, ID, 3));
        assert!(!valid_index(line, "other", 1));
        assert!(validate_id(ID).is_ok());
        assert!(validate_id(&format!("{ID}\"")).is_err());
    }

    #[test]
    fn reject_empty_reports_and_oversized_or_mislabeled_images() {
        assert!(issue_payload(" \n ", ID, 0).is_err());
        assert!(issue_payload(&"a".repeat(60_001), ID, 0).is_err());
        assert_eq!(extension(b"\x89PNG\r\n\x1a\n").unwrap(), "png");
        assert_eq!(extension(b"\xff\xd8\xff").unwrap(), "jpg");
        assert!(extension(b"<svg/>").is_err());
        let mut bytes = vec![0; MAX_IMAGE + 1];
        bytes[..3].copy_from_slice(b"\xff\xd8\xff");
        assert!(extension(&bytes).is_err());
    }
}
