//! External verified web asset bundles (`<dataDir>\web\`) for in-place `WebOnly` updates.
//!
//! Release builds embed `app/dist` inside `omp-desktop.exe` as a fallback, and wrap Tauri's
//! `Assets` provider in [`DynamicWebAssets`]. When a `WebOnly` update is activated, the verified
//! bundle is stored under `<dataDir>\web\bundles\<commit>\`, recorded in `<dataDir>\web\current.json`
//! (pinned to the exe's `BUILD_COMMIT` so a later Rust upgrade never loads stale JS), swapped into
//! memory, and the main WebView reloads in place without restarting `omp-desktop.exe`.

use std::{
    borrow::Cow,
    collections::HashMap,
    fs::{self, File},
    io::{self, Read, Write},
    path::{Component, Path, PathBuf},
    sync::Arc,
};

use bzip2::read::BzDecoder;
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tar::Archive;
use tauri::{Assets, Runtime};
use tauri::utils::assets::{AssetKey, AssetsIter, CspHash};

pub const WEB_MANIFEST_VERSION: u32 = 1;
const WEB_DIR: &str = "web";
const BUNDLES_DIR: &str = "bundles";
const CURRENT_FILE: &str = "current.json";
const MANIFEST_FILE: &str = "manifest.json";
const DIST_DIR: &str = "dist";
/// Safety cap on a single extracted web asset (32 MiB; Monaco chunks are a few MB).
const MAX_WEB_ASSET_BYTES: u64 = 32 * 1024 * 1024;
/// Safety cap on total extracted web bundle size (128 MiB).
const MAX_WEB_BUNDLE_BYTES: u64 = 128 * 1024 * 1024;

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WebFileEntry {
    pub path: String,
    pub size: u64,
    pub sha256: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WebManifest {
    pub version: u32,
    pub commit: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_version: Option<String>,
    pub files: Vec<WebFileEntry>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CurrentWebPointer {
    pub version: u32,
    pub commit: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_version: Option<String>,
    pub base_gui_commit: String,
    pub activated_at: String,
}

/// An in-memory, SHA-256-verified frontend bundle ready to serve via [`DynamicWebAssets`].
#[derive(Debug)]
pub struct VerifiedBundle {
    pub commit: String,
    pub app_version: Option<String>,
    files: HashMap<String, Vec<u8>>,
}
impl VerifiedBundle {
    pub fn get(&self, key: &str) -> Option<&[u8]> {
        let normalized = key.trim_start_matches('/');
        self.files.get(normalized).map(Vec::as_slice)
    }
}

/// Managed Tauri state sharing the active external web bundle with [`DynamicWebAssets`].
#[derive(Clone, Default)]
pub struct WebAssetsState {
    active: Arc<RwLock<Option<Arc<VerifiedBundle>>>>,
}

impl WebAssetsState {
    pub fn new(initial: Option<Arc<VerifiedBundle>>) -> Self {
        Self {
            active: Arc::new(RwLock::new(initial)),
        }
    }

    pub fn active_commit(&self) -> Option<String> {
        self.active.read().as_ref().map(|b| b.commit.clone())
    }

    pub fn active_app_version(&self) -> Option<String> {
        self.active.read().as_ref().and_then(|b| b.app_version.clone())
    }
    /// Replaces `context`'s embedded assets with a [`DynamicWebAssets`] wrapper that serves the
    /// active verified external bundle when present and falls back to the embedded assets.
    pub fn wrap_context<R: Runtime>(&self, context: &mut tauri::Context<R>) {
        struct EmptyAssets;
        impl<R: Runtime> Assets<R> for EmptyAssets {
            fn get(&self, _key: &AssetKey) -> Option<Cow<'_, [u8]>> {
                None
            }
            fn iter(&self) -> Box<AssetsIter<'_>> {
                Box::new(std::iter::empty())
            }
            fn csp_hashes(&self, _html_path: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
                Box::new(std::iter::empty())
            }
        }
        let fallback = context.set_assets(Box::new(EmptyAssets));
        let _ = context.set_assets(self.wrap_assets(fallback));
    }

    pub fn swap(&self, bundle: Arc<VerifiedBundle>) {
        *self.active.write() = Some(bundle);
    }

    pub fn wrap_assets<R: Runtime>(
        &self,
        fallback: Box<dyn Assets<R>>,
    ) -> Box<dyn Assets<R>> {
        Box::new(DynamicWebAssets {
            active: Arc::clone(&self.active),
            fallback,
        })
    }
}

