//! Microphone capture through cpal (WASAPI): device list, and an input stream delivering mono f32 chunks at the
//! device's own rate. Audio only ever lives in memory.

use std::sync::mpsc::Sender;

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{ErrorKind, FromSample, SampleFormat, SizedSample};
use serde::Serialize;

use super::session::Msg;

const PRIVACY_BLOCKED: &str = "Windows is blocking microphone access. Turn on Settings › Privacy & security › Microphone › \"Let desktop apps access your microphone\", then try again.";
const NO_MIC: &str = "No microphone found. Connect one and try again.";
const MIC_GONE: &str = "The selected microphone is not connected. Connect it or choose another one in Settings › Speech.";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Mic {
    /// cpal's stable device id (`wasapi:<endpoint id>`), the value stored as `speech.micId`.
    pub id: String,
    pub name: String,
    pub is_default: bool,
}

pub fn list_mics() -> Result<Vec<Mic>, String> {
    let host = cpal::default_host();
    let default_id = host.default_input_device().and_then(|d| d.id().ok());
    let devices = host.input_devices().map_err(|e| user_message(&e))?;
    Ok(devices
        .filter_map(|device| {
            let id = device.id().ok()?;
            let name = device
                .description()
                .map(|d| d.name().to_owned())
                .unwrap_or_else(|_| id.to_string());
            Some(Mic {
                is_default: default_id.as_ref() == Some(&id),
                id: id.to_string(),
                name,
            })
        })
        .collect())
}

pub fn mic_available() -> bool {
    cpal::default_host().default_input_device().is_some()
}

/// A running input stream; dropping it stops capture.
pub struct Capture {
    _stream: cpal::Stream,
    pub sample_rate: u32,
}

/// Opens `mic_id` (`None` = the Windows default input) and starts sending [`Msg::Audio`] chunks (mono, device rate)
/// to `tx`; a fatal stream error arrives as [`Msg::Error`]. Errors are user-readable.
pub fn open(mic_id: Option<&str>, tx: Sender<Msg>) -> Result<Capture, String> {
    let host = cpal::default_host();
    let device = match mic_id {
        None => host.default_input_device().ok_or(NO_MIC)?,
        Some(id) => {
            let id = id.parse::<cpal::DeviceId>().map_err(|_| MIC_GONE)?;
            host.device_by_id(&id).ok_or(MIC_GONE)?
        }
    };
    let supported = device
        .default_input_config()
        .map_err(|e| user_message(&e))?;
    let config = supported.config();
    let channels = usize::from(config.channels.max(1));
    let stream = match supported.sample_format() {
        SampleFormat::F32 => build::<f32>(&device, config, channels, tx),
        SampleFormat::I16 => build::<i16>(&device, config, channels, tx),
        SampleFormat::I32 => build::<i32>(&device, config, channels, tx),
        SampleFormat::U16 => build::<u16>(&device, config, channels, tx),
        SampleFormat::U8 => build::<u8>(&device, config, channels, tx),
        SampleFormat::I8 => build::<i8>(&device, config, channels, tx),
        other => {
            return Err(format!(
                "The microphone's sample format ({other}) is not supported."
            ));
        }
    }
    .map_err(|e| user_message(&e))?;
    stream.play().map_err(|e| user_message(&e))?;
    Ok(Capture {
        _stream: stream,
        sample_rate: config.sample_rate,
    })
}

fn build<T>(
    device: &cpal::Device,
    config: cpal::StreamConfig,
    channels: usize,
    tx: Sender<Msg>,
) -> Result<cpal::Stream, cpal::Error>
where
    T: SizedSample,
    f32: FromSample<T>,
{
    let err_tx = tx.clone();
    device.build_input_stream(
        config,
        move |data: &[T], _: &cpal::InputCallbackInfo| {
            let mono = downmix_mono(data, channels);
            let _ = tx.send(Msg::Audio(mono));
        },
        move |e: cpal::Error| {
            // Glitches and default-device reroutes do not end dictation.
            if !matches!(
                e.kind(),
                ErrorKind::Xrun | ErrorKind::DeviceChanged | ErrorKind::RealtimeDenied
            ) {
                let _ = err_tx.send(Msg::Error(user_message(&e)));
            }
        },
        None,
    )
}

