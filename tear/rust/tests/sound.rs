//! Property tests for the sound editor.
//!
//! Targets:
//! - `crates/rw-sound/src/effects.rs` — faster/slower/louder/softer/mute/fade/robot/echo/reverse
//!   (port of `scratch-gui/src/lib/audio/audio-effects.js`, `lib/audio/effects/*`)
//! - `crates/rw-sound/src/audio.rs` — PCM helpers, chunk RMS, resampling, WAV encoding
//!   (`lib/audio/audio-util.js`, wav-encoder 1.3.0)
//! - `crates/rw-sound/src/editor` — trim/copy/paste/delete through the real UI path
//!   (`containers/sound-editor.jsx`)
//! - `crates/rw-sound/src/waveform.rs` — `components/waveform/waveform.jsx` geometry
//! - `crates/rw-native-audio/src/{effects,decode}.rs` — runtime effect math and audio decoding
//!
//! The rules asserted here are the ones TurboWarp guarantees: an effect only changes what it
//! is supposed to change, output lengths follow the playback rate, WAV survives an
//! encode/decode round trip, copy/paste and delete agree about the selection, and neither a
//! decoder nor an effect panics on input a project can carry.

use rw_bridge::Runtime;
use rw_core::{AppState, Command, Event, Sound, Target};
use rw_native_audio::decode::{decode_pcm_wav_fallback, decode_scratch_adpcm_wav};
use rw_native_audio::{
    LoudnessEstimator, clamp_pan, clamp_pitch, clamp_volume, decode_audio, decode_audio_or_empty,
    pan_to_gains, pitch_to_playback_rate, pitch_to_playback_rate_with_limits, volume_to_gain,
};
use rw_sound::Editor;
use rw_sound::audio::{AudioBuffer, DOWNSAMPLE_RATE, SOUND_BYTE_LIMIT};
use rw_sound::effects::{self, Effect, PITCH_RATIO};
use rw_sound::waveform::{VIEWBOX_HEIGHT, VIEWBOX_WIDTH, Waveform};
use tear_pbt::prelude::*;

/// Every effect the sound editor offers (`AudioEffects.effectTypes`, `audio-effects.js:7-18`).
const ALL_EFFECTS: [Effect; 10] = [
    Effect::Robot,
    Effect::Reverse,
    Effect::Louder,
    Effect::Softer,
    Effect::Faster,
    Effect::Slower,
    Effect::Echo,
    Effect::FadeIn,
    Effect::FadeOut,
    Effect::Mute,
];

/// Effects that keep the sample count. `audio-effects.js:26-56` only resizes for faster,
/// slower and echo.
fn keeps_length(effect: Effect) -> bool {
    !matches!(effect, Effect::Faster | Effect::Slower | Effect::Echo)
}

/// Web Audio's highest accepted `AudioBuffer`/`OfflineAudioContext` sample rate. TurboWarp
/// cannot render a sound above it: `new OfflineAudioContext(…)` throws (MDN: "3000 to 768000
/// Hz"), which is the bound the slot clamp in `effects::apply` mirrors.
const MAX_WEBAUDIO_RATE: u32 = 768_000;

// ------------------------------------------------------------------------------ generators

/// Sample values a project can hold: normalized PCM, a little over unity after a volume
/// effect, plus the values that stress the sign and density paths. Finite on purpose: buffer
/// data comes from a decoded asset, so a `NaN` sample would already be a bug of its own.
fn sample_value_gen() -> Gen<f32> {
    r#gen::one_of(vec![
        r#gen::f32_range(-2.0..=2.0),
        r#gen::constant_from(vec![
            0.0f32,
            -0.0,
            1.0,
            -1.0,
            0.5,
            -0.5,
            2.0,
            -2.0,
            f32::MIN_POSITIVE,
            -f32::MIN_POSITIVE,
            1.0e-30,
        ]),
    ])
}

fn samples_gen() -> Gen<Vec<f32>> {
    r#gen::vec(sample_value_gen(), 0..=48)
}

/// Sample rates the editor really sees: a decoded asset, or the 22050 Hz downsample target
/// (`audio-util.js:44-70`).
fn audio_rate_gen() -> Gen<u32> {
    r#gen::constant_from(vec![
        8000u32, 11025, 16000, 22050, DOWNSAMPLE_RATE, 32000, 44100, 48000, 96000,
    ])
}

/// Boundary and hostile rates: `0`, and rates a hand-written WAV `fmt ` chunk can carry
/// (`decode.rs` accepts any non-zero `sample_rate`).
fn edge_rate_gen() -> Gen<u32> {
    r#gen::constant_from(vec![
        0u32,
        1,
        2,
        3,
        7,
        100,
        1000,
        8000,
        22050,
        44100,
        48000,
        MAX_WEBAUDIO_RATE,
        u32::MAX,
    ])
}

/// A trim/section value from the UI's `0..=1` range, sometimes outside it.
fn trim_gen() -> Gen<f64> {
    r#gen::one_of(vec![
        r#gen::f64_range(0.0..=1.0),
        r#gen::constant_from(vec![
            0.0f64,
            1.0,
            0.5,
            0.25,
            -1.0,
            2.0,
            1.0e-12,
            0.999_999_999_999,
        ]),
    ])
}

fn effect_gen() -> Gen<Effect> {
    r#gen::constant_from(ALL_EFFECTS)
}

fn effect_name(effect: Effect) -> String {
    format!("{effect:?}")
}

// ------------------------------------------------------------------------ effect properties

