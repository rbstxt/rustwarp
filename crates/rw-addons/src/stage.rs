//! Stage controls and layout hooks for runtime-facing addons.

use egui::{Align2, Color32, Image, Rect, Sense, Stroke, Ui, pos2, vec2};
use rw_core::{AppState, StageSizeMode};
use rw_theme::{
    Theme,
    text::{self, TextStyle},
};
use serde_json::json;

use crate::{Addons, SettingsStore, blocks::Location};

macro_rules! icon {
    ($name:literal, $extension:literal) => {
        Image::from_bytes(
            concat!("bytes://addon-stage/", $name, ".", $extension),
            include_bytes!(concat!("../assets/stage/", $name, ".", $extension)).as_slice(),
        )
    };
    ($name:literal) => {
        icon!($name, "svg")
    };
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProjectMode {
    Editor,
    Player,
    Embedded,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AddAsset {
    Library,
    Paint,
    Record,
    Surprise,
    Upload,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FileDrop {
    Project,
    Sprite,
    Image { high_resolution: bool, is_gif: bool },
    Sound,
    Text,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum DebuggerTab {
    #[default]
    Logs,
    Threads,
    Performance,
    Timing,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SpritePropertiesConfig {
    pub enabled: bool,
    pub auto_collapse: bool,
    pub hide_by_default: bool,
    pub transition_secs: f32,
}

impl Default for SpritePropertiesConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            auto_collapse: false,
            hide_by_default: false,
            transition_secs: 0.0,
        }
    }
}

pub fn hd_upload_icon() -> egui::ImageSource<'static> {
    egui::ImageSource::Bytes {
        uri: "bytes://addon-icons/hd-upload.svg".into(),
        bytes: egui::load::Bytes::Static(include_bytes!("../assets/icons/hd-upload.svg")),
    }
}

pub fn sprite_info_icon() -> Image<'static> {
    Image::from_bytes(
        "bytes://addon-icons/sprite-info.svg",
        include_bytes!("../assets/icons/sprite-info.svg").as_slice(),
    )
}

pub fn sprite_collapse_icon() -> Image<'static> {
    Image::from_bytes(
        "bytes://addon-icons/sprite-collapse.svg",
        include_bytes!("../assets/icons/sprite-collapse.svg").as_slice(),
    )
}

#[derive(Clone, Debug)]
pub(crate) struct MediaRecorderModal {
    pub secs: f64,
    pub delay: f64,
    pub audio_enabled: bool,
    pub mic_enabled: bool,
    pub wait_until_flag: bool,
    pub use_stop_sign: bool,
}

impl Default for MediaRecorderModal {
    fn default() -> Self {
        Self {
            secs: 30.0,
            delay: 0.0,
            audio_enabled: true,
            mic_enabled: false,
            wait_until_flag: true,
            use_stop_sign: true,
        }
    }
}

#[derive(Default)]
pub(crate) struct StageAddons {
    pub(crate) debugger: bool,
    debugger_tab: DebuggerTab,
    pub(crate) gamepad: bool,
    pub(crate) hide: bool,
    breakpoint_count: usize,
    controller: String,
    pub(crate) capturing_gamepad_key: Option<(bool, usize, bool)>,
    pub(crate) media_recorder_modal: Option<MediaRecorderModal>,
}

impl SettingsStore {
    pub fn stage_on_left(&self) -> bool {
        self.enabled("editor-stage-left")
    }

    pub fn reverse_stage_controls(&self) -> bool {
        self.enabled("editor-buttons-reverse-order")
    }

    pub fn allow_dragging_sprite(&self, draggable: bool, running: bool, shift: bool) -> bool {
        draggable
            || shift
            || !self.enabled("disable-stage-drag-select")
            || (!running && self.bool_setting("disable-stage-drag-select", "drag_while_stopped"))
    }

    pub fn default_add_asset(&self, kind: &str) -> AddAsset {
        if !self.enabled("paint-by-default") {
            return AddAsset::Library;
        }
        match self.string_setting("paint-by-default", kind) {
            "paint" => AddAsset::Paint,
            "record" => AddAsset::Record,
            "surprise" => AddAsset::Surprise,
            "upload" => AddAsset::Upload,
            _ => AddAsset::Library,
        }
    }

    pub fn file_drop(&self, name: &str, mime: &str) -> Option<FileDrop> {
        if !self.enabled("drag-drop") {
            return None;
        }
        let extension = name
            .rsplit_once('.')
            .map_or("", |(_, ext)| ext)
            .to_ascii_lowercase();
        let mime_lower = mime.to_ascii_lowercase();
        if matches!(extension.as_str(), "sb" | "sb2" | "sb3")
            || mime_lower == "application/x.scratch.sb3"
            || mime_lower == "application/x-scratch-project"
        {
            return Some(FileDrop::Project);
        }
        if matches!(extension.as_str(), "sprite" | "sprite2" | "sprite3")
            || mime_lower == "application/x.scratch.sprite3"
            || mime_lower == "application/x-scratch-sprite"
            || mime_lower == "application/x-scratch2-sprite"
            || mime_lower == "application/x-scratch3-sprite"
        {
            return Some(FileDrop::Sprite);
        }
        if mime_lower.starts_with("image/")
            || matches!(
                extension.as_str(),
                "svg" | "png" | "jpeg" | "jpg" | "bmp" | "gif" | "webp"
            )
        {
            return Some(FileDrop::Image {
                high_resolution: self.enabled("better-img-uploads")
                    && self.bool_setting("drag-drop", "use-hd-upload"),
                is_gif: extension == "gif" || mime_lower == "image/gif",
            });
        }
        if mime_lower.starts_with("audio/")
            || matches!(
                extension.as_str(),
                "wav" | "mp3" | "ogg" | "flac" | "m4a" | "aac"
            )
        {
            return Some(FileDrop::Sound);
        }
        if mime_lower.starts_with("text/") || matches!(extension.as_str(), "txt" | "csv" | "tsv") {
            return Some(FileDrop::Text);
        }
        None
    }

    pub fn hd_upload_fitting(&self) -> &str {
        self.string_setting("better-img-uploads", "fitting")
    }

    pub fn sprite_properties(&self) -> SpritePropertiesConfig {
        if !self.enabled("sprite-properties") {
            return SpritePropertiesConfig::default();
        }
        // scratch-gui addons/sprite-properties/userstyle.css:10-12 (transition-duration)
        let transition_secs = match self.string_setting("sprite-properties", "transitionDuration") {
            "none" => 0.0,
            "short" => 0.15,
            "long" => 0.5,
            _ => 0.25,
        };
        SpritePropertiesConfig {
            enabled: true,
            auto_collapse: self.bool_setting("sprite-properties", "autoCollapse"),
            hide_by_default: self.bool_setting("sprite-properties", "hideByDefault"),
            transition_secs,
        }
    }
}

impl Addons {
    pub(crate) fn open_media_recorder_modal(&mut self) {
        if self.active.enabled("mediarecorder") && self.stage.media_recorder_modal.is_none() {
            self.stage.media_recorder_modal = Some(MediaRecorderModal::default());
        }
    }
    pub fn stage_hidden(&self) -> bool {
        self.active.enabled("hide-stage") && self.stage.hide
    }

    pub fn set_stage_hidden(&mut self, hidden: bool) {
        self.stage.hide = self.active.enabled("hide-stage") && hidden;
    }

    pub fn show_stage_hide_button(&mut self, ui: &mut Ui, theme: &Theme) {
        if self.active.enabled("hide-stage") {
            let label = if self.stage_hidden() {
                "Show Stage"
            } else {
                "Hide Stage"
            };
            // scratch-gui components/stage-header/stage-header.css:68-69 (calc(2rem + 2px) = 34px),
            // scratch-gui addons/hide-stage/style.css:3 (icon size 24px)
            if stage_icon(ui, theme, 34.0, 24.0, icon!("hide-stage"), label).clicked() {
                self.set_stage_hidden(!self.stage_hidden());
            }
        }
    }

    pub fn stage_tools_count(&self) -> usize {
        usize::from(self.active.enabled("debugger")) + usize::from(self.show_gamepad_button())
    }

