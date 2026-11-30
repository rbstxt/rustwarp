//! V8 native host callbacks bridging `scratch-vm`'s renderer calls directly to
//! `rw_stage_render::StageRenderer` stored in the V8 isolate slot.
//!
//! Licensed under GPL-3.0-only (RustWarp).

use rw_stage_render::{
    ID_NONE, NativeSvgRasterizer, PenAttributes, Rectangle, StageRenderer, TextBubbleKind,
    TextRasterizer, order_float_to_i64,
};

use crate::asset_bindings::straighten_alpha;
use crate::ext_bindings::{ExtensionBindings, bindings};
use crate::isolate::bind_fn;
use crate::text_bubble::NativeTextRasterizer;

/// Register all `__rw_stage_*` native callbacks on the V8 global template.
pub fn register_stage_bindings(
    scope: &mut v8::PinScope<'_, '_, ()>,
    global: v8::Local<v8::ObjectTemplate>,
) {
    bind_fn(
        scope,
        global,
        "__rw_stage_set_layer_group_ordering",
        cb_set_layer_group_ordering,
    );
    bind_fn(
        scope,
        global,
        "__rw_stage_set_stage_size",
        cb_set_stage_size,
    );
    bind_fn(
        scope,
        global,
        "__rw_stage_get_native_size",
        cb_get_native_size,
    );
    bind_fn(
        scope,
        global,
        "__rw_stage_set_background_color",
        cb_set_background_color,
    );
    bind_fn(
        scope,
        global,
        "__rw_stage_set_use_high_quality_render",
        cb_set_use_high_quality_render,
    );
    bind_fn(
        scope,
        global,
        "__rw_stage_set_offscreen_touching",
        cb_set_offscreen_touching,
    );
    bind_fn(
        scope,
        global,
        "__rw_stage_set_private_skin_access",
        cb_set_private_skin_access,
    );

    // Drawable lifecycle
    bind_fn(
        scope,
        global,
        "__rw_stage_create_drawable",
        cb_create_drawable,
    );
    bind_fn(
        scope,
        global,
        "__rw_stage_destroy_drawable",
        cb_destroy_drawable,
    );
    bind_fn(
        scope,
        global,
        "__rw_stage_get_drawable_order",
        cb_get_drawable_order,
    );
    bind_fn(
        scope,
        global,
        "__rw_stage_set_drawable_order",
        cb_set_drawable_order,
    );
    bind_fn(
        scope,
        global,
        "__rw_stage_mark_drawable_noninteractive",
        cb_mark_drawable_noninteractive,
    );

    // Skins
    bind_fn(scope, global, "__rw_stage_text_skin", cb_text_skin);
    bind_fn(
        scope,
        global,
        "__rw_stage_create_bitmap_skin",
        cb_create_bitmap_skin,
    );
    bind_fn(
        scope,
        global,
        "__rw_stage_update_bitmap_skin",
        cb_update_bitmap_skin,
    );
    bind_fn(
        scope,
        global,
        "__rw_stage_create_svg_skin",
        cb_create_svg_skin,
    );
    bind_fn(
        scope,
        global,
        "__rw_stage_update_svg_skin",
        cb_update_svg_skin,
    );
    bind_fn(
        scope,
        global,
        "__rw_stage_create_pen_skin",
        cb_create_pen_skin,
    );
    bind_fn(scope, global, "__rw_stage_destroy_skin", cb_destroy_skin);
    bind_fn(
        scope,
        global,
        "__rw_stage_mark_skin_private",
        cb_mark_skin_private,
    );
    bind_fn(scope, global, "__rw_stage_get_skin_size", cb_get_skin_size);
    bind_fn(
        scope,
        global,
        "__rw_stage_get_current_skin_size",
        cb_get_current_skin_size,
    );
    bind_fn(
        scope,
        global,
        "__rw_stage_get_skin_rotation_center",
        cb_get_skin_rotation_center,
    );

    // Batched per-frame command queue + direct pen ops
    bind_fn(scope, global, "__rw_stage_apply_batch", cb_apply_batch);
    bind_fn(scope, global, "__rw_stage_pen_clear", cb_pen_clear);
    bind_fn(scope, global, "__rw_stage_pen_point", cb_pen_point);
    bind_fn(scope, global, "__rw_stage_pen_line", cb_pen_line);
    bind_fn(scope, global, "__rw_stage_pen_stamp", cb_pen_stamp);

    // Queries & rendering
    bind_fn(scope, global, "__rw_stage_get_bounds", cb_get_bounds);
    bind_fn(
        scope,
        global,
        "__rw_stage_get_bounds_for_bubble",
        cb_get_bounds_for_bubble,
    );
    bind_fn(
        scope,
        global,
        "__rw_stage_get_fenced_position",
        cb_get_fenced_position,
    );
    bind_fn(
        scope,
        global,
        "__rw_stage_is_touching_drawables",
        cb_is_touching_drawables,
    );
    bind_fn(
        scope,
        global,
        "__rw_stage_is_touching_color",
        cb_is_touching_color,
    );
    bind_fn(
        scope,
        global,
        "__rw_stage_drawable_touching",
        cb_drawable_touching,
    );
    bind_fn(scope, global, "__rw_stage_pick", cb_pick);
    bind_fn(scope, global, "__rw_stage_skin_is_blank", cb_skin_is_blank);
    bind_fn(scope, global, "__rw_stage_sample_color", cb_sample_color);
    bind_fn(scope, global, "__rw_stage_draw", cb_draw);
}