/// `AudioEffects.process()` is total: for any buffer a project can hold, any trim pair and any
/// effect it either refuses the way `handleEffect` does (`buffer.length < 2`,
/// `containers/sound-editor.jsx:252-255`) or returns a non-empty result whose samples are
/// finite and whose reported selection still lies inside the sound.
#[tear_pbt::test(runs = 200)]
fn effects_are_total_and_bounded() {
    let g = r#gen::tuple((
        samples_gen(),
        edge_rate_gen(),
        trim_gen(),
        trim_gen(),
        effect_gen(),
    ));
    property(
        g,
        |cx, (samples, rate, trim_start, trim_end, effect)| {
            cx.collect(&effect_name(effect));
            cx.collect(if samples.len() < 2 { "tiny" } else { "buffer" });
            // `AudioSelector` always reports `trimEnd >= trimStart`
            // (`containers/audio-selector.jsx:74-100`); a reversed pair from elsewhere means
            // "no selection".
            let (trim_start, trim_end) = if trim_end < trim_start {
                (trim_end, trim_start)
            } else {
                (trim_start, trim_end)
            };
            let buffer = AudioBuffer::new(samples.clone(), rate);
            let processed = effects::apply(effect, &buffer, trim_start, trim_end);

            // `containers/sound-editor.jsx:252-255`: an OfflineAudioContext needs two samples.
            if samples.len() < 2 || rate == 0 {
                prop_assert!(
                    processed.is_none(),
                    "{} rendered a {}-sample buffer at {} Hz",
                    effect_name(effect),
                    samples.len(),
                    rate
                );
                return;
            }

            // Echo is the only effect allowed to refuse a real buffer above the render
            // budget: its output length is `max(length, (trimEnd + TAIL_SECONDS) * sampleRate)`
            // (`audio-effects.js:41-44`), and a hand-written WAV can claim any sample rate.
            // TurboWarp cannot render such a rate either: `new OfflineAudioContext(…)` throws
            // above 768000 Hz.
            let Some(processed) = processed else {
                prop_assert!(
                    effect == Effect::Echo && rate > MAX_WEBAUDIO_RATE,
                    "{} refused a {}-sample buffer at {} Hz",
                    effect_name(effect),
                    samples.len(),
                    rate
                );
                return;
            };

            cx.collect("rendered");
            let out = &processed.buffer;
            prop_assert_eq!(out.sample_rate, rate);
            prop_assert!(
                !out.samples.is_empty(),
                "{} produced an empty buffer from {} samples",
                effect_name(effect),
                samples.len()
            );
            prop_assert!(
                out.samples.len() <= effects::MAX_EFFECT_SAMPLES,
                "{} produced {} samples, over the {} render budget",
                effect_name(effect),
                out.samples.len(),
                effects::MAX_EFFECT_SAMPLES
            );
            prop_assert!(
                out.samples.iter().all(|sample| sample.is_finite()),
                "{} produced a non-finite sample from {} samples at {} Hz (trim {}..{})",
                effect_name(effect),
                samples.len(),
                rate,
                trim_start,
                trim_end
            );

            let start = processed.adjusted_trim_start;
            let end = processed.adjusted_trim_end;
            prop_assert!(
                start.is_finite() && end.is_finite(),
                "{} returned a non-finite trim {start}..{end}",
                effect_name(effect)
            );
            prop_assert!(
                -1e-9 <= start && start <= end + 1e-9 && end <= 1.0 + 1e-9,
                "{} returned trim {start}..{end}, outside 0..=1",
                effect_name(effect)
            );

            if keeps_length(effect) {
                // `adjustedTrimStartSeconds / durationSeconds` collapses back to the trim the
                // user selected, and `adjustedTrimEnd` never runs past the original end.
                let want_start = trim_start.clamp(0.0, 1.0);
                let want_end = trim_end.clamp(0.0, 1.0);
                prop_assert!(
                    (start - want_start).abs() <= 1e-9,
                    "{} moved the selection start from {want_start} to {start}",
                    effect_name(effect)
                );
                prop_assert!(
                    start - 1e-9 <= end && end <= want_end + 1e-9,
                    "{} moved the selection end from {want_end} to {end}",
                    effect_name(effect)
                );
            }
        },
    )
    .check();
}

/// Only faster/slower/echo resize, and they resize in the direction their playback rate
/// implies: faster shortens or keeps, slower and echo grow or keep. A full-selection
/// faster/slower render is `length / playbackRate` within a couple of samples, because only
/// the samples outside the selection keep their original spacing.
#[tear_pbt::test(runs = 200)]
fn effect_length_follows_the_playback_rate() {
    let g = r#gen::tuple((
        r#gen::vec(sample_value_gen(), 2..=96),
        audio_rate_gen(),
    ));
    property(g, |cx, (samples, rate)| {
        let buffer = AudioBuffer::new(samples.clone(), rate);
        let len = samples.len();

        for effect in ALL_EFFECTS {
            let Some(processed) = effects::apply(effect, &buffer, 0.37, 0.83) else {
                prop_assert!(false, "{} refused a {len}-sample buffer", effect_name(effect));
                continue;
            };
            let out = processed.buffer.samples.len();
            match effect {
                Effect::Faster => prop_assert!(out <= len, "faster grew {len} samples to {out}"),
                Effect::Slower => prop_assert!(out >= len, "slower shrank {len} samples to {out}"),
                Effect::Echo => {
                    // The added tail is `TAIL_SECONDS` (`echo-effect.js:10-11`), so echo never
                    // drops the original and adds at most that much.
                    let tail = (effects::ECHO_TAIL_SECONDS * f64::from(rate)).ceil() as usize;
                    prop_assert!(
                        out >= len && out <= len + tail,
                        "echo rendered {len} samples as {out}, outside {len}..={}",
                        len + tail
                    );
                }
                _ => prop_assert_eq!(out, len, "{} changed the sample count", effect_name(effect)),
            }
        }

        for (effect, ratio) in [
            (Effect::Faster, PITCH_RATIO),
            (Effect::Slower, 1.0 / PITCH_RATIO),
        ] {
            let Some(processed) = effects::apply(effect, &buffer, 0.0, 1.0) else {
                prop_assert!(false, "{} refused a full selection", effect_name(effect));
                continue;
            };
            cx.collect(&effect_name(effect));
            let out = processed.buffer.samples.len() as f64;
            let nominal = len as f64 / ratio;
            prop_assert!(
                (out - nominal).abs() <= 2.0,
                "{} rendered {out} samples from {len} at {rate} Hz, expected about {nominal}",
                effect_name(effect)
            );
        }
    })
    .check();
}

