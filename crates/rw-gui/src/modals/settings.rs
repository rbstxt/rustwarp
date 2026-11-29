//! `components/tw-settings-modal/` の再現。
//!
//! 設定値は `rw_core::SettingsState` に保持し、変更時に scratch-vm のメソッドを
//! `Command::Raw` / `Command::SetFramerate` / `Command::SetInterpolation` で送る。
//! メソッド名の一覧は `modals.rs` の冒頭にある。

use egui::{Align2, Color32, CornerRadius, Rect, Sense, Stroke, StrokeKind, Ui, pos2, vec2};
use rw_bridge::Runtime;
use rw_core::{AppState, Command, ModalKind, SettingsState};
use rw_theme::{
    TextInput, Theme,
    text::{self, Overflow, TextStyle},
};

use super::frame::{self, Palette};

pub const WIDTH: f32 = 750.0; // scratch-gui components/tw-settings-modal/settings-modal.css:6 (max-width: 750px)
const SIDE_PADDING: f32 = 36.0; // scratch-gui components/tw-settings-modal/settings-modal.css:11 (padding: 1.5rem 2.25rem)
const TOP_PADDING: f32 = 24.0; // scratch-gui components/tw-settings-modal/settings-modal.css:11 (1.5rem = 24px)
const SETTING_PAD_X: f32 = 16.0; // scratch-gui components/tw-settings-modal/settings-modal.css:30 (padding: 0.5rem 1rem)
const SETTING_PAD_Y: f32 = 8.0; // scratch-gui components/tw-settings-modal/settings-modal.css:30 (0.5rem = 8px)
const SETTING_MARGIN_Y: f32 = 4.0; // scratch-gui components/tw-settings-modal/settings-modal.css:31 (margin: 0.25rem 0)
const SETTING_RADIUS: u8 = 4; // scratch-gui components/tw-settings-modal/settings-modal.css:32,116,128 (border-radius: 4px)
const LABEL_HEIGHT: f32 = 32.0; // scratch-gui components/tw-settings-modal/settings-modal.css:43 (height: 32px)
const CHECKBOX_SIZE: f32 = 18.0; // scratch-gui components/tw-fancy-checkbox/checkbox.css:5-6 (18px x 18px)
const HELP_ICON_SIZE: f32 = 20.0; // scratch-gui components/tw-settings-modal/settings-modal.css:68-69 (20px x 20px)
const ITEM_GAP: f32 = 8.0; // scratch-gui components/tw-settings-modal/settings-modal.css:61,71,85 (0.5rem = 8px)
const STAGE_INPUT_WIDTH: f32 = 80.0; // scratch-gui components/tw-settings-modal/settings-modal.css:88 (width: 80px)
const WARNING_BG: Color32 = Color32::from_rgb(233, 233, 53); // scratch-gui components/tw-settings-modal/settings-modal.css:129 (rgb(233, 233, 53))
const WARNING_TEXT: Color32 = Color32::from_rgb(87, 94, 117); // scratch-gui components/tw-settings-modal/settings-modal.css:130 ($text-primary-default = #575E75)

struct SettingText {
    label: String,
    help: String,
    slug: &'static str,
}

