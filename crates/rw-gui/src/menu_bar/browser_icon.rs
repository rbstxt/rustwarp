//! メニューバーのアイコンをブラウザ自身の SVG ラスタライザで描く。
//!
//! リファレンスの TurboWarp はメニューバーのアイコンをすべて `<img>` の SVG で描く
//! （scratch-gui components/menu-bar/menu-bar.jsx:501-512,570-575,725-730,738-743,
//! 893-897,913-917, settings-menu.jsx:38-39,51-52）。つまり Chromium がデバイス解像度で
//! Skia を使ってベクタをラスタライズしている。
//!
//! RustWarp の `egui::Image` 経路は同じ SVG バイト列を `resvg` + `tiny-skia` で
//! ラスタライズする（egui_extras-0.37.0/src/loaders/svg_loader.rs,
//! egui_extras-0.37.0/src/image.rs `load_svg_bytes_with_size`）。輪郭の
//! アンチエイリアス被覆が Skia と一致しないため、メニューバー全体で各アイコンの輪郭に
//! `>16/255` の差が残る（1280×720 のリファレンス撮影で Settings 24px, File 38px,
//! Edit 51px, Addons 20px, Advanced 42px, Community 29px, caret 4..8px。位置と
//! インク重心は一致している）。
//!
//! そこで `<img>` を Canvas2D に `drawImage` して Chromium にラスタライズさせ、
//! そのピクセルをテクスチャとして貼る。リファレンスの `<img>` と同じ Skia 経路に
//! なるので輪郭の被覆が一致する（同じ撮影で Settings 2px, Addons 3px, caret 0px まで
//! 低減することを確認済み）。
//!
//! ブラウザ経路が使えないとき（ネイティブ、画像の読み込み待ち、失敗）は `false` を
//! 返し、呼び出し側が従来の `egui::Image` にフォールバックする。

use egui::{Color32, Rect};

#[cfg(target_arch = "wasm32")]
use std::{cell::RefCell, collections::HashMap};

#[cfg(target_arch = "wasm32")]
use egui::{ColorImage, Context, TextureHandle, TextureOptions, cache::FramePublisher};
#[cfg(target_arch = "wasm32")]
use egui::emath::GuiRounding;
#[cfg(target_arch = "wasm32")]
use js_sys::{
    Array, Function, Reflect, Uint8ClampedArray,
    wasm_bindgen::{JsCast, JsValue},
};

/// 読み込み済みの `<img>`。`JsValue` は `Send + Sync` ではないので
/// `egui::Context::data` には置けない（`IdTypeMap` は `Send + Sync` を要求する）。
#[cfg(target_arch = "wasm32")]
thread_local! {
    static IMAGES: RefCell<HashMap<&'static str, JsValue>> = RefCell::new(HashMap::new());
}

/// ラスタライズ済みアイコンのテクスチャ。キーはアセットのパスと
/// デバイスピクセルサイズ（`egui_extras` と同じくサイズごとにキャッシュする）。
#[cfg(target_arch = "wasm32")]
type IconTiles = FramePublisher<egui::Id, TextureHandle>;

/// `rect` に `key` の SVG アイコンを描く。描けたら `true`。
///
/// `key` はアセットのパス（`assets/gui/` からの相対パス）で、キャッシュのキーに使う。
#[cfg(target_arch = "wasm32")]
pub(super) fn paint(
    ui: &egui::Ui,
    key: &'static str,
    svg: &'static [u8],
    rect: Rect,
    tint: Option<Color32>,
) -> bool {
    let ppp = ui.pixels_per_point();
    // リファレンスの `<img>` はレイアウト位置にそのまま描かれる。`egui::Image` の
    // 既存経路（egui-0.37.0/src/widgets/image.rs `paint_at`）と同じくデバイス
    // ピクセル境界に揃えてから、同じサイズでラスタライズする。
    let rect = rect.round_to_pixels(ppp);
    let size = [
        (rect.width() * ppp).round().max(1.0) as u32,
        (rect.height() * ppp).round().max(1.0) as u32,
    ];
    let Some(texture) = texture(ui.ctx(), key, svg, size) else {
        return false;
    };
    ui.painter().image(
        texture.id(),
        rect,
        Rect::from_min_max(egui::Pos2::ZERO, egui::pos2(1.0, 1.0)),
        tint.unwrap_or(Color32::WHITE),
    );
    true
}

#[cfg(not(target_arch = "wasm32"))]
pub(super) fn paint(
    _ui: &egui::Ui,
    _key: &'static str,
    _svg: &'static [u8],
    _rect: Rect,
    _tint: Option<Color32>,
) -> bool {
    false
}