#[inline]
fn stage_mut<'a>(scope: &'a mut v8::PinScope<'_, '_>) -> &'a mut StageRenderer {
    &mut bindings(scope).renderer
}

#[inline]
fn stage_ref<'a>(scope: &'a v8::PinScope<'_, '_>) -> &'a StageRenderer {
    &scope
        .get_slot::<ExtensionBindings>()
        .expect("ExtensionBindings slot must be installed")
        .renderer
}

fn read_bytes(val: v8::Local<v8::Value>) -> Vec<u8> {
    if let Ok(view) = v8::Local::<v8::ArrayBufferView>::try_from(val) {
        let len = view.byte_length();
        let mut buf = vec![0u8; len];
        view.copy_contents(&mut buf);
        return buf;
    }
    Vec::new()
}

fn read_i32_array(scope: &mut v8::PinScope<'_, '_>, val: v8::Local<v8::Value>) -> Option<Vec<i32>> {
    if val.is_null_or_undefined() {
        return None;
    }
    if let Ok(arr) = v8::Local::<v8::Array>::try_from(val) {
        let len = arr.length();
        let mut out = Vec::with_capacity(len as usize);
        for i in 0..len {
            if let Some(el) = arr.get_index(scope, i)
                && let Some(n) = el.int32_value(scope)
            {
                out.push(n);
            }
        }
        return Some(out);
    }
    if let Ok(view) = v8::Local::<v8::Int32Array>::try_from(val) {
        let byte_len = view.byte_length();
        let mut bytes = vec![0u8; byte_len];
        view.copy_contents(&mut bytes);
        let out: Vec<i32> = bytes
            .as_chunks::<4>()
            .0
            .iter()
            .map(|c| i32::from_ne_bytes(*c))
            .collect();
        return Some(out);
    }
    None
}

fn make_pair<'s>(scope: &mut v8::PinScope<'s, '_>, a: f64, b: f64) -> v8::Local<'s, v8::Array> {
    let arr = v8::Array::new(scope, 2);
    let va = v8::Number::new(scope, a);
    let vb = v8::Number::new(scope, b);
    arr.set_index(scope, 0, va.into());
    arr.set_index(scope, 1, vb.into());
    arr
}

fn make_rect_obj<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    rect: Rectangle,
) -> v8::Local<'s, v8::Object> {
    let obj = v8::Object::new(scope);
    let set_num = |scope: &mut v8::PinScope<'s, '_>, k: &str, v: f64| {
        let key = v8::String::new(scope, k).unwrap();
        let val = v8::Number::new(scope, v);
        obj.set(scope, key.into(), val.into());
    };
    set_num(scope, "left", rect.left);
    set_num(scope, "right", rect.right);
    set_num(scope, "bottom", rect.bottom);
    set_num(scope, "top", rect.top);
    obj
}

