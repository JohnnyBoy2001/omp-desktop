//! The speech model on disk: `<GUI data root>\models\parakeet-tdt-0.6b-v2-int8\` holding NVIDIA Parakeet TDT 0.6B v2
//! English (int8 quantized, from the official sherpa-onnx `asr-models` release) plus Silero VAD. Download → extract →
//! verify → atomic rename; every file is pinned by SHA-256.

use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use sha2::{Digest, Sha256};

/// Folder name under `<GUI data root>\models\`.
pub const MODEL_DIR_NAME: &str = "parakeet-tdt-0.6b-v2-int8";

const ARCHIVE_URL: &str = "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8.tar.bz2";
const ARCHIVE_SHA256: &str = "6fc4426b54aa549a0019b8a75b8dea59164e71790a37ac56a045ad57f915f714";
const ARCHIVE_SIZE: u64 = 482_440_461;
/// Top-level folder inside the archive.
const ARCHIVE_ROOT: &str = "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8";

const VAD_URL: &str =
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx";
const VAD_SHA256: &str = "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6";
const VAD_SIZE: u64 = 643_854;

/// Total bytes `download` fetches (the consent dialog shows it).
pub const DOWNLOAD_BYTES: u64 = ARCHIVE_SIZE + VAD_SIZE;

pub const ENCODER: &str = "encoder.int8.onnx";
pub const DECODER: &str = "decoder.int8.onnx";
pub const JOINER: &str = "joiner.int8.onnx";
pub const TOKENS: &str = "tokens.txt";
pub const VAD: &str = "silero_vad.onnx";
/// Model card and CC-BY-4.0 license metadata kept next to the model.
const README: &str = "README.md";

/// Installed files and their pinned SHA-256. Archive members not listed here (sample WAVs) are skipped.
const FILES: [(&str, &str); 6] = [
    (
        ENCODER,
        "92a10bd9c23936ea0566c29f963bc57c2a5df4261b6a8921c39abea66557ca8b",
    ),
    (
        DECODER,
        "4d097bae3bac5c96018d5293ba39f1b657296102b142affda40378f38b020f41",
    ),
    (
        JOINER,
        "77a29f3e5ac7d37074e0af465391b80f314015d5b97f0f90c6c7767f1d56f428",
    ),
    (
        TOKENS,
        "ec182b70dd42113aff6c5372c75cac58c952443eb22322f57bbd7f53977d497d",
    ),
    (
        README,
        "4843729c2dda1634a44fbca7be2d01dc69c4c1ccc7cbd76d9c72435a236cb513",
    ),
    (VAD, VAD_SHA256),
];

/// Download progress: `phase` is `download`, `extract`, `verify`, `done`, `error` or `cancelled`.
pub type Progress<'a> = &'a mut dyn FnMut(&'static str, u64, u64);

pub const CANCELLED: &str = "Download cancelled";

pub fn model_dir(data_root: &Path) -> PathBuf {
    data_root.join("models").join(MODEL_DIR_NAME)
}

/// Total size of the installed model, `None` unless every file is present.
pub fn installed_size(dir: &Path) -> Option<u64> {
    FILES.iter().try_fold(0u64, |sum, (name, _)| {
        let meta = fs::metadata(dir.join(name)).ok()?;
        meta.is_file().then(|| sum + meta.len())
    })
}

/// Downloads, extracts and verifies the model into a staging folder next to `dir`, then swaps it in. `before_swap`
/// runs right before the swap (it stops dictation, which holds the model files open). Temporary files are removed
/// on every outcome, and leftovers of an interrupted earlier download are reclaimed first; an existing model is only
/// replaced by a complete, verified one.
pub fn download(
    dir: &Path,
    cancel: &AtomicBool,
    progress: Progress<'_>,
    before_swap: impl FnOnce(),
) -> Result<(), String> {
    let parent = dir.parent().ok_or("model folder has no parent")?;
    fs::create_dir_all(parent)
        .map_err(|e| format!("Could not create {}: {e}", parent.display()))?;
    reclaim_temp(dir, true);
    let pid = std::process::id();
    let archive = parent.join(format!(".{MODEL_DIR_NAME}-{pid}{ARCHIVE_SUFFIX}"));
    let staging = parent.join(format!(".{MODEL_DIR_NAME}-{pid}{STAGING_SUFFIX}"));
    let old = parent.join(format!(".{MODEL_DIR_NAME}-{pid}{OLD_SUFFIX}"));
    let result = (|| {
        fs::create_dir_all(&staging)
            .map_err(|e| format!("Could not create {}: {e}", staging.display()))?;
        let agent = agent();
        let mut received = 0u64;
        fetch(
            &agent,
            ARCHIVE_URL,
            &archive,
            ARCHIVE_SIZE,
            ARCHIVE_SHA256,
            cancel,
            &mut |n| {
                received += n;
                progress("download", received, DOWNLOAD_BYTES);
            },
        )?;
        fetch(
            &agent,
            VAD_URL,
            &staging.join(VAD),
            VAD_SIZE,
            VAD_SHA256,
            cancel,
            &mut |n| {
                received += n;
                progress("download", received, DOWNLOAD_BYTES);
            },
        )?;
        extract(&archive, &staging, cancel, &mut |n| {
            progress("extract", n, ARCHIVE_SIZE)
        })?;
        let _ = fs::remove_file(&archive);
        verify(&staging, cancel, &mut |n, total| {
            progress("verify", n, total)
        })?;
        before_swap();
        // Cancel pressed while verifying or stopping dictation: nothing is replaced.
        if cancel.load(Ordering::Relaxed) {
            return Err(CANCELLED.into());
        }
        swap(&staging, dir, &old)
    })();
    let _ = fs::remove_file(&archive);
    let _ = fs::remove_dir_all(&staging);
    let _ = fs::remove_dir_all(&old);
    result
}

/// Removes the installed model and any leftovers of an interrupted download.
pub fn delete(dir: &Path) -> Result<(), String> {
    let result = match fs::remove_dir_all(dir) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("Could not delete {}: {e}", dir.display())),
    };
    reclaim_temp(dir, false);
    result
}

