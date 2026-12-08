//! Prebuilt release updater (GitHub Releases `latest-main`): checks `release-manifest.json`,
//! downloads only the required verified assets (WebOnly `.tar.bz2`, GuiOnly exe, or Full swap
//! payload), and writes the standard `<dataDir>\updates\stage\` for the existing applier or
//! in-place `WebOnly` activation.
//!
//! Authentication order for private or public repos:
//! 1. `OMP_DESKTOP_GITHUB_TOKEN` / `GITHUB_TOKEN` (HTTPS via `ureq` + GitHub Releases API);
//! 2. `gh` CLI (`gh release download`) — handles private repos using existing `gh auth login`;
//! 3. Unauthenticated HTTPS (`https://github.com/<repo>/releases/download/latest-main/<asset>`)
//!    for public repos and external users with no dev tools.

use std::{
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::updates::{UpdateCommit, UpdateMode};

pub const DEFAULT_RELEASE_REPO: &str = "JohnnyBoy2001/omp-desktop";
pub const RELEASE_TAG: &str = "latest-main";
const RELEASE_MANIFEST_NAME: &str = "release-manifest.json";
const RELEASE_MANIFEST_SIG_NAME: &str = "release-manifest.json.sig";
const REPO_ENV: &str = "OMP_DESKTOP_UPDATE_REPO";
const SOURCE_ENV: &str = "OMP_DESKTOP_UPDATE_SOURCE";
const TOKEN_ENV: &str = "OMP_DESKTOP_GITHUB_TOKEN";
const GH_TOKEN_ENV: &str = "GITHUB_TOKEN";
const PUBKEY_ENV: &str = "OMP_DESKTOP_RELEASE_PUBKEY";
/// Optional 64-hex Ed25519 public key embedded at build time (set via GitHub Actions Variable
/// `OMP_DESKTOP_RELEASE_PUBKEY`). When present, every `release-manifest.json` must pass Ed25519
/// signature verification against `release-manifest.json.sig`.
const EMBEDDED_RELEASE_PUBKEY: Option<&str> = option_env!("OMP_DESKTOP_RELEASE_PUBKEY");
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const READ_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpdateSource {
    Auto,
    Release,
    Git,
}

pub fn configured_source(checkout_override: bool) -> UpdateSource {
    if let Ok(val) = std::env::var(SOURCE_ENV) {
        match val.trim().to_ascii_lowercase().as_str() {
            "git" => return UpdateSource::Git,
            "release" => return UpdateSource::Release,
            _ => {}
        }
    }
    if checkout_override {
        return UpdateSource::Git;
    }
    UpdateSource::Auto
}

pub fn release_repo() -> String {
    std::env::var(REPO_ENV)
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty() && s.contains('/'))
        .unwrap_or_else(|| DEFAULT_RELEASE_REPO.to_owned())
}

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseAsset {
    pub name: String,
    pub size: u64,
    pub sha256: String,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ReleasePayloadItem {
    pub dest: String,
    pub asset_name: String,
    pub size: u64,
    pub sha256: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ReleaseAssets {
    pub web: Option<ReleaseAsset>,
    pub gui_exe: Option<ReleaseAsset>,
    pub host_exe: Option<ReleaseAsset>,
    pub payload: Vec<ReleasePayloadItem>,
    pub installer: Option<ReleaseAsset>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseNoteItem {
    pub title: String,
    #[serde(default)]
    pub detail: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseNote {
    pub version: String,
    #[serde(default)]
    pub date: Option<String>,
    #[serde(default)]
    pub commit: Option<String>,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub features: Vec<ReleaseNoteItem>,
    #[serde(default)]
    pub changes: Vec<ReleaseNoteItem>,
    #[serde(default)]
    pub fixes: Vec<ReleaseNoteItem>,
}

#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseNotesFile {
    pub schema_version: u32,
    #[serde(default)]
    pub releases: Vec<ReleaseNote>,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseManifest {
    pub version: u32,
    pub commit: String,
    #[serde(default)]
    pub app_version: Option<String>,
    #[serde(default)]
    pub published_at: Option<String>,
    #[serde(default)]
    pub build_kind: Option<String>,
    #[serde(default)]
    pub min_gui_commit: Option<String>,
    #[serde(default)]
    pub min_host_commit: Option<String>,
    #[serde(default)]
    pub commits: Vec<ReleaseCommit>,
    #[serde(default)]
    pub releases: Vec<ReleaseNote>,
    #[serde(default)]
    pub assets: ReleaseAssets,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseCommit {
    pub sha: String,
    pub subject: String,
}

fn valid_hex(s: &str, len: usize) -> Option<String> {
    let s = s.trim();
    (s.len() == len && s.bytes().all(|b| b.is_ascii_hexdigit())).then(|| s.to_ascii_lowercase())
}

fn decode_hex<const N: usize>(s: &str) -> Option<[u8; N]> {
    let s = s.trim();
    if s.len() != N * 2 {
        return None;
    }
    let mut out = [0u8; N];
    for (i, chunk) in s.as_bytes().chunks_exact(2).enumerate() {
        let hi = (chunk[0] as char).to_digit(16)?;
        let lo = (chunk[1] as char).to_digit(16)?;
        out[i] = u8::try_from((hi << 4) | lo).ok()?;
    }
    Some(out)
}

/// Active Ed25519 public key (64 hex): runtime `OMP_DESKTOP_RELEASE_PUBKEY` override, else the
/// key embedded at build time. `None` when unsigned mode is used before a keypair is configured.
pub fn configured_pubkey() -> Option<String> {
    if let Ok(v) = std::env::var(PUBKEY_ENV) {
        let trimmed = v.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_owned());
        }
    }
    EMBEDDED_RELEASE_PUBKEY
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

/// Verifies an Ed25519 signature (128 hex) over the raw bytes of `release-manifest.json` against
/// a 64-hex raw Ed25519 public key.
pub fn verify_manifest_signature(
    manifest_bytes: &[u8],
    sig_hex: &str,
    pubkey_hex: &str,
) -> Result<(), String> {
    let pubkey = decode_hex::<32>(pubkey_hex)
        .ok_or_else(|| "invalid Ed25519 release public key (expected 64 hex chars)".to_owned())?;
    let sig = decode_hex::<64>(sig_hex)
        .ok_or_else(|| "invalid release-manifest.json.sig (expected 128 hex chars)".to_owned())?;
    ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, &pubkey)
        .verify(manifest_bytes, &sig)
        .map_err(|_| "release-manifest.json Ed25519 signature verification failed".to_owned())
}

pub fn parse_manifest(text: &str) -> Result<ReleaseManifest, String> {
    let m: ReleaseManifest = serde_json::from_str(text.trim_start_matches('\u{feff}'))
        .map_err(|e| format!("parse {RELEASE_MANIFEST_NAME}: {e}"))?;
    if m.version != 1 {
        return Err(format!("unsupported release manifest version {}", m.version));
    }
    if valid_hex(&m.commit, 40).is_none() {
        return Err(format!("invalid release commit {:?}", m.commit));
    }
    Ok(m)
}

pub fn parse_release_notes(text: &str) -> Result<ReleaseNotesFile, String> {
    let clean = text.trim_start_matches('\u{feff}');
    let file: ReleaseNotesFile =
        serde_json::from_str(clean).map_err(|e| format!("invalid release-notes.json: {e}"))?;
    if file.schema_version != 1 {
        return Err(format!(
            "unsupported release-notes.json schemaVersion {}",
            file.schema_version
        ));
    }
    Ok(file)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReleasePlan {
    pub mode: UpdateMode,
    pub via: Option<String>,
}

/// Decides `WebOnly`, `GuiOnly`, or `Full` (`swap` / `installer`) from a release manifest and the
/// installed host + GUI binary commits.
pub fn plan_mode(
    manifest: &ReleaseManifest,
    host_commit: Option<&str>,
    gui_bin_commit: Option<&str>,
) -> Result<ReleasePlan, String> {
    let host_ok = host_commit
        .and_then(|c| valid_hex(c, 40))
        .zip(manifest.min_host_commit.as_deref().and_then(|c| valid_hex(c, 40)))
        .is_some_and(|(a, b)| a == b);
    let gui_ok = gui_bin_commit
        .and_then(|c| valid_hex(c, 40))
        .zip(manifest.min_gui_commit.as_deref().and_then(|c| valid_hex(c, 40)))
        .is_some_and(|(a, b)| a == b);

    if host_ok && gui_ok && manifest.assets.web.is_some() {
        return Ok(ReleasePlan {
            mode: UpdateMode::WebOnly,
            via: None,
        });
    }
    if host_ok && manifest.assets.gui_exe.is_some() {
        return Ok(ReleasePlan {
            mode: UpdateMode::GuiOnly,
            via: None,
        });
    }
    if manifest.assets.host_exe.is_some() && !manifest.assets.payload.is_empty() {
        return Ok(ReleasePlan {
            mode: UpdateMode::Full,
            via: Some("swap".into()),
        });
    }
    if manifest.assets.host_exe.is_some() && manifest.assets.installer.is_some() {
        return Ok(ReleasePlan {
            mode: UpdateMode::Full,
            via: Some("installer".into()),
        });
    }
    Err("release manifest lacks assets required for this install".into())
}

pub fn to_update_commits(manifest: &ReleaseManifest, installed: Option<&str>) -> Vec<UpdateCommit> {
    let installed = installed.and_then(|c| valid_hex(c, 40));
    let mut out = Vec::new();
    for c in &manifest.commits {
        let Some(sha) = valid_hex(&c.sha, 40) else {
            continue;
        };
        if installed.as_deref() == Some(sha.as_str()) {
            break;
        }
        out.push(UpdateCommit {
            sha,
            subject: c.subject.clone(),
        });
    }
    out
}

fn github_token() -> Option<String> {
    std::env::var(TOKEN_ENV)
        .ok()
        .or_else(|| std::env::var(GH_TOKEN_ENV).ok())
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
}

fn http_agent() -> ureq::Agent {
    use ureq::tls::{RootCerts, TlsConfig, TlsProvider};
    let config = ureq::Agent::config_builder()
        .tls_config(
            TlsConfig::builder()
                .provider(TlsProvider::NativeTls)
                .root_certs(RootCerts::PlatformVerifier)
                .build(),
        )
        .timeout_connect(Some(CONNECT_TIMEOUT))
        .timeout_recv_response(Some(READ_TIMEOUT))
        .timeout_per_read(Some(READ_TIMEOUT))
        .timeout_recv_body(None)
        .build();
    config.into()
}

fn download_via_gh(repo: &str, asset_name: &str, dest: &Path) -> Result<(), String> {
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("create {}: {e}", parent.display()))?;
    }
    let mut cmd = Command::new("gh");
    cmd.args([
        "release",
        "download",
        RELEASE_TAG,
        "--repo",
        repo,
        "--pattern",
        asset_name,
        "--output",
    ])
    .arg(dest)
    .arg("--clobber");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(crate::panes::process::CREATE_NO_WINDOW);
    }
    let out = cmd
        .output()
        .map_err(|e| format!("run gh release download: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(format!(
            "gh release download {asset_name} failed: {}",
            stderr.trim()
        ));
    }
    Ok(())
}