// -----------------------------------------------------------------------------
// Stage configuration callbacks
// -----------------------------------------------------------------------------

fn cb_set_layer_group_ordering(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let Ok(arr) = v8::Local::<v8::Array>::try_from(args.get(0)) else {
        return;
    };
    let len = arr.length();
    let mut owned = Vec::with_capacity(len as usize);
    for i in 0..len {
        if let Some(el) = arr.get_index(scope, i) {
            owned.push(el.to_rust_string_lossy(scope));
        }
    }
    if !owned.is_empty() {
        let refs: Vec<&str> = owned.iter().map(String::as_str).collect();
        stage_mut(scope).set_layer_group_ordering(&refs);
    }
}

fn cb_set_stage_size(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let x_left = args.get(0).number_value(scope).unwrap_or(-240.0);
    let x_right = args.get(1).number_value(scope).unwrap_or(240.0);
    let y_bottom = args.get(2).number_value(scope).unwrap_or(-180.0);
    let y_top = args.get(3).number_value(scope).unwrap_or(180.0);
    stage_mut(scope).set_stage_size(x_left, x_right, y_bottom, y_top);
}

fn cb_get_native_size(
    scope: &mut v8::PinScope<'_, '_>,
    _args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let [w, h] = stage_ref(scope).native_size();
    let arr = make_pair(scope, w as f64, h as f64);
    rv.set(arr.into());
}

fn cb_set_background_color(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let r = args.get(0).number_value(scope).unwrap_or(1.0) as f32;
    let g = args.get(1).number_value(scope).unwrap_or(1.0) as f32;
    let b = args.get(2).number_value(scope).unwrap_or(1.0) as f32;
    let a = args.get(3).number_value(scope).unwrap_or(1.0) as f32;
    stage_mut(scope).set_background_color(r, g, b, a);
}

fn cb_set_use_high_quality_render(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let enabled = args.get(0).boolean_value(scope);
    stage_mut(scope).set_use_high_quality_render(enabled);
}

fn cb_set_offscreen_touching(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let enabled = args.get(0).boolean_value(scope);
    stage_mut(scope).offscreen_touching = enabled;
}

fn cb_set_private_skin_access(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let allow = args.get(0).boolean_value(scope);
    stage_mut(scope).allow_private_skin_access = allow;
}

// -----------------------------------------------------------------------------
// Drawable lifecycle callbacks
// -----------------------------------------------------------------------------

fn cb_create_drawable(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let group = args.get(0).to_rust_string_lossy(scope);
    let id = stage_mut(scope).create_drawable(&group).unwrap_or(ID_NONE);
    rv.set(v8::Integer::new(scope, id).into());
}

fn cb_destroy_drawable(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let id = args.get(0).int32_value(scope).unwrap_or(ID_NONE);
    let group = args.get(1).to_rust_string_lossy(scope);
    let removed = stage_mut(scope).destroy_drawable(id, &group);
    rv.set(v8::Boolean::new(scope, removed).into());
}

fn cb_get_drawable_order(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let id = args.get(0).int32_value(scope).unwrap_or(ID_NONE);
    let order = stage_ref(scope)
        .get_drawable_order(id)
        .map_or(ID_NONE, |idx| idx as i32);
    rv.set(v8::Integer::new(scope, order).into());
}

fn cb_set_drawable_order(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let id = args.get(0).int32_value(scope).unwrap_or(ID_NONE);
    let order = order_float_to_i64(args.get(1).number_value(scope).unwrap_or(0.0));
    let group = args.get(2).to_rust_string_lossy(scope);
    let is_relative = args.get(3).boolean_value(scope);
    let min_val = args.get(4);
    let min_in_group = if min_val.is_null_or_undefined() {
        None
    } else {
        min_val
            .int32_value(scope)
            .and_then(|v| (v >= 0).then_some(v as usize))
    };
    let result = stage_mut(scope)
        .set_drawable_order(id, order, &group, is_relative, min_in_group)
        .map_or(ID_NONE, |idx| idx as i32);
    rv.set(v8::Integer::new(scope, result).into());
}

