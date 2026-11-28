//! V8 callbacks for the six software extensions shipped with scratch-vm.

use std::collections::HashSet;

use rw_core::Event;
use rw_native_audio::{AudioBackend, DecodedSound};
use rw_native_extensions::{
    NativeExtensions, PenColorParam, SensingAttribute, SpeechProvider, StereoPcmBuffer,
    TranslateProvider, VideoFrameProvider, VideoState, makey_key_to_scratch_key, synthesize_note,
};
use rw_native_extensions::video_sensing::VideoFrame;
use rw_stage_render::{DrawableId, GraphicEffect, SkinId, StageRenderer};

use crate::audio_bindings::{engine, engine_mut, play_generated, return_voice};
use crate::isolate::{bind_fn, emit_event};
use crate::network_media::{NetworkMedia, Poll, Request, Response, decode_speech};

#[derive(Default)]
pub(crate) struct ExtensionBindings {
    pub(crate) renderer: StageRenderer,
    pub(crate) extensions: NativeExtensions,
    pub(crate) translate_provider: Option<Box<dyn TranslateProvider>>,
    pub(crate) speech_provider: Option<Box<dyn SpeechProvider>>,
    pub(crate) network: Option<NetworkMedia>,
    video_provider: Option<Box<dyn VideoFrameProvider>>,
    video_preview: Option<(DrawableId, SkinId)>,
    video_hidden: bool,
    reported_unavailable: HashSet<&'static str>,
}

impl Default for ExtensionBindings {
    fn default() -> Self {
        let mut renderer = StageRenderer::default();
        // Speech and think bubbles are vector + text skins that re-rasterize at the drawn scale;
        // the platform rasterizer lives in this crate (`text_bubble.rs`).
        renderer.set_text_rasterizer(std::sync::Arc::new(crate::text_bubble::NativeTextRasterizer));
        Self {
            renderer,
            extensions: NativeExtensions::default(),
            translate_provider: None,
            speech_provider: None,
            network: None,
            video_provider: None,
            video_preview: None,
            video_hidden: false,
            reported_unavailable: HashSet::new(),
        }
    }
}

impl ExtensionBindings {
    pub(crate) fn set_video_provider(&mut self, provider: Option<Box<dyn VideoFrameProvider>>) {
        if let Some(previous) = &mut self.video_provider {
            previous.disable_video();
        }
        self.clear_video_preview();
        self.video_provider = provider;
        let video = &mut self.extensions.video_sensing;
        video.reset();
        if let Some(provider) = &mut self.video_provider {
            video.set_video_state(video.video_state(), Some(provider.as_mut()));
            video.set_video_transparency(video.transparency(), Some(provider.as_mut()));
        }
    }

    fn clear_video_preview(&mut self) {
        if let Some((drawable, skin)) = self.video_preview.take() {
            self.renderer.destroy_drawable(drawable, "video");
            self.renderer.destroy_skin(skin);
        }
    }

    fn show_video_frame(&mut self, frame: VideoFrame) {
        let VideoFrame { width, height, rgba } = frame;
        let (drawable, _) = if let Some((drawable, skin)) = self.video_preview {
            self.renderer.update_bitmap_skin(skin, width, height, rgba, Some(1), None);
            (drawable, skin)
        } else {
            // scratch-vm/src/io/video.js::_setupPreview places the private,
            // noninteractive bitmap between the backdrop and pen layers.
            let Some(drawable) = self.renderer.create_drawable("video") else { return };
            let skin = self.renderer.create_bitmap_skin(width, height, rgba, Some(1), None);
            self.renderer.mark_skin_as_private(skin);
            self.renderer.mark_drawable_as_noninteractive(drawable);
            self.renderer.update_drawable_skin_id(drawable, skin);
            self.video_preview = Some((drawable, skin));
            (drawable, skin)
        };
        let x_scale = if self.extensions.video_sensing.video_state().is_mirrored() { -100.0 } else { 100.0 };
        self.renderer.update_drawable_scale(drawable, [x_scale, 100.0]);
        self.update_video_ghost();
    }

    fn update_video_ghost(&mut self) {
        if let Some((drawable, _)) = self.video_preview {
            let ghost = if self.video_hidden { 100.0 } else { self.extensions.video_sensing.transparency() };
            self.renderer.update_drawable_effect(drawable, GraphicEffect::Ghost, ghost);
        }
    }
}

