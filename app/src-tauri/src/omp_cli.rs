//! First-run OMP CLI onboarding: OS/architecture detection, verified download from GitHub releases
//! (`can1357/oh-my-pi`), atomic installation, and post-install communication verification (`omp --version`).

use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, EventTarget, State};

const REPO: &str = "can1357/oh-my-pi";
const LATEST_RELEASE_URL: &str = "https://github.com/can1357/oh-my-pi/releases/latest";
const DOWNLOAD_EVENT: &str = "omp-cli://download";
const VERIFY_TIMEOUT: Duration = Duration::from_secs(15);
const PROGRESS_STEP_BYTES: u64 = 256 * 1024;
/// Upper bound on a single CLI binary download (512 MiB) so a corrupt/rogue response cannot fill disk.
const MAX_BINARY_BYTES: u64 = 512 * 1024 * 1024;

#[derive(Default)]
pub struct OmpCliState {
    downloading: AtomicBool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OmpCliPlatform {
    pub os: &'static str,
    pub arch: &'static str,
    pub raw_os: String,
    pub raw_arch: String,
    pub os_label: String,
    pub arch_label: String,
    pub supported: bool,
    pub asset_name: Option<String>,
    pub install_path: Option<String>,
    pub unsupported_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OmpCliInstallResult {
    pub version: String,
    pub install_path: String,
    pub asset_name: String,
    pub sha256: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OmpCliVerifyResult {
    pub ok: bool,
    pub path: String,
    pub version: Option<String>,
    pub output: String,
    pub error: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct DownloadProgress<'a> {
    phase: &'a str,
    received: u64,
    total: u64,
    version: Option<&'a str>,
    error: Option<&'a str>,
}

fn emit_progress(app: &AppHandle, progress: DownloadProgress<'_>) {
    let _ = app.emit_to(
        EventTarget::webview(crate::window::MAIN),
        DOWNLOAD_EVENT,
        progress,
    );
}

/// Maps raw Rust `std::env::consts::{OS, ARCH}` and a resolved install directory into typed platform metadata.
pub fn platform_for(raw_os: &str, raw_arch: &str, install_dir: Option<&Path>) -> OmpCliPlatform {
    let (os, os_label) = match raw_os {
        "windows" => ("windows", "Windows".to_owned()),
        "macos" => ("macos", "macOS".to_owned()),
        "linux" => ("linux", "Linux".to_owned()),
        other => ("unsupported", other.to_owned()),
    };
    let (arch, arch_label) = match raw_arch {
        "x86_64" => ("x64", "x64".to_owned()),
        "aarch64" => ("arm64", "ARM64".to_owned()),
        other => ("unsupported", other.to_owned()),
    };

    let (asset_name, binary_name) = match (os, arch) {
        ("windows", "x64") => (Some("omp-windows-x64.exe"), Some("omp.exe")),
        ("windows", "arm64") => (Some("omp-windows-arm64.exe"), Some("omp.exe")),
        ("macos", "x64") => (Some("omp-darwin-x64"), Some("omp")),
        ("macos", "arm64") => (Some("omp-darwin-arm64"), Some("omp")),
        ("linux", "x64") => (Some("omp-linux-x64"), Some("omp")),
        ("linux", "arm64") => (Some("omp-linux-arm64"), Some("omp")),
        _ => (None, None),
    };

    let install_path = binary_name
        .and_then(|bin| install_dir.map(|dir| dir.join(bin)))
        .map(|p| p.to_string_lossy().into_owned());

    let (supported, unsupported_reason) = match (asset_name, &install_path) {
        (Some(_), Some(_)) => (true, None),
        (None, _) => (
            false,
            Some(format!(
                "No prebuilt OMP CLI release is available for {os_label} ({arch_label})."
            )),
        ),
        (Some(_), None) => (
            false,
            Some(format!(
                "Could not determine a default install folder for {os_label}."
            )),
        ),
    };

    OmpCliPlatform {
        os,
        arch,
        raw_os: raw_os.to_owned(),
        raw_arch: raw_arch.to_owned(),
        os_label,
        arch_label,
        supported,
        asset_name: asset_name.map(str::to_owned),
        install_path,
        unsupported_reason,
    }
}

fn default_install_dir(raw_os: &str) -> Option<PathBuf> {
    match raw_os {
        "windows" => std::env::var_os("LOCALAPPDATA")
            .filter(|v| !v.is_empty())
            .map(|d| PathBuf::from(d).join("omp")),
        "macos" | "linux" => std::env::var_os("HOME")
            .filter(|v| !v.is_empty())
            .map(|h| PathBuf::from(h).join(".local").join("bin")),
        _ => None,
    }
}

pub fn detect_platform() -> OmpCliPlatform {
    let raw_os = std::env::consts::OS;
    let raw_arch = std::env::consts::ARCH;
    let dir = default_install_dir(raw_os);
    platform_for(raw_os, raw_arch, dir.as_deref())
}

/// Detects the current operating system, CPU architecture, release asset name, and install path.
#[tauri::command]
pub async fn omp_cli_platform() -> OmpCliPlatform {
    detect_platform()
}

/// Downloads, SHA-256-verifies, and installs the latest stable OMP CLI binary for this OS/architecture.
/// Progress is emitted on `omp-cli://download`.
#[tauri::command]
pub async fn omp_cli_download(
    app: AppHandle,
    state: State<'_, OmpCliState>,
) -> Result<OmpCliInstallResult, String> {
    if state
        .downloading
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("An OMP CLI download is already in progress.".to_owned());
    }
    let app_for_task = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || download_and_install(&app_for_task))
        .await
        .map_err(|e| format!("Download task failed: {e}"))?;
    state.downloading.store(false, Ordering::SeqCst);
    if let Err(err) = &result {
        emit_progress(
            &app,
            DownloadProgress {
                phase: "error",
                received: 0,
                total: 0,
                version: None,
                error: Some(err),
            },
        );
    }
    result
}

/// Runs `<omp> --version` (bounded to 15 s) to confirm the installed OMP CLI executes and communicates.
#[tauri::command]
pub async fn omp_cli_verify(path: Option<String>) -> OmpCliVerifyResult {
    tauri::async_runtime::spawn_blocking(move || {
        let target = match path.filter(|s| !s.trim().is_empty()) {
            Some(p) => PathBuf::from(p),
            None => match detect_platform().install_path {
                Some(p) => PathBuf::from(p),
                None => {
                    return OmpCliVerifyResult {
                        ok: false,
                        path: String::new(),
                        version: None,
                        output: String::new(),
                        error: Some(
                            "Could not determine the OMP CLI install path for this OS.".to_owned(),
                        ),
                    };
                }
            },
        };
        verify_binary(&target)
    })
    .await
    .unwrap_or_else(|e| OmpCliVerifyResult {
        ok: false,
        path: String::new(),
        version: None,
        output: String::new(),
        error: Some(format!("Verification task failed: {e}")),
    })
}

fn http_agent(follow_redirects: bool) -> ureq::Agent {
    use ureq::tls::{RootCerts, TlsConfig, TlsProvider};
    let mut cfg = ureq::Agent::config_builder()
        .tls_config(
            TlsConfig::builder()
                .provider(TlsProvider::NativeTls)
                .root_certs(RootCerts::PlatformVerifier)
                .build(),
        )
        .timeout_resolve(Some(Duration::from_secs(15)))
        .timeout_connect(Some(Duration::from_secs(15)))
        .timeout_send_request(Some(Duration::from_secs(15)))
        .timeout_recv_response(Some(Duration::from_secs(30)))
        .timeout_per_read(Some(Duration::from_secs(30)))
        .timeout_recv_body(None)
        .timeout_global(None);
    if !follow_redirects {
        cfg = cfg.max_redirects(0).http_status_as_error(false);
    }
    cfg.build().new_agent()
}

fn download_and_install(app: &AppHandle) -> Result<OmpCliInstallResult, String> {
    let platform = detect_platform();
    if !platform.supported {
        return Err(platform
            .unsupported_reason
            .unwrap_or_else(|| "This operating system or architecture is not supported.".to_owned()));
    }
    let asset_name = platform
        .asset_name
        .ok_or_else(|| "No release asset name for this platform.".to_owned())?;
    let install_path = PathBuf::from(
        platform
            .install_path
            .ok_or_else(|| "No install path for this platform.".to_owned())?,
    );

    emit_progress(
        app,
        DownloadProgress {
            phase: "resolving",
            received: 0,
            total: 0,
            version: None,
            error: None,
        },
    );

    let tag = resolve_latest_stable_tag()?;
    let version = tag.strip_prefix('v').unwrap_or(&tag).to_owned();
    let release_base = format!("https://github.com/{REPO}/releases/download/{tag}");
    let checksums_url = format!("{release_base}/SHA256SUMS.txt");
    let asset_url = format!("{release_base}/{asset_name}");

    let agent = http_agent(true);
    let checksum_text = fetch_text(&agent, &checksums_url)?;
    let expected_sha256 = parse_sha256_for_asset(&checksum_text, &asset_name)?;

    let parent = install_path
        .parent()
        .ok_or_else(|| format!("Invalid install path: {}", install_path.display()))?;
    fs::create_dir_all(parent)
        .map_err(|e| format!("Could not create install folder {}: {e}", parent.display()))?;

    let part_path = parent.join(format!(".omp-download-{}.part", std::process::id()));
    let fetch_result = fetch_verified_binary(
        &agent,
        &asset_url,
        &part_path,
        &expected_sha256,
        &version,
        app,
    );
    if let Err(err) = fetch_result {
        let _ = fs::remove_file(&part_path);
        return Err(err);
    }

    emit_progress(
        app,
        DownloadProgress {
            phase: "install",
            received: 1,
            total: 1,
            version: Some(&version),
            error: None,
        },
    );

    if let Err(err) = install_atomic(&part_path, &install_path) {
        let _ = fs::remove_file(&part_path);
        return Err(err);
    }

    emit_progress(
        app,
        DownloadProgress {
            phase: "done",
            received: 1,
            total: 1,
            version: Some(&version),
            error: None,
        },
    );

    Ok(OmpCliInstallResult {
        version,
        install_path: install_path.to_string_lossy().into_owned(),
        asset_name,
        sha256: expected_sha256,
    })
}

fn resolve_latest_stable_tag() -> Result<String, String> {
    let agent = http_agent(false);
    let response = agent
        .get(LATEST_RELEASE_URL)
        .header("User-Agent", "omp-desktop")
        .call()
        .map_err(|e| format!("Could not reach GitHub releases ({LATEST_RELEASE_URL}): {e}"))?;
    let status = response.status().as_u16();
    if let Some(location) = response
        .headers()
        .get("location")
        .and_then(|v| v.to_str().ok())
    {
        return parse_release_tag_from_url(location);
    }
    Err(format!(
        "GitHub releases returned HTTP {status} without a redirect location ({LATEST_RELEASE_URL})."
    ))
}

/// Extracts `vX.Y.Z` from a GitHub release redirect URL (e.g. `https://github.com/can1357/oh-my-pi/releases/tag/v19.4.5`).
pub fn parse_release_tag_from_url(url: &str) -> Result<String, String> {
    let trimmed = url.trim().trim_end_matches('/');
    let tag = trimmed
        .rsplit_once("/releases/tag/")
        .map(|(_, t)| t)
        .unwrap_or("");
    if is_valid_stable_tag(tag) {
        Ok(tag.to_owned())
    } else {
        Err(format!(
            "Could not parse a stable OMP release tag from redirect URL '{url}'."
        ))
    }
}

fn is_valid_stable_tag(tag: &str) -> bool {
    let Some(rest) = tag.strip_prefix('v') else {
        return false;
    };
    let mut parts = rest.split('.');
    let Some(a) = parts.next() else { return false };
    let Some(b) = parts.next() else { return false };
    let Some(c) = parts.next() else { return false };
    parts.next().is_none()
        && [a, b, c]
            .iter()
            .all(|p| !p.is_empty() && p.bytes().all(|ch| ch.is_ascii_digit()))
}

fn fetch_text(agent: &ureq::Agent, url: &str) -> Result<String, String> {
    let response = agent
        .get(url)
        .header("User-Agent", "omp-desktop")
        .call()
        .map_err(|e| format!("Failed to fetch {url}: {e}"))?;
    response
        .into_body()
        .read_to_string()
        .map_err(|e| format!("Failed to read response from {url}: {e}"))
}

/// Finds the 64-hex SHA-256 digest for `asset_name` in a `SHA256SUMS.txt` manifest.
pub fn parse_sha256_for_asset(manifest: &str, asset_name: &str) -> Result<String, String> {
    for line in manifest.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(hash) = parts.next() else {
            continue;
        };
        let Some(raw_name) = parts.next() else {
            continue;
        };
        let name = raw_name.strip_prefix('*').unwrap_or(raw_name);
        if name == asset_name && parts.next().is_none() {
            if hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Ok(hash.to_ascii_lowercase());
            }
            return Err(format!(
                "SHA256SUMS.txt has a malformed digest for {asset_name}."
            ));
        }
    }
    Err(format!(
        "SHA256SUMS.txt does not contain an entry for {asset_name}."
    ))
}