struct DynamicWebAssets<R: Runtime> {
    active: Arc<RwLock<Option<Arc<VerifiedBundle>>>>,
    fallback: Box<dyn Assets<R>>,
}

impl<R: Runtime> Assets<R> for DynamicWebAssets<R> {
    fn get(&self, key: &AssetKey) -> Option<Cow<'_, [u8]>> {
        if let Some(bundle) = self.active.read().as_ref() {
            return bundle.get(key.as_ref()).map(|bytes| Cow::Owned(bytes.to_vec()));
        }
        self.fallback.get(key)
    }

    fn iter(&self) -> Box<AssetsIter<'_>> {
        self.fallback.iter()
    }

    fn csp_hashes(&self, html_path: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
        if self.active.read().is_some() {
            // app/index.html has no inline scripts; external bundles load scripts via `'self'`.
            return Box::new(std::iter::empty());
        }
        self.fallback.csp_hashes(html_path)
    }
}

fn is_hex(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn normalize_version(v: Option<&str>) -> Option<String> {
    let s = v?.trim();
    (!s.is_empty() && s != "unknown").then(|| s.to_owned())
}

/// Plain POSIX-style relative path with normal components only (no leading slash, `..`, `.`, `\`,
/// or `:` alternate data streams).
pub fn plain_relative_web_path(path: &str) -> bool {
    if path.is_empty() || path.starts_with('/') || path.contains('\\') || path.contains(':') {
        return false;
    }
    let mut any = false;
    for part in Path::new(path).components() {
        match part {
            Component::Normal(seg) if !seg.is_empty() => any = true,
            _ => return false,
        }
    }
    any
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

/// Reads and verifies `<bundle_dir>\manifest.json` and every file under `<bundle_dir>\dist\`.
pub fn verify_bundle_dir(bundle_dir: &Path, expected_commit: &str) -> Result<VerifiedBundle, String> {
    if !is_hex(expected_commit, 40) {
        return Err(format!("invalid expected web commit: {expected_commit:?}"));
    }
    let expected_commit = expected_commit.to_ascii_lowercase();
    let manifest_path = bundle_dir.join(MANIFEST_FILE);
    let text = fs::read_to_string(&manifest_path)
        .map_err(|e| format!("read {}: {e}", manifest_path.display()))?;
    let manifest: WebManifest = serde_json::from_str(text.trim_start_matches('\u{feff}'))
        .map_err(|e| format!("parse {}: {e}", manifest_path.display()))?;
    if manifest.version != WEB_MANIFEST_VERSION {
        return Err(format!(
            "unsupported web manifest version {} (expected {WEB_MANIFEST_VERSION})",
            manifest.version
        ));
    }
    if !manifest.commit.eq_ignore_ascii_case(&expected_commit) {
        return Err(format!(
            "web manifest commit {} does not match expected {expected_commit}",
            manifest.commit
        ));
    }
    let dist_dir = bundle_dir.join(DIST_DIR);
    let mut files = HashMap::with_capacity(manifest.files.len());
    let mut total_bytes: u64 = 0;
    for entry in &manifest.files {
        if !plain_relative_web_path(&entry.path) {
            return Err(format!("invalid web asset path: {:?}", entry.path));
        }
        if !is_hex(&entry.sha256, 64) {
            return Err(format!("invalid sha256 for {}", entry.path));
        }
        if entry.size > MAX_WEB_ASSET_BYTES {
            return Err(format!("web asset {} exceeds size limit", entry.path));
        }
        total_bytes = total_bytes.saturating_add(entry.size);
        if total_bytes > MAX_WEB_BUNDLE_BYTES {
            return Err("web bundle exceeds total size limit".into());
        }
        if files.contains_key(&entry.path) {
            return Err(format!("duplicate web asset path: {}", entry.path));
        }
        let disk_path = dist_dir.join(entry.path.replace('/', std::path::MAIN_SEPARATOR_STR));
        let bytes = fs::read(&disk_path)
            .map_err(|e| format!("read web asset {}: {e}", disk_path.display()))?;
        if bytes.len() as u64 != entry.size {
            return Err(format!(
                "size mismatch for {} (expected {}, got {})",
                entry.path,
                entry.size,
                bytes.len()
            ));
        }
        let actual_hash = sha256_hex(&bytes);
        if !actual_hash.eq_ignore_ascii_case(&entry.sha256) {
            return Err(format!("sha256 mismatch for {}", entry.path));
        }
        files.insert(entry.path.clone(), bytes);
    }
    if !files.contains_key("index.html") {
        return Err("web bundle is missing index.html".into());
    }
    Ok(VerifiedBundle {
        commit: expected_commit,
        app_version: normalize_version(manifest.app_version.as_deref()),
        files,
    })
}

/// Loads the active external web bundle from `<data_dir>\web\current.json` if it matches
/// `base_gui_commit` and passes full SHA-256 verification. Returns `None` on any mismatch or
/// corruption so the GUI safely falls back to its embedded assets.
pub fn load_active_from_disk(
    data_dir: &Path,
    base_gui_commit: &str,
) -> Option<Arc<VerifiedBundle>> {
    if !is_hex(base_gui_commit, 40) {
        return None;
    }
    let web_dir = data_dir.join(WEB_DIR);
    let pointer_text = fs::read_to_string(web_dir.join(CURRENT_FILE)).ok()?;
    let pointer: CurrentWebPointer =
        serde_json::from_str(pointer_text.trim_start_matches('\u{feff}')).ok()?;
    if pointer.version != WEB_MANIFEST_VERSION
        || !pointer.base_gui_commit.eq_ignore_ascii_case(base_gui_commit)
        || !is_hex(&pointer.commit, 40)
    {
        return None;
    }
    let bundle_dir = web_dir.join(BUNDLES_DIR).join(pointer.commit.to_ascii_lowercase());
    let mut bundle = verify_bundle_dir(&bundle_dir, &pointer.commit).ok()?;
    if bundle.app_version.is_none() {
        bundle.app_version = normalize_version(pointer.app_version.as_deref());
    }
    Some(Arc::new(bundle))
}

fn write_json_atomic<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("create {}: {e}", parent.display()))?;
    }
    let tmp = path.with_extension(format!("json.tmp-{}", std::process::id()));
    let json = serde_json::to_string_pretty(value)
        .map_err(|e| format!("serialize {}: {e}", path.display()))?;
    fs::write(&tmp, json.as_bytes()).map_err(|e| format!("write {}: {e}", tmp.display()))?;
    if let Err(e) = fs::rename(&tmp, path) {
        // On Windows `fs::rename` replaces existing files on NTFS, but remove+rename handles edge cases.
        let _ = fs::remove_file(path);
        fs::rename(&tmp, path).map_err(|e2| {
            let _ = fs::remove_file(&tmp);
            format!("rename {} -> {}: {e}; {e2}", tmp.display(), path.display())
        })?;
    }
    Ok(())
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| format!("create {}: {e}", dst.display()))?;
    for entry in fs::read_dir(src).map_err(|e| format!("read_dir {}: {e}", src.display()))? {
        let entry = entry.map_err(|e| format!("dir entry {}: {e}", src.display()))?;
        let ty = entry
            .file_type()
            .map_err(|e| format!("file_type {}: {e}", entry.path().display()))?;
        let target = dst.join(entry.file_name());
        if ty.is_dir() {
            copy_dir_recursive(&entry.path(), &target)?;
        } else if ty.is_file() {
            fs::copy(entry.path(), &target)
                .map_err(|e| format!("copy {} -> {}: {e}", entry.path().display(), target.display()))?;
        }
    }
    Ok(())
}

