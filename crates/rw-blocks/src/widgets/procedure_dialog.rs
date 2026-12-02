use super::*;
use crate::definitions::Shape;
use crate::geometry::{NOTCH_HEIGHT, Outline, STACK_HEIGHT};

/// `.workspace` uses Scratch Blocks' `startScale: 0.9`.
// scratch-gui containers/custom-procedures.jsx:155-160
const PREVIEW_SCALE: f32 = 0.9;
/// `.large .close-icon { width: 0.75rem; height: 0.75rem; }` = 12px.
// scratch-gui components/close-button/close-button.css:63-65
const CLOSE_ICON_BOX: f32 = 12.0;
/// `icon--close.svg`: `viewBox="0 0 7.48 7.48"`, white 2px round stroke, arms end at 1 / 6.48.
// scratch-gui components/close-button/icon--close.svg
const CLOSE_ICON_VIEWBOX: f32 = 7.48;
const CLOSE_ICON_STROKE: f32 = 2.0;
const CLOSE_ICON_INSET: f32 = 1.0;
/// `getBorderRadius() + 0.5` for text inputs (`TEXT_FIELD_CORNER_RADIUS = 4wu`) and
/// number inputs (`NUMBER_FIELD_CORNER_RADIUS = 16wu`).
// scratch-blocks core/field_textinput.js:509-519, core/block_render_svg_vertical.js:383-389,555-568
const TEXT_FIELD_RADIUS: f32 = 4.5;
const NUMBER_FIELD_RADIUS: f32 = 16.5;
/// `.blocklyWidgetDiv.fieldTextInput { box-shadow: 0 0 0 4px $colour_fieldShadow }`.
// scratch-blocks core/field_textinput.js:295, core/css.js:280-283
const FIELD_SHADOW_SPREAD: f32 = 4.0;
/// Chromium's default form-control accent for an unstyled checkbox.
const ACCENT_BLUE: Color32 = Color32::from_rgb(0x00, 0x75, 0xFF);

