use egui::{
    Align2, Color32, Context, Frame, Id, Margin, Rect, Sense, Stroke, StrokeKind, Ui, pos2, vec2,
};
use rw_bridge::Runtime;
use rw_i18n::{addon_msg, addon_msg_args};
use rw_theme::{
    TextInput, Theme,
    text::{self, Overflow, TextStyle, Weight},
};

use super::frame::{ModalSpec, Palette, modal};

#[derive(Clone)]
struct Options {
    extension: String,
    duration: String,
    delay: String,
    audio: bool,
    microphone: bool,
    after_flag: bool,
    until_stop: bool,
}

fn id() -> Id {
    Id::unique("stage-recording-options")
}

pub(crate) fn open(ctx: &Context, extension: &str) {
    // scratch-gui addons/mediarecorder/userscript.js:47-158.
    ctx.data_mut(|data| {
        data.insert_temp(
            id(),
            Options {
                extension: format!(".{extension}"),
                duration: "30".into(),
                delay: "0".into(),
                audio: true,
                microphone: false,
                after_flag: true,
                until_stop: true,
            },
        )
    });
}

pub fn show(ctx: &Context, rt: &mut dyn Runtime, theme: &Theme, editor: bool) -> bool {
    let Some(mut options) = ctx.data(|data| data.get_temp::<Options>(id())) else {
        return false;
    };
    if !editor {
        ctx.data_mut(|data| data.remove::<Options>(id()));
        return false;
    }
    // scratch-gui addons/mediarecorder/style.css:1-12,15-21,47-52.
    // The shared modal adds its 4px border on both sides.
    let width = 700.0_f32.min(ctx.content_rect().width() * 0.85) - 8.0;
    let spec = ModalSpec::new(addon_msg("mediarecorder/option-title"))
        .width(width)
        .top(ctx.content_rect().height() * 0.12);
    let response = modal(ctx, theme, "stage-recording", &spec, |ui, _| {
        // scratch-gui addons/addons/mediarecorder/style.css:1-18 (height limit and body padding).
        egui::ScrollArea::vertical()
            .max_height(
                (ctx.content_rect().height() * 0.8).min(800.0) - super::frame::HEADER_HEIGHT,
            )
            .auto_shrink([false, true])
            .show(ui, |ui| {
                Frame::NONE
                    .inner_margin(Margin::symmetric(36, 24))
                    .show(ui, |ui| {
                        ui.spacing_mut().item_spacing = vec2(0.0, 8.0);
                        // Paragraphs have an 8px top margin (mediarecorder/style.css:16-18).
                        ui.scope(|ui| {
                            ui.set_width(ui.available_width());
                            ui.add_space(8.0);
                            let pal = super::frame::palette(theme);
                            let description = addon_msg_args(
                                "mediarecorder/record-description",
                                &[("extension", &options.extension)],
                            );
                            let galley = text::layout(
                                ui.ctx(),
                                &description,
                                TextStyle::gui(16.0),
                                Overflow::Wrap(ui.available_width()),
                            );
                            let (rect, _) = ui.allocate_exact_size(
                                vec2(ui.available_width(), galley.size.y),
                                Sense::hover(),
                            );
                            galley.paint(ui.painter(), rect.min, pal.text_primary);
                            number_row(
                                ui,
                                theme,
                                "mediarecorder/record-duration",
                                &mut options.duration,
                            );
                            number_row(ui, theme, "mediarecorder/start-delay", &mut options.delay);
                            option_row(
                                ui,
                                pal,
                                "mediarecorder/record-audio",
                                &mut options.audio,
                                true,
                            )
                            .on_hover_text(addon_msg("mediarecorder/record-audio-description"));
                            option_row(
                                ui,
                                pal,
                                "mediarecorder/record-mic",
                                &mut options.microphone,
                                true,
                            );
                            option_row(
                                ui,
                                pal,
                                "mediarecorder/record-after-flag",
                                &mut options.after_flag,
                                true,
                            );
                            let stop = option_row(
                                ui,
                                pal,
                                "mediarecorder/record-until-stop",
                                &mut options.until_stop,
                                options.after_flag,
                            );
                            if !options.after_flag {
                                stop.on_hover_text(addon_msg_args(
                                    "mediarecorder/record-until-stop-disabled",
                                    &[(
                                        "afterFlagOption",
                                        addon_msg("mediarecorder/record-after-flag"),
                                    )],
                                ));
                            }
                            ui.add_space(16.0); // 24px margin, including 8px item spacing.
                            buttons(ui, pal)
                        })
                        .inner
                    })
                    .inner
            })
            .inner
    });
    let (cancel, start) = response.inner.unwrap_or_default();
    let start = start && !response.close;
    if start {
        super::super::menu_bar::raw(
            rt,
            "stageRecording.start",
            &serde_json::json!([{
                "duration": duration_value(&options.duration, 1),
                "delay": duration_value(&options.delay, 0),
                "audio": options.audio,
                "microphone": options.microphone,
                "afterFlag": options.after_flag,
                "untilStop": options.after_flag && options.until_stop,
            }])
            .to_string(),
        );
    }
    if response.close || cancel || start {
        ctx.data_mut(|data| data.remove::<Options>(id()));
    } else {
        ctx.data_mut(|data| data.insert_temp(id(), options));
    }
    true
}

