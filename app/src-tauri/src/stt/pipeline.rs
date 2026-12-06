//! Speech → text on 16 kHz mono samples, independent of where the audio comes from: Silero VAD segments the stream,
//! NVIDIA Parakeet TDT decodes. While speech is ongoing the current segment is re-decoded every [`PARTIAL_EVERY`]
//! samples of new audio (a provisional partial); at a VAD segment end it is decoded once more as final text. All timing
//! is in samples, so a test feeding a WAV behaves like a live microphone.

use std::path::Path;

use sherpa_onnx::{
    OfflineRecognizer, OfflineRecognizerConfig, OfflineTransducerModelConfig, VadModelConfig,
    VoiceActivityDetector,
};

use super::model;

pub const SAMPLE_RATE: u32 = 16_000;
/// Silero VAD window (fixed by the model).
const WINDOW: usize = 512;
/// Partial re-decode cadence: 300 ms of new audio.
const PARTIAL_EVERY: usize = SAMPLE_RATE as usize * 3 / 10;
/// Audio kept before detected speech so the first word is not clipped from partials (VAD reports speech late).
const PRE_ROLL: usize = 10 * WINDOW;

/// Validation clip: LibriSpeech test-clean `1089-134686-0000` (16 kHz mono PCM16, 6.6 s). LibriSpeech is
/// CC BY 4.0 (Vassil Panayotov, Guoguo Chen, Daniel Povey, Sanjeev Khudanpur; https://www.openslr.org/12), built from
/// public-domain LibriVox recordings.
pub const VALIDATION_WAV: &[u8] = include_bytes!("validation-librispeech-1089-134686-0000.wav");
pub const VALIDATION_TEXT: &str = "after early nightfall the yellow lamps would light up here and there the squalid quarter of the brothels";
/// Share of expected words the validation transcript must contain, in order.
const VALIDATION_MIN_MATCH: f64 = 0.8;

/// The loaded recognizer plus the VAD model path (a VAD is created per dictation: it carries stream state).
pub struct Engine {
    recognizer: OfflineRecognizer,
    vad_model: String,
}

impl Engine {
    /// Loads the model from `dir` (CPU only).
    pub fn load(dir: &Path) -> Result<Self, String> {
        let file = |name: &str| Some(dir.join(name).to_string_lossy().into_owned());
        let mut config = OfflineRecognizerConfig::default();
        config.model_config.transducer = OfflineTransducerModelConfig {
            encoder: file(model::ENCODER),
            decoder: file(model::DECODER),
            joiner: file(model::JOINER),
        };
        config.model_config.tokens = file(model::TOKENS);
        config.model_config.model_type = Some("nemo_transducer".into());
        config.model_config.provider = Some("cpu".into());
        config.model_config.num_threads =
            std::thread::available_parallelism().map_or(2, |n| (n.get() / 2).clamp(1, 4)) as i32;
        let recognizer = OfflineRecognizer::create(&config)
            .ok_or("The speech model could not be loaded. Re-download it in Settings › Speech.")?;
        Ok(Self {
            recognizer,
            vad_model: dir.join(model::VAD).to_string_lossy().into_owned(),
        })
    }

    /// Decodes a whole 16 kHz utterance, with decoder repetition loops cut ([`trim_repetition`]).
    pub fn transcribe(&self, samples: &[f32]) -> String {
        let stream = self.recognizer.create_stream();
        stream.accept_waveform(SAMPLE_RATE as i32, samples);
        self.recognizer.decode(&stream);
        stream
            .get_result()
            .map(|r| trim_repetition(&r.text))
            .unwrap_or_default()
    }

    fn vad(&self) -> Result<VoiceActivityDetector, String> {
        let mut config = VadModelConfig::default();
        config.silero_vad.model = Some(self.vad_model.clone());
        config.silero_vad.threshold = 0.3;
        // A pause this long ends a segment (finalizes the text).
        config.silero_vad.min_silence_duration = 0.5;
        config.silero_vad.min_speech_duration = 0.15;
        // Long monologues are split so partial re-decodes stay fast.
        config.silero_vad.max_speech_duration = 20.0;
        config.silero_vad.window_size = WINDOW as i32;
        config.sample_rate = SAMPLE_RATE as i32;
        config.num_threads = 1;
        config.provider = Some("cpu".into());
        VoiceActivityDetector::create(&config, 30.0).ok_or_else(|| {
            "The voice activity model could not be loaded. Re-download it in Settings › Speech."
                .into()
        })
    }
}