fn cb_mark_drawable_noninteractive(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    if let Some(id) = args.get(0).int32_value(scope) {
        stage_mut(scope).mark_drawable_as_noninteractive(id);
    }
}

// -----------------------------------------------------------------------------
// Skin callbacks
// -----------------------------------------------------------------------------

fn cb_text_skin(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let existing = args.get(0);
    let kind = if args.get(1).to_rust_string_lossy(scope) == "say" {
        TextBubbleKind::Say
    } else {
        TextBubbleKind::Think
    };
    let text = args.get(2).to_rust_string_lossy(scope);
    let points_left = args.get(3).boolean_value(scope);
    // `TextBubbleSkin.getTexture` rasterizes the bubble at the drawn scale, not at a fixed
    // density (`scratch-render src/TextBubbleSkin.js:265-292`). The initial texture is the 1x
    // one; the renderer re-rasterizes through this rasterizer on the first draw at another scale
    // (`StageRenderer::set_text_bubble_skin`).
    const INITIAL_SCALE: f64 = 1.0;
    let Ok(size) = NativeTextRasterizer.text_bubble_size(&text) else {
        rv.set_int32(ID_NONE);
        return;
    };
    let Ok(mut image) =
        NativeTextRasterizer.rasterize_text_bubble(kind, &text, points_left, INITIAL_SCALE as f32)
    else {
        rv.set_int32(ID_NONE);
        return;
    };
    straighten_alpha(&mut image);
    let texture_scale = Some(INITIAL_SCALE as u32);
    let id = if existing.is_null() {
        stage_mut(scope).create_bitmap_skin(
            image.width,
            image.height,
            image.rgba8,
            texture_scale,
            Some([0.0, 0.0]),
        )
    } else {
        let id = existing.int32_value(scope).unwrap_or(ID_NONE);
        stage_mut(scope).update_bitmap_skin(
            id,
            image.width,
            image.height,
            image.rgba8,
            texture_scale,
            Some([0.0, 0.0]),
        );
        id
    };
    stage_mut(scope).set_text_bubble_skin(
        id,
        kind,
        text,
        points_left,
        size,
        INITIAL_SCALE,
        std::sync::Arc::new(NativeTextRasterizer),
    );
    rv.set_int32(id);
}

fn cb_create_bitmap_skin(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let mut rgba = read_bytes(args.get(0));
    let width = args.get(1).uint32_value(scope).unwrap_or(0);
    let height = args.get(2).uint32_value(scope).unwrap_or(0);
    let resolution = args.get(3).uint32_value(scope).filter(|&r| r > 0);
    let has_center = args.get(4).boolean_value(scope);
    let center = if has_center {
        let cx = args.get(5).number_value(scope).unwrap_or(0.0);
        let cy = args.get(6).number_value(scope).unwrap_or(0.0);
        Some([cx, cy])
    } else {
        None
    };

    let expected_len = (width as usize).saturating_mul(height as usize).saturating_mul(4);
    if expected_len > 0 && rgba.len() != expected_len {
        rgba.resize(expected_len, 0);
    }

    let id = stage_mut(scope).create_bitmap_skin(width, height, rgba, resolution, center);
    rv.set(v8::Integer::new(scope, id).into());
}

fn cb_update_bitmap_skin(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let skin_id = args.get(0).int32_value(scope).unwrap_or(ID_NONE);
    let mut rgba = read_bytes(args.get(1));
    let width = args.get(2).uint32_value(scope).unwrap_or(0);
    let height = args.get(3).uint32_value(scope).unwrap_or(0);
    let resolution = args.get(4).uint32_value(scope).filter(|&r| r > 0);
    let has_center = args.get(5).boolean_value(scope);
    let center = if has_center {
        let cx = args.get(6).number_value(scope).unwrap_or(0.0);
        let cy = args.get(7).number_value(scope).unwrap_or(0.0);
        Some([cx, cy])
    } else {
        None
    };

    let expected_len = (width as usize).saturating_mul(height as usize).saturating_mul(4);
    if expected_len > 0 && rgba.len() != expected_len {
        rgba.resize(expected_len, 0);
    }

    stage_mut(scope).update_bitmap_skin(skin_id, width, height, rgba, resolution, center);
}