/// Reverse is an involution and a permutation: applying it twice with the same selection
/// restores the buffer, it never invents or drops a sample, and the sample count and rate
/// stay put.
#[tear_pbt::test(runs = 200)]
fn reverse_is_an_involution() {
    let g = r#gen::tuple((
        r#gen::vec(sample_value_gen(), 2..=64),
        audio_rate_gen(),
        trim_gen(),
        trim_gen(),
    ));
    property(g, |cx, (samples, rate, trim_start, trim_end)| {
        let buffer = AudioBuffer::new(samples.clone(), rate);
        let once = effects::apply(Effect::Reverse, &buffer, trim_start, trim_end)
            .expect("reverse renders a normal buffer");
        cx.collect(if trim_start == trim_end { "empty selection" } else { "selection" });

        prop_assert_eq!(
            once.buffer.samples.len(),
            buffer.samples.len(),
            "reverse changed the sample count"
        );
        prop_assert_eq!(once.buffer.sample_rate, rate);

        // The output is a permutation of the input: nothing is lost or invented.
        let mut before: Vec<u32> = buffer.samples.iter().map(|s| s.to_bits()).collect();
        let mut after: Vec<u32> = once.buffer.samples.iter().map(|s| s.to_bits()).collect();
        before.sort_unstable();
        after.sort_unstable();
        prop_assert_eq!(after, before, "reverse is not a permutation of the buffer");

        // Twice is the identity: the sample range reverse mirrors is a function of (length,
        // rate, trim) only, none of which change, so the second pass mirrors exactly what the
        // first one mirrored.
        let twice = effects::apply(Effect::Reverse, &once.buffer, trim_start, trim_end)
            .expect("reverse renders its own output");
        prop_assert!(
            twice.buffer.samples == samples,
            "reverse twice changed {} samples at {rate} Hz over {trim_start}..{trim_end}",
            samples.len()
        );
    })
    .check();
}

/// Mute and the fades only touch the selection: with a constant 1.0 buffer, mute leaves
/// everything outside its 1 ms ramps at full gain and the selection itself silent
/// (`mute-effect.js:13-18`), and a fade is a monotone gain ramp between 0 and 1 that is back at
/// full gain outside the selection (`fade-effect.js:12-19`).
#[tear_pbt::test(runs = 200)]
fn mute_and_fade_only_touch_the_selection() {
    let g = r#gen::tuple((
        r#gen::usize_range(64..=512),
        r#gen::f64_range(0.05..=0.45),
        r#gen::f64_range(0.55..=0.95),
    ));
    property(g, |cx, (len, trim_start, trim_end)| {
        let rate = 1000u32; // 1 ms per sample.
        let buffer = AudioBuffer::new(vec![1.0f32; len], rate);
        let duration = len as f64 / f64::from(rate);

        // The gain envelopes are scheduled in seconds; the trim is a fraction of the sound.
        let process = |effect: Effect| {
            effects::apply(effect, &buffer, trim_start, trim_end)
                .unwrap_or_else(|| panic!("{} refused a {len}-sample buffer", effect_name(effect)))
        };

        let muted = process(Effect::Mute);
        let (gate_start, gate_end) = selection_seconds(&muted, duration);
        let muted = &muted.buffer.samples;
        prop_assert_eq!(muted.len(), len, "mute changed the sample count");
        cx.collect(if gate_end > duration { "end past the buffer" } else { "inside" });

        const MUTE_RAMP: f64 = 0.001; // mute-effect.js:11
        let on_ramp = |t: f64| {
            [gate_start - MUTE_RAMP, gate_start, gate_end, gate_end + MUTE_RAMP]
                .iter()
                .any(|edge| (t - edge).abs() < 1e-9)
        };
        for (index, &sample) in muted.iter().enumerate() {
            let t = index as f64 / f64::from(rate);
            if on_ramp(t) {
                continue; // The sample that straddles a ramp edge.
            }
            if t < gate_start - MUTE_RAMP || t > gate_end + MUTE_RAMP {
                prop_assert_eq!(
                    sample, 1.0,
                    "mute changed sample {index} at {t}s, outside {gate_start}..{gate_end}"
                );
            } else if gate_start <= t && t < gate_end {
                prop_assert_eq!(
                    sample, 0.0,
                    "mute left sample {index} at {t}s audible inside {gate_start}..{gate_end}"
                );
            }
        }

        for (effect, fade_in) in [(Effect::FadeIn, true), (Effect::FadeOut, false)] {
            cx.collect(&effect_name(effect));
            let processed = process(effect);
            let faded = &processed.buffer.samples;
            prop_assert_eq!(
                faded.len(),
                len,
                "{} changed the sample count",
                effect_name(effect)
            );
            let (from, to) = selection_seconds(&processed, duration);
            let inside: Vec<f32> = faded
                .iter()
                .enumerate()
                .filter(|(index, _)| {
                    let t = *index as f64 / f64::from(rate);
                    from < t && t < to
                })
                .map(|(_, &sample)| sample)
                .collect();
            prop_assert!(
                inside.iter().all(|gain| (0.0..=1.0).contains(gain)),
                "{} left the gain outside 0..=1",
                effect_name(effect)
            );
            let monotone = if fade_in {
                inside.windows(2).all(|w| w[0] <= w[1])
            } else {
                inside.windows(2).all(|w| w[0] >= w[1])
            };
            prop_assert!(
                monotone,
                "{} is not monotone between {from} and {to}s",
                effect_name(effect)
            );
            // Outside the selection the gain is back at 1 (`fade-effect.js:12-19`).
            for (index, &sample) in faded.iter().enumerate() {
                let t = index as f64 / f64::from(rate);
                if t < from - 1e-9 || t > to + 1e-9 {
                    prop_assert_eq!(
                        sample, 1.0,
                        "{} changed sample {index} outside the selection",
                        effect_name(effect)
                    );
                }
            }
        }
    })
    .check();
}

