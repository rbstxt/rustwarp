//! `.tab-list` / `.tab` の描画。scratch-gui `components/gui/gui.css` と
//! react-tabs（`node_modules/react-tabs/style/react-tabs.css`）の見た目を再現する。
//!
//! 参照値はすべて `reference/scratch-gui/src/components/gui/gui.css` から取っている。
//! 行番号は同ファイル。
//!
//! ```css
//! .tab-list { height: $stage-menu-height; width: 250px; display: flex;
//!             align-items: flex-end; font-weight: 500; font-size: 0.80rem; }
//! .tab      { flex-grow: 1; height: 80%; border-radius: 1rem 1rem 0 0;
//!             border: 1px solid $ui-black-transparent;
//!             padding: 0.125rem 1.25rem 0; font-size: 0.75rem;
//!             background-color: $ui-tertiary; display: flex;
//!             justify-content: center; align-items: center; white-space: nowrap; }
//! [dir="ltr"] .tab { margin-left: -0.5rem; }
//! .tab.is-selected { height: 90%; color: $looks-secondary;
//!                    background-color: $ui-white; }
//! .tab img { width: 1.375rem; filter: grayscale(100%); }
//! [dir="ltr"] .tab img { margin-right: 0.125rem; }
//! ```

use egui::{Align2, Color32, Pos2, Rect, Sense, Stroke, Ui, pos2, vec2};
use rw_core::{AppState, EditorTab};
use rw_gui::stage_header::icons::{self, Filter, Icon};
use rw_theme::{
    Theme, metrics,
    text::{self, TextStyle, Weight},
};

use crate::TAB_RADIUS;

/// Costumes tab label: "Backdrops" when the stage is selected, "Costumes" otherwise
/// (`components/gui/gui.jsx:359-371`).
fn costumes_label(state: &AppState) -> String {
    let stage_id = state.targets.iter().find(|t| t.is_stage).map(|t| &t.id);
    let target_is_stage = stage_id.is_some() && state.editing_target.as_ref() == stage_id;
    if target_is_stage {
        rw_i18n::t("gui.gui.backdropsTab", "Backdrops")
    } else {
        rw_i18n::t("gui.gui.costumesTab", "Costumes")
    }
}