impl Editor {
    pub(super) fn show_procedure_dialog(
        &mut self,
        ui: &egui::Ui,
        theme: &Theme,
        procedure: &mut Procedure,
    ) -> (bool, bool) {
        let id = WidgetId::unique((&self.instance_key, "procedure-dialog"));
        let screen = ui.ctx().content_rect();
        let width = 700.0_f32.min(screen.width() - 8.0).max(1.0);
        let area = egui::Modal::default_area(id)
            .anchor(Align2::CENTER_TOP, vec2(0.0, 50.0))
            .fade_in(false);
        let frame = Frame::NONE
            .stroke(Stroke::new(4.0, theme.ui_white_transparent))
            .corner_radius(8);
        let response = egui::Modal::new(id)
            .area(area)
            .frame(frame)
            .backdrop_color(theme.ui_modal_overlay)
            .show(ui.ctx(), |ui| {
                ui.spacing_mut().item_spacing = Vec2::ZERO;
                let (rect, _) = ui.allocate_exact_size(vec2(width, 523.0), Sense::hover());
                let header = Rect::from_min_size(rect.min, vec2(width, 50.0));
                ui.painter().rect_filled(
                    header,
                    egui::CornerRadius {
                        nw: 4,
                        ne: 4,
                        ..Default::default()
                    },
                    theme.ui_modal_header_background,
                );
                let title = rw_i18n::t("gui.customProcedures.myblockModalTitle", "Make a Block");
                // `.header-item-title { letter-spacing: 0.4px }`.
                // scratch-gui components/modal/modal.css:100-107
                dialog_text(
                    ui,
                    header.center(),
                    &title,
                    TextStyle::gui(16.0).letter_spacing(0.4),
                    theme.ui_modal_header_foreground,
                );
                let close_center = header.right_center() - vec2(30.0, 0.0);
                let close_rect = Rect::from_center_size(close_center, Vec2::splat(28.0));
                let close = ui
                    .interact(close_rect, id.with("close"), Sense::click())
                    .on_hover_cursor(egui::CursorIcon::PointingHand);
                let shadow = if close.hovered() { 4.0 } else { 2.0 };
                let radius = if close.hovered() { 15.4 } else { 14.0 };
                // `background-color` and `box-shadow: 0 0 0 2px` (4px on hover) use the same
                // `$ui-black-transparent`, so they are one circle of radius `14 + ring`; two
                // shapes would leave a seam between the fill's and the ring's AA edges.
                // scratch-gui components/close-button/close-button.css:18-20,36-38
                ui.painter().circle_filled(
                    close_center,
                    radius + shadow,
                    theme.ui_black_transparent,
                );
                // The icon is a `+` rotated 45deg by `.close-icon { transform: rotate(45deg) }`;
                // draw the resulting X at the icon's arm endpoints.
                // scratch-gui components/close-button/close-button.css:50-54
                let icon_scale = CLOSE_ICON_BOX / CLOSE_ICON_VIEWBOX;
                let arm = (CLOSE_ICON_VIEWBOX / 2.0 - CLOSE_ICON_INSET) * icon_scale;
                let half = arm * std::f32::consts::FRAC_1_SQRT_2;
                let cross = Stroke::new(
                    CLOSE_ICON_STROKE * icon_scale,
                    theme.ui_modal_header_foreground,
                );
                let offset = vec2(half, half);
                ui.painter()
                    .line_segment([close_center - offset, close_center + offset], cross);
                ui.painter().line_segment(
                    [
                        close_center + vec2(-half, half),
                        close_center + vec2(half, -half),
                    ],
                    cross,
                );

                let preview = Rect::from_min_size(header.left_bottom(), vec2(width, 200.0));
                ui.painter().rect_filled(preview, 0.0, theme.ui_primary);
                // The workspace SVG's `.blocklyMainBackground` rect is filled with
                // `$ui-primary` (custom-procedures.css:34-36) and stroked with a 1px
                // `#c6c6c6` inside the viewport; the stroke straddles the SVG edge, so only
                // half of it lands on screen: 50% #c6c6c6 over #e6f0ff = #d6dbe3.
                // scratch-blocks core/css.js:737-740
                ui.painter().rect_stroke(
                    preview,
                    0.0,
                    Stroke::new(1.0, Color32::from_rgba_unmultiplied(0xC6, 0xC6, 0xC6, 128)),
                    StrokeKind::Inside,
                );
                let enter = self.draw_procedure_preview(ui, preview, procedure, theme);

                let body = Rect::from_min_max(preview.left_bottom(), rect.max);
                ui.painter().rect_filled(
                    body,
                    egui::CornerRadius {
                        sw: 4,
                        se: 4,
                        ..Default::default()
                    },
                    theme.ui_modal_background,
                );
                let inset = 36.0_f32.min(width * 0.1);
                let content = body.shrink2(vec2(inset, 24.0));
                let card_width = ((content.width() - 32.0) / 3.0).max(1.0);
                for (i, (label_id, label, detail_id, detail, icon)) in [
                    (
                        "gui.customProcedures.addAnInputNumberText",
                        "Add an input",
                        "gui.customProcedures.numberTextType",
                        "number or text",
                        rw_theme::gui_asset!("components/custom-procedures/icon--text-input.svg"),
                    ),
                    (
                        "gui.customProcedures.addAnInputBoolean",
                        "Add an input",
                        "gui.customProcedures.booleanType",
                        "boolean",
                        rw_theme::gui_asset!(
                            "components/custom-procedures/icon--boolean-input.svg"
                        ),
                    ),
                    (
                        "gui.customProcedures.addALabel",
                        "Add a label",
                        "",
                        "",
                        rw_theme::gui_asset!("components/custom-procedures/icon--label.svg"),
                    ),
                ]
                .into_iter()
                .enumerate()
                {
                    let card = Rect::from_min_size(
                        content.min + vec2(i as f32 * (card_width + 16.0), 0.0),
                        vec2(card_width, 132.0),
                    );
                    let response = ui
                        .interact(card, id.with(("add", i)), Sense::click())
                        .on_hover_cursor(egui::CursorIcon::PointingHand);
                    if response.hovered() {
                        ui.painter()
                            .rect_filled(card.expand(4.0), 12.0, theme.looks_transparent);
                    }
                    ui.painter().rect(
                        card,
                        8.0,
                        theme.ui_white,
                        Stroke::new(
                            2.0,
                            if response.hovered() {
                                theme.looks_secondary
                            } else {
                                theme.ui_black_transparent
                            },
                        ),
                        StrokeKind::Inside,
                    );
                    image(
                        ui.painter(),
                        icon,
                        Rect::from_center_size(
                            card.center_top() + vec2(0.0, 42.0),
                            vec2(48.0 * 50.0 / 43.0, 48.0),
                        ),
                    );
                    #[cfg(target_arch = "wasm32")]
                    if i == 2 {
                        // The SVG loader lacks the browser's Helvetica Neue.
                        dialog_text(
                            ui,
                            card.center_top() + vec2(0.0, 41.0),
                            "text",
                            TextStyle::gui(12.0 * 48.0 / 49.0).bold(),
                            Color32::WHITE,
                        );
                    }
                    dialog_text(
                        ui,
                        card.center_top() + vec2(0.0, 86.5),
                        &rw_i18n::t(label_id, label),
                        TextStyle::gui(16.0).bold(),
                        theme.ui_modal_foreground,
                    );
                    if !detail_id.is_empty() {
                        dialog_text(
                            ui,
                            card.center_top() + vec2(0.0, 105.0),
                            &rw_i18n::t(detail_id, detail),
                            TextStyle::gui(16.0),
                            theme.ui_modal_foreground,
                        );
                    }
                    if response.clicked() {
                        // scratch-blocks blocks_vertical/procedures.js:664-693 uses English
                        // defaults. Procedure serialization supplies the separating space.
                        let new_part = match i {
                            0 | 1 => Part::Input {
                                kind: if i == 0 { 's' } else { 'b' },
                                name: if i == 0 { "number or text" } else { "boolean" }.into(),
                                id: self.new_id(),
                            },
                            _ => Part::Label("label text".into()),
                        };
                        let insert_after = self
                            .addon_settings
                            .as_deref()
                            .is_some_and(rw_addons::SettingsStore::insert_custom_inputs_after);
                        let insert_at = if insert_after {
                            procedure
                                .selected_part
                                .map_or(procedure.parts.len(), |sel| {
                                    (sel + 1).min(procedure.parts.len())
                                })
                        } else {
                            procedure.parts.len()
                        };
                        procedure.parts.insert(insert_at, new_part);
                        procedure.focus_part = Some(insert_at);
                        procedure.selected_part = Some(insert_at);
                    }
                }

                let checkbox =
                    Rect::from_min_size(content.min + vec2(3.0, 151.0), Vec2::splat(13.0));
                let label = rw_i18n::t(
                    "gui.customProcedures.runWithoutScreenRefresh",
                    "Run without screen refresh",
                );
                let label_style = TextStyle::gui(16.0);
                let label_width = rw_theme::text::measure(ui.ctx(), &label, label_style).x;
                let mut checkbox_target = checkbox.expand(3.0);
                checkbox_target.extend_with_x(checkbox.right() + 3.0 + label_width);
                if ui
                    .interact(checkbox_target, id.with("warp"), Sense::click())
                    .on_hover_cursor(egui::CursorIcon::PointingHand)
                    .clicked()
                {
                    procedure.warp = !procedure.warp;
                }
                // `components/custom-procedures/custom-procedures.css:13-15` only adds a
                // 3px margin, so TurboWarp keeps Chromium's native checkbox: a 13x13
                // control with a `#767676` border, white fill and 2px radius. Dark mode
                // (`color-scheme: dark`, lib/themes/gui/dark.js:2) paints a dark fill.
                if procedure.warp {
                    // Chromium's native checked accent (no `accent-color` is set).
                    ui.painter()
                        .rect(checkbox, 2.0, ACCENT_BLUE, Stroke::NONE, StrokeKind::Inside);
                    ui.painter().add(egui::Shape::line(
                        vec![
                            checkbox.min + vec2(3.0, 7.0),
                            checkbox.min + vec2(5.5, 9.5),
                            checkbox.min + vec2(10.0, 4.0),
                        ],
                        Stroke::new(1.5, Color32::WHITE),
                    ));
                } else {
                    let (fill, border) = if theme.mode == rw_theme::Mode::Dark {
                        (theme.input_background, Color32::from_rgb(0x8E, 0x8E, 0x8E))
                    } else {
                        (Color32::WHITE, Color32::from_rgb(0x76, 0x76, 0x76))
                    };
                    ui.painter().rect(
                        checkbox,
                        2.0,
                        fill,
                        Stroke::new(1.0, border),
                        StrokeKind::Inside,
                    );
                }
                render::paint_text(
                    ui.painter(),
                    // The `<label>`'s inline line box puts the 16px text one pixel below the
                    // 13px control's centre: in the reference capture the control spans
                    // y 479..491 and the text ink y 480..491.
                    // scratch-gui components/custom-procedures/custom-procedures.css:20-23
                    checkbox.right_center() + vec2(3.0, 1.0),
                    Align2::LEFT_CENTER,
                    &label,
                    label_style,
                    theme.ui_modal_foreground,
                );

                let ok = rw_i18n::t("gui.customProcedures.ok", "OK");
                let cancel = rw_i18n::t("gui.customProcedures.cancel", "Cancel");
                let style = TextStyle::gui(13.6).bold();
                let ok_width = rw_theme::text::measure(ui.ctx(), &ok, style).x + 32.0;
                let cancel_width = rw_theme::text::measure(ui.ctx(), &cancel, style).x + 34.0;
                // Both buttons are inline-blocks on one baseline: `.ok-button` sets
                // `border: $looks-secondary`, an invalid shorthand, so it renders without a
                // border and sits 1px inside the `Cancel` box (reference capture: Cancel
                // y 512..552, OK y 513..551).
                // scratch-gui components/custom-procedures/custom-procedures.css:67-90
                let ok_rect = Rect::from_min_size(
                    pos2(content.right() - ok_width, content.bottom() - 40.0),
                    vec2(ok_width, 39.0),
                );
                let cancel_rect = Rect::from_min_size(
                    pos2(ok_rect.left() - 8.0 - cancel_width, ok_rect.top() - 1.0),
                    vec2(cancel_width, 41.0),
                );
                ui.painter()
                    .rect_filled(ok_rect, 4.0, theme.looks_secondary);
                ui.painter().rect(
                    cancel_rect,
                    4.0,
                    Color32::WHITE,
                    Stroke::new(1.0, theme.ui_black_transparent),
                    StrokeKind::Inside,
                );
                dialog_text(ui, ok_rect.center(), &ok, style, Color32::WHITE);
                dialog_text(ui, cancel_rect.center(), &cancel, style, Color32::BLACK);
                // Tab order: Cancel before OK (matching scratch-gui custom-procedures.jsx).
                let cancel_clicked = ui
                    .interact(cancel_rect, id.with("cancel"), Sense::click())
                    .on_hover_cursor(egui::CursorIcon::PointingHand)
                    .clicked();
                let ok_clicked = ui
                    .interact(ok_rect, id.with("ok"), Sense::click())
                    .on_hover_cursor(egui::CursorIcon::PointingHand)
                    .clicked();
                (enter || ok_clicked, close.clicked() || cancel_clicked)
            });
        (
            response.inner.0,
            response.inner.1 || response.should_close(),
        )
    }