fn texts() -> [SettingText; 9] {
    let fps_help_raw = rw_i18n::t_args(
        "tw.settingsModal.fpsHelp",
        "Runs scripts 60 times per second instead of 30. Most projects will not work properly with this enabled. You should try Interpolation with 60 FPS mode disabled if that is the case. {customFramerate}.",
        &[("customFramerate", "")],
    );
    let fps_help = fps_help_raw
        .trim_end()
        .trim_end_matches(" .")
        .trim_end_matches('.')
        .trim_end()
        .to_owned()
        + ".";
    [
        SettingText {
            label: rw_i18n::t("tw.settingsModal.fps", "60 FPS (Custom FPS)"),
            help: fps_help,
            slug: "custom-fps",
        },
        SettingText {
            label: rw_i18n::t("tw.settingsModal.interpolation", "Interpolation"),
            help: rw_i18n::t(
                "tw.settingsModal.interpolationHelp",
                "Makes projects appear smoother by interpolating sprite motion. Interpolation should not be used on 3D projects, raytracers, pen projects, and laggy projects as interpolation will make them run slower without making them appear smoother.",
            ),
            slug: "interpolation",
        },
        SettingText {
            label: rw_i18n::t("tw.settingsModal.highQualityPen", "High Quality Pen"),
            help: rw_i18n::t(
                "tw.settingsModal.highQualityPenHelp",
                "Allows pen projects to render at higher resolutions and disables some coordinate rounding in the editor. Not all projects benefit from this setting and it may impact performance.",
            ),
            slug: "high-quality-pen",
        },
        SettingText {
            label: rw_i18n::t("tw.settingsModal.warpTimer", "Warp Timer"),
            help: rw_i18n::t(
                "tw.settingsModal.warpTimerHelp",
                "Makes scripts check if they are stuck in a long or infinite loop and run at a low framerate instead of getting stuck until the loop finishes. This fixes most crashes but has a significant performance impact, so it's only enabled by default in the editor.",
            ),
            slug: "warp-timer",
        },
        SettingText {
            label: rw_i18n::t("tw.settingsModal.infiniteClones", "Infinite Clones"),
            help: rw_i18n::t(
                "tw.settingsModal.infiniteClonesHelp",
                "Disables Scratch's 300 clone limit.",
            ),
            slug: "infinite-clones",
        },
        SettingText {
            label: rw_i18n::t("tw.settingsModal.removeFencing", "Remove Fencing"),
            help: rw_i18n::t(
                "tw.settingsModal.removeFencingHelp",
                "Allows sprites to move offscreen, become as large or as small as they want, and makes touching blocks work offscreen.",
            ),
            slug: "remove-fencing",
        },
        SettingText {
            label: rw_i18n::t("tw.settingsModal.removeMiscLimits", "Remove Miscellaneous Limits"),
            help: rw_i18n::t(
                "tw.settingsModal.removeMiscLimitsHelp",
                "Removes sound effect limits and pen size limits.",
            ),
            slug: "remove-misc-limits",
        },
        SettingText {
            label: rw_i18n::t("tw.settingsModal.customStageSize", "Custom Stage Size:"),
            help: rw_i18n::t(
                "tw.settingsModal.customStageSizeHelp",
                "Changes the size of the Scratch stage from 480x360 to something else. Try 640x360 to make the stage widescreen. Very few projects will handle this properly.",
            ),
            slug: "custom-stage-size",
        },
        SettingText {
            label: rw_i18n::t("tw.settingsModal.disableCompiler", "Disable Compiler"),
            help: rw_i18n::t(
                "tw.settingsModal.disableCompilerHelp",
                "Disables the RustWarp compiler. You may want to enable this while editing projects so that scripts update immediately. Otherwise, you should never enable this.",
            ),
            slug: "disable-compiler",
        },
    ]
}

/// 設定モーダルを 1 フレーム描く。
pub fn show(ctx: &egui::Context, state: &mut AppState, rt: &mut dyn Runtime, theme: &Theme) {
    // カスタム FPS プロンプトの結果を反映する。
    if let Some(pending) = state.modals.settings.pending_framerate_prompt {
        if let Some(outcome) = state.modals.take_prompt_result_matching(pending) {
            if let Ok(fps) = outcome.value.trim().parse::<f32>()
                && fps.is_finite()
                && fps >= 0.0
            {
                state.modals.settings.framerate = fps;
                rt.send(Command::Raw {
                    method: "setFramerate".into(),
                    args_json: serde_json::to_string(&[fps]).unwrap_or_default(),
                });
            }
            state.modals.settings.pending_framerate_prompt = None;
        } else if !state.modals.is_open(ModalKind::Prompt) {
            // キャンセルされた
            state.modals.settings.pending_framerate_prompt = None;
        }
    }

    let pal = frame::palette(theme);
    let spec = frame::ModalSpec::new(rw_i18n::t("tw.settingsModal.title", "Advanced Settings"))
        .width(WIDTH);
    let screen_h = ctx.content_rect().height();
    let max_body_height = if screen_h <= 600.0 {
        (screen_h - 150.0).max(120.0)
    } else {
        (screen_h - 250.0).max(150.0)
    };

    let close;
    let mut needs_framerate_prompt = false;
    {
        let settings = &mut state.modals.settings;
        let frame = frame::modal(ctx, theme, "settings-modal", &spec, |ui, body| {
            let content_width = body.width() - SIDE_PADDING * 2.0;
            let content_rect = Rect::from_min_size(
                pos2(body.left() + SIDE_PADDING, body.top() + TOP_PADDING),
                vec2(content_width, body.height() - TOP_PADDING),
            );
            ui.scope_builder(egui::UiBuilder::new().max_rect(content_rect), |ui| {
                egui::ScrollArea::vertical()
                    .max_height(max_body_height)
                    .auto_shrink([false, false])
                    .show(ui, |ui| {
                        ui.set_width(content_width);
                        let t = texts();
                        let mut wants_framerate_prompt = false;

                        header(
                            ui,
                            content_width,
                            &pal,
                            &rw_i18n::t("tw.settingsModal.featured", "Featured"),
                        );
                        wants_framerate_prompt |= boolean_setting(
                            ui,
                            content_width,
                            settings,
                            0,
                            &t[0],
                            &pal,
                            theme,
                            rt,
                            SettingKind::Framerate,
                        );
                        boolean_setting(
                            ui,
                            content_width,
                            settings,
                            1,
                            &t[1],
                            &pal,
                            theme,
                            rt,
                            SettingKind::Interpolation,
                        );
                        boolean_setting(
                            ui,
                            content_width,
                            settings,
                            2,
                            &t[2],
                            &pal,
                            theme,
                            rt,
                            SettingKind::HighQualityPen,
                        );
                        boolean_setting(
                            ui,
                            content_width,
                            settings,
                            3,
                            &t[3],
                            &pal,
                            theme,
                            rt,
                            SettingKind::WarpTimer,
                        );

                        header(
                            ui,
                            content_width,
                            &pal,
                            &rw_i18n::t("tw.settingsModal.removeLimits", "Remove Limits"),
                        );
                        boolean_setting(
                            ui,
                            content_width,
                            settings,
                            4,
                            &t[4],
                            &pal,
                            theme,
                            rt,
                            SettingKind::InfiniteClones,
                        );
                        boolean_setting(
                            ui,
                            content_width,
                            settings,
                            5,
                            &t[5],
                            &pal,
                            theme,
                            rt,
                            SettingKind::RemoveFencing,
                        );
                        boolean_setting(
                            ui,
                            content_width,
                            settings,
                            6,
                            &t[6],
                            &pal,
                            theme,
                            rt,
                            SettingKind::RemoveLimits,
                        );

                        header(
                            ui,
                            content_width,
                            &pal,
                            &rw_i18n::t("tw.settingsModal.dangerZone", "Danger Zone"),
                        );

                        custom_stage_size(ui, content_width, settings, &t[7], &pal, theme, rt);
                        boolean_setting(
                            ui,
                            content_width,
                            settings,
                            8,
                            &t[8],
                            &pal,
                            theme,
                            rt,
                            SettingKind::DisableCompiler,
                        );
                        store_project_options(ui, content_width, &pal, rt);

                        needs_framerate_prompt = wants_framerate_prompt;
                    });
            });
        });
        close = frame.close;
    }

    if close {
        state.modals.close();
    }

    if needs_framerate_prompt {
        open_framerate_prompt(state, rt);
    }
}

