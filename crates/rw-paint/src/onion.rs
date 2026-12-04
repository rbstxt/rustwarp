use egui::{Color32, ColorImage, Painter, TextureHandle, TextureOptions, Ui};
use rw_addons::paint::{OnionLayer, tint_onion_rgba};
use rw_bridge::Runtime;
use rw_core::{Command, Costume, Event, Target};

use crate::{bitmap, vector, workspace};

/// `addons/onion-skinning/userscript.js:390-395`: "Some browsers experience extremely poor
/// performance when this value exceeds 3840." The cap applies to both axes individually.
const MAX_SIZE: f64 = 3000.0;

/// The rasterization scale used for a vector onion skin
/// (`addons/onion-skinning/userscript.js:389-396`):
///
/// ```js
/// const maxScale = Math.min(MAX_SIZE / width, MAX_SIZE / height);
/// const newScale = Math.max(1, Math.min(maxScale, 2 ** Math.ceil(Math.log2(displayedSize))));
/// ```
///
/// `displayedSize` is `paper.view.getZoom() * window.devicePixelRatio`. The `Math.min(maxScale, …)`
/// argument order matters when `maxScale < 1`: `Math.min` then wins, so the floor of 1 can be
/// exceeded downward for artwork larger than the cap, which is exactly what the browser does.
pub fn onion_raster_scale(width: f64, height: f64, zoom: f64, dpr: f64) -> f64 {
    if width <= 0.0 || height <= 0.0 {
        return 1.0;
    }
    let max_scale = (MAX_SIZE / width).min(MAX_SIZE / height);
    let displayed = (zoom * dpr).max(f64::MIN_POSITIVE);
    let pow = 2f64.powf(displayed.log2().ceil());
    (1.0f64.max(max_scale.min(pow))).max(f64::MIN_POSITIVE)
}

#[derive(Default)]
pub(crate) struct OnionSkins {
    layers: Vec<Layer>,
}

struct Layer {
    target: String,
    asset: Costume,
    options: OnionLayer,
    source: Option<String>,
    /// The baked texture and its board-space bounds, plus the scale it was rasterized for so a
    /// zoom change can invalidate the vector cache entry
    /// (`addons/onion-skinning/userscript.js:396-433`: `renderedAtScale` only ever grows).
    texture: Option<(TextureHandle, kurbo::Rect, f64)>,
}

impl OnionSkins {
    pub fn update(
        &mut self,
        target: Option<&Target>,
        options: Vec<OnionLayer>,
        rt: &mut dyn Runtime,
    ) {
        let mut previous = std::mem::take(&mut self.layers);
        let Some(target) = target else {
            return;
        };
        for options in options {
            let Some(asset) = target.costumes.get(options.costume) else {
                continue;
            };
            let old = previous.iter().position(|layer| {
                layer.target == target.id
                    && layer.options.costume == options.costume
                    && layer.asset.asset_id == asset.asset_id
                    && layer.asset.rotation_center_x == asset.rotation_center_x
                    && layer.asset.rotation_center_y == asset.rotation_center_y
                    && layer.asset.bitmap_resolution == asset.bitmap_resolution
            });
            let mut layer = if let Some(index) = old {
                previous.swap_remove(index)
            } else {
                rt.send(Command::GetCostumeAsset {
                    target: target.id.clone(),
                    index: options.costume,
                });
                Layer {
                    target: target.id.clone(),
                    asset: asset.clone(),
                    options,
                    source: None,
                    texture: None,
                }
            };
            if layer.options.tint != options.tint {
                layer.texture = None;
            }
            layer.options = options;
            self.layers.push(layer);
        }
    }

