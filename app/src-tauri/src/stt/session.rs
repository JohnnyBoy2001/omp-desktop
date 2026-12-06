//! One dictation: audio messages in (from the microphone, or a test), [`Event`]s out. The model is loaded per
//! dictation and released when it ends. Exactly one [`Event::Stopped`] is emitted, always last, after the final text
//! of the segment in progress.

use std::path::Path;
use std::sync::mpsc::{Receiver, TryRecvError};

use sherpa_onnx::LinearResampler;

use super::pipeline::{self, Engine, Output, Pipeline, SAMPLE_RATE};

/// Input to a running dictation.
pub enum Msg {
    /// Mono samples at the session's input rate.
    Audio(Vec<f32>),
    /// Fatal capture error (user-readable).
    Error(String),
    /// New idle timeout (`None` = none), counted from the last detected speech.
    IdleTimeout(Option<u64>),
    Stop,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    Partial(String),
    Final(String),
    Level(f32),
    Stopped {
        reason: &'static str,
        error: Option<String>,
    },
}

/// Level events: one per 50 ms of audio at most (~20 Hz).
const LEVEL_EVERY: usize = SAMPLE_RATE as usize / 20;

/// Runs until [`Msg::Stop`] (`user`), `idle_timeout_ms` (or the latest [`Msg::IdleTimeout`]) without speech
/// (`silence`), a capture or model error, or the sender going away (`user`).
pub fn run(
    model_dir: &Path,
    input_rate: u32,
    idle_timeout_ms: Option<u64>,
    rx: Receiver<Msg>,
    emit: &mut dyn FnMut(Event),
) {
    let (reason, error) = match dictate(model_dir, input_rate, idle_timeout_ms, rx, emit) {
        Ok(reason) => (reason, None),
        Err(e) => ("error", Some(e)),
    };
    emit(Event::Stopped { reason, error });
}