#[derive(Clone, Copy)]
enum SettingKind {
    Framerate,
    Interpolation,
    HighQualityPen,
    WarpTimer,
    InfiniteClones,
    RemoveFencing,
    RemoveLimits,
    DisableCompiler,
}

fn value(settings: &SettingsState, kind: SettingKind) -> bool {
    match kind {
        SettingKind::Framerate => settings.framerate != 30.0,
        SettingKind::Interpolation => settings.interpolation,
        SettingKind::HighQualityPen => settings.high_quality_pen,
        SettingKind::WarpTimer => settings.warp_timer,
        SettingKind::InfiniteClones => settings.infinite_clones,
        SettingKind::RemoveFencing => settings.remove_fencing,
        SettingKind::RemoveLimits => settings.remove_misc_limits,
        SettingKind::DisableCompiler => settings.disable_compiler,
    }
}

fn set_value(settings: &mut SettingsState, kind: SettingKind, on: bool, rt: &mut dyn Runtime) {
    match kind {
        SettingKind::Framerate => {
            settings.framerate = if on { 60.0 } else { 30.0 };
            rt.send(Command::SetFramerate {
                fps: settings.framerate as u32,
            });
        }
        SettingKind::Interpolation => {
            settings.interpolation = on;
            rt.send(Command::SetInterpolation { enabled: on });
        }
        SettingKind::HighQualityPen => {
            settings.high_quality_pen = on;
            rt.send(Command::SetHighQualityPen { enabled: on });
        }
        SettingKind::WarpTimer => {
            settings.warp_timer = on;
            raw(
                rt,
                "setCompilerOptions",
                serde_json::json!([{ "warpTimer": on }]),
            );
        }
        SettingKind::InfiniteClones => {
            settings.infinite_clones = on;
            let max_clones = if on {
                serde_json::Value::Null
            } else {
                serde_json::json!(300)
            };
            raw(
                rt,
                "setRuntimeOptions",
                serde_json::json!([{ "maxClones": max_clones }]),
            );
        }
        SettingKind::RemoveFencing => {
            settings.remove_fencing = on;
            raw(
                rt,
                "setRuntimeOptions",
                serde_json::json!([{ "fencing": !on }]),
            );
        }
        SettingKind::RemoveLimits => {
            settings.remove_misc_limits = on;
            raw(
                rt,
                "setRuntimeOptions",
                serde_json::json!([{ "miscLimits": !on }]),
            );
        }
        SettingKind::DisableCompiler => {
            settings.disable_compiler = on;
            raw(
                rt,
                "setCompilerOptions",
                serde_json::json!([{ "enabled": !on }]),
            );
        }
    }
}