/// Code / Costumes / Sounds (/ Variables) のタブを描き、タブ列の右端 x を返す。
///
/// `list` は `.tab-list`（`Layout::tab_list`、基準ビューポートで `0,48 250x44`）。
pub(super) fn show(
    ui: &mut Ui,
    state: &mut AppState,
    theme: &Theme,
    list: Rect,
    variable_manager: bool,
    find_bar_enabled: bool,
    compact: rw_addons::theme::CompactMetrics,
) -> f32 {
    // `containers/gui.jsx:179-182`: `targetIsStage = targets.stage && targets.stage.id ===
    // targets.editingTarget`. Compare against the stage's own id rather than trusting the
    // looked-up target's `is_stage` flag, so a stale/duplicated editing id can never flip the
    // tab between "Costumes" and "Backdrops" the way the report saw in Arabic.
    let costumes_label = costumes_label(state);
    let mut items: Vec<(EditorTab, String, Option<Icon>)> = vec![
        (
            EditorTab::Code,
            rw_i18n::t("gui.gui.codeTab", "Code"),
            Some(Icon::Code),
        ),
        (EditorTab::Costumes, costumes_label, Some(Icon::Costumes)),
        (
            EditorTab::Sounds,
            rw_i18n::t("gui.gui.soundsTab", "Sounds"),
            Some(Icon::Sounds),
        ),
    ];
    // variable-manager/userscript.js:412 inserts the tab after Sounds, before Find Bar.
    if variable_manager {
        items.push((
            EditorTab::Variables,
            rw_i18n::addon_msg_or("variable-manager/variables", "Variables").to_string(),
            None,
        ));
    }

    // `.tab-list` の幅に対して flex-grow:1 で等分する。ただし nowrap の
    // 最小幅よりは縮まないので、だいたい内容幅で並ぶ。
    // font-size: 0.75rem = 12px (gui.css:89), font-weight: 500 (gui.css:66-67)
    let font = TextStyle::gui(12.0).weight(Weight::Medium);
    // 左右 padding 1.25rem * 2 = 40px + 左右 border 1px * 2 + img 1.375rem = 22px
    // + margin-right 0.125rem = 2px (gui.css:86-89,137-144)
    let icon_span = if compact.hide_tab_icons { 0.0 } else { 22.0 + 2.0 };
    let base_widths: Vec<f32> = items
        .iter()
        .map(|(_, label, _)| {
            let text_width = text::measure(ui.ctx(), label, font).x;
            42.0 + icon_span + text_width
        })
        .collect();
    // `[dir="ltr"] .tab { margin-left: -0.5rem }` / `nth-of-type(1)` は 0 (gui.css:99-113)
    let margins: Vec<f32> = (0..items.len())
        .map(|i| if i == 0 { 0.0 } else { -metrics::SPACE })
        .collect();
    let occupied: f32 = base_widths
        .iter()
        .zip(margins.iter())
        .map(|(width, margin)| width + margin)
        .sum();
    let free = list.width() - occupied;
    // reference/scratch-gui/src/addons/addons/find-bar/userstyle.css:48–53
    // expands the list to the editor width and sets each tab's flex-grow to zero.
    let grow = if free > 0.0 && !find_bar_enabled {
        free / items.len() as f32
    } else {
        0.0
    };

    let selected = state.tab;
    let rtl = rw_i18n::is_rtl();
    let mut rects = vec![Rect::ZERO; items.len()];
    let tabs_end = if rtl {
        let mut x = list.max.x;
        for (index, width) in base_widths.iter().enumerate() {
            if index > 0 {
                x -= margins[index];
            }
            let width = width + grow;
            // height: 80% / 90% (gui.css:80,131)
            let height = list.height() * if items[index].0 == selected { 0.9 } else { 0.8 };
            // react-tabs `.react-tabs__tab { bottom: -1px }`
            let bottom = list.max.y + 1.0;
            rects[index] = Rect::from_min_size(pos2(x - width, bottom - height), vec2(width, height));
            x -= width;
        }
        x
    } else {
        let mut x = list.min.x;
        for (index, width) in base_widths.iter().enumerate() {
            if index > 0 {
                x += margins[index];
            }
            let width = width + grow;
            let height = list.height() * if items[index].0 == selected { 0.9 } else { 0.8 };
            let bottom = list.max.y + 1.0;
            rects[index] = Rect::from_min_size(pos2(x, bottom - height), vec2(width, height));
            x += width;
        }
        x
    };

    // z-index: 後ろのタブほど下、選択中は最前面（gui.css:115-133）
    for index in (0..items.len()).rev() {
        if items[index].0 != selected {
            draw_tab(
                ui,
                state,
                &items[index],
                rects[index],
                false,
                theme,
                font,
                rtl,
                compact,
            );
        }
    }
    if let Some(index) = items.iter().position(|item| item.0 == selected) {
        draw_tab(
            ui,
            state,
            &items[index],
            rects[index],
            true,
            theme,
            font,
            rtl,
            compact,
        );
    }
    tabs_end
}

