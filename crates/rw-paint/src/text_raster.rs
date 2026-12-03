//! PointText layout and Canvas2D rasterization for the web costume editor.
//!
//! Canvas2D can measure and draw the browser's CJK, Arabic and emoji fallback fonts.
//! The selection uses typographic advances independently of the rendered glyph pixels.

use image::RgbaImage;
use kurbo::Rect;
#[cfg(target_arch = "wasm32")]
use kurbo::{Affine, Point};

use crate::{
    fonts::ProjectFonts,
    vector::{Element, Paint},
};

#[cfg(target_arch = "wasm32")]
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
};

#[cfg(target_arch = "wasm32")]
thread_local! {
    static REGISTERED: RefCell<HashMap<(String, usize), web_sys::FontFace>> = RefCell::new(HashMap::new());
    static PENDING: Cell<usize> = const { Cell::new(0) };
    static REPAINT_ON_FONT_LOAD: RefCell<Option<egui::Context>> = const { RefCell::new(None) };
}

#[cfg(target_arch = "wasm32")]
pub(crate) fn register_web_font(family: &str, bytes: &[u8]) {
    let key = (family.to_owned(), bytes.len());
    let already = REGISTERED.with_borrow(|set| set.contains_key(&key));
    if already {
        return;
    }
    let Some(document) = web_sys::window().and_then(|w| w.document()) else {
        return;
    };
    if let Ok(face) = web_sys::FontFace::new_with_u8_array(family, bytes) {
        let _ = document.fonts().add(&face);
        if let Ok(promise) = face.load() {
            PENDING.with(|pending| pending.set(pending.get() + 1));
            wasm_bindgen_futures::spawn_local(async move {
                let _ = wasm_bindgen_futures::JsFuture::from(promise).await;
                let remaining = PENDING.with(|pending| {
                    let remaining = pending.get() - 1;
                    pending.set(remaining);
                    remaining
                });
                let context = REPAINT_ON_FONT_LOAD.with_borrow_mut(|slot| {
                    if remaining == 0 {
                        slot.take()
                    } else {
                        slot.clone()
                    }
                });
                if let Some(ctx) = context {
                    ctx.request_repaint();
                }
            });
        }
        REGISTERED.with_borrow_mut(|set| {
            set.insert(key, face);
        });
    }
}

#[cfg(target_arch = "wasm32")]
pub(crate) fn font_state() -> (usize, usize) {
    (
        REGISTERED.with_borrow(HashMap::len),
        PENDING.with(Cell::get),
    )
}

#[cfg(target_arch = "wasm32")]
pub(crate) fn font_state_for_canvas(ctx: &egui::Context) -> (usize, usize) {
    let state = font_state();
    if state.1 != 0 {
        REPAINT_ON_FONT_LOAD.with_borrow_mut(|slot| *slot = Some(ctx.clone()));
    }
    state
}

/// Returns true when a `<text>` element should be rasterized via browser Canvas2D instead of
/// `usvg`'s embedded Latin-only fontdb (CJK/Arabic/non-Latin, system fonts, bold weight).
#[cfg(target_arch = "wasm32")]
pub(crate) fn needs_browser_text(elem: &Element, project: &ProjectFonts) -> bool {
    if elem.tag_name() != "text" {
        return false;
    }
    let text = elem.text_content_pub();
    if text.chars().any(|c| (c as u32) > 0x024F) {
        return true;
    }
    if let Some(weight) = elem.property_pub("font-weight")
        && is_bold_weight(weight)
    {
        return true;
    }
    if let Some(family) = elem.property_pub("font-family") {
        let trimmed = family.trim().trim_matches(|c| c == '"' || c == '\'');
        if project.is_system_font(trimmed)
            || crate::fonts::CJK_FAMILIES
                .iter()
                .any(|&(_, f)| f == family || f == trimmed)
        {
            return true;
        }
    }
    false
}

#[cfg(target_arch = "wasm32")]
fn is_bold_weight(weight: &str) -> bool {
    let w = weight.trim();
    w.eq_ignore_ascii_case("bold")
        || w.eq_ignore_ascii_case("bolder")
        || w.parse::<u16>().is_ok_and(|n| n >= 600)
}

// scratch-paint helper/tools/text-tool.js:253-260
pub(crate) const TOOL_LEADING_RATIO: f64 = 46.15 / 40.0;
const BASELINE_RATIO: f64 = 0.75; // paper-full.js:11576

