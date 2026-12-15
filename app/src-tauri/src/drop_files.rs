//! Main-webview file drops grant one image read per native path; IPC never accepts a filesystem path.

use std::collections::HashMap;
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::Serialize;
use tauri::{
    AppHandle, DragDropEvent, Emitter, EventTarget, Manager, PhysicalPosition, WebviewEvent,
};

const FILE_DROP_EVENT: &str = "composer-file-drop";
pub(crate) const MAX_IMAGE_BYTES: u64 = 5 * 1024 * 1024;
const GRANT_IDLE_TTL: Duration = Duration::from_secs(5 * 60);

#[derive(Default)]
pub struct DropFilesState(Mutex<DropGrants>);

#[derive(Default)]
struct DropGrants {
    next_id: u128,
    batches: HashMap<String, DropGrant>,
}

struct DropGrant {
    last_used: Instant,
    paths: Vec<Option<PathBuf>>,
    remaining: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FileDrop {
    drop_id: String,
    paths: Vec<String>,
    position: DropPosition,
}

#[derive(Serialize)]
struct DropPosition {
    x: f64,
    y: f64,
}

impl DropGrants {
    fn prune(&mut self, now: Instant) {
        self.batches
            .retain(|_, grant| now.duration_since(grant.last_used) < GRANT_IDLE_TTL);
    }

    fn record(
        &mut self,
        paths: &[PathBuf],
        position: PhysicalPosition<f64>,
        now: Instant,
    ) -> FileDrop {
        self.prune(now);
        self.next_id += 1;
        let drop_id = self.next_id.to_string();
        if !paths.is_empty() {
            self.batches.insert(
                drop_id.clone(),
                DropGrant {
                    last_used: now,
                    paths: paths.iter().cloned().map(Some).collect(),
                    remaining: paths.len(),
                },
            );
        }
        FileDrop {
            drop_id,
            paths: paths
                .iter()
                .map(|path| path.to_string_lossy().into_owned())
                .collect(),
            position: DropPosition {
                x: position.x,
                y: position.y,
            },
        }
    }

    fn take(&mut self, drop_id: &str, index: usize, now: Instant) -> Result<PathBuf, String> {
        self.prune(now);
        let grant = self
            .batches
            .get_mut(drop_id)
            .ok_or("Unknown or expired file drop")?;
        let path = grant
            .paths
            .get_mut(index)
            .ok_or("Invalid dropped file index")?
            .take()
            .ok_or("Dropped file already consumed")?;
        grant.remaining -= 1;
        // A large batch can be processed for longer than the TTL as long as reads keep arriving.
        grant.last_used = now;
        if grant.remaining == 0 {
            self.batches.remove(drop_id);
        }
        Ok(path)
    }
}

/// Installed on the main child webview only, not on the containing window or browser panes.
pub fn on_webview_event(app: &AppHandle, event: &WebviewEvent) {
    let WebviewEvent::DragDrop(DragDropEvent::Drop { paths, position }) = event else {
        return;
    };
    let state = app.state::<DropFilesState>();
    let drop = state.0.lock().record(paths, *position, Instant::now());
    // The native grant exists before JavaScript can receive this event and request image bytes.
    if let Err(err) = app.emit_to(
        EventTarget::webview(crate::window::MAIN),
        FILE_DROP_EVENT,
        &drop,
    ) {
        state.0.lock().batches.remove(&drop.drop_id);
        eprintln!("omp-desktop: cannot emit file drop: {err}");
    }
}

/// Consumes the indexed native grant before starting I/O. Success is a binary IPC response.
#[tauri::command]
pub async fn read_dropped_image(
    app: AppHandle,
    drop_id: String,
    index: usize,
) -> Result<tauri::ipc::Response, String> {
    let path = app
        .state::<DropFilesState>()
        .0
        .lock()
        .take(&drop_id, index, Instant::now())?;
    tauri::async_runtime::spawn_blocking(move || read_image(&path))
        .await
        .map_err(|err| err.to_string())?
        .map(tauri::ipc::Response::new)
}

#[derive(Clone, Copy)]
enum ImageFormat {
    Png,
    Jpeg,
    Gif,
    Webp,
}

impl ImageFormat {
    fn from_path(path: &Path) -> Option<Self> {
        let extension = path.extension()?.to_str()?;
        if extension.eq_ignore_ascii_case("png") {
            Some(Self::Png)
        } else if extension.eq_ignore_ascii_case("jpg") || extension.eq_ignore_ascii_case("jpeg") {
            Some(Self::Jpeg)
        } else if extension.eq_ignore_ascii_case("gif") {
            Some(Self::Gif)
        } else if extension.eq_ignore_ascii_case("webp") {
            Some(Self::Webp)
        } else {
            None
        }
    }