fn dictate(
    model_dir: &Path,
    input_rate: u32,
    idle_timeout_ms: Option<u64>,
    rx: Receiver<Msg>,
    emit: &mut dyn FnMut(Event),
) -> Result<&'static str, String> {
    let engine = Engine::load(model_dir)?;
    let resampler = match input_rate {
        SAMPLE_RATE => None,
        rate => Some(
            i32::try_from(rate)
                .ok()
                .and_then(|rate| LinearResampler::create(rate, SAMPLE_RATE as i32))
                .ok_or_else(|| format!("Unsupported microphone sample rate {rate} Hz"))?,
        ),
    };
    let idle_samples = |ms: Option<u64>| {
        ms.map(|ms| usize::try_from(ms * u64::from(SAMPLE_RATE) / 1000).unwrap_or(usize::MAX))
    };
    let mut idle = idle_samples(idle_timeout_ms);
    let mut pipeline = Pipeline::new(&engine)?;
    let mut out = Vec::new();
    let mut level_buf = Vec::with_capacity(LEVEL_EVERY);
    let emit_outputs = |out: &mut Vec<Output>, emit: &mut dyn FnMut(Event)| {
        for o in out.drain(..) {
            emit(match o {
                Output::Partial(text) => Event::Partial(text),
                Output::Final(text) => Event::Final(text),
            });
        }
    };
    let ended = loop {
        // Block for one message, then take everything queued: a backlog (model load, slow decode) is fed in one go.
        let mut batch = Vec::new();
        let mut end = None;
        let mut next = rx.recv().ok();
        loop {
            match next {
                Some(Msg::Audio(samples)) => batch.extend_from_slice(&samples),
                Some(Msg::IdleTimeout(ms)) => idle = idle_samples(ms),
                Some(Msg::Error(e)) => {
                    end = Some(Err(e));
                    break;
                }
                Some(Msg::Stop) | None => {
                    end = Some(Ok("user"));
                    break;
                }
            }
            next = match rx.try_recv() {
                Ok(msg) => Some(msg),
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => None,
            };
        }
        let samples = match &resampler {
            Some(r) => r.resample(&batch, end.is_some()),
            None => batch,
        };
        let mut last_level = None;
        for chunk in samples.chunks(LEVEL_EVERY) {
            level_buf.extend_from_slice(chunk);
            if level_buf.len() >= LEVEL_EVERY {
                last_level = Some(pipeline::level(&level_buf));
                level_buf.clear();
            }
        }
        if let Some(level) = last_level {
            emit(Event::Level(level));
        }
        pipeline.feed(&samples, &mut out);
        emit_outputs(&mut out, emit);
        if let Some(end) = end {
            break end;
        }
        if idle.is_some_and(|idle| pipeline.silence_samples() >= idle) {
            break Ok("silence");
        }
    };
    pipeline.finish(&mut out);
    emit_outputs(&mut out, emit);
    ended
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    use super::*;
    use crate::stt::pipeline::{VALIDATION_WAV, decode_wav, validation_passes};

    /// Streams `audio` (16 kHz) in 20 ms chunks at twice real time, then sends `Stop` if `stop` is set. The first
    /// 100 ms (silence) go alone and streaming waits for their level event: the model has loaded then, so a slow load
    /// (a busy machine) cannot turn the whole clip into one backlog batch without partials. `idle_change` is sent as
    /// [`Msg::IdleTimeout`] right after that level event.
    fn dictate_clip(
        dir: &Path,
        audio: Vec<f32>,
        idle_timeout_ms: Option<u64>,
        idle_change: Option<Option<u64>>,
        stop: bool,
    ) -> Vec<Event> {
        let (tx, rx) = mpsc::channel();
        let (event_tx, event_rx) = mpsc::channel();
        let dir = dir.to_owned();
        let worker = std::thread::spawn(move || {
            run(&dir, SAMPLE_RATE, idle_timeout_ms, rx, &mut |e| {
                let _ = event_tx.send(e);
            });
        });
        let (first, rest) = audio.split_at(SAMPLE_RATE as usize / 10);
        tx.send(Msg::Audio(first.to_vec())).unwrap();
        let mut events = vec![event_rx.recv_timeout(Duration::from_secs(120)).unwrap()];
        assert!(matches!(events[0], Event::Level(_)), "{events:?}");
        if let Some(ms) = idle_change {
            tx.send(Msg::IdleTimeout(ms)).unwrap();
        }
        for chunk in rest.chunks(320) {
            if tx.send(Msg::Audio(chunk.to_vec())).is_err() {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        if stop {
            let _ = tx.send(Msg::Stop);
        }
        let started = Instant::now();
        worker.join().unwrap();
        eprintln!("stopped {:?} after the last chunk", started.elapsed());
        events.extend(event_rx.try_iter());
        events
            .into_iter()
            .filter(|e| !matches!(e, Event::Level(_)))
            .inspect(|e| eprintln!("{e:?}"))
            .collect()
    }

    /// Partials, then one final matching the clip, then `Stopped` with `reason`, nothing else.
    fn assert_dictation(events: &[Event], reason: &'static str) {
        let first_final = events
            .iter()
            .position(|e| matches!(e, Event::Final(_)))
            .expect("a final");
        assert!(
            first_final > 0,
            "partials come before the final: {events:?}"
        );
        assert!(
            events[..first_final]
                .iter()
                .all(|e| matches!(e, Event::Partial(_)))
        );
        let Event::Final(text) = &events[first_final] else {
            unreachable!()
        };
        assert!(validation_passes(text), "final {text:?}");
        assert_eq!(
            &events[first_final + 1..],
            &[Event::Stopped {
                reason,
                error: None
            }],
            "stopped comes last, exactly once"
        );
    }

    /// The validation clip through the whole dictation loop (VAD, partial re-decodes, final, stop ordering).
    ///
    /// Needs the speech model: point `OMP_DESKTOP_STT_TEST_MODEL_DIR` at a `parakeet-tdt-0.6b-v2-int8` folder (an
    /// absolute path under `.spike-tmp\`; a missing model is downloaded and verified there first, about 461 MB) and run
    /// `cargo test -p omp-desktop --lib stt -- --ignored --nocapture` (docs/development.md).
    #[test]
    #[ignore = "needs the speech model (OMP_DESKTOP_STT_TEST_MODEL_DIR); downloads it when missing"]
    fn dictation_streams_partials_then_final_then_stopped() {
        let dir = std::path::PathBuf::from(
            std::env::var_os("OMP_DESKTOP_STT_TEST_MODEL_DIR")
                .expect("set OMP_DESKTOP_STT_TEST_MODEL_DIR to a parakeet-tdt-0.6b-v2-int8 folder"),
        );
        if crate::stt::model::installed_size(&dir).is_none() {
            let started = Instant::now();
            let cancel = std::sync::atomic::AtomicBool::new(false);
            crate::stt::model::download(&dir, &cancel, &mut |_, _, _| {}, || {}).unwrap();
            eprintln!("model download + install: {:?}", started.elapsed());
        }
        let started = Instant::now();
        let engine = Engine::load(&dir).unwrap();
        eprintln!("model load: {:?}", started.elapsed());
        let (_, clip) = decode_wav(VALIDATION_WAV).unwrap();
        let started = Instant::now();
        let offline = engine.transcribe(&clip);
        eprintln!(
            "one-shot decode of the {:.1} s clip: {:?} → {offline:?}",
            clip.len() as f64 / f64::from(SAMPLE_RATE),
            started.elapsed()
        );
        assert!(validation_passes(&offline), "transcript {offline:?}");
        drop(engine);

        let half_second = vec![0.0; SAMPLE_RATE as usize / 2];
        let three_seconds = vec![0.0; 3 * SAMPLE_RATE as usize];
        // Speech, then a pause: the VAD ends the segment, then the idle timeout stops dictation.
        let mut audio = half_second.clone();
        audio.extend_from_slice(&clip);
        audio.extend_from_slice(&three_seconds);
        let events = dictate_clip(&dir, audio.clone(), Some(1_500), None, false);
        assert_dictation(&events, "silence");

        // The same audio with the idle timeout lifted while running: only `Stop` ends it.
        let events = dictate_clip(&dir, audio, Some(1_500), Some(None), true);
        assert_dictation(&events, "user");

        // Stop while still speaking: the segment in progress is flushed as the final before `Stopped`.
        let mut audio = half_second;
        audio.extend_from_slice(&clip);
        assert_dictation(&dictate_clip(&dir, audio, None, None, true), "user");
    }
}