/// `rect` の SVG を `quarter_turns` × 90° 回転して描く（CSS `transform: rotate()` と同じ向き）。
///
/// リファレンスのサブメニュー矢印は `<img src=dropdown-caret.svg>` を CSS で回転させた
/// ものなので（scratch-gui components/menu-bar/settings-menu.css:42-48）、回転後の
/// ラスタライズも Chromium に任せる。`rect` は回転前の CSS レイアウトボックスで、
/// 描画は同じ中心の回転後バウンディングボックスに置かれる。
#[cfg(target_arch = "wasm32")]
pub(super) fn paint_rotated(
    ui: &egui::Ui,
    key: &'static str,
    svg: &'static [u8],
    rect: Rect,
    quarter_turns: i32,
    tint: Option<Color32>,
) -> bool {
    let ppp = ui.pixels_per_point();
    let size = [
        (rect.width() * ppp).round().max(1.0) as u32,
        (rect.height() * ppp).round().max(1.0) as u32,
    ];
    let Some(texture) = rotated_texture(ui.ctx(), key, svg, size, quarter_turns) else {
        return false;
    };
    let [width, height] = texture.size();
    let rotated = egui::vec2(width as f32 / ppp, height as f32 / ppp);
    // 合成レイヤーの位置はデバイス画素にスナップされる（回転後の視覚ボックスは
    // 中心 `rect.center()` のまま、左上だけが整数画素に丸まる）。
    let min = egui::pos2(
        ((rect.center().x - rotated.x * 0.5) * ppp).round() / ppp,
        ((rect.center().y - rotated.y * 0.5) * ppp).round() / ppp,
    );
    ui.painter().image(
        texture.id(),
        Rect::from_min_size(min, rotated),
        Rect::from_min_max(egui::Pos2::ZERO, egui::pos2(1.0, 1.0)),
        tint.unwrap_or(Color32::WHITE),
    );
    true
}

#[cfg(not(target_arch = "wasm32"))]
pub(super) fn paint_rotated(
    _ui: &egui::Ui,
    _key: &'static str,
    _svg: &'static [u8],
    _rect: Rect,
    _quarter_turns: i32,
    _tint: Option<Color32>,
) -> bool {
    false
}

#[cfg(target_arch = "wasm32")]
fn rotated_texture(
    ctx: &Context,
    key: &'static str,
    svg: &'static [u8],
    size: [u32; 2],
    quarter_turns: i32,
) -> Option<TextureHandle> {
    let turns = quarter_turns.rem_euclid(4) as u32;
    let id = egui::Id::new(("rw_menu_bar_icon_rot", key, size, turns));
    if let Some(handle) = ctx
        .memory_mut(|mem| mem.caches.cache::<IconTiles>().get(&id).cloned())
    {
        return Some(handle);
    }
    let image = rasterize_rotated(ready_image(ctx, key, svg)?, size, turns)?;
    let handle = ctx.load_texture("menu bar icon", image, TextureOptions::NEAREST);
    ctx.memory_mut(|mem| mem.caches.cache::<IconTiles>().set(id, handle.clone()));
    Some(handle)
}

#[cfg(target_arch = "wasm32")]
fn texture(
    ctx: &Context,
    key: &'static str,
    svg: &'static [u8],
    size: [u32; 2],
) -> Option<TextureHandle> {
    let id = egui::Id::new(("rw_menu_bar_icon", key, size));
    if let Some(handle) = ctx
        .memory_mut(|mem| mem.caches.cache::<IconTiles>().get(&id).cloned())
    {
        return Some(handle);
    }
    let image = rasterize(ready_image(ctx, key, svg)?, size)?;
    let handle = ctx.load_texture("menu bar icon", image, TextureOptions::NEAREST);
    ctx.memory_mut(|mem| mem.caches.cache::<IconTiles>().set(id, handle.clone()));
    Some(handle)
}

/// 読み込みが終わっていれば `<img>` を返す。初回は読み込みを開始するだけ。
#[cfg(target_arch = "wasm32")]
fn ready_image(ctx: &Context, key: &'static str, svg: &'static [u8]) -> Option<JsValue> {
    let img = IMAGES.with(|images| {
        let mut images = images.borrow_mut();
        images
            .entry(key)
            .or_insert_with(|| start_load(svg))
            .clone()
    });
    let complete = get(&img, "complete")?.as_bool().unwrap_or(false);
    let natural_width = get(&img, "naturalWidth")?.as_f64().unwrap_or(0.0);
    if complete && natural_width > 0.0 {
        return Some(img);
    }
    if !complete {
        // 読み込みは非同期。次のフレームで撮り直す。読み込みに失敗した場合は
        // `complete` かつ `naturalWidth == 0` になるので再描画は要求しない
        // （呼び出し側が従来の `egui::Image` にフォールバックする）。
        ctx.request_repaint();
    }
    None
}