#[derive(Deserialize)]
struct GhReleaseApi {
    assets: Vec<GhAssetApi>,
}

#[derive(Deserialize)]
struct GhAssetApi {
    name: String,
    url: String,
}

fn download_via_api_token(
    repo: &str,
    token: &str,
    asset_name: &str,
    dest: &Path,
) -> Result<(), String> {
    let agent = http_agent();
    let api_url = format!("https://api.github.com/repos/{repo}/releases/tags/{RELEASE_TAG}");
    let mut resp = agent
        .get(&api_url)
        .header("Authorization", &format!("Bearer {token}"))
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", "omp-desktop")
        .call()
        .map_err(|e| format!("GET {api_url}: {e}"))?;
    let body = resp
        .body_mut()
        .read_to_string()
        .map_err(|e| format!("read release api body: {e}"))?;
    let rel: GhReleaseApi =
        serde_json::from_str(&body).map_err(|e| format!("parse release api json: {e}"))?;
    let asset = rel
        .assets
        .into_iter()
        .find(|a| a.name == asset_name)
        .ok_or_else(|| format!("asset {asset_name} not found in release {RELEASE_TAG}"))?;

    let mut dl = agent
        .get(&asset.url)
        .header("Authorization", &format!("Bearer {token}"))
        .header("Accept", "application/octet-stream")
        .header("User-Agent", "omp-desktop")
        .call()
        .map_err(|e| format!("download {asset_name}: {e}"))?;
    write_reader_to_file(dl.body_mut().as_reader(), dest)
}