pub(crate) fn register(
    scope: &mut v8::PinScope<'_, '_, ()>,
    global: v8::Local<v8::ObjectTemplate>,
) {
    bind_fn(scope, global, "__rw_ext_clone_target", clone_target);
    bind_fn(scope, global, "__rw_ext_stop_all", stop_all);
    bind_fn(scope, global, "__rw_ext_pen", pen);
    bind_fn(scope, global, "__rw_ext_music_note", music_note);
    bind_fn(scope, global, "__rw_ext_music_drum", music_drum);
    bind_fn(scope, global, "__rw_ext_music_instrument", music_instrument);
    bind_fn(scope, global, "__rw_ext_music_tempo", music_tempo);
    bind_fn(scope, global, "__rw_ext_video_state", video_state);
    bind_fn(
        scope,
        global,
        "__rw_ext_video_transparency",
        video_transparency,
    );
    bind_fn(scope, global, "__rw_ext_video_poll", video_poll);
    bind_fn(scope, global, "__rw_ext_video_reset", video_reset);
    bind_fn(scope, global, "__rw_ext_video_analyze", video_analyze);
    bind_fn(scope, global, "__rw_ext_tts_language", tts_language);
    bind_fn(scope, global, "__rw_ext_tts_voice", tts_voice);
    bind_fn(scope, global, "__rw_ext_tts_prepare", tts_prepare);
    bind_fn(scope, global, "__rw_ext_tts_speak", tts_speak);
    bind_fn(scope, global, "__rw_ext_network_enabled", network_enabled);
    bind_fn(scope, global, "__rw_ext_network_translate", network_translate);
    bind_fn(scope, global, "__rw_ext_network_speak", network_speak);
    bind_fn(scope, global, "__rw_ext_network_poll", network_poll);
    bind_fn(scope, global, "__rw_ext_network_reset", network_reset);
    bind_fn(scope, global, "__rw_ext_translate", translate);
    bind_fn(
        scope,
        global,
        "__rw_ext_translate_viewer_language",
        translate_viewer_language,
    );
    bind_fn(scope, global, "__rw_ext_makey_tick", makey_tick);
    bind_fn(scope, global, "__rw_ext_makey_key_down", makey_key_down);
    bind_fn(
        scope,
        global,
        "__rw_ext_makey_key_pressed",
        makey_key_pressed,
    );
    bind_fn(scope, global, "__rw_ext_makey_sequence", makey_sequence);
}

pub(crate) fn bindings<'a>(scope: &'a mut v8::PinScope<'_, '_>) -> &'a mut ExtensionBindings {
    scope
        .get_slot_mut::<ExtensionBindings>()
        .expect("ExtensionBindings slot must be installed")
}

fn report_unavailable(scope: &mut v8::PinScope<'_, '_>, extension: &'static str, message: &str) {
    if bindings(scope).reported_unavailable.insert(extension) {
        emit_event(
            scope,
            Event::Error {
                message: message.into(),
                operation: Some(extension.into()),
            },
        );
    }
}

fn number(scope: &mut v8::PinScope<'_, '_>, value: v8::Local<v8::Value>) -> f64 {
    value.number_value(scope).unwrap_or_default()
}

fn clone_target(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let source = args.get(0).to_rust_string_lossy(scope);
    let target = args.get(1).to_rust_string_lossy(scope);
    bindings(scope)
        .extensions
        .on_target_cloned(&source, &target);
}

fn stop_all(
    scope: &mut v8::PinScope<'_, '_>,
    _args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let state = bindings(scope);
    if let Some(network) = &mut state.network {
        network.cancel_speech();
    }
    state.extensions.on_project_stop_all(
        state
            .speech_provider
            .as_mut()
            .map(|provider| provider.as_mut() as &mut dyn SpeechProvider),
    );
}