fn duration_value(value: &str, min: u16) -> u16 {
    value
        .parse::<u32>()
        .unwrap_or(u32::from(min))
        .clamp(u32::from(min), 600) as u16
}

fn number_row(ui: &mut Ui, theme: &Theme, label: &str, value: &mut String) {
    // mediarecorder/style.css:16-22,39-42 and scratch-gui components/prompt/prompt.css:27-37.
    let label = addon_msg(label);
    let style = TextStyle::gui(16.0);
    let label_width = text::measure(ui.ctx(), label, style).x;
    let (row, _) = ui.allocate_exact_size(vec2(ui.available_width(), 48.0 + 24.0), Sense::hover());
    let width = 96.0_f32.min(row.width());
    let rtl = rw_i18n::is_rtl();
    let (x, align) = if rtl {
        (
            row.right() - label_width - 16.0 - width,
            Align2::RIGHT_CENTER,
        )
    } else {
        (row.left() + label_width + 16.0, Align2::LEFT_CENTER)
    };
    text::paint_aligned(
        ui.painter(),
        pos2(if rtl { row.right() } else { row.left() }, row.top() + 24.0),
        align,
        label,
        style,
        theme.text_primary,
    );
    let rect = Rect::from_min_size(pos2(x, row.top()), vec2(width, 48.0));
    let id = ui.scope_id().with(label);
    ui.painter().rect(
        rect,
        5.0,
        theme.input_background,
        Stroke::new(1.0, theme.ui_black_transparent),
        StrokeKind::Inside,
    );
    let response = ui.add(
        TextInput::unframed(
            value,
            rect.shrink2(vec2(16.0, 0.0)),
            TextStyle::gui(14.0),
            theme.text_primary_transparent,
        )
        .id(id)
        .right_aligned(rtl)
        .background(theme.input_background),
    );
    if response.changed() {
        value.retain(|c| c.is_ascii_digit());
    }
}