    pub fn stage_tools_width(&self) -> f32 {
        // scratch-gui components/stage-header/stage-header.css:68 (2rem = 32px tool button)
        self.stage_tools_count() as f32 * 32.0
    }

    pub fn show_gamepad_button(&self) -> bool {
        self.active.enabled("gamepad")
            && (self.runtime.gamepad.connected || !self.active.bool_setting("gamepad", "hide"))
    }

    pub fn gamepad_button_width(&self) -> f32 {
        if self.show_gamepad_button() { 32.0 } else { 0.0 }
    }

    pub fn show_gamepad_tool(&mut self, ui: &mut Ui, theme: &Theme) {
        self.show_gamepad_tool_sized(ui, theme, 32.0);
    }

    pub fn show_gamepad_tool_sized(&mut self, ui: &mut Ui, theme: &Theme, size: f32) {
        // scratch-gui addons/pause/style.css:4 (padding: 0.375rem = 6px => icon = size - 12px)
        let icon_size = (size - 12.0).clamp(14.0, 20.0);
        // addons/gamepad/userscript.js:214 (`addon.tab.createModal(msg("settings"))`).
        let gamepad_label = rw_i18n::addon_msg_or("gamepad/settings", "Gamepad Settings");
        if self.show_gamepad_button()
            && stage_icon(ui, theme, size, icon_size, icon!("gamepad"), gamepad_label).clicked()
        {
            self.stage.gamepad = !self.stage.gamepad;
        }
    }

    pub fn block_count(&self) -> Option<u32> {
        self.active
            .enabled("block-count")
            .then_some(self.runtime.block_count)
    }

    /// The `block-count` menu bar label for `count`.
    ///
    /// The addon writes `msg("blocks", {num})` into a bare `<span>`
    /// (scratch-gui addons/block-count/blockcount.js:35), i.e. the Scratch Addons ICU plural
    /// message, not a `Blocks: N` prefix:
    /// - en: `"{num, plural, one {1 block} other {# blocks}}"` (addons-l10n/en.json:112)
    /// - ja: `"{num, plural, other {# ブロック}}"` (addons-l10n/ja.json:91)
    pub fn block_count_label(count: u32) -> String {
        let label = rw_i18n::addon_msg_args("block-count/blocks", &[("num", &count.to_string())]);
        if !label.is_empty() {
            return label;
        }
        // English source string, in case the addon table is missing the id.
        if count == 1 {
            "1 block".to_owned()
        } else {
            format!("{count} blocks")
        }
    }

    pub fn show_feedback(&self) -> bool {
        !self.active.enabled("tw-remove-feedback")
    }

    pub fn show_backpack(&self) -> bool {
        !self.active.enabled("tw-remove-backpack")
    }

    pub fn asset_move_options(&self, index: usize, total: usize) -> [bool; 2] {
        let enabled = self.active.enabled("move-to-top-bottom") && index < total;
        [enabled && index > 0, enabled && index + 1 < total]
    }

    /// Call before handling a green flag click. Returns true when consumed.
    pub fn green_flag_click(&self, modifiers: egui::Modifiers) -> bool {
        if self.active.enabled("mute-project") && (modifiers.ctrl || modifiers.mac_cmd) {
            self.invoke("toggleMute", &json!({}));
            true
        } else {
            false
        }
    }

    /// Insert between green flag and stop in the stage controls.
    pub fn show_pause_button(&self, ui: &mut Ui, theme: &Theme) {
        if !self.active.enabled("pause") {
            return;
        }
        // scratch-gui addons/pause/userscript.js:9,13 (`img.title = msg("pause")`,
        // `isPaused() ? msg("play") : msg("pause")`; addons-l10n/en.json "Pause"/"Resume").
        let label = if self.runtime.paused {
            rw_i18n::addon_msg_or("pause/play", "Resume")
        } else {
            rw_i18n::addon_msg_or("pause/pause", "Pause")
        };
        let image = if self.runtime.paused {
            icon!("play")
        } else {
            icon!("pause")
        };
        // scratch-gui addons/pause/style.css:2-5 (width/height: 2rem = 32px, padding: 0.375rem = 6px => 20px icon)
        if stage_icon(ui, theme, 32.0, 20.0, image, label).clicked() {
            self.invoke("togglePause", &json!({}));
        }
    }

    /// Insert after the stop control, before the stage size controls.
    pub fn show_stage_indicators(
        &self,
        ui: &mut Ui,
        _theme: &Theme,
        state: &AppState,
        mode: ProjectMode,
    ) {
        let small = compact_stage_indicators(state.stage_size, state.fullscreen, mode);
        // Shared-space order: vol-slider/userscript.js:78, mouse-pos/userscript.js:57,
        // clones/userscript.js:87.
        let opacity = if self.active.enabled("vol-slider") {
            1.0 - self.volume_slider(ui, small)
        } else {
            if self.active.enabled("mute-project")
                && self.runtime.volume == 0.0
                && ui.available_width() >= 20.0
            {
                let (rect, _) = ui.allocate_exact_size(vec2(20.0, 20.0), Sense::hover());
                icon!("mute").paint_at(ui, rect);
            }
            1.0
        };
        ui.multiply_opacity(opacity);
        if small {
            return;
        }
        // scratch-gui addons/mouse-pos/style.css:4-7 (45px content + 4px padding per side).
        const MOUSE_POS_WIDTH: f32 = 53.0;
        if mode == ProjectMode::Editor
            && self.active.enabled("mouse-pos")
            && ui.available_width() >= MOUSE_POS_WIDTH
        {
            let (rect, _) = ui.allocate_exact_size(vec2(MOUSE_POS_WIDTH, 24.0), Sense::hover());
            let [x, y] = self.runtime.mouse.map(|value| (value + 0.5).floor() as i64);
            // scratch-gui addons/mouse-pos/style.css:7,11-15 (centered, 9.6px bold).
            text::paint_aligned(
                ui.painter(),
                rect.center(),
                Align2::CENTER_CENTER,
                format!("{x}, {y}"),
                TextStyle::gui(9.6).bold(),
                Color32::from_rgb(0x5c, 0xb1, 0xd6),
            );
        }
        let clones = self.runtime.clones;
        if clones > 0
            && self.active.enabled("clones")
            && (mode == ProjectMode::Editor || self.active.bool_setting("clones", "projectpage"))
        {
            // scratch-gui addons/clones/style.css:4,6,10,17,20-21,29 (font-size: 0.625rem = 10px,
            // icon: 16px, color: #a065ff / full: #ff6680; `.clone-container` is
            // `font-weight: bold; font-family: "Helvetica Neue", Helvetica, Arial, sans-serif`).
            let full = self.runtime.max_clones.is_some_and(|max| clones >= max);
            let icon = if full { icon!("300cats") } else { icon!("cat") };
            let color = if full {
                Color32::from_rgb(0xff, 0x66, 0x80)
            } else {
                Color32::from_rgb(0xa0, 0x65, 0xff)
            };
            // addons/clones/userscript.js:31,48 (`msg("clones", {cloneCount})`),
            // addons-l10n/en.json `clones/clones` = "clones: {cloneCount}".
            let label = if self.active.bool_setting("clones", "showicononly") {
                clones.to_string()
            } else {
                rw_i18n::addon_msg_args("clones/clones", &[("cloneCount", &clones.to_string())])
            };
            let style = TextStyle::gui(10.0).bold();
            let needed_w = 32.0 + text::measure(ui.ctx(), &label, style).x;
            if ui.available_width() >= needed_w {
                let (rect, _) = ui.allocate_exact_size(vec2(needed_w, 24.0), Sense::hover());
                let rtl = ui.layout().main_dir() == egui::Direction::RightToLeft;
                let (icon_left, label_x, align) = if rtl {
                    (rect.right() - 24.0, rect.right() - 28.0, Align2::RIGHT_CENTER)
                } else {
                    (rect.left() + 8.0, rect.left() + 28.0, Align2::LEFT_CENTER)
                };
                icon.paint_at(
                    ui,
                    Rect::from_min_size(pos2(icon_left, rect.center().y - 8.0), vec2(16.0, 16.0)),
                );
                text::paint_aligned(
                    ui.painter(),
                    pos2(label_x, rect.center().y),
                    align,
                    label,
                    style,
                    color,
                );
            }
        }
    }