fn fetch_verified_binary(
    agent: &ureq::Agent,
    url: &str,
    dest: &Path,
    expected_sha256: &str,
    version: &str,
    app: &AppHandle,
) -> Result<(), String> {
    let response = agent
        .get(url)
        .header("User-Agent", "omp-desktop")
        .call()
        .map_err(|e| format!("Download failed ({url}): {e}"))?;

    let content_length = response
        .headers()
        .get("content-length")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);

    emit_progress(
        app,
        DownloadProgress {
            phase: "download",
            received: 0,
            total: content_length,
            version: Some(version),
            error: None,
        },
    );

    let mut body = response.into_body().into_reader();
    let mut file =
        File::create(dest).map_err(|e| format!("Could not write {}: {e}", dest.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 256 * 1024];
    let mut received = 0u64;
    let mut last_emitted = 0u64;

    loop {
        let n = match body.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(format!("Download failed ({url}): {e}")),
        };
        received += n as u64;
        if received > MAX_BINARY_BYTES {
            return Err(format!(
                "Download aborted ({url}): response exceeded maximum allowed size."
            ));
        }
        hasher.update(&buf[..n]);
        file.write_all(&buf[..n])
            .map_err(|e| format!("Could not write {}: {e}", dest.display()))?;
        if received >= last_emitted + PROGRESS_STEP_BYTES
            || (content_length > 0 && received == content_length)
        {
            last_emitted = received;
            emit_progress(
                app,
                DownloadProgress {
                    phase: "download",
                    received,
                    total: content_length,
                    version: Some(version),
                    error: None,
                },
            );
        }
    }

    if received == 0 {
        return Err(format!("Download failed ({url}): received an empty file."));
    }

    file.sync_all()
        .map_err(|e| format!("Could not flush {}: {e}", dest.display()))?;
    drop(file);

    emit_progress(
        app,
        DownloadProgress {
            phase: "verify",
            received,
            total: if content_length > 0 {
                content_length
            } else {
                received
            },
            version: Some(version),
            error: None,
        },
    );

    let actual_sha256 = hex_lower(&hasher.finalize());
    if actual_sha256 != expected_sha256 {
        return Err(format!(
            "SHA-256 checksum mismatch for {url}.\nExpected: {expected_sha256}\nActual:   {actual_sha256}"
        ));
    }
    Ok(())
}

fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

pub fn install_atomic(part_path: &Path, target_path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let perms = fs::Permissions::from_mode(0o755);
        fs::set_permissions(part_path, perms)
            .map_err(|e| format!("Could not set executable permissions: {e}"))?;
    }

    if target_path.exists() {
        let backup = target_path.with_extension(format!("bak.{}", std::process::id()));
        let _ = fs::remove_file(&backup);
        fs::rename(target_path, &backup).map_err(|e| {
            format!(
                "Could not replace existing file {}: {e}",
                target_path.display()
            )
        })?;
        if let Err(err) = fs::rename(part_path, target_path) {
            let _ = fs::rename(&backup, target_path);
            return Err(format!(
                "Could not move downloaded binary into {}: {err}",
                target_path.display()
            ));
        }
        let _ = fs::remove_file(&backup);
    } else {
        fs::rename(part_path, target_path).map_err(|e| {
            format!(
                "Could not move downloaded binary into {}: {e}",
                target_path.display()
            )
        })?;
    }
    Ok(())
}

/// Parses `omp --version` stdout (expected `omp/<version>`).
pub fn parse_omp_version_output(stdout: &str) -> Option<String> {
    let line = stdout.lines().next()?.trim();
    let version = line.strip_prefix("omp/")?.trim();
    if version.is_empty() {
        None
    } else {
        Some(version.to_owned())
    }
}

