// SPDX-License-Identifier: GPL-3.0-only

use std::io::Cursor;

use base64::{Engine, engine::general_purpose::STANDARD as BASE64};

use image::imageops::{self, FilterType};
use image::{ColorType, ImageEncoder, ImageReader, RgbaImage, codecs::png::PngEncoder};
use rw_core::Event;
use rw_stage_render::{NativeSvgRasterizer, RasterizedImage, SvgRasterizer};

use crate::audio_bindings::engine;
use crate::isolate::{bind_fn, emit_event};

pub(crate) fn register(
    scope: &mut v8::PinScope<'_, '_, ()>,
    global: v8::Local<v8::ObjectTemplate>,
) {
    bind_fn(scope, global, "__rw_decode_bitmap", decode_bitmap);
    bind_fn(scope, global, "__rw_resize_bitmap", resize_bitmap);
    bind_fn(
        scope,
        global,
        "__rw_encode_png_data_url",
        encode_png_data_url,
    );
    bind_fn(scope, global, "__rw_decode_data_url", decode_data_url);
    bind_fn(scope, global, "__rw_emit_thumbnail", emit_thumbnail);
    bind_fn(scope, global, "__rw_emit_sound_data", emit_sound_data);
    bind_fn(scope, global, "__rw_emit_project_saved", emit_project_saved);
    bind_fn(
        scope,
        global,
        "__rw_emit_recorded_sound",
        emit_recorded_sound,
    );
}

fn emit_recorded_sound(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let name = args.get(0).to_rust_string_lossy(scope);
    if let Some(wav) = bytes(args.get(1)) {
        emit_event(scope, Event::SoundRecorderEncoded { name, wav });
    }
}

fn bytes(value: v8::Local<v8::Value>) -> Option<Vec<u8>> {
    let view = v8::Local::<v8::ArrayBufferView>::try_from(value).ok()?;
    let mut bytes = vec![0; view.byte_length()];
    view.copy_contents(&mut bytes);
    Some(bytes)
}

pub(crate) fn byte_array<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    bytes: Vec<u8>,
) -> Option<v8::Local<'s, v8::Uint8Array>> {
    let len = bytes.len();
    let store = v8::ArrayBuffer::new_backing_store_from_vec(bytes).make_shared();
    let buffer = v8::ArrayBuffer::with_backing_store(scope, &store);
    v8::Uint8Array::new(scope, buffer, 0, len)
}

const MAX_BITMAP_DIM: u32 = 8192;

fn decode(encoded: &[u8]) -> Result<RgbaImage, image::ImageError> {
    let mut reader = ImageReader::new(Cursor::new(encoded)).with_guessed_format()?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(MAX_BITMAP_DIM);
    limits.max_image_height = Some(MAX_BITMAP_DIM);
    reader.limits(limits);
    Ok(reader.decode()?.into_rgba8())
}

fn png(img: &RgbaImage) -> Result<Vec<u8>, image::ImageError> {
    let mut out = Vec::new();
    PngEncoder::new(&mut out).write_image(
        img.as_raw(),
        img.width(),
        img.height(),
        ColorType::Rgba8.into(),
    )?;
    Ok(out)
}

pub(crate) fn straighten_alpha(image: &mut RasterizedImage) {
    if image.premultiplied {
        for [r, g, b, a] in image.rgba8.as_chunks_mut::<4>().0 {
            if *a == 0 {
                continue;
            }
            for channel in [r, g, b] {
                *channel = ((u32::from(*channel) * 255 + u32::from(*a) / 2) / u32::from(*a))
                    .min(255) as u8;
            }
        }
        image.premultiplied = false;
    }
}

fn return_bitmap(scope: &mut v8::PinScope<'_, '_>, mut rv: v8::ReturnValue, img: RgbaImage) {
    let width = v8::Integer::new_from_unsigned(scope, img.width());
    let height = v8::Integer::new_from_unsigned(scope, img.height());
    if let Some(pixels) = byte_array(scope, img.into_raw()) {
        rv.set(
            v8::Array::new_with_elements(scope, &[width.into(), height.into(), pixels.into()])
                .into(),
        );
    }
}

fn decode_bitmap(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    rv: v8::ReturnValue,
) {
    if let Some(encoded) = bytes(args.get(0))
        && let Ok(img) = decode(&encoded)
    {
        return_bitmap(scope, rv, img);
    }
}

fn bitmap_from_args(
    scope: &mut v8::PinScope<'_, '_>,
    args: &v8::FunctionCallbackArguments,
) -> Option<RgbaImage> {
    let width = args.get(1).uint32_value(scope)?;
    let height = args.get(2).uint32_value(scope)?;
    if !(1..=MAX_BITMAP_DIM).contains(&width) || !(1..=MAX_BITMAP_DIM).contains(&height) {
        return None;
    }
    let pixels = bytes(args.get(0))?;
    if pixels.len() != width as usize * height as usize * 4 {
        return None;
    }
    RgbaImage::from_raw(width, height, pixels)
}