/// The selection a length-preserving effect reports back is the one the user picked:
/// `adjustedTrimStartSeconds` is exactly `trimStartSeconds` (`audio-effects.js:58-60`), so the
/// gain gate the mute/fade properties check sits at the selected samples.
fn selection_seconds(processed: &effects::Processed, duration: f64) -> (f64, f64) {
    let start = processed.adjusted_trim_start * duration;
    let end = processed.adjusted_trim_end * duration;
    (start.min(end), start.max(end))
}

// -------------------------------------------------------------------------- audio properties

/// `submitNewSamples` writes every edit back as a 16-bit WAV
/// (`containers/sound-editor.jsx:144-170`), so encoding and decoding must keep the sample
/// count, rate and channel count, and every sample value within one PCM step.
#[tear_pbt::test(runs = 200)]
fn wav_round_trips_through_the_decoders() {
    let g = r#gen::tuple((
        r#gen::vec(r#gen::f32_range(-1.0..=1.0), 1..=64),
        audio_rate_gen(),
    ));
    property(g, |cx, (samples, rate)| {
        cx.collect(match samples.len() {
            1 => "one sample",
            n if n < 8 => "short",
            _ => "buffer",
        });
        let buffer = AudioBuffer::new(samples.clone(), rate);
        let wav = buffer.encode_wav();
        prop_assert_eq!(wav.len(), buffer.wav_byte_len(), "WAV byte length");
        prop_assert_eq!(wav.len(), 44 + samples.len() * 2);
        prop_assert_eq!(&wav[..4], b"RIFF");
        prop_assert_eq!(&wav[8..12], b"WAVE");
        prop_assert_eq!(&wav[36..40], b"data");

        // wav-encoder clamps to [-1, 1] and scales positives by 32767 and negatives by 32768,
        // so a sample can come back up to two PCM steps away.
        let tolerance = 2.0 / 32768.0;
        for result in [
            decode_pcm_wav_fallback(&wav),
            decode_audio(&wav, Some("wav")),
        ] {
            let sound = result.expect("a WAV this encoder wrote has to decode");
            prop_assert_eq!(sound.sample_rate, rate);
            prop_assert_eq!(sound.channels, 1);
            prop_assert_eq!(sound.frame_count(), samples.len());
            prop_assert!(sound.samples.iter().all(|sample| sample.is_finite()));
            for (index, (want, got)) in samples.iter().zip(sound.samples.iter()).enumerate() {
                prop_assert!(
                    (want - got).abs() <= tolerance,
                    "sample {index} of {} at {rate} Hz: {want} became {got}",
                    samples.len()
                );
            }
        }
    })
    .check();
}

/// Audio decoding consumes untrusted bytes from uploaded `.wav`/`.mp3` assets. No input may
/// panic, and the graceful path (`decode_audio_or_empty`, `AudioEngine._decodeSound`) always
/// returns a playable buffer instead of throwing.
#[tear_pbt::test(runs = 200)]
fn arbitrary_bytes_never_panic_the_decoder() {
    let g = r#gen::tuple((
        r#gen::bytes_len(0..=64),
        r#gen::option(r#gen::constant_from(vec![
            "wav", "mp3", "pcm", "adpcm", ".wav", "",
        ])),
    ));
    property(g, |cx, (body, hint)| {
        let hint = hint.as_deref();
        cx.collect(if body.is_empty() { "empty" } else { "bytes" });

        // The same bytes behind a RIFF/WAVE header, so the chunk walkers see a chunk stream.
        let mut riff = Vec::with_capacity(12 + body.len());
        riff.extend_from_slice(b"RIFF");
        riff.extend_from_slice(&(body.len() as u32).to_le_bytes());
        riff.extend_from_slice(b"WAVE");
        riff.extend_from_slice(&body);

        for bytes in [&body, &riff] {
            let _ = decode_audio(bytes, hint);
            let _ = decode_pcm_wav_fallback(bytes);
            let _ = decode_scratch_adpcm_wav(bytes);

            let fallback = decode_audio_or_empty(bytes, hint, 44_100);
            prop_assert!(
                fallback.frame_count() >= 1,
                "graceful decode returned no frames for {} bytes (hint {hint:?})",
                bytes.len()
            );
            prop_assert!((1..=2).contains(&fallback.channels));
            prop_assert!(fallback.sample_rate >= 1);

            if let Ok(sound) = decode_audio(bytes, hint) {
                prop_assert!(sound.sample_rate >= 1);
                prop_assert!((1..=2).contains(&sound.channels));
            }

            // The IMA ADPCM port clamps its predictor (`ADPCMSoundDecoder.js:213-224`), so a
            // successful decode can never leave the normalized range.
            if let Ok(sound) = decode_scratch_adpcm_wav(bytes) {
                prop_assert_eq!(sound.channels, 1);
                prop_assert!(
                    sound.samples.iter().all(|sample| (-1.0..1.0).contains(sample)),
                    "ADPCM decode left the normalized range"
                );
            }
        }
    })
    .check();
}

