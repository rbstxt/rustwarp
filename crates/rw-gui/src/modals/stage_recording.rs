use egui::{Context, DragValue, Frame, Id, Margin};
use rw_bridge::Runtime;
use rw_i18n::{addon_msg, addon_msg_args};
use rw_theme::Theme;

use super::frame::{ModalSpec, modal};

#[derive(Clone)]
struct Options {
    extension: String,
    duration: u16,
    delay: u16,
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
    ctx.data_mut(|data| data.insert_temp(id(), Options {
        extension: format!(".{extension}"),
        duration: 30,
        delay: 0,
        audio: true,
        microphone: false,
        after_flag: true,
        until_stop: true,
    }));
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
    let mut cancel = false;
    let mut start = false;
    let response = modal(ctx, theme, "stage-recording", &spec, |ui, _| {
        Frame::NONE.inner_margin(Margin::symmetric(36, 24)).show(ui, |ui| {
            ui.spacing_mut().item_spacing = egui::vec2(16.0, 8.0);
            ui.label(addon_msg_args(
                "mediarecorder/record-description",
                &[("extension", &options.extension)],
            ));
            ui.horizontal(|ui| {
                ui.label(addon_msg("mediarecorder/record-duration"));
                ui.add(DragValue::new(&mut options.duration).range(1..=600));
            });
            ui.horizontal(|ui| {
                ui.label(addon_msg("mediarecorder/start-delay"));
                ui.add(DragValue::new(&mut options.delay).range(0..=600));
            });
            ui.checkbox(&mut options.audio, addon_msg("mediarecorder/record-audio"))
                .on_hover_text(addon_msg("mediarecorder/record-audio-description"));
            ui.checkbox(&mut options.microphone, addon_msg("mediarecorder/record-mic"));
            let after_flag = addon_msg("mediarecorder/record-after-flag");
            ui.checkbox(&mut options.after_flag, after_flag);
            ui.add_enabled(
                options.after_flag,
                egui::Checkbox::new(&mut options.until_stop, addon_msg("mediarecorder/record-until-stop")),
            ).on_disabled_hover_text(addon_msg_args(
                "mediarecorder/record-until-stop-disabled",
                &[("afterFlagOption", after_flag)],
            ));
            ui.add_space(24.0);
            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                start = ui.button(addon_msg("mediarecorder/start")).clicked();
                cancel = ui.button(addon_msg("mediarecorder/cancel")).clicked();
            });
        });
    });
    if start {
        super::super::menu_bar::raw(rt, "stageRecording.start", &serde_json::json!([{
            "duration": options.duration,
            "delay": options.delay,
            "audio": options.audio,
            "microphone": options.microphone,
            "afterFlag": options.after_flag,
            "untilStop": options.until_stop,
        }]).to_string());
    }
    if response.close || cancel || start {
        ctx.data_mut(|data| data.remove::<Options>(id()));
    } else {
        ctx.data_mut(|data| data.insert_temp(id(), options));
    }
    true
}