/// Cuts immediate decoder repetition loops on audio cut mid-word (a partial, or a stop while speaking): "the squal,
/// the squal, the squal, …". Text from the first immediate repeat of a phrase (two words or more, or one word three
/// times) on is dropped; words compare without case and punctuation.
pub fn trim_repetition(text: &str) -> String {
    let tokens: Vec<&str> = text.split_whitespace().collect();
    let norm = words_of(&tokens);
    let n = tokens.len();
    for i in 0..n {
        for k in 1..=(n - i) / 2 {
            let reps = if k == 1 { 3 } else { 2 };
            if i + k * reps > n {
                break;
            }
            if (1..reps).all(|r| norm[i..i + k] == norm[i + r * k..i + (r + 1) * k]) {
                return tokens[..i + k]
                    .join(" ")
                    .trim_end_matches([',', ';'])
                    .to_owned();
            }
        }
    }
    tokens.join(" ")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Output {
    /// Full provisional text of the segment in progress.
    Partial(String),
    /// Finalized segment text; empty only when it replaces a shown partial that decoded to nothing.
    Final(String),
}

pub struct Pipeline<'e> {
    engine: &'e Engine,
    vad: VoiceActivityDetector,
    /// Samples not yet fed to the VAD (less than one window).
    pending: Vec<f32>,
    /// Audio of the segment in progress (plus pre-roll); `buf_start` is the absolute index of `buf[0]`.
    buf: Vec<f32>,
    buf_start: i64,
    /// Absolute index of the next sample fed to the VAD.
    fed: i64,
    in_speech: bool,
    since_partial: usize,
    since_speech: usize,
    partial_shown: bool,
    last_partial: String,
}

impl<'e> Pipeline<'e> {
    pub fn new(engine: &'e Engine) -> Result<Self, String> {
        Ok(Self {
            engine,
            vad: engine.vad()?,
            pending: Vec::with_capacity(WINDOW),
            buf: Vec::new(),
            buf_start: 0,
            fed: 0,
            in_speech: false,
            since_partial: 0,
            since_speech: 0,
            partial_shown: false,
            last_partial: String::new(),
        })
    }

    /// Samples since speech was last detected (all samples before the first speech).
    pub fn silence_samples(&self) -> usize {
        self.since_speech
    }

    /// Feeds 16 kHz mono audio; at most one partial re-decode per call, so a caller catching up on a backlog
    /// should pass it in one call.
    pub fn feed(&mut self, samples: &[f32], out: &mut Vec<Output>) {
        let mut rest = samples;
        while !rest.is_empty() {
            let take = (WINDOW - self.pending.len()).min(rest.len());
            self.pending.extend_from_slice(&rest[..take]);
            rest = &rest[take..];
            if self.pending.len() == WINDOW {
                let window = std::mem::replace(&mut self.pending, Vec::with_capacity(WINDOW));
                self.accept_window(&window, out);
            }
        }
        if self.in_speech && self.since_partial >= PARTIAL_EVERY {
            self.since_partial = 0;
            let text = self.engine.transcribe(&self.buf);
            if !text.is_empty() && text != self.last_partial {
                self.partial_shown = true;
                self.last_partial.clone_from(&text);
                out.push(Output::Partial(text));
            }
        }
    }

    /// Ends the stream: the segment in progress (if any) is finalized.
    pub fn finish(mut self, out: &mut Vec<Output>) {
        if !self.pending.is_empty() {
            let mut window = std::mem::take(&mut self.pending);
            window.resize(WINDOW, 0.0);
            self.accept_window(&window, out);
        }
        self.vad.flush();
        self.drain_segments(out);
        if self.partial_shown {
            out.push(Output::Final(String::new()));
        }
    }

    fn accept_window(&mut self, window: &[f32], out: &mut Vec<Output>) {
        self.vad.accept_waveform(window);
        self.buf.extend_from_slice(window);
        self.fed += WINDOW as i64;
        if self.vad.detected() {
            self.in_speech = true;
            self.since_speech = 0;
            self.since_partial += WINDOW;
        } else {
            self.since_speech += WINDOW;
        }
        self.drain_segments(out);
        if !self.in_speech && self.buf.len() > PRE_ROLL {
            let drop = self.buf.len() - PRE_ROLL;
            self.buf.drain(..drop);
            self.buf_start += drop as i64;
        }
    }

    fn drain_segments(&mut self, out: &mut Vec<Output>) {
        while let Some(segment) = self.vad.front() {
            self.vad.pop();
            let text = self.engine.transcribe(segment.samples());
            if !text.is_empty() || self.partial_shown {
                out.push(Output::Final(text));
            }
            self.partial_shown = false;
            self.last_partial.clear();
            self.since_partial = 0;
            // Keep only audio after the segment: speech may already have resumed.
            let end = segment.start() + i64::from(segment.n());
            let drop = usize::try_from(end - self.buf_start)
                .unwrap_or(0)
                .min(self.buf.len());
            self.buf.drain(..drop);
            self.buf_start += drop as i64;
            self.in_speech = self.vad.detected();
        }
    }
}

/// Input level 0..1 for the mic button: RMS mapped from -60..-10 dBFS.
pub fn level(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    let rms = (samples.iter().map(|s| s * s).sum::<f32>() / samples.len() as f32).sqrt();
    let db = 20.0 * rms.max(1e-6).log10();
    ((db + 60.0) / 50.0).clamp(0.0, 1.0)
}