    fn draw_procedure_preview(
        &self,
        ui: &mut egui::Ui,
        preview: Rect,
        procedure: &mut Procedure,
        theme: &Theme,
    ) -> bool {
        let id = WidgetId::unique((&self.instance_key, "procedure-dialog"));
        let palette = Palette::new(
            theme,
            self.options.dark_blocks || theme.blocks == BlockTheme::Dark,
            self.options.high_contrast_blocks || theme.blocks == BlockTheme::HighContrast,
        );
        let colors = palette.category("more");
        // Argument editors are shadow blocks with `colour = Blockly.Colours.textField`
        // for primary/secondary/tertiary/quaternary; the declaration's label editor is a
        // non-shadow text field whose pill is the block's tertiary colour.
        // scratch-blocks blocks_vertical/procedures.js:879-890,998-1035
        let text_field_bg = palette.get("textField");
        let text_field_fg = palette.get("textFieldText");
        let field_shadow = match palette.get("fieldShadow") {
            Color32::TRANSPARENT => Color32::from_rgba_unmultiplied(255, 255, 255, 77),
            color => color,
        };
        let scale = PREVIEW_SCALE;
        let style = TextStyle::new(Font::Blocks, 16.0 * scale).weight(Weight::Medium);
        let fields: Vec<_> = procedure
            .parts
            .iter()
            .map(|part| {
                let (name, padding) = match part {
                    Part::Label(name) => (name, 22.0),
                    Part::Input {
                        name, kind: 'b', ..
                    } => (name, 46.0),
                    Part::Input { name, .. } => (name, 30.0),
                };
                let text = rw_theme::text::measure(ui.ctx(), name, style).x / scale;
                // The declaration's label editor draws a `box_` around its text
                // (`updateWidth` adds `2 * BOX_FIELD_PADDING = 16`); argument editors are
                // shadow reporters, so the field is just the text plus
                // `EDITABLE_FIELD_PADDING = 6` and the block adds the output-shape
                // padding (round 3wu, hexagon 5wu per side).
                // scratch-blocks core/field.js:483-493, core/block_render_svg_vertical.js:448-457
                let field_box = if matches!(part, Part::Label(_)) {
                    text + 22.0
                } else {
                    text + 6.0
                };
                ((text + padding).max(40.0), field_box)
            })
            .collect();
        // Statement row: `INPUT_AND_FIELD_MIN_X = 48` bumps the first editable label field,
        // a leading value input starts at `SEP_SPACE_X = 8`, fields are separated by 8, and
        // `MIN_BLOCK_X` = 64 is the minimum width.
        // scratch-blocks core/block_render_svg_vertical.js:57,45,409,713-718,1294-1318
        let lead = if matches!(procedure.parts.first(), Some(Part::Label(_))) {
            48.0
        } else {
            8.0
        };
        let width =
            (lead + fields.iter().map(|(cell, _)| *cell).sum::<f32>() + fields.len() as f32 * 8.0)
                .max(64.0);
        let height = STACK_HEIGHT + NOTCH_HEIGHT;
        let scaled_size = vec2(width, height) * scale;
        let painter = ui.painter().with_clip_rect(preview);
        // The declaration editor uses Scratch Blocks' 0.9 workspace scale.
        let mut start = preview.min + (preview.size() * scale - scaled_size) / 2.0;
        if scaled_size.x > preview.width() {
            // `dx = metrics.viewWidth - mutationRoot.width - x` mixes workspace units
            // (`mutationRoot.width`) with CSS pixels (`metrics.viewWidth`), so the
            // right-hand side settles at `viewWidth * scale`.
            // scratch-gui containers/custom-procedures.jsx:102-110
            start.x = preview.left() + preview.width() * scale - scaled_size.x;
        }
        let content = Rect::from_min_size((start - preview.min).to_pos2(), scaled_size);
        procedure.pan = preview_scrollbars(ui, id, preview, content, procedure.pan, palette);
        let origin = start + procedure.pan;
        let view = View {
            origin,
            zoom: scale,
        };
        let outline = Outline {
            size: vec2(width, STACK_HEIGHT),
            shape: Shape::Stack,
            mouths: Vec::new(),
            define_hat: false,
            rtl: rw_i18n::is_rtl(),
            scale: rw_addons::theme::ShapeScale::DEFAULT,
            cat_ears: false,
        };
        let path: Vec<_> = outline
            .points()
            .into_iter()
            .map(|point| view.point(point))
            .collect();
        let mut mesh = egui::Mesh::default();
        layout::tessellate(
            &mut mesh,
            &path,
            Vec2::ZERO,
            colors[0],
            Stroke::new(scale, colors[2]),
        );
        painter.add(egui::Shape::mesh(mesh));

        let reorder_enabled = self
            .addon_settings
            .as_deref()
            .is_some_and(rw_addons::SettingsStore::reorder_custom_inputs);
        let hover = ui.ctx().pointer_hover_pos();
        let mut left = lead;
        let mut remove = None;
        let mut shift: Option<(usize, usize)> = None;
        let part_count = procedure.parts.len();
        let focus_part = procedure.focus_part.take();
        if procedure.selected_part.is_some_and(|sel| sel >= part_count) {
            procedure.selected_part = part_count.checked_sub(1);
        }
        for (index, (part, (width, box_width))) in
            procedure.parts.iter_mut().zip(fields).enumerate()
        {
            let field = view.rect(Rect::from_min_size(pos2(left, 8.0), vec2(width, 32.0)));
            left += width + 8.0;
            let part_id = id.with(("part", index));
            let has_edit_focus =
                focus_part == Some(index) || ui.memory(|memory| memory.has_focus(part_id));
            if has_edit_focus {
                procedure.selected_part = Some(index);
            }
            let active = has_edit_focus || procedure.selected_part == Some(index);
            let focused = has_edit_focus;
            let is_label = matches!(part, Part::Label(_));
            let (name, shape) = match part {
                Part::Label(name) => (name, None),
                Part::Input {
                    name, kind: 'b', ..
                } => (name, Some(Shape::Boolean)),
                Part::Input { name, .. } => (name, Some(Shape::Round)),
            };
            let field_bg = if is_label { colors[2] } else { text_field_bg };
            let field_fg = if is_label && !focused {
                // `.blocklyEditableText>.blocklyEditableLabel { fill: #fff }`
                // scratch-blocks core/css.js:479-489
                Color32::WHITE
            } else {
                text_field_fg
            };
            // In edit mode the HTML input overlays the field: `resizeEditor_` makes the
            // widget div 1px (unscaled) wider/taller, adds `getBorderRadius() + 0.5`, and
            // `showEditor_` adds a 4px `$colour_fieldShadow` box-shadow.
            // scratch-blocks core/field_textinput.js:295,509-530
            let widget = Rect::from_center_size(
                field.center(),
                vec2((box_width + 1.0) * scale, (32.0 + 1.0) * scale),
            );
            let widget_radius = if shape == Some(Shape::Round) {
                NUMBER_FIELD_RADIUS * scale
            } else {
                TEXT_FIELD_RADIUS * scale
            };
            if focused && shape != Some(Shape::Boolean) {
                painter.rect_filled(
                    widget.expand(FIELD_SHADOW_SPREAD * scale),
                    widget_radius + FIELD_SHADOW_SPREAD * scale,
                    field_shadow,
                );
            }
            if shape == Some(Shape::Boolean) {
                let outline = Outline {
                    size: field.size(),
                    shape: Shape::Boolean,
                    mouths: Vec::new(),
                    define_hat: false,
                    rtl: false,
                    scale: rw_addons::theme::ShapeScale::DEFAULT,
                    cat_ears: false,
                };
                let mut mesh = egui::Mesh::default();
                layout::tessellate(
                    &mut mesh,
                    &outline.points(),
                    field.min.to_vec2(),
                    field_bg,
                    Stroke::NONE,
                );
                painter.add(egui::Shape::mesh(mesh));
            } else if focused {
                // The editor is the `blocklyWidgetDiv` overlay: `.blocklyHtmlInput` fills it
                // with `$colour_textField` and `resizeEditor_` sets its 1px border to the
                // source block's tertiary colour (the argument editors are shadows of
                // `Colours.textField`, so only the declaration label shows the category hue).
                // scratch-blocks core/css.js:721-735, core/field_textinput.js:509-521
                let outline = if is_label { colors[2] } else { field_bg };
                painter.rect(
                    widget,
                    widget_radius,
                    text_field_bg,
                    Stroke::new(scale, outline),
                    StrokeKind::Inside,
                );
            } else {
                let radius = if shape == Some(Shape::Round) {
                    16.0 * scale
                } else {
                    0.0
                };
                painter.rect(
                    field,
                    radius,
                    field_bg,
                    Stroke::new(scale, field_bg),
                    StrokeKind::Outside,
                );
            }
            if field.intersects(preview) {
                // The dialog opens with the last editor focused and its whole value selected
                // (`focusLastEditor_`; `htmlInput.select()` in `showEditor_`), and a native
                // input paints the selected glyphs white over its selection colour.
                // containers/custom-procedures.jsx:109-112, core/field_textinput.js:273-277
                let stored_all_selected = egui::TextEdit::load_state(ui.ctx(), part_id)
                    .and_then(|state| state.cursor.char_range())
                    .is_some_and(|range| {
                        let [start, end] = range.sorted_cursors();
                        start.index.0 == 0 && end.index.0 >= name.chars().count()
                    });
                let value_color = if focused && (focus_part == Some(index) || stored_all_selected) {
                    Color32::WHITE
                } else {
                    field_fg
                };
                let edit = rw_theme::TextInput::unframed(
                    name,
                    if focused {
                        widget.shrink(scale)
                    } else {
                        field.shrink2(vec2(4.0, 0.0))
                    },
                    style,
                    value_color,
                )
                .id(part_id)
                .centered(true);
                // The editor is a native `<input>`: Chrome paints the select-all highlight in
                // its native selection colour with white glyphs. Measured on the reference
                // capture: background #3367D1, text #FFFFFF.
                // scratch-blocks core/css.js:721-735
                let selection_bg = Color32::from_rgb(0x33, 0x67, 0xD1);
                let response = ui
                    .scope_builder(egui::UiBuilder::new().max_rect(preview), |ui| {
                        ui.set_clip_rect(preview);
                        ui.visuals_mut().selection.bg_fill = selection_bg;
                        ui.visuals_mut().selection.stroke = Stroke::new(0.0, Color32::WHITE);
                        ui.add(edit)
                    })
                    .inner;
                if focus_part == Some(index) {
                    response.request_focus();
                    if let Some(mut edit_state) = egui::TextEdit::load_state(ui.ctx(), response.id)
                    {
                        edit_state
                            .cursor
                            .set_char_range(Some(egui::text::CCursorRange::two(
                                egui::text::CCursor::new(0),
                                egui::text::CCursor::new(name.chars().count()),
                            )));
                        egui::TextEdit::store_state(ui.ctx(), response.id, edit_state);
                    }
                }
                if response.has_focus() || response.gained_focus() {
                    procedure.selected_part = Some(index);
                }
                // Enter closes the inline editor (Scratch's `onHtmlInputKeyDown_`) but keeps
                // the dialog open; only OK applies the mutation.
                // scratch-blocks core/field_textinput.js:373-382
                if response.has_focus() && ui.input(|input| input.key_pressed(Key::Enter)) {
                    ui.memory_mut(|memory| memory.surrender_focus(part_id));
                }
            }
            // `.blocklyTextRemoveIcon { width/height:24px; top:-40px }` sits inside the
            // widget div's 1px border, so its centre is 27.5px (unscaled) above the field.
            // scratch-blocks core/css.js:184-192
            let delete_y = field.top() - 27.5 * scale;
            // reorder-custom-inputs positions the 20x40 arrow SVGs at `top:-50px`;
            // their path centre (y=21.5/40) lands 28px (unscaled) above the field.
            // scratch-gui src/addons/addons/reorder-custom-inputs/{style.css,userscript.js}
            let controls_y = field.top() - 28.0 * scale;
            let delete =
                Rect::from_center_size(pos2(field.center().x, delete_y), Vec2::splat(24.0 * scale));
            // Both the declaration's label editor and the argument editors are
            // `field_input_removable`, so the floating remove icon is painted whenever one of
            // them is focused or hovered, even with a single input.
            // scratch-blocks blocks_vertical/procedures.js:330-335,989-1025,
            // core/field_textinput_removable.js:53-67
            let button = ui
                .interact(delete, id.with(("remove", index)), Sense::click())
                .on_hover_cursor(egui::CursorIcon::PointingHand);
            if active || button.hovered() || hover.is_some_and(|point| field.contains(point)) {
                render::paint_media(&painter, "icons/remove.svg", delete);
            }
            // `removeFieldCallback` refuses to delete when only one input is left.
            // scratch-blocks blocks_vertical/procedures.js:730-734
            if button.clicked() && part_count > 1 {
                remove = Some(index);
            }
            if reorder_enabled && part_count > 1 && active {
                let arrow_dx = 24.0;
                let arrow_size = vec2(24.0, 28.0);
                let orange = Color32::from_rgb(0xFF, 0x66, 0x1A);

                let left_rect = Rect::from_center_size(
                    pos2(field.center().x - arrow_dx, controls_y),
                    arrow_size,
                );
                let can_left = index > 0;
                let left_btn = ui.interact(
                    left_rect,
                    id.with(("shift-left", index)),
                    if can_left {
                        Sense::click()
                    } else {
                        Sense::hover()
                    },
                );
                if can_left && left_btn.hovered() {
                    ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                }
                let left_color = if can_left {
                    orange
                } else {
                    orange.gamma_multiply(0.35)
                };
                let lc = left_rect.center();
                painter.add(egui::Shape::line(
                    vec![
                        lc + vec2(4.0, -8.5),
                        lc + vec2(-4.0, -0.5),
                        lc + vec2(4.0, 8.5),
                    ],
                    Stroke::new(2.0, left_color),
                ));
                if can_left && left_btn.clicked() {
                    shift = Some((index, index - 1));
                }

                let right_rect = Rect::from_center_size(
                    pos2(field.center().x + arrow_dx, controls_y),
                    arrow_size,
                );
                let can_right = index + 1 < part_count;
                let right_btn = ui.interact(
                    right_rect,
                    id.with(("shift-right", index)),
                    if can_right {
                        Sense::click()
                    } else {
                        Sense::hover()
                    },
                );
                if can_right && right_btn.hovered() {
                    ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                }
                let right_color = if can_right {
                    orange
                } else {
                    orange.gamma_multiply(0.35)
                };
                let rc = right_rect.center();
                painter.add(egui::Shape::line(
                    vec![
                        rc + vec2(-4.0, -8.5),
                        rc + vec2(4.0, -0.5),
                        rc + vec2(-4.0, 8.5),
                    ],
                    Stroke::new(2.0, right_color),
                ));
                if can_right && right_btn.clicked() {
                    shift = Some((index, index + 1));
                }
            }
        }
        if let Some(index) = remove {
            procedure.parts.remove(index);
            procedure.selected_part = None;
            procedure.focus_part = None;
        } else if let Some((from, to)) = shift
            && let Some(settings) = self.addon_settings.as_deref()
            && settings.update_procedure_order(&mut procedure.parts, from, to)
        {
            procedure.focus_part = Some(to);
            procedure.selected_part = Some(to);
            ui.ctx().request_repaint();
        }
        // Pressing Enter only closes the inline field editor; OK still applies the dialog.
        false
    }
}