/// `computeChunkedRMS` and `resampleBufferToRate` (`audio-util.js:3-19`,
/// `containers/sound-editor.jsx:333-374`): chunk counts follow the chunk size, levels are
/// finite and non-negative, and resampling either keeps the rate, keeps the length ratio, or
/// refuses (empty) instead of allocating something absurd.
#[tear_pbt::test(runs = 200)]
fn rms_chunks_and_resampling_stay_in_range() {
    let g = r#gen::tuple((
        r#gen::vec(r#gen::f32_range(-2.0..=2.0), 0..=48),
        r#gen::constant_from(vec![0usize, 1, 2, 3, 7, 1024, 4096, usize::MAX]),
        audio_rate_gen(),
        r#gen::constant_from(vec![0u32, 8000, 11025, 22050, 44100, u32::MAX]),
    ));
    property(g, |cx, (samples, chunk_size, rate, new_rate)| {
        let buffer = AudioBuffer::new(samples.clone(), rate);
        let levels = buffer.chunk_levels(chunk_size);
        if chunk_size == 0 || samples.is_empty() {
            prop_assert!(
                levels.is_empty(),
                "chunk_levels({chunk_size}) produced {} levels from {} samples",
                levels.len(),
                samples.len()
            );
        } else {
            prop_assert_eq!(levels.len(), samples.len().div_ceil(chunk_size));
            prop_assert!(
                levels.iter().all(|level| level.is_finite() && *level >= 0.0),
                "chunk_levels produced an invalid level"
            );
        }

        let resampled = buffer.resample_to(new_rate);
        prop_assert_eq!(resampled.sample_rate, new_rate);
        if new_rate == rate {
            prop_assert!(
                resampled.samples == samples,
                "resampling to the same rate changed the samples"
            );
            return;
        }
        if !resampled.samples.is_empty() {
            cx.collect("resampled");
            let expected = (f64::from(new_rate) / f64::from(rate) * samples.len() as f64) as usize;
            prop_assert_eq!(resampled.samples.len(), expected, "resampled length");
            prop_assert!(
                resampled.samples.iter().all(|sample| sample.is_finite()),
                "resampling produced a non-finite sample"
            );
        } else {
            cx.collect("refused");
        }
    })
    .check();
}

/// `components/waveform/waveform.jsx`: the outline stays inside the viewBox, is empty exactly
/// when there is nothing to draw, and never contains a non-finite point.
#[tear_pbt::test(runs = 200)]
fn waveform_geometry_stays_inside_the_viewbox() {
    let g = r#gen::tuple((
        r#gen::vec(r#gen::f32_range(0.0..=1.0), 0..=300),
        r#gen::constant_from(vec![0.0f32, 1.0, 300.0, VIEWBOX_WIDTH, 601.0, 1200.0]),
        r#gen::constant_from(vec![0.0f32, 80.0, VIEWBOX_HEIGHT]),
    ));
    property(g, |cx, (levels, width, height)| {
        let waveform = Waveform::from_levels(&levels, width, height);
        // `filter_levels` gives up on a zero width; a zero height still yields a flat line.
        let drawable = !levels.is_empty() && width > 0.0;
        cx.collect(if drawable { "drawable" } else { "empty" });
        if !drawable {
            prop_assert!(
                waveform.is_empty(),
                "waveform drew {} levels at {width}x{height}",
                levels.len()
            );
            return;
        }
        prop_assert!(
            !waveform.is_empty(),
            "waveform skipped {} levels at {width}x{height}",
            levels.len()
        );
        prop_assert!(
            waveform
                .points
                .iter()
                .all(|point| point.x.is_finite() && point.y.is_finite()),
            "waveform produced a non-finite point"
        );
        prop_assert!(
            waveform
                .points
                .iter()
                .all(|point| -0.01 <= point.x && point.x <= width + 0.01),
            "waveform x left the {width}px viewBox"
        );
        prop_assert!(
            waveform
                .points
                .iter()
                .all(|point| -0.01 <= point.y && point.y <= height + 0.01),
            "waveform y left the {height}px viewBox"
        );
    })
    .check();
}

