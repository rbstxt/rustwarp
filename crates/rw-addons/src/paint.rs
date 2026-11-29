//! Costume editor hooks for onion skins, paint-snap, vector transforms, stage eyedropper, and tool defaults.

use egui::{
    Color32, CornerRadius, CursorIcon, Id, Image, Pos2, Rect, RectAlign, Sense, Stroke, StrokeKind,
    Ui, Vec2, emath::GuiRounding as _, pos2, vec2,
};
use rw_theme::{
    Theme,
    text::{self, Overflow, TextStyle},
};

use crate::{Addons, SettingsStore};

/// The two addon bottom-row groups share the markup built by
/// `scratch-gui/src/addons/addons/paint-snap/ui.js:31-78` and
/// `addons/onion-skinning/userscript.js:582-606`: a `.button-group` (copied class from the paint
/// editor's zoom controls) holding two `.button-group-button`s whose icons are
/// `.button-group-button-icon`s.
///
/// scratch-paint components/paint-editor/paint-editor.css:51-57 (border: 1px solid $ui-pane-border,
/// border-radius: 0, padding: .35rem), :66-86 (4px radius only on the outer corners, no border-left
/// on later buttons), :104-106 (.button-group-button-icon width/height 1.25rem = 20px).
const ADDON_BUTTON_PAD: f32 = 5.59375; // paint-editor.css:55 (.35rem in Chromium layout units)
const ADDON_BUTTON_ICON: f32 = 1.25 * rw_theme::REM; // paint-editor.css:105-106
const ADDON_BUTTON_RADIUS: u8 = 4; // paint-editor.css:49,66-86 (.25rem)
const BUTTON_BORDER: f32 = 1.0; // paint-editor.css:53
/// One `.button-group-button`: padding + icon + its own border. The first button of a group also
/// carries the group's left border, so it is 1px wider (scratch-paint
/// components/paint-editor/paint-editor.css:58-60 `[dir="ltr"] .button-group-button { border-left: none }`).
const ADDON_BUTTON_REST: f32 = ADDON_BUTTON_ICON + 2.0 * ADDON_BUTTON_PAD + BUTTON_BORDER;
const ADDON_BUTTON_FIRST: f32 = ADDON_BUTTON_REST + BUTTON_BORDER;
/// Two-button group (toggle + settings) of each addon; measured live at 65.375 × 33.1875px.
pub const ADDON_GROUP_WIDTH: f32 = ADDON_BUTTON_FIRST + ADDON_BUTTON_REST;
pub const ADDON_GROUP_HEIGHT: f32 = ADDON_BUTTON_FIRST;
/// scratch-paint components/button-group/button-group.css:5-6 (`margin: 0 0 0 $space`, `$space`
/// is `0.5rem` in css/units.css:11). Each addon group is its own `.button-group`, so every group
/// carries this margin and they stack 8px apart (measured live: 548.875 + 65.375 + 8 = 622.25).
pub const ADDON_GROUP_GAP: f32 = 8.0;

/// Paint editor base font size: scratch-gui components/asset-panel/asset-panel.css:10
/// (`font-size: 0.85rem` = 13.6px), inherited by the addon controls and their popovers.
const ADDON_FONT: f32 = 0.85 * rw_theme::REM;
const ADDON_STYLE: TextStyle = TextStyle::gui(ADDON_FONT);
const NUMBER_BUTTON_CONTENT: f32 = 20.0; // paint-snap/ui.js:137, onion-skinning/userscript.js:631
const NUMBER_GROUP_WIDTH: f32 =
    2.0 * ADDON_BUTTON_REST + NUMBER_BUTTON_CONTENT + 2.0 * ADDON_BUTTON_PAD + 2.0 * BUTTON_BORDER;
const TOGGLE_ICON: f32 = ADDON_FONT; // paint-snap/userstyle.css:120-123 (1em)
const TOGGLE_BUTTON_WIDTH: f32 = TOGGLE_ICON + 2.0 * ADDON_BUTTON_PAD + BUTTON_BORDER;
const TOGGLE_GROUP_WIDTH: f32 = 2.0 * TOGGLE_BUTTON_WIDTH + BUTTON_BORDER;

// --- paint-snap / onion-skinning settings popovers -------------------------
// scratch-gui addons/paint-snap/userstyle.css:28-54 & addons/onion-skinning/style.css:29-56
const POPUP_PAD: f32 = 4.0; // padding: 4px
const POPUP_RADIUS: u8 = 4; // border-radius: 4px
const POPUP_BORDER: f32 = 1.0; // userstyle.css:34, style.css:42
const POPUP_WRAPPER: f32 = 1.95 * rw_theme::REM; // userstyle.css:23-24, style.css:30-31
const POPUP_GAP: f32 = 0.25 * ADDON_FONT; // gap: 0.25em
const POPUP_SEP_MARGIN: f32 = 4.0; // userstyle.css:97 (margin: 4px)
const POPUP_SEP_BORDER: f32 = 1.0; // userstyle.css:96 (border-bottom)
const POPUP_TITLE_MARGIN: f32 = 4.0; // userstyle.css:113 (margin-left)
const POPUP_LIFT: f32 = 22.0; // userstyle.css:50 (bottom: calc(100% + 22px))
const POPUP_TIP_W: f32 = 14.0; // ui.js:48-49 (svg width 14, height 7)
const POPUP_TIP_H: f32 = 7.0;
const POPUP_SHADOW_BLUR: u8 = 8; // userstyle.css:35 (box-shadow: 0 0 8px 1px rgba(0, 0, 0, 0.3))
const POPUP_SHADOW_SPREAD: u8 = 1;
/// `.sa-paint-snap-settings-section-title { font-size: 1.2em; font-weight: 500 }`
/// (addons/paint-snap/userstyle.css:109-114).
const POPUP_TITLE_FONT: f32 = 1.2 * ADDON_FONT;
const POPUP_TITLE_STYLE: TextStyle = TextStyle::gui(POPUP_TITLE_FONT).weight(text::Weight::Medium);
/// `.sa-paint-snap-settings-separator { border-bottom: 1px solid currentColor; margin: 4px;
/// opacity: 0.25 }` (userstyle.css:94-99).
const POPUP_SEP_ALPHA: f32 = 0.25;