// @turbowarp/paper 0.13.0 paper-full.js:11565-11577 (PointText measured bounds).
pub(crate) fn measured_bounds(elem: &Element, width: f64) -> Rect {
    let origin = elem.text_origin();
    let leading = elem.text_leading(elem.text_size());
    let text = elem.text_content_pub();
    let lines = text.split('\n').count();
    let x = origin.x
        - match elem.property_pub("text-anchor") {
            Some("middle") => width / 2.0,
            Some("end") => width,
            _ => 0.0,
        };
    let y = origin.y - baseline_offset(leading);
    Rect::new(x, y, x + width, y + lines as f64 * leading)
}

pub(crate) fn baseline_offset(leading: f64) -> f64 {
    BASELINE_RATIO * leading
}

#[cfg(target_arch = "wasm32")]
fn canvas_font(elem: &Element) -> String {
    let size = elem.text_size();
    let family = crate::fonts::canvas_family(elem.property_pub("font-family"));
    let weight = elem.property_pub("font-weight").unwrap_or("normal");
    let style = elem.property_pub("font-style").unwrap_or("normal");
    format!("{style} {weight} {size}px {family}")
}

#[cfg(target_arch = "wasm32")]
fn canvas_context(
    readback: bool,
) -> Option<(
    web_sys::HtmlCanvasElement,
    web_sys::CanvasRenderingContext2d,
)> {
    use wasm_bindgen::JsCast as _;
    let document = web_sys::window()?.document()?;
    let canvas = document
        .create_element("canvas")
        .ok()?
        .dyn_into::<web_sys::HtmlCanvasElement>()
        .ok()?;
    let attrs = web_sys::ContextAttributes2d::new();
    attrs.set_will_read_frequently(readback);
    let ctx = canvas
        .get_context_with_context_options("2d", &attrs)
        .ok()??
        .dyn_into()
        .ok()?;
    Some((canvas, ctx))
}

#[cfg(target_arch = "wasm32")]
pub(crate) fn measured_width(elem: &Element) -> Option<f64> {
    use std::cell::RefCell;
    thread_local! {
        static CONTEXT: RefCell<Option<web_sys::CanvasRenderingContext2d>> = const { RefCell::new(None) };
    }
    // CanvasView.getTextWidth (paper-full.js:13613-13621) measures typographic advances.
    CONTEXT.with_borrow_mut(|slot| {
        if slot.is_none() {
            *slot = Some(canvas_context(false)?.1);
        }
        let ctx = slot.as_ref()?;
        ctx.set_font(&canvas_font(elem));
        elem.text_content_pub()
            .split('\n')
            .try_fold(0.0_f64, |width, line| {
                Some(width.max(ctx.measure_text(line).ok()?.width()))
            })
    })
}

#[cfg(target_arch = "wasm32")]
fn has_rtl_chars(s: &str) -> bool {
    s.chars().any(|c| {
        let cp = c as u32;
        matches!(cp, 0x0590..=0x08FF | 0xFB1D..=0xFDFF | 0xFE70..=0xFEFF)
    })
}

/// Rasterize an SVG `<text>` element into a PNG data URL + tight logical `Rect` (cached in LRU).
#[cfg(target_arch = "wasm32")]
pub(crate) fn rasterize_text_data_url(
    elem: &Element,
    resources: &[Element],
    viewport: Option<(Affine, Rect)>,
) -> Option<(String, Rect)> {
    use std::cell::RefCell;
    use std::collections::VecDeque;

    thread_local! {
        static CACHE: RefCell<VecDeque<(String, String, Rect)>> = RefCell::new(VecDeque::new());
    }

    let mut key = String::new();
    elem.write_pub(&mut key);
    key.push_str(&format!("@{:?}:{viewport:?}", font_state()));
    // Include referenced gradient resource if any
    for prop in ["fill", "stroke"] {
        if let Some(val) = elem.property_pub(prop)
            && let Some(id) = extract_url_id(val)
            && let Some(res) = resources.iter().find(|r| r.id_matches(id))
        {
            res.write_pub(&mut key);
        }
    }

    if let Some((url, rect)) = CACHE.with_borrow(|c| {
        c.iter()
            .find(|(k, _, _)| k == &key)
            .map(|(_, url, rect)| (url.clone(), *rect))
    }) {
        return Some((url, rect));
    }

    let (img, rect) = rasterize_text_element(elem, resources, viewport)?;
    let png = crate::bitmap::png_bytes(&img).ok()?;
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    let url = format!("data:image/png;base64,{}", STANDARD.encode(&png));

    CACHE.with_borrow_mut(|c| {
        if c.len() >= 64 {
            c.pop_front();
        }
        c.push_back((key, url.clone(), rect));
    });

    Some((url, rect))
}

