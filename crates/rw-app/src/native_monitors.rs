// SPDX-License-Identifier: GPL-3.0-only

use std::collections::HashMap;

use egui::{Color32, Pos2, Rect, Shape, Stroke, StrokeKind, pos2, vec2};
use rw_host_core::{MonitorLayout, MonitorRect};
use rw_theme::text::TextStyle;
use rw_theme::{Mode, Theme};
use serde_json::{Value, json};

mod controls;

use controls::{MonitorUi, Surface};

// scratch-gui src/components/monitor/monitor.css and css/units.css.
const BORDER: f32 = 1.0;
const RADIUS: f32 = 4.0;
const PADDING: f32 = 3.0;
const LABEL_GAP: f32 = 5.0;
const FONT: f32 = 12.0;
const VALUE_MIN_WIDTH: f32 = 40.0;
const VALUE_PADDING: f32 = 2.0;
const LARGE_FONT: f32 = 16.0;
// components/monitor/monitor.css:52-60 `.large-value`: min-height 1.4rem,
// min-width 3rem, padding `0.1rem 0.25rem`.
const LARGE_MIN_HEIGHT: f32 = 1.4 * rw_theme::REM;
const LARGE_MIN_WIDTH: f32 = 3.0 * rw_theme::REM;
const LARGE_PADDING: f32 = 0.25 * rw_theme::REM;
const LARGE_PADDING_Y: f32 = 0.1 * rw_theme::REM;
// containers/list-monitor.jsx:31-32 always passes `props.width || 100` and
// `props.height || 200`; components/monitor/list-monitor.jsx:78-81 only holds the
// 110/200 component defaults that the container overrides.
const LIST_WIDTH: f64 = 100.0;
const LIST_HEIGHT: f64 = 200.0;
// components/monitor/list-monitor-scroller.jsx:94 (`rowHeight={24}`).
const LIST_ROW_HEIGHT: f32 = 24.0;
// components/monitor/monitor.css:97-105 `.list-row { padding: 2px }`.
const LIST_ROW_PADDING: f32 = 2.0;
// components/monitor/monitor.css:107-111 `.list-index { margin: 0 3px }`.
const LIST_INDEX_MARGIN: f32 = 3.0;
// components/monitor/monitor.css:113-121 `.list-value { margin: 0 3px; min-width:
// 40px; height: 22px }`.
const LIST_VALUE_MARGIN: f32 = 3.0;
const LIST_VALUE_MIN_WIDTH: f32 = 40.0;
const LIST_VALUE_HEIGHT: f32 = 22.0;
// components/monitor/monitor.css:149-156 `.value-inner { padding: 3px 5px }`.
const LIST_VALUE_INNER_PADDING: f32 = 5.0;

/// Horizontal offsets of one list row, in CSS px from the row's left edge.
///
/// `components/monitor/monitor.css:97-121`: the row pads 2px, `.list-index` shrinks to
/// its text with 3px side margins and `.list-value` grows into the remaining space
/// behind its own 3px margins.
fn list_row_offsets(index_width: f32) -> (f32, f32) {
    let index_left = LIST_ROW_PADDING + LIST_INDEX_MARGIN;
    let value_left = index_left + index_width + LIST_INDEX_MARGIN + LIST_VALUE_MARGIN;
    (index_left, value_left)
}

/// `.list-value` width inside a `row_width` row, mirroring `flex-grow: 1`
/// (`components/monitor/monitor.css:119`) with `min-width: 40px` (`:114`).
fn list_value_width(row_width: f32, index_width: f32) -> f32 {
    (row_width
        - 2.0 * LIST_ROW_PADDING
        - index_width
        - 2.0 * LIST_INDEX_MARGIN
        - 2.0 * LIST_VALUE_MARGIN)
        .max(LIST_VALUE_MIN_WIDTH)
}