fn raw(rt: &mut dyn Runtime, method: &str, args: serde_json::Value) {
    rt.send(Command::Raw {
        method: method.into(),
        args_json: serde_json::to_string(&args).unwrap_or_default(),
    });
}

fn header(ui: &mut Ui, width: f32, pal: &Palette, text: &str) {
    let rtl = rw_i18n::is_rtl();
    let (rect, _) = ui.allocate_exact_size(vec2(width, 26.0), Sense::hover());
    let label_rect = Rect::from_min_size(
        pos2(rect.left(), rect.top() + 4.0),
        vec2(rect.width(), 20.0),
    );
    let heading = text::layout(
        ui.ctx(),
        text,
        TextStyle::gui(16.0).bold(),
        Overflow::Visible,
    );
    let width_used = heading.size.x;
    let heading_x = if rtl {
        label_rect.right() - width_used
    } else {
        label_rect.left()
    };
    heading.paint(ui.painter(), pos2(heading_x, label_rect.top()), pal.text_primary);
    let y = label_rect.center().y;
    let (start, end_x) = if rtl {
        (rect.left(), (heading_x - 16.0).max(rect.left()))
    } else {
        (label_rect.left() + width_used + 16.0, rect.right())
    };
    let mut x = start;
    while x < end_x {
        let seg_end = (x + 3.0).min(end_x);
        ui.painter().line_segment(
            [pos2(x, y), pos2(seg_end, y)],
            Stroke::new(1.0, pal.ui_tertiary),
        );
        x += 6.0;
    }
}

fn help_icon_source(theme: &Theme) -> egui::ImageSource<'static> {
    const HELP_SVG: &str = include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../assets/gui/components/tw-settings-modal/help-icon.svg"
    ));
    let color = theme.apply_filter_icon_black(Color32::BLACK);
    let hex = format!("#{:02x}{:02x}{:02x}", color.r(), color.g(), color.b());
    let svg = HELP_SVG.replacen("<svg ", &format!("<svg fill=\"{hex}\" "), 1);
    egui::ImageSource::Bytes {
        uri: format!(
            "bytes://settings/help-icon-{:02x}{:02x}{:02x}.svg",
            color.r(),
            color.g(),
            color.b()
        )
        .into(),
        bytes: egui::load::Bytes::Shared(svg.into_bytes().into()),
    }
}