pub fn verify_binary(target: &Path) -> OmpCliVerifyResult {
    let path_str = target.to_string_lossy().into_owned();
    if !target.is_file() {
        return OmpCliVerifyResult {
            ok: false,
            path: path_str.clone(),
            version: None,
            output: String::new(),
            error: Some(format!("OMP CLI binary was not found at {path_str}.")),
        };
    }

    let mut cmd = Command::new(target);
    cmd.arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(crate::panes::process::CREATE_NO_WINDOW);
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return OmpCliVerifyResult {
                ok: false,
                path: path_str,
                version: None,
                output: String::new(),
                error: Some(format!("Could not execute OMP CLI: {e}")),
            };
        }
    };

    let deadline = Instant::now() + VERIFY_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return OmpCliVerifyResult {
                        ok: false,
                        path: path_str,
                        version: None,
                        output: String::new(),
                        error: Some(format!(
                            "OMP CLI communication check timed out after {} s.",
                            VERIFY_TIMEOUT.as_secs()
                        )),
                    };
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(e) => {
                let _ = child.kill();
                return OmpCliVerifyResult {
                    ok: false,
                    path: path_str,
                    version: None,
                    output: String::new(),
                    error: Some(format!("Failed waiting for OMP CLI: {e}")),
                };
            }
        }
    }

    let output = match child.wait_with_output() {
        Ok(o) => o,
        Err(e) => {
            return OmpCliVerifyResult {
                ok: false,
                path: path_str,
                version: None,
                output: String::new(),
                error: Some(format!("Could not read OMP CLI output: {e}")),
            };
        }
    };

    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
    let combined = match (stdout.is_empty(), stderr.is_empty()) {
        (false, false) => format!("{stdout}\n{stderr}"),
        (false, true) => stdout.clone(),
        (true, false) => stderr.clone(),
        (true, true) => String::new(),
    };

    if !output.status.success() {
        return OmpCliVerifyResult {
            ok: false,
            path: path_str,
            version: None,
            output: combined,
            error: Some(format!(
                "OMP CLI exited with status {} during communication check.",
                output
                    .status
                    .code()
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| "unknown".to_owned())
            )),
        };
    }

    match parse_omp_version_output(&stdout) {
        Some(version) => OmpCliVerifyResult {
            ok: true,
            path: path_str,
            version: Some(version),
            output: combined,
            error: None,
        },
        None => OmpCliVerifyResult {
            ok: false,
            path: path_str,
            version: None,
            output: combined,
            error: Some(format!(
                "OMP CLI returned an unexpected version response: '{stdout}'."
            )),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn platform_mapping_covers_supported_and_unsupported_targets() {
        let win = platform_for("windows", "x86_64", Some(Path::new(r"C:\Users\u\AppData\Local\omp")));
        assert!(win.supported);
        assert_eq!(win.os, "windows");
        assert_eq!(win.arch, "x64");
        assert_eq!(win.os_label, "Windows");
        assert_eq!(win.arch_label, "x64");
        assert_eq!(win.asset_name.as_deref(), Some("omp-windows-x64.exe"));
        assert!(win.install_path.as_deref().unwrap().ends_with("omp.exe"));

        let win_arm = platform_for("windows", "aarch64", Some(Path::new(r"C:\omp")));
        assert!(win_arm.supported);
        assert_eq!(win_arm.asset_name.as_deref(), Some("omp-windows-arm64.exe"));

        let mac = platform_for("macos", "aarch64", Some(Path::new("/Users/u/.local/bin")));
        assert!(mac.supported);
        assert_eq!(mac.os, "macos");
        assert_eq!(mac.arch, "arm64");
        assert_eq!(mac.asset_name.as_deref(), Some("omp-darwin-arm64"));
        assert!(mac.install_path.as_deref().unwrap().ends_with("omp"));

        let linux = platform_for("linux", "x86_64", Some(Path::new("/home/u/.local/bin")));
        assert!(linux.supported);
        assert_eq!(linux.asset_name.as_deref(), Some("omp-linux-x64"));

        let unsupported = platform_for("freebsd", "riscv64", Some(Path::new("/tmp")));
        assert!(!unsupported.supported);
        assert_eq!(unsupported.os, "unsupported");
        assert_eq!(unsupported.arch, "unsupported");
        assert!(unsupported.unsupported_reason.is_some());

        let no_dir = platform_for("windows", "x86_64", None);
        assert!(!no_dir.supported);
        assert!(no_dir.unsupported_reason.is_some());
    }

    #[test]
    fn parses_release_tag_from_redirect_url() {
        assert_eq!(
            parse_release_tag_from_url("https://github.com/can1357/oh-my-pi/releases/tag/v19.4.5")
                .unwrap(),
            "v19.4.5"
        );
        assert_eq!(
            parse_release_tag_from_url("/can1357/oh-my-pi/releases/tag/v1.2.3/").unwrap(),
            "v1.2.3"
        );
        assert!(parse_release_tag_from_url("https://github.com/can1357/oh-my-pi/releases").is_err());
        assert!(
            parse_release_tag_from_url(
                "https://github.com/can1357/oh-my-pi/releases/tag/v19.4.5-beta.1"
            )
            .is_err()
        );
    }

    #[test]
    fn parses_sha256_manifest_entries() {
        let manifest = "\
e9f3ffe032e6c22234c207c7b840ba8502aec94ad81625f130dd6dad30d9700a  omp-windows-x64.exe\n\
4b3d1e655a218a5463fcb8f3edefb4a68b3373caac4882bae3798fce4503ac6d *omp-darwin-arm64\n";
        assert_eq!(
            parse_sha256_for_asset(manifest, "omp-windows-x64.exe").unwrap(),
            "e9f3ffe032e6c22234c207c7b840ba8502aec94ad81625f130dd6dad30d9700a"
        );
        assert_eq!(
            parse_sha256_for_asset(manifest, "omp-darwin-arm64").unwrap(),
            "4b3d1e655a218a5463fcb8f3edefb4a68b3373caac4882bae3798fce4503ac6d"
        );
        assert!(parse_sha256_for_asset(manifest, "omp-linux-x64").is_err());
        assert!(parse_sha256_for_asset("notahash  omp-linux-x64", "omp-linux-x64").is_err());
    }

    #[test]
    fn parses_omp_version_output() {
        assert_eq!(
            parse_omp_version_output("omp/19.4.5\n").as_deref(),
            Some("19.4.5")
        );
        assert_eq!(parse_omp_version_output("omp/19.4.5").as_deref(), Some("19.4.5"));
        assert_eq!(parse_omp_version_output(""), None);
        assert_eq!(parse_omp_version_output("omp/"), None);
        assert_eq!(parse_omp_version_output("other/1.0.0"), None);
    }

    #[test]
    fn atomic_install_places_and_replaces_file_in_temp_dir() {
        let dir = std::env::temp_dir().join(format!(
            "omp-cli-install-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let target = dir.join("omp.exe");
        let part1 = dir.join(".part1");
        fs::write(&part1, b"first").unwrap();
        install_atomic(&part1, &target).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"first");
        assert!(!part1.exists());

        let part2 = dir.join(".part2");
        fs::write(&part2, b"second").unwrap();
        install_atomic(&part2, &target).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"second");
        assert!(!part2.exists());

        let _ = fs::remove_dir_all(&dir);
    }
}