    fn volume_slider(&self, ui: &mut Ui, small: bool) -> f32 {
        let volume = self.runtime.volume;
        if small && volume > 0.0 {
            return 0.0;
        }
        let image = if volume == 0.0 {
            icon!("volume-mute")
        } else if volume < 0.5 {
            icon!("quiet")
        } else {
            icon!("loud")
        };
        let id = ui.scope_id().with("sa-vol-slider");
        let rtl = ui.layout().main_dir() == egui::Direction::RightToLeft;
        let height = ui.available_height().clamp(24.0, 32.0);
        let hover_only = !self.active.bool_setting("vol-slider", "always");

        if small {
            if ui.available_width() < 28.0 {
                return 0.0;
            }
            let (slot, _) = ui.allocate_exact_size(vec2(28.0, height), Sense::hover());
            let icon_rect = Rect::from_center_size(slot.center(), vec2(20.0, 20.0));
            image.paint_at(ui, icon_rect);
            let resp = ui
                .interact(icon_rect, id.with("icon"), Sense::click())
                .on_hover_cursor(egui::CursorIcon::PointingHand);
            if resp.clicked() {
                self.invoke("toggleMute", &json!({}));
            }
            return 0.0;
        }

        if !hover_only {
            if ui.available_width() < 81.0 {
                return 0.0;
            }
            // `.sa-vol-slider`: 4px pad + 20px icon + 3px gap + 50px track + 4px pad = 81px
            let (slot, _) = ui.allocate_exact_size(vec2(81.0, height), Sense::hover());
            let (icon_rect, track_rect) = if rtl {
                let icon_rect = Rect::from_min_size(
                    pos2(slot.right() - 4.0 - 20.0, slot.center().y - 10.0),
                    vec2(20.0, 20.0),
                );
                let track_rect = Rect::from_min_max(
                    pos2(icon_rect.left() - 3.0 - 50.0, slot.top()),
                    pos2(icon_rect.left() - 3.0, slot.bottom()),
                );
                (icon_rect, track_rect)
            } else {
                let icon_rect = Rect::from_min_size(
                    pos2(slot.left() + 4.0, slot.center().y - 10.0),
                    vec2(20.0, 20.0),
                );
                let track_rect = Rect::from_min_max(
                    pos2(icon_rect.right() + 3.0, slot.top()),
                    pos2(icon_rect.right() + 3.0 + 50.0, slot.bottom()),
                );
                (icon_rect, track_rect)
            };
            image.paint_at(ui, icon_rect);
            let resp = ui
                .interact(icon_rect, id.with("icon"), Sense::click())
                .on_hover_cursor(egui::CursorIcon::PointingHand);
            if resp.clicked() {
                self.invoke("toggleMute", &json!({}));
            }
            self.volume_track(ui, track_rect, id, volume, 1.0);
            return 0.0;
        }

        if ui.available_width() < 28.0 {
            return 0.0;
        }
        // Hover mode: allocate 28px collapsed width (4px pad + 20px icon + 4px pad).
        // Expand track onto foreground layer with a seamless combined hit zone (zero deadzone).
        let (slot, _) = ui.allocate_exact_size(vec2(28.0, height), Sense::hover());
        let icon_rect = Rect::from_center_size(slot.center(), vec2(20.0, 20.0));
        image.paint_at(ui, icon_rect);
        let icon_resp = ui
            .interact(icon_rect, id.with("icon"), Sense::click())
            .on_hover_cursor(egui::CursorIcon::PointingHand);
        if icon_resp.clicked() {
            self.invoke("toggleMute", &json!({}));
        }

        let track_rect = if rtl {
            Rect::from_min_max(
                pos2(icon_rect.left() - 3.0 - 50.0, slot.top()),
                pos2(icon_rect.left() - 3.0, slot.bottom()),
            )
        } else {
            Rect::from_min_max(
                pos2(icon_rect.right() + 3.0, slot.top()),
                pos2(icon_rect.right() + 3.0 + 50.0, slot.bottom()),
            )
        };
        let hover_zone = slot.union(track_rect);
        let state_id = id.with("hover-state");
        let (was_open, was_dragging) = ui
            .ctx()
            .data(|d| d.get_temp::<(bool, bool)>(state_id))
            .unwrap_or((false, false));
        let pointer = ui.ctx().pointer_latest_pos();
        let over_icon = pointer.is_some_and(|p| slot.contains(p));
        let over_zone = pointer.is_some_and(|p| hover_zone.contains(p));
        let open = if was_open || was_dragging {
            over_zone || was_dragging
        } else {
            over_icon
        };

        // vol-slider/userstyle.css:42-46 and hover.css:22-32,39-48.
        let progress = rw_theme::css_ease(ui.ctx().animate_value_with_time(
            id.with("expand"),
            if open { 1.0 } else { 0.0 },
            0.25,
        ));
        let animated_track = if rtl {
            Rect::from_min_size(
                pos2(icon_rect.left() + 3.0 - 56.0 * progress, slot.top()),
                vec2(50.0 * progress, slot.height()),
            )
        } else {
            Rect::from_min_size(
                pos2(icon_rect.right() - 3.0 + 6.0 * progress, slot.top()),
                vec2(50.0 * progress, slot.height()),
            )
        };
        let mut now_dragging = false;
        if progress > 0.0 {
            now_dragging = ui
                .scope_builder(
                    egui::UiBuilder::new()
                        .max_rect(animated_track)
                        .layer_id(egui::LayerId::new(
                            egui::Order::Foreground,
                            id.with("slider-layer"),
                        )),
                    |ui| self.volume_track(ui, animated_track, id, volume, progress),
                )
                .inner;
        }

        let next_open = open && (over_zone || now_dragging);
        ui.ctx()
            .data_mut(|d| d.insert_temp(state_id, (next_open, now_dragging)));
        if next_open != was_open {
            ui.ctx().request_repaint();
        }
        progress
    }

    fn volume_track(
        &self,
        ui: &mut Ui,
        rect: Rect,
        id: egui::Id,
        volume: f32,
        opacity: f32,
    ) -> bool {
        let track = ui
            .interact(rect, id.with("volume-track"), Sense::click_and_drag())
            .on_hover_cursor(egui::CursorIcon::PointingHand);
        let inset = 6.0_f32.min(rect.width() * 0.5);
        let usable_min = rect.left() + inset;
        let usable_max = rect.right() - inset;
        let value_at = |x: f32| {
            let fraction = ((x - usable_min) / (usable_max - usable_min).max(1.0)).clamp(0.0, 1.0);
            (fraction * 50.0).round() / 50.0
        };

        let mut shown = volume.clamp(0.0, 1.0);
        if track.drag_stopped() {
            let value = track
                .interact_pointer_pos()
                .map(|p| value_at(p.x))
                .unwrap_or(shown);
            shown = value;
            self.invoke("setVolume", &json!({ "value": value, "commit": true }));
        } else if track.clicked() {
            if let Some(pointer) = track.interact_pointer_pos() {
                let value = value_at(pointer.x);
                shown = value;
                self.invoke("setVolume", &json!({ "value": value, "commit": true }));
            }
        } else if track.dragged()
            && let Some(pointer) = track.interact_pointer_pos()
        {
            let value = value_at(pointer.x);
            shown = value;
            self.invoke("setVolume", &json!({ "value": value, "commit": false }));
        }

        // scratch-gui addons/vol-slider/userstyle.css:3-4,13-14,42-45,50,60-63
        // (pad: 0.25rem = 4px, icon: 20px, gap: 3px, track: 50px x 6px radius 3 #de91de, thumb: 12px #c234c2)
        let bar = Rect::from_center_size(rect.center(), vec2(rect.width(), 6.0));
        ui.painter().rect_filled(
            bar,
            3,
            Color32::from_rgb(0xde, 0x91, 0xde).gamma_multiply(opacity),
        );
        let thumb = pos2(egui::lerp(usable_min..=usable_max, shown), rect.center().y);
        ui.painter().circle_filled(
            thumb,
            6.0,
            Color32::from_rgb(0xc2, 0x34, 0xc2).gamma_multiply(opacity),
        );
        track.dragged()
    }