#[allow(clippy::too_many_arguments)]
fn boolean_setting(
    ui: &mut Ui,
    width: f32,
    settings: &mut SettingsState,
    index: usize,
    text: &SettingText,
    pal: &Palette,
    theme: &Theme,
    rt: &mut dyn Runtime,
    kind: SettingKind,
) -> bool {
    let rtl = rw_i18n::is_rtl();
    let mut wants_framerate_prompt = false;
    let on = value(settings, kind);
    let help_open = settings.help_open[index];
    let inner_w = (width - SETTING_PAD_X * 2.0).max(80.0);
    let max_label_w = (inner_w - CHECKBOX_SIZE - ITEM_GAP - ITEM_GAP - HELP_ICON_SIZE).max(60.0);
    // scratch-gui components/tw-settings-modal/settings-modal.css:42-47 (.label inherits normal weight, 1rem = 16px)
    let label_galley = text::layout(
        ui.ctx(),
        &text.label,
        TextStyle::gui(16.0),
        Overflow::Wrap(max_label_w),
    );
    let header_h = label_galley.size.y.max(LABEL_HEIGHT);
    let fps_link_label = if index == 0 {
        Some(rw_i18n::t(
            "tw.settingsModal.fpsHelp.customFramerate",
            "Click to use a framerate other than 30 or 60",
        ))
    } else {
        None
    };
    let fps_link_galley = fps_link_label.as_ref().map(|label| {
        text::layout(
            ui.ctx(),
            label,
            TextStyle::gui(16.0),
            Overflow::Wrap(inner_w),
        )
    });
    let learn_label = rw_i18n::t("gui.alerts.cloudInfoLearnMore", "Learn more.");
    let learn_size = text::measure(ui.ctx(), &learn_label, TextStyle::gui(16.0));
    let help_text_galley = if help_open {
        Some(text::layout(
            ui.ctx(),
            &text.help,
            TextStyle::gui(16.0),
            Overflow::Wrap(inner_w),
        ))
    } else {
        None
    };
    let detail_height = if let Some(ref g) = help_text_galley {
        g.size.y
            + 4.0
            + fps_link_galley.as_ref().map_or(0.0, |fg| fg.size.y + 4.0)
            + learn_size.y.max(20.0)
            + 4.0
    } else {
        0.0
    };
    let row_height = 16.0 + header_h + detail_height + if help_open { 8.0 } else { 0.0 };
    ui.add_space(4.0);
    let (row, _) = ui.allocate_exact_size(vec2(width, row_height), Sense::hover());
    let hovered = ui.rect_contains_pointer(row);
    let fill = if hovered {
        pal.badge_border
    } else if on {
        pal.badge_background
    } else {
        Color32::TRANSPARENT
    };
    ui.painter().rect_filled(row, CornerRadius::same(4), fill);

    let label_rect = Rect::from_min_size(
        pos2(row.left() + 16.0, row.top() + 8.0),
        vec2(inner_w, header_h),
    );
    let (check, text_x, hit_rect, help_rect) = if rtl {
        let check = Rect::from_center_size(
            pos2(label_rect.right() - 9.0, label_rect.center().y),
            vec2(18.0, 18.0),
        );
        let text_x = check.left() - 8.0 - label_galley.size.x;
        let hit = Rect::from_min_size(
            pos2(text_x, label_rect.top()),
            vec2(check.right() - text_x, header_h),
        );
        let help = Rect::from_center_size(
            pos2((text_x - 8.0 - 10.0).max(label_rect.left() + 10.0), label_rect.center().y),
            vec2(20.0, 20.0),
        );
        (check, text_x, hit, help)
    } else {
        let check = Rect::from_center_size(
            pos2(label_rect.left() + 9.0, label_rect.center().y),
            vec2(18.0, 18.0),
        );
        let text_x = check.right() + 8.0;
        let hit = Rect::from_min_size(
            pos2(check.left(), label_rect.top()),
            vec2(text_x + label_galley.size.x - check.left(), header_h),
        );
        let help = Rect::from_center_size(
            pos2(
                (text_x + label_galley.size.x + 8.0 + 10.0).min(label_rect.right() - 10.0),
                label_rect.center().y,
            ),
            vec2(20.0, 20.0),
        );
        (check, text_x, hit, help)
    };
    let mut clicked = ui
        .interact(hit_rect, ui.scope_id().with(("setting", index)), Sense::click())
        .on_hover_cursor(egui::CursorIcon::PointingHand)
        .clicked();
    if frame::checkbox(ui, check, on, pal, &format!("setting-check-{index}")) {
        clicked = true;
    }
    label_galley.paint(
        ui.painter(),
        pos2(text_x, label_rect.center().y - label_galley.size.y / 2.0),
        pal.text_primary,
    );
    egui::Image::new(help_icon_source(theme)).paint_at(ui, help_rect);
    let help_resp = ui
        .interact(
            help_rect,
            ui.scope_id().with(("setting-help", index)),
            Sense::click(),
        )
        .on_hover_cursor(egui::CursorIcon::PointingHand)
        .on_hover_text(rw_i18n::t("tw.settingsModal.help", "Click for help"));
    if help_resp.clicked() {
        settings.help_open[index] = !settings.help_open[index];
    }

    if let Some(ref help_galley) = help_text_galley {
        let detail = Rect::from_min_size(
            pos2(row.left() + 16.0, label_rect.bottom() + 2.0),
            vec2(inner_w, detail_height),
        );
        let help_x = if rtl {
            detail.right() - help_galley.size.x
        } else {
            detail.left()
        };
        help_galley.paint(ui.painter(), pos2(help_x, detail.top()), pal.text_primary);
        let mut y = detail.top() + help_galley.size.y + 4.0;
        if let Some(ref fg) = fps_link_galley {
            let fx = if rtl {
                detail.right() - fg.size.x
            } else {
                detail.left()
            };
            let link_rect = Rect::from_min_size(pos2(fx, y), vec2(fg.size.x.min(inner_w), fg.size.y.max(20.0)));
            let resp = ui
                .interact(
                    link_rect,
                    ui.scope_id().with(("custom-fps-link", index)),
                    Sense::click(),
                )
                .on_hover_cursor(egui::CursorIcon::PointingHand);
            fg.paint(ui.painter(), pos2(fx, y), pal.link_color);
            if resp.hovered() {
                ui.painter().line_segment(
                    [
                        pos2(link_rect.left(), link_rect.bottom() - 2.0),
                        pos2(link_rect.right(), link_rect.bottom() - 2.0),
                    ],
                    Stroke::new(1.0, pal.link_color),
                );
            }
            if resp.clicked() {
                wants_framerate_prompt = true;
            }
            y += fg.size.y + 4.0;
        }
        let learn_w = learn_size.x.min(inner_w);
        let learn_x = if rtl {
            detail.right() - learn_w
        } else {
            detail.left()
        };
        let link_rect = Rect::from_min_size(pos2(learn_x, y), vec2(learn_w, learn_size.y.max(20.0)));
        let resp = ui
            .interact(
                link_rect,
                ui.scope_id().with(("learn-more", index)),
                Sense::click(),
            )
            .on_hover_cursor(egui::CursorIcon::PointingHand);
        text::paint_aligned(
            ui.painter(),
            if rtl { pos2(link_rect.right(), link_rect.top()) } else { link_rect.min },
            if rtl { Align2::RIGHT_TOP } else { Align2::LEFT_TOP },
            &learn_label,
            TextStyle::gui(16.0),
            pal.link_color,
        );
        if resp.hovered() {
            ui.painter().line_segment(
                [
                    pos2(link_rect.left(), link_rect.bottom() - 2.0),
                    pos2(link_rect.right(), link_rect.bottom() - 2.0),
                ],
                Stroke::new(1.0, pal.link_color),
            );
        }
        if resp.clicked() {
            open_url(rt, &format!("https://docs.turbowarp.org/{}", text.slug));
        }
    }

    if clicked {
        let next = !on;
        if next {
            settings.help_open[index] = true;
        }
        set_value(settings, kind, next, rt);
    }
    wants_framerate_prompt
}