fn preview_scrollbars(
    ui: &egui::Ui,
    id: WidgetId,
    preview: Rect,
    content: Rect,
    mut pan: Vec2,
    palette: Palette,
) -> Vec2 {
    if preview.width() <= 12.0 {
        return pan;
    }
    let (min, max) = input::scroll_limits(content, preview.size());
    pan = pan.clamp(min, max);
    for horizontal in [true, false] {
        let axis = usize::from(!horizontal);
        let track = if horizontal {
            Rect::from_min_max(
                preview.left_bottom() + vec2(0.5, -11.5),
                preview.right_bottom() - vec2(11.5, 0.5),
            )
        } else {
            Rect::from_min_max(
                preview.right_top() + vec2(-11.5, 0.5),
                preview.right_bottom() - vec2(0.5, 11.5),
            )
        };
        let limit = max[axis] - min[axis];
        let bar = input::Scrollbar::new(
            track,
            horizontal,
            false,
            limit,
            preview.size()[axis],
            max[axis] - pan[axis],
        );
        let handle = ui.interact(bar.handle, id.with(("scroll-handle", axis)), Sense::drag());
        if handle.dragged() {
            let travel = (bar.track.size()[axis] - bar.handle.size()[axis]).max(1.0);
            pan[axis] = (pan[axis]
                - ui.input(|input| input.pointer.delta()[axis]) * limit / travel)
                .clamp(min[axis], max[axis]);
        }
        let color = palette.get(if handle.hovered() {
            "scrollbarHover"
        } else {
            "scrollbar"
        });
        ui.painter().rect_filled(bar.handle, 3.0, color);
    }
    pan
}

fn dialog_text(ui: &egui::Ui, center: Pos2, value: &str, style: TextStyle, color: Color32) {
    render::paint_text(
        ui.painter(),
        center,
        Align2::CENTER_CENTER,
        value,
        style,
        color,
    );
}
