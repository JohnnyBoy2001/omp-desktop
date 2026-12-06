//! Speech-to-text dictation in the GUI process: model management, microphone capture and NVIDIA Parakeet TDT + Silero
//! VAD inference (sherpa-onnx, CPU). Audio never leaves memory. Commands and events: docs/gui.md (speech-to-text).

mod capture;
mod model;
mod pipeline;
mod session;

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Sender};
use std::thread::JoinHandle;

use parking_lot::Mutex;
use serde::Serialize;
use tauri::{AppHandle, Emitter, EventTarget, Manager, State};

use session::{Event, Msg};

const DOWNLOAD_EVENT: &str = "stt://download";
const PARTIAL_EVENT: &str = "stt://partial";
const FINAL_EVENT: &str = "stt://final";
const LEVEL_EVENT: &str = "stt://level";
const STOPPED_EVENT: &str = "stt://stopped";

#[derive(Default)]
pub struct SttState {
    /// Cancel flag of the running download.
    download: Mutex<Option<Arc<AtomicBool>>>,
    /// The running dictation. Start/stop hold this lock across the whole switch, so they never interleave.
    active: Mutex<Option<Active>>,
    /// Bumped per dictation, so a finished worker only clears its own entry.
    generation: AtomicU64,
}

struct Active {
    generation: u64,
    tx: Sender<Msg>,
    worker: JoinHandle<()>,
}

impl SttState {
    /// Stops the running dictation (reason `user`) and waits until its final text and `stt://stopped` are emitted.
    fn stop(&self) {
        let mut active = self.active.lock();
        stop_active(&mut active);
    }
}

fn stop_active(active: &mut Option<Active>) {
    if let Some(Active { tx, worker, .. }) = active.take() {
        let _ = tx.send(Msg::Stop);
        let _ = worker.join();
    }
}

fn model_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(model::model_dir(&crate::window::gui_data_dir(app)?))
}

fn emit<S: Serialize + Clone>(app: &AppHandle, event: &str, payload: S) {
    let _ = app.emit_to(EventTarget::webview(crate::window::MAIN), event, payload);
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    state: &'static str,
    model_dir: String,
    size_bytes: Option<u64>,
    download_bytes: u64,
}

