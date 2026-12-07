// SPDX-License-Identifier: GPL-3.0-only

use egui::{
    Align2, Color32, CursorIcon, Key, PointerButton, Rect, Response, Sense, Shape, Stroke,
    StrokeKind, Ui, UiBuilder, Vec2, pos2, vec2,
};
use rw_host_core::MonitorRect;
use rw_theme::{Theme, text::TextStyle};
use serde_json::{Value, json};

use super::{
    BORDER, FONT, LIST_ROW_HEIGHT, LIST_VALUE_HEIGHT, LIST_VALUE_INNER_PADDING, Monitor,
    MonitorCommand, PADDING, RADIUS, list_row_offsets, list_value_width, value_text,
};

// web/monitors.js connectListResize and web/style.css monitor list controls.
const MIN_LIST_WIDTH: f64 = 100.0;
const MIN_LIST_HEIGHT: f64 = 60.0;
// `components/monitor/monitor.css:170-179`: the ✖︎ `.remove-button` pads 5px on the
// right inside `.list-value`, leaving room for the glyph in the active row editor.
const LIST_REMOVE_WIDTH: f32 = 16.0;

pub(super) struct Surface<'a> {
    pub stage: Rect,
    pub scale: Vec2,
    pub theme: &'a Theme,
    pub blocked: bool,
    pub editor: bool,
}

