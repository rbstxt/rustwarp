//! Palette and style hooks for addons that alter editor rendering.

use egui::{Color32, ImageSource};

use crate::{SettingsStore, settings_ui::color_from_json};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MenuLabels {
    Both,
    Icons,
    Labels,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AssetKind {
    Sprite,
    Costume,
    Sound,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StackAppearance {
    Script,
    Orphan,
    Flyout,
    Dragging,
}

#[derive(Clone, Copy, Debug)]
pub struct BlockColors {
    pub primary: Color32,
    pub secondary: Color32,
    pub tertiary: Color32,
    pub quaternary: Color32,
    pub text: Color32,
    pub icon_background: Color32,
    pub icon_border: Color32,
}

#[derive(Clone, Copy, Debug)]
pub struct FieldColors {
    pub input: Color32,
    pub input_text: Color32,
    pub comment: Color32,
    pub comment_text: Color32,
    pub comment_border: Color32,
    pub dark_icons: bool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ShapeScale {
    pub padding: f32,
    pub corner: f32,
    pub notch: f32,
    /// True when `custom-block-shape` is active. Some formulas (for example
    /// `STATEMENT_INPUT_INNER_SPACE`) only the addon rewrites, so they must use the addon's
    /// expression even at its 100% defaults.
    pub custom: bool,
}

impl ShapeScale {
    pub const DEFAULT: Self = Self {
        padding: 1.0,
        corner: 1.0,
        notch: 1.0,
        custom: false,
    };
}

/// Metrics driven by the `editor-compact` addon (`addons/editor-compact/userstyle.css`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CompactMetrics {
    pub active: bool,
    pub hide_labels: bool,
    pub menu_bar_height: f32,
    pub stage_header_height: f32,
    pub stage_button_size: f32,
    pub stage_control_size: f32,
    pub tab_height: f32,
    pub tab_radius: f32,
    pub hide_tab_icons: bool,
    pub sprite_info_height: f32,
    pub delete_button_size: f32,
    pub action_menu_button_size: f32,
    pub asset_selector_width: f32,
    pub toolbox_category_padding_y: f32,
    pub toolbox_bubble_size: f32,
    pub toolbox_ext_btn_height: f32,
}

impl CompactMetrics {
    pub const NORMAL: Self = Self {
        active: false,
        hide_labels: false,
        menu_bar_height: 48.0,            // scratch-gui css/units.css:3 (3rem)
        stage_header_height: 44.0,        // scratch-gui css/units.css:4 (2.75rem)
        stage_button_size: 34.0,          // scratch-gui components/stage-header/stage-header.css:68-69 (calc(2rem + 2px))
        stage_control_size: 32.0,         // scratch-gui components/controls/controls.css (2rem)
        tab_height: 44.0,                 // scratch-gui css/units.css:4 (2.75rem)
        tab_radius: 16.0,                 // scratch-gui components/gui/gui.css (1rem)
        hide_tab_icons: false,
        sprite_info_height: 92.0,         // scratch-gui components/sprite-info/sprite-info.css
        delete_button_size: 28.0,         // scratch-gui components/delete-button/delete-button.css (1.75rem)
        action_menu_button_size: 44.0,    // scratch-gui components/action-menu/action-menu.css (2.75rem)
        asset_selector_width: 150.0,      // scratch-gui components/asset-panel/selector.css
        toolbox_category_padding_y: 5.6,  // scratch-blocks core/css.js (0.35rem)
        toolbox_bubble_size: 20.0,        // scratch-blocks core/css.js (20px)
        toolbox_ext_btn_height: 52.0,     // scratch-gui components/gui/gui.css
    };
}

impl SettingsStore {
    pub fn bool_setting(&self, addon: &str, setting: &str) -> bool {
        self.setting(addon, setting)
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false)
    }

    pub fn number_setting(&self, addon: &str, setting: &str) -> f64 {
        self.setting(addon, setting)
            .and_then(serde_json::Value::as_f64)
            .unwrap_or_default()
    }

    pub fn string_setting(&self, addon: &str, setting: &str) -> &str {
        self.setting(addon, setting)
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
    }

    pub fn color_setting(&self, addon: &str, setting: &str) -> Option<Color32> {
        color_from_json(self.setting(addon, setting)?)
    }

    pub fn menu_labels(&self, viewport_width: f32) -> MenuLabels {
        if !self.enabled("custom-menu-bar") {
            return MenuLabels::Both;
        }
        match self.string_setting("custom-menu-bar", "menu-labels") {
            "icons" => MenuLabels::Icons,
            // scratch-gui addons/custom-menu-bar/menu-labels.css:14 (@media (max-width: 1124px))
            "labels" if viewport_width <= 1124.0 => MenuLabels::Icons,
            "labels" => MenuLabels::Labels,
            _ => MenuLabels::Both,
        }
    }

    pub fn compact(&self) -> CompactMetrics {
        if !self.enabled("editor-compact") {
            return CompactMetrics::NORMAL;
        }
        CompactMetrics {
            active: true,
            hide_labels: self.bool_setting("editor-compact", "hideLabels"),
            menu_bar_height: 32.0,           // scratch-gui addons/editor-compact/userstyle.css:15 (2rem)
            stage_header_height: 36.0,       // scratch-gui addons/editor-compact/userstyle.css:54 (2.25rem)
            stage_button_size: 24.0,         // scratch-gui addons/editor-compact/userstyle.css:62-63 (1.5rem)
            stage_control_size: 24.0,        // scratch-gui addons/editor-compact/userstyle.css:73-74 (1.5rem)
            tab_height: 32.0,                // scratch-gui addons/editor-compact/userstyle.css:122 (2rem)
            tab_radius: 8.0,                 // scratch-gui addons/editor-compact/userstyle.css:131-132 (0.5rem)
            hide_tab_icons: true,            // scratch-gui addons/editor-compact/userstyle.css:137-139
            sprite_info_height: 76.0,        // scratch-gui addons/editor-compact/userstyle.css:202 (compact rows)
            delete_button_size: 16.0,        // scratch-gui addons/editor-compact/userstyle.css:235 (1rem)
            action_menu_button_size: 32.0,   // scratch-gui addons/editor-compact/userstyle.css:256-257 (2rem)
            asset_selector_width: 100.0,     // scratch-gui addons/editor-compact/userstyle.css:273 (100px)
            toolbox_category_padding_y: 4.0, // scratch-gui addons/editor-compact/userstyle.css:284 (0.25rem)
            toolbox_bubble_size: 16.0,       // scratch-gui addons/editor-compact/userstyle.css:288-289 (1rem)
            toolbox_ext_btn_height: 32.0,    // scratch-gui addons/editor-compact/userstyle.css:300 (2rem)
        }
    }

    pub fn show_asset_delete(&self, kind: AssetKind) -> bool {
        let setting = match kind {
            AssetKind::Sprite => "sprites",
            AssetKind::Costume => "costumes",
            AssetKind::Sound => "sounds",
        };
        !self.enabled("hide-delete-button") || !self.bool_setting("hide-delete-button", setting)
    }

    pub fn stage_radius(&self, original: f32) -> f32 {
        if self.enabled("remove-curved-stage-border") {
            0.0
        } else {
            original
        }
    }

    pub fn block_opacity(&self, appearance: StackAppearance) -> f32 {
        if !self.enabled("transparent-orphans") {
            return 1.0;
        }
        let key = match appearance {
            StackAppearance::Script | StackAppearance::Flyout => "block",
            StackAppearance::Orphan => "orphan",
            StackAppearance::Dragging => "dragged",
        };
        1.0 - (self
            .number_setting("transparent-orphans", key)
            .clamp(0.0, 100.0)
            / 100.0) as f32
    }

    pub fn palette_icon(&self, category: &str) -> Option<ImageSource<'static>> {
        if !self.enabled("block-palette-icons") {
            return None;
        }
        macro_rules! icon {
            ($name:literal) => {
                ImageSource::Bytes {
                    uri: concat!("bytes://block-palette/", $name, "_icon.svg").into(),
                    bytes: egui::load::Bytes::Static(include_bytes!(concat!(
                        "../assets/block-palette/",
                        $name,
                        "_icon.svg",
                    ))),
                }
            };
        }
        Some(match category {
            "motion" => icon!("motion"),
            "looks" => icon!("looks"),
            "sound" | "sounds" => icon!("sound"),
            "events" | "event" => icon!("events"),
            "control" => icon!("control"),
            "sensing" => icon!("sensing"),
            "operators" => icon!("operators"),
            "variables" | "data" => icon!("variables"),
            "lists" | "data_lists" => icon!("list"),
            "myBlocks" | "more" => icon!("block"),
            _ => return None,
        })
    }

    pub fn block_colors(
        &self,
        category: &str,
        extension_color: Option<Color32>,
    ) -> Option<BlockColors> {
        if !self.enabled("editor-theme3") {
            return None;
        }
        let key = match category {
            "motion" => "motion-color",
            "looks" => "looks-color",
            "sound" | "sounds" => "sounds-color",
            "events" | "event" => "events-color",
            "control" => "control-color",
            "sensing" => "sensing-color",
            "operators" => "operators-color",
            "variables" | "data" => "data-color",
            "lists" | "data_lists" => "data-lists-color",
            "myBlocks" | "more" => "custom-color",
            "addons" | "a-b" => "sa-color",
            _ => "Pen-color",
        };
        let color = extension_color.or_else(|| self.color_setting("editor-theme3", key))?;
        let mode = self.string_setting("editor-theme3", "text");
        let [r, g, b, a] = color.to_srgba_unmultiplied();
        let rgb = [r, g, b];
        let normal = if mode == "black" {
            // scratch-gui addons/editor-theme3/theme3.js:86-107 (text === "black")
            BlockColors {
                primary: color,
                secondary: toward_white(rgb, a, 0.6), // theme3.js:94
                tertiary: multiply(rgb, a, 0.65),     // theme3.js:100
                quaternary: toward_white(rgb, a, 0.4), // theme3.js:106
                text: Color32::BLACK,
                icon_background: color,
                icon_border: multiply(rgb, a, 0.65),
            }
        } else {
            // scratch-gui addons/editor-theme3/theme3.js:94-101 (text === "white")
            BlockColors {
                primary: color,
                secondary: multiply(rgb, a, 0.9),  // theme3.js:95
                tertiary: multiply(rgb, a, 0.8),   // theme3.js:101
                quaternary: multiply(rgb, a, 0.8), // theme3.js:107
                text: Color32::WHITE,
                icon_background: color,
                icon_border: multiply(rgb, a, 0.8),
            }
        };
        let background = match mode {
            // scratch-gui addons/editor-theme3/theme3.js:86-90
            "colorOnWhite" => Color32::WHITE,       // #ffffff
            "colorOnBlack" => Color32::from_gray(40), // #282828 (rgb(40,40,40))
            _ => return Some(normal),
        };
        let shade = |opacity: f64| {
            // theme3.js:93,105 passes the result of multiply() to alphaBlend().
            // text-color.esm.js:10-21,84-91,107-114 round and reparse the alpha byte first.
            let weight = (f64::from(a) * opacity).round() / 255.0;
            let bg = f64::from(background.r());
            let [r, g, b] = rgb
                .map(|channel| ((1.0 - weight) * bg + weight * f64::from(channel)).round() as u8);
            Color32::from_rgb(r, g, b)
        };
        let quaternary = shade(0.25); // addons/editor-theme3/theme3.js:104-107
        Some(BlockColors {
            primary: background,
            secondary: shade(0.15), // addons/editor-theme3/theme3.js:92-95
            tertiary: color,
            quaternary,
            text: color,
            icon_background: quaternary,
            icon_border: color,
        })
    }

    pub fn field_colors(&self) -> Option<FieldColors> {
        if !self.enabled("editor-theme3") {
            return None;
        }
        let input = self.color_setting("editor-theme3", "input-color")?;
        let comment = self.color_setting("editor-theme3", "comment-color")?;
        let mode = self.string_setting("editor-theme3", "text");
        let [r, g, b, a] = comment.to_srgba_unmultiplied();
        Some(FieldColors {
            input,
            input_text: contrast(input, mode == "black"),
            comment,
            comment_text: contrast(comment, false),
            comment_border: multiply([r, g, b], a, 0.7), // scratch-gui addons/editor-theme3/theme3.js:150
            dark_icons: matches!(mode, "black" | "colorOnWhite"),
        })
    }

    /// Text used by editor-colored-context-menus for a block using the custom palette.
    pub fn editor_theme3_uncolored_text(&self) -> Option<Color32> {
        if !self.enabled("editor-theme3") {
            return None;
        }
        // addons/editor-colored-context-menus/userscript.js:15-21 reads Colours.text.
        // addons/editor-theme3/theme3.js:129-132,328 supplies the text color.
        Some(match self.string_setting("editor-theme3", "text") {
            "black" | "colorOnWhite" => Color32::BLACK,
            _ => Color32::WHITE,
        })
    }

    pub fn shape_scale(&self) -> ShapeScale {
        if !self.enabled("custom-block-shape") {
            return ShapeScale::DEFAULT;
        }
        // scratch-gui addons/custom-block-shape/_manifest_entry.js (padding 50-200%, corner 0-300%, notch 0-150%)
        let factor = |key| (self.number_setting("custom-block-shape", key) / 100.0) as f32;
        ShapeScale {
            padding: factor("paddingSize").clamp(0.5, 2.0),
            corner: factor("cornerSize").clamp(0.0, 3.0),
            notch: factor("notchSize").clamp(0.0, 1.5),
            custom: true,
        }
    }

    pub fn zebra_color(&self, color: Color32, same_color_depth: usize) -> Color32 {
        // scratch-gui addons/zebra-striping/userscript.js (CSS brightness + saturate filter)
        if !self.enabled("zebra-striping") || same_color_depth.is_multiple_of(2) {
            return color;
        }
        let [r, g, b, a] = color.to_srgba_unmultiplied();
        let p = self.number_setting("zebra-striping", "intensity").clamp(0.0, 100.0) / 100.0;
        let is_darker = self.string_setting("zebra-striping", "shade") == "darker";
        let brightness = if is_darker { 1.0 - p } else { 1.0 + p };
        let saturate = if is_darker { 1.0 + p } else { 1.0 - p };

        // W3C Filter Effects Level 1: brightness(B) followed by saturate(S)
        let (br, bg, bb) = (
            (f64::from(r) / 255.0) * brightness,
            (f64::from(g) / 255.0) * brightness,
            (f64::from(b) / 255.0) * brightness,
        );
        let s = saturate;
        let nr = (0.213 + 0.787 * s) * br + (0.715 - 0.715 * s) * bg + (0.072 - 0.072 * s) * bb;
        let ng = (0.213 - 0.213 * s) * br + (0.715 + 0.285 * s) * bg + (0.072 - 0.072 * s) * bb;
        let nb = (0.213 - 0.213 * s) * br + (0.715 - 0.715 * s) * bg + (0.072 + 0.928 * s) * bb;
        let to_u8 = |v: f64| (v.clamp(0.0, 1.0) * 255.0).round() as u8;
        Color32::from_rgba_unmultiplied(to_u8(nr), to_u8(ng), to_u8(nb), a)
    }
}