const ARCHIVE_SUFFIX: &str = ".tar.bz2.part";
const STAGING_SUFFIX: &str = ".staging";
const OLD_SUFFIX: &str = ".old";

/// Removes `.parakeet-tdt-0.6b-v2-int8-<pid>.*` siblings of `dir` left by a download that was interrupted (GUI killed or
/// crashed). Only one download runs at a time per data root (one GUI per data root, one download per GUI), so
/// none of them belongs to a live download. With `restore`, a moved-aside previous model (`.old`) whose swap never
/// completed is put back first when `dir` holds no complete model.
fn reclaim_temp(dir: &Path, restore: bool) {
    let Some(Ok(entries)) = dir.parent().map(fs::read_dir) else {
        return;
    };
    let prefix = format!(".{MODEL_DIR_NAME}-");
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(rest) = name.to_str().and_then(|n| n.strip_prefix(&prefix)) else {
            continue;
        };
        let Some(suffix) = [ARCHIVE_SUFFIX, STAGING_SUFFIX, OLD_SUFFIX]
            .into_iter()
            .find(|s| {
                rest.strip_suffix(s)
                    .is_some_and(|pid| pid.parse::<u32>().is_ok())
            })
        else {
            continue;
        };
        let path = entry.path();
        if suffix == OLD_SUFFIX
            && restore
            && installed_size(dir).is_none()
            && installed_size(&path).is_some()
        {
            let _ = fs::remove_dir_all(dir);
            if fs::rename(&path, dir).is_ok() {
                continue;
            }
        }
        let _ = if suffix == ARCHIVE_SUFFIX {
            fs::remove_file(&path)
        } else {
            fs::remove_dir_all(&path)
        };
    }
}

fn agent() -> ureq::Agent {
    use ureq::tls::{RootCerts, TlsConfig, TlsProvider};
    ureq::Agent::config_builder()
        .tls_config(
            TlsConfig::builder()
                .provider(TlsProvider::NativeTls)
                .root_certs(RootCerts::PlatformVerifier)
                .build(),
        )
        // Bounded waits so a stalled connection fails (and Cancel takes effect) instead of hanging; no limit on the
        // whole body, so a slow but moving download completes.
        .timeout_resolve(Some(Duration::from_secs(15)))
        .timeout_connect(Some(Duration::from_secs(15)))
        .timeout_send_request(Some(Duration::from_secs(15)))
        .timeout_recv_response(Some(Duration::from_secs(30)))
        .timeout_per_read(Some(Duration::from_secs(30)))
        .timeout_recv_body(None)
        .timeout_global(None)
        .build()
        .new_agent()
}

/// Streams `url` into `dest`, checking the size and SHA-256 on the way. `on_bytes` gets each chunk's length.
fn fetch(
    agent: &ureq::Agent,
    url: &str,
    dest: &Path,
    size: u64,
    sha256: &str,
    cancel: &AtomicBool,
    on_bytes: &mut dyn FnMut(u64),
) -> Result<(), String> {
    let response = agent
        .get(url)
        .call()
        .map_err(|e| format!("Download failed ({url}): {e}"))?;
    let mut body = response.into_body().into_reader();
    let mut file =
        File::create(dest).map_err(|e| format!("Could not write {}: {e}", dest.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 256 * 1024];
    let mut total = 0u64;
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err(CANCELLED.into());
        }
        let n = match body.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(format!("Download failed ({url}): {e}")),
        };
        total += n as u64;
        if total > size {
            return Err(format!(
                "Download failed ({url}): larger than the expected {size} bytes"
            ));
        }
        hasher.update(&buf[..n]);
        file.write_all(&buf[..n])
            .map_err(|e| format!("Could not write {}: {e}", dest.display()))?;
        on_bytes(n as u64);
    }
    file.sync_all()
        .map_err(|e| format!("Could not write {}: {e}", dest.display()))?;
    if total != size {
        return Err(format!(
            "Download failed ({url}): got {total} of {size} bytes"
        ));
    }
    if hex(&hasher.finalize()) != sha256 {
        return Err(format!("Download failed ({url}): checksum mismatch"));
    }
    Ok(())
}