fn cb_create_svg_skin(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let svg_str = args.get(0).to_rust_string_lossy(scope);
    let has_center = args.get(1).boolean_value(scope);
    let center = if has_center {
        let cx = args.get(2).number_value(scope).unwrap_or(0.0);
        let cy = args.get(3).number_value(scope).unwrap_or(0.0);
        Some([cx, cy])
    } else {
        None
    };

    let stage = stage_mut(scope);
    let id = match stage.create_svg_skin_with_rasterizer(
        svg_str.as_bytes(),
        center,
        &NativeSvgRasterizer,
    ) {
        Ok(id) => id,
        Err(err) => {
            log::warn!("[rw-native-runtime] createSVGSkin failed ({err}); falling back to empty bitmap skin");
            stage.create_bitmap_skin(1, 1, vec![0, 0, 0, 0], Some(1), center)
        }
    };
    rv.set(v8::Integer::new(scope, id).into());
}

fn cb_update_svg_skin(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let skin_id = args.get(0).int32_value(scope).unwrap_or(ID_NONE);
    let svg_str = args.get(1).to_rust_string_lossy(scope);
    let has_center = args.get(2).boolean_value(scope);
    let center = if has_center {
        let cx = args.get(3).number_value(scope).unwrap_or(0.0);
        let cy = args.get(4).number_value(scope).unwrap_or(0.0);
        Some([cx, cy])
    } else {
        None
    };

    if let Err(err) = stage_mut(scope).update_svg_skin_with_rasterizer(
        skin_id,
        svg_str.as_bytes(),
        center,
        &NativeSvgRasterizer,
    ) {
        log::warn!("[rw-native-runtime] updateSVGSkin({skin_id}) failed: {err}");
    }
}

fn cb_create_pen_skin(
    scope: &mut v8::PinScope<'_, '_>,
    _args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let id = stage_mut(scope).create_pen_skin();
    rv.set(v8::Integer::new(scope, id).into());
}

fn cb_destroy_skin(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    if let Some(id) = args.get(0).int32_value(scope) {
        stage_mut(scope).destroy_skin(id);
    }
}

fn cb_mark_skin_private(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    if let Some(id) = args.get(0).int32_value(scope) {
        stage_mut(scope).mark_skin_as_private(id);
    }
}

fn cb_get_skin_size(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let id = args.get(0).int32_value(scope).unwrap_or(ID_NONE);
    let [w, h] = stage_ref(scope).get_skin_size(id).unwrap_or([0.0, 0.0]);
    let arr = make_pair(scope, w, h);
    rv.set(arr.into());
}

fn cb_get_current_skin_size(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let id = args.get(0).int32_value(scope).unwrap_or(ID_NONE);
    let [w, h] = stage_ref(scope)
        .get_current_skin_size(id)
        .unwrap_or([0.0, 0.0]);
    let arr = make_pair(scope, w, h);
    rv.set(arr.into());
}

fn cb_get_skin_rotation_center(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let id = args.get(0).int32_value(scope).unwrap_or(ID_NONE);
    let [cx, cy] = stage_ref(scope)
        .get_skin_rotation_center(id)
        .unwrap_or([0.0, 0.0]);
    let arr = make_pair(scope, cx, cy);
    rv.set(arr.into());
}

// -----------------------------------------------------------------------------
// Batched command stream + direct pen callbacks
// -----------------------------------------------------------------------------

fn cb_apply_batch(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let arg0 = args.get(0);
    let floats: Vec<f32> = if let Ok(view) = v8::Local::<v8::Float32Array>::try_from(arg0) {
        let byte_len = view.byte_length();
        let mut bytes = vec![0u8; byte_len];
        view.copy_contents(&mut bytes);
        bytes
            .as_chunks::<4>()
            .0
            .iter()
            .map(|c| f32::from_ne_bytes(*c))
            .collect()
    } else if let Ok(arr) = v8::Local::<v8::Array>::try_from(arg0) {
        let len = arr.length();
        let mut out = Vec::with_capacity(len as usize);
        for i in 0..len {
            let v = arr
                .get_index(scope, i)
                .and_then(|el| el.number_value(scope))
                .unwrap_or(0.0) as f32;
            out.push(v);
        }
        out
    } else {
        rv.set(v8::Integer::new_from_unsigned(scope, 0).into());
        return;
    };

    let count = stage_mut(scope).apply_flat_commands(&floats) as u32;
    rv.set(v8::Integer::new_from_unsigned(scope, count).into());
}