fn pen(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let action = args.get(0).to_rust_string_lossy(scope);
    let target = args.get(1).to_rust_string_lossy(scope);
    let arg = args.get(2);
    let value = if arg.is_number() {
        number(scope, arg)
    } else {
        0.0
    };
    let a = number(scope, args.get(3));
    let b = number(scope, args.get(4));
    let c = number(scope, args.get(5));
    let flag = args.get(6).boolean_value(scope);
    let text = arg.is_string().then(|| arg.to_rust_string_lossy(scope));
    let state = bindings(scope);
    let pen = &mut state.extensions.pen;
    let renderer = &mut state.renderer;
    match action.as_str() {
        "clear" => pen.pen_clear(renderer),
        "stamp" => pen.pen_stamp(value as i32, renderer),
        "down" => pen.pen_down(&target, value, a, renderer),
        "up" => pen.pen_up(&target),
        "move" => pen.on_target_moved(&target, value, a, b, c, flag, renderer),
        "isDown" => rv.set_bool(
            pen.target_state(&target)
                .is_some_and(|state| state.pen_down),
        ),
        "remove" => pen.remove_target_state(&target),
        "limits" => pen.set_misc_limits(value != 0.0),
        "color" => {
            let pen_state = pen.target_state_mut(&target);
            if let Some(color) = text {
                pen_state.set_color_hex(&color);
            } else {
                pen_state.set_color_decimal(value as i64);
            }
        }
        "param" => {
            if let Some(param) = text.as_deref().and_then(PenColorParam::from_scratch_str) {
                if flag {
                    pen.change_color_param(&target, param, a);
                } else {
                    pen.set_color_param(&target, param, a);
                }
            }
        }
        "setSize" => pen.set_size(&target, value),
        "changeSize" => pen.change_size(&target, value),
        "setHue" => pen.target_state_mut(&target).set_legacy_hue(value),
        "changeHue" => pen.target_state_mut(&target).change_legacy_hue(value),
        "setShade" => pen.target_state_mut(&target).set_legacy_shade(value),
        "changeShade" => pen.target_state_mut(&target).change_legacy_shade(value),
        _ => {}
    }
}

fn play_music(scope: &mut v8::PinScope<'_, '_>, rv: v8::ReturnValue, pcm: StereoPcmBuffer) {
    // The Music extension takes a snapshot of sprite volume and uses its own pitch
    // (scratch-vm scratch3_music/index.js:1014-1017, 1140-1165).
    let decoded = DecodedSound::new(pcm.sample_rate, 2, pcm.samples);
    let voice = play_generated(engine_mut(scope), "\0music", decoded);
    return_voice(rv, voice);
}

fn music_note(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    rv: v8::ReturnValue,
) {
    let target = args.get(0).to_rust_string_lossy(scope);
    let note = number(scope, args.get(1));
    let duration = number(scope, args.get(2));
    let volume = number(scope, args.get(3));
    let rate = engine(scope).sample_rate();
    let instrument = bindings(scope).extensions.music.instrument_for(&target);
    let pcm = synthesize_note(instrument, note, duration, volume, rate);
    play_music(scope, rv, pcm);
}

fn music_drum(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    rv: v8::ReturnValue,
) {
    let drum = number(scope, args.get(0));
    let volume = number(scope, args.get(1));
    let rate = engine(scope).sample_rate();
    let pcm = bindings(scope)
        .extensions
        .music
        .synthesize_target_drum(drum, volume, rate);
    play_music(scope, rv, pcm);
}

fn music_instrument(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let target = args.get(0).to_rust_string_lossy(scope);
    let instrument = number(scope, args.get(1));
    let midi = args.get(2).boolean_value(scope);
    let music = &mut bindings(scope).extensions.music;
    if midi {
        music.set_midi_instrument(&target, instrument);
    } else {
        music.set_instrument(&target, instrument);
    }
}

fn music_tempo(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let value = args.get(0);
    let tempo = value.is_number().then(|| number(scope, value));
    let music = &mut bindings(scope).extensions.music;
    if let Some(tempo) = tempo {
        music.set_tempo(tempo);
    }
    rv.set_double(music.tempo());
}

fn video_state(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let requested = VideoState::from_scratch_str(&args.get(0).to_rust_string_lossy(scope));
    let state = bindings(scope);
    let video = &mut state.extensions.video_sensing;
    let changed = requested.is_some_and(|requested| requested != video.video_state());
    if let Some(requested) = requested
        && changed
    {
        video.set_video_state(
            requested,
            state
                .video_provider
                .as_mut()
                .map(|provider| provider.as_mut() as &mut dyn VideoFrameProvider),
        );
        video.reset();
    }
    let current = video.video_state().as_scratch_str();
    if changed {
        state.clear_video_preview();
    }
    if let Some(value) = v8::String::new(scope, current) {
        rv.set(value.into());
    }
}