const ICON_SNAP: &[u8] = include_bytes!("../assets/paint/snap.svg");
const ICON_SNAP_SETTINGS: &[u8] = include_bytes!("../assets/paint/snap-settings.svg");
const ICON_ONION_TOGGLE: &[u8] = include_bytes!("../assets/paint/toggle.svg");
const ICON_ONION_SETTINGS: &[u8] = include_bytes!("../assets/paint/settings.svg");
const ICON_ON: &[u8] = include_bytes!("../assets/paint/on.svg");
const ICON_OFF: &[u8] = include_bytes!("../assets/paint/off.svg");
const ICON_DECREMENT: &[u8] = include_bytes!("../assets/paint/decrement.svg");
const ICON_INCREMENT: &[u8] = include_bytes!("../assets/paint/increment.svg");

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct OnionLayer {
    pub costume: usize,
    pub opacity: f32,
    pub behind: bool,
    pub tint: Option<Color32>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PaintDefaults {
    pub fill: Color32,
    pub stroke: Color32,
    pub stroke_width: f32,
    pub persist_last_colors: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub enum SnapGuide {
    Point {
        x: f64,
        y: f64,
        color: Color32,
    },
    Line {
        x0: f64,
        y0: f64,
        x1: f64,
        y1: f64,
        color: Color32,
    },
}

#[derive(Clone, Debug)]
pub struct StageColorPatch {
    pub rgba: [u8; 4],
    pub width: u32,
    pub height: u32,
    pub pixels: Vec<u8>,
}

#[derive(Default)]
pub struct PaintAddons {
    onion: Option<OnionSettings>,
    onion_snapshot: Option<OnionSettings>,
    snap: Option<PaintSnapState>,
    snap_snapshot: Option<PaintSnapState>,
}

#[derive(Clone, PartialEq)]
struct OnionSettings {
    show: bool,
    previous: usize,
    next: usize,
    opacity: f32,
    step: f32,
    behind: bool,
    tint: bool,
}

#[derive(Clone, PartialEq)]
pub struct PaintSnapState {
    pub enabled: bool,
    pub threshold: f64,
    pub guide_color: Color32,
    pub page_edges: bool,
    pub page_center: bool,
    pub page_axes: bool,
    pub page_corners: bool,
    pub object_edges: bool,
    pub object_centers: bool,
    pub object_midlines: bool,
    pub object_corners: bool,
    pub box_center: bool,
    pub box_corners: bool,
    pub box_edge_mids: bool,
}

impl PaintSnapState {
    fn from_settings(settings: &SettingsStore) -> Self {
        let a = "paint-snap";
        let thresh = settings.number_setting(a, "threshold");
        // scratch-gui addons/paint-snap/_manifest_entry.js (`threshold`: min 4, max 100, default 10; `guide-color`: #ff0000)
        Self {
            enabled: settings.bool_setting(a, "enable-default"),
            threshold: if thresh.is_finite() && thresh >= 4.0 {
                thresh.clamp(4.0, 100.0)
            } else {
                10.0
            },
            guide_color: settings
                .color_setting(a, "guide-color")
                .unwrap_or(Color32::from_rgb(255, 0, 0)),
            page_edges: settings.bool_setting(a, "pageEdges"),
            page_center: settings.bool_setting(a, "pageCenter"),
            page_axes: settings.bool_setting(a, "pageAxes"),
            page_corners: settings.bool_setting(a, "pageCorners"),
            object_edges: settings.bool_setting(a, "objectEdges"),
            object_centers: settings.bool_setting(a, "objectCenters"),
            object_midlines: settings.bool_setting(a, "objectMidlines"),
            object_corners: settings.bool_setting(a, "objectCorners"),
            box_center: settings.bool_setting(a, "boxCenter"),
            box_corners: settings.bool_setting(a, "boxCorners"),
            box_edge_mids: settings.bool_setting(a, "boxEdgeMids"),
        }
    }
}

impl Addons {
    pub fn paint(&mut self) -> (&SettingsStore, &mut PaintAddons) {
        (&self.active, &mut self.paint)
    }
}

impl PaintAddons {
    fn sync_onion(&mut self, settings: &SettingsStore) -> &mut OnionSettings {
        let fresh = OnionSettings::new(settings);
        if self.onion_snapshot.as_ref() != Some(&fresh) {
            self.onion_snapshot = Some(fresh.clone());
            self.onion = Some(fresh);
        }
        self.onion
            .get_or_insert_with(|| OnionSettings::new(settings))
    }

    pub fn sync_snap(&mut self, settings: &SettingsStore) -> &mut PaintSnapState {
        let fresh = PaintSnapState::from_settings(settings);
        if self.snap_snapshot.as_ref() != Some(&fresh) {
            self.snap_snapshot = Some(fresh.clone());
            self.snap = Some(fresh);
        }
        self.snap
            .get_or_insert_with(|| PaintSnapState::from_settings(settings))
    }

    pub fn snap_active(&mut self, settings: &SettingsStore) -> Option<PaintSnapState> {
        if !settings.enabled("paint-snap") {
            return None;
        }
        let state = self.sync_snap(settings);
        state.enabled.then(|| state.clone())
    }
    /// Bottom-row controls for `paint-snap`
    /// (`scratch-gui/src/addons/addons/paint-snap/ui.js:31-78`,
    /// `addons/paint-snap/userstyle.css`).
    pub fn show_snap_controls(
        &mut self,
        ui: &mut Ui,
        area: Rect,
        settings: &SettingsStore,
        theme: &Theme,
        rtl: bool,
    ) {
        if !settings.enabled("paint-snap") {
            return;
        }
        let snap = self.sync_snap(settings);
        let settings_id = ui.id().with("paint-snap-settings");
        let open = egui::Popup::is_id_open(ui.ctx(), settings_id);
        // ui.js:56-72 and :74-78 append the toggle then the settings button.
        let ordered = if rtl {
            [
                AddonButtonSpec {
                    svg: ICON_SNAP_SETTINGS,
                    filter: IconFilter::PaintGray,
                    title: rw_i18n::addon_msg_or("paint-snap/settings", "Snap Settings"),
                },
                AddonButtonSpec {
                    svg: ICON_SNAP,
                    filter: IconFilter::PaintGray,
                    title: rw_i18n::addon_msg_or("paint-snap/toggle", "Toggle Snapping"),
                },
            ]
        } else {
            [
                AddonButtonSpec {
                    svg: ICON_SNAP,
                    filter: IconFilter::PaintGray,
                    title: rw_i18n::addon_msg_or("paint-snap/toggle", "Toggle Snapping"),
                },
                AddonButtonSpec {
                    svg: ICON_SNAP_SETTINGS,
                    filter: IconFilter::PaintGray,
                    title: rw_i18n::addon_msg_or("paint-snap/settings", "Snap Settings"),
                },
            ]
        };
        // The group hugs the slot's right edge; the slot's trailing 8px is its `.button-group`
        // `margin-left`.
        let group = addon_group_rect(area, rtl);
        let hits = addon_group(
            ui,
            group,
            theme,
            rtl,
            [
                (ordered[0], !rtl && snap.enabled),
                (ordered[1], rtl && snap.enabled),
            ],
        );
        let (toggle_clicked, settings_clicked) = if rtl {
            (hits[1], hits[0])
        } else {
            (hits[0], hits[1])
        };
        if toggle_clicked {
            // ui.js:57-68: turning snapping on seeds both directions so guides appear.
            if !snap.enabled {
                if !snap.page_center
                    && !snap.page_axes
                    && !snap.page_edges
                    && !snap.page_corners
                    && !snap.object_centers
                    && !snap.object_midlines
                    && !snap.object_edges
                    && !snap.object_corners
                {
                    snap.page_center = true;
                }
                if !snap.box_center && !snap.box_corners && !snap.box_edge_mids {
                    snap.box_center = true;
                }
            }
            snap.enabled = !snap.enabled;
        }
        if settings_clicked {
            egui::Popup::toggle_id(ui.ctx(), settings_id);
        }
        // The popup is shown from the state read *before* the click: `addon_popup` builds an
        // `egui::Popup` with `CloseOnClickOutside`, and the click that opened it is outside the
        // popup's rect, so showing it on the same frame closes it again immediately (the popover
        // never appeared — see `verify_paint_addon_row.mjs`). One frame later the click is over
        // and the popup stays open.
        addon_popup(
            ui,
            settings_id,
            popup_anchor(group, rtl),
            open,
            theme,
            true,
            |ui| snap_settings(ui, snap, theme),
        );
        // ui.js:95-98: closing the popover with nothing enabled switches snapping back off.
        let snap_to_any = snap.page_center
            || snap.page_axes
            || snap.page_edges
            || snap.page_corners
            || snap.object_centers
            || snap.object_midlines
            || snap.object_edges
            || snap.object_corners;
        let snap_from_any = snap.box_center || snap.box_corners || snap.box_edge_mids;
        if !egui::Popup::is_id_open(ui.ctx(), settings_id) && (!snap_to_any || !snap_from_any) {
            snap.enabled = false;
        }
    }

    /// Bottom-row controls for `onion-skinning`
    /// (`scratch-gui/src/addons/addons/onion-skinning/userscript.js:582-606`,
    /// `addons/onion-skinning/style.css`).
    pub fn show_onion_controls(
        &mut self,
        ui: &mut Ui,
        area: Rect,
        settings: &SettingsStore,
        theme: &Theme,
        rtl: bool,
    ) {
        if !settings.enabled("onion-skinning") {
            return;
        }
        let onion = self.sync_onion(settings);
        let settings_id = ui.id().with("onion-settings");
        let open = egui::Popup::is_id_open(ui.ctx(), settings_id);
        // userscript.js:585-594 appends the toggle then the settings button.
        let toggle = AddonButtonSpec {
            svg: ICON_ONION_TOGGLE,
            filter: IconFilter::White,
            title: rw_i18n::addon_msg_or("onion-skinning/toggle", "Toggle Onion Skinning"),
        };
        let setup = AddonButtonSpec {
            svg: ICON_ONION_SETTINGS,
            filter: IconFilter::Black,
            title: rw_i18n::addon_msg_or("onion-skinning/settings", "Onion Skinning Settings"),
        };
        // The group hugs the slot's right edge; the slot's trailing 8px is its `.button-group`
        // `margin-left`.
        let group = addon_group_rect(area, rtl);
        let hits = if rtl {
            addon_group(
                ui,
                group,
                theme,
                rtl,
                [(setup, false), (toggle, onion.show)],
            )
        } else {
            addon_group(
                ui,
                group,
                theme,
                rtl,
                [(toggle, onion.show), (setup, false)],
            )
        };
        let (toggle_clicked, settings_clicked) = if rtl {
            (hits[1], hits[0])
        } else {
            (hits[0], hits[1])
        };
        if toggle_clicked {
            // userscript.js:518-537 (setEnabled): seed counts and opacity when turning on.
            onion.show = !onion.show;
            if onion.show {
                if onion.previous == 0 && onion.next == 0 {
                    onion.previous = 1;
                }
                if onion.opacity == 0.0 {
                    onion.opacity = 25.0;
                }
            }
        }
        if settings_clicked {
            egui::Popup::toggle_id(ui.ctx(), settings_id);
        }
        // Same one-frame deferral as `show_snap_controls`: showing the popup on the click frame
        // makes `CloseOnClickOutside` treat the opening click as an outside click.
        addon_popup(
            ui,
            settings_id,
            popup_anchor(group, rtl),
            open,
            theme,
            false,
            |ui| {
                onion_settings(ui, onion, theme);
                // userscript.js:543-557 (settingsChanged): zero counts or opacity disable it.
                onion.show &= (onion.previous != 0 || onion.next != 0) && onion.opacity != 0.0;
            },
        );
    }

    pub fn onion_layers(
        &mut self,
        settings: &SettingsStore,
        index: usize,
        total: usize,
    ) -> Vec<OnionLayer> {
        if !settings.enabled("onion-skinning") || index >= total {
            return Vec::new();
        }
        let onion = self.sync_onion(settings);
        if !onion.show {
            return Vec::new();
        }
        let start = index.saturating_sub(onion.previous);
        let end = index.saturating_add(onion.next).min(total - 1);
        (start..=end)
            .filter(|&costume| costume != index)
            .filter_map(|costume| {
                let distance = costume.abs_diff(index) - 1;
                let opacity = (onion.opacity - distance as f32 * onion.step) / 100.0;
                if opacity <= 0.0 {
                    return None;
                }
                let tint = onion
                    .tint
                    .then(|| {
                        let key = if costume < index {
                            "beforeTint"
                        } else {
                            "afterTint"
                        };
                        settings.color_setting("onion-skinning", key)
                    })
                    .flatten();
                Some(OnionLayer {
                    costume,
                    opacity,
                    behind: onion.behind,
                    tint,
                })
            })
            .collect()
    }
}

// ---------------------------------------------------------------------------
// Shared bottom-row widgets
// ---------------------------------------------------------------------------

/// Which `filter` the addon CSS leaves on an icon when its button is *not* enabled.
///
/// All three are scratch-paint `css/filters.css:1-3` variables, which the paint editor overrides
/// per theme (`reference/scratch-gui/src/lib/themes/gui/light.js:84-95`,
/// `lib/themes/gui/dark.js:42-46`):
/// * `$filter-icon-gray` → `--paint-filter-icon-gray`, `none` in Light and `brightness(1.7)` in
///   Dark. The addons append this class to their own images
///   (`addons/paint-snap/ui.js:307-319`, `addons/onion-skinning/userscript.js:799-811`).
/// * `$filter-icon-white` (`onion-skinning/style.css:7-9`): `none` in Light,
///   `brightness(0) invert(100%)` in Dark.
/// * `$filter-icon-black` (`onion-skinning/style.css:10-12`): `none` in Light, `invert(100%)` in
///   Dark.
#[derive(Clone, Copy)]
enum IconFilter {
    PaintGray,
    White,
    Black,
}

#[derive(Clone, Copy)]
struct AddonButtonSpec {
    svg: &'static [u8],
    filter: IconFilter,
    title: &'static str,
}

fn addon_group_rect(slot: Rect, rtl: bool) -> Rect {
    let left = if rtl {
        slot.left()
    } else {
        slot.right() - ADDON_GROUP_WIDTH
    };
    Rect::from_min_size(
        pos2(left, slot.top()),
        vec2(ADDON_GROUP_WIDTH, ADDON_GROUP_HEIGHT),
    )
}

/// The addon groups are appended to `.sa-paintEditorZoomControls-wrapper`, a
/// `flex-direction: row-reverse` row (`addons/api.js:378-390`), each with
/// `margin: 0 0 0 $space` from `.button-group` (scratch-paint
/// components/button-group/button-group.css:5-6) and `order` 2 for paint-snap / 1 for
/// onion-skinning (`addons/paint-snap/ui.js:299-303`, `addons/onion-skinning/userscript.js:790-794`).
///
/// In that row-reverse container `order` 2 is laid out first, i.e. leftmost, then `order` 1:
/// measured live at 1280×720 the zoom InputGroup is 146.75px wide at x=614.25, `onion-skinning`
/// is 65.375px at x=548.875, and `paint-snap` is 65.375px at x=475.5.
///
/// Paint one addon `.button-group` and report which of its two buttons were clicked.
///
/// The markup is paint-snap / onion-skinning's copy of the paint editor's zoom-button group
/// (`addons/paint-snap/ui.js:305-319`, `addons/onion-skinning/userscript.js:797-811`), so the
/// geometry is scratch-paint components/paint-editor/paint-editor.css:51-86:
/// `padding: .35rem`, `border: 1px solid $ui-pane-border`, `border-radius: 0` with 4px on the
/// group's outer corners only, `border-left: none` on later buttons, and a 1.25rem icon.
fn addon_group(
    ui: &Ui,
    rect: Rect,
    theme: &Theme,
    rtl: bool,
    buttons: [(AddonButtonSpec, bool); 2],
) -> [bool; 2] {
    let mut hit = [false; 2];
    let rects = group_buttons(rect, [ADDON_BUTTON_ICON; 2], rtl);
    for (index, (button, (spec, enabled))) in rects.into_iter().zip(buttons).enumerate() {
        hit[index] = addon_button(ui, button, spec, enabled, theme, index, rtl);
    }
    hit
}

/// One `.button-group-button` with its 20px `.button-group-button-icon`.
fn addon_button(
    ui: &Ui,
    rect: Rect,
    spec: AddonButtonSpec,
    enabled: bool,
    theme: &Theme,
    index: usize,
    rtl: bool,
) -> bool {
    let id = ui
        .id()
        .with(("addon-button", spec.svg.len(), rect.left().to_bits()));
    let response = ui
        .interact(rect, id, Sense::click())
        .on_hover_cursor(CursorIcon::PointingHand)
        .on_hover_text(spec.title);
    // addons/paint-snap/userstyle.css:7-12 & addons/onion-skinning/style.css:15-20: an enabled
    // button is filled with `$looks-secondary` and its icon is forced to white.
    let fill = if enabled {
        theme.looks_secondary
    } else if response.is_pointer_button_down_on() {
        theme.looks_transparent // scratch-paint components/button/button.css:8-10
    } else {
        Color32::TRANSPARENT
    };
    paint_group_button(ui, rect, theme, fill, index, 2, rtl);
    // paint-editor.css:53-56 (padding .35rem) and :104-106 (1.25rem icon). Only the first button
    // of a group has a left border to offset (`border-left: none` on later ones).
    paint_addon_icon(
        ui,
        Rect::from_min_size(
            pos2(
                button_content_left(rect, index, rtl),
                rect.center().y - ADDON_BUTTON_ICON / 2.0,
            ),
            Vec2::splat(ADDON_BUTTON_ICON),
        ),
        spec.svg,
        spec.filter,
        enabled,
        theme,
    );
    response.clicked()
}

/// The 1px `$ui-pane-border` outline of one `.button-group-button`: `border-radius: 0` with 4px
/// only on the group's outer corners and no leading border on later buttons
/// (scratch-paint components/paint-editor/paint-editor.css:51-86). Dropping the shared inner side
/// leaves exactly one 1px divider between adjacent buttons instead of two.
fn paint_group_button(
    ui: &Ui,
    rect: Rect,
    theme: &Theme,
    fill: Color32,
    index: usize,
    count: usize,
    rtl: bool,
) {
    let first = index == 0;
    let last = index + 1 == count;
    let radius = CornerRadius {
        nw: if first { ADDON_BUTTON_RADIUS } else { 0 },
        sw: if first { ADDON_BUTTON_RADIUS } else { 0 },
        ne: if last { ADDON_BUTTON_RADIUS } else { 0 },
        se: if last { ADDON_BUTTON_RADIUS } else { 0 },
    };
    let rect = rect.round_to_pixels(ui.pixels_per_point());
    ui.painter().rect_filled(rect, radius, fill);
    // Move the omitted border outside the clip so the horizontal edges reach the divider.
    let mut outline = rect;
    if rtl && !last {
        outline.max.x += BUTTON_BORDER;
    } else if !rtl && !first {
        outline.min.x -= BUTTON_BORDER;
    }
    ui.painter().with_clip_rect(rect).rect_stroke(
        outline,
        radius,
        Stroke::new(BUTTON_BORDER, theme.paint_ui_pane_border),
        StrokeKind::Inside,
    );
}

fn button_widths<const N: usize>(contents: [f32; N], rtl: bool) -> [f32; N] {
    let mut widths = contents.map(|width| width + 2.0 * ADDON_BUTTON_PAD + BUTTON_BORDER);
    widths[if rtl { N - 1 } else { 0 }] += BUTTON_BORDER;
    widths
}

fn button_content_left(rect: Rect, index: usize, rtl: bool) -> f32 {
    // In RTL every button has a left border (paint-editor.css:62-64).
    rect.left()
        + ADDON_BUTTON_PAD
        + if rtl || index == 0 {
            BUTTON_BORDER
        } else {
            0.0
        }
}

/// Paint an addon icon through the filters its own CSS applies.
fn paint_addon_icon(
    ui: &Ui,
    rect: Rect,
    svg: &'static [u8],
    filter: IconFilter,
    enabled: bool,
    theme: &Theme,
) {
    let source = String::from_utf8_lossy(svg);
    let dark = theme.mode == rw_theme::Mode::Dark;
    let key = match (enabled, filter) {
        // `[data-enabled="true"] .…-image { filter: brightness(0) invert(1) }`
        // (paint-snap/userstyle.css:7-9, onion-skinning/style.css:15-17).
        (true, _) => "w",
        (false, IconFilter::White) if dark => "w",
        (false, IconFilter::Black) if dark => "i",
        (false, IconFilter::PaintGray) if dark => "g",
        _ => "l",
    };
    let replaced = match key {
        "w" => recolor_hex(&source, |_, _, _| [255, 255, 255]),
        // `$filter-icon-black: invert(100%)` (lib/themes/gui/dark.js:42).
        "i" => recolor_hex(&source, |r, g, b| {
            let [r, g, b, _] = theme
                .apply_filter_icon_black(Color32::from_rgb(r, g, b))
                .to_srgba_unmultiplied();
            [r, g, b]
        }),
        // `$filter-icon-white: brightness(0) invert(100%)` (lib/themes/gui/dark.js:44).
        "g" => recolor_hex(&source, |r, g, b| {
            let [r, g, b, _] = theme
                .apply_paint_filter_icon_gray(Color32::from_rgb(r, g, b))
                .to_srgba_unmultiplied();
            [r, g, b]
        }),
        _ => source.into_owned(),
    };
    // The URI has to end in `.svg`: `egui_extras`' `SvgLoader` claims a URI by extension
    // (`egui_extras-0.37.0/src/loaders/svg_loader.rs` `is_supported` -> `has_extension(uri,
    // "svg")`), and every other `bytes://` icon URI in the workspace ends in `.svg`
    // (`rw-paint/src/toolbar.rs`, `rw-gui/src/menu_bar/browser_icon.rs`). Without it the icons
    // fell through to `egui::Image`'s ⚠️ error glyph (paint-addon row, run 46314072810).
    egui::Image::from_bytes(
        format!("bytes://addon-paint/{key}/{}.svg", svg.len()),
        replaced.into_bytes(),
    )
    .show_loading_spinner(false)
    .paint_at(ui, rect);
}

/// Rewrite every `#rgb` / `#rrggbb` colour in an SVG through `map`, mirroring how a CSS `filter`
/// transforms the icon's painted pixels.
fn recolor_hex(source: &str, map: impl Fn(u8, u8, u8) -> [u8; 3]) -> String {
    let mut out = String::with_capacity(source.len());
    let mut rest = source;
    while let Some(hash) = rest.find('#') {
        out.push_str(&rest[..hash]);
        let digits: String = rest[hash + 1..]
            .chars()
            .take_while(char::is_ascii_hexdigit)
            .collect();
        if digits.len() == 3 || digits.len() == 6 {
            let expanded: String = if digits.len() == 3 {
                digits.chars().flat_map(|c| [c, c]).collect()
            } else {
                digits.clone()
            };
            let channel =
                |i: usize| u8::from_str_radix(&expanded[i * 2..i * 2 + 2], 16).unwrap_or_default();
            let [r, g, b] = map(channel(0), channel(1), channel(2));
            out.push_str(&format!("#{r:02X}{g:02X}{b:02X}"));
            rest = &rest[hash + 1 + digits.len()..];
        } else {
            out.push('#');
            rest = &rest[hash + 1..];
        }
    }
    out.push_str(rest);
    out
}

/// The popover box: `padding: 4px; border-radius: 4px; border: 1px solid $ui-black-transparent;
/// box-shadow: 0 0 8px 1px rgba(0, 0, 0, 0.3); background: $ui-modal-background;
/// color: $ui-text-primary; gap: 0.25em; display: flex; flex-direction: column`
/// (scratch-gui addons/paint-snap/userstyle.css:28-48, addons/onion-skinning/style.css:29-56).
fn popup_frame(theme: &Theme, shadow: bool) -> egui::Frame {
    let frame = egui::Frame::new()
        .inner_margin(POPUP_PAD as i8)
        .corner_radius(CornerRadius::same(POPUP_RADIUS))
        .fill(theme.ui_modal_background)
        .stroke(Stroke::new(POPUP_BORDER, theme.ui_black_transparent));
    if shadow {
        // Only paint-snap declares box-shadow (paint-snap/userstyle.css:35).
        frame.shadow(egui::Shadow {
            offset: [0, 0],
            blur: POPUP_SHADOW_BLUR,
            spread: POPUP_SHADOW_SPREAD,
            color: Color32::from_black_alpha((0.3_f32 * 255.0).round() as u8),
        })
    } else {
        frame
    }
}

/// The absolute wrapper starts midway across the group and centers its contents
/// (paint-snap/userstyle.css:19-26, onion-skinning/style.css:26-33).
fn popup_anchor(group: Rect, rtl: bool) -> Rect {
    let x = group.center().x + if rtl { -POPUP_WRAPPER } else { POPUP_WRAPPER } / 2.0;
    Rect::from_center_size(
        pos2(x, group.top() + POPUP_WRAPPER / 2.0),
        Vec2::splat(POPUP_WRAPPER),
    )
}

/// The popup's bottom edge is 22px above the wrapper's top
/// (paint-snap/userstyle.css:49-54, onion-skinning/style.css:56-60).
fn addon_popup(
    ui: &Ui,
    id: Id,
    anchor: Rect,
    open: bool,
    theme: &Theme,
    shadow: bool,
    content: impl FnOnce(&mut Ui),
) {
    if !open {
        return;
    }
    // `egui::Popup` with `OpenKind::Open` does not re-arm its `Memory` entry each frame
    // (`containers/popup.rs` only calls `keep_popup_open` on the memory-driven path), and
    // `Memory::end_pass` drops an entry whose `open_this_frame` is false — so the popover was
    // painted for exactly one frame and the paint-addon popover checks measured a 0.00% change a
    // second after the click. Re-opening the id every frame we show it keeps the entry alive;
    // `CloseOnClickOutside` still closes it (that removes the entry, `open` turns false and this
    // stops re-arming it).
    egui::Popup::open_id(ui.ctx(), id);
    let shown = egui::Popup::new(id, ui.ctx().clone(), anchor, ui.layer_id())
        .align(RectAlign::TOP)
        .align_alternatives(&[])
        .frame(popup_frame(theme, shadow))
        .gap(POPUP_LIFT)
        .close_behavior(egui::PopupCloseBehavior::CloseOnClickOutside)
        .show(|ui| {
            // `display: flex; flex-direction: column; gap: 0.25em` (userstyle.css:45-47).
            ui.spacing_mut().item_spacing = vec2(0.0, POPUP_GAP);
            content(ui);
        });
    if let Some(shown) = shown {
        // The tip hangs below the popover's bottom edge, so paint it on the popup's own layer.
        let painter = ui
            .ctx()
            .layer_painter(egui::LayerId::new(egui::Order::Tooltip, id.with("tip")));
        paint_popup_tip(&painter, shown.response.rect, theme);
    }
}

/// The `0,0 7,7 14,0` polygon from paint-snap/ui.js:46-54 and onion-skinning/userscript.js:753-761,
/// centered below the box, filled with `$ui-modal-background` and stroked with
/// `$ui-black-transparent` (userstyle.css:83-92, style.css:90-99).
fn paint_popup_tip(painter: &egui::Painter, popup: Rect, theme: &Theme) {
    let top = popup.bottom() - POPUP_BORDER;
    let left = popup.center().x - POPUP_TIP_W / 2.0;
    painter.add(egui::Shape::convex_polygon(
        vec![
            pos2(left, top),
            pos2(left + POPUP_TIP_W / 2.0, top + POPUP_TIP_H),
            pos2(left + POPUP_TIP_W, top),
        ],
        theme.ui_modal_background,
        Stroke::new(POPUP_BORDER, theme.ui_black_transparent),
    ));
}

/// The first inline-flex button supplies the group's baseline. The inherited font's x-height
/// positions a `vertical-align: middle` image (scratch-paint paint-editor.css:104-108).
fn icon_middle(ui: &Ui) -> f32 {
    #[cfg(target_arch = "wasm32")]
    if let Some(ink) = text::measure_ink("x", ADDON_STYLE) {
        return ink.ink_ascent as f32 / 2.0;
    }
    let line = text::layout(ui.ctx(), "x", ADDON_STYLE, Overflow::Visible);
    line.baseline - line.size.y / 2.0
}

#[derive(Clone, Copy)]
struct ControlSize {
    size: Vec2,
    baseline: f32,
}

fn icon_control_size(ui: &Ui, width: f32, icon: f32, middle: f32) -> ControlSize {
    let line = text::layout(ui.ctx(), "x", ADDON_STYLE, Overflow::Visible);
    let ascent = line.baseline.max(icon / 2.0 + middle);
    let descent = (line.size.y - line.baseline).max(icon / 2.0 - middle);
    let inset = ADDON_BUTTON_PAD + BUTTON_BORDER;
    ControlSize {
        size: vec2(width, ascent + descent + 2.0 * inset),
        baseline: inset + ascent,
    }
}

/// The label and group share a baseline and sit at the end of the flex row
/// (paint-snap/userstyle.css:56-60, onion-skinning/style.css:62-67).
fn settings_line(
    ui: &mut Ui,
    label: &str,
    theme: &Theme,
    width: f32,
    group: ControlSize,
    gap: f32,
    control: impl FnOnce(&mut Ui, Rect),
) {
    let layout = text::layout(ui.ctx(), label, ADDON_STYLE, Overflow::Visible);
    let baseline = group.baseline.max(layout.baseline);
    let descent = (group.size.y - group.baseline).max(layout.size.y - layout.baseline);
    let (rect, _) = ui.allocate_exact_size(vec2(width, baseline + descent), Sense::hover());
    let rtl = rw_i18n::is_rtl();
    let group_x = if rtl {
        rect.left()
    } else {
        rect.right() - group.size.x
    };
    let label_x = if rtl {
        group_x + group.size.x + gap
    } else {
        group_x - gap - layout.size.x
    };
    layout.paint(
        ui.painter(),
        pos2(label_x, rect.top() + baseline - layout.baseline),
        theme.text_primary,
    );
    control(
        ui,
        Rect::from_min_size(
            pos2(group_x, rect.top() + baseline - group.baseline),
            group.size,
        ),
    );
}

/// `.sa-…-settings-section-title { font-size: 1.2em; font-weight: 500; align-self: flex-start;
/// margin-left: 4px }` (paint-snap userstyle.css:109-114); 1.2 × 13.6px = 16.32px.
fn section_title(ui: &mut Ui, title: &str, theme: &Theme, width: f32) {
    let layout = text::layout(ui.ctx(), title, POPUP_TITLE_STYLE, Overflow::Visible);
    let (rect, _) = ui.allocate_exact_size(vec2(width, layout.size.y), Sense::hover());
    let x = if rw_i18n::is_rtl() {
        rect.right() - layout.size.x
    } else {
        rect.left() + POPUP_TITLE_MARGIN
    };
    layout.paint(ui.painter(), pos2(x, rect.top()), theme.text_primary);
}

/// `.sa-…-settings-separator { flex-grow: 1; border-bottom: 1px solid currentColor; margin: 4px;
/// opacity: 0.25 }` (paint-snap userstyle.css:94-99).
fn settings_separator(ui: &mut Ui, theme: &Theme, width: f32) {
    let (rect, _) = ui.allocate_exact_size(
        vec2(width, 2.0 * POPUP_SEP_MARGIN + POPUP_SEP_BORDER),
        Sense::hover(),
    );
    let y = rect.top() + POPUP_SEP_MARGIN + POPUP_SEP_BORDER / 2.0;
    ui.painter().line_segment(
        [
            pos2(rect.left() + POPUP_SEP_MARGIN, y),
            pos2(rect.right() - POPUP_SEP_MARGIN, y),
        ],
        Stroke::new(
            POPUP_SEP_BORDER,
            theme.text_primary.gamma_multiply(POPUP_SEP_ALPHA),
        ),
    );
}

/// Split an inline flex group into adjacent border boxes (scratch-paint paint-editor.css:51-86).
fn group_buttons<const N: usize>(rect: Rect, contents: [f32; N], rtl: bool) -> [Rect; N] {
    let mut x = rect.left();
    button_widths(contents, rtl).map(|width| {
        let button = Rect::from_min_size(pos2(x, rect.top()), vec2(width, rect.height()));
        x += width;
        button
    })
}

/// The `On` / `Off` pair of a `paint-snap` settings row (`addons/paint-snap/ui.js:102-133`).
/// Returns `true` when either half was clicked.
fn on_off_pair(ui: &Ui, rect: Rect, icon_y: f32, on: bool, theme: &Theme) -> bool {
    // `icon1.dataset.shrink = icon2.dataset.shrink = true` (ui.js:111) → `1em` icons.
    let rtl = rw_i18n::is_rtl();
    let buttons = group_buttons(rect, [TOGGLE_ICON; 2], rtl);
    let mut clicked = false;
    for (index, button) in buttons.into_iter().enumerate() {
        let enabled = (index == 1) != rtl;
        let title = if enabled {
            rw_i18n::addon_msg_or("paint-snap/on", "On")
        } else {
            rw_i18n::addon_msg_or("paint-snap/off", "Off")
        };
        let id = ui.id().with(("addon-onoff", rect.top().to_bits(), index));
        let response = ui
            .interact(button, id, Sense::click())
            .on_hover_cursor(CursorIcon::PointingHand)
            .on_hover_text(title);
        let active = on == enabled;
        let fill = if active {
            theme.looks_secondary
        } else {
            Color32::TRANSPARENT
        };
        paint_group_button(ui, button, theme, fill, index, 2, rtl);
        paint_addon_icon(
            ui,
            Rect::from_min_size(
                pos2(
                    button_content_left(button, index, rtl),
                    rect.top() + icon_y - TOGGLE_ICON / 2.0,
                ),
                Vec2::splat(TOGGLE_ICON),
            ),
            if enabled { ICON_ON } else { ICON_OFF },
            IconFilter::PaintGray,
            active,
            theme,
        );
        clicked |= response.clicked();
    }
    clicked
}

/// `−  <value>  +` from `createNumberInput` (`addons/paint-snap/ui.js:134-179`,
/// `addons/onion-skinning/userscript.js:617-690`). Returns `true` when the value changed.
fn number_input(
    ui: &mut Ui,
    rect: Rect,
    value: &mut f64,
    min: f64,
    max: f64,
    theme: &Theme,
) -> bool {
    let rtl = rw_i18n::is_rtl();
    let buttons = group_buttons(
        rect,
        [ADDON_BUTTON_ICON, NUMBER_BUTTON_CONTENT, ADDON_BUTTON_ICON],
        rtl,
    );
    let mut changed = false;
    for (index, button) in buttons.into_iter().enumerate() {
        if index == 1 {
            paint_group_button(ui, button, theme, Color32::TRANSPARENT, index, 3, rtl);
            // The input covers the whole value button (`userstyle.css:62-75`): absolute, full
            // size, centered text, no border and no background.
            let id = ui.id().with(("addon-number", rect.top().to_bits()));
            let mut draft = ui
                .ctx()
                .data(|data| data.get_temp::<String>(id))
                .filter(|_| ui.memory(|memory| memory.has_focus(id)))
                .unwrap_or_else(|| format_number(*value));
            let mut child = ui.new_child(egui::UiBuilder::new().max_rect(button));
            let response = child.add(
                rw_theme::TextInput::unframed(&mut draft, button, ADDON_STYLE, theme.text_primary)
                    .centered(true)
                    .id(id),
            );
            if response.has_focus() {
                ui.ctx()
                    .data_mut(|data| data.insert_temp(id, draft.clone()));
            }
            if response.changed()
                && let Ok(next) = draft.trim().parse::<f64>()
                && next.is_finite()
            {
                *value = next.clamp(min, max);
                changed = true;
            }
            continue;
        }
        let id = ui.id().with(("addon-step", rect.top().to_bits(), index));
        let response = ui
            .interact(button, id, Sense::click())
            .on_hover_cursor(CursorIcon::PointingHand);
        let fill = if response.is_pointer_button_down_on() {
            theme.looks_transparent // scratch-paint components/button/button.css:8-10
        } else {
            Color32::TRANSPARENT
        };
        paint_group_button(ui, button, theme, fill, index, 3, rtl);
        let decrement = (index == 0) != rtl;
        paint_addon_icon(
            ui,
            Rect::from_min_size(
                pos2(
                    button_content_left(button, index, rtl),
                    button.center().y - ADDON_BUTTON_ICON / 2.0,
                ),
                Vec2::splat(ADDON_BUTTON_ICON),
            ),
            if decrement {
                ICON_DECREMENT
            } else {
                ICON_INCREMENT
            },
            IconFilter::PaintGray,
            false,
            theme,
        );
        if response.clicked() {
            *value = if decrement {
                (*value - 1.0).max(min)
            } else {
                (*value + 1.0).min(max)
            };
            changed = true;
        }
    }
    changed
}

/// A `.button-group` of text buttons, used by onion-skinning's Mode / Layering rows
/// (`addons/onion-skinning/userscript.js:699-750`). Returns the index of the clicked option.
fn text_pair(
    ui: &mut Ui,
    rect: Rect,
    mut options: [&str; 2],
    selected: usize,
    baseline: f32,
    theme: &Theme,
) -> Option<usize> {
    let rtl = rw_i18n::is_rtl();
    if rtl {
        options.reverse();
    }
    let widths = options.map(|label| text::measure_width(ui.ctx(), label, ADDON_STYLE));
    let buttons = group_buttons(rect, widths, rtl);
    let mut clicked = None;
    for (index, button) in buttons.into_iter().enumerate() {
        let choice = if rtl { 1 - index } else { index };
        let id = ui.id().with(("addon-text", rect.top().to_bits(), index));
        let response = ui
            .interact(button, id, Sense::click())
            .on_hover_cursor(CursorIcon::PointingHand);
        let active = choice == selected;
        let fill = if active {
            theme.looks_secondary
        } else {
            Color32::TRANSPARENT
        };
        paint_group_button(ui, button, theme, fill, index, 2, rtl);
        text::paint_baseline(
            ui.painter(),
            pos2(
                button_content_left(button, index, rtl),
                rect.top() + baseline,
            ),
            options[index],
            ADDON_STYLE,
            if active {
                Color32::WHITE // onion-skinning/style.css:16-18
            } else {
                theme.text_primary
            },
        );
        if response.clicked() {
            clicked = Some(choice);
        }
    }
    clicked
}

fn text_control_size(ui: &Ui, options: [&str; 2]) -> ControlSize {
    let [first, second] =
        options.map(|label| text::layout(ui.ctx(), label, ADDON_STYLE, Overflow::Visible));
    let inset = ADDON_BUTTON_PAD + BUTTON_BORDER;
    ControlSize {
        size: vec2(
            button_widths([first.size.x, second.size.x], false)
                .into_iter()
                .sum(),
            first.size.y.max(second.size.y) + 2.0 * inset,
        ),
        baseline: inset + first.baseline,
    }
}

fn format_number(value: f64) -> String {
    if value.fract() == 0.0 {
        format!("{value:.0}")
    } else {
        format!("{value}")
    }
}

/// `threshold` row, then `snapToSection` and `snapFromSection`
/// (`scratch-gui/src/addons/addons/paint-snap/ui.js:220-281`).
fn snap_settings(ui: &mut Ui, snap: &mut PaintSnapState, theme: &Theme) {
    use rw_i18n::addon_msg_or as msg;

    let threshold_label = msg("paint-snap/threshold", "Snapping distance");
    let to_title = msg("paint-snap/snapTo", "Snap to:");
    let from_title = msg("paint-snap/snapFrom", "Snap from:");
    let mut snap_to = [
        (
            msg("paint-snap/pageCenter", "Center of the page"),
            &mut snap.page_center,
        ),
        (
            msg("paint-snap/pageAxes", "Page x and y axes"),
            &mut snap.page_axes,
        ),
        (
            msg("paint-snap/pageEdges", "Edges of the page"),
            &mut snap.page_edges,
        ),
        (
            msg("paint-snap/pageCorners", "Corners of the page"),
            &mut snap.page_corners,
        ),
        (
            msg("paint-snap/objectCenters", "Centers of objects"),
            &mut snap.object_centers,
        ),
        (
            msg("paint-snap/objectMidlines", "Midlines of objects"),
            &mut snap.object_midlines,
        ),
        (
            msg("paint-snap/objectEdges", "Edges of objects"),
            &mut snap.object_edges,
        ),
        (
            msg("paint-snap/objectCorners", "Corners of objects"),
            &mut snap.object_corners,
        ),
    ];
    let mut snap_from = [
        (
            msg("paint-snap/boxCenter", "Center of selection"),
            &mut snap.box_center,
        ),
        (
            msg("paint-snap/boxCorners", "Corners of selection"),
            &mut snap.box_corners,
        ),
        (
            msg("paint-snap/boxEdgeMids", "Selection edge midpoints"),
            &mut snap.box_edge_mids,
        ),
    ];

    // Each flex row contributes its own label, group margin, and control width
    // (paint-snap/userstyle.css:43-60, scratch-paint button-group/button-group.css:3-9).
    let label_width = |label: &str| text::measure_width(ui.ctx(), label, ADDON_STYLE);
    let threshold_width = label_width(threshold_label) + ADDON_GROUP_GAP + NUMBER_GROUP_WIDTH;
    let toggle_widths = snap_to
        .iter()
        .chain(&snap_from)
        .map(|(label, _)| label_width(label) + ADDON_GROUP_GAP + TOGGLE_GROUP_WIDTH);
    let titles = [to_title, from_title]
        .map(|title| text::measure_width(ui.ctx(), title, POPUP_TITLE_STYLE) + POPUP_TITLE_MARGIN);
    let width = toggle_widths
        .chain(titles)
        .fold(POPUP_WRAPPER.max(threshold_width), f32::max);

    let middle = icon_middle(ui);
    let number = icon_control_size(ui, NUMBER_GROUP_WIDTH, ADDON_BUTTON_ICON, middle);
    let toggle = icon_control_size(ui, TOGGLE_GROUP_WIDTH, TOGGLE_ICON, middle);
    settings_line(
        ui,
        threshold_label,
        theme,
        width,
        number,
        ADDON_GROUP_GAP,
        |ui, rect| {
            number_input(ui, rect, &mut snap.threshold, 4.0, 100.0, theme);
        },
    );
    for (title, rows) in [
        (to_title, snap_to.as_mut_slice()),
        (from_title, snap_from.as_mut_slice()),
    ] {
        settings_separator(ui, theme, width);
        section_title(ui, title, theme, width);
        for (label, flag) in rows {
            settings_line(
                ui,
                label,
                theme,
                width,
                toggle,
                ADDON_GROUP_GAP,
                |ui, rect| {
                    if on_off_pair(ui, rect, toggle.baseline - middle, **flag, theme) {
                        **flag = !**flag;
                    }
                },
            );
        }
    }
}

/// `addons/onion-skinning/userscript.js:617-750`: four number rows, then Mode and Layering.
fn onion_settings(ui: &mut Ui, onion: &mut OnionSettings, theme: &Theme) {
    use rw_i18n::addon_msg_or as msg;

    let mut values = [
        onion.previous as f64,
        onion.next as f64,
        f64::from(onion.opacity),
        f64::from(onion.step),
    ];
    let numbers = [
        msg("onion-skinning/previous", "Previous costumes"),
        msg("onion-skinning/next", "Next costumes"),
        msg("onion-skinning/opacity", "Opacity (%)"),
        msg("onion-skinning/opacityStep", "Opacity step (%)"),
    ];
    let choices = [
        (
            msg("onion-skinning/mode", "Mode"),
            [
                msg("onion-skinning/merge", "Merge"),
                msg("onion-skinning/tint", "Tint"),
            ],
            &mut onion.tint,
        ),
        (
            msg("onion-skinning/layering", "Layering"),
            [
                msg("onion-skinning/front", "Front"),
                msg("onion-skinning/behind", "Behind"),
            ],
            &mut onion.behind,
        ),
    ]
    .map(|(label, options, second)| (label, options, second, text_control_size(ui, options)));
    let gap = ADDON_GROUP_GAP + POPUP_GAP; // onion-skinning/style.css:62-67
    let row_width = |label: &str, control_width: f32| {
        text::measure_width(ui.ctx(), label, ADDON_STYLE) + gap + control_width
    };
    let width = numbers
        .iter()
        .map(|label| row_width(label, NUMBER_GROUP_WIDTH))
        .chain(
            choices
                .iter()
                .map(|(label, _, _, control)| row_width(label, control.size.x)),
        )
        .fold(POPUP_WRAPPER, f32::max);

    let number = icon_control_size(ui, NUMBER_GROUP_WIDTH, ADDON_BUTTON_ICON, icon_middle(ui));
    for (label, value) in numbers.into_iter().zip(&mut values) {
        settings_line(ui, label, theme, width, number, gap, |ui, rect| {
            number_input(ui, rect, value, 0.0, 100.0, theme);
        });
    }
    onion.previous = values[0].round().max(0.0) as usize;
    onion.next = values[1].round().max(0.0) as usize;
    onion.opacity = values[2].clamp(0.0, 100.0) as f32;
    onion.step = values[3].clamp(0.0, 100.0) as f32;
    for (label, options, second, size) in choices {
        settings_line(ui, label, theme, width, size, gap, |ui, rect| {
            if let Some(choice) = text_pair(
                ui,
                rect,
                options,
                usize::from(*second),
                size.baseline,
                theme,
            ) {
                *second = choice == 1;
            }
        });
    }
}

/// Compute `paint-snap` movement adjustment & visual guides for dragging `moving` (`[x0,y0,x1,y1]`).
pub fn compute_snap_move(
    state: &PaintSnapState,
    moving: [f64; 4],
    board: [f64; 4],
    siblings: &[[f64; 4]],
    zoom: f64,
) -> ([f64; 2], Vec<SnapGuide>) {
    let thresh = state.threshold / zoom.max(0.05);
    let mut from_pts: Vec<[f64; 2]> = Vec::new();
    let [mx0, my0, mx1, my1] = moving;
    let mcx = (mx0 + mx1) * 0.5;
    let mcy = (my0 + my1) * 0.5;
    if state.box_center {
        from_pts.push([mcx, mcy]);
    }
    if state.box_corners {
        from_pts.extend([[mx0, my0], [mx1, my0], [mx0, my1], [mx1, my1]]);
    }
    if state.box_edge_mids {
        from_pts.extend([[mcx, my0], [mcx, my1], [mx0, mcy], [mx1, mcy]]);
    }
    if from_pts.is_empty() {
        return ([0.0, 0.0], Vec::new());
    }

    let [bx0, by0, bx1, by1] = board;
    let bcx = (bx0 + bx1) * 0.5;
    let bcy = (by0 + by1) * 0.5;

    let mut point_targets: Vec<[f64; 2]> = Vec::new();
    let mut x_targets: Vec<f64> = Vec::new();
    let mut y_targets: Vec<f64> = Vec::new();

    if state.page_center {
        point_targets.push([bcx, bcy]);
    }
    if state.page_corners {
        point_targets.extend([[bx0, by0], [bx1, by0], [bx0, by1], [bx1, by1]]);
    }
    if state.page_axes {
        x_targets.push(bcx);
        y_targets.push(bcy);
    }
    if state.page_edges {
        x_targets.extend([bx0, bx1]);
        y_targets.extend([by0, by1]);
    }
    for &[sx0, sy0, sx1, sy1] in siblings {
        let scx = (sx0 + sx1) * 0.5;
        let scy = (sy0 + sy1) * 0.5;
        if state.object_centers {
            point_targets.push([scx, scy]);
        }
        if state.object_corners {
            point_targets.extend([[sx0, sy0], [sx1, sy0], [sx0, sy1], [sx1, sy1]]);
        }
        if state.object_midlines {
            x_targets.push(scx);
            y_targets.push(scy);
        }
        if state.object_edges {
            x_targets.extend([sx0, sx1]);
            y_targets.extend([sy0, sy1]);
        }
    }

    // Priority 1: point targets
    let mut best_pt: Option<(f64, [f64; 2], [f64; 2])> = None;
    for &f in &from_pts {
        for &t in &point_targets {
            let d = (t[0] - f[0]).hypot(t[1] - f[1]);
            if d <= thresh && best_pt.is_none_or(|(bd, _, _)| d < bd) {
                best_pt = Some((d, [t[0] - f[0], t[1] - f[1]], t));
            }
        }
    }
    if let Some((_, delta, target)) = best_pt {
        return (
            delta,
            vec![SnapGuide::Point {
                x: target[0],
                y: target[1],
                color: state.guide_color,
            }],
        );
    }

    // Priority 2: independent X and Y axis lines
    let mut best_x: Option<(f64, f64, f64)> = None;
    let mut best_y: Option<(f64, f64, f64)> = None;
    for &f in &from_pts {
        for &tx in &x_targets {
            let d = (tx - f[0]).abs();
            if d <= thresh && best_x.is_none_or(|(bd, _, _)| d < bd) {
                best_x = Some((d, tx - f[0], tx));
            }
        }
        for &ty in &y_targets {
            let d = (ty - f[1]).abs();
            if d <= thresh && best_y.is_none_or(|(bd, _, _)| d < bd) {
                best_y = Some((d, ty - f[1], ty));
            }
        }
    }
    let mut delta = [0.0, 0.0];
    let mut guides = Vec::new();
    if let Some((_, dx, tx)) = best_x {
        delta[0] = dx;
        guides.push(SnapGuide::Line {
            x0: tx,
            y0: by0 - 2000.0,
            x1: tx,
            y1: by1 + 2000.0,
            color: state.guide_color,
        });
    }
    if let Some((_, dy, ty)) = best_y {
        delta[1] = dy;
        guides.push(SnapGuide::Line {
            x0: bx0 - 2000.0,
            y0: ty,
            x1: bx1 + 2000.0,
            y1: ty,
            color: state.guide_color,
        });
    }
    (delta, guides)
}

/// Compute `paint-snap` delta adjustment & guides for handle scaling.
#[allow(clippy::too_many_arguments)]
pub fn compute_snap_scale(
    state: &PaintSnapState,
    bounds: [f64; 4],
    handle_x: i8,
    handle_y: i8,
    delta: [f64; 2],
    board: [f64; 4],
    siblings: &[[f64; 4]],
    zoom: f64,
) -> ([f64; 2], Vec<SnapGuide>) {
    let thresh = state.threshold / zoom.max(0.05);
    let [bx0, by0, bx1, by1] = board;
    let bcx = (bx0 + bx1) * 0.5;
    let bcy = (by0 + by1) * 0.5;
    let mut x_targets = Vec::new();
    let mut y_targets = Vec::new();
    if state.page_axes || state.page_center {
        x_targets.push(bcx);
        y_targets.push(bcy);
    }
    if state.page_edges || state.page_corners {
        x_targets.extend([bx0, bx1]);
        y_targets.extend([by0, by1]);
    }
    for &[sx0, sy0, sx1, sy1] in siblings {
        if state.object_midlines || state.object_centers {
            x_targets.push((sx0 + sx1) * 0.5);
            y_targets.push((sy0 + sy1) * 0.5);
        }
        if state.object_edges || state.object_corners {
            x_targets.extend([sx0, sx1]);
            y_targets.extend([sy0, sy1]);
        }
    }

    let mut out = delta;
    let mut guides = Vec::new();
    if handle_x != 0 {
        let edge_x = if handle_x > 0 { bounds[2] } else { bounds[0] } + delta[0];
        if let Some((_, tx)) = x_targets
            .iter()
            .map(|&tx| ((tx - edge_x).abs(), tx))
            .filter(|&(d, _)| d <= thresh)
            .min_by(|a, b| a.0.total_cmp(&b.0))
        {
            out[0] += tx - edge_x;
            guides.push(SnapGuide::Line {
                x0: tx,
                y0: by0 - 2000.0,
                x1: tx,
                y1: by1 + 2000.0,
                color: state.guide_color,
            });
        }
    }
    if handle_y != 0 {
        let edge_y = if handle_y > 0 { bounds[3] } else { bounds[1] } + delta[1];
        if let Some((_, ty)) = y_targets
            .iter()
            .map(|&ty| ((ty - edge_y).abs(), ty))
            .filter(|&(d, _)| d <= thresh)
            .min_by(|a, b| a.0.total_cmp(&b.0))
        {
            out[1] += ty - edge_y;
            guides.push(SnapGuide::Line {
                x0: bx0 - 2000.0,
                y0: ty,
                x1: bx1 + 2000.0,
                y1: ty,
                color: state.guide_color,
            });
        }
    }
    (out, guides)
}

impl OnionSettings {
    fn new(settings: &SettingsStore) -> Self {
        let get = |key| {
            settings
                .number_setting("onion-skinning", key)
                .clamp(0.0, 100.0)
        };
        Self {
            show: settings.bool_setting("onion-skinning", "default"),
            previous: get("previous") as usize,
            next: get("next") as usize,
            opacity: get("opacity") as f32,
            step: get("opacityStep") as f32,
            behind: settings.string_setting("onion-skinning", "layering") == "behind",
            tint: settings.string_setting("onion-skinning", "mode") == "tint",
        }
    }
}

impl SettingsStore {
    pub fn paint_defaults(&self) -> Option<PaintDefaults> {
        let addon = "default-costume-editor-color";
        if !self.enabled(addon) {
            return None;
        }
        Some(PaintDefaults {
            fill: self.color_setting(addon, "fill")?,
            stroke: self.color_setting(addon, "stroke")?,
            stroke_width: self.number_setting(addon, "strokeSize").clamp(0.0, 100.0) as f32,
            persist_last_colors: self.bool_setting(addon, "persistence"),
        })
    }

    pub fn paste_offset(&self, offset: Vec2) -> Vec2 {
        if self.enabled("disable-paste-offset") {
            Vec2::ZERO
        } else {
            offset
        }
    }

    pub fn paint_shear(
        &self,
        bounds: Rect,
        handle: Pos2,
        delta: Vec2,
        centered: bool,
    ) -> Option<(Pos2, Vec2)> {
        if !self.enabled("paint-skew") || bounds.width() <= 0.0 || bounds.height() <= 0.0 {
            return None;
        }
        let center = bounds.center();
        let relative = handle - center;
        let pivot = if centered { center } else { center - relative };
        let mult = if centered { 2.0 } else { 1.0 };
        let shear_x = if relative.y.abs() > 0.0 {
            relative.y.signum() * delta.x * mult / bounds.height()
        } else {
            0.0
        };
        let shear_y = if relative.x.abs() > 0.0 {
            relative.x.signum() * delta.y * mult / bounds.width()
        } else {
            0.0
        };
        Some((pivot, vec2(shear_x, shear_y)))
    }
}

pub fn tint_onion_rgba(pixels: &mut [u8], color: Color32) {
    let [r, g, b, _] = color.to_srgba_unmultiplied();
    for pixel in pixels.as_chunks_mut::<4>().0 {
        if pixel[3] == 0 {
            continue;
        }
        let average =
            (f64::from(pixel[0]) + f64::from(pixel[1]) + f64::from(pixel[2])) / (255.0 * 3.0);
        let weight = average / 1.5 + (1.0 - 1.0 / 1.5);
        for (channel, reference) in pixel[0..3].iter_mut().zip([r, g, b]) {
            *channel = (f64::from(reference) * weight).round_ties_even() as u8;
        }
    }
}

pub fn shear_point(point: Pos2, pivot: Pos2, shear: Vec2) -> Pos2 {
    let local = point - pivot;
    pos2(point.x + shear.x * local.y, point.y + shear.y * local.x)
}

pub fn shade_gradient() -> Image<'static> {
    Image::from_bytes(
        "bytes://addon-paint/sv-gr.png",
        include_bytes!("../assets/paint/sv-gr.png").as_slice(),
    )
}

impl Addons {
    /// Copy a single selected bitmap, using its PNG bytes from the paint model.
    pub fn copy_bitmap(&self, png: &[u8]) -> bool {
        self.active.enabled("bitmap-copy") && self.platform.copy_png(png)
    }

    /// Sample the VM renderer using a position inside the stage in CSS coordinates.
    pub fn pick_stage_color(&self, stage: Rect, pointer: Pos2) -> Option<Color32> {
        if !self.active.enabled("pick-colors-from-stage") || !stage.contains(pointer) {
            return None;
        }
        let cursor = pointer - stage.min;
        let color = self.invoke(
            "stageColor",
            &serde_json::json!({ "x": cursor.x, "y": cursor.y }),
        )?;
        let channel = |name| u8::try_from(color.get(name)?.as_u64()?).ok();
        let a = channel("a").unwrap_or(255);
        Some(Color32::from_rgba_unmultiplied(
            channel("r")?,
            channel("g")?,
            channel("b")?,
            a,
        ))
    }

    /// Sample a magnifying loupe patch around `pointer` on the Stage for `pick-colors-from-stage`.
    pub fn stage_color_patch(
        &self,
        stage: Rect,
        pointer: Pos2,
        radius: u32,
    ) -> Option<StageColorPatch> {
        if !self.active.enabled("pick-colors-from-stage") || !stage.contains(pointer) {
            return None;
        }
        let cursor = pointer - stage.min;
        let val = self.invoke(
            "stageColorPatch",
            &serde_json::json!({ "x": cursor.x, "y": cursor.y, "radius": radius }),
        )?;
        let width = u32::try_from(val.get("width")?.as_u64()?).ok()?;
        let height = u32::try_from(val.get("height")?.as_u64()?).ok()?;
        let rgba_arr = val.get("rgba")?.as_array()?;
        if rgba_arr.len() != 4 {
            return None;
        }
        let rgba = [
            rgba_arr[0].as_u64()? as u8,
            rgba_arr[1].as_u64()? as u8,
            rgba_arr[2].as_u64()? as u8,
            rgba_arr[3].as_u64()? as u8,
        ];
        let pixels: Vec<u8> = val
            .get("pixels")?
            .as_array()?
            .iter()
            .filter_map(|v| v.as_u64().map(|n| n as u8))
            .collect();
        if pixels.len() != (width as usize) * (height as usize) * 4 {
            return None;
        }
        Some(StageColorPatch {
            rgba,
            width,
            height,
            pixels,
        })
    }
}

impl SettingsStore {
    pub fn copy_selected_bitmap(&self, png: &[u8]) -> bool {
        self.enabled("bitmap-copy") && crate::platform::Platform::new().copy_png(png)
    }
}