fn cb_pen_clear(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let pen_skin_id = args.get(0).int32_value(scope).unwrap_or(ID_NONE);
    stage_mut(scope).pen_clear(pen_skin_id);
}

fn cb_pen_point(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let pen_skin_id = args.get(0).int32_value(scope).unwrap_or(ID_NONE);
    let attrs = PenAttributes {
        color4f: [
            args.get(1).number_value(scope).unwrap_or(0.0) as f32,
            args.get(2).number_value(scope).unwrap_or(0.0) as f32,
            args.get(3).number_value(scope).unwrap_or(1.0) as f32,
            args.get(4).number_value(scope).unwrap_or(1.0) as f32,
        ],
        diameter: args.get(5).number_value(scope).unwrap_or(1.0) as f32,
    };
    let x = args.get(6).number_value(scope).unwrap_or(0.0);
    let y = args.get(7).number_value(scope).unwrap_or(0.0);
    stage_mut(scope).pen_point(pen_skin_id, attrs, x, y);
}

fn cb_pen_line(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let pen_skin_id = args.get(0).int32_value(scope).unwrap_or(ID_NONE);
    let attrs = PenAttributes {
        color4f: [
            args.get(1).number_value(scope).unwrap_or(0.0) as f32,
            args.get(2).number_value(scope).unwrap_or(0.0) as f32,
            args.get(3).number_value(scope).unwrap_or(1.0) as f32,
            args.get(4).number_value(scope).unwrap_or(1.0) as f32,
        ],
        diameter: args.get(5).number_value(scope).unwrap_or(1.0) as f32,
    };
    let x0 = args.get(6).number_value(scope).unwrap_or(0.0);
    let y0 = args.get(7).number_value(scope).unwrap_or(0.0);
    let x1 = args.get(8).number_value(scope).unwrap_or(0.0);
    let y1 = args.get(9).number_value(scope).unwrap_or(0.0);
    stage_mut(scope).pen_line(pen_skin_id, attrs, x0, y0, x1, y1);
}

fn cb_pen_stamp(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let pen_skin_id = args.get(0).int32_value(scope).unwrap_or(ID_NONE);
    let drawable_id = args.get(1).int32_value(scope).unwrap_or(ID_NONE);
    stage_mut(scope).pen_stamp(pen_skin_id, drawable_id);
}

// -----------------------------------------------------------------------------
// Bounds, fencing, touching, picking & draw callbacks
// -----------------------------------------------------------------------------

fn cb_get_bounds(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let id = args.get(0).int32_value(scope).unwrap_or(ID_NONE);
    let rect = stage_mut(scope)
        .get_bounds(id)
        .unwrap_or_else(|| Rectangle::from_bounds(0.0, 0.0, 0.0, 0.0));
    let obj = make_rect_obj(scope, rect);
    rv.set(obj.into());
}

fn cb_get_bounds_for_bubble(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let id = args.get(0).int32_value(scope).unwrap_or(ID_NONE);
    let rect = stage_mut(scope)
        .get_bounds_for_bubble(id)
        .unwrap_or_else(|| Rectangle::from_bounds(0.0, 0.0, 0.0, 0.0));
    let obj = make_rect_obj(scope, rect);
    rv.set(obj.into());
}

fn cb_get_fenced_position(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let id = args.get(0).int32_value(scope).unwrap_or(ID_NONE);
    let x = args.get(1).number_value(scope).unwrap_or(0.0);
    let y = args.get(2).number_value(scope).unwrap_or(0.0);
    let [fx, fy] = stage_mut(scope).get_fenced_position_of_drawable(id, [x, y]);
    let arr = make_pair(scope, fx, fy);
    rv.set(arr.into());
}