fn video_transparency(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let transparency = number(scope, args.get(0));
    let state = bindings(scope);
    let video = &mut state.extensions.video_sensing;
    video.set_video_transparency(
        transparency,
        state
            .video_provider
            .as_mut()
            .map(|provider| provider.as_mut() as &mut dyn VideoFrameProvider),
    );
    let transparency = video.transparency();
    state.update_video_ghost();
    rv.set_double(transparency);
}

fn video_poll(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let now = number(scope, args.get(0)) as u64;
    let restricted = args.get(1).boolean_value(scope);
    let hidden = args.get(2).boolean_value(scope);
    let state = bindings(scope);
    if state.video_hidden != hidden {
        state.video_hidden = hidden;
        state.update_video_ghost();
    }
    if restricted {
        return;
    }
    if let Some(provider) = &mut state.video_provider {
        let video = &mut state.extensions.video_sensing;
        if let Some(frame) = video.capture_frame(now, provider.as_mut()) {
            state.show_video_frame(frame);
        } else if let Some(message) = provider.failure().map(str::to_owned) {
            video.reset();
            state.clear_video_preview();
            report_unavailable(scope, "videoSensing", &message);
        }
    }
}

fn video_reset(
    scope: &mut v8::PinScope<'_, '_>,
    _args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    bindings(scope).extensions.video_sensing.reset();
}

fn video_analyze(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let attribute = SensingAttribute::from_scratch_str(&args.get(0).to_rust_string_lossy(scope))
        .unwrap_or(SensingAttribute::Direction);
    let restricted = args.get(1).boolean_value(scope);
    let target = args.get(2);
    let sprite = if target.is_string() {
        Some((
            target.to_rust_string_lossy(scope),
            number(scope, args.get(3)) as i32,
        ))
    } else {
        None
    };
    if bindings(scope).video_provider.is_none() {
        report_unavailable(
            scope,
            "videoSensing",
            "Video Sensing is unavailable without a camera provider.",
        );
        rv.set_double(-1.0);
        return;
    }
    let state = bindings(scope);
    let video = &mut state.extensions.video_sensing;
    video.set_privacy_restricted(restricted);
    let value = if let Some((target, drawable)) = sprite {
        video.video_on_sprite(&target, drawable, attribute, &mut state.renderer)
    } else {
        video.video_on_stage(attribute)
    };
    rv.set_double(value);
}

fn tts_language(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let lang = args.get(0).to_rust_string_lossy(scope);
    let tts = &mut bindings(scope).extensions.text2speech;
    tts.set_language(&lang);
    let current = tts.current_language_id();
    if let Some(value) = v8::String::new(scope, current) {
        rv.set(value.into());
    }
}

fn tts_voice(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let target = args.get(0).to_rust_string_lossy(scope);
    let voice = args.get(1).to_rust_string_lossy(scope);
    bindings(scope)
        .extensions
        .text2speech
        .set_voice(&target, &voice);
}

fn tts_prepare(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let target = args.get(0).to_rust_string_lossy(scope);
    let words = args.get(1).to_rust_string_lossy(scope);
    let request = bindings(scope)
        .extensions
        .text2speech
        .build_request(&target, &words);
    if let Ok(json) = serde_json::to_string(&request)
        && let Some(json) = v8::String::new(scope, &json)
        && let Some(value) = v8::json::parse(scope, json)
    {
        rv.set(value);
    }
}

fn tts_speak(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    rv: v8::ReturnValue,
) {
    let target = args.get(0).to_rust_string_lossy(scope);
    let words = args.get(1).to_rust_string_lossy(scope);
    if bindings(scope).speech_provider.is_none() {
        report_unavailable(
            scope,
            "text2speech",
            "Text to Speech is unavailable without a speech provider.",
        );
        return_voice(rv, None);
        return;
    }
    let state = bindings(scope);
    let decoded = state.speech_provider.as_mut().and_then(|provider| {
        let speech = state
            .extensions
            .text2speech
            .speak(&target, &words, provider.as_mut())
            .inspect_err(|err| log::warn!("Could not synthesize speech: {err}"))
            .ok()?;
        decode_speech(&speech.audio_bytes, speech.playback_rate, speech.volume_percent)
    });
    let voice = decoded.and_then(|sound| play_generated(engine_mut(scope), "\0speech", sound));
    return_voice(rv, voice);
}