/// `scratch-audio`'s effect math (`rw-native-audio/src/effects.rs`): clamping never leaks
/// `NaN`/infinity, gains stay in range, panning is equal-power, and pitch follows
/// `2^(pitch / 120)` (`PitchEffect.js:96-100`).
#[tear_pbt::test(runs = 200)]
fn native_audio_effect_math_is_bounded() {
    let float_gen = || r#gen::f32().allow_nan(true).allow_infinity(true);
    let g = r#gen::tuple((
        float_gen(),
        float_gen(),
        float_gen(),
        r#gen::bool(),
        r#gen::vec(r#gen::f32_range(-1.0..=1.0), 0..=32),
    ));
    property(g, |cx, (volume, pitch, pan, misc_limits, samples)| {
        cx.collect(if misc_limits { "misc limits" } else { "no limits" });

        let clamped_volume = clamp_volume(volume);
        prop_assert!(
            clamped_volume.is_finite() && (0.0..=100.0).contains(&clamped_volume),
            "volume {volume} clamped to {clamped_volume}"
        );
        let gain = volume_to_gain(volume);
        prop_assert!(gain.is_finite() && (0.0..=1.0).contains(&gain));

        let clamped_pan = clamp_pan(pan);
        prop_assert!(
            clamped_pan.is_finite() && (-100.0..=100.0).contains(&clamped_pan),
            "pan {pan} clamped to {clamped_pan}"
        );
        let (left, right) = pan_to_gains(pan);
        prop_assert!(left.is_finite() && right.is_finite());
        prop_assert!((0.0..=1.0).contains(&left) && (0.0..=1.0).contains(&right));
        prop_assert!(
            (left * left + right * right - 1.0).abs() <= 1e-6,
            "pan gains {left}/{right} are not equal-power"
        );

        let clamped_pitch = clamp_pitch(pitch, misc_limits);
        prop_assert!(clamped_pitch.is_finite());
        let ratio = pitch_to_playback_rate_with_limits(pitch, misc_limits);
        prop_assert!(
            ratio.is_finite() && ratio > 0.0,
            "pitch {pitch} gave playback rate {ratio}"
        );
        if misc_limits {
            // `scratch3_sound.js:86-88`: ±360 unless "Remove Miscellaneous Limits" is on.
            prop_assert!((-360.0..=360.0).contains(&clamped_pitch));
            prop_assert!((ratio - pitch_to_playback_rate(pitch)).abs() <= 1e-12);
        } else {
            prop_assert!((-1000.0..=1000.0).contains(&clamped_pitch));
        }

        // Loudness (`Loudness.js:55-74`) is a 0..=100 percentage for any microphone window.
        let mut estimator = LoudnessEstimator::new();
        for _ in 0..2 {
            let loudness = estimator.process_samples(&samples);
            prop_assert!(
                loudness.is_finite() && (0.0..=100.0).contains(&loudness),
                "loudness {loudness} left 0..=100"
            );
        }
    })
    .check();
}

// --------------------------------------------------------------- editor: copy/paste/delete

/// Everything the editor sends to the runtime, plus the last PCM it wrote back.
#[derive(Default)]
struct Recorder {
    commands: Vec<(String, String)>,
}

impl Runtime for Recorder {
    fn send(&mut self, command: Command) {
        if let Command::Raw { method, args_json } = command {
            self.commands.push((method, args_json));
        }
    }
    fn poll(&mut self) -> Vec<Event> {
        Vec::new()
    }
    fn set_stage_rect(&mut self, _rect: Option<[f32; 4]>) {}
}

impl Recorder {
    fn take(&mut self) -> Vec<(String, String)> {
        std::mem::take(&mut self.commands)
    }

    /// The PCM of the last `updateSoundBuffer` command. `rw-sound/src/lib.rs` documents its
    /// shape: `[soundIndex, {"sampleRate": r, "channels": [[f32…]]}, targetId]`.
    fn last_buffer(&mut self) -> Option<AudioBuffer> {
        let args = self
            .commands
            .iter()
            .rev()
            .find(|(method, _)| method == "updateSoundBuffer")
            .map(|(_, args)| args.clone())?;
        let value: serde_json::Value = serde_json::from_str(&args).ok()?;
        let rate = value.get(1)?.get("sampleRate")?.as_u64()? as u32;
        let samples: Vec<f32> = value
            .get(1)?
            .get("channels")?
            .get(0)?
            .as_array()?
            .iter()
            .map(|sample| sample.as_f64().unwrap_or(0.0) as f32)
            .collect();
        Some(AudioBuffer::new(samples, rate))
    }
}

/// Drives the real editor (`Editor::show`) for one sound, with keyboard input.
struct Harness {
    ctx: egui::Context,
    editor: Editor,
    state: AppState,
    runtime: Recorder,
}

impl Harness {
    fn new(samples: &[f32], rate: u32) -> Self {
        let target = Target {
            id: "t1".into(),
            name: "Sprite1".into(),
            sounds: vec![Sound {
                name: "tone".into(),
                asset_id: "asset".into(),
                sound_id: "s1".into(),
                data_format: "wav".into(),
                rate,
                sample_count: samples.len() as u32,
            }],
            ..Default::default()
        };
        let state = AppState {
            editing_target: Some("t1".into()),
            targets: vec![target],
            ..Default::default()
        };
        let ctx = egui::Context::default();
        rw_theme::Theme::default().install(&ctx);
        let mut harness = Self {
            ctx,
            editor: Editor::default(),
            state,
            runtime: Recorder::default(),
        };
        // The first frame asks for the PCM; the second settles the selection state.
        harness.frame(&[]);
        harness.editor.on_event(&Event::SoundData {
            target: "t1".into(),
            index: 0,
            name: "tone".into(),
            samples: samples.to_vec(),
            rate,
            channels: 1,
            size: 44 + samples.len() * 2,
        });
        harness.frame(&[]);
        harness.runtime.take();
        harness
    }

    fn frame(&mut self, events: &[egui::Event]) {
        let mut input = egui::RawInput {
            events: events.to_vec(),
            focused: true,
            ..Default::default()
        };
        input.screen_rect = Some(egui::Rect::from_min_size(
            egui::Pos2::ZERO,
            egui::Vec2::new(800.0, 600.0),
        ));
        let editor = &mut self.editor;
        let state = &self.state;
        let runtime = &mut self.runtime;
        let theme = rw_theme::Theme::default();
        let mut output = self.ctx.run_ui(input, |ui| {
            egui::CentralPanel::default().show(ui, |ui| {
                editor.show(ui, state, runtime, &theme);
            });
        });
        output.textures_delta.clear();
    }