fn open_url(rt: &mut dyn Runtime, url: &str) {
    rt.send(Command::Raw {
        method: "openURL".into(),
        args_json: serde_json::to_string(&[url]).unwrap_or_default(),
    });
}

fn custom_stage_size(
    ui: &mut Ui,
    width: f32,
    settings: &mut SettingsState,
    text: &SettingText,
    pal: &Palette,
    theme: &Theme,
    rt: &mut dyn Runtime,
) {
    let rtl = rw_i18n::is_rtl();
    let on = settings.custom_stage_size_enabled();
    let help_open = settings.help_open[7];
    let inner_w = (width - SETTING_PAD_X * 2.0).max(80.0);
    // scratch-gui components/tw-settings-modal/settings-modal.css:42-47 (.label inherits normal weight, 1rem = 16px)
    let label_galley = text::layout(
        ui.ctx(),
        &text.label,
        TextStyle::gui(16.0),
        Overflow::Wrap(inner_w),
    );
    const CONTROLS_W: f32 =
        STAGE_INPUT_WIDTH + ITEM_GAP + 16.0 + STAGE_INPUT_WIDTH + ITEM_GAP + HELP_ICON_SIZE;
    let wrap_controls = label_galley.size.x + 8.0 + CONTROLS_W > inner_w;
    let header_h = if wrap_controls {
        label_galley.size.y.max(24.0) + 8.0 + 32.0
    } else {
        label_galley.size.y.max(32.0)
    };
    let warning = settings.stage_width >= 1000 || settings.stage_height >= 1000;
    let warning_msg = rw_i18n::t(
        "tw.settingsModal.largeStageWarning",
        "Using a custom stage size this large is not recommended! Instead, use a lower size with the same aspect ratio and let fullscreen mode upscale it to match the user's display.",
    );
    let learn_label = rw_i18n::t("gui.alerts.cloudInfoLearnMore", "Learn more.");
    let learn_size = text::measure(ui.ctx(), &learn_label, TextStyle::gui(16.0));
    let help_text_galley = if help_open {
        Some(text::layout(
            ui.ctx(),
            &text.help,
            TextStyle::gui(16.0),
            Overflow::Wrap(inner_w),
        ))
    } else {
        None
    };
    let detail_height = if let Some(ref g) = help_text_galley {
        g.size.y + 4.0 + learn_size.y.max(20.0) + 4.0
    } else {
        0.0
    };
    let warning_height = if warning {
        let g = text::layout(
            ui.ctx(),
            &warning_msg,
            TextStyle::gui(16.0),
            Overflow::Wrap((width - 64.0).max(60.0)),
        );
        g.size.y + 16.0
    } else {
        0.0
    };
    let row_height = 16.0
        + header_h
        + detail_height
        + warning_height
        + if warning { 8.0 } else { 0.0 }
        + if help_open { 8.0 } else { 0.0 };
    ui.add_space(4.0);
    let (row, _) = ui.allocate_exact_size(vec2(width, row_height), Sense::hover());
    let hovered = ui.rect_contains_pointer(row);
    let fill = if hovered {
        pal.badge_border
    } else if on {
        pal.badge_background
    } else {
        Color32::TRANSPARENT
    };
    ui.painter().rect_filled(row, CornerRadius::same(4), fill);

    let label_rect = Rect::from_min_size(
        pos2(row.left() + 16.0, row.top() + 8.0),
        vec2(inner_w, header_h),
    );
    let label_y = if wrap_controls {
        label_rect.top()
    } else {
        label_rect.center().y - label_galley.size.y / 2.0
    };
    let label_x = if rtl {
        label_rect.right() - label_galley.size.x
    } else {
        label_rect.left()
    };
    label_galley.paint(ui.painter(), pos2(label_x, label_y), pal.text_primary);
    let controls_cy = if wrap_controls {
        label_rect.bottom() - 16.0
    } else {
        label_rect.center().y
    };
    let mut x = if wrap_controls {
        if rtl {
            (label_rect.right() - CONTROLS_W).max(label_rect.left())
        } else {
            label_rect.left()
        }
    } else if rtl {
        (label_x - 8.0 - CONTROLS_W).max(label_rect.left())
    } else {
        label_rect.left() + label_galley.size.x + 8.0
    };
    let input =
        |x: f32| Rect::from_center_size(pos2(x + 40.0, controls_cy), vec2(80.0, 32.0));

    let width_rect = input(x);
    let width_commit = stage_size_input(
        ui,
        width_rect,
        &mut settings.stage_width_text,
        pal,
        "stage-width-input",
    );
    x += 80.0 + 8.0;
    text::paint_aligned(
        ui.painter(),
        pos2(x, controls_cy),
        Align2::LEFT_CENTER,
        "×",
        TextStyle::gui(16.0),
        pal.text_primary,
    );
    x += 16.0;
    let height_rect = input(x);
    let height_commit = stage_size_input(
        ui,
        height_rect,
        &mut settings.stage_height_text,
        pal,
        "stage-height-input",
    );
    x += 80.0 + 8.0;

    if width_commit || height_commit {
        let was_custom = settings.custom_stage_size_enabled();
        if let Ok(value) = settings.stage_width_text.trim().parse::<i32>() {
            settings.stage_width = value.clamp(0, 1024);
        }
        if let Ok(value) = settings.stage_height_text.trim().parse::<i32>() {
            settings.stage_height = value.clamp(0, 1024);
        }
        settings.stage_width_text = settings.stage_width.to_string();
        settings.stage_height_text = settings.stage_height.to_string();
        if !was_custom && settings.custom_stage_size_enabled() {
            settings.help_open[7] = true;
        }
        send_stage_size(settings, rt);
    }
    let help_rect = Rect::from_center_size(pos2(x + 10.0, controls_cy), vec2(20.0, 20.0));
    egui::Image::new(help_icon_source(theme)).paint_at(ui, help_rect);
    let help_resp = ui
        .interact(
            help_rect,
            ui.scope_id().with("stage-size-help"),
            Sense::click(),
        )
        .on_hover_cursor(egui::CursorIcon::PointingHand)
        .on_hover_text(rw_i18n::t("tw.settingsModal.help", "Click for help"));
    if help_resp.clicked() {
        settings.help_open[7] = !settings.help_open[7];
    }

    let mut bottom = label_rect.bottom();
    if let Some(ref help_galley) = help_text_galley {
        let detail = Rect::from_min_size(
            pos2(row.left() + 16.0, bottom + 2.0),
            vec2(inner_w, detail_height),
        );
        let hx = if rtl {
            detail.right() - help_galley.size.x
        } else {
            detail.left()
        };
        help_galley.paint(ui.painter(), pos2(hx, detail.top()), pal.text_primary);
        let ly = detail.top() + help_galley.size.y + 4.0;
        let learn_w = learn_size.x.min(inner_w);
        let learn_x = if rtl {
            detail.right() - learn_w
        } else {
            detail.left()
        };
        let link_rect = Rect::from_min_size(pos2(learn_x, ly), vec2(learn_w, learn_size.y.max(20.0)));
        let resp = ui
            .interact(
                link_rect,
                ui.scope_id().with("stage-learn-more"),
                Sense::click(),
            )
            .on_hover_cursor(egui::CursorIcon::PointingHand);
        text::paint_aligned(
            ui.painter(),
            if rtl { pos2(link_rect.right(), link_rect.top()) } else { link_rect.min },
            if rtl { Align2::RIGHT_TOP } else { Align2::LEFT_TOP },
            &learn_label,
            TextStyle::gui(16.0),
            pal.link_color,
        );
        if resp.hovered() {
            ui.painter().line_segment(
                [
                    pos2(link_rect.left(), link_rect.bottom() - 2.0),
                    pos2(link_rect.right(), link_rect.bottom() - 2.0),
                ],
                Stroke::new(1.0, pal.link_color),
            );
        }
        if resp.clicked() {
            open_url(rt, &format!("https://docs.turbowarp.org/{}", text.slug));
        }
        bottom = ly + learn_size.y.max(20.0) + 4.0;
    }

    if warning {
        let warning_rect = Rect::from_min_size(
            pos2(row.left() + SETTING_PAD_X, bottom + SETTING_MARGIN_Y),
            vec2(row.width() - SETTING_PAD_X * 2.0, warning_height),
        );
        ui.painter().rect_filled(
            warning_rect,
            CornerRadius::same(SETTING_RADIUS),
            WARNING_BG,
        );
        frame::text_wrapped(
            ui,
            warning_rect.shrink2(vec2(SETTING_PAD_X, SETTING_PAD_Y)),
            &warning_msg,
            16.0,
            WARNING_TEXT,
        );
    }
}

