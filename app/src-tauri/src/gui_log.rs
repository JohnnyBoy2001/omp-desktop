//! `gui.log`: diagnostics lines from the UI (`app/src/host/guiLog.ts`), appended to
//! `<gui data dir>\logs\gui.log` ([`crate::window::gui_data_dir`]). The file rotates to `gui.log.1` once it exceeds
//! [`MAX_LOG_BYTES`], checked when it is opened and before every write, like the host's `host.log`.

use std::fs::{File, OpenOptions};
use std::io::{self, Write};
use std::path::Path;
use std::sync::{Mutex, PoisonError};

use tauri::{AppHandle, Manager};

const MAX_LOG_BYTES: u64 = 5 * 1024 * 1024;
/// Longest line kept, in bytes (without the newline); longer lines are cut at a char boundary.
const MAX_LINE_BYTES: usize = 2 * 1024;
const LOG_NAME: &str = "gui.log";
const ROTATED_NAME: &str = "gui.log.1";

/// The open `gui.log`; `None` until the first line, or after a write failed (the next line reopens it).
#[derive(Default)]
pub struct GuiLogState(Mutex<Option<LogFile>>);

struct LogFile {
    file: File,
    /// Current file size: the size at open plus every byte written since.
    len: u64,
}

impl LogFile {
    /// Opens `path` for appending, first moving it to `gui.log.1` (replacing an older one) when it is over the cap.
    /// A failed move is an error: an oversized log is never appended to.
    fn open(path: &Path) -> io::Result<Self> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        if std::fs::metadata(path).is_ok_and(|m| m.len() > MAX_LOG_BYTES) {
            std::fs::rename(path, path.with_file_name(ROTATED_NAME))?;
        }
        let file = OpenOptions::new().create(true).append(true).open(path)?;
        let len = file.metadata()?.len();
        Ok(Self { file, len })
    }

    fn write_line(&mut self, line: &str) -> io::Result<()> {
        self.file.write_all(line.as_bytes())?;
        self.len += line.len() as u64;
        Ok(())
    }
}

/// `line` without CR/LF, cut to [`MAX_LINE_BYTES`], plus the terminating newline.
fn clean_line(line: &str) -> String {
    let mut out = String::with_capacity(line.len().min(MAX_LINE_BYTES) + 1);
    for ch in line.chars().filter(|c| !matches!(c, '\r' | '\n')) {
        if out.len() + ch.len_utf8() > MAX_LINE_BYTES {
            break;
        }
        out.push(ch);
    }
    out.push('\n');
    out
}

impl GuiLogState {
    fn append(&self, app: &AppHandle, line: &str) -> Result<(), String> {
        let line = clean_line(line);
        // Held across the write so concurrent lines never interleave.
        let mut slot = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        // An oversized file is closed first so `open` can rename it (and the path is only resolved on open).
        let mut log = match slot.take() {
            Some(log) if log.len <= MAX_LOG_BYTES => log,
            _ => {
                let path = crate::window::gui_data_dir(app)?
                    .join("logs")
                    .join(LOG_NAME);
                LogFile::open(&path).map_err(|e| e.to_string())?
            }
        };
        log.write_line(&line).map_err(|e| e.to_string())?;
        *slot = Some(log);
        Ok(())
    }
}

/// Appends one diagnostics line to `gui.log` (file I/O off the main thread). The UI falls back to the console on error.
#[tauri::command]
pub async fn gui_log(app: AppHandle, line: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || app.state::<GuiLogState>().append(&app, &line))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clean_line_strips_newlines_and_caps_at_a_char_boundary() {
        assert_eq!(clean_line("a\r\nb\nc"), "abc\n");
        let long = "é".repeat(MAX_LINE_BYTES); // 2 bytes each
        let cleaned = clean_line(&long);
        assert_eq!(cleaned.len(), MAX_LINE_BYTES + 1);
        assert!(cleaned.ends_with("é\n"));
        let odd = format!("x{long}");
        assert_eq!(clean_line(&odd).len(), MAX_LINE_BYTES); // 1 + 1023 * 2 bytes, then '\n'
    }

    #[test]
    fn open_rotates_an_oversized_log_and_tracks_its_size() {
        let dir = std::env::temp_dir().join(format!("omp-gui-log-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join("logs").join(LOG_NAME);
        let mut log = LogFile::open(&path).unwrap();
        assert_eq!(log.len, 0);
        log.write_line("first\n").unwrap();
        assert_eq!(log.len, 6);
        drop(log);
        assert_eq!(LogFile::open(&path).unwrap().len, 6);

        std::fs::write(&path, vec![b'x'; MAX_LOG_BYTES as usize + 1]).unwrap();
        std::fs::write(path.with_file_name(ROTATED_NAME), "old").unwrap();
        let log = LogFile::open(&path).unwrap();
        assert_eq!(log.len, 0);
        assert_eq!(
            std::fs::metadata(path.with_file_name(ROTATED_NAME))
                .unwrap()
                .len(),
            MAX_LOG_BYTES + 1
        );
        drop(log);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn open_fails_without_appending_when_rotation_fails() {
        let dir = std::env::temp_dir().join(format!("omp-gui-log-stuck-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join("logs").join(LOG_NAME);
        // A non-empty directory named `gui.log.1` cannot be replaced by a file rename.
        let rotated = path.with_file_name(ROTATED_NAME);
        std::fs::create_dir_all(&rotated).unwrap();
        std::fs::write(rotated.join("keep"), "x").unwrap();
        std::fs::write(&path, vec![b'x'; MAX_LOG_BYTES as usize + 1]).unwrap();

        assert!(LogFile::open(&path).is_err());
        assert_eq!(std::fs::metadata(&path).unwrap().len(), MAX_LOG_BYTES + 1);
        assert!(rotated.join("keep").is_file());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