/// Verifies `stage_web_dir`, installs it into `<data_dir>\web\bundles\<commit>`, atomically
/// updates `<data_dir>\web\current.json`, prunes stale bundles (keeping active + previous), and
/// returns the verified in-memory bundle.
pub fn activate_from_stage(
    data_dir: &Path,
    stage_web_dir: &Path,
    commit: &str,
    base_gui_commit: &str,
    activated_at: &str,
    app_version_override: Option<&str>,
) -> Result<Arc<VerifiedBundle>, String> {
    if !is_hex(base_gui_commit, 40) {
        return Err(format!("invalid base GUI commit: {base_gui_commit:?}"));
    }
    let mut bundle = verify_bundle_dir(stage_web_dir, commit)?;
    if bundle.app_version.is_none() {
        bundle.app_version = normalize_version(app_version_override);
    }
    let web_dir = data_dir.join(WEB_DIR);
    let bundles_dir = web_dir.join(BUNDLES_DIR);
    fs::create_dir_all(&bundles_dir)
        .map_err(|e| format!("create {}: {e}", bundles_dir.display()))?;

    let prev_commit = fs::read_to_string(web_dir.join(CURRENT_FILE))
        .ok()
        .and_then(|s| serde_json::from_str::<CurrentWebPointer>(s.trim_start_matches('\u{feff}')).ok())
        .map(|p| p.commit.to_ascii_lowercase());

    let dest = bundles_dir.join(&bundle.commit);
    let tmp = bundles_dir.join(format!("{}.tmp-{}", bundle.commit, std::process::id()));
    let _ = fs::remove_dir_all(&tmp);
    copy_dir_recursive(stage_web_dir, &tmp)?;
    if dest.exists() {
        let old = bundles_dir.join(format!("{}.old-{}", bundle.commit, std::process::id()));
        let _ = fs::remove_dir_all(&old);
        fs::rename(&dest, &old).map_err(|e| format!("move old {}: {e}", dest.display()))?;
        if let Err(e) = fs::rename(&tmp, &dest) {
            let _ = fs::rename(&old, &dest);
            let _ = fs::remove_dir_all(&tmp);
            return Err(format!("activate {}: {e}", dest.display()));
        }
        let _ = fs::remove_dir_all(&old);
    } else if let Err(e) = fs::rename(&tmp, &dest) {
        let _ = fs::remove_dir_all(&tmp);
        return Err(format!("activate {}: {e}", dest.display()));
    }

    let pointer = CurrentWebPointer {
        version: WEB_MANIFEST_VERSION,
        commit: bundle.commit.clone(),
        app_version: bundle.app_version.clone(),
        base_gui_commit: base_gui_commit.to_ascii_lowercase(),
        activated_at: activated_at.to_owned(),
    };
    write_json_atomic(&web_dir.join(CURRENT_FILE), &pointer)?;

    // Prune older bundles: keep current and at most one previous bundle.
    if let Ok(entries) = fs::read_dir(&bundles_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
            let keep = name == bundle.commit
                || prev_commit.as_deref().is_some_and(|p| p == name);
            if !keep {
                let _ = fs::remove_dir_all(entry.path());
            }
        }
    }

    Ok(Arc::new(bundle))
}