fn send_stage_size(settings: &SettingsState, rt: &mut dyn Runtime) {
    rt.send(Command::SetStageSize {
        width: settings.stage_width.max(1) as u32,
        height: settings.stage_height.max(1) as u32,
    });
}

/// `components/forms/input.css` の丸い数値入力。Enter / フォーカス喪失で確定する。
fn stage_size_input(ui: &mut Ui, rect: Rect, text: &mut String, pal: &Palette, id: &str) -> bool {
    ui.painter().rect(
        rect,
        CornerRadius::same(16),
        pal.input_background,
        Stroke::new(1.0, pal.ui_black_transparent),
        StrokeKind::Inside,
    );
    let resp = ui.add(
        TextInput::unframed(
            text,
            rect.shrink2(vec2(8.0, 0.0)),
            TextStyle::gui(10.0).bold(),
            pal.text_primary,
        )
        .id(egui::Id::unique(id))
        .centered(true),
    );
    resp.lost_focus() && ui.input(|i| i.key_pressed(egui::Key::Enter)) || resp.lost_focus()
}

fn store_project_options(ui: &mut Ui, width: f32, pal: &Palette, rt: &mut dyn Runtime) {
    let rtl = rw_i18n::is_rtl();
    let inner_w = (width - 32.0).max(80.0);
    let label = rw_i18n::t(
        "tw.settingsModal.storeProjectOptions",
        "Store settings in project",
    );
    let help_text = rw_i18n::t(
        "tw.settingsModal.storeProjectOptionsHelp",
        "Stores the selected settings in the project so they will be automatically applied when RustWarp loads this project. Warp timer and disable compiler will not be saved.",
    );
    let help_galley = text::layout(
        ui.ctx(),
        &help_text,
        TextStyle::gui(16.0),
        Overflow::Wrap(inner_w),
    );
    let row_h = 8.0 + 34.0 + 12.0 + help_galley.size.y + 8.0;
    ui.add_space(4.0);
    let (row, _) = ui.allocate_exact_size(vec2(width, row_h), Sense::hover());
    ui.painter()
        .rect_filled(row, CornerRadius::same(4), Color32::TRANSPARENT);
    // scratch-gui components/tw-settings-modal/settings-modal.css:108-120 (.button: font-size: 14px; padding: 0.5rem 1rem; border-radius: 4px; font-weight: bold)
    let btn_style = TextStyle::gui(14.0).bold();
    let btn_w = (text::measure(ui.ctx(), &label, btn_style).x + SETTING_PAD_X * 2.0)
        .max(120.0)
        .min(inner_w);
    let btn_x = if rtl {
        row.right() - SETTING_PAD_X - btn_w
    } else {
        row.left() + SETTING_PAD_X
    };
    let button = Rect::from_min_size(pos2(btn_x, row.top() + SETTING_PAD_Y), vec2(btn_w, 34.0));
    let resp = ui
        .interact(
            button,
            ui.scope_id().with("store-project-options"),
            Sense::click(),
        )
        .on_hover_cursor(egui::CursorIcon::PointingHand);
    ui.painter()
        .rect_filled(button, CornerRadius::same(SETTING_RADIUS), pal.looks_secondary);
    text::paint_aligned(
        ui.painter(),
        button.center(),
        Align2::CENTER_CENTER,
        &label,
        btn_style,
        Color32::WHITE,
    );
    if resp.clicked() {
        raw(rt, "storeProjectOptions", serde_json::json!([]));
    }
    let help_x = if rtl {
        row.right() - 16.0 - help_galley.size.x
    } else {
        row.left() + 16.0
    };
    help_galley.paint(ui.painter(), pos2(help_x, button.bottom() + 12.0), pal.text_primary);
}

/// 「カスタム FPS」リンクから呼ぶ。プロンプトを開く。
pub fn open_framerate_prompt(state: &mut AppState, rt: &mut dyn Runtime) {
    let _ = rt;
    let default = format!("{}", state.modals.settings.framerate);
    let id = state.modals.request_prompt(rw_core::PromptRequest::text(
        0,
        rw_i18n::t("tw.settingsModal.title", "Advanced Settings"),
        rw_i18n::t("tw.menuBar.newFramerate", "New framerate:"),
        default,
    ));
    state.modals.settings.pending_framerate_prompt = Some(id);
}