/// Samples of a mono PCM16 WAV as f32, with its sample rate.
pub fn decode_wav(bytes: &[u8]) -> Result<(u32, Vec<f32>), String> {
    let bad = || "invalid WAV".to_owned();
    if bytes.len() < 12 || &bytes[..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err(bad());
    }
    let mut at = 12;
    let mut rate = None;
    while at + 8 <= bytes.len() {
        let id = &bytes[at..at + 4];
        let len = u32::from_le_bytes(bytes[at + 4..at + 8].try_into().map_err(|_| bad())?) as usize;
        let body = bytes.get(at + 8..at + 8 + len).ok_or_else(bad)?;
        match id {
            b"fmt " => {
                let u16_at =
                    |i: usize| body.get(i..i + 2).map(|b| u16::from_le_bytes([b[0], b[1]]));
                let (format, channels, bits) = (u16_at(0), u16_at(2), u16_at(14));
                if format != Some(1) || channels != Some(1) || bits != Some(16) {
                    return Err("WAV must be mono PCM16".into());
                }
                rate = body
                    .get(4..8)
                    .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]));
            }
            b"data" => {
                let rate = rate.ok_or_else(bad)?;
                let samples = body
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .map(|b| f32::from(i16::from_le_bytes(*b)) / 32768.0)
                    .collect();
                return Ok((rate, samples));
            }
            _ => {}
        }
        at += 8 + len + (len & 1);
    }
    Err(bad())
}

/// Lowercase words with punctuation stripped (apostrophes kept).
pub fn words(text: &str) -> Vec<String> {
    text.split_whitespace()
        .map(norm_word)
        .filter(|w| !w.is_empty())
        .collect()
}

/// [`norm_word`] of each token, empty ones kept so indices match.
fn words_of(tokens: &[&str]) -> Vec<String> {
    tokens.iter().map(|w| norm_word(w)).collect()
}

fn norm_word(word: &str) -> String {
    word.chars()
        .filter(|c| c.is_alphanumeric() || *c == '\'')
        .flat_map(char::to_lowercase)
        .collect()
}

/// Share of `expected` words found in `actual` in order (longest common subsequence / expected length).
pub fn word_match(expected: &str, actual: &str) -> f64 {
    let (e, a) = (words(expected), words(actual));
    if e.is_empty() {
        return 1.0;
    }
    let mut row = vec![0usize; a.len() + 1];
    for ew in &e {
        let mut diag = 0;
        for (j, aw) in a.iter().enumerate() {
            let up = row[j + 1];
            row[j + 1] = if ew == aw { diag + 1 } else { up.max(row[j]) };
            diag = up;
        }
    }
    row[a.len()] as f64 / e.len() as f64
}

/// Whether `transcript` passes validation against [`VALIDATION_TEXT`].
pub fn validation_passes(transcript: &str) -> bool {
    word_match(VALIDATION_TEXT, transcript) >= VALIDATION_MIN_MATCH
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validation_clip_decodes() {
        let (rate, samples) = decode_wav(VALIDATION_WAV).unwrap();
        assert_eq!(rate, SAMPLE_RATE);
        assert_eq!(samples.len(), 106_000);
    }

    #[test]
    fn word_match_ignores_case_and_punctuation_and_tolerates_errors() {
        assert_eq!(word_match("Hello, world!", "hello world"), 1.0);
        assert_eq!(word_match("a b c d", "a x c d"), 0.75);
        assert_eq!(word_match("a b c d", "d c b a"), 0.25);
        assert!(validation_passes(
            "After early nightfall, the yellow lamps would light up here and there, the squalid quarter of the brothels."
        ));
        assert!(!validation_passes("the yellow lamps"));
    }

    #[test]
    fn level_maps_silence_and_full_scale() {
        assert_eq!(level(&[]), 0.0);
        assert_eq!(level(&[0.0; 100]), 0.0);
        assert_eq!(level(&[1.0; 100]), 1.0);
    }

    #[test]
    fn repetition_loops_are_cut() {
        // Repetition patterns seen on audio cut mid-word.
        assert_eq!(
            trim_repetition("After early nightfall, the after early nightfall, the."),
            "After early nightfall, the"
        );
        assert_eq!(
            trim_repetition("here and there, the squal, the squal, the squal, the squal,"),
            "here and there, the squal"
        );
        assert_eq!(
            trim_repetition(
                "the lamps would light up here and there, the lamps would light up here and there, the lamps"
            ),
            "the lamps would light up here and there"
        );
        assert_eq!(trim_repetition("quawed, quawed, quawed, quawed"), "quawed");
        // Ordinary text, a doubled word and surrounding whitespace.
        assert_eq!(
            trim_repetition("  It is very very good.  "),
            "It is very very good."
        );
        assert_eq!(trim_repetition(""), "");
    }
}