    /// Add after the stage size and fullscreen controls.
    pub fn show_stage_tools(&mut self, ui: &mut Ui, theme: &Theme) {
        self.show_stage_tools_sized(ui, theme, 32.0);
    }

    pub fn show_stage_tools_sized(&mut self, ui: &mut Ui, theme: &Theme, size: f32) {
        let icon_size = (size - 12.0).clamp(14.0, 20.0);
        // addons/debugger/_manifest_entry.js:4 (`"name": "Debugger"`).
        let debugger_label = rw_i18n::addon_msg_or("debugger/@name", "Debugger");
        if self.active.enabled("debugger")
            && stage_icon(ui, theme, size, icon_size, icon!("debug"), debugger_label).clicked()
        {
            self.stage.debugger = !self.stage.debugger;
        }
        self.show_gamepad_tool_sized(ui, theme, size);
    }

    pub fn show_stage_dialogs(
        &mut self,
        ctx: &egui::Context,
        state: &mut AppState,
        theme: &Theme,
    ) -> Option<Location> {
        let mut location = None;
        if state.fullscreen || state.player_only {
            self.stage.debugger = false;
        }
        let breakpoints = self
            .runtime
            .debugger
            .iter()
            .filter(|entry| entry.kind == "breakpoint")
            .count();
        if breakpoints > self.stage.breakpoint_count && !state.fullscreen && !state.player_only {
            self.stage.debugger = true;
        }
        self.stage.breakpoint_count = breakpoints;
        if self.active.enabled("debugger")
            && self.desired.enabled("debugger")
            && self.stage.debugger
        {
            let mut open = true;
            // scratch-gui addons/debugger/style.css:37-47 (width: 540px, height: 25rem = 400px;
            // header background #29beb8, matching `.sa-debugger-interface [class*=card_header-buttons_]`).
            // The header keeps that colour whether or not the window has focus, so opening the
            // Gamepad window (which takes the top layer) never repaints the Debugger header.
            const DEBUGGER_HEADER: Color32 = Color32::from_rgb(0x29, 0xBE, 0xB8);
            let title_frame = egui::Frame::window(&ctx.global_style())
                .fill(DEBUGGER_HEADER)
                .inner_margin(egui::Margin::symmetric(8, 4));
            let previous_open_fill = ctx.global_style().visuals.widgets.open.weak_bg_fill;
            ctx.global_style_mut(|style| style.visuals.widgets.open.weak_bg_fill = DEBUGGER_HEADER);
            let resp = egui::Window::new(rw_i18n::addon_msg_or("debugger/@name", "Debugger"))
                .default_pos(pos2(100.0, 96.0))
                .default_size(vec2(540.0, 400.0))
                // Keep the CSS box size so the window never grows into the Gamepad window below it.
                // The window body ratchets up to its largest measured content (egui Resize only
                // grows), so the tab lists use fixed heights.
                .max_size(vec2(540.0, 400.0))
                .min_size(vec2(300.0, 200.0))
                .title_frame(title_frame)
                .resizable(true)
                .open(&mut open)
                .show(ctx, |ui| {
                    ui.horizontal(|ui| {
                        // Not a text selection: keep the editor's own selected-item colours
                        // (`selection` now carries the browser's `::selection` wash).
                        ui.visuals_mut().selection.bg_fill = theme.looks_transparent;
                        ui.visuals_mut().selection.stroke =
                            Stroke::new(1.0, theme.text_primary);
                        // addons/debugger/logs.js:8, threads.js:15, performance.js:37,
                        // timing/createTimingTab.js:423 (tab `text: msg("tab-…")`).
                        for (tab, title) in [
                            (
                                DebuggerTab::Logs,
                                rw_i18n::addon_msg_or("debugger/tab-logs", "Logs"),
                            ),
                            (
                                DebuggerTab::Threads,
                                rw_i18n::addon_msg_or("debugger/tab-threads", "Threads"),
                            ),
                            (
                                DebuggerTab::Performance,
                                rw_i18n::addon_msg_or("debugger/tab-performance", "Performance"),
                            ),
                            (
                                DebuggerTab::Timing,
                                rw_i18n::addon_msg_or("debugger/tab-timing", "Timing"),
                            ),
                        ] {
                            ui.selectable_value(&mut self.stage.debugger_tab, tab, title);
                        }
                    });
                    ui.separator();

                    if self.runtime.debugger_state.compiler_enabled
                        && self.stage.debugger_tab != DebuggerTab::Timing
                    {
                        let banner_resp = ui
                            .horizontal(|ui| {
                                let label = egui::RichText::new(
                                    "Warning: Compiler is enabled. Disable compiler in Advanced Settings for full debugging.",
                                )
                                .color(Color32::from_rgb(0xd9, 0x77, 0x06));
                                ui.add(egui::Label::new(label).sense(Sense::click()))
                            })
                            .inner
                            .on_hover_cursor(egui::CursorIcon::PointingHand);
                        if banner_resp.clicked() {
                            state.modals.open(rw_core::ModalKind::Settings);
                        }
                        ui.separator();
                    }

                    match self.stage.debugger_tab {
                        DebuggerTab::Logs => {
                            ui.horizontal(|ui| {
                                if ui
                                    .button(if self.runtime.paused {
                                        rw_i18n::addon_msg_or("debugger/unpause", "Resume")
                                    } else {
                                        rw_i18n::addon_msg_or("pause/pause", "Pause")
                                    })
                                    .clicked()
                                {
                                    self.invoke("togglePause", &json!({}));
                                }
                                if ui
                                    .add_enabled(
                                        self.runtime.paused,
                                        egui::Button::image(
                                            icon!("step")
                                                .tint(theme.text_primary)
                                                .fit_to_exact_size(vec2(16.0, 16.0)),
                                        ),
                                    )
                                    // addons/debugger/userscript.js:221 (`button.title = description`),
                                    // addons-l10n/en.json `debugger/step-desc`.
                                    .on_hover_text(rw_i18n::addon_msg_or(
                                        "debugger/step-desc",
                                        "Executes one block.",
                                    ))
                                    .clicked()
                                {
                                    self.invoke("singleStep", &json!({}));
                                }
                                // addons/debugger/logs.js:88 (`text: msg("export")`).
                                if ui
                                    .button(rw_i18n::addon_msg_or("debugger/export", "Export"))
                                    .clicked()
                                {
                                    self.invoke("exportDebuggerLogs", &json!({}));
                                }
                                // addons/debugger/logs.js:120 (`text: msg("clear")`).
                                if ui
                                    .button(rw_i18n::addon_msg_or("debugger/clear", "Clear"))
                                    .clicked()
                                {
                                    self.invoke("clearDebugger", &json!({}));
                                }
                            });
                            ui.separator();
                            egui::ScrollArea::vertical()
                                .id_salt("debugger_logs_scroll")
                                .max_height(160.0)
                                .show(ui, |ui| {
                                    if self.runtime.debugger.is_empty() {
                                        ui.weak("No logs yet.");
                                        return;
                                    }
                                    for entry in &self.runtime.debugger {
                                        let row_bg = match entry.kind.as_str() {
                                            "warn" => Some(Color32::from_rgba_unmultiplied(
                                                255, 204, 0, 42,
                                            )),
                                            "error" => Some(Color32::from_rgba_unmultiplied(
                                                255, 76, 76, 48,
                                            )),
                                            _ => None,
                                        };
                                        let frame = if let Some(fill) = row_bg {
                                            egui::Frame::NONE
                                                .fill(fill)
                                                .inner_margin(egui::Margin::symmetric(4, 2))
                                        } else {
                                            egui::Frame::NONE
                                                .inner_margin(egui::Margin::symmetric(4, 2))
                                        };
                                        frame.show(ui, |ui| {
                                            ui.horizontal(|ui| {
                                                if entry.count > 1 {
                                                    ui.label(
                                                        egui::RichText::new(format!(
                                                            "×{}",
                                                            entry.count
                                                        ))
                                                        .strong()
                                                        .color(theme.looks_secondary),
                                                    );
                                                }
                                                let text = if entry.message.is_empty() {
                                                    entry.kind.as_str()
                                                } else {
                                                    entry.message.as_str()
                                                };
                                                let mut rt = egui::RichText::new(text);
                                                if entry.internal {
                                                    rt = rt.italics();
                                                }
                                                ui.label(rt);
                                                if !entry.target_name.is_empty()
                                                    && !entry.target.is_empty()
                                                    && ui
                                                        .small_button(&entry.target_name)
                                                        .on_hover_cursor(
                                                            egui::CursorIcon::PointingHand,
                                                        )
                                                        .clicked()
                                                {
                                                    location = Some(Location::Block {
                                                        target: entry.target.clone(),
                                                        block: entry.block.clone(),
                                                    });
                                                }
                                            });
                                        });
                                    }
                                });
                        }
                        DebuggerTab::Threads => {
                            ui.horizontal(|ui| {
                                if ui
                                    .button(if self.runtime.paused {
                                        rw_i18n::addon_msg_or("debugger/unpause", "Resume")
                                    } else {
                                        rw_i18n::addon_msg_or("pause/pause", "Pause")
                                    })
                                    .clicked()
                                {
                                    self.invoke("togglePause", &json!({}));
                                }
                                if ui
                                    .add_enabled(
                                        self.runtime.paused,
                                        egui::Button::image(
                                            icon!("step")
                                                .tint(theme.text_primary)
                                                .fit_to_exact_size(vec2(16.0, 16.0)),
                                        ),
                                    )
                                    // addons/debugger/userscript.js:221 (`button.title = description`),
                                    // addons-l10n/en.json `debugger/step-desc`.
                                    .on_hover_text(rw_i18n::addon_msg_or(
                                        "debugger/step-desc",
                                        "Executes one block.",
                                    ))
                                    .clicked()
                                {
                                    self.invoke("singleStep", &json!({}));
                                }
                            });
                            ui.separator();
                            egui::ScrollArea::vertical()
                                .id_salt("debugger_threads_scroll")
                                .max_height(160.0)
                                .show(ui, |ui| {
                                    if self.runtime.debugger_state.threads.is_empty() {
                                        ui.weak("No running threads.");
                                        return;
                                    }
                                    for thread in &self.runtime.debugger_state.threads {
                                        let header =
                                            format!("{} #{}", thread.target_name, thread.id);
                                        let header_rt = if thread.running {
                                            egui::RichText::new(header)
                                                .strong()
                                                .color(Color32::from_rgb(0x29, 0xbe, 0xb8))
                                        } else {
                                            egui::RichText::new(header).strong()
                                        };
                                        ui.label(header_rt);
                                        if thread.is_compiled {
                                            ui.weak(
                                                "Compiled threads can't be stepped and have no stack information.",
                                            );
                                        } else {
                                            for frame in &thread.stack {
                                                if ui
                                                    .selectable_label(false, &frame.label)
                                                    .clicked()
                                                {
                                                    location = Some(Location::Block {
                                                        target: thread.target.clone(),
                                                        block: frame.block.clone(),
                                                    });
                                                }
                                            }
                                        }
                                        ui.add_space(4.0);
                                    }
                                });
                        }
                        DebuggerTab::Performance => {
                            let fancy = self.active.bool_setting("debugger", "fancy_graphs");
                            let max_fps = self.runtime.debugger_state.max_fps.max(30.0);
                            // addons/debugger/performance.js:69 (`title: msg("performance-framerate-title")`).
                            draw_perf_chart(
                                ui,
                                rw_i18n::addon_msg_or(
                                    "debugger/performance-framerate-title",
                                    "FPS",
                                ),
                                &self.runtime.debugger_state.perf_fps,
                                max_fps,
                                fancy,
                                theme,
                            );
                            ui.add_space(8.0);
                            let max_clones = self
                                .runtime
                                .max_clones
                                .map(|m| m as f32)
                                .unwrap_or(300.0)
                                .max(10.0);
                            // addons/debugger/performance.js:112 (`title: msg("performance-clonecount-title")`).
                            draw_perf_chart(
                                ui,
                                rw_i18n::addon_msg_or(
                                    "debugger/performance-clonecount-title",
                                    "Clones",
                                ),
                                &self.runtime.debugger_state.perf_clones,
                                max_clones,
                                fancy,
                                theme,
                            );
                        }
                        DebuggerTab::Timing => {
                            let show_ratio = self.active.bool_setting("debugger", "show_ratio_time");
                            if ui.button("Clear Timers").clicked() {
                                self.invoke("clearDebuggerTimers", &json!({}));
                            }
                            ui.separator();
                            let total_all: f64 = self
                                .runtime
                                .debugger_state
                                .timers
                                .iter()
                                .map(|t| t.total_time)
                                .sum();
                            egui::ScrollArea::vertical()
                                .id_salt("debugger_timing_scroll")
                                .max_height(160.0)
                                .show(ui, |ui| {
                                    if self.runtime.debugger_state.timers.is_empty() {
                                        ui.weak("No timers recorded.");
                                        return;
                                    }
                                    egui::Grid::new("debugger_timing_grid")
                                        .striped(true)
                                        .min_col_width(56.0)
                                        .show(ui, |ui| {
                                            // addons/debugger/timing/createTimingTab.js:277 headers
                                            // (`msg("timing-label")`, call count, total/avg time).
                                            ui.strong(rw_i18n::addon_msg_or(
                                                "debugger/timing-label",
                                                "Label",
                                            ));
                                            ui.strong(rw_i18n::addon_msg_or(
                                                "debugger/timing-call-count",
                                                "Call Count",
                                            ));
                                            ui.strong(rw_i18n::addon_msg_or(
                                                "debugger/timing-total-time",
                                                "Total Time",
                                            ));
                                            ui.strong(rw_i18n::addon_msg_or(
                                                "debugger/timing-average-time",
                                                "Average Time",
                                            ));
                                            // addons/debugger/timing/createTimingTab.js:277
                                            // (`msg("timing-ratio-time")` / `msg("timing-percent-time")`).
                                            ui.strong(if show_ratio {
                                                rw_i18n::addon_msg_or(
                                                    "debugger/timing-ratio-time",
                                                    "Ratio Time",
                                                )
                                            } else {
                                                rw_i18n::addon_msg_or(
                                                    "debugger/timing-percent-time",
                                                    "Percent Time",
                                                )
                                            });
                                            // Column of sprite links; the addon's timing table has no
                                            // equivalent header, so this stays untranslated for now.
                                            ui.strong("Target");
                                            ui.end_row();

                                            for timer in &self.runtime.debugger_state.timers {
                                                let avg = if timer.call_count > 0 {
                                                    timer.total_time / f64::from(timer.call_count)
                                                } else {
                                                    0.0
                                                };
                                                let share = if total_all > 0.0 {
                                                    timer.total_time / total_all
                                                } else {
                                                    0.0
                                                };
                                                let display = if timer.label.is_empty() {
                                                    "(empty)"
                                                } else {
                                                    timer.label.as_str()
                                                };
                                                ui.label(display);
                                                ui.label(timer.call_count.to_string());
                                                ui.label(format!("{:.2}", timer.total_time));
                                                ui.label(format!("{avg:.2}"));
                                                if show_ratio {
                                                    ui.label(format!("{share:.3}"));
                                                } else {
                                                    ui.label(format!("{:.1}%", share * 100.0));
                                                }
                                                if !timer.target.is_empty()
                                                    && ui
                                                        .small_button(&timer.target_name)
                                                        .clicked()
                                                {
                                                    location = Some(Location::Block {
                                                        target: timer.target.clone(),
                                                        block: timer.block.clone(),
                                                    });
                                                } else {
                                                    ui.label("");
                                                }
                                                ui.end_row();
                                            }
                                        });
                                });
                        }
                    }
                });
            ctx.global_style_mut(|style| {
                style.visuals.widgets.open.weak_bg_fill = previous_open_fill;
            });
            if let Some(resp) = resp {
                rw_theme::register_foreground_popup(ctx, resp.response.rect);
            }
            self.stage.debugger = open;
        }
        if self.active.enabled("gamepad")
            && self.desired.enabled("gamepad")
            && self.stage.gamepad
        {
            let mut open = true;
            self.show_gamepad_settings(ctx, theme, &mut open);
            self.stage.gamepad = open;
            if !open {
                self.stage.capturing_gamepad_key = None;
            }
        }
        if self.active.enabled("mediarecorder")
            && self.desired.enabled("mediarecorder")
            && let Some(mut modal) = self.stage.media_recorder_modal.take()
        {
            let mut keep_open = true;
            let mut start = false;
            let title = rw_i18n::addon_msg_or("mediarecorder/record", "Record");
            // scratch-gui addons/mediarecorder/style.css:3,13,17,41,49 (modal controls & buttons)
            let outcome = egui::Modal::new(egui::Id::unique("sa-mediarecorder-modal")).show(
                ctx,
                |ui| {
                    ui.set_min_width(340.0);
                    ui.heading(title);
                    ui.add_space(6.0);
                    ui.label(rw_i18n::addon_msg_or(
                        "mediarecorder/record-description",
                        "Record the stage as a WebM video. You can save it to your computer after the recording is finished.",
                    ));
                    ui.add_space(8.0);
                    ui.horizontal(|ui| {
                        ui.label(rw_i18n::addon_msg_or(
                            "mediarecorder/record-duration",
                            "Record Duration (in seconds)",
                        ));
                        ui.add(
                            egui::DragValue::new(&mut modal.secs)
                                .range(1.0..=600.0)
                                .speed(1.0),
                        );
                    });
                    ui.horizontal(|ui| {
                        ui.label(rw_i18n::addon_msg_or(
                            "mediarecorder/start-delay",
                            "Start Delay (in seconds)",
                        ));
                        ui.add(
                            egui::DragValue::new(&mut modal.delay)
                                .range(0.0..=600.0)
                                .speed(1.0),
                        );
                    });
                    ui.checkbox(
                        &mut modal.audio_enabled,
                        rw_i18n::addon_msg_or("mediarecorder/record-audio", "Include project sounds"),
                    );
                    ui.checkbox(
                        &mut modal.mic_enabled,
                        rw_i18n::addon_msg_or("mediarecorder/record-mic", "Include sounds from microphone"),
                    );
                    ui.checkbox(
                        &mut modal.wait_until_flag,
                        rw_i18n::addon_msg_or(
                            "mediarecorder/record-after-flag",
                            "Do not start recording until the Green Flag is clicked",
                        ),
                    );
                    ui.checkbox(
                        &mut modal.use_stop_sign,
                        rw_i18n::addon_msg_or(
                            "mediarecorder/record-until-stop",
                            "Stop recording after the project has stopped",
                        ),
                    );
                    ui.add_space(10.0);
                    ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                        if ui
                            .button(rw_i18n::addon_msg_or("mediarecorder/start", "Start"))
                            .clicked()
                        {
                            start = true;
                            keep_open = false;
                        }
                        if ui
                            .button(rw_i18n::addon_msg_or("mediarecorder/cancel", "Cancel"))
                            .clicked()
                        {
                            keep_open = false;
                        }
                    });
                },
            );
            rw_theme::register_foreground_popup(ctx, outcome.response.rect);
            if outcome.should_close() {
                keep_open = false;
            }
            if start {
                self.invoke(
                    "startMediaRecorder",
                    &json!({
                        "secs": modal.secs.clamp(1.0, 600.0),
                        "delay": modal.delay.clamp(0.0, 600.0),
                        "audioEnabled": modal.audio_enabled,
                        "micEnabled": modal.mic_enabled,
                        "waitUntilFlag": modal.wait_until_flag,
                        "useStopSign": modal.use_stop_sign,
                    }),
                );
            } else if keep_open {
                self.stage.media_recorder_modal = Some(modal);
            }
        }
        location
    }

    fn show_gamepad_settings(&mut self, ctx: &egui::Context, theme: &Theme, open: &mut bool) {
        let state = &self.runtime.gamepad;
        if !state
            .controllers
            .iter()
            .any(|controller| controller.id == self.stage.controller)
        {
            self.stage.controller = state
                .controllers
                .first()
                .map_or_else(String::new, |controller| controller.id.clone());
        }
        let mut controller = self.stage.controller.clone();
        let mut capturing = self.stage.capturing_gamepad_key;
        // Debugger is placed at y=96 with `default_size(540, 400)` plus the egui window title bar
        // (~26px), so its outer rect ends near y=530. Start Gamepad below that (y=540) and cap the
        // mapping list to the remaining viewport height so egui never clamps the window upward on
        // top of the Debugger (`Area::constrain`): opening both must keep both visible.
        // scratch-gui addons/gamepad/style.css:14-18 (`max-height: min(800px, 85vh)`).
        let gamepad_top = 540.0;
        let viewport = ctx.content_rect();
        // Reserve the window title bar (34px) so `top + content + title` stays inside the viewport.
        let content_h = (viewport.bottom() - gamepad_top - 34.0).clamp(96.0, 400.0);
        let list_max_h = (content_h - 88.0).clamp(48.0, 360.0);
        let resp = egui::Window::new(rw_i18n::addon_msg_or("gamepad/settings", "Gamepad Settings"))
            .default_pos(pos2(120.0, gamepad_top))
            .default_size(vec2(340.0, content_h))
            .min_size(vec2(240.0, 96.0))
            .open(open)
            .show(ctx, |ui| {
                if state.controllers.is_empty() {
                    ui.label("Connect a gamepad and press a button.");
                    return;
                }
                egui::ComboBox::from_id_salt("controller")
                    .selected_text(&controller)
                    .show_ui(ui, |ui| {
                        // `<select>` options (addons/gamepad/gamepadlib.js:704-759) have no CSS in
                        // the addon, so keep the editor's previous list highlight instead of the
                        // page's `::selection` wash.
                        ui.visuals_mut().selection.bg_fill = theme.looks_transparent;
                        ui.visuals_mut().selection.stroke =
                            Stroke::new(1.0, theme.text_primary);
                        for option in &state.controllers {
                            ui.selectable_value(&mut controller, option.id.clone(), &option.id);
                        }
                    });
                let Some(config) = state
                    .controllers
                    .iter()
                    .find(|option| option.id == controller)
                else {
                    return;
                };
                ui.horizontal(|ui| {
                    if ui.button("Reset to default").clicked() {
                        self.invoke("resetGamepad", &json!({ "id": config.id }));
                    }
                    if ui.button("Clear all").clicked() {
                        self.invoke("clearGamepad", &json!({ "id": config.id }));
                    }
                });
                let mut stored = state.stored;
                if ui
                    .checkbox(&mut stored, "Store settings in project")
                    .changed()
                {
                    self.invoke(
                        "storeGamepad",
                        &json!({ "id": config.id, "enabled": stored }),
                    );
                }
                egui::ScrollArea::vertical()
                    .max_height(list_max_h)
                    .show(ui, |ui| {
                        for (axis, mappings) in [(false, &config.buttons), (true, &config.axes)] {
                            for (index, mapping) in mappings.iter().enumerate() {
                                let updated = ui
                                    .push_id((axis, index), |ui| {
                                        edit_mapping(ui, theme, axis, index, mapping, &mut capturing)
                                    })
                                    .inner;
                                if let Some(mapping) = updated {
                                    self.invoke("setGamepadMapping", &json!({
                                "id": config.id, "axis": axis, "index": index, "mapping": mapping,
                            }));
                                }
                            }
                        }
                    });
            });
        if let Some(resp) = resp {
            rw_theme::register_foreground_popup(ctx, resp.response.rect);
        }
        self.stage.controller = controller;
        self.stage.capturing_gamepad_key = capturing;
    }

    pub fn paint_gamepad_cursor(&self, ui: &Ui, stage: Rect, width: f32, height: f32) {
        if !self.active.enabled("gamepad") || width <= 0.0 || height <= 0.0 {
            return;
        }
        let Some(cursor) = &self.runtime.gamepad.cursor else {
            return;
        };
        let scale = vec2(stage.width() / width, stage.height() / height);
        let local = vec2(cursor.x * scale.x, -cursor.y * scale.y);
        let rect = Rect::from_center_size(stage.center() + local, 6.0 * scale);
        let image = if cursor.down {
            icon!("active", "png")
        } else {
            icon!("cursor", "png")
        };
        image.paint_at(ui, rect);
    }

    pub fn move_asset(&self, target: &str, index: usize, sound: bool, end: bool) -> bool {
        if !self.active.enabled("move-to-top-bottom") {
            return false;
        }
        self.invoke(
            "moveAsset",
            &json!({ "target": target, "index": index, "sound": sound, "end": end }),
        )
        .and_then(|value| value.as_bool())
        .unwrap_or(false)
    }
}