/// Counts compressed bytes read, for extract progress.
struct Counting<'a, R> {
    inner: R,
    read: u64,
    on_read: &'a mut dyn FnMut(u64),
}

impl<R: Read> Read for Counting<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.read += n as u64;
        (self.on_read)(self.read);
        Ok(n)
    }
}

/// Unpacks the listed model files (flattened) from the `.tar.bz2` into `staging`.
fn extract(
    archive: &Path,
    staging: &Path,
    cancel: &AtomicBool,
    on_read: &mut dyn FnMut(u64),
) -> Result<(), String> {
    let file =
        File::open(archive).map_err(|e| format!("Could not open {}: {e}", archive.display()))?;
    let counting = Counting {
        inner: io::BufReader::new(file),
        read: 0,
        on_read,
    };
    let mut tar = tar::Archive::new(bzip2::read::BzDecoder::new(counting));
    let bad = |e: io::Error| format!("The model archive is damaged: {e}");
    for entry in tar.entries().map_err(bad)? {
        if cancel.load(Ordering::Relaxed) {
            return Err(CANCELLED.into());
        }
        let mut entry = entry.map_err(bad)?;
        let path = entry.path().map_err(bad)?.into_owned();
        let Some(name) = path
            .strip_prefix(ARCHIVE_ROOT)
            .ok()
            .and_then(|rest| rest.to_str())
            .and_then(|rest| FILES.iter().find(|(f, _)| *f == rest && *f != VAD))
            .map(|(f, _)| *f)
        else {
            continue;
        };
        let dest = staging.join(name);
        let mut out =
            File::create(&dest).map_err(|e| format!("Could not write {}: {e}", dest.display()))?;
        io::copy(&mut entry, &mut out).map_err(bad)?;
    }
    Ok(())
}

/// Checks every installed file against its pinned SHA-256.
fn verify(
    dir: &Path,
    cancel: &AtomicBool,
    on_progress: &mut dyn FnMut(u64, u64),
) -> Result<(), String> {
    let total = installed_size(dir).ok_or("The model archive is missing files")?;
    let mut done = 0u64;
    for (name, expected) in FILES {
        let path = dir.join(name);
        let mut file =
            File::open(&path).map_err(|e| format!("Could not read {}: {e}", path.display()))?;
        let mut hasher = Sha256::new();
        let mut buf = vec![0u8; 1024 * 1024];
        loop {
            if cancel.load(Ordering::Relaxed) {
                return Err(CANCELLED.into());
            }
            let n = file
                .read(&mut buf)
                .map_err(|e| format!("Could not read {}: {e}", path.display()))?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
            done += n as u64;
            on_progress(done, total);
        }
        if hex(&hasher.finalize()) != expected {
            return Err(format!("Model file {name} failed verification"));
        }
    }
    Ok(())
}

/// Moves `staging` to `dir`; an existing `dir` is moved aside first and restored if the swap fails.
fn swap(staging: &Path, dir: &Path, old: &Path) -> Result<(), String> {
    let had_old = dir.exists();
    if had_old {
        fs::rename(dir, old).map_err(|e| format!("Could not replace {}: {e}", dir.display()))?;
    }
    if let Err(e) = fs::rename(staging, dir) {
        if had_old {
            let _ = fs::rename(old, dir);
        }
        return Err(format!(
            "Could not install the model into {}: {e}",
            dir.display()
        ));
    }
    Ok(())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fake_model(dir: &Path) {
        fs::create_dir_all(dir).unwrap();
        for (name, _) in FILES {
            fs::write(dir.join(name), b"x").unwrap();
        }
    }

    #[test]
    fn interrupted_download_leftovers_are_reclaimed() {
        let root = std::env::temp_dir().join(format!("omp-stt-reclaim-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let dir = model_dir(&root);
        let models = dir.parent().unwrap();
        fs::create_dir_all(models.join(".parakeet-tdt-0.6b-v2-int8-11.staging")).unwrap();
        fs::write(models.join(".parakeet-tdt-0.6b-v2-int8-12.tar.bz2.part"), b"x").unwrap();
        fs::write(models.join("unrelated.txt"), b"x").unwrap();
        // Killed between moving the old model aside and renaming the new one in.
        fake_model(&models.join(".parakeet-tdt-0.6b-v2-int8-13.old"));

        reclaim_temp(&dir, true);
        let mut left: Vec<_> = fs::read_dir(models)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        left.sort();
        assert_eq!(left, ["parakeet-tdt-0.6b-v2-int8", "unrelated.txt"]);
        assert!(installed_size(&dir).is_some(), "previous model restored");

        // Delete never restores a moved-aside model.
        fake_model(&models.join(".parakeet-tdt-0.6b-v2-int8-14.old"));
        delete(&dir).unwrap();
        assert_eq!(fs::read_dir(models).unwrap().count(), 1);
        fs::remove_dir_all(&root).unwrap();
    }
}