fn resize_bitmap(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    rv: v8::ReturnValue,
) {
    let width = args.get(3).uint32_value(scope).unwrap_or_default();
    let height = args.get(4).uint32_value(scope).unwrap_or_default();
    if (1..=MAX_BITMAP_DIM).contains(&width)
        && (1..=MAX_BITMAP_DIM).contains(&height)
        && let Some(img) = bitmap_from_args(scope, &args)
    {
        return_bitmap(
            scope,
            rv,
            imageops::resize(&img, width, height, FilterType::Nearest),
        );
    }
}

fn encode_png_data_url(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    if let Some(img) = bitmap_from_args(scope, &args)
        && let Ok(encoded) = png(&img)
    {
        let url = format!("data:image/png;base64,{}", BASE64.encode(encoded));
        if let Some(url) = v8::String::new(scope, &url) {
            rv.set(url.into());
        }
    }
}

fn decode_data_url(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let url = args.get(0).to_rust_string_lossy(scope);
    if let Some((prefix, payload)) = url.split_once(',')
        && prefix.starts_with("data:")
        && prefix.ends_with(";base64")
        && let Ok(decoded) = BASE64.decode(payload)
        && let Some(array) = byte_array(scope, decoded)
    {
        rv.set(array.into());
    }
}

fn emit_thumbnail(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    // rw-gui asks for a raster whose longest side tracks the sprite tile's device size
    // (`Command::GetCostumeThumbnail.size`); bitmaps stay at the historical 96 px.
    const DEFAULT_SIZE: u32 = 96;
    // Same cap as `rw-gui`'s `THUMBNAIL_MAX_PX`.
    const MAX_SIZE: u32 = 1024;
    let target = args.get(0).to_rust_string_lossy(scope);
    let index = args.get(1).uint32_value(scope).unwrap_or_default() as usize;
    let encoded = bytes(args.get(2));
    let is_svg = args.get(3).boolean_value(scope);
    let requested = args.get(4).uint32_value(scope).unwrap_or(DEFAULT_SIZE);
    let asset_id = args.get(5).to_rust_string_lossy(scope);
    // A bitmap costume is served as a bitmap upstream, so it stays at the historical 96 px.
    let size = if is_svg {
        requested.clamp(1, MAX_SIZE)
    } else {
        DEFAULT_SIZE
    };
    let img = encoded.and_then(|encoded| {
        if is_svg {
            let rasterizer = NativeSvgRasterizer;
            let meta = rasterizer.parse_metadata(&encoded).ok()?;
            let scale = f64::from(size) / meta.size[0].max(meta.size[1]).max(1.0);
            let mut rendered = rasterizer.rasterize(&encoded, scale as f32, size).ok()?;
            straighten_alpha(&mut rendered);
            RgbaImage::from_raw(rendered.width, rendered.height, rendered.rgba8)
        } else {
            decode(&encoded).ok().map(|img| {
                image::DynamicImage::ImageRgba8(img)
                    .resize(size, size, FilterType::Triangle)
                    .into_rgba8()
            })
        }
    });
    // Always answer: a failure reply (`image: None`) stops the GUI from retrying a broken asset.
    emit_event(
        scope,
        Event::CostumeThumbnail {
            target,
            index,
            asset_id,
            image: img.map(|img| {
                std::sync::Arc::new(rw_core::ThumbnailImage {
                    width: img.width(),
                    height: img.height(),
                    rgba: img.into_raw().into(),
                })
            }),
        },
    );
    rv.set_bool(true);
}

fn emit_sound_data(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let target = args.get(0).to_rust_string_lossy(scope);
    let index = args.get(1).uint32_value(scope).unwrap_or_default() as usize;
    let id = args.get(2).to_rust_string_lossy(scope);
    let label = args.get(3).to_rust_string_lossy(scope);
    let size = args.get(4).uint32_value(scope).unwrap_or_default() as usize;
    let asset_request = args.get(5).boolean_value(scope);
    let Some(sound) = engine(scope).decoded_sound(&id) else {
        return;
    };
    let channels = usize::from(sound.channels);
    let channel = |offset| {
        sound
            .samples
            .iter()
            .skip(offset)
            .step_by(channels)
            .copied()
            .collect()
    };
    let event = if asset_request {
        Event::SoundSamples {
            target,
            index,
            asset_id: label,
            sample_rate: sound.sample_rate,
            channels: (0..channels).map(channel).collect(),
        }
    } else {
        Event::SoundData {
            target,
            index,
            name: label,
            size,
            rate: sound.sample_rate,
            channels: u32::from(sound.channels),
            samples: channel(0),
        }
    };
    emit_event(scope, event);
    rv.set_bool(true);
}

fn emit_project_saved(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    if let Some(bytes) = bytes(args.get(0)) {
        emit_event(scope, Event::ProjectSaved { bytes });
    }
}
