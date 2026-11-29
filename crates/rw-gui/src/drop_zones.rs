//! Per-frame OS file drop zone registry and animated 250ms highlight overlay for the `drag-drop` addon.

use egui::{Color32, Context, Id, LayerId, Order, Pos2, Rect, Stroke, StrokeKind};
use rw_theme::Theme;

/// `addons/addons/drag-drop/userscript.js:25-29` (`duration: 250`).
const DROP_HIGHLIGHT_ANIM_SECS: f32 = 0.25;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DropZone {
    SpriteList,
    StageSelector,
    CostumesList,
    SoundsList,
    EditorRoot,
}

#[derive(Clone, Default)]
pub struct DropZones {
    pub sprite_selector: Option<Rect>,
    pub stage_selector: Option<Rect>,
    pub costumes_list: Option<Rect>,
    pub sounds_list: Option<Rect>,
    pub editor_root: Option<Rect>,
}

fn registry_id() -> Id {
    Id::unique("rw_file_drop_zones")
}

impl DropZones {
    pub fn clear(ctx: &Context) {
        ctx.data_mut(|d| d.insert_temp(registry_id(), Self::default()));
    }

    pub fn update(ctx: &Context, f: impl FnOnce(&mut Self)) {
        ctx.data_mut(|d| {
            let mut zones = d.get_temp::<Self>(registry_id()).unwrap_or_default();
            f(&mut zones);
            d.insert_temp(registry_id(), zones);
        });
    }

    pub fn get(ctx: &Context) -> Self {
        ctx.data(|d| d.get_temp::<Self>(registry_id())).unwrap_or_default()
    }

    /// Hit-test specific drop zones in priority order, falling back to `EditorRoot`.
    pub fn hit(&self, pos: Pos2) -> Option<(DropZone, Rect)> {
        if let Some(r) = self.sprite_selector
            && r.contains(pos)
        {
            return Some((DropZone::SpriteList, r));
        }
        if let Some(r) = self.stage_selector
            && r.contains(pos)
        {
            return Some((DropZone::StageSelector, r));
        }
        if let Some(r) = self.costumes_list
            && r.contains(pos)
        {
            return Some((DropZone::CostumesList, r));
        }
        if let Some(r) = self.sounds_list
            && r.contains(pos)
        {
            return Some((DropZone::SoundsList, r));
        }
        self.editor_root
            .filter(|r| r.contains(pos))
            .map(|r| (DropZone::EditorRoot, r))
    }

    /// Returns true when the `drag-drop` addon is enabled and OS files are being dragged over `rect`.
    pub fn file_drag_hovering(ctx: &Context, rect: Rect) -> bool {
        let enabled = rw_addons::Addons::settings_for(ctx)
            .is_some_and(|settings| settings.enabled("drag-drop"));
        if !enabled {
            return false;
        }
        ctx.input(|input| {
            !input.raw.hovered_files.is_empty()
                && input
                    .pointer
                    .latest_pos()
                    .is_some_and(|pos| rect.contains(pos))
        })
    }

    /// 250ms animated highlight factor for a specific drop zone.
    ///
    /// The `drag-drop` addon animates the element it is hovering with
    /// `element.animate([{}, {backgroundColor: "hsla(0, 100%, 77%, 1)"}], {duration: 250,
    /// fill: "forwards", easing: "ease"})` (`addons/addons/drag-drop/userscript.js:16-33`), so this
    /// is one of the few transitions TurboWarp really has. The duration and `ease` come from that
    /// call; reversing the animation (dragleave) plays the same curve backwards
    /// (`animation.playbackRate = -1` at line 35).
    pub fn zone_highlight_factor(ctx: &Context, zone: DropZone, hovered: bool) -> f32 {
        let key = match zone {
            DropZone::SpriteList => "sprite",
            DropZone::StageSelector => "stage",
            DropZone::CostumesList => "costumes",
            DropZone::SoundsList => "sounds",
            DropZone::EditorRoot => "root",
        };
        let linear = ctx.animate_value_with_time(
            Id::unique(("rw_drop_anim", key)),
            if hovered { 1.0 } else { 0.0 },
            DROP_HIGHLIGHT_ANIM_SECS,
        );
        rw_theme::css_ease(linear)
    }

    /// Paint animated 250ms drop highlight over any hovered specific drop zone.
    /// (`DropZone::SpriteList` paints `theme.drop_highlight` directly as its container background
    /// behind `sprite-info` and sprite cards in `target_pane.rs` to match TurboWarp pixel-for-pixel.)
    pub fn paint_highlights(&self, ctx: &Context, active: bool, pointer: Option<Pos2>, theme: &Theme) {
        let hovered_zone = if active {
            pointer.and_then(|pos| self.hit(pos)).map(|(z, _)| z)
        } else {
            None
        };
        let painter = ctx.layer_painter(LayerId::new(Order::Foreground, Id::unique("rw_drop_overlay")));
        let base_highlight = theme.drop_highlight;
        let zones = [
            (DropZone::StageSelector, self.stage_selector),
            (DropZone::CostumesList, self.costumes_list),
            (DropZone::SoundsList, self.sounds_list),
        ];
        for (zone, rect) in zones {
            let t = Self::zone_highlight_factor(ctx, zone, hovered_zone == Some(zone));
            if t > 0.005
                && let Some(rect) = rect
            {
                let alpha = (0.45 * t * 255.0).round().clamp(0.0, 255.0) as u8;
                let fill = Color32::from_rgba_unmultiplied(
                    base_highlight.r(),
                    base_highlight.g(),
                    base_highlight.b(),
                    alpha,
                );
                let stroke_alpha = (t * 255.0).round().clamp(0.0, 255.0) as u8;
                let stroke_color = Color32::from_rgba_unmultiplied(
                    theme.looks_secondary.r(),
                    theme.looks_secondary.g(),
                    theme.looks_secondary.b(),
                    stroke_alpha,
                );
                painter.rect_filled(rect, 8.0, fill);
                painter.rect_stroke(rect, 8.0, Stroke::new(2.0, stroke_color), StrokeKind::Inside);
            }
        }
    }
}