fn download_public_https(repo: &str, asset_name: &str, dest: &Path) -> Result<(), String> {
    let agent = http_agent();
    let url = format!("https://github.com/{repo}/releases/download/{RELEASE_TAG}/{asset_name}");
    let mut resp = agent
        .get(&url)
        .header("User-Agent", "omp-desktop")
        .call()
        .map_err(|e| format!("GET {url}: {e}"))?;
    write_reader_to_file(resp.body_mut().as_reader(), dest)
}

fn write_reader_to_file(mut reader: impl Read, dest: &Path) -> Result<(), String> {
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("create {}: {e}", parent.display()))?;
    }
    let mut out = File::create(dest).map_err(|e| format!("create {}: {e}", dest.display()))?;
    io::copy(&mut reader, &mut out).map_err(|e| format!("write {}: {e}", dest.display()))?;
    out.flush().map_err(|e| format!("flush {}: {e}", dest.display()))?;
    Ok(())
}

/// Downloads `asset_name` from `latest-main` into `dest`, preferring token API → `gh` CLI → public HTTPS.
pub fn download_asset(repo: &str, asset_name: &str, dest: &Path) -> Result<(), String> {
    let mut token_err = None;
    if let Some(token) = github_token() {
        match download_via_api_token(repo, &token, asset_name, dest) {
            Ok(()) => return Ok(()),
            Err(err) => token_err = Some(err),
        }
    }
    match download_via_gh(repo, asset_name, dest) {
        Ok(()) => Ok(()),
        Err(gh_err) => download_public_https(repo, asset_name, dest).map_err(|https_err| {
            if let Some(tok_err) = token_err {
                format!("token api failed: {tok_err}; {gh_err}; public fallback failed: {https_err}")
            } else {
                format!("{gh_err}; public fallback failed: {https_err}")
            }
        }),
    }
}