/// Safely unpacks a `.tar.bz2` web bundle archive (`manifest.json` + `dist/...`) into `dest_web_dir`.
/// Rejects symlinks, hardlinks, path traversal, and oversized entries.
pub fn extract_web_archive(archive_path: &Path, dest_web_dir: &Path) -> Result<(), String> {
    let file = File::open(archive_path)
        .map_err(|e| format!("open {}: {e}", archive_path.display()))?;
    let mut archive = Archive::new(BzDecoder::new(file));
    fs::create_dir_all(dest_web_dir)
        .map_err(|e| format!("create {}: {e}", dest_web_dir.display()))?;
    let mut total_bytes: u64 = 0;

    let entries = archive
        .entries()
        .map_err(|e| format!("read archive {}: {e}", archive_path.display()))?;
    for entry in entries {
        let mut entry = entry.map_err(|e| format!("archive entry: {e}"))?;
        let entry_type = entry.header().entry_type();
        if entry_type.is_dir() {
            continue;
        }
        if !entry_type.is_file() {
            return Err(format!("refusing non-file archive entry ({entry_type:?})"));
        }
        let rel_path = entry
            .path()
            .map_err(|e| format!("archive entry path: {e}"))?
            .to_string_lossy()
            .replace('\\', "/");
        let rel = rel_path.strip_prefix("./").unwrap_or(&rel_path);
        if !plain_relative_web_path(rel) {
            return Err(format!("refusing unsafe archive path: {rel:?}"));
        }
        if rel != MANIFEST_FILE && !rel.starts_with(&format!("{DIST_DIR}/")) {
            return Err(format!("unexpected archive entry outside manifest.json/dist/: {rel:?}"));
        }
        let size = entry.header().size().map_err(|e| format!("entry size: {e}"))?;
        if size > MAX_WEB_ASSET_BYTES {
            return Err(format!("archive entry {rel} exceeds size limit"));
        }
        total_bytes = total_bytes.saturating_add(size);
        if total_bytes > MAX_WEB_BUNDLE_BYTES {
            return Err("web archive exceeds total size limit".into());
        }
        let target = dest_web_dir.join(rel.replace('/', std::path::MAIN_SEPARATOR_STR));
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("create {}: {e}", parent.display()))?;
        }
        let mut out = File::create(&target)
            .map_err(|e| format!("create {}: {e}", target.display()))?;
        let mut limited = (&mut entry).take(MAX_WEB_ASSET_BYTES + 1);
        let copied = io::copy(&mut limited, &mut out)
            .map_err(|e| format!("extract {rel}: {e}"))?;
        if copied != size {
            return Err(format!("short/long read extracting {rel}"));
        }
        out.flush().map_err(|e| format!("flush {rel}: {e}"))?;
    }
    Ok(())
}