/// Downmixes interleaved multi-channel audio to mono. On multi-channel inputs where some channels are dead or much
/// quieter than the loudest channel (common on stereo USB interfaces with a single mic), averages only the active
/// channels so the voice is not attenuated by 6 dB or more.
fn downmix_mono<T>(data: &[T], channels: usize) -> Vec<f32>
where
    T: SizedSample,
    f32: FromSample<T>,
{
    if channels <= 1 {
        return data.iter().map(|&s| s.to_sample::<f32>()).collect();
    }
    let frames = data.len() / channels;
    if frames == 0 {
        return Vec::new();
    }
    if channels <= 8 {
        let mut energy = [0.0f32; 8];
        for frame in data.chunks_exact(channels) {
            for (c, &s) in frame.iter().enumerate() {
                let v = s.to_sample::<f32>();
                energy[c] += v * v;
            }
        }
        let max_energy = energy[..channels].iter().copied().fold(0.0f32, f32::max);
        // Active threshold: RMS >= 25% of loudest channel (energy >= 1/16 of max).
        let cutoff = max_energy * 0.0625;
        let mut active = [false; 8];
        let mut active_count = 0usize;
        if max_energy > 1e-12 {
            for c in 0..channels {
                if energy[c] >= cutoff {
                    active[c] = true;
                    active_count += 1;
                }
            }
        }
        if active_count > 0 && active_count < channels {
            let inv = 1.0 / active_count as f32;
            return data
                .chunks_exact(channels)
                .map(|frame| {
                    let mut sum = 0.0f32;
                    for (c, &s) in frame.iter().enumerate() {
                        if active[c] {
                            sum += s.to_sample::<f32>();
                        }
                    }
                    sum * inv
                })
                .collect();
        }
    }
    let inv = 1.0 / channels as f32;
    data.chunks_exact(channels)
        .map(|frame| frame.iter().map(|&s| s.to_sample::<f32>()).sum::<f32>() * inv)
        .collect()
}

/// Windows reports a privacy-blocked microphone as `E_ACCESSDENIED`, which cpal passes on as a backend error.
fn user_message(e: &cpal::Error) -> String {
    let text = e.to_string();
    let lower = text.to_ascii_lowercase();
    if e.kind() == ErrorKind::PermissionDenied
        || lower.contains("0x80070005")
        || lower.contains("access is denied")
        || lower.contains("access denied")
    {
        return PRIVACY_BLOCKED.into();
    }
    match e.kind() {
        ErrorKind::DeviceNotAvailable => MIC_GONE.into(),
        ErrorKind::DeviceBusy => "The microphone is in use by another app.".into(),
        _ => format!("Microphone error: {text}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn access_denied_maps_to_the_privacy_hint() {
        let backend =
            cpal::Error::with_message(ErrorKind::BackendError, "Access is denied. (0x80070005)");
        assert_eq!(user_message(&backend), PRIVACY_BLOCKED);
        assert_eq!(
            user_message(&cpal::Error::new(ErrorKind::PermissionDenied)),
            PRIVACY_BLOCKED
        );
        assert_eq!(
            user_message(&cpal::Error::new(ErrorKind::DeviceNotAvailable)),
            MIC_GONE
        );
    }

    #[test]
    fn downmix_preserves_single_active_stereo_channel() {
        // Stereo USB mic with speech on left channel and silence on right channel.
        let stereo = [0.5f32, 0.0, -0.5, 0.0, 0.25, 0.0];
        assert_eq!(downmix_mono(&stereo, 2), vec![0.5, -0.5, 0.25]);
        // Balanced dual-mono stereo averages normally.
        let balanced = [0.4f32, 0.6, -0.4, -0.6];
        assert_eq!(downmix_mono(&balanced, 2), vec![0.5, -0.5]);
        // All silence stays zero.
        assert_eq!(downmix_mono(&[0.0f32; 4], 2), vec![0.0, 0.0]);
    }
}