    fn key(&mut self, key: egui::Key, modifiers: egui::Modifiers) {
        self.frame(&[egui::Event::Key {
            key,
            physical_key: None,
            pressed: true,
            repeat: false,
            modifiers,
        }]);
    }
}

/// Copy, paste and delete agree about the selection: with nothing selected, paste appends
/// exactly the block that deleting the same selection removes, and what it appends is what
/// disappeared (`containers/sound-editor.jsx:193-232`, `360-413`).
#[tear_pbt::test(runs = 40)]
fn copy_paste_and_delete_agree_about_the_selection() {
    let g = r#gen::tuple((
        r#gen::vec(r#gen::f32_range(-1.0..=1.0), 4..=24),
        r#gen::usize_range(0..=24),
        r#gen::usize_range(0..=24),
    ));
    property(g, |cx, (samples, i, j)| {
        let (i, j) = if i <= j { (i, j) } else { (j, i) };
        let len = samples.len();
        let (i, j) = (i.min(len), j.min(len));
        let (trim_start, trim_end) = (i as f64 / len as f64, j as f64 / len as f64);
        let rate = 8000;

        // Copy the selection, then paste with no selection: the sound grows by the selection.
        let mut pasting = Harness::new(&samples, rate);
        pasting.editor.set_trim(trim_start, trim_end);
        pasting.frame(&[]);
        pasting.key(egui::Key::C, egui::Modifiers::COMMAND);
        pasting.key(egui::Key::Escape, egui::Modifiers::NONE);
        pasting.frame(&[]);
        pasting.key(egui::Key::V, egui::Modifiers::COMMAND);
        let Some(pasted) = pasting.runtime.last_buffer() else {
            prop_assert!(false, "paste sent no updateSoundBuffer for {len} samples");
            return;
        };

        // Delete the same selection: the sound shrinks by a contiguous block.
        let mut deleting = Harness::new(&samples, rate);
        deleting.editor.set_trim(trim_start, trim_end);
        deleting.frame(&[]);
        deleting.key(egui::Key::Delete, egui::Modifiers::NONE);
        let Some(removed) = deleting.runtime.last_buffer() else {
            prop_assert!(false, "delete sent no updateSoundBuffer for {len} samples");
            return;
        };

        prop_assert_eq!(pasted.sample_rate, rate);
        prop_assert_eq!(removed.sample_rate, rate);
        let deleted_len = removed.samples.len();
        let copied_len = pasted.samples.len() - len;
        cx.collect(if copied_len == 0 { "empty selection" } else { "selection" });

        prop_assert!(
            pasted.samples[..len] == samples[..],
            "paste changed the samples before the appended block"
        );

        // A delete that removes everything leaves Scratch's one silent sample
        // (`sound-editor.jsx:204`, `Float32Array(1)`), so the count relation only holds while
        // samples remain.
        prop_assert!(
            deleted_len >= 1,
            "delete left 0 samples of {len}"
        );
        if deleted_len > 1 {
            prop_assert_eq!(
                copied_len,
                len - deleted_len,
                "paste appended {copied_len} samples but delete removed {} of {len}",
                len - deleted_len
            );
        }

        // The block paste appended is exactly the block delete removed: removing it from the
        // pasted sound must give back the deleted sound, and it has to be the samples
        // between the selection bounds.
        let block = pasted.samples[len..].to_vec();
        if deleted_len > 1 {
            let start = (0..=len)
                .find(|&start| {
                    let end = (start + block.len()).min(len);
                    let mut without = samples[..start].to_vec();
                    without.extend_from_slice(&samples[end..]);
                    without == removed.samples
                })
                .unwrap_or_else(|| {
                    panic!(
                        "delete of {i}..{j} did not remove a contiguous block of {len} samples \
                         (left {deleted_len})"
                    )
                });
            prop_assert!(
                block == samples[start..(start + block.len()).min(len)],
                "the pasted block is not the samples delete removed"
            );
        }
    })
    .check();
}