    pub fn on_event(&mut self, event: &Event) {
        match event {
            Event::ProjectLoaded => self.layers.clear(),
            Event::CostumeAsset {
                target,
                index,
                asset_id,
                data_url,
            } => {
                for layer in &mut self.layers {
                    if layer.target == *target
                        && layer.options.costume == *index
                        && layer.asset.asset_id == *asset_id
                    {
                        layer.source = Some(data_url.clone());
                        layer.texture = None;
                    }
                }
            }
            _ => {}
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn paint(
        &mut self,
        ui: &Ui,
        painter: &Painter,
        behind: bool,
        board: kurbo::Rect,
        project_fonts: &crate::fonts::ProjectFonts,
        zoom: f64,
        dpr: f64,
        to_screen: impl Fn(kurbo::Rect) -> egui::Rect,
    ) {
        for layer in self
            .layers
            .iter_mut()
            .filter(|layer| layer.options.behind == behind)
        {
            // `addons/onion-skinning/userscript.js:396-433` re-rasterizes the vector only when the
            // new scale is larger than the one it was drawn at, so a stale small texture must be
            // dropped when the zoom crosses into the next power of two.
            let stale = match &layer.texture {
                Some((_, _, rendered_at)) if layer.asset.data_format.eq_ignore_ascii_case("svg") => {
                    needs_reraster(*rendered_at, &layer.asset, board, zoom, dpr)
                }
                _ => false,
            };
            if stale {
                layer.texture = None;
            }
            if layer.texture.is_none()
                && let Some((image, bounds, scale)) =
                    layer.render(board, project_fonts, zoom, dpr)
            {
                let texture = ui
                    .ctx()
                    .load_texture("Onion skin", image, TextureOptions::LINEAR);
                layer.texture = Some((texture, bounds, scale));
            }
            if let Some((texture, bounds, _)) = &layer.texture {
                painter.image(
                    texture.id(),
                    to_screen(*bounds),
                    egui::Rect::from_min_max(egui::Pos2::ZERO, egui::pos2(1.0, 1.0)),
                    Color32::from_white_alpha(
                        (layer.options.opacity.clamp(0.0, 1.0) * 255.0).round() as u8,
                    ),
                );
            }
        }
    }
}

fn needs_reraster(
    rendered_at: f64,
    asset: &Costume,
    board: kurbo::Rect,
    zoom: f64,
    dpr: f64,
) -> bool {
    // `userscript.js:396-437`: raster is redrawn only when the new scale exceeds the one it was
    // drawn at (`if (newScale > renderedAtScale)`), so a zoom-out keeps the sharper texture. The
    // reference measures the cap against the item's *stroke bounds*; the artboard is the closest
    // board-space extent available without re-importing the SVG every frame.
    let _ = asset;
    let ws = workspace(board);
    onion_raster_scale(ws.width(), ws.height(), zoom, dpr) > rendered_at + 1e-9
}

impl Layer {
    fn render(
        &self,
        board: kurbo::Rect,
        project_fonts: &crate::fonts::ProjectFonts,
        zoom: f64,
        dpr: f64,
    ) -> Option<(ColorImage, kurbo::Rect, f64)> {
        let bytes = bitmap::decode_data_url(self.source.as_deref()?).ok()?;
        let center = kurbo::Point::new(self.asset.rotation_center_x, self.asset.rotation_center_y);
        // `userscript.js:286-303`: an onion vector keeps the costume's own rotation centre; the
        // imported `Vector` translate is `board.center - center * 2`, matching
        // `paper.canvas.jsx:277-287`.
        let (mut rgba, size, bounds, scale) =
            if self.asset.data_format.eq_ignore_ascii_case("svg") {
                let vector =
                    vector::Vector::import(std::str::from_utf8(&bytes).ok()?, center, board).ok()?;
                let tree = vector.tree_with_fonts(project_fonts).ok()?;
                let ws = workspace(board);
                let scale = onion_raster_scale(ws.width(), ws.height(), zoom, dpr);
                // Rasterize at `scale × zoom` over the shared workspace so the texture keeps
                // enough resolution for the current zoom. `render` lays the tree out exactly like
                // the live artwork and maps it to screen pixels with `scale × zoom`
                // (`userscript.js:399-425` scales the canvas, not the item's board size).
                let (width, height) = (
                    (ws.width() * scale * zoom).round().max(1.0) as u32,
                    (ws.height() * scale * zoom).round().max(1.0) as u32,
                );
                let raster = vector::render(
                    &tree,
                    width,
                    height,
                    (scale * zoom) as f32,
                    (-ws.x0 * scale * zoom) as f32,
                    (-ws.y0 * scale * zoom) as f32,
                )?;
                let size = [raster.width() as usize, raster.height() as usize];
                if self.options.tint.is_none() {
                    return Some((
                        ColorImage::from_rgba_premultiplied(size, raster.data()),
                        ws,
                        scale,
                    ));
                }
                let rgba = raster
                    .pixels()
                    .iter()
                    .flat_map(|pixel| {
                        let pixel = pixel.demultiply();
                        [pixel.red(), pixel.green(), pixel.blue(), pixel.alpha()]
                    })
                    .collect();
                (rgba, size, ws, scale)
            } else {
                let bitmap =
                    bitmap::Bitmap::import(&bytes, center, self.asset.bitmap_resolution, board)
                        .ok()?;
                let pixels = bitmap.pixels();
                (
                    pixels.as_raw().clone(),
                    [pixels.width() as usize, pixels.height() as usize],
                    board,
                    1.0,
                )
            };
        if let Some(tint) = self.options.tint {
            tint_onion_rgba(&mut rgba, tint);
        }
        Some((
            ColorImage::from_rgba_unmultiplied(size, &rgba),
            bounds,
            scale,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::onion_raster_scale;

    /// `addons/onion-skinning/userscript.js:389-396`. The `2 ** ceil(log2(displayedSize))` step
    /// means a 1.0 zoom rasterizes at 1, a 1.5 zoom at 2, a 2.5 zoom at 4, and so on, clamped to
    /// `min(3000/w, 3000/h)` when the artwork is bigger than the cap.
    #[test]
    fn scale_follows_the_reference_floor_and_cap() {
        // 480×360 artboard in a 960×720 workspace: the cap is 3000/960 = 3.125.
        assert_eq!(onion_raster_scale(960.0, 720.0, 1.0, 1.0), 1.0);
        assert_eq!(onion_raster_scale(960.0, 720.0, 1.5, 1.0), 2.0);
        assert_eq!(onion_raster_scale(960.0, 720.0, 2.5, 1.0), 3.125);
        assert_eq!(onion_raster_scale(960.0, 720.0, 4.5, 1.0), 3.125);
        // devicePixelRatio multiplies into displayedSize.
        assert_eq!(onion_raster_scale(960.0, 720.0, 1.0, 2.0), 2.0);
        // MaxSize/width is checked in source order, so a 4000-wide workspace gives
        // min(0.75, 1.0) = 0.75; the floor of 1 is then applied around it, matching the source's
        // `Math.max(1, Math.min(maxScale, …))` only when maxScale ≥ 1, so the value clamps to 1.
        assert_eq!(onion_raster_scale(4000.0, 3000.0, 1.0, 1.0), 1.0);
        // Degenerate sizes never divide by zero.
        assert_eq!(onion_raster_scale(0.0, 0.0, 2.0, 1.0), 1.0);
    }
}