fn compact_stage_indicators(
    stage_size: StageSizeMode,
    fullscreen: bool,
    mode: ProjectMode,
) -> bool {
    // scratch-gui addons/api.js:173-178 applies sa-small-stage only in the editor.
    stage_size == StageSizeMode::Small && !fullscreen && mode == ProjectMode::Editor
}

fn draw_perf_chart(
    ui: &mut Ui,
    title: &str,
    samples: &[f32],
    max_y: f32,
    fancy: bool,
    theme: &Theme,
) {
    let latest = samples.last().copied().unwrap_or(0.0);
    ui.label(format!("{title}: {latest:.0}"));
    let (rect, _) = ui.allocate_exact_size(vec2(ui.available_width().max(240.0), 96.0), Sense::hover());
    let painter = ui.painter_at(rect);
    painter.rect_filled(rect, 4.0, theme.ui_secondary);
    painter.rect_stroke(
        rect,
        4.0,
        Stroke::new(1.0, theme.ui_black_transparent),
        egui::StrokeKind::Inside,
    );
    if samples.is_empty() {
        return;
    }
    let scale_max = samples
        .iter()
        .copied()
        .fold(max_y.max(1.0), f32::max);
    let inner = rect.shrink(6.0);
    let count = samples.len();
    let step_x = if count > 1 {
        inner.width() / (count - 1) as f32
    } else {
        0.0
    };
    let points: Vec<egui::Pos2> = samples
        .iter()
        .enumerate()
        .map(|(i, &val)| {
            let x = inner.left() + step_x * i as f32;
            let frac = (val / scale_max).clamp(0.0, 1.0);
            let y = inner.bottom() - frac * inner.height();
            pos2(x, y)
        })
        .collect();
    let line_color = Color32::from_rgb(0x29, 0xbe, 0xb8);
    if fancy && points.len() >= 2 {
        let fill_color = Color32::from_rgba_unmultiplied(0x29, 0xbe, 0xb8, 0x44);
        let mut mesh = egui::epaint::Mesh::default();
        for pair in points.windows(2) {
            let base = mesh.vertices.len() as u32;
            let a = pair[0];
            let b = pair[1];
            let c = pos2(a.x, inner.bottom());
            let d = pos2(b.x, inner.bottom());
            for p in [a, b, c, d] {
                mesh.colored_vertex(p, fill_color);
            }
            mesh.add_triangle(base, base + 1, base + 2);
            mesh.add_triangle(base + 2, base + 1, base + 3);
        }
        painter.add(egui::Shape::mesh(mesh));
    }
    if points.len() >= 2 {
        painter.add(egui::Shape::line(points, Stroke::new(2.0, line_color)));
    } else if let Some(&pt) = points.first() {
        painter.circle_filled(pt, 3.0, line_color);
    }
}