fn multiply(rgb: [u8; 3], a: u8, factor: f64) -> Color32 {
    let [r, g, b] = rgb.map(|ch| (f64::from(ch) * factor).round() as u8);
    Color32::from_rgba_unmultiplied(r, g, b, a)
}

fn toward_white(rgb: [u8; 3], a: u8, factor: f64) -> Color32 {
    let [r, g, b] = rgb.map(|ch| (255.0 * (1.0 - factor) + f64::from(ch) * factor).round() as u8);
    Color32::from_rgba_unmultiplied(r, g, b, a)
}

fn contrast(color: Color32, black: bool) -> Color32 {
    // scratch-gui addons/editor-theme3/theme3.js (`textColor`: ITU-R BT.601 luma threshold 170)
    let [r, g, b, _] = color.to_srgba_unmultiplied().map(f64::from);
    if r * 0.299 + g * 0.587 + b * 0.114 > 170.0 {
        if black {
            Color32::BLACK
        } else {
            Color32::from_rgb(0x57, 0x5e, 0x75) // #575E75
        }
    } else {
        Color32::WHITE
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn shape_scale_default_and_clamped() {
        let mut settings = SettingsStore::default();
        assert_eq!(settings.shape_scale(), ShapeScale::DEFAULT);

        settings.set_enabled("custom-block-shape", Some(true)).unwrap();
        settings
            .set_setting("custom-block-shape", "paddingSize", json!(200))
            .unwrap();
        settings
            .set_setting("custom-block-shape", "cornerSize", json!(300))
            .unwrap();
        settings
            .set_setting("custom-block-shape", "notchSize", json!(150))
            .unwrap();
        let scale = settings.shape_scale();
        assert!((scale.padding - 2.0).abs() < 1e-4);
        assert!((scale.corner - 3.0).abs() < 1e-4);
        assert!((scale.notch - 1.5).abs() < 1e-4);
    }

    #[test]
    fn menu_labels_uses_1124_breakpoint_guardrail_c2() {
        let mut settings = SettingsStore::default();
        settings.set_enabled("custom-menu-bar", Some(true)).unwrap();
        settings
            .set_setting("custom-menu-bar", "menu-labels", json!("labels"))
            .unwrap();
        assert_eq!(settings.menu_labels(1024.0), MenuLabels::Icons);
        assert_eq!(settings.menu_labels(1124.0), MenuLabels::Icons);
        assert_eq!(settings.menu_labels(1125.0), MenuLabels::Labels);
        assert_eq!(settings.menu_labels(1280.0), MenuLabels::Labels);
    }

    #[test]
    fn editor_theme3_uncolored_text_contrast() {
        let mut settings = SettingsStore::default();
        assert_eq!(settings.editor_theme3_uncolored_text(), None);

        settings.set_enabled("editor-theme3", Some(true)).unwrap();
        // addons/editor-theme3/theme3.js:129-132,328
        for (mode, color) in [
            ("white", Color32::WHITE),
            ("black", Color32::BLACK),
            ("colorOnWhite", Color32::BLACK),
            ("colorOnBlack", Color32::WHITE),
        ] {
            settings
                .set_setting("editor-theme3", "text", json!(mode))
                .unwrap();
            assert_eq!(settings.editor_theme3_uncolored_text(), Some(color));
        }
    }

    #[test]
    fn editor_theme3_blends_the_serialized_alpha() {
        let mut settings = SettingsStore::default();
        settings.set_enabled("editor-theme3", Some(true)).unwrap();
        settings
            .set_setting("editor-theme3", "text", json!("colorOnWhite"))
            .unwrap();
        let colors = settings.block_colors("pen", Some(Color32::BLACK)).unwrap();
        // addons/editor-theme3/theme3.js:93,105 and text-color.esm.js:16-21,84-91,107-114
        assert_eq!(colors.secondary, Color32::from_gray(217)); // 255 - round(255 × 0.15)
        assert_eq!(colors.quaternary, Color32::from_gray(191)); // 255 - round(255 × 0.25)

        settings
            .set_setting("editor-theme3", "text", json!("colorOnBlack"))
            .unwrap();
        let colors = settings
            .block_colors("pen", Some(Color32::from_rgb(70, 42, 43)))
            .unwrap();
        assert_eq!(colors.secondary, Color32::from_rgb(44, 40, 40));
        assert_eq!(colors.quaternary, Color32::from_rgb(48, 41, 41));
        assert_eq!(colors.icon_background, colors.quaternary); // theme3.js:147
    }

    #[test]
    fn zebra_color_w3c_filter_even_unchanged_odd_shaded() {
        let mut settings = SettingsStore::default();
        settings.set_enabled("zebra-striping", Some(true)).unwrap();
        settings
            .set_setting("zebra-striping", "shade", json!("lighter"))
            .unwrap();
        settings
            .set_setting("zebra-striping", "intensity", json!(20))
            .unwrap();
        let base = Color32::from_rgb(0x4C, 0x97, 0xFF);
        assert_eq!(settings.zebra_color(base, 0), base);
        assert_eq!(settings.zebra_color(base, 2), base);
        let shaded = settings.zebra_color(base, 1);
        assert_ne!(shaded, base);
        assert!(shaded.r() > base.r());
    }

    #[test]
    fn compact_metrics_normal_and_active() {
        let mut settings = SettingsStore::default();
        let normal = settings.compact();
        assert!(!normal.active);
        assert_eq!(normal.menu_bar_height, 48.0);
        assert_eq!(normal.asset_selector_width, 150.0);

        settings.set_enabled("editor-compact", Some(true)).unwrap();
        let compact = settings.compact();
        assert!(compact.active);
        assert_eq!(compact.menu_bar_height, 32.0);
        assert_eq!(compact.stage_header_height, 36.0);
        assert_eq!(compact.asset_selector_width, 100.0);
        assert_eq!(compact.delete_button_size, 16.0);
    }
}