/// An effect replaces the selection with the span it actually rendered
/// (`containers/sound-editor.jsx:258-268`: `setState({trimStart: adjustedTrimStart,
/// trimEnd: adjustedTrimEnd})`), so every sample it changed has to lie inside the selection it
/// reports, and the selection has to cover what it did. The reported value is a fraction whose
/// conversion back to a sample index truncates, so the two agree to within a sample or two —
/// TurboWarp has the same rounding (`trimEnd * samples.length` in a `Float32Array.slice`).
#[tear_pbt::test(runs = 40)]
fn an_effect_selection_covers_what_it_rendered() {
    let g = r#gen::tuple((
        r#gen::vec(r#gen::f32_range(-1.0..=1.0), 200..=600),
        r#gen::usize_range(0..=600),
        r#gen::usize_range(0..=600),
        r#gen::constant_from(vec![Effect::Reverse, Effect::Louder, Effect::Mute]),
    ));
    let rate = 8000u32;
    // The gain envelopes reach 10 ms past the selection (`volume-effect.js:14`,
    // `mute-effect.js:11`), and the reported fraction truncates by at most two samples.
    let margin = (0.011 * f64::from(rate)).ceil() as usize + 2;
    property(g, |cx, (samples, i, j, effect)| {
        let (i, j) = if i <= j { (i, j) } else { (j, i) };
        let len = samples.len();
        let (i, j) = (i.min(len), j.min(len));
        let (trim_start, trim_end) = (i as f64 / len as f64, j as f64 / len as f64);

        let mut harness = Harness::new(&samples, rate);
        harness.editor.set_trim(trim_start, trim_end);
        harness.frame(&[]);
        harness.editor.apply_effect(effect, &mut harness.runtime);
        let Some(rendered) = harness.runtime.last_buffer() else {
            prop_assert!(false, "{} sent no updateSoundBuffer", effect_name(effect));
            return;
        };
        prop_assert_eq!(
            rendered.samples.len(),
            len,
            "{} changed the sample count",
            effect_name(effect)
        );

        let (Some(start), Some(end)) = harness.editor.trim() else {
            prop_assert!(false, "{} cleared the selection", effect_name(effect));
            return;
        };
        cx.collect(&effect_name(effect));
        cx.collect(if i == j { "empty selection" } else { "selection" });

        let first = ((start * len as f64) as usize).min(len);
        let last = ((end * len as f64) as usize).min(len).max(first);

        // Every sample the effect changed sits inside the reported selection (plus the ramp
        // margin); anything further out is exactly the value that was there before.
        for (index, (&before, &after)) in samples.iter().zip(rendered.samples.iter()).enumerate() {
            if index + margin < first || index >= last + margin {
                prop_assert!(
                    before == after,
                    "{} reported {start}..{end} ({first}..{last}) but changed sample {index} \
                     from {before} to {after} outside it",
                    effect_name(effect)
                );
            }
        }

        // ...and the selection covers what the effect claims to do.
        let duration = len as f64 / f64::from(rate);
        match effect {
            Effect::Mute => prop_assert!(
                rendered.samples[first..last]
                    .iter()
                    .skip(margin)
                    .take(last.saturating_sub(first).saturating_sub(2 * margin))
                    .all(|sample| *sample == 0.0),
                "mute reported {start}..{end} ({first}..{last}) but left samples audible inside it"
            ),
            Effect::Louder => {
                // `volume-effect.js:16-20`: the gain is `1.25` exactly between startSeconds
                // and endSeconds, so those samples are the input scaled by 1.25.
                let steady_start = (((start * duration) + 0.011) * f64::from(rate)).ceil() as usize;
                let steady_end = (((end * duration) - 0.011) * f64::from(rate)).floor() as usize;
                cx.collect(if steady_start < steady_end { "steady span" } else { "ramps only" });
                for index in steady_start..steady_end.min(len) {
                    let want = (f64::from(samples[index]) * 1.25) as f32;
                    prop_assert!(
                        rendered.samples[index] == want,
                        "louder reported {start}..{end} but sample {index} is {} not {want}",
                        rendered.samples[index]
                    );
                }
            }
            Effect::Reverse => {
                // Reverse is a permutation of the whole buffer (checked elsewhere), so the
                // samples it wrote are exactly the samples it reported.
                prop_assert!(
                    (first..last)
                        .filter(|&index| {
                            samples[index].to_bits() != rendered.samples[index].to_bits()
                        })
                        .count()
                        <= last - first,
                    "reverse reported {start}..{end} ({first}..{last}) but changed more samples"
                );
            }
            _ => {}
        }
    })
    .check();
}

// ------------------------------------------------------------------------------ regressions
/// A hand-written WAV can carry a sample rate far outside anything the browser renders. Echo
/// plans `max(length, (trimEnd + TAIL_SECONDS) * sampleRate)` samples, so at such a rate it
/// asked for a multi-gigabyte buffer and aborted the process. TurboWarp refuses the same
/// render (`new OfflineAudioContext(…)` throws outside 3000..768000 Hz), so the effect must do
/// nothing instead of allocating.
#[test]
fn echo_refuses_an_unrenderable_sample_rate() {
    let buffer = AudioBuffer::new(vec![0.5f32, -0.5], u32::MAX);
    assert!(
        effects::apply(Effect::Echo, &buffer, 0.0, 1.0).is_none(),
        "echo asked for {:.1} GiB",
        f64::from(u32::MAX) * effects::ECHO_TAIL_SECONDS * std::mem::size_of::<f64>() as f64 / 1e9
    );
    // A rate the browser does render still works.
    let normal = AudioBuffer::new(vec![0.5f32, -0.5], MAX_WEBAUDIO_RATE);
    assert!(effects::apply(Effect::Echo, &normal, 0.0, 1.0).is_some());
    // ...and every other effect keeps rendering at the hostile rate, since it allocates one
    // sample per input sample.
    for effect in ALL_EFFECTS {
        if effect == Effect::Echo {
            continue;
        }
        assert!(
            effects::apply(effect, &buffer, 0.0, 1.0).is_some(),
            "{} should still render at {} Hz",
            effect_name(effect),
            u32::MAX
        );
    }
}

/// The editor caps a sound at `SOUND_BYTE_LIMIT` 16-bit samples, so echoing the largest legal
/// sound fits inside the render budget instead of being refused.
#[test]
fn echo_renders_the_largest_legal_sound() {
    let len = SOUND_BYTE_LIMIT / 2; // 16-bit mono: 5,000,000 samples
    let buffer = AudioBuffer::new(vec![0.0f32; len], 44_100);
    let processed = effects::apply(Effect::Echo, &buffer, 0.0, 1.0)
        .expect("echo renders a sound at the upload size limit");
    let tail = (effects::ECHO_TAIL_SECONDS * 44_100.0).ceil() as usize;
    assert_eq!(processed.buffer.samples.len(), len + tail);
}