/// Height of `.list-header` / `.list-footer`: 3px padding, the 12px line box and the
/// 1px rule (`components/monitor/monitor.css:77-86`, `:123-133`).
fn list_bar_height(line_height: f32) -> f32 {
    line_height + 2.0 * PADDING + BORDER
}

#[derive(Default)]
pub(crate) struct StageMonitors {
    monitors: Vec<Monitor>,
    views: HashMap<String, MonitorUi>,
    hit_rects: Vec<Rect>,
}

pub(crate) struct MonitorCommand {
    pub method: &'static str,
    pub args: Value,
}

#[derive(serde::Deserialize)]
struct Monitor {
    id: String,
    visible: bool,
    opcode: String,
    #[serde(rename = "spriteName")]
    sprite_name: Option<String>,
    mode: String,
    params: Value,
    value: Value,
    x: Option<f64>,
    y: Option<f64>,
    width: f64,
    height: f64,
    #[serde(rename = "sliderMin")]
    slider_min: f64,
    #[serde(rename = "sliderMax")]
    slider_max: f64,
    #[serde(rename = "isDiscrete")]
    is_discrete: bool,
}

impl Monitor {
    fn label(&self) -> String {
        // Built-in reporter labels from web/monitors.js OPCODE_MAP.
        let label = match self.opcode.as_str() {
            "data_variable" => self.params["VARIABLE"].as_str().unwrap_or(""),
            "data_listcontents" => self.params["LIST"].as_str().unwrap_or(""),
            "motion_xposition" => "x position",
            "motion_yposition" => "y position",
            "motion_direction" => "direction",
            "looks_size" => "size",
            "looks_costumenumbername" if self.params["NUMBER_NAME"] == "number" => "costume number",
            "looks_costumenumbername" => "costume name",
            "looks_backdropnumbername" if self.params["NUMBER_NAME"] == "number" => {
                "backdrop number"
            }
            "looks_backdropnumbername" | "looks_backdropname" => "backdrop name",
            "sound_volume" => "volume",
            "music_getTempo" => "tempo",
            "sensing_mousedown" => "mouse down?",
            "sensing_mousex" => "mouse x",
            "sensing_mousey" => "mouse y",
            "sensing_dayssince2000" => "days since 2000",
            "sensing_online" => "online?",
            "sensing_current" => self.params["CURRENTMENU"].as_str().unwrap_or("current"),
            other => other.split_once('_').map_or(other, |(_, suffix)| suffix),
        };
        self.sprite_name
            .as_ref()
            .map_or_else(|| label.to_owned(), |name| format!("{name}: {label}"))
    }

    /// `containers/monitor.jsx` `handleExport` names the file after the variable.
    fn list_name(&self) -> String {
        self.params["LIST"].as_str().unwrap_or(&self.id).to_owned()
    }

    fn color(&self) -> Color32 {
        // web/monitors.js COLOR_VARS light palette, from scratch-blocks.
        let rgb = match self.opcode.split('_').next().unwrap_or_default() {
            "motion" => [0x4c, 0x97, 0xff],
            "looks" => [0x99, 0x66, 0xff],
            "sound" => [0xcf, 0x63, 0xcf],
            "sensing" => [0x5c, 0xb1, 0xd6],
            "data" if self.mode == "list" => [0xff, 0x66, 0x1a],
            "data" => [0xff, 0x8c, 0x1a],
            _ => [0x0f, 0xbd, 0x8c],
        };
        Color32::from_rgb(rgb[0], rgb[1], rgb[2])
    }

    fn update(&self, fields: Value) -> MonitorCommand {
        MonitorCommand {
            method: "updateStageMonitor",
            args: json!([self.id, fields]),
        }
    }
}

fn value_text(value: &Value) -> String {
    if let Some(s) = value.as_str() {
        return s.to_owned();
    }
    // web/monitors.js formatMonitorValue uses six decimal places.
    if let Some(n) = value.as_f64() {
        let number = format!("{n:.6}");
        return number
            .trim_end_matches('0')
            .trim_end_matches('.')
            .to_owned();
    }
    value.to_string()
}