#[allow(clippy::too_many_arguments)]
fn draw_tab(
    ui: &mut Ui,
    state: &mut AppState,
    item: &(EditorTab, String, Option<Icon>),
    rect: Rect,
    selected: bool,
    theme: &Theme,
    font: TextStyle,
    rtl: bool,
    compact: rw_addons::theme::CompactMetrics,
) {
    let (tab, label, icon) = (&item.0, &item.1, item.2);
    let response = ui
        .interact(
            rect,
            ui.scope_id().with(("gui_tab", item.0 as u8)),
            Sense::click(),
        )
        .on_hover_cursor(egui::CursorIcon::PointingHand);
    let hovered = response.hovered();

    // `border-radius: 1rem 1rem 0 0` (gui.css:82).
    let radius = if compact.active {
        compact.tab_radius
    } else {
        f32::from(TAB_RADIUS)
    };
    let background = if selected {
        // `.tab.is-selected { background-color: $ui-white }` (gui.css:132)
        theme.ui_white
    } else if hovered {
        // `.tab:hover { background-color: $ui-primary }` (gui.css:126-128)
        theme.ui_primary
    } else {
        // `.tab { background-color: $ui-tertiary }` (gui.css:90)
        theme.ui_tertiary
    };
    // `border: 1px solid $ui-black-transparent` (gui.css:83).
    // Composite the border against the tab fill before antialiasing the outer
    // curve so the fringe blends with the tab behind it in a single pass.
    let painter = ui.painter();
    let border_width = 1.0;
    painter.add(tab_outline(
        rect,
        radius,
        background.blend(theme.ui_black_transparent),
        painter.pixels_per_point(),
    ));
    painter.add(tab_outline(
        rect.shrink(border_width),
        (radius - border_width).max(0.0),
        background,
        painter.pixels_per_point(),
    ));

    // `padding: 0.125rem 1.25rem 0` + 1px border (gui.css:83-85).
    let content = Rect::from_min_max(
        pos2(rect.min.x + 1.0 + 20.0, rect.min.y + 1.0 + 2.0),
        pos2(rect.max.x - 1.0 - 20.0, rect.max.y - 1.0),
    );
    let text_width = text::measure(ui.ctx(), label, font).x;
    let center_y = content.center().y;
    let text_pos = if compact.hide_tab_icons {
        pos2(content.center().x - text_width / 2.0, center_y)
    } else {
        // `display:flex; justify-content:center; align-items:center` (gui.css:82-83)
        let group_width = 22.0 + 2.0 + text_width;
        let group_left = content.center().x - group_width / 2.0;
        let (icon_rect, text_pos) = if rtl {
            let icon_x = group_left + text_width + 2.0;
            (
                Rect::from_min_size(pos2(icon_x, center_y - 11.0), vec2(22.0, 22.0)),
                pos2(group_left, center_y),
            )
        } else {
            (
                Rect::from_min_size(pos2(group_left, center_y - 11.0), vec2(22.0, 22.0)),
                pos2(group_left + 24.0, center_y),
            )
        };
        // `filter: grayscale(100%)` / `.tab.is-selected img { filter: none }` (gui.css:137-161)
        let filter = if selected {
            Filter::Accent
        } else {
            Filter::Gray
        };
        if let Some(icon) = icon {
            // `[dir="rtl"] .tab:nth-of-type(1) img, .tab:nth-of-type(3) img { transform: scaleX(-1) }`
            if rtl && matches!(tab, EditorTab::Code | EditorTab::Sounds) {
                icons::paint_flipped(ui, icon, filter, theme.looks_secondary, icon_rect);
            } else {
                icons::paint(ui, icon, filter, theme.looks_secondary, icon_rect);
            }
        } else {
            // The variable-manager addon's icon is a plain `<img>` like the built-in tab icons:
            // `addon.tab.recolorable()` replaces its `#855cd6` with `--looks-secondary`
            // (addons/api.js:678-697, addons/variable-manager/userscript.js:52-60), then
            // `.tab img { filter: grayscale(100%) }` / `.tab.is-selected img { filter: none }`
            // (components/gui/gui.css:137-161) decide between gray and the accent.
            let tint = if selected {
                theme.looks_secondary
            } else {
                Theme::css_grayscale(theme.looks_secondary)
            };
            // The variable-manager addon's tab is `display: flex` too and its `<img>` keeps the
            // same `width: 1.375rem = 22px` (userscript.js:46-60 + gui.css:137-144); the 20-unit
            // glyph fills that box because `preserveAspectRatio` fits it exactly (measured 22×22).
            rw_addons::variable_manager::paint_tab_icon(ui, icon_rect, tint);
        }
        text_pos
    };

    // `.tab.is-selected { color: $looks-secondary }` (gui.css:131)
    // `.tab { color: $text-primary-transparent }` (gui.css:91) は参照側で
    // `--ui-text-primary-transparent` が未定義のため継承した `$text-primary` になる。
    // 参照 `layout.json` の span も `rgb(87, 94, 117)`（不透明）を報告する。
    let text_color = if selected {
        theme.looks_secondary
    } else {
        theme.text_primary
    };
    paint_label(painter, text_pos, label, font, text_color, background);

    if response.clicked() {
        state.tab = *tab;
    }
}