fn cb_is_touching_drawables(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let id = args.get(0).int32_value(scope).unwrap_or(ID_NONE);
    let candidates = read_i32_array(scope, args.get(1));
    let touching = stage_mut(scope).is_touching_drawables(id, candidates.as_deref());
    rv.set(v8::Boolean::new(scope, touching).into());
}

fn cb_is_touching_color(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let id = args.get(0).int32_value(scope).unwrap_or(ID_NONE);
    let r = args.get(1).number_value(scope).unwrap_or(0.0).clamp(0.0, 255.0) as u8;
    let g = args.get(2).number_value(scope).unwrap_or(0.0).clamp(0.0, 255.0) as u8;
    let b = args.get(3).number_value(scope).unwrap_or(0.0).clamp(0.0, 255.0) as u8;
    let has_mask = args.get(4).boolean_value(scope);
    let mask = if has_mask {
        let mr = args.get(5).number_value(scope).unwrap_or(0.0).clamp(0.0, 255.0) as u8;
        let mg = args.get(6).number_value(scope).unwrap_or(0.0).clamp(0.0, 255.0) as u8;
        let mb = args.get(7).number_value(scope).unwrap_or(0.0).clamp(0.0, 255.0) as u8;
        Some([mr, mg, mb])
    } else {
        None
    };
    let touching = stage_mut(scope).is_touching_color(id, [r, g, b], mask);
    rv.set(v8::Boolean::new(scope, touching).into());
}

fn cb_drawable_touching(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let id = args.get(0).int32_value(scope).unwrap_or(ID_NONE);
    let client_w = args.get(1).number_value(scope).unwrap_or(480.0);
    let client_h = args.get(2).number_value(scope).unwrap_or(360.0);
    let cx = args.get(3).number_value(scope).unwrap_or(0.0);
    let cy = args.get(4).number_value(scope).unwrap_or(0.0);
    let tw = args.get(5).number_value(scope).unwrap_or(1.0);
    let th = args.get(6).number_value(scope).unwrap_or(1.0);
    let touching = stage_mut(scope).drawable_touching(id, client_w, client_h, cx, cy, tw, th);
    rv.set(v8::Boolean::new(scope, touching).into());
}

fn cb_pick(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let client_w = args.get(0).number_value(scope).unwrap_or(480.0);
    let client_h = args.get(1).number_value(scope).unwrap_or(360.0);
    let cx = args.get(2).number_value(scope).unwrap_or(0.0);
    let cy = args.get(3).number_value(scope).unwrap_or(0.0);
    let tw = args.get(4).number_value(scope).unwrap_or(1.0);
    let th = args.get(5).number_value(scope).unwrap_or(1.0);
    let candidates = read_i32_array(scope, args.get(6));
    let hit = stage_mut(scope).pick(client_w, client_h, cx, cy, tw, th, candidates.as_deref());
    rv.set(v8::Integer::new(scope, hit).into());
}

fn cb_skin_is_blank(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let id = args.get(0).int32_value(scope).unwrap_or(ID_NONE);
    let blank = stage_ref(scope).skin_is_blank(id);
    rv.set(v8::Boolean::new(scope, blank).into());
}

fn cb_sample_color(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let x = args.get(0).number_value(scope).unwrap_or(0.0);
    let y = args.get(1).number_value(scope).unwrap_or(0.0);
    let rgba = stage_mut(scope).sample_stage_color(x, y);
    let arr = v8::Array::new(scope, 4);
    for (i, &c) in rgba.iter().enumerate() {
        let v = v8::Integer::new_from_unsigned(scope, u32::from(c));
        arr.set_index(scope, i as u32, v.into());
    }
    rv.set(arr.into());
}

fn cb_draw(
    scope: &mut v8::PinScope<'_, '_>,
    _args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    // Batch commands have already been flushed into StageRenderer before __rw_stage_draw().
    // Keep dirty state intact for native GPU/RGBA consumers; nothing extra needed in headless mode.
    let _ = stage_ref(scope).native_size();
}