impl StageMonitors {
    pub(crate) fn update(&mut self, json: &str) {
        match serde_json::from_str(json) {
            Ok(monitors) => {
                self.monitors = monitors;
                self.views.retain(|id, _| {
                    self.monitors
                        .iter()
                        .any(|monitor| monitor.visible && monitor.id == *id)
                });
            }
            Err(error) => log::warn!("Could not read native stage monitors: {error}"),
        }
    }

    pub(crate) fn contains(&self, point: Pos2) -> bool {
        self.hit_rects.iter().any(|rect| rect.contains(point))
    }

    pub(crate) fn clear_hit_rects(&mut self) {
        self.hit_rects.clear();
    }

    pub(crate) fn show(
        &mut self,
        ui: &mut egui::Ui,
        stage: Rect,
        layout: &mut MonitorLayout,
        blocked: bool,
        editor: bool,
    ) -> (Vec<Shape>, Vec<MonitorCommand>) {
        let mode = if ui.visuals().dark_mode {
            Mode::Dark
        } else {
            Mode::Light
        };
        let theme = Theme::new(mode, Default::default(), Default::default());
        let (width, height) = layout.stage_size();
        let scale = vec2(
            stage.width() / width.max(1.0) as f32,
            stage.height() / height.max(1.0) as f32,
        );
        let surface = Surface {
            stage,
            scale,
            theme: &theme,
            blocked,
            editor,
        };
        let font_scale = surface.font_scale();
        let mut ui = ui.new_child(
            egui::UiBuilder::new()
                .id_salt("native_monitors")
                .max_rect(stage),
        );
        ui.set_clip_rect(ui.clip_rect().intersect(stage));
        let painter = ui.painter().clone();
        let mut shapes = Vec::new();
        let mut commands = Vec::new();
        self.hit_rects.clear();
        let removed: Vec<_> = layout
            .monitors()
            .keys()
            .filter(|id| {
                !self
                    .monitors
                    .iter()
                    .any(|monitor| monitor.visible && monitor.id == **id)
            })
            .cloned()
            .collect();
        for id in removed {
            layout.remove_monitor(&id);
        }

        for monitor in self.monitors.iter_mut().filter(|monitor| monitor.visible) {
            let view = self.views.entry(monitor.id.clone()).or_default();
            let mut monitor_ui =
                ui.new_child(egui::UiBuilder::new().id_salt(&monitor.id).max_rect(stage));
            let color = monitor.color();
            let layout_text = |text, size, bold, color| {
                let style = TextStyle::gui(size * font_scale);
                let style = if bold { style.bold() } else { style };
                painter.layout_no_wrap(text, style.egui_id(), color)
            };
            let label = layout_text(monitor.label(), FONT, true, theme.text_primary);
            let large = monitor.mode == "large";
            let list = monitor.mode == "list";
            let slider = monitor.mode == "slider";
            let slider_height = if slider {
                // The web monitor uses the browser's intrinsic range-control height.
                rw_theme::REM * font_scale / scale.y
            } else {
                0.0
            };
            let value = layout_text(
                if list {
                    String::new()
                } else {
                    value_text(&monitor.value)
                },
                if large { LARGE_FONT } else { FONT },
                false,
                Color32::WHITE,
            );
            let value_width = value.size().x / scale.x;
            let label_width = label.size().x / scale.x;
            let row_height = label.size().y.max(value.size().y) / scale.y;
            let (w, h) = if list {
                // `containers/list-monitor.jsx:31-32` applies the VM's `width`/`height`
                // to `.list-monitor` (`components/monitor/list-monitor.jsx:8-15`), so the
                // stored values are the inner size and the bordered box is 2px larger.
                let width = if monitor.width > 0.0 {
                    monitor.width
                } else {
                    LIST_WIDTH
                };
                let height = if monitor.height > 0.0 {
                    monitor.height
                } else {
                    LIST_HEIGHT
                };
                (
                    width + 2.0 * f64::from(BORDER),
                    height + 2.0 * f64::from(BORDER),
                )
            } else if large {
                // components/monitor/monitor.css:52-60 `.large-value`:
                // `min-width: 3rem; min-height: 1.4rem; padding: 0.1rem 0.25rem`.
                (
                    f64::from(
                        (value_width + 2.0 * LARGE_PADDING).max(LARGE_MIN_WIDTH) + 2.0 * BORDER,
                    ),
                    f64::from(
                        (value.size().y / scale.y + 2.0 * LARGE_PADDING_Y).max(LARGE_MIN_HEIGHT)
                            + 2.0 * BORDER,
                    ),
                )
            } else {
                // components/monitor/monitor.css:27-31,33-50: `.default-monitor` pads 3px,
                // `.label` and `.value` keep 5px side margins and `.value` is 40px wide
                // including its 0 2px padding.
                (
                    f64::from(
                        (value_width + 2.0 * VALUE_PADDING).max(VALUE_MIN_WIDTH)
                            + label_width
                            + 4.0 * LABEL_GAP
                            + 2.0 * (BORDER + PADDING),
                    ),
                    f64::from(row_height + slider_height + 2.0 * (BORDER + PADDING)),
                )
            };
            let bounds = if let Some(pos) = layout.get_monitor(&monitor.id) {
                layout.resize_monitor(&monitor.id, w, h);
                let (x, y) = monitor.x.zip(monitor.y).unwrap_or((pos.x, pos.y));
                if (pos.x, pos.y) != (x, y) {
                    layout.move_monitor(&monitor.id, x, y);
                }
                MonitorRect::new(x, y, w, h)
            } else if let (Some(x), Some(y)) = (monitor.x, monitor.y) {
                let rect = MonitorRect::new(x, y, w, h);
                layout.add_monitor(&monitor.id, rect, true);
                rect
            } else {
                let rect = layout.place_and_add_monitor(&monitor.id, (w, h));
                monitor.x = Some(rect.x);
                monitor.y = Some(rect.y);
                commands.push(MonitorCommand {
                    method: "updateStageMonitor",
                    args: json!([monitor.id, {"x": rect.x, "y": rect.y}, false]),
                });
                rect
            };
            let bounds = view.display_bounds(bounds);
            let rect = surface.rect(bounds);
            self.hit_rects.push(rect.intersect(stage));
            // components/monitor/monitor.css:77-86 / :123-133: the list header and
            // footer are 3px padding, one 12px line box and a 1px rule, inside the
            // container's 1px border.
            let line_height = label.size().y / scale.y;
            let list_bar = (BORDER + list_bar_height(line_height)) * scale.y;
            let list_header = list_bar;
            let list_footer = list_bar;
            let drag_rect = if list {
                Rect::from_min_max(
                    rect.min,
                    pos2(rect.right(), (rect.top() + list_header).min(rect.bottom())),
                )
            } else {
                Rect::from_min_max(
                    rect.min,
                    pos2(rect.right(), rect.bottom() - slider_height * scale.y),
                )
            };
            view.header(
                &mut monitor_ui,
                &surface,
                monitor,
                bounds,
                drag_rect,
                &mut commands,
            );
            let radius = (RADIUS * font_scale).round() as u8;
            // components/monitor/monitor.css:20-31: the container paints `$ui-primary`,
            // but the large monitor's whole face is `.large-value` (monitor.css:52-60),
            // which has no border-radius of its own.
            shapes.push(Shape::rect_filled(
                rect,
                if large { 0 } else { radius },
                if large { color } else { theme.ui_primary },
            ));
            shapes.push(Shape::rect_stroke(
                rect,
                radius,
                Stroke::new(BORDER * font_scale, theme.ui_black_transparent),
                StrokeKind::Inside,
            ));
            if large {
                shapes.push(center_text(rect.center(), value, Color32::WHITE));
            } else if list {
                shapes.push(center_text(drag_rect.center(), label, theme.text_primary));
                let mut list_ui = controls::ListUi {
                    ui: &mut monitor_ui,
                    surface: &surface,
                    shapes: &mut shapes,
                    commands: &mut commands,
                };
                list_ui.show(view, monitor, bounds, list_header, list_footer);
            } else {
                let row = drag_rect.shrink2(vec2(scale.x, scale.y) * (BORDER + PADDING));
                let label_center = pos2(
                    rect.left() + (BORDER + PADDING + LABEL_GAP + label_width * 0.5) * scale.x,
                    row.center().y,
                );
                let value_right = rect.right() - (BORDER + PADDING + LABEL_GAP) * scale.x;
                let value_box = Rect::from_min_max(
                    pos2(
                        value_right
                            - (value_width + 2.0 * VALUE_PADDING).max(VALUE_MIN_WIDTH) * scale.x,
                        row.top(),
                    ),
                    pos2(value_right, row.bottom()),
                );
                shapes.push(center_text(label_center, label, theme.text_primary));
                shapes.push(Shape::rect_filled(value_box, radius, color));
                shapes.push(center_text(value_box.center(), value, Color32::WHITE));
                if slider {
                    let slider_rect = Rect::from_min_max(
                        pos2(row.left(), row.bottom()),
                        pos2(row.right(), row.bottom() + slider_height * scale.y),
                    );
                    surface.slider(&mut monitor_ui, monitor, slider_rect, &mut commands);
                }
            }
        }
        (shapes, commands)
    }
}