#[tauri::command]
pub async fn stt_status(app: AppHandle) -> Result<Status, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = model_dir(&app)?;
        let downloading = app.state::<SttState>().download.lock().is_some();
        let size_bytes = model::installed_size(&dir);
        Ok(Status {
            state: match (downloading, size_bytes) {
                (true, _) => "downloading",
                (false, Some(_)) => "ready",
                (false, None) => "missing",
            },
            model_dir: dir.to_string_lossy().into_owned(),
            size_bytes,
            download_bytes: model::DOWNLOAD_BYTES,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct DownloadProgress<'a> {
    phase: &'a str,
    received: u64,
    total: u64,
    error: Option<&'a str>,
}

/// Downloads and installs the model (replacing an installed one only once the new one is verified). Progress goes
/// out as `stt://download`; resolves when installed, rejects on error or cancel.
#[tauri::command]
pub async fn stt_download(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<SttState>();
        let cancel = {
            let mut download = state.download.lock();
            if download.is_some() {
                return Err("A model download is already running".to_owned());
            }
            download.insert(Arc::new(AtomicBool::new(false))).clone()
        };
        let result = model_dir(&app).and_then(|dir| {
            // Progress events at most every 256 KiB per phase (the UI cannot use more).
            let mut last = ("", 0u64);
            let mut progress = |phase: &'static str, received: u64, total: u64| {
                if phase != last.0 || received >= last.1 + 256 * 1024 || received == total {
                    last = (phase, received);
                    emit(
                        &app,
                        DOWNLOAD_EVENT,
                        DownloadProgress {
                            phase,
                            received,
                            total,
                            error: None,
                        },
                    );
                }
            };
            model::download(&dir, &cancel, &mut progress, || state.stop())
        });
        *state.download.lock() = None;
        let (phase, error) = match &result {
            Ok(()) => ("done", None),
            Err(e) if cancel.load(Ordering::Relaxed) => ("cancelled", Some(e.as_str())),
            Err(e) => ("error", Some(e.as_str())),
        };
        let total = model::DOWNLOAD_BYTES;
        let received = if phase == "done" { total } else { 0 };
        emit(
            &app,
            DOWNLOAD_EVENT,
            DownloadProgress {
                phase,
                received,
                total,
                error,
            },
        );
        result.map_err(|e| {
            if cancel.load(Ordering::Relaxed) {
                model::CANCELLED.to_owned()
            } else {
                e
            }
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn stt_cancel_download(state: State<'_, SttState>) {
    if let Some(cancel) = state.download.lock().as_ref() {
        cancel.store(true, Ordering::Relaxed);
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Validation {
    ok: bool,
    transcript: String,
    expected: String,
    mic_available: bool,
    error: Option<String>,
}

/// Transcribes the bundled clip and checks for a microphone; `ok` needs both.
#[tauri::command]
pub async fn stt_validate(app: AppHandle) -> Result<Validation, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = model_dir(&app)?;
        let mic_available = capture::mic_available();
        let transcript = model::installed_size(&dir)
            .ok_or_else(|| "The speech model is not downloaded.".to_owned())
            .and_then(|_| pipeline::Engine::load(&dir))
            .and_then(|engine| {
                let (_, samples) = pipeline::decode_wav(pipeline::VALIDATION_WAV)?;
                Ok(engine.transcribe(&samples))
            });
        let (transcript, error) = match transcript {
            Ok(t) if !pipeline::validation_passes(&t) => (
                t,
                Some(
                    "The speech model did not transcribe the test clip correctly. Re-download it."
                        .to_owned(),
                ),
            ),
            Ok(t) if !mic_available => (
                t,
                Some("No microphone found. Connect one and try again.".to_owned()),
            ),
            Ok(t) => (t, None),
            Err(e) => (String::new(), Some(e)),
        };
        Ok(Validation {
            ok: error.is_none(),
            transcript,
            expected: pipeline::VALIDATION_TEXT.to_owned(),
            mic_available,
            error,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Stops any dictation, then removes the model folder.
#[tauri::command]
pub async fn stt_delete_model(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<SttState>();
        if state.download.lock().is_some() {
            return Err("Cancel the running download first".to_owned());
        }
        state.stop();
        model::delete(&model_dir(&app)?)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn stt_list_mics() -> Result<Vec<capture::Mic>, String> {
    tauri::async_runtime::spawn_blocking(capture::list_mics)
        .await
        .map_err(|e| e.to_string())?
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct TextPayload<'a> {
    session_id: &'a str,
    text: &'a str,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct LevelPayload<'a> {
    session_id: &'a str,
    level: f32,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct StoppedPayload<'a> {
    session_id: &'a str,
    reason: &'a str,
    error: Option<&'a str>,
}

/// Starts dictation for `session_id` from `mic_id` (`null` = Windows default). A running dictation (any session) is
/// stopped first. Rejects with a user-readable message when the model is missing or the microphone cannot be opened;
/// later failures end the dictation with `stt://stopped` reason `error`.
#[tauri::command]
pub async fn stt_start(
    app: AppHandle,
    session_id: String,
    mic_id: Option<String>,
    idle_timeout_ms: Option<u64>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<SttState>();
        let mut active = state.active.lock();
        stop_active(&mut active);
        let dir = model_dir(&app)?;
        if model::installed_size(&dir).is_none() {
            return Err(
                "The speech model is not downloaded. Set it up in Settings › Speech.".to_owned(),
            );
        }
        let generation = state.generation.fetch_add(1, Ordering::Relaxed) + 1;
        let (tx, rx) = mpsc::channel();
        let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<(), String>>(1);
        let capture_tx = tx.clone();
        let worker_app = app.clone();
        // The cpal stream lives on this thread for the whole dictation.
        let worker = std::thread::Builder::new()
            .name("stt-dictation".into())
            .spawn(move || {
                let capture = match capture::open(mic_id.as_deref(), capture_tx) {
                    Ok(capture) => {
                        let _ = ready_tx.send(Ok(()));
                        capture
                    }
                    Err(e) => {
                        let _ = ready_tx.send(Err(e));
                        return;
                    }
                };
                let app = worker_app;
                let sid = session_id.as_str();
                session::run(
                    &dir,
                    capture.sample_rate,
                    idle_timeout_ms,
                    rx,
                    &mut |event| match event {
                        Event::Partial(text) => emit(
                            &app,
                            PARTIAL_EVENT,
                            TextPayload {
                                session_id: sid,
                                text: &text,
                            },
                        ),
                        Event::Final(text) => emit(
                            &app,
                            FINAL_EVENT,
                            TextPayload {
                                session_id: sid,
                                text: &text,
                            },
                        ),
                        Event::Level(level) => emit(
                            &app,
                            LEVEL_EVENT,
                            LevelPayload {
                                session_id: sid,
                                level,
                            },
                        ),
                        Event::Stopped { reason, error } => emit(
                            &app,
                            STOPPED_EVENT,
                            StoppedPayload {
                                session_id: sid,
                                reason,
                                error: error.as_deref(),
                            },
                        ),
                    },
                );
                drop(capture);
                // Ended on its own (silence, error): forget it unless a stop already took it or a newer one runs.
                if let Some(mut active) = app.state::<SttState>().active.try_lock()
                    && active.as_ref().is_some_and(|a| a.generation == generation)
                {
                    *active = None;
                }
            })
            .map_err(|e| format!("Could not start dictation: {e}"))?;
        match ready_rx.recv() {
            Ok(Ok(())) => {
                *active = Some(Active {
                    generation,
                    tx,
                    worker,
                });
                Ok(())
            }
            Ok(Err(e)) => {
                let _ = worker.join();
                Err(e)
            }
            Err(_) => {
                let _ = worker.join();
                Err("Could not open the microphone".to_owned())
            }
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Stops dictation (idempotent); resolves after the final text and `stt://stopped` are emitted.
#[tauri::command]
pub async fn stt_stop(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || app.state::<SttState>().stop())
        .await
        .map_err(|e| e.to_string())
}

/// Changes the running dictation's idle timeout (`null` = none), counted from its last detected speech; a no-op
/// when nothing runs.
#[tauri::command]
pub async fn stt_set_idle_timeout(
    app: AppHandle,
    idle_timeout_ms: Option<u64>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(active) = app.state::<SttState>().active.lock().as_ref() {
            let _ = active.tx.send(Msg::IdleTimeout(idle_timeout_ms));
        }
    })
    .await
    .map_err(|e| e.to_string())
}