pub fn fetch_manifest(repo: &str) -> Result<ReleaseManifest, String> {
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    let tmp = std::env::temp_dir().join(format!(
        "omp-release-manifest-{}-{nonce}.json",
        std::process::id()
    ));
    let sig_tmp = std::env::temp_dir().join(format!(
        "omp-release-manifest-{}-{nonce}.json.sig",
        std::process::id()
    ));
    let res = download_asset(repo, RELEASE_MANIFEST_NAME, &tmp).and_then(|()| {
        let bytes = fs::read(&tmp)
            .map_err(|e| format!("read downloaded manifest: {e}"))?;
        if let Some(pubkey) = configured_pubkey() {
            download_asset(repo, RELEASE_MANIFEST_SIG_NAME, &sig_tmp).map_err(|e| {
                format!("signed release required but {RELEASE_MANIFEST_SIG_NAME} could not be downloaded: {e}")
            })?;
            let sig_hex = fs::read_to_string(&sig_tmp)
                .map_err(|e| format!("read {RELEASE_MANIFEST_SIG_NAME}: {e}"))?;
            verify_manifest_signature(&bytes, &sig_hex, &pubkey)?;
        }
        let text = String::from_utf8(bytes)
            .map_err(|e| format!("manifest is not UTF-8: {e}"))?;
        parse_manifest(&text)
    });
    let _ = fs::remove_file(&tmp);
    let _ = fs::remove_file(&sig_tmp);
    res
}