fn center_text(anchor: Pos2, galley: std::sync::Arc<egui::Galley>, color: Color32) -> Shape {
    Shape::galley(anchor - galley.size() * 0.5, galley, color)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `components/monitor/monitor.css:97-121`, measured in Chromium at 12px Helvetica:
    /// in a 100px list the "1" index box starts 5px from the row edge (2px row padding
    /// + 3px margin) and the value box starts 17.69px in (index 6.69 + 3 + 3 margins).
    #[test]
    fn list_row_offsets_match_turbowarp() {
        let (index_left, value_left) = list_row_offsets(6.69);
        assert!((index_left - 5.0).abs() < f32::EPSILON);
        assert!((value_left - 17.69).abs() < 0.01);
    }

    /// Discord #26: the number used to sit in a 16px right-aligned column, 10px further
    /// from the list edge than TurboWarp's shrink-to-fit `.list-index`.
    #[test]
    fn list_value_fills_the_row_behind_its_margins() {
        let width = list_value_width(100.0, 6.69);
        // 100 - 2*2 padding - 6.69 index - 2*3 index margin - 2*3 value margin.
        assert!((width - 77.31).abs() < 0.01);
        // `.min-width: 40px` wins for a very narrow list (`monitor.css:114`).
        assert_eq!(list_value_width(10.0, 6.69), LIST_VALUE_MIN_WIDTH);
    }

    /// `components/monitor/monitor.css:77-86` / `:123-133`: 3px padding + 12px line + rule.
    #[test]
    fn list_header_and_footer_are_padding_plus_line_plus_rule() {
        assert_eq!(list_bar_height(15.0), 22.0);
    }

    /// Discord #36: `.value` is 40px wide *including* its `0 2px` padding because the
    /// whole monitor subtree is border-box (`components/gui/gui.css:17`). Chromium
    /// renders TurboWarp's "Sprite1: x position" readout 171.09px wide.
    #[test]
    fn default_monitor_width_matches_turbowarp() {
        let label_width = 103.09;
        let width = (2.0 + 2.0 * VALUE_PADDING).max(VALUE_MIN_WIDTH)
            + label_width
            + 4.0 * LABEL_GAP
            + 2.0 * (BORDER + PADDING);
        assert!((width - 171.09).abs() < 0.01);
    }
}