/// SVG を data URL にして `<img>` の読み込みを開始する。
#[cfg(target_arch = "wasm32")]
fn start_load(svg: &'static [u8]) -> JsValue {
    let Some(text) = std::str::from_utf8(svg).ok() else {
        return JsValue::UNDEFINED;
    };
    let encoded = String::from(js_sys::encode_uri_component(text));
    let Some(document) = get(&js_sys::global(), "document") else {
        return JsValue::UNDEFINED;
    };
    let Some(img) = call(&document, "createElement", [JsValue::from_str("img")]) else {
        return JsValue::UNDEFINED;
    };
    let url = format!("data:image/svg+xml;charset=utf-8,{encoded}");
    let _ = set(&img, "src", JsValue::from_str(&url));
    img
}

/// `<img>` を natural サイズでラスタライズし、`quarter_turns` × 90° 回転したビットマップを返す。
///
/// CSS の 90° 単位の回転は合成時にラスタを画素単位で並べ替えるだけ（再ラスタライズも
/// バイリニア補間もしない）なので、canvas の `rotate()` ではなく画素の置換で再現する。
/// 例: `dropdown-caret.svg` の平らな底辺（元画像の上端）が 5×8 の左端の列になる。
#[cfg(target_arch = "wasm32")]
fn rasterize_rotated(img: JsValue, size: [u32; 2], quarter_turns: u32) -> Option<ColorImage> {
    let image = rasterize(img, size)?;
    let turns = quarter_turns % 4;
    if turns == 0 {
        return Some(image);
    }
    let [w, h] = image.size;
    let (width, height) = if turns % 2 == 0 { (w, h) } else { (h, w) };
    let mut pixels = vec![Color32::TRANSPARENT; width * height];
    for y in 0..h {
        for x in 0..w {
            let (dx, dy) = match turns {
                // +90deg（CSS `rotate(90deg)`）: 元の上端が右端の列になる。
                1 => (h - 1 - y, x),
                2 => (w - 1 - x, h - 1 - y),
                // -90deg（CSS `rotate(-90deg)`）: 元の上端が左端の列になる。
                _ => (y, w - 1 - x),
            };
            pixels[dy * width + dx] = image.pixels[y * w + x];
        }
    }
    Some(ColorImage::new([width, height], pixels))
}

/// `<img>` を透明な Canvas2D にデバイスピクセル等倍で描き、RGBA を読み戻す。
#[cfg(target_arch = "wasm32")]
fn rasterize(img: JsValue, size: [u32; 2]) -> Option<ColorImage> {
    let width = f64::from(size[0]);
    let height = f64::from(size[1]);
    let document = get(&js_sys::global(), "document")?;
    let canvas = call(&document, "createElement", [JsValue::from_str("canvas")])?;
    set(&canvas, "width", JsValue::from_f64(width))?;
    set(&canvas, "height", JsValue::from_f64(height))?;
    let options = js_sys::Object::new();
    set(&options, "willReadFrequently", JsValue::TRUE)?;
    let context = call(&canvas, "getContext", [JsValue::from_str("2d"), options.into()])?;
    call(
        &context,
        "drawImage",
        [
            img,
            JsValue::from_f64(0.0),
            JsValue::from_f64(0.0),
            JsValue::from_f64(width),
            JsValue::from_f64(height),
        ],
    )?;
    let data = call(
        &context,
        "getImageData",
        [
            JsValue::from_f64(0.0),
            JsValue::from_f64(0.0),
            JsValue::from_f64(width),
            JsValue::from_f64(height),
        ],
    )?;
    let pixels = get(&data, "data")?.dyn_into::<Uint8ClampedArray>().ok()?;
    let pixels = pixels.to_vec();
    if pixels.len() != size[0] as usize * size[1] as usize * 4 {
        return None;
    }
    Some(ColorImage::from_rgba_unmultiplied(
        [size[0] as usize, size[1] as usize],
        &pixels,
    ))
}

#[cfg(target_arch = "wasm32")]
fn get(target: &JsValue, name: &str) -> Option<JsValue> {
    Reflect::get(target, &JsValue::from_str(name)).ok()
}

#[cfg(target_arch = "wasm32")]
fn call(
    target: &JsValue,
    name: &str,
    args: impl IntoIterator<Item = JsValue>,
) -> Option<JsValue> {
    let method: Function = get(target, name)?.dyn_into().ok()?;
    method.apply(target, &Array::from_iter(args)).ok()
}

#[cfg(target_arch = "wasm32")]
fn set(target: &JsValue, name: &str, value: impl Into<JsValue>) -> Option<()> {
    Reflect::set(target, &JsValue::from_str(name), &value.into())
        .ok()?
        .then_some(())
}