    fn matches(self, bytes: &[u8]) -> bool {
        match self {
            Self::Png => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
            Self::Jpeg => bytes.starts_with(b"\xff\xd8\xff"),
            Self::Gif => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
            Self::Webp => {
                bytes.starts_with(b"RIFF")
                    && bytes.get(8..12) == Some(b"WEBP")
                    && matches!(bytes.get(12..16), Some(b"VP8 " | b"VP8L" | b"VP8X"))
            }
        }
    }
}

pub(crate) fn supported_image(bytes: &[u8]) -> bool {
    use ImageFormat::*;
    [Png, Jpeg, Gif, Webp]
        .iter()
        .any(|kind| kind.matches(bytes))
}

/// Callers must authorize the path first (native drop grant or confined workspace path).
pub(crate) fn read_image(path: &Path) -> Result<Vec<u8>, String> {
    if !path.is_absolute() {
        return Err("Dropped file path is not absolute".into());
    }
    let format = ImageFormat::from_path(path).ok_or("Unsupported dropped image type")?;
    let file = File::open(path).map_err(|err| err.to_string())?;
    let metadata = file.metadata().map_err(|err| err.to_string())?;
    if !metadata.is_file() {
        return Err("Dropped image must be a regular file".into());
    }
    let bytes = read_bounded(&file, metadata.len())?;
    // Recheck the same open file, including a growth that occurs as the bounded read reaches EOF.
    if file.metadata().map_err(|err| err.to_string())?.len() > MAX_IMAGE_BYTES {
        return Err("Dropped image exceeds the 5 MiB limit".into());
    }
    if !format.matches(&bytes) {
        return Err("Dropped image contents do not match its supported image type".into());
    }
    Ok(bytes)
}

fn read_bounded(reader: impl Read, expected_len: u64) -> Result<Vec<u8>, String> {
    if expected_len > MAX_IMAGE_BYTES {
        return Err("Dropped image exceeds the 5 MiB limit".into());
    }
    // One sentinel byte catches growth without ever reading an unbounded file into memory.
    let mut bytes = Vec::with_capacity(expected_len as usize + 1);
    reader
        .take(MAX_IMAGE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|err| err.to_string())?;
    if bytes.len() as u64 > MAX_IMAGE_BYTES {
        return Err("Dropped image exceeds the 5 MiB limit".into());
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{self, Cursor};

    fn record(grants: &mut DropGrants, paths: &[PathBuf], now: Instant) -> FileDrop {
        grants.record(paths, PhysicalPosition::new(123.0, 456.0), now)
    }

    fn temp_root(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("omp-drop-{name}-{}", std::process::id()));
        std::fs::create_dir(&root).unwrap();
        root
    }

    #[test]
    fn authorization_rejects_unknown_invalid_and_consumed_entries() {
        let mut grants = DropGrants::default();
        let now = Instant::now();
        let paths = [PathBuf::from("first.png"), PathBuf::from("second.png")];
        assert!(grants.take("not-a-drop", 0, now).is_err());
        let drop = record(&mut grants, &paths, now);
        assert!(grants.take(&drop.drop_id, 2, now).is_err());
        assert_eq!(grants.take(&drop.drop_id, 0, now).unwrap(), paths[0]);
        assert!(grants.take(&drop.drop_id, 0, now).is_err());
        assert_eq!(grants.take(&drop.drop_id, 1, now).unwrap(), paths[1]);
        assert!(grants.take(&drop.drop_id, 1, now).is_err());
        assert!(grants.batches.is_empty());
    }

    #[test]
    fn rapid_batches_preserve_original_indices() {
        let mut grants = DropGrants::default();
        let now = Instant::now();
        let paths: Vec<_> = (0..64)
            .map(|index| PathBuf::from(format!("{index}.png")))
            .collect();
        let first = record(&mut grants, &paths, now);
        let second = record(&mut grants, &[PathBuf::from("new.png")], now);
        assert_ne!(first.drop_id, second.drop_id);
        assert_eq!(
            grants.take(&second.drop_id, 0, now).unwrap(),
            PathBuf::from("new.png")
        );
        for index in (0..paths.len()).rev() {
            assert_eq!(
                grants.take(&first.drop_id, index, now).unwrap(),
                paths[index]
            );
        }
        assert!(grants.batches.is_empty());
    }

    #[test]
    fn idle_grants_expire_but_active_large_batches_refresh_their_ttl() {
        let mut grants = DropGrants::default();
        let now = Instant::now();
        let paths = [PathBuf::from("first.png"), PathBuf::from("second.png")];
        let stale = record(&mut grants, &paths, now);
        let active = record(&mut grants, &paths, now);
        let almost_expired = now + GRANT_IDLE_TTL - Duration::from_secs(1);
        assert_eq!(
            grants.take(&active.drop_id, 0, almost_expired).unwrap(),
            paths[0]
        );
        let later = now + GRANT_IDLE_TTL + Duration::from_secs(1);
        assert!(grants.take(&stale.drop_id, 0, later).is_err());
        assert_eq!(grants.take(&active.drop_id, 1, later).unwrap(), paths[1]);
        let old = record(&mut grants, &paths, later);
        record(&mut grants, &[], later + GRANT_IDLE_TTL);
        assert!(!grants.batches.contains_key(&old.drop_id));
    }

    #[test]
    fn supported_signatures_match_only_their_image_extensions() {
        let signatures: &[(&str, &[u8])] = &[
            ("PNG", b"\x89PNG\r\n\x1a\n"),
            ("jpg", b"\xff\xd8\xff"),
            ("JPEG", b"\xff\xd8\xff"),
            ("gif", b"GIF87a"),
            ("GIF", b"GIF89a"),
            ("webp", b"RIFF\x00\x00\x00\x00WEBPVP8 "),
            ("WEBP", b"RIFF\x00\x00\x00\x00WEBPVP8L"),
            ("webp", b"RIFF\x00\x00\x00\x00WEBPVP8X"),
        ];
        for (extension, bytes) in signatures {
            let format =
                ImageFormat::from_path(&PathBuf::from(format!("image.{extension}"))).unwrap();
            assert!(format.matches(bytes), "{extension}");
            assert!(!format.matches(b"not an image"));
            assert!(!format.matches(&bytes[..2]));
        }
        assert!(!ImageFormat::Png.matches(b"GIF89a"));
        assert!(!ImageFormat::Gif.matches(b"\x89PNG\r\n\x1a\n"));
        assert!(!ImageFormat::Webp.matches(b"RIFF\x00\x00\x00\x00WAVEPfmt"));
        assert!(!ImageFormat::Webp.matches(b"RIFF\x00\x00\x00\x00WEBPxxxx"));
        assert!(ImageFormat::from_path(Path::new("image.svg")).is_none());
        assert!(ImageFormat::from_path(Path::new("image")).is_none());
    }

    #[test]
    fn bounded_read_accepts_limit_and_rejects_growth_and_io_errors() {
        let at_limit = vec![0; MAX_IMAGE_BYTES as usize];
        assert_eq!(
            read_bounded(Cursor::new(&at_limit), MAX_IMAGE_BYTES).unwrap(),
            at_limit
        );
        assert!(read_bounded(io::empty(), MAX_IMAGE_BYTES + 1).is_err());
        let grown = vec![0; MAX_IMAGE_BYTES as usize + 2];
        let mut cursor = Cursor::new(&grown);
        assert!(read_bounded(&mut cursor, 8).is_err());
        assert_eq!(cursor.position(), MAX_IMAGE_BYTES + 1);
        struct FailedRead;
        impl Read for FailedRead {
            fn read(&mut self, _buffer: &mut [u8]) -> io::Result<usize> {
                Err(io::Error::other("read failed"))
            }
        }
        assert_eq!(read_bounded(FailedRead, 8).unwrap_err(), "read failed");
    }

    #[test]
    fn file_reader_rejects_missing_nonregular_oversize_and_mismatched_files() {
        let root = temp_root("files");
        let png = root.join("image.png");
        std::fs::write(&png, b"\x89PNG\r\n\x1a\n").unwrap();
        assert_eq!(read_image(&png).unwrap(), b"\x89PNG\r\n\x1a\n");
        let mismatch = root.join("fake.png");
        std::fs::write(&mismatch, b"GIF89a").unwrap();
        assert!(read_image(&mismatch).is_err());
        let directory = root.join("directory.png");
        std::fs::create_dir(&directory).unwrap();
        assert!(read_image(&directory).is_err());
        assert!(read_image(&root.join("missing.png")).is_err());
        assert!(read_image(Path::new("relative.png")).is_err());
        let oversized = root.join("large.png");
        File::create(&oversized)
            .unwrap()
            .set_len(MAX_IMAGE_BYTES + 1)
            .unwrap();
        assert!(read_image(&oversized).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }
}