fn edit_mapping(
    ui: &mut Ui,
    theme: &Theme,
    axis: bool,
    index: usize,
    mapping: &crate::runtime::Mapping,
    capturing: &mut Option<(bool, usize, bool)>,
) -> Option<crate::runtime::Mapping> {
    let mut value = mapping.clone();
    ui.horizontal(|ui| {
        // Not a text selection: `<select>` options in the addon (addons/gamepad/gamepadlib.js:704-759,
        // 909-925) keep the editor's own selected-item colours.
        ui.visuals_mut().selection.bg_fill = theme.looks_transparent;
        ui.visuals_mut().selection.stroke = Stroke::new(1.0, theme.text_primary);
        ui.label(format!(
            "{} {}",
            if axis { "Axis" } else { "Button" },
            index + 1
        ));
        egui::ComboBox::from_id_salt("kind")
            .width(100.0)
            .selected_text(match value.kind.as_str() {
                "mousedown" => "Mouse button",
                "virtual_cursor" => "Virtual cursor",
                _ => "Keyboard",
            })
            .show_ui(ui, |ui| {
                for (kind, label) in [
                    ("key", "Keyboard"),
                    ("mousedown", "Mouse button"),
                    ("virtual_cursor", "Virtual cursor"),
                ] {
                    if kind != "virtual_cursor" || axis {
                        ui.selectable_value(&mut value.kind, kind.to_owned(), label);
                    }
                }
            });
        match value.kind.as_str() {
            "mousedown" => {
                ui.add(
                    egui::DragValue::new(&mut value.button)
                        .range(0..=2)
                        .prefix("Mouse "),
                );
            }
            "virtual_cursor" => {
                direction_picker(ui, &mut value.high, "Positive");
                direction_picker(ui, &mut value.low, "Negative");
                ui.add(
                    egui::DragValue::new(&mut value.sensitivity)
                        .range(0.1..=10.0)
                        .speed(0.05),
                );
            }
            _ => {
                mapping_key(ui, &mut value.high, "Key", (axis, index, true), capturing);
                if axis {
                    mapping_key(
                        ui,
                        &mut value.low,
                        "Negative key",
                        (axis, index, false),
                        capturing,
                    );
                }
            }
        }
        if axis {
            ui.add(
                egui::DragValue::new(&mut value.dead_zone)
                    .range(0.0..=1.0)
                    .speed(0.01),
            )
            .on_hover_text("Dead zone");
        }
    });
    (value != *mapping).then_some(value)
}