/// Builds a [`WebManifest`] from an existing `dist` folder on disk.
#[allow(dead_code)]
pub fn write_manifest_for_dist(bundle_dir: &Path, commit: &str) -> Result<WebManifest, String> {
    write_manifest_for_dist_with_version(bundle_dir, commit, None)
}

#[allow(dead_code)]
pub fn write_manifest_for_dist_with_version(
    bundle_dir: &Path,
    commit: &str,
    app_version: Option<&str>,
) -> Result<WebManifest, String> {
    let dist_dir = bundle_dir.join(DIST_DIR);
    let mut files = Vec::new();
    collect_dist_files(&dist_dir, &dist_dir, &mut files)?;
    files.sort_by(|a, b| a.path.cmp(&b.path));
    let manifest = WebManifest {
        version: WEB_MANIFEST_VERSION,
        commit: commit.to_ascii_lowercase(),
        app_version: normalize_version(app_version),
        files,
    };
    write_json_atomic(&bundle_dir.join(MANIFEST_FILE), &manifest)?;
    Ok(manifest)
}

#[allow(dead_code)]
fn collect_dist_files(
    root: &Path,
    dir: &Path,
    out: &mut Vec<WebFileEntry>,
) -> Result<(), String> {
    for entry in fs::read_dir(dir).map_err(|e| format!("read_dir {}: {e}", dir.display()))? {
        let entry = entry.map_err(|e| format!("dir entry: {e}"))?;
        let path = entry.path();
        let ty = entry.file_type().map_err(|e| format!("file_type: {e}"))?;
        if ty.is_dir() {
            collect_dist_files(root, &path, out)?;
        } else if ty.is_file() {
            let rel = path
                .strip_prefix(root)
                .map_err(|e| format!("strip_prefix: {e}"))?
                .to_string_lossy()
                .replace('\\', "/");
            let bytes = fs::read(&path).map_err(|e| format!("read {}: {e}", path.display()))?;
            out.push(WebFileEntry {
                path: rel,
                size: bytes.len() as u64,
                sha256: sha256_hex(&bytes),
            });
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use bzip2::Compression;
    use bzip2::write::BzEncoder;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn tmp_dir(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("omp-web-assets-{name}-{}-{nanos}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn make_stage_web(dir: &Path, commit: &str, html: &str) {
        let dist = dir.join(DIST_DIR);
        fs::create_dir_all(dist.join("assets")).unwrap();
        fs::write(dist.join("index.html"), html.as_bytes()).unwrap();
        fs::write(dist.join("assets/app.js"), b"console.log('ok');").unwrap();
        write_manifest_for_dist(dir, commit).unwrap();
    }

    #[test]
    fn rejects_unsafe_paths() {
        assert!(plain_relative_web_path("index.html"));
        assert!(plain_relative_web_path("assets/app-123.js"));
        assert!(!plain_relative_web_path(""));
        assert!(!plain_relative_web_path("/index.html"));
        assert!(!plain_relative_web_path("../secret.txt"));
        assert!(!plain_relative_web_path("assets/../../secret.txt"));
        assert!(!plain_relative_web_path(r"assets\app.js"));
        assert!(!plain_relative_web_path("index.html:stream"));
    }

    #[test]
    fn activates_loads_and_prunes_bundles() {
        let root = tmp_dir("activate");
        let data_dir = root.join("data");
        let stage1 = root.join("stage1");
        let stage2 = root.join("stage2");
        let stage3 = root.join("stage3");
        let base_gui = "a".repeat(40);
        let c1 = "1".repeat(40);
        let c2 = "2".repeat(40);
        let c3 = "3".repeat(40);
        make_stage_web(&stage1, &c1, "<h1>v1</h1>");
        make_stage_web(&stage2, &c2, "<h1>v2</h1>");
        make_stage_web(&stage3, &c3, "<h1>v3</h1>");

        let b1 = activate_from_stage(&data_dir, &stage1, &c1, &base_gui, "2026-12-05T00:00:00Z", None).unwrap();
        assert_eq!(b1.get("index.html"), Some(b"<h1>v1</h1>".as_slice()));
        assert_eq!(b1.get("/assets/app.js"), Some(b"console.log('ok');".as_slice()));

        let loaded = load_active_from_disk(&data_dir, &base_gui).unwrap();
        assert_eq!(loaded.commit, c1);

        // Mismatched base_gui_commit must fall back to None (embedded assets).
        assert!(load_active_from_disk(&data_dir, &"b".repeat(40)).is_none());

        // Activating c2 then c3 prunes c1, keeping c2 (prev) and c3 (current).
        activate_from_stage(&data_dir, &stage2, &c2, &base_gui, "2026-12-05T00:01:00Z", None).unwrap();
        activate_from_stage(&data_dir, &stage3, &c3, &base_gui, "2026-12-05T00:02:00Z", None).unwrap();
        let bundles = data_dir.join(WEB_DIR).join(BUNDLES_DIR);
        assert!(!bundles.join(&c1).exists());
        assert!(bundles.join(&c2).exists());
        assert!(bundles.join(&c3).exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn tampered_file_fails_verification_and_falls_back() {
        let root = tmp_dir("tamper");
        let data_dir = root.join("data");
        let stage = root.join("stage");
        let base_gui = "a".repeat(40);
        let c1 = "1".repeat(40);
        make_stage_web(&stage, &c1, "<h1>v1</h1>");
        activate_from_stage(&data_dir, &stage, &c1, &base_gui, "2026-12-05T00:00:00Z", None).unwrap();

        // Corrupt a file on disk after activation.
        fs::write(
            data_dir.join(WEB_DIR).join(BUNDLES_DIR).join(&c1).join(DIST_DIR).join("index.html"),
            b"<h1>hacked</h1>",
        )
        .unwrap();
        assert!(load_active_from_disk(&data_dir, &base_gui).is_none());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn extracts_tar_bz2_archive_and_verifies() {
        let root = tmp_dir("archive");
        let stage = root.join("stage");
        let commit = "4".repeat(40);
        make_stage_web(&stage, &commit, "<h1>tar</h1>");

        let archive_path = root.join("web.tar.bz2");
        {
            let file = File::create(&archive_path).unwrap();
            let mut builder = tar::Builder::new(BzEncoder::new(file, Compression::fast()));
            builder.append_path_with_name(stage.join(MANIFEST_FILE), MANIFEST_FILE).unwrap();
            builder.append_path_with_name(stage.join(DIST_DIR).join("index.html"), "dist/index.html").unwrap();
            builder.append_path_with_name(stage.join(DIST_DIR).join("assets/app.js"), "dist/assets/app.js").unwrap();
            builder.into_inner().unwrap().finish().unwrap();
        }

        let extracted = root.join("extracted");
        extract_web_archive(&archive_path, &extracted).unwrap();
        let verified = verify_bundle_dir(&extracted, &commit).unwrap();
        assert_eq!(verified.get("index.html"), Some(b"<h1>tar</h1>".as_slice()));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn preserves_app_version_from_manifest_and_override() {
        let root = tmp_dir("version");
        let data_dir = root.join("data");
        let base_gui = "a".repeat(40);

        // 1. Version embedded in web/manifest.json round-trips through activate and disk reload.
        let stage1 = root.join("stage1");
        let c1 = "1".repeat(40);
        fs::create_dir_all(stage1.join(DIST_DIR)).unwrap();
        fs::write(stage1.join(DIST_DIR).join("index.html"), b"<h1>v0.3.6</h1>").unwrap();
        write_manifest_for_dist_with_version(&stage1, &c1, Some("0.3.6")).unwrap();
        let b1 = activate_from_stage(
            &data_dir,
            &stage1,
            &c1,
            &base_gui,
            "2026-12-12T00:00:00Z",
            Some("0.3.5"),
        )
        .unwrap();
        assert_eq!(b1.app_version.as_deref(), Some("0.3.6"));
        let state = WebAssetsState::new(Some(b1));
        assert_eq!(state.active_app_version().as_deref(), Some("0.3.6"));
        let loaded1 = load_active_from_disk(&data_dir, &base_gui).unwrap();
        assert_eq!(loaded1.app_version.as_deref(), Some("0.3.6"));

        // 2. Legacy manifest without appVersion falls back to the override stored in current.json.
        let stage2 = root.join("stage2");
        let c2 = "2".repeat(40);
        make_stage_web(&stage2, &c2, "<h1>v0.3.7</h1>");
        let b2 = activate_from_stage(
            &data_dir,
            &stage2,
            &c2,
            &base_gui,
            "2026-12-12T00:01:00Z",
            Some("0.3.7"),
        )
        .unwrap();
        assert_eq!(b2.app_version.as_deref(), Some("0.3.7"));
        let loaded2 = load_active_from_disk(&data_dir, &base_gui).unwrap();
        assert_eq!(loaded2.app_version.as_deref(), Some("0.3.7"));

        let _ = fs::remove_dir_all(&root);
    }
}