impl Surface<'_> {
    pub fn font_scale(&self) -> f32 {
        self.scale.x.min(self.scale.y)
    }

    pub fn rect(&self, bounds: MonitorRect) -> Rect {
        Rect::from_min_size(
            self.stage.min + vec2(bounds.x as f32, bounds.y as f32) * self.scale,
            vec2(bounds.width as f32, bounds.height as f32) * self.scale,
        )
    }

    pub fn slider(
        &self,
        ui: &mut Ui,
        monitor: &Monitor,
        rect: Rect,
        commands: &mut Vec<MonitorCommand>,
    ) {
        let mut slider_ui = ui.new_child(UiBuilder::new().id_salt("slider").max_rect(rect));
        // The `<input type="range">` (components/monitor/monitor.css:67-70) is a native control:
        // its track fill is not a text selection, so keep the accent rather than `::selection`.
        slider_ui.visuals_mut().selection.bg_fill = self.theme.looks_transparent;
        if self.blocked {
            slider_ui.disable();
        }
        slider_ui.spacing_mut().slider_width = rect.width();
        slider_ui.spacing_mut().interact_size.y = rect.height();
        let mut value = monitor
            .value
            .as_f64()
            .or_else(|| monitor.value.as_str()?.trim().parse::<f64>().ok())
            .filter(|value| value.is_finite())
            .unwrap_or_default();
        let min = monitor.slider_min.min(monitor.slider_max);
        let max = monitor.slider_min.max(monitor.slider_max);
        let step = if monitor.is_discrete { 1.0 } else { 0.01 };
        let response = slider_ui.add(
            egui::Slider::new(&mut value, min..=max)
                .show_value(false)
                .step_by(step),
        );
        if response.changed() && (response.is_pointer_button_down_on() || response.has_focus()) {
            commands.push(MonitorCommand {
                method: "setStageMonitorValue",
                args: json!([monitor.id, value]),
            });
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum DragKind {
    Move,
    Resize,
}

struct Drag {
    kind: DragKind,
    start: MonitorRect,
    current: MonitorRect,
}

struct ListEdit {
    index: usize,
    original: String,
    text: String,
    focus: bool,
}

#[derive(Default)]
pub(super) struct MonitorUi {
    drag: Option<Drag>,
    edit: Option<ListEdit>,
    range: Option<(String, String)>,
    scroll_offset: Option<f32>,
}

impl MonitorUi {
    pub fn display_bounds(&self, bounds: MonitorRect) -> MonitorRect {
        let Some(drag) = &self.drag else {
            return bounds;
        };
        match drag.kind {
            DragKind::Move => {
                MonitorRect::new(drag.current.x, drag.current.y, bounds.width, bounds.height)
            }
            DragKind::Resize => drag.current,
        }
    }

    pub fn header(
        &mut self,
        ui: &mut Ui,
        surface: &Surface<'_>,
        monitor: &mut Monitor,
        bounds: MonitorRect,
        rect: Rect,
        commands: &mut Vec<MonitorCommand>,
    ) {
        if surface.blocked || !surface.editor {
            self.drag = None;
            if let Some(edit) = self.edit.take() {
                commit_edit(commands, &monitor.id, &edit);
            }
            self.range = None;
            return;
        }
        let response = ui
            .interact(rect, ui.scope_id().with("header"), Sense::click_and_drag())
            .on_hover_cursor(CursorIcon::Grab);
        self.drag(
            &response,
            surface,
            monitor,
            bounds,
            DragKind::Move,
            commands,
        );
        let modes = match monitor.opcode.as_str() {
            "data_listcontents" => &[][..],
            "data_variable" => &["default", "large", "slider"][..],
            _ => &["default", "large"][..],
        };
        if response.double_clicked() && !modes.is_empty() {
            let next = modes
                .iter()
                .position(|mode| *mode == monitor.mode)
                .map_or(0, |index| (index + 1) % modes.len());
            commands.push(monitor.update(json!({"mode": modes[next]})));
        }
        let menu = response.context_menu(|ui| {
            let labels = [
                ("gui.monitor.contextMenu.default", "normal readout"),
                ("gui.monitor.contextMenu.large", "large readout"),
                ("gui.monitor.contextMenu.slider", "slider"),
            ];
            for (&mode, (id, label)) in modes.iter().zip(labels) {
                // scratch-gui components/menu/menu.jsx renders every `MenuItem` the same; the
                // monitor context menu has no checked item (components/monitor/monitor.jsx:77-102).
                // Keep the previous accent fill for this menu instead of the page's `::selection`.
                ui.visuals_mut().selection.bg_fill = surface.theme.looks_transparent;
                ui.visuals_mut().selection.stroke = Stroke::new(1.0, surface.theme.text_primary);
                if ui
                    .selectable_label(monitor.mode == mode, rw_i18n::t(id, label))
                    .clicked()
                {
                    commands.push(monitor.update(json!({"mode": mode})));
                    ui.close();
                }
            }
            if monitor.mode == "slider" {
                self.slider_range(ui, monitor, commands);
            }
            // containers/monitor.jsx passes onImport/onExport only for list monitors
            // (components/monitor/monitor.jsx:113-131).
            if monitor.mode == "list" {
                if ui
                    .button(rw_i18n::t("gui.monitor.contextMenu.import", "import"))
                    .clicked()
                {
                    commands.push(MonitorCommand {
                        method: "listImport",
                        args: json!([monitor.id]),
                    });
                    ui.close();
                }
                if ui
                    .button(rw_i18n::t("gui.monitor.contextMenu.export", "export"))
                    .clicked()
                {
                    commands.push(MonitorCommand {
                        method: "listExport",
                        args: json!([monitor.id, monitor.list_name(), monitor.value]),
                    });
                    ui.close();
                }
            }
            if ui
                .button(rw_i18n::t("gui.monitor.contextMenu.hide", "hide"))
                .clicked()
            {
                commands.push(monitor.update(json!({"visible": false})));
                ui.close();
            }
        });
        if menu.is_none() {
            self.range = None;
        }
    }

    fn slider_range(&mut self, ui: &mut Ui, monitor: &Monitor, commands: &mut Vec<MonitorCommand>) {
        ui.menu_button(
            rw_i18n::t("gui.monitor.contextMenu.sliderRange", "change slider range"),
            |ui| {
                let (min, max) = self.range.get_or_insert_with(|| {
                    let digits = if monitor.is_discrete { 0 } else { 2 };
                    (
                        format!("{:.*}", digits, monitor.slider_min),
                        format!("{:.*}", digits, monitor.slider_max),
                    )
                });
                ui.label(rw_i18n::t("gui.monitor.sliderRange.min", "Minimum value"));
                ui.text_edit_singleline(min);
                ui.label(rw_i18n::t("gui.monitor.sliderRange.max", "Maximum value"));
                ui.text_edit_singleline(max);
                if let (Ok(lo), Ok(hi)) = (min.trim().parse::<f64>(), max.trim().parse::<f64>())
                    && lo.is_finite()
                    && hi.is_finite()
                    && ui.button("OK").clicked()
                {
                    commands.push(monitor.update(json!({
                        "sliderMin": lo.min(hi),
                        "sliderMax": lo.max(hi),
                        "isDiscrete": !min.contains('.') && !max.contains('.'),
                    })));
                    self.range = None;
                    ui.close();
                }
            },
        );
    }

    fn drag(
        &mut self,
        response: &Response,
        surface: &Surface<'_>,
        monitor: &mut Monitor,
        bounds: MonitorRect,
        kind: DragKind,
        commands: &mut Vec<MonitorCommand>,
    ) {
        if response.drag_started_by(PointerButton::Primary) {
            self.drag = Some(Drag {
                kind,
                start: bounds,
                current: bounds,
            });
        }
        let Some(drag) = self.drag.as_mut().filter(|drag| drag.kind == kind) else {
            return;
        };
        let stage_size = surface.stage.size() / surface.scale;
        if let Some(delta) = response.total_drag_delta() {
            let delta = delta / surface.scale;
            let start = drag.start;
            match kind {
                DragKind::Move => {
                    drag.current.x = (start.x + f64::from(delta.x))
                        .clamp(0.0, (f64::from(stage_size.x) - bounds.width).max(0.0));
                    drag.current.y = (start.y + f64::from(delta.y))
                        .clamp(0.0, (f64::from(stage_size.y) - bounds.height).max(0.0));
                }
                DragKind::Resize => {
                    let max_w = f64::from(stage_size.x).max(MIN_LIST_WIDTH);
                    let max_h = f64::from(stage_size.y).max(MIN_LIST_HEIGHT);
                    drag.current.width = (start.width + f64::from(delta.x))
                        .clamp(MIN_LIST_WIDTH, max_w)
                        .round();
                    drag.current.height = (start.height + f64::from(delta.y))
                        .clamp(MIN_LIST_HEIGHT, max_h)
                        .round();
                }
            }
            response.ctx.request_repaint();
        }
        if response.drag_stopped() || !response.is_pointer_button_down_on() {
            let end = drag.current;
            let start = drag.start;
            self.drag = None;
            if start == end {
                return;
            }
            let fields = match kind {
                DragKind::Move => {
                    let (x, y) = (end.x.round(), end.y.round());
                    monitor.x = Some(x);
                    monitor.y = Some(y);
                    json!({"x": x, "y": y})
                }
                DragKind::Resize => {
                    monitor.width = end.width;
                    monitor.height = end.height;
                    json!({"width": end.width, "height": end.height})
                }
            };
            commands.push(monitor.update(fields));
        }
    }
}

pub(super) struct ListUi<'a, 'b> {
    pub ui: &'a mut Ui,
    pub surface: &'a Surface<'b>,
    pub shapes: &'a mut Vec<Shape>,
    pub commands: &'a mut Vec<MonitorCommand>,
}

impl ListUi<'_, '_> {
    pub fn show(
        &mut self,
        view: &mut MonitorUi,
        monitor: &mut Monitor,
        bounds: MonitorRect,
        header: f32,
        footer: f32,
    ) {
        let surface = self.surface;
        let rect = surface.rect(bounds);
        let scale = surface.scale;
        let font_scale = surface.font_scale();
        let body = Rect::from_min_max(
            pos2(
                rect.left() + BORDER * scale.x,
                (rect.top() + header).min(rect.bottom()),
            ),
            pos2(rect.right() - BORDER * scale.x, rect.bottom() - footer),
        );
        let footer_rect = Rect::from_min_max(pos2(rect.left(), body.bottom()), rect.max);
        let editable = surface.editor && !surface.blocked;
        let items = monitor.value.as_array().map_or(&[][..], Vec::as_slice);
        let controls_font = TextStyle::gui(FONT * font_scale).bold().egui_id();
        let text_color = surface.theme.text_primary;
        // components/monitor/list-monitor.jsx:35-44 renders `length {length}` inside
        // `.footer-length { text-align: center }`; `.list-footer` justifies its three
        // children with `space-between` (monitor.css:123-133,186-188).
        let footer_text = self.ui.painter().layout_no_wrap(
            format!("length {}", items.len()),
            controls_font.clone(),
            text_color,
        );
        self.shapes.push(super::center_text(
            footer_rect.center(),
            footer_text,
            text_color,
        ));

        // The `.add-button` / `.resize-handle` glyphs sit on the footer's 3px content
        // edge (`monitor.css:123-133`); `.add-button` has `margin-right: 3px` and
        // `.resize-handle` `margin-left: 3px` (`monitor.css:176-184`).
        if surface.editor && footer_rect.is_positive() {
            let content = footer_rect.shrink2(vec2(PADDING * scale.x, 0.0));
            let add_glyph =
                self.ui
                    .painter()
                    .layout_no_wrap("+".into(), controls_font.clone(), text_color);
            let resize_glyph =
                self.ui
                    .painter()
                    .layout_no_wrap("=".into(), controls_font.clone(), text_color);
            let glyph_y = footer_rect.center().y - add_glyph.size().y * 0.5;
            // `.add-button { margin-right: 3px }` / `.resize-handle { margin-left: 3px }`
            // (monitor.css:176-179) are part of the button spacing, not the glyph edge.
            let add_x = content.left();
            let resize_x = content.right() - resize_glyph.size().x;
            for (glyph, x) in [(&add_glyph, add_x), (&resize_glyph, resize_x)] {
                self.shapes
                    .push(Shape::galley(pos2(x, glyph_y), glyph.clone(), text_color));
            }
            let add_rect = Rect::from_min_max(
                footer_rect.min,
                pos2(add_x + add_glyph.size().x, footer_rect.bottom()),
            );
            let resize_rect =
                Rect::from_min_max(pos2(resize_x, footer_rect.top()), footer_rect.max);
            if editable
                && self
                    .ui
                    .interact(add_rect, self.ui.scope_id().with("add"), Sense::click())
                    .on_hover_cursor(CursorIcon::PointingHand)
                    .clicked()
            {
                self.commands
                    .push(list_command(&monitor.id, "insert", items.len(), ""));
                view.edit = Some(new_edit(items.len(), String::new()));
            }
            if editable {
                let resize = self
                    .ui
                    .interact(
                        resize_rect,
                        self.ui.scope_id().with("resize"),
                        Sense::drag(),
                    )
                    .on_hover_cursor(CursorIcon::ResizeNwSe);
                // The footer uses the current model value while the list is resized.
                view.drag(
                    &resize,
                    surface,
                    monitor,
                    bounds,
                    DragKind::Resize,
                    self.commands,
                );
            }
        }
        if !body.is_positive() {
            return;
        }
        let items = monitor.value.as_array().map_or(&[][..], Vec::as_slice);
        if items.is_empty() {
            // components/monitor/monitor.css:135-139 `.list-empty`: the element also
            // carries `.list-row`, so it is a 24px `align-items: center` flex row with
            // 5px padding (measured: text box at 5..19 inside the row).
            let text = self.ui.painter().layout_no_wrap(
                "(empty)".into(),
                TextStyle::gui(FONT * font_scale).egui_id(),
                text_color,
            );
            let center = pos2(
                body.center().x,
                body.top() + LIST_ROW_HEIGHT * scale.y * 0.5,
            );
            self.shapes
                .push(super::center_text(center, text, text_color));
            return;
        }

        let mut body_ui = self
            .ui
            .new_child(UiBuilder::new().id_salt("list").max_rect(body));
        body_ui.set_clip_rect(body_ui.clip_rect().intersect(body));
        body_ui.spacing_mut().item_spacing = Vec2::ZERO;
        let mut scroll = egui::ScrollArea::vertical()
            .max_height(body.height())
            .min_scrolled_height(0.0)
            .content_margin(egui::Margin::ZERO)
            .auto_shrink([false, false]);
        if surface.blocked {
            scroll = scroll.scroll_source(egui::scroll_area::ScrollSource::NONE);
        }
        let row_height = LIST_ROW_HEIGHT * scale.y;
        if let Some(edit) = &view.edit
            && edit.focus
            && edit.index < items.len()
        {
            let current = view.scroll_offset.unwrap_or_default();
            let row_top = edit.index as f32 * row_height;
            let bottom = (row_top + row_height - body.height()).min(row_top);
            scroll = scroll.vertical_scroll_offset(current.clamp(bottom, row_top).max(0.0));
        } else if view.scroll_offset.is_none() {
            scroll = scroll.vertical_scroll_offset(0.0);
        }
        let color = monitor.color();
        let output =
            scroll
                .id_salt("rows")
                .show_rows(&mut body_ui, row_height, items.len(), |ui, rows| {
                    if let Some(edit) = &view.edit
                        && !edit.focus
                        && !rows.contains(&edit.index)
                    {
                        commit_edit(self.commands, &monitor.id, edit);
                        view.edit = None;
                    }
                    let edit_index = view.edit.as_ref().map(|edit| edit.index);
                    for index in rows {
                        let (row, _) = ui.allocate_exact_size(
                            vec2(ui.available_width(), row_height),
                            Sense::hover(),
                        );
                        // `components/monitor/monitor.css:107-111`: `.list-index` is a
                        // shrink-to-fit box, so each row's number is measured on its own.
                        let index_glyph = ui.painter().layout_no_wrap(
                            (index + 1).to_string(),
                            controls_font.clone(),
                            text_color,
                        );
                        // components/monitor/monitor.css:97-121: `.list-row` pads 2px,
                        // `.list-index` is shrink-to-fit with 3px side margins, and
                        // `.list-value` grows behind its own 3px margins.
                        let index_w = index_glyph.size().x / scale.x;
                        let (index_left, value_left) = list_row_offsets(index_w);
                        let value_width = list_value_width(row.width() / scale.x, index_w);
                        let value = Rect::from_min_size(
                            pos2(
                                row.left() + value_left * scale.x,
                                row.center().y - LIST_VALUE_HEIGHT * scale.y * 0.5,
                            ),
                            vec2(value_width * scale.x, LIST_VALUE_HEIGHT * scale.y),
                        );
                        ui.painter().galley(
                            pos2(
                                row.left() + index_left * scale.x,
                                row.center().y - index_glyph.size().y * 0.5,
                            ),
                            index_glyph,
                            text_color,
                        );
                        let item = value_text(&items[index]);
                        if editable
                            && edit_index == Some(index)
                            && view.edit.as_ref().is_some_and(|edit| edit.index == index)
                        {
                            let edit = view.edit.as_mut().unwrap();
                            if !self.edit_row(ui, &monitor.id, value, edit, items) {
                                view.edit = None;
                            } else if edit.focus {
                                // A newly selected item requests focus on the next frame.
                                ui.ctx().request_repaint();
                            }
                        } else {
                            let background = ui.painter().with_clip_rect(value);
                            let radius = (RADIUS * font_scale).round() as u8;
                            background.rect_filled(value, radius, color);
                            background.rect_stroke(
                                value,
                                radius,
                                Stroke::new(
                                    BORDER * font_scale,
                                    surface.theme.ui_black_transparent,
                                ),
                                StrokeKind::Inside,
                            );
                            // components/monitor/monitor.css:149-156 `.value-inner`
                            // pads `3px 5px` inside `.list-value`'s 1px border, and its
                            // 22px `min-height` carries the rest of the row height.
                            background.text(
                                pos2(
                                    value.left() + (BORDER + LIST_VALUE_INNER_PADDING) * scale.x,
                                    value.top() + (BORDER + PADDING) * scale.y,
                                ),
                                Align2::LEFT_TOP,
                                &item,
                                TextStyle::gui(FONT * font_scale).egui_id(),
                                Color32::WHITE,
                            );
                            if editable
                                && ui
                                    .interact(
                                        value,
                                        ui.scope_id().with(("item", index)),
                                        Sense::click(),
                                    )
                                    .clicked()
                            {
                                if let Some(edit) = &view.edit {
                                    commit_edit(self.commands, &monitor.id, edit);
                                }
                                view.edit = Some(new_edit(index, item));
                                ui.ctx().request_repaint();
                            }
                        }
                    }
                });
        view.scroll_offset = Some(output.state.clamped_offset().y);
    }

    fn edit_row(
        &mut self,
        ui: &mut Ui,
        id: &str,
        rect: Rect,
        edit: &mut ListEdit,
        items: &[Value],
    ) -> bool {
        let scale = self.surface.scale;
        let text_color = self.surface.theme.text_primary;
        let font = TextStyle::gui(FONT * self.surface.font_scale()).egui_id();
        let remove = Rect::from_min_max(
            pos2(rect.right() - LIST_REMOVE_WIDTH * scale.x, rect.top()),
            rect.max,
        );
        let input = Rect::from_min_max(rect.min, pos2(remove.left(), rect.bottom()));
        let input_id = ui.scope_id().with(("list_edit", edit.index));
        let just_focused = std::mem::take(&mut edit.focus);
        if just_focused {
            ui.memory_mut(|memory| memory.request_focus(input_id));
            let mut state = egui::TextEdit::load_state(ui.ctx(), input_id).unwrap_or_default();
            state
                .cursor
                .set_char_range(Some(egui::text::CCursorRange::two(
                    egui::text::CCursor::new(0),
                    egui::text::CCursor::new(edit.text.chars().count()),
                )));
            state.store(ui.ctx(), input_id);
        }
        ui.painter()
            .rect_filled(rect, RADIUS as u8, self.surface.theme.ui_primary);
        let response = ui.put(
            input,
            egui::TextEdit::singleline(&mut edit.text)
                .id(input_id)
                .desired_width(input.width())
                .min_size(input.size())
                .margin(egui::Margin::ZERO)
                .font(font.clone())
                .text_color(text_color)
                .frame(egui::Frame::NONE),
        );
        ui.painter().text(
            remove.center(),
            Align2::CENTER_CENTER,
            "×",
            font,
            text_color,
        );
        let remove_response = ui
            .interact(
                remove,
                ui.scope_id().with(("remove", edit.index)),
                Sense::click(),
            )
            .on_hover_cursor(CursorIcon::PointingHand);
        if remove_response.is_pointer_button_down_on()
            && ui.input(|input| input.pointer.primary_pressed())
        {
            self.commands
                .push(list_command(id, "remove", edit.index, ""));
            response.surrender_focus();
            return false;
        }

        let (enter, escape, next, previous, shift) = ui.input(|input| {
            let shift = input.modifiers.shift;
            let tab = input.key_pressed(Key::Tab);
            (
                input.key_pressed(Key::Enter),
                input.key_pressed(Key::Escape),
                input.key_pressed(Key::ArrowDown) || (tab && !shift),
                input.key_pressed(Key::ArrowUp) || (tab && shift),
                shift,
            )
        });
        if !just_focused
            && (enter || escape || next || previous)
            && (response.has_focus() || response.lost_focus())
        {
            commit_edit(self.commands, id, edit);
            let count = items.len();
            if enter {
                let index = (edit.index + usize::from(!shift)).min(count);
                self.commands.push(list_command(id, "insert", index, ""));
                *edit = new_edit(index, String::new());
            } else if next || previous {
                let index = if previous {
                    (edit.index + count - 1) % count
                } else {
                    (edit.index + 1) % count
                };
                let text = if index == edit.index {
                    edit.text.clone()
                } else {
                    value_text(&items[index])
                };
                *edit = new_edit(index, text);
            }
            response.surrender_focus();
            !escape
        } else if response.lost_focus() {
            commit_edit(self.commands, id, edit);
            false
        } else {
            true
        }
    }
}

fn list_command(id: &str, operation: &str, index: usize, value: &str) -> MonitorCommand {
    MonitorCommand {
        method: "editStageMonitorList",
        args: json!([id, operation, index, value]),
    }
}

fn new_edit(index: usize, original: String) -> ListEdit {
    ListEdit {
        index,
        text: original.clone(),
        original,
        focus: true,
    }
}

fn commit_edit(commands: &mut Vec<MonitorCommand>, id: &str, edit: &ListEdit) {
    if edit.text != edit.original {
        commands.push(list_command(id, "replace", edit.index, &edit.text));
    }
}