fn network_enabled(
    scope: &mut v8::PinScope<'_, '_>,
    _args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    rv.set_bool(bindings(scope).network.is_some());
}

fn network_translate(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let text = args.get(0).to_rust_string_lossy(scope);
    let language = args.get(1).to_rust_string_lossy(scope);
    if let Some(id) = bindings(scope).network.as_mut()
        .and_then(|network| network.start(Request::Translate { language, text }))
    {
        rv.set_double(f64::from(id));
    }
}

fn network_speak(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let target = args.get(0).to_rust_string_lossy(scope);
    let words = args.get(1).to_rust_string_lossy(scope);
    let state = bindings(scope);
    let request = state.extensions.text2speech.build_request(&target, &words);
    if let Some(id) = state.network.as_mut().and_then(|network| network.start(Request::Speech(request))) {
        rv.set_double(f64::from(id));
    }
}

fn network_poll(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let id = args.get(0).uint32_value(scope).unwrap_or_default();
    let result = bindings(scope).network.as_mut().map(|network| network.poll(id));
    match result {
        Some(Poll::Pending) => {}
        Some(Poll::Done(Some(Response::Translation(text)))) => {
            if let Some(text) = v8::String::new(scope, &text) {
                rv.set(text.into());
            } else {
                rv.set_null();
            }
        }
        Some(Poll::Done(Some(Response::Speech(sound)))) => {
            return_voice(rv, play_generated(engine_mut(scope), "\0speech", sound));
        }
        _ => rv.set_null(),
    }
}

fn network_reset(
    scope: &mut v8::PinScope<'_, '_>,
    _args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    if let Some(network) = &mut bindings(scope).network {
        network.reset();
    }
}

fn translate(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let words = args.get(0).to_rust_string_lossy(scope);
    let language = args.get(1).to_rust_string_lossy(scope);
    if bindings(scope).translate_provider.is_none() {
        report_unavailable(
            scope,
            "translate",
            "Translate is unavailable without a translation provider.",
        );
    }
    let state = bindings(scope);
    let translated = if let Some(provider) = &mut state.translate_provider {
        state
            .extensions
            .translate
            .translate(&words, &language, provider.as_mut())
    } else {
        words
    };
    if let Some(value) = v8::String::new(scope, &translated) {
        rv.set(value.into());
    }
}

fn translate_viewer_language(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let locale = args.get(0).to_rust_string_lossy(scope);
    let translate = &mut bindings(scope).extensions.translate;
    translate.set_viewer_languages(&[locale]);
    let language = translate.viewer_language();
    if let Some(value) = v8::String::new(scope, language) {
        rv.set(value.into());
    }
}

fn makey_tick(
    scope: &mut v8::PinScope<'_, '_>,
    _args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    bindings(scope).extensions.makeymakey.tick_frame();
}

fn makey_key_down(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let key = args.get(0).to_rust_string_lossy(scope);
    let time = number(scope, args.get(1)) as u64;
    bindings(scope)
        .extensions
        .makeymakey
        .key_pressed(&key, time);
}

fn makey_key_pressed(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let key = args.get(0).to_rust_string_lossy(scope);
    let Ok(query) = v8::Local::<v8::Function>::try_from(args.get(1)) else {
        return;
    };
    let Some(scratch_key) = v8::String::new(scope, makey_key_to_scratch_key(&key)) else {
        return;
    };
    let receiver = v8::undefined(scope);
    let Some(result) = query.call(scope, receiver.into(), &[scratch_key.into()]) else {
        return;
    };
    let is_down = result.boolean_value(scope);
    rv.set_bool(
        bindings(scope)
            .extensions
            .makeymakey
            .when_key_pressed(&key, |_| is_down),
    );
}

fn makey_sequence(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let sequence = args.get(0).to_rust_string_lossy(scope);
    let time = number(scope, args.get(1)) as u64;
    rv.set_bool(
        bindings(scope)
            .extensions
            .makeymakey
            .when_code_pressed(&sequence, time),
    );
}