fn option_row(
    ui: &mut Ui,
    pal: Palette,
    label: &str,
    checked: &mut bool,
    enabled: bool,
) -> egui::Response {
    // browser-native input[type=checkbox], mediarecorder/userscript.js:83-157;
    // mediarecorder/style.css:16-37 supplies the row height and label gap.
    let (row, _) = ui.allocate_exact_size(vec2(ui.available_width(), 24.0), Sense::hover());
    let response = ui.interact(
        row,
        ui.scope_id().with(label),
        if enabled {
            Sense::click()
        } else {
            Sense::hover()
        },
    );
    if response.clicked() {
        *checked = !*checked;
    }
    // Blink native form control palette, as used by the prompt's cloud checkbox.
    let accent = Color32::from_rgb(0, 117, 255);
    let border = if *checked {
        accent
    } else {
        Color32::from_gray(118)
    };
    let dim = if enabled { 1.0 } else { 0.5 };
    let rtl = rw_i18n::is_rtl();
    let size = 13.0;
    let x = if rtl { row.right() - size } else { row.left() };
    let rect = Rect::from_min_size(pos2(x, row.center().y - size / 2.0), vec2(size, size));
    ui.painter().rect(
        rect,
        2.0,
        if *checked {
            accent.gamma_multiply(dim)
        } else {
            pal.input_background
        },
        Stroke::new(1.0, border.gamma_multiply(dim)),
        StrokeKind::Inside,
    );
    if *checked {
        // Use the same check mark path as the prompt's native checkbox.
        let point = |x, y| rect.min + vec2(x, y) * (size / 24.0);
        ui.painter().add(egui::Shape::line(
            vec![point(4.0, 12.0), point(10.0, 18.0), point(20.0, 6.0)],
            Stroke::new(2.0 * size / 24.0, Color32::WHITE),
        ));
    }
    let (x, align) = if rtl {
        (rect.left() - 16.0, Align2::RIGHT_CENTER)
    } else {
        (rect.right() + 16.0, Align2::LEFT_CENTER)
    };
    text::paint_aligned(
        ui.painter(),
        pos2(x, row.center().y),
        align,
        addon_msg(label),
        TextStyle::gui(16.0),
        pal.text_primary,
    );
    response
}

fn buttons(ui: &mut Ui, pal: Palette) -> (bool, bool) {
    // scratch-gui components/prompt/prompt.css:53-80 and mediarecorder/style.css:44-54.
    let style = TextStyle::gui(0.85 * 16.0).weight(Weight::SemiBold);
    let cancel = addon_msg("mediarecorder/cancel");
    let start = addon_msg("mediarecorder/start");
    let cancel_size = text::measure(ui.ctx(), cancel, style) + vec2(34.0, 26.0);
    let start_size = text::measure(ui.ctx(), start, style) + vec2(32.0, 24.0);
    let (row, _) = ui.allocate_exact_size(
        vec2(ui.available_width(), cancel_size.y.max(start_size.y)),
        Sense::hover(),
    );
    let (cancel_x, start_x) = if rw_i18n::is_rtl() {
        (row.left() + start_size.x + 8.0, row.left())
    } else {
        (
            row.right() - start_size.x - 8.0 - cancel_size.x,
            row.right() - start_size.x,
        )
    };
    let cancel_rect = Rect::from_min_size(
        pos2(cancel_x, row.center().y - cancel_size.y / 2.0),
        cancel_size,
    );
    let start_rect = Rect::from_min_size(
        pos2(start_x, row.center().y - start_size.y / 2.0),
        start_size,
    );
    let cancel_click = ui
        .interact(cancel_rect, ui.scope_id().with("cancel"), Sense::click())
        .on_hover_cursor(egui::CursorIcon::PointingHand);
    let start_click = ui
        .interact(start_rect, ui.scope_id().with("start"), Sense::click())
        .on_hover_cursor(egui::CursorIcon::PointingHand);
    ui.painter().rect(
        cancel_rect,
        4.0,
        Color32::WHITE,
        Stroke::new(1.0, pal.ui_black_transparent),
        StrokeKind::Inside,
    );
    ui.painter()
        .rect_filled(start_rect, 4.0, pal.looks_secondary);
    text::paint_aligned(
        ui.painter(),
        cancel_rect.center(),
        Align2::CENTER_CENTER,
        cancel,
        style,
        Color32::BLACK,
    );
    text::paint_aligned(
        ui.painter(),
        start_rect.center(),
        Align2::CENTER_CENTER,
        start,
        style,
        Color32::WHITE,
    );
    (cancel_click.clicked(), start_click.clicked())
}