#[cfg(target_arch = "wasm32")]
fn extract_url_id(value: &str) -> Option<&str> {
    let inner = value.trim().strip_prefix("url(")?.strip_suffix(')')?.trim();
    inner
        .trim_matches(|c| c == '"' || c == '\'')
        .strip_prefix('#')
}

/// Rasterize a Bitmap text entry directly via browser Canvas2D (on wasm32) or `None` on native
/// (where native falls back to `usvg` with `load_system_fonts()`).
#[cfg(target_arch = "wasm32")]
pub(crate) fn rasterize_bitmap_text(
    point: kurbo::Point,
    text: &str,
    font: &str,
    size: f64,
    paint: Paint,
    _project: &ProjectFonts,
) -> Option<(RgbaImage, Rect)> {
    let mut node = Element::text_with_size(point, text, font, size);
    let mut dummy_resources = Vec::new();
    match paint.gradient {
        crate::vector::Gradient::Solid => {
            if let Some(c) = paint.colors[0] {
                node.set("fill", crate::vector::color_hex(c));
                if c.a() < 255 {
                    node.set("fill-opacity", (f64::from(c.a()) / 255.0).to_string());
                }
            } else {
                node.set("fill", "none");
            }
        }
        _ => {
            let mut vec = crate::vector::Vector::default();
            let fill_ref = vec.paint(paint);
            node.set("fill", fill_ref);
            dummy_resources = vec.resources_clone();
        }
    }
    rasterize_text_element(&node, &dummy_resources, None)
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn rasterize_bitmap_text(
    _point: kurbo::Point,
    _text: &str,
    _font: &str,
    _size: f64,
    _paint: Paint,
    _project: &ProjectFonts,
) -> Option<(RgbaImage, Rect)> {
    None
}

#[cfg(target_arch = "wasm32")]
fn rasterize_text_element(
    elem: &Element,
    resources: &[Element],
    viewport: Option<(Affine, Rect)>,
) -> Option<(RgbaImage, Rect)> {
    let text = elem.text_content_pub();
    if text.is_empty() {
        return None;
    }
    let Point { x, y } = elem.text_origin();
    let css_font = canvas_font(elem);
    let line_height = elem.text_leading(elem.text_size());
    let canvas_align = match elem.property_pub("text-anchor") {
        Some("middle") => "center",
        Some("end") => "right",
        _ => "left",
    };
    let (canvas, ctx) = canvas_context(true)?;
    let set_text_style = || {
        ctx.set_font(&css_font);
        ctx.set_text_baseline("alphabetic");
        ctx.set_text_align(canvas_align);
        if has_rtl_chars(&text) {
            let _ = js_sys::Reflect::set(
                ctx.as_ref(),
                &wasm_bindgen::JsValue::from_str("direction"),
                &wasm_bindgen::JsValue::from_str("rtl"),
            );
        }
    };
    set_text_style();

    let lines: Vec<&str> = text.split('\n').collect();
    let mut ink: Option<Rect> = None;
    for (i, line) in lines.iter().enumerate() {
        let ly = y + (i as f64) * line_height;
        let metrics = ctx.measure_text(line).ok()?;
        // Ink bounds are only used to crop the raster. Paper's selection uses measured_bounds.
        let rect = Rect::new(
            x - metrics.actual_bounding_box_left(),
            ly - metrics.actual_bounding_box_ascent(),
            x + metrics.actual_bounding_box_right(),
            ly + metrics.actual_bounding_box_descent(),
        );
        if rect.width() > 0.0 && rect.height() > 0.0 {
            ink = Some(ink.map_or(rect, |bounds| bounds.union(rect)));
        }
    }
    let ink = ink?;
    let stroke_width = elem
        .property_pub("stroke-width")
        .and_then(|value| crate::vector::parse_css_length(value, 0.0))
        .unwrap_or(0.0);
    let has_stroke = elem
        .property_pub("stroke")
        .is_some_and(|s| !s.eq_ignore_ascii_case("none") && !s.is_empty())
        && stroke_width > 0.0;
    let stroke_pad = if has_stroke { stroke_width } else { 0.0 };
    let ink = ink.inflate(stroke_pad, stroke_pad);

    let (transform, clip) = viewport.unwrap_or((
        Affine::IDENTITY,
        Rect::new(
            ink.x0.floor(),
            ink.y0.floor(),
            ink.x0.floor() + 4096.0,
            ink.y0.floor() + 4096.0,
        ),
    ));
    // Keep a device pixel for antialiasing and crop to the actual visible backing store.
    let pixels = transform.transform_rect_bbox(ink).inflate(1.0, 1.0);
    let rect = Rect::new(
        pixels.x0.floor(),
        pixels.y0.floor(),
        pixels.x1.ceil(),
        pixels.y1.ceil(),
    )
    .intersect(clip);
    if rect.width() <= 0.0 || rect.height() <= 0.0 {
        return None;
    }
    let px_w = rect.width() as u32;
    let px_h = rect.height() as u32;
    canvas.set_width(px_w);
    canvas.set_height(px_h);
    let [a, b, c, d, x_px, y_px] = transform.as_coeffs();
    ctx.set_transform(a, b, c, d, x_px - rect.x0, y_px - rect.y0)
        .ok()?;
    set_text_style();

    let fill_str = elem.property_pub("fill").unwrap_or("#000000");
    let fill_opacity: f64 = elem
        .property_pub("fill-opacity")
        .and_then(|v| v.parse().ok())
        .unwrap_or(1.0);
    let elem_opacity: f64 = elem
        .property_pub("opacity")
        .and_then(|v| v.parse().ok())
        .unwrap_or(1.0);

    if has_stroke {
        let stroke_str = elem.property_pub("stroke").unwrap_or("#000000");
        let stroke_opacity: f64 = elem
            .property_pub("stroke-opacity")
            .and_then(|v| v.parse().ok())
            .unwrap_or(1.0);
        ctx.set_global_alpha((stroke_opacity * elem_opacity).clamp(0.0, 1.0));
        ctx.set_line_width(stroke_width);
        ctx.set_line_join("round");
        ctx.set_line_cap("round");
        apply_canvas_style(&ctx, stroke_str, resources, ink, true);
        for (i, line) in lines.iter().enumerate() {
            let ly = y + (i as f64) * line_height;
            let _ = ctx.stroke_text(line, x, ly);
        }
    }

    if !fill_str.eq_ignore_ascii_case("none") {
        ctx.set_global_alpha((fill_opacity * elem_opacity).clamp(0.0, 1.0));
        apply_canvas_style(&ctx, fill_str, resources, ink, false);
        for (i, line) in lines.iter().enumerate() {
            let ly = y + (i as f64) * line_height;
            let _ = ctx.fill_text(line, x, ly);
        }
    }

    let data = ctx
        .get_image_data(0.0, 0.0, f64::from(px_w), f64::from(px_h))
        .ok()?
        .data()
        .0;
    let img = RgbaImage::from_raw(px_w, px_h, data)?;
    Some((img, rect))
}

#[cfg(target_arch = "wasm32")]
fn apply_canvas_style(
    ctx: &web_sys::CanvasRenderingContext2d,
    paint_str: &str,
    resources: &[Element],
    rect: Rect,
    is_stroke: bool,
) {
    if let Some(id) = extract_url_id(paint_str)
        && let Some(grad) = resources.iter().find(|r| r.id_matches(id))
    {
        let canvas_grad = if grad.tag_name() == "radialGradient" {
            let cx = rect.center().x;
            let cy = rect.center().y;
            let r = (rect.width().max(rect.height()) / 2.0).max(1.0);
            ctx.create_radial_gradient(cx, cy, 0.0, cx, cy, r).ok()
        } else {
            let vertical = grad.get_pub("y2").is_some_and(|v| v != "0%" && v != "0");
            if vertical {
                Some(ctx.create_linear_gradient(rect.x0, rect.y0, rect.x0, rect.y1))
            } else {
                Some(ctx.create_linear_gradient(rect.x0, rect.y0, rect.x1, rect.y0))
            }
        };
        if let Some(canvas_grad) = canvas_grad {
            for (offset, color) in grad.gradient_stops_pub() {
                let _ = canvas_grad.add_color_stop(offset as f32, &color);
            }
            if is_stroke {
                ctx.set_stroke_style_canvas_gradient(&canvas_grad);
            } else {
                ctx.set_fill_style_canvas_gradient(&canvas_grad);
            }
            return;
        }
    }
    if is_stroke {
        ctx.set_stroke_style_str(paint_str);
    } else {
        ctx.set_fill_style_str(paint_str);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn point_text_bounds_use_advance_baseline_and_leading() {
        let mut elem = Element::text(kurbo::Point::new(200.0, 150.0), "Hi\n\nthere", "Sans Serif");
        elem.set("text-anchor", "middle");
        let bounds = measured_bounds(&elem, 60.0);
        assert_eq!(bounds.x0, 170.0);
        assert_eq!(bounds.x1, 230.0);
        assert!((bounds.y0 - 115.3875).abs() < 1e-8);
        assert!((bounds.height() - 138.45).abs() < 1e-8);
    }
}