/// タブの不透明な背景の上にラベルを描く。
///
/// `.tab` は `display:flex; align-items:center; justify-content:center`
/// （gui.css:82-83）なので、ラベルの行ボックスは content box の中央に置かれる。
/// 参照 `ja/editor-code/layout.json` の span は `[45,65.203125,36,18]`、
/// タブ1の content box は `x 21..81 / y 56.40625..92` で、行ボックスが
/// `74.203125 - 18/2 = 65.203125` から始まる。
///
/// 参照は不透明な塗りの上に DOM テキストを置くため Chromium が LCD サブピクセル
/// カバレッジで描く。RustWarp の透明 canvas 経由の描画はグレースケール
/// カバレッジしか得られず、これが `tabs_bar` の差分のすべて（622px、すべて
/// ラベルの行 68..80）だった。タブバーはメニューバーと同じページ chrome で、
/// blocks ワークスペースのズームに追随しない（`text::lcd_text_enabled` は
/// ターゲットペイン用）ため、生の不透明タイル描画を直接使う。
fn paint_label(
    painter: &egui::Painter,
    anchor: Pos2,
    label: &str,
    font: TextStyle,
    color: Color32,
    background: Color32,
) {
    #[cfg(target_arch = "wasm32")]
    {
        let layout = text::layout(painter.ctx(), label, font, text::Overflow::Visible);
        // `justify-content:center` / `align-items:center` place the label's line box;
        // mirror `rw_theme::text::aligned_position` (round the flexbox-centred top to
        // the CSS pixel) so the glyph origin stays exactly where the grayscale path
        // already matched the reference ink rows, and only the AA mode changes.
        let mut min = Align2::LEFT_CENTER.anchor_size(anchor, layout.size).min;
        min.y = min.y.round();
        if text::paint_opaque_raw(
            painter,
            Rect::from_min_size(min, layout.size),
            &layout,
            color,
            background,
        )
        .is_some()
        {
            return;
        }
    }
    #[cfg(not(target_arch = "wasm32"))]
    let _ = background;
    text::paint_aligned(painter, anchor, Align2::LEFT_CENTER, label, font, color);
}

fn tab_outline(rect: Rect, radius: f32, color: Color32, pixels_per_point: f32) -> egui::Shape {
    use std::f32::consts::{FRAC_PI_2, PI};

    let radius = radius.min(rect.width() / 2.0).min(rect.height());
    if radius <= 0.0 {
        return egui::Shape::rect_filled(rect, 0.0, color);
    }

    // Keep chords about one physical pixel long so egui's path AA follows
    // the curve at high DPI as well as at the canonical scale.
    let segments = (radius * FRAC_PI_2 * pixels_per_point).ceil() as usize;
    let mut points = Vec::with_capacity(2 * (segments + 1) + 2);
    for (x, start_angle) in [
        (rect.left() + radius, PI),
        (rect.right() - radius, -FRAC_PI_2),
    ] {
        let center = pos2(x, rect.top() + radius);
        for index in 0..=segments {
            let angle = start_angle + FRAC_PI_2 * index as f32 / segments as f32;
            let (sin, cos) = angle.sin_cos();
            points.push(center + vec2(cos, sin) * radius);
        }
    }
    points.extend([rect.right_bottom(), rect.left_bottom()]);
    egui::Shape::convex_polygon(points, color, Stroke::NONE)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rw_core::Target;

    fn app_state(editing: Option<&str>, targets: Vec<Target>) -> AppState {
        AppState {
            targets,
            editing_target: editing.map(str::to_owned),
            ..AppState::default()
        }
    }

    fn stage_and_sprite() -> Vec<Target> {
        vec![
            Target {
                id: "stage".into(),
                name: "Stage".into(),
                is_stage: true,
                ..Target::default()
            },
            Target {
                id: "sprite".into(),
                name: "Sprite1".into(),
                ..Target::default()
            },
        ]
    }

    /// The costumes tab follows scratch-gui's `targetIsStage` (`containers/gui.jsx:179-182`), so
    /// a selected sprite always shows "Costumes" and only the selected stage shows "Backdrops".
    #[test]
    fn costumes_tab_label_follows_the_selected_target() {
        let _locale = rw_i18n::test_util::locale_guard("ar");
        let sprite = app_state(Some("sprite"), stage_and_sprite());
        assert_eq!(
            costumes_label(&sprite),
            rw_i18n::t("gui.gui.costumesTab", "Costumes")
        );
        assert_eq!(
            costumes_label(&sprite),
            "المظاهر",
            "a selected sprite must say 'Costumes' (المظاهر) in Arabic, not 'Backdrops'"
        );

        let stage = app_state(Some("stage"), stage_and_sprite());
        assert_eq!(
            costumes_label(&stage),
            rw_i18n::t("gui.gui.backdropsTab", "Backdrops")
        );

        // No selection falls back to "Costumes" like upstream (`targets.stage && ...`).
        let none = app_state(None, stage_and_sprite());
        assert_eq!(
            costumes_label(&none),
            rw_i18n::t("gui.gui.costumesTab", "Costumes")
        );
    }
}