pub fn verify_file(path: &Path, expected_size: u64, expected_sha256: &str) -> Result<(), String> {
    let mut file = File::open(path).map_err(|e| format!("open {}: {e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    let mut total: u64 = 0;
    loop {
        let n = file.read(&mut buf).map_err(|e| format!("read {}: {e}", path.display()))?;
        if n == 0 {
            break;
        }
        total += n as u64;
        hasher.update(&buf[..n]);
    }
    if total != expected_size {
        return Err(format!(
            "{}: size mismatch (expected {expected_size}, got {total})",
            path.display()
        ));
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    if !hex.eq_ignore_ascii_case(expected_sha256) {
        return Err(format!("{}: sha256 mismatch", path.display()));
    }
    Ok(())
}

pub fn file_sha256(path: &Path) -> Result<String, String> {
    let mut file = File::open(path).map_err(|e| format!("open {}: {e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|e| format!("read {}: {e}", path.display()))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    Ok(hex)
}

pub fn install_dir_for_current_exe() -> PathBuf {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf))
        .unwrap_or_else(|| {
            std::env::var_os("LOCALAPPDATA")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("."))
                .join("OMP Desktop")
        })
}

/// Runs `<exe> --version` once with a 10 s timeout to warm Defender's first-run cache before apply.
pub fn warm_exe(exe: &Path) {
    let mut cmd = Command::new(exe);
    cmd.arg("--version");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(crate::panes::process::CREATE_NO_WINDOW);
    }
    if let Ok(mut child) = cmd.spawn() {
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while std::time::Instant::now() < deadline {
            if let Ok(Some(_)) = child.try_wait() {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let _ = child.kill();
        let _ = child.wait();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_manifest() -> ReleaseManifest {
        ReleaseManifest {
            version: 1,
            commit: "3".repeat(40),
            app_version: Some("0.2".into()),
            published_at: Some("2026-12-05T00:00:00Z".into()),
            build_kind: Some("web".into()),
            min_gui_commit: Some("2".repeat(40)),
            min_host_commit: Some("1".repeat(40)),
            commits: vec![
                ReleaseCommit { sha: "3".repeat(40), subject: "feat: ui polish".into() },
                ReleaseCommit { sha: "2".repeat(40), subject: "feat: rust cmd".into() },
            ],
            releases: vec![],
            assets: ReleaseAssets {
                web: Some(ReleaseAsset {
                    name: "omp-desktop-web.tar.bz2".into(),
                    size: 1024,
                    sha256: "a".repeat(64),
                }),
                gui_exe: Some(ReleaseAsset {
                    name: "omp-desktop-x64.exe".into(),
                    size: 4096,
                    sha256: "b".repeat(64),
                }),
                host_exe: Some(ReleaseAsset {
                    name: "omp-desktop-host-x64.exe".into(),
                    size: 2048,
                    sha256: "c".repeat(64),
                }),
                payload: vec![ReleasePayloadItem {
                    dest: "omp-desktop.exe".into(),
                    asset_name: "omp-desktop-x64.exe".into(),
                    size: 4096,
                    sha256: "b".repeat(64),
                }],
                installer: None,
            },
        }
    }

    #[test]
    fn plans_web_only_gui_only_and_full() {
        let m = sample_manifest();
        assert_eq!(
            plan_mode(&m, Some(&"1".repeat(40)), Some(&"2".repeat(40))).unwrap(),
            ReleasePlan { mode: UpdateMode::WebOnly, via: None }
        );
        assert_eq!(
            plan_mode(&m, Some(&"1".repeat(40)), Some(&"9".repeat(40))).unwrap(),
            ReleasePlan { mode: UpdateMode::GuiOnly, via: None }
        );
        assert_eq!(
            plan_mode(&m, Some(&"9".repeat(40)), Some(&"2".repeat(40))).unwrap(),
            ReleasePlan { mode: UpdateMode::Full, via: Some("swap".into()) }
        );
    }

    #[test]
    fn slices_commits_stopping_at_installed() {
        let m = sample_manifest();
        let list = to_update_commits(&m, Some(&"2".repeat(40)));
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].sha, "3".repeat(40));
    }

    #[test]
    fn verifies_ed25519_manifest_signature_and_rejects_tampering() {
        use ring::signature::{Ed25519KeyPair, KeyPair};
        let rng = ring::rand::SystemRandom::new();
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
        let pair = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();
        let pub_hex: String = pair
            .public_key()
            .as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let payload = br#"{"version":1,"commit":"1111111111111111111111111111111111111111"}"#;
        let sig = pair.sign(payload);
        let sig_hex: String = sig.as_ref().iter().map(|b| format!("{b:02x}")).collect();

        assert!(verify_manifest_signature(payload, &sig_hex, &pub_hex).is_ok());
        assert!(verify_manifest_signature(b"tampered", &sig_hex, &pub_hex).is_err());
        assert!(verify_manifest_signature(payload, &"00".repeat(64), &pub_hex).is_err());
        assert!(verify_manifest_signature(payload, "short", &pub_hex).is_err());
    }

    #[test]
    fn parses_release_notes_and_rejects_unknown_schema() {
        let raw = "\u{feff}{\"schemaVersion\":1,\"releases\":[{\"version\":\"0.1\",\"features\":[{\"title\":\"Updates button\"}],\"changes\":[],\"fixes\":[]}]}";
        let parsed = parse_release_notes(raw).unwrap();
        assert_eq!(parsed.releases.len(), 1);
        assert_eq!(parsed.releases[0].version, "0.1");
        assert_eq!(parsed.releases[0].features[0].title, "Updates button");

        let bad = r#"{"schemaVersion":2,"releases":[]}"#;
        assert!(parse_release_notes(bad).is_err());
    }

    #[test]
    fn http_agent_uses_native_tls_for_https_without_panicking() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let _ = listener.accept();
        });

        let url = format!("https://{addr}/release-manifest.json");
        let err = http_agent()
            .get(&url)
            .call()
            .expect_err("closed local listener must fail TLS handshake, not succeed");
        let _ = server.join();
        assert!(!err.to_string().is_empty());
    }
}