fn direction_picker(ui: &mut Ui, direction: &mut Option<String>, label: &str) {
    egui::ComboBox::from_id_salt(label)
        .width(44.0)
        .selected_text(direction.as_deref().unwrap_or(label))
        .show_ui(ui, |ui| {
            ui.selectable_value(direction, None, "None");
            for choice in ["+x", "-x", "+y", "-y"] {
                ui.selectable_value(direction, Some(choice.to_owned()), choice);
            }
        });
}

fn egui_key_to_js(key: egui::Key) -> Option<String> {
    use egui::Key;
    let mapped = match key {
        Key::ArrowUp => "ArrowUp",
        Key::ArrowDown => "ArrowDown",
        Key::ArrowLeft => "ArrowLeft",
        Key::ArrowRight => "ArrowRight",
        Key::Space => " ",
        Key::Enter => "Enter",
        Key::Tab => "Tab",
        Key::A => "a",
        Key::B => "b",
        Key::C => "c",
        Key::D => "d",
        Key::E => "e",
        Key::F => "f",
        Key::G => "g",
        Key::H => "h",
        Key::I => "i",
        Key::J => "j",
        Key::K => "k",
        Key::L => "l",
        Key::M => "m",
        Key::N => "n",
        Key::O => "o",
        Key::P => "p",
        Key::Q => "q",
        Key::R => "r",
        Key::S => "s",
        Key::T => "t",
        Key::U => "u",
        Key::V => "v",
        Key::W => "w",
        Key::X => "x",
        Key::Y => "y",
        Key::Z => "z",
        Key::Num0 => "0",
        Key::Num1 => "1",
        Key::Num2 => "2",
        Key::Num3 => "3",
        Key::Num4 => "4",
        Key::Num5 => "5",
        Key::Num6 => "6",
        Key::Num7 => "7",
        Key::Num8 => "8",
        Key::Num9 => "9",
        _ => return None,
    };
    Some(mapped.to_owned())
}

fn mapping_key(
    ui: &mut Ui,
    slot: &mut Option<String>,
    placeholder: &str,
    slot_id: (bool, usize, bool),
    capturing: &mut Option<(bool, usize, bool)>,
) {
    let is_capturing = *capturing == Some(slot_id);
    let label = if is_capturing {
        "Press any key...".to_owned()
    } else if let Some(existing) = slot.as_deref() {
        if existing == " " {
            "Space".to_owned()
        } else {
            existing.to_owned()
        }
    } else {
        placeholder.to_owned()
    };
    // scratch-gui addons/gamepad/gamepadlib.css:26-27 (width: 75px; height: 25px)
    let button = egui::Button::new(label).min_size(vec2(75.0, 25.0));
    if ui.add(button).clicked() {
        *capturing = if is_capturing { None } else { Some(slot_id) };
    }
    if is_capturing {
        enum CaptureOutcome {
            None,
            Cancel,
            Clear,
            Set(String),
        }
        let outcome = ui.input(|input| {
            for ev in &input.events {
                match ev {
                    egui::Event::Key {
                        key: egui::Key::Escape,
                        pressed: true,
                        ..
                    } => return CaptureOutcome::Cancel,
                    egui::Event::Key {
                        key: egui::Key::Backspace | egui::Key::Delete,
                        pressed: true,
                        ..
                    } => return CaptureOutcome::Clear,
                    egui::Event::Key {
                        key, pressed: true, ..
                    } => {
                        if let Some(js_key) = egui_key_to_js(*key) {
                            return CaptureOutcome::Set(js_key);
                        }
                    }
                    egui::Event::Text(text) if !text.is_empty() => {
                        return CaptureOutcome::Set(text.clone());
                    }
                    _ => {}
                }
            }
            CaptureOutcome::None
        });
        match outcome {
            CaptureOutcome::None => {}
            CaptureOutcome::Cancel => {
                *capturing = None;
            }
            CaptureOutcome::Clear => {
                *slot = None;
                *capturing = None;
            }
            CaptureOutcome::Set(js_key) => {
                *slot = Some(js_key);
                *capturing = None;
            }
        }
    }
}

fn stage_icon(
    ui: &mut Ui,
    theme: &Theme,
    size: f32,
    image_size: f32,
    image: Image<'_>,
    label: &str,
) -> egui::Response {
    let (rect, response) = ui.allocate_exact_size(vec2(size, size), Sense::click());
    if response.hovered() {
        // scratch-gui components/stage-header/stage-header.css:71 (border-radius: 0.25rem = 4px)
        ui.painter()
            .rect_filled(rect, 4, theme.looks_light_transparent);
    }
    image.paint_at(
        ui,
        Rect::from_center_size(rect.center(), vec2(image_size, image_size)),
    );
    response.on_hover_text(label)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn small_stage_hides_indicators_only_in_editor_mode() {
        // addons/api.js:173-178 and addons/clones/style.css:40-42.
        assert!(compact_stage_indicators(
            StageSizeMode::Small,
            false,
            ProjectMode::Editor
        ));
        assert!(!compact_stage_indicators(
            StageSizeMode::Small,
            true,
            ProjectMode::Editor
        ));
        for mode in [ProjectMode::Player, ProjectMode::Embedded] {
            assert!(!compact_stage_indicators(StageSizeMode::Small, false, mode));
        }
    }

    #[test]
    fn debugger_and_gamepad_windows_do_not_overlap_by_default() {
        let mut addons = Addons::default();
        addons.settings_mut().set_enabled("debugger", Some(true)).unwrap();
        addons.settings_mut().set_enabled("gamepad", Some(true)).unwrap();
        addons.active = Arc::new(addons.desired.active_copy());
        addons.stage.debugger = true;
        addons.stage.gamepad = true;

        let ctx = egui::Context::default();
        let theme = Theme::default();
        let mut state = AppState::default();
        let mut popups = Vec::new();
        // Run multiple frames so egui::Area applies post-layout clamping (matching real browser frames).
        for _ in 0..4 {
            rw_theme::begin_frame_popups(&ctx, false);
            let mut out = ctx.run_ui(
                egui::RawInput {
                    screen_rect: Some(Rect::from_min_size(egui::Pos2::ZERO, vec2(1280.0, 720.0))),
                    ..Default::default()
                },
                |ui| {
                    addons.show_stage_dialogs(ui.ctx(), &mut state, &theme);
                    popups = rw_theme::foreground_popups(ui.ctx())
                        .into_iter()
                        .map(|[x, y, w, h]| Rect::from_min_size(pos2(x, y), vec2(w, h)))
                        .collect();
                },
            );
            out.textures_delta.clear();
        }
        assert_eq!(popups.len(), 2, "expected Debugger and Gamepad popup rects, got {popups:?}");
        let dbg_rect = popups[0];
        let gp_rect = popups[1];

        assert!(
            !dbg_rect.intersects(gp_rect),
            "Debugger {dbg_rect:?} and Gamepad {gp_rect:?} windows must not overlap after layout settles"
        );
        // scratch-gui addons/debugger/style.css:37-41 caps the Debugger at 540x400; the Gamepad
        // window must start below it so opening it never paints over the Debugger.
        assert!(
            dbg_rect.height() <= 400.5,
            "Debugger must stay inside its 400px CSS height, got {dbg_rect:?}"
        );
        assert!(
            gp_rect.top() >= dbg_rect.bottom() + 8.0,
            "Gamepad {gp_rect:?} must start below Debugger {dbg_rect:?}"
        );
        assert!(dbg_rect.right() <= 780.0 && dbg_rect.bottom() <= 720.0);
        assert!(gp_rect.right() <= 780.0 && gp_rect.bottom() <= 720.0);
    }

    #[test]
    fn debugger_keeps_css_height_with_compiler_banner_and_many_logs() {
        let mut addons = Addons::default();
        addons.settings_mut().set_enabled("debugger", Some(true)).unwrap();
        addons.settings_mut().set_enabled("gamepad", Some(true)).unwrap();
        addons.active = Arc::new(addons.desired.active_copy());
        addons.stage.debugger = true;
        addons.stage.gamepad = true;
        // Reproduce the browser state: compiler warning banner + a full log list (the content that
        // used to grow the window from 400px to ~512px and paint over the Gamepad window).
        addons.runtime.debugger_state.compiler_enabled = true;
        addons.runtime.debugger = (0..40)
            .map(|i| crate::runtime::DebuggerEntry {
                kind: "log".into(),
                message: format!("debugger log line {i}"),
                target: String::new(),
                target_name: String::new(),
                block: String::new(),
                count: 1,
                internal: false,
            })
            .collect();

        let ctx = egui::Context::default();
        let theme = Theme::default();
        let mut state = AppState::default();
        let mut popups = Vec::new();
        for _ in 0..4 {
            rw_theme::begin_frame_popups(&ctx, false);
            let mut out = ctx.run_ui(
                egui::RawInput {
                    screen_rect: Some(Rect::from_min_size(egui::Pos2::ZERO, vec2(1280.0, 720.0))),
                    ..Default::default()
                },
                |ui| {
                    addons.show_stage_dialogs(ui.ctx(), &mut state, &theme);
                    popups = rw_theme::foreground_popups(ui.ctx())
                        .into_iter()
                        .map(|[x, y, w, h]| Rect::from_min_size(pos2(x, y), vec2(w, h)))
                        .collect();
                },
            );
            out.textures_delta.clear();
        }
        assert_eq!(popups.len(), 2, "expected Debugger and Gamepad, got {popups:?}");
        let dbg_rect = popups[0];
        let gp_rect = popups[1];
        assert!(
            dbg_rect.height() <= 400.5,
            "Debugger must clip its log list to the 400px CSS height, got {dbg_rect:?}"
        );
        assert!(
            !dbg_rect.intersects(gp_rect),
            "Debugger {dbg_rect:?} must not be covered by Gamepad {gp_rect:?}"
        );
    }
}
